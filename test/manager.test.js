import test from 'node:test';
import assert from 'node:assert/strict';
import { Manager } from '../manager.js';
import { HAClient, hash, apiPath, baseUrl, redact } from '../ha-client.js';
import { buildDockerScript } from '../docker.js';

const credentials={resolve:async()=>({value:'test-secret'})};
const exec={agent:{id:'test'},signal:new AbortController().signal};
function fixture(overrides={}) {
  let stored={id:'one',alias:'原来的自动化',triggers:[],actions:[]};
  const calls=[];
  const client={
    rest:async(method,path,body)=>{
      calls.push({method,path,body});
      if(path.includes('/config/automation/config/')) {
        if(method==='GET') { if(!stored) throw new Error('Home Assistant HTTP 404: missing'); return structuredClone(stored); }
        stored=method==='DELETE'?null:structuredClone(body); return {result:'ok'};
      }
      if(path==='/api/config') return {components:[],version:'2026.11.2'};
      if(path==='/api/states') return [{entity_id:'light.a',state:'off'},{entity_id:'automation.test',attributes:{id:'one'},state:'on'}];
      return {result:'ok'};
    },
    ws:async command=>{calls.push(command); return command.type==='auth/current_user'?{is_admin:true}:{};},
  };
  const manager=new Manager({url:'http://ha.test:8123',...overrides.config},{credentials,clientFactory:()=>client,authorize:async()=>overrides.outcome || 'allowed-once',sshRunner:overrides.sshRunner});
  return {manager,calls,setStored:value=>{stored=value;}};
}
test('setup is useful without token or URL',async()=>{
  const m=new Manager({}, {credentials:{resolve:async()=>undefined}});
  const result=await m.execute('probe',{},exec);
  assert.equal(result.connected,false); assert.match(result.next,/Configure/);
});
test('probe detects Container without Supervisor',async()=>{
  const {manager}=fixture(); const r=await manager.execute('probe',{},exec);
  assert.equal(r.connected,true); assert.equal(r.capabilities.supervisor,false); assert.equal(r.capabilities.administrator,true);
});
test('denied approvals never write',async()=>{
  const {manager,calls}=fixture({outcome:'rejected'});
  await assert.rejects(manager.execute('service',{domain:'light',service:'turn_on'},exec),/approval rejected/);
  assert.equal(calls.length,0);
});
test('automation optimistic conflict prevents writes',async()=>{
  const {manager,calls,setStored}=fixture();
  const read=await manager.execute('automation',{action:'read',id:'one'},exec);
  setStored({id:'one',alias:'external edit'});
  await assert.rejects(manager.execute('automation',{action:'save',id:'one',expectedHash:read.hash,config:{id:'one',alias:'new'}},exec),/changed since/);
  assert.equal(calls.filter(c=>c.method==='POST').length,0);
});
test('automation new ID sentinel and original config undo',async()=>{
  const {manager,setStored}=fixture(); setStored(null);
  const cfg={id:'one',alias:'中文自动化',triggers:[],actions:[]};
  const result=await manager.execute('automation',{action:'save',id:'one',expectedHash:'missing',config:cfg},exec);
  assert.equal(result.previousConfig,null); assert.equal(result.submittedHash,hash(cfg));
  const read=await manager.execute('automation',{action:'read',id:'one'},exec);
  const deleted=await manager.execute('automation',{action:'delete',id:'one',expectedHash:read.hash},exec);
  assert.deepEqual(deleted.previousConfig,cfg);
});
test('supervisor unavailable for Container',async()=>{
  const {manager,calls}=fixture();
  await assert.rejects(manager.execute('supervisor',{endpoint:'/backups'},exec),/no Supervisor/); assert.equal(calls.length,0);
});
test('services use REST data directly and return_response only on request',async()=>{
  const {manager,calls}=fixture(); await manager.execute('service',{domain:'light',service:'turn_on',data:{entity_id:'light.a'}},exec);
  assert.equal(calls[0].path,'/api/services/light/turn_on'); assert.deepEqual(calls[0].body,{entity_id:'light.a'});
});
test('unlisted WS commands cannot use read path',async()=>{
  const {manager}=fixture(); await assert.rejects(manager.execute('read',{command:{type:'call_service'}},exec),/not in the read-only list/);
});
test('mutations serialize while approval is pending',async()=>{
  const {manager}=fixture(); let release; manager.authorize=()=>new Promise(r=>{release=r;});
  const first=manager.execute('service',{domain:'light',service:'turn_on'},exec);
  await new Promise(r=>setImmediate(r));
  await assert.rejects(manager.execute('service',{domain:'light',service:'turn_off'},exec),/maintenance operation is active/);
  release('allowed-once'); await first;
});
test('SSH failure retains recovery checkpoint and stderr and redacts token',async()=>{
  const {manager}=fixture({config:{sshEnabled:true,sshHost:'ha.test',sshUser:'root',sshIdentityFile:'C:/keys/key',sshKnownHostsFile:'C:/keys/known_hosts'},sshRunner:async()=>{throw Object.assign(new Error('SSH exited with code 1'),{stdout:'{"backupId":"123"}',stderr:'test-secret failure'});}});
  await assert.rejects(manager.execute('ssh',{purpose:'test',script:'false'},exec),error=>error.message.includes('backupId') && error.message.includes('[REDACTED]') && !error.message.includes('test-secret'));
});
test('path and URL validation prevent credential redirection',()=>{
  for(const path of ['/api/../secret','/api/%2e%2e/x','//evil/api/x','/api/\\evil']) assert.throws(()=>apiPath(path));
  for(const url of ['file:///x','http://user:password@ha.test','http://ha.test/?token=x']) assert.throws(()=>baseUrl(url));
  assert.equal(apiPath('/api/states?x=1'),'/api/states?x=1');
});
test('UTF-8 split across HTTP chunks remains intact',async()=>{
  const bytes=Buffer.from(JSON.stringify({alias:'中文自动化'}));
  const c=new HAClient({url:'http://ha.test',token:'secret',fetchImpl:async()=>new Response(new ReadableStream({start(controller){ for(const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close(); }}))});
  assert.deepEqual(await c.rest('GET','/api/config'),{alias:'中文自动化'});
});
test('HTTP body limit and authorization failures are explicit',async()=>{
  const c=new HAClient({url:'http://ha.test',token:'secret',maxBytes:3,fetchImpl:async()=>new Response('1234')});
  await assert.rejects(c.rest('GET','/api/config'),/byte limit/);
  const denied=new HAClient({url:'http://ha.test',token:'secret',fetchImpl:async()=>new Response('{"token":"secret"}',{status:401})});
  await assert.rejects(denied.rest('GET','/api/config'),error=>error.message.includes('401')&&!error.message.includes('"secret"'));
});
class MockWS extends EventTarget {
  constructor(){super(); queueMicrotask(()=>this.message({type:'auth_required'})); this.closed=false;}
  message(msg){this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(msg)}));}
  send(text){ const m=JSON.parse(text); queueMicrotask(()=>m.type==='auth'?this.message({type:'auth_ok'}):this.message({type:'result',id:m.id,success:true,result:{type:m.type}})); }
  close(){this.closed=true;}
}
test('WS authenticates before issuing one-shot command',async()=>{
  const c=new HAClient({url:'http://ha.test',token:'secret',WebSocketImpl:MockWS});
  assert.deepEqual(await c.ws({type:'get_config'}),{type:'get_config'});
  assert.throws(()=>c.ws({type:'subscribe_events'}),/one-shot/);
});
test('redaction handles nested secrets without changing hash/ordinary state fields',()=>{
  assert.deepEqual(redact({token:'abc',hash:'def',nested:{password:'123',value:'abc'}},['abc']),{token:'[REDACTED]',hash:'def',nested:{password:'[REDACTED]',value:'[REDACTED]'}});
});
test('docker refuses unknown operation, unbound paths and invalid backup IDs',()=>{
  const c={container:'homeassistant',configRoot:'/srv/ha/config',backupDir:'/srv/backups',composeFile:'/srv/ha/compose.yml',service:'homeassistant'};
  assert.throws(()=>buildDockerScript(c,'erase')); assert.throws(()=>buildDockerScript(c,'restore',{backupId:'../../x'}));
  const s=buildDockerScript(c,'update'); assert.match(s,/flock/); assert.match(s,/backup_complete/);
});

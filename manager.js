import { HAClient, baseUrl, apiPath, hash, redact } from './ha-client.js';
import { runSsh, buildReadFileScript, buildWriteFileScript, validateSshConfig } from './ssh.js';
import { buildDockerScript } from './docker.js';
import { runPasswordSsh, validatePasswordConfig } from './password-ssh.js';

export const READ_WS = new Set(['get_config','get_states','get_services','auth/current_user','config/entity_registry/list','config/device_registry/list','config/area_registry/list','config/label_registry/list','config/floor_registry/list','config_entries/get','config_entries/get_single','repairs/list_issues','repairs/get_issue_data','automation/config']);
const segment = value => { if(typeof value !== 'string' || !/^[\w.-]+$/.test(value) || value==='.' || value==='..') throw new Error('Invalid identifier'); return encodeURIComponent(value); };
const object = value => { if(!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a JSON object'); return value; };
export const defaults = {
  url:'', installation:'container', tokenRef:'HA_MANAGER_TOKEN', approvalMode:'mutations', timeoutMs:30000,
  sshEnabled:false, sshHost:'', sshPort:22, sshUser:'', sshAuthMethod:'key', sshPasswordRef:'HA_SSH_PASSWORD', sshHostFingerprint:'', sshIdentityFile:'', sshKnownHostsFile:'', configRoot:'',
  dockerContainer:'homeassistant', dockerComposeFile:'', dockerService:'homeassistant', backupDir:'',
};
export class Manager {
  constructor(config, {credentials, authorize, clientFactory = opts => new HAClient(opts), sshRunner = runSsh}) {
    this.config = {...defaults,...config}; this.credentials = credentials; this.authorize = authorize; this.clientFactory = clientFactory; this.sshRunner = sshRunner; this.busy = false;
  }
  async client() {
    if(!this.config.url) throw new Error('Set the Home Assistant LAN URL in plugin settings first');
    const record = await this.credentials.resolve(this.config.tokenRef);
    if(!record?.value) throw new Error(`Configure credential/environment reference ${this.config.tokenRef} with an administrator long-lived access token; do not paste it into chat`);
    return this.clientFactory({url:this.config.url,token:record.value,timeoutMs:this.config.timeoutMs});
  }
  async passwordCredential() {
    return this.config.sshAuthMethod === 'password' ? (await this.credentials.resolve(this.config.sshPasswordRef || 'HA_SSH_PASSWORD'))?.value : undefined;
  }
  async passwordConfig() {
    const c = this.config;
    if (!c.sshEnabled) throw new Error('SSH is disabled. Enable it in plugin settings');
    const result = {host:c.sshHost,port:c.sshPort,user:c.sshUser,password:await this.passwordCredential(),hostFingerprint:c.sshHostFingerprint};
    validatePasswordConfig(result); return result;
  }
  sshConfig() {
    const c=this.config;
    if(!c.sshEnabled) throw new Error('SSH is disabled. Enable it and bind the Docker host in plugin settings');
    const result={host:c.sshHost,port:c.sshPort,user:c.sshUser,identityFile:c.sshIdentityFile,knownHostsFile:c.sshKnownHostsFile};
    validateSshConfig(result); return result;
  }
  async permission(exec, description) {
    if(this.config.approvalMode === 'unattended') return;
    if(!exec?.agent || !this.authorize) throw new Error('A calling session with approval support is required for changes');
    const outcome=await this.authorize({...exec,description});
    if(outcome!=='allowed-once') throw new Error(`Change not executed: approval ${outcome}`);
  }
  async mutation(exec, description, fn) {
    if(this.busy) throw new Error('Another Home Assistant maintenance operation is active; retry after it completes');
    this.busy = true;
    try { await this.permission(exec,description); exec?.signal?.throwIfAborted(); return await fn(); }
    finally { this.busy = false; }
  }
  async remote(script, exec, timeoutMs=30000) {
    try {
      const passwordMode = this.config.sshAuthMethod === 'password';
      const result=await (passwordMode ? runPasswordSsh : this.sshRunner)(passwordMode ? await this.passwordConfig() : this.sshConfig(),{script,signal:exec?.signal,timeoutMs,maxOutputBytes:1048576});
      try {
        const entries=result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
        return {data:entries.at(-1) ?? null,checkpoints:entries.slice(0,-1),stderr:result.stderr};
      } catch { return result; }
    } catch(error) {
      throw new Error(`${error.message}\n${error.stdout || ''}\n${error.stderr || ''}\nRemote operation status may be unknown after interruption. Inspect the target before retrying.`);
    }
  }
  async execute(name,args={},exec={}) {
    try {
      const value=await this[name](args,exec);
      // Return canonical redacted values, not only redacted rendered content.
      const secret=await this.credentials.resolve(this.config.tokenRef);
      return redact(value,[secret?.value,await this.passwordCredential()]);
    } catch(error) {
      const secret=await this.credentials.resolve(this.config.tokenRef).catch(()=>undefined);
      throw new Error(redact(error.message || String(error),[secret?.value,await this.passwordCredential().catch(()=>undefined)]));
    }
  }
  async probe(_args,exec) {
    const c=this.config;
    const setup={url:c.url || null,installation:c.installation,tokenRef:c.tokenRef,tokenConfigured:!!(await this.credentials.resolve(c.tokenRef))?.value,sshEnabled:c.sshEnabled,sshHost:c.sshHost || null,configRoot:c.configRoot || null,composeConfigured:!!c.dockerComposeFile,approvalMode:c.approvalMode};
    if(!c.url || !setup.tokenConfigured) return {connected:false,setup,next:'Configure plugin settings and the token credential/environment reference; SSH is needed for Container filesystem/system maintenance'};
    const client=await this.client(); const result={connected:true,setup};
    for(const [key,fn] of [['config',()=>client.rest('GET','/api/config',undefined,exec.signal)],['user',()=>client.ws({type:'auth/current_user'},exec.signal)],['repairs',()=>client.ws({type:'repairs/list_issues'},exec.signal)]]) {
      try { result[key]=await fn(); } catch(error) { result[key]={error:error.message}; if(key==='config') result.connected=false; }
    }
    result.capabilities={coreApi:result.connected,administrator:result.user?.is_admin===true,supervisor:!!result.config?.components?.includes('hassio'),sshEnabled:c.sshEnabled,dockerConfigured:c.sshEnabled && !!c.configRoot && !!c.backupDir,sshVerified:false};
    result.next=c.sshEnabled ? 'SSH is not yet verified by this probe. Run ha_docker inspect to check Python 3.12+, Docker and /config binding; update additionally checks the Compose binding.' : 'Enable and configure SSH for Container filesystem and system maintenance';
    return result;
  }
  async read(args,exec) {
    const client=await this.client();
    if(args.command) {
      const command=object(args.command);
      if(!READ_WS.has(command.type)) throw new Error('Command is not in the read-only list. Use ha_request for other commands');
      return client.ws(command,exec.signal);
    }
    const path=apiPath(args.path || '/api/config');
    const result=await client.rest('GET',path,undefined,exec.signal);
    if(Array.isArray(result)) {
      const limit=Math.min(500,Math.max(1,args.limit || 100)); const offset=Math.max(0,args.offset || 0);
      const filtered=args.filter ? result.filter(x => JSON.stringify(x).toLowerCase().includes(args.filter.toLowerCase())) : result;
      return {items:filtered.slice(offset,offset+limit),total:filtered.length,offset,hasMore:offset+limit<filtered.length};
    }
    return result;
  }
  async automation(args,exec) {
    const client=await this.client();
    if(args.action==='list') {
      const states=await client.rest('GET','/api/states',undefined,exec.signal);
      return states.filter(s=>s.entity_id.startsWith('automation.')).map(s=>({entity_id:s.entity_id,config_id:s.attributes.id || null,alias:s.attributes.friendly_name,state:s.state}));
    }
    if(args.action==='validate') {
      const cfg=object(args.config); const command={type:'validate_config'};
      for(const [plural,singular] of [['triggers','trigger'],['conditions','condition'],['actions','action']]) if(cfg[plural]!==undefined || cfg[singular]!==undefined) command[plural]=cfg[plural] ?? cfg[singular];
      return {scope:'Only triggers/conditions/actions validated; full automation validation happens on save',result:await client.ws(command,exec.signal)};
    }
    const id=segment(args.id); const path=`/api/config/automation/config/${id}`;
    if(args.action==='read') { const config=await client.rest('GET',path,undefined,exec.signal); return {config,hash:hash(config)}; }
    if(!['save','delete'].includes(args.action)) throw new Error('Unknown automation action');
    if(!args.expectedHash) throw new Error('Read the automation and supply its hash first; use expectedHash="missing" only to create a new ID');
    if(args.action==='save') {
      object(args.config);
      if(args.config.id!==undefined && String(args.config.id)!==args.id) throw new Error('Automation body id must match the path id');
    }
    return this.mutation(exec,`${args.action} automation ${args.id} on ${this.config.url}`,async()=> {
      let previous=null;
      try { previous=await client.rest('GET',path,undefined,exec.signal); }
      catch(error) { if(!error.message.startsWith('Home Assistant HTTP 404:')) throw error; }
      if((previous===null?'missing':hash(previous))!==args.expectedHash) throw new Error('Automation changed since it was read; reload before saving');
      if(args.action==='delete' && previous===null) throw new Error('Automation does not exist');
      const result=await client.rest(args.action==='save'?'POST':'DELETE',path,args.action==='save'?args.config:undefined,exec.signal);
      return {result,previousConfig:previous,previousHash:previous===null?'missing':hash(previous),submittedHash:args.action==='save'?hash(args.config):null,next:'Verify the automation entity and trace. previousConfig is returned for undo; take a Docker backup for durable recovery.'};
    });
  }
  async request(args,exec) {
    const client=await this.client();
    if(args.command) {
      const command=object(args.command);
      return this.mutation(exec,`Home Assistant WebSocket ${command.type}: ${JSON.stringify(command).slice(0,4000)}`,()=>client.ws(command,exec.signal));
    }
    const method=args.method || 'POST';
    if(!['GET','POST','PUT','PATCH','DELETE'].includes(method)) throw new Error('Unsupported method');
    const path=apiPath(args.path);
    return this.mutation(exec,`Home Assistant ${method} ${path}: ${JSON.stringify(args.body ?? null).slice(0,4000)}`,()=>client.rest(method,path,args.body,exec.signal));
  }
  async service(args,exec) {
    const client=await this.client(); const path=`/api/services/${segment(args.domain)}/${segment(args.service)}${args.returnResponse?'?return_response':''}`;
    return this.mutation(exec,`Call ${args.domain}.${args.service} on ${this.config.url}: ${JSON.stringify(args.data || {}).slice(0,4000)}`,()=>client.rest('POST',path,args.data || {},exec.signal));
  }
  async supervisor(args,exec) {
    if(this.config.installation==='container' || this.config.installation==='core') throw new Error('This installation has no Supervisor. Use ha_docker or ha_ssh for Container maintenance');
    if(!/^\/[a-zA-Z0-9_./-]+$/.test(args.endpoint) || args.endpoint.split('/').some(s=>s==='..'||s==='.') ) throw new Error('Invalid Supervisor endpoint');
    const method=args.method || 'get'; if(!['get','post','delete'].includes(method)) throw new Error('Supervisor supports get/post/delete');
    const client=await this.client(); const command={type:'supervisor/api',endpoint:args.endpoint,method,...args.data!==undefined?{data:args.data}:{},timeout:Math.ceil(this.config.timeoutMs/1000)};
    return method==='get' ? client.ws(command,exec.signal) : this.mutation(exec,`Supervisor ${method} ${args.endpoint}: ${JSON.stringify(args.data || {}).slice(0,4000)}`,()=>client.ws(command,exec.signal));
  }
  async files(args,exec) {
    if(!this.config.configRoot) throw new Error('Configure the absolute host configRoot first');
    const input={root:this.config.configRoot,path:args.path};
    if(args.action==='read') return this.remote(buildReadFileScript(input),exec);
    if(args.action!=='write') throw new Error('Files supports read or write');
    const script=buildWriteFileScript({...input,content:args.content,expectedHash:args.expectedHash});
    return this.mutation(exec,`Write HA config ${args.path} under ${this.config.configRoot}; expected hash ${args.expectedHash}\n${String(args.content).slice(0,4000)}`,()=>this.remote(script,exec));
  }
  async docker(args,exec) {
    if(this.config.installation!=='container') throw new Error('Docker maintenance is configured for Container installations only');
    const c=this.config;
    const script=buildDockerScript({container:c.dockerContainer,configRoot:c.configRoot,backupDir:c.backupDir,composeFile:c.dockerComposeFile,service:c.dockerService},args.action,{backupId:args.backupId});
    const execute=()=>this.remote(script,exec,['update','restore','rollback'].includes(args.action)?1200000:180000);
    return ['inspect','logs','check'].includes(args.action) ? execute() : this.mutation(exec,`Docker ${args.action} container ${c.dockerContainer} on ${c.sshHost}; config ${c.configRoot}; backup ${args.backupId || c.backupDir}. Backup/update/restore briefly stop HA.`,execute);
  }
  async ssh(args,exec) {
    if(typeof args.script!=='string' || !args.script.trim()) throw new Error('A remote shell script is required');
    if(Buffer.byteLength(args.script)>131072) throw new Error('Script too large');
    // Arbitrary shell is always change-capable, including commands described as diagnostics.
    if (this.config.sshAuthMethod === 'password') await this.passwordConfig(); else this.sshConfig();
    return this.mutation(exec,`SSH as ${this.config.sshUser}@${this.config.sshHost}: ${args.purpose}\n${args.script}`,()=>this.remote(args.script,exec,Math.min(1200000,Math.max(1000,args.timeoutMs || 120000))));
  }
}

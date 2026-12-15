import { Manager } from './manager.js';
import { baseUrl } from './ha-client.js';

export const CONFIG_KEYS = Object.freeze(['url','installation','sshEnabled','sshHost','sshPort','sshUser','sshAuthMethod','sshHostFingerprint','sshIdentityFile','sshKnownHostsFile','configRoot','dockerContainer','dockerComposeFile','dockerService','backupDir']);
export const TOKEN_REF = 'HA_PORTABLE_TOKEN';
export const SSH_PASSWORD_REF = 'HA_PORTABLE_SSH_PASSWORD';
const VALID_INSTALL = new Set(['container','haos','supervised','core']);
const VALID_AUTH = new Set(['key','password']);
export function sanitizeConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Configuration must be an object');
  const output = {};
  for (const key of CONFIG_KEYS) if (Object.hasOwn(input,key)) output[key] = input[key];
  output.url = output.url ? baseUrl(String(output.url)) : '';
  if(output.sshEnabled !== undefined && typeof output.sshEnabled !== 'boolean') throw new TypeError('sshEnabled must be boolean');
  if (!VALID_INSTALL.has(output.installation || 'container')) throw new TypeError('Invalid HA installation type');
  if (!VALID_AUTH.has(output.sshAuthMethod || 'key')) throw new TypeError('Invalid SSH authentication mode');
  if (!Number.isInteger(output.sshPort ?? 22) || (output.sshPort ?? 22) < 1 || (output.sshPort ?? 22) > 65535) throw new TypeError('SSH port must be 1–65535');
  if (output.sshHostFingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(output.sshHostFingerprint)) throw new TypeError('Invalid SSH SHA256 fingerprint');
  for (const key of ['sshHost','sshUser','configRoot','dockerContainer','dockerComposeFile','dockerService','backupDir','sshIdentityFile','sshKnownHostsFile']) {
    if (output[key] !== undefined && typeof output[key] !== 'string') throw new TypeError(`${key} must be text`);
  }
  return output;
}

export class PortableConnection {
  constructor(ctx, config = {}) {
    this.ctx=ctx;
    this.entry=ctx.fiber.entry;
    this.editor=ctx.configEditor;
    this.credentials=ctx.credentials;
    this.initial=config;
    this.busy=false;
  }
  config() {
    const override=this.editor.configuration().find(x=>x.entry===this.entry);
    return sanitizeConfig(override ? {...override.inherited,...override.override} : this.initial);
  }
  async get() {
    const c=this.config(); const [token,password]=await Promise.all([this.credentials.describe(TOKEN_REF),this.credentials.describe(SSH_PASSWORD_REF)]);
    return {config:Object.fromEntries(CONFIG_KEYS.map(k=>[k,c[k]])),credentials:{tokenConfigured:token.configured,passwordConfigured:password.configured}};
  }
  async save(body) {
    const next=sanitizeConfig(body.config);
    const credentials=this.credentials;
    const changes=[[TOKEN_REF,body.token],[SSH_PASSWORD_REF,body.sshPassword]].filter(([,value])=>typeof value==='string' && value);
    const previous=new Map();
    for(const [ref] of changes) previous.set(ref,await credentials.resolve(ref));
    let status, stage='WRITE_CREDENTIALS';
    const secrets=[...changes.map(([,value])=>value),...Array.from(previous.values(),old=>old?.value)].filter(Boolean);
    const safeError=error=>secrets.reduce((text,value)=>text.split(value).join('[REDACTED]'),String(error?.message||error)).slice(0,350);
    try {
      for(const [ref,value] of changes) await credentials.set(ref,value);
      stage='VERIFY_CREDENTIALS';
      status={tokenConfigured:(await credentials.describe(TOKEN_REF)).configured,passwordConfigured:(await credentials.describe(SSH_PASSWORD_REF)).configured};
      stage='SAVE_CONFIG';
      if(!this.entry) throw new Error('Plugin Loader entry is unavailable');
      await this.editor.edit(this.entry,current=>({...current,...next}));
    } catch(error) {
      const rollbackErrors=[];
      for(const [ref] of changes) {
        try { const old=previous.get(ref); if(old?.value) await credentials.set(ref,old.value); else await credentials.unset(ref); }
        catch(rollbackError) { rollbackErrors.push(safeError(rollbackError)); }
      }
      const rollback=rollbackErrors.length ? 'Credential rollback incomplete: '+rollbackErrors.join('; ') : 'previous credentials restored';
      throw new Error('Settings save failed ['+stage+']: '+safeError(error)+'; '+rollback);
    }
    this.initial={...this.initial,...next};
    return {saved:true,credentials:status};
  }
  manager() {
    const c=this.config();
    return new Manager({...c,tokenRef:TOKEN_REF,sshPasswordRef:SSH_PASSWORD_REF},{credentials:this.credentials,authorize:({agent,callId,signal,description})=>this.ctx.approval.request({agent,callId,toolName:'ha-portable',reason:description,displayReason:{en:description,zh:description},signal})});
  }
  async handle(body) {
    if(this.busy) throw new Error('Another Home Assistant request is in progress');
    if(!body||typeof body!=='object'||Array.isArray(body)) throw new TypeError('Expected JSON object');
    this.busy=true;
    try {
      switch(body.action) {
        case 'get': return await this.get();
        case 'save': return await this.save(body);
        case 'export': return {format:'dsh-ha-portable-config',version:1,config:Object.fromEntries(Object.entries(this.config()).filter(([key])=>!['sshIdentityFile','sshKnownHostsFile'].includes(key)))};
        case 'import': { const config=sanitizeConfig(body.config); delete config.sshIdentityFile; delete config.sshKnownHostsFile; return config; }
        case 'test-api': {
          const config=this.config();
          const credential=await this.credentials.resolve(TOKEN_REF);
          if(!credential?.value) throw new Error('HA token is not saved');
          const {HAClient}=await import('./ha-client.js');
          const client=new HAClient({url:config.url,token:credential.value,timeoutMs:15000});
          const result=await client.rest('GET','/api/config');
          return {version:result.version,state:result.state};
        }
        case 'test-ssh': {
          const config=this.config();
          if(!config.sshEnabled) throw new Error('Enable SSH and save settings before testing');
          if(config.sshAuthMethod==='password') {
            const credential=await this.credentials.resolve(SSH_PASSWORD_REF);
            if(!credential?.value) throw new Error('SSH password is not saved');
            if(!config.sshHostFingerprint) throw new Error('Verify and configure the host SHA256 fingerprint');
            const {runPasswordSsh}=await import('./password-ssh.js');
            const result=await runPasswordSsh({host:config.sshHost,port:config.sshPort,user:config.sshUser,password:credential.value,hostFingerprint:config.sshHostFingerprint},{script:'printf SSH_OK\nprintf ""\n',timeoutMs:15000,maxOutputBytes:1024});
            return {connected:result.stdout.includes('SSH_OK')};
          }
          const manager=this.manager();
          return manager.remote('printf SSH_OK\n',{},15000);
        }
        default: throw new Error('Unsupported action');
      }
    } finally { this.busy=false; }
  }
}

export function registerConnectionRoute(ctx, service) {
  return ctx.webServer.register({kind:'exact',path:'/api/ha-portable',auth:'required',async handler(req,res) {
    const send=(status,value)=>{res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify(value));};
    const origin=req.headers.origin;
    const host=req.headers.host;
    if(origin) { try { if(new URL(origin).host !== host) return send(403,{ok:false,error:'Cross-origin requests rejected'}); } catch { return send(403,{ok:false,error:'Invalid origin'}); } }
    if(req.method!=='POST') return send(405,{ok:false,error:'POST required'});
    if(!req.headers['content-type']?.toLowerCase().startsWith('application/json')) return send(415,{ok:false,error:'application/json required'});
    try {
      const chunks=[];let size=0;
      for await (const chunk of req) { size+=chunk.length;if(size>65536) return send(413,{ok:false,error:'Request too large'});chunks.push(chunk); }
      const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result=await service.handle(payload);
      return send(200,{ok:true,value:result});
    } catch(error) {
      // Error reporting must never depend on a second Cordis service lookup.
      let message=String(error?.message||error);
      try {
        for(const ref of [TOKEN_REF,SSH_PASSWORD_REF]) {
          const secret=await service.credentials.resolve(ref);
          if(secret?.value) message=message.split(secret.value).join('[REDACTED]');
        }
      } catch { message='Connection settings request failed; credential service unavailable'; }
      return send(400,{ok:false,error:message.slice(0,240)});
    }
  }});
}

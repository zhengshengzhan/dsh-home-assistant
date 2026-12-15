import { createHash } from 'node:crypto';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function baseUrl(value) {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('Use an HTTP(S) URL without credentials, query or fragment');
  return u.href.replace(/\/$/, '');
}
export function apiPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/api/') || /[\\#\r\n]/.test(path) || /%(?:2e|2f|5c)/i.test(path) || path.split(/[/?]/).some(p => p === '..' || p === '.')) throw new Error('Expected a local /api/ path without traversal');
  return path;
}
export function redact(value, secrets = []) {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets) if (secret) text = text.split(secret).join('[REDACTED]');
    return text.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]').replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED JWT]');
  }
  if (Array.isArray(value)) return value.map(v => redact(v, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, /^(?:access_token|refresh_token|password|token|secret|api_key|authorization)$/i.test(k) ? '[REDACTED]' : redact(v, secrets)]));
  return value;
}
export class HAClient {
  constructor({url, token, timeoutMs = 30000, maxBytes = 2097152, fetchImpl = fetch, WebSocketImpl = WebSocket}) {
    this.url = baseUrl(url); this.token = token; this.timeoutMs = timeoutMs; this.maxBytes = maxBytes; this.fetch = fetchImpl; this.WebSocket = WebSocketImpl;
    if (!token) throw new Error('Home Assistant token is not configured');
  }
  async rest(method, path, body, signal) {
    apiPath(path);
    const timed = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timed]) : timed;
    const response = await this.fetch(this.url + path, {method, redirect:'error', headers:{Authorization:`Bearer ${this.token}`, ...(body !== undefined ? {'Content-Type':'application/json'} : {})}, body:body === undefined ? undefined : JSON.stringify(body), signal:combined});
    let text = ''; let size = 0; const decoder = new TextDecoder();
    if (response.body) for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > this.maxBytes) { await response.body.cancel().catch(() => {}); throw new Error('HTTP response exceeds configured byte limit; request a narrower resource'); }
      text += decoder.decode(chunk, {stream:true});
    }
    text += decoder.decode();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!response.ok) throw new Error(`Home Assistant HTTP ${response.status}: ${JSON.stringify(redact(data,[this.token])).slice(0,1500)}`);
    return data;
  }
  ws(command, signal) {
    if (!command || typeof command.type !== 'string' || (/(?:^|\/)subscribe(?:_|\/|$)|(?:^|\/)unsubscribe(?:_|\/|$)/.test(command.type) || ['auth','auth_required','auth_ok','render_template'].includes(command.type))) throw new Error('A one-shot WebSocket command type is required');
    const url = new URL(this.url + '/api/websocket'); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return new Promise((resolve,reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const socket = new this.WebSocket(url); let done = false; let authenticated = false;
      const finish = (error,value) => { if(done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort',abort); socket.close(); error ? reject(error) : resolve(value); };
      const abort = () => finish(new Error('WebSocket operation aborted; a sent write may already have executed'));
      const timer = setTimeout(() => finish(new Error('WebSocket timed out; a sent write may already have executed')),this.timeoutMs);
      signal?.addEventListener('abort',abort,{once:true});
      socket.addEventListener('error',() => finish(new Error('Home Assistant WebSocket connection failed')));
      socket.addEventListener('close',() => finish(new Error('Home Assistant WebSocket closed before the result')));
      socket.addEventListener('message',event => {
        try {
          if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > this.maxBytes) throw new Error('WebSocket response exceeds byte limit');
          const msg = JSON.parse(event.data);
          if(msg.type === 'auth_required') socket.send(JSON.stringify({type:'auth',access_token:this.token}));
          else if(msg.type === 'auth_invalid') finish(new Error('Home Assistant rejected the access token'));
          else if(msg.type === 'auth_ok' && !authenticated) { authenticated = true; socket.send(JSON.stringify({...command,id:1})); }
          else if(msg.type === 'result' && msg.id === 1) msg.success ? finish(null,msg.result) : finish(new Error(`Home Assistant WS: ${JSON.stringify(redact(msg.error,[this.token]))}`));
        } catch(error) { finish(error); }
      });
    });
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { runPasswordSsh } from '../password-ssh.js';
const key=Buffer.from('test-host');
const config={host:'192.0.2.10',user:'root',port:22,password:'secret-test',hostFingerprint:'SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'')};
function fake(){const c=new EventEmitter();const stream=new PassThrough();stream.stderr=new PassThrough();c.destroy=()=>{};c.exec=(cmd,opts,cb)=>{assert.equal(cmd,'sh -s');cb(null,stream);};c.connect=opts=>{c.options=opts;};return {c,stream,deps:{clientFactory:()=>c}};}
test('strict fingerprint rejects different server and successful script uses stdin',async()=>{const f=fake();const p=runPasswordSsh(config,{script:'echo ok'},f.deps);assert.equal(f.c.options.hostVerifier(key),true);assert.equal(f.c.options.hostVerifier(Buffer.from('other')),false);f.c.emit('ready');f.stream.emit('close',0);assert.equal((await p).exitCode,0);});
test('password absent from errors and output',async()=>{const f=fake();const p=runPasswordSsh(config,{script:'x'},f.deps);f.c.emit('ready');f.stream.stderr.emit('data',Buffer.from(config.password));f.c.emit('error',new Error(config.password));await assert.rejects(p,e=>!e.message.includes(config.password)&&!e.stderr.includes(config.password));});
test('missing fingerprint fails before connecting',async()=>{await assert.rejects(runPasswordSsh({...config,hostFingerprint:''},{script:'x'}),/fingerprint/);});
test('output cap and abort terminate command',async()=>{const f=fake();const p=runPasswordSsh(config,{script:'x',maxOutputBytes:2},f.deps);f.c.emit('ready');f.stream.emit('data',Buffer.from('abcdef'));await assert.rejects(p,{code:'SSH_OUTPUT_LIMIT'});const g=fake();const abort=new AbortController();const q=runPasswordSsh(config,{script:'x',signal:abort.signal},g.deps);abort.abort();await assert.rejects(q,{code:'SSH_ABORTED'});});

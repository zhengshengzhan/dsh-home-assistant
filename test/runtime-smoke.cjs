// Executed by the installed Electron runtime so ASAR package resolution is real.
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {createRequire}=require('node:module');
const assert=require('node:assert/strict');
(async()=>{
  const root=path.resolve(__dirname,'..');
  const anchored=createRequire(path.join(process.env.DSH_INSTALL_DIR,'package.json'));
  let source=fs.readFileSync(path.join(root,'index.js'),'utf8');
  for(const spec of ['@deepseek-ai/schemastery','@deepseek-ai/dsh-tools']) source=source.replace(`'${spec}'`,JSON.stringify(pathToFileURL(anchored.resolve(spec)).href));
  for(const spec of ['./manager.js','./ha-client.js']) source=source.replace(`'${spec}'`,JSON.stringify(pathToFileURL(path.join(root,spec)).href));
  const plugin=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const config=plugin.Config({}); assert.equal(config.installation,'container');
  const definitions=[]; const cleanups=[];
  const ctx={credentials:{resolve:async()=>undefined},approval:{request:async()=>{throw new Error('Unexpected approval');}},tools:{register:d=>{definitions.push(d);return()=>{};}},effect:f=>{const disposer=f();cleanups.push(disposer);return disposer;}};
  plugin.apply(ctx,config);
  assert.equal(definitions.length,9); assert.equal(cleanups.length,9);
  const probe=definitions.find(d=>d.name==='ha_probe');
  const result=await probe.execute({},{}); assert.equal(result.connected,false); assert.match(result.next,/Configure/);
  for(const definition of definitions) assert.ok(definition.parameters);
  const yaml=anchored('js-yaml'); const patch=yaml.load(fs.readFileSync(path.join(root,'cordis.patch.yml'),'utf8')); assert.equal(patch[0].insert[0].name,'@local/dsh-homeassistant-manager');
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json')));
  assert.ok(fs.existsSync(path.join(root,manifest.exports['.'])));
  for(const locale of ['en','zh']) {const data=JSON.parse(fs.readFileSync(path.join(root,'locale',locale+'.json'))); assert.ok(data.meta.title && data.meta.description);}
  console.log(JSON.stringify({electron:process.versions.electron,dsh:anchored('./package.json').version,registered:definitions.map(d=>d.name),defaultConfig:config,probe:result,manifest:'valid',patch:'valid'},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});

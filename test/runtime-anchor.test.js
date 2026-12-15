import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolveDshAnchor, createDshRequire } from '../runtime-anchor.js';

test('resolves the DSH_INSTALL_DIR candidate and validates package identity', () => {
  const calls=[];
  const anchor=resolveDshAnchor({env:{DSH_INSTALL_DIR:'/opt/dsh/node_modules/@deepseek-ai/dsh'},resourcesPath:undefined,readPackage:path=>{calls.push(path);return {name:'@deepseek-ai/dsh'};}});
  assert.equal(anchor,join('/opt/dsh/node_modules/@deepseek-ai/dsh'));
  assert.equal(calls[0],join('/opt/dsh/node_modules/@deepseek-ai/dsh','package.json'));
});

test('falls through an invalid explicit candidate to the Electron resources candidate', () => {
  const candidates=[];
  const anchor=resolveDshAnchor({env:{DSH_INSTALL_DIR:'/wrong'},resourcesPath:'/Applications/DSH.app/Contents/Resources',readPackage:path=>{candidates.push(path);return path===join('/wrong','package.json')?{name:'not-dsh'}:{name:'@deepseek-ai/dsh'};}});
  assert.equal(anchor,join('/Applications/DSH.app/Contents/Resources','app.asar','dsh','node_modules','@deepseek-ai','dsh'));
  assert.equal(candidates.length,2);
});

test('fails clearly when no active DSH package can be resolved', () => {
  assert.throws(()=>resolveDshAnchor({env:{},resourcesPath:undefined,readPackage:()=>undefined}),/Cannot locate the active @deepseek-ai\/dsh package/);
});

test('creates a require function rooted at the located DSH package', () => {
  const req=createDshRequire('/Applications/DSH.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh');
  assert.equal(typeof req.resolve,'function');
});

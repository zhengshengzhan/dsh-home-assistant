import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../bundle.js';

test('disposing plugin effects releases route and tools before repeated activation',()=>{
 const routes=new Map(),tools=new Map();
 function activate(){
  const disposers=[];
  const entry={};
  const ctx={fiber:{entry},credentials:{},configEditor:{},
   effect(factory){const dispose=factory();if(typeof dispose==='function')disposers.push(dispose);},
   tools:{register(tool){assert.ok(!tools.has(tool.name),'duplicate tool');tools.set(tool.name,tool);return()=>tools.delete(tool.name);}},
   webServer:{register(route){assert.ok(!routes.has(route.path),'duplicate route');routes.set(route.path,route);return()=>routes.delete(route.path);}}
  };
  apply(ctx,{});
  assert.equal(routes.size,1);assert.ok(tools.size>0);
  return()=>{for(const dispose of disposers.reverse())dispose();};
 }
 for(let i=0;i<3;i++){
  const dispose=activate();dispose();
  assert.equal(routes.size,0,'HTTP route must be released on config reload');
  assert.equal(tools.size,0,'tools must be released on config reload');
 }
});

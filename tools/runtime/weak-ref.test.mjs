import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source){
 const values=[spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10000}),spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:10000})].map(result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.split('\n')[0])})
 assert.deepEqual(values[1],values[0]);return values[0]
}
test('new WeakRef targets survive immediate GC and every microtask in the current checkpoint',()=>{
 const result=compare(`return(async()=>{const ref=new WeakRef({answer:42});gc();const first=ref.deref()?.answer;await Promise.resolve();gc();const second=ref.deref()?.answer;await Promise.resolve();gc();console.log(JSON.stringify({first,second,third:ref.deref()?.answer}))})();`)
 assert.deepEqual(result,{first:42,second:42,third:42})
})
test('WeakRef deref pins a target for its current checkpoint and permits later real collection',()=>{
 const result=compare(`return(async()=>{let resource={answer:17};const ref=new WeakRef(resource);await new Promise(resolve=>setTimeout(resolve,0));const value=ref.deref().answer;resource=null;gc();const pinned=ref.deref()?.answer;await Promise.resolve();gc();const microtask=ref.deref()?.answer;let collected=false;for(let n=0;n<40;n++){await new Promise(resolve=>setTimeout(resolve,0));gc();if(!ref.deref()){collected=true;break}}console.log(JSON.stringify({value,pinned,microtask,collected}))})();`)
 assert.deepEqual(result,{value:17,pinned:17,microtask:17,collected:true})
})
test('WeakRef keeps nonglobal symbols and preserves invalid-target rejection',()=>{
 compare(`return(async()=>{const ref=new WeakRef(Symbol('temporary'));gc();const first=ref.deref()?.description;await Promise.resolve();gc();const second=ref.deref()?.description;const invalid=[1,null,Symbol.for('global')].map(value=>{try{new WeakRef(value);return 'allowed'}catch(error){return error.name}});console.log(JSON.stringify({first,second,invalid}))})();`)
})
test('checkpoint retention grows across many targets and deduplicates repeated dereferences',()=>{
 const result=compare(`return(async()=>{const refs=Array.from({length:4096},(_,index)=>new WeakRef({index}));gc();let sum=0;for(const ref of refs)sum+=ref.deref().index;for(let n=0;n<100000;n++)refs[0].deref();await Promise.resolve();gc();const last=refs.at(-1).deref()?.index;await new Promise(resolve=>setTimeout(resolve,0));gc();console.log(JSON.stringify({sum,last,collected:refs.every(ref=>ref.deref()===undefined)}))})();`)
 assert.equal(result.sum,8386560);assert.equal(result.last,4095);assert.equal(result.collected,true)
})
test('FinalizationRegistry callbacks wait until kept targets become unreachable in a later checkpoint',()=>{
 const result=compare(`return(async()=>{const finalized=[],registry=new FinalizationRegistry(value=>finalized.push(value)),refs=[];Array.from({length:4},(_,index)=>{const target={index};refs.push(new WeakRef(target));registry.register(target,index)});gc();await Promise.resolve();gc();const before=finalized.length,live=refs.map(ref=>ref.deref()?.index);for(let n=0;n<40&&finalized.length<4;n++){await new Promise(resolve=>setTimeout(resolve,0));gc()}console.log(JSON.stringify({before,live,finalized:finalized.sort()}))})();`)
 assert.deepEqual(result,{before:0,live:[0,1,2,3],finalized:[0,1,2,3]})
})

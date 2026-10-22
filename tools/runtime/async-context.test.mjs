import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
const checked=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.split('\n')[0])}
const invoke=source=>spawnSync(binary,['resolve-evaluate',source],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024})
function compare(source){const expected=checked(spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024}));const actual=checked(invoke(source));assert.deepEqual(actual,expected);return actual}
const imports=`const {AsyncLocalStorage}=await import('node:async_hooks');const a=new AsyncLocalStorage(),b=new AsyncLocalStorage();const store=()=>[a.getStore()??null,b.getStore()??null];`

test('async context survives intrinsic await, nested stores and promise chains without changing identity',()=>{
 compare(`return (async()=>{${imports}
  const values=[];const object={identity:true};const promised=Promise.resolve(object);Object.defineProperty(promised,'then',{get(){throw new Error('overridden then must not run');}});
  const task=a.run('outer',()=>b.run('inner',async()=>{values.push(store());await promised;values.push(store());await 1;values.push(store());await Promise.resolve().then(()=>values.push(store())).finally(()=>values.push(store()));return object;}));
  const same=a.run('same',()=>task)===task;const result=await task;values.push(store());let error;
  try{a.run('throw',()=>{throw object;});}catch(value){error=value===object;}
  console.log(JSON.stringify({values,same,result:result===object,error,after:store()}));
 })();`)
})

test('overlapping scopes and reactions to a shared promise use registration context',()=>{
 compare(`return (async()=>{${imports}
  const release=Promise.withResolvers();const tasks=Array.from({length:32},(_,id)=>a.run(id,()=>b.run('b'+id,async()=>{const first=store();await release.promise;await Promise.resolve();return[first,store()];})));
  const reactions=['alpha','beta'].map(value=>a.run(value,()=>release.promise.then(()=>store())));
  a.run('resolver',()=>release.resolve());const result=await Promise.all(tasks),registered=await Promise.all(reactions);
  console.log(JSON.stringify({result,registered,after:store()}));
 })();`)
})

test('timers, microtasks, file, DNS, codec and child callbacks preserve the registering store',()=>{
 compare(`return (async()=>{${imports}const fs=await import('node:fs'),dns=await import('node:dns'),z=await import('node:zlib'),cp=await import('node:child_process');
  const tasks=['one','two'].map(value=>a.run(value,async()=>{
   const values=[];const record=label=>values.push([label,a.getStore()]);
   await Promise.all([
    new Promise(resolve=>setTimeout(()=>{record('timer');resolve();},1)),
    new Promise(resolve=>queueMicrotask(()=>{record('microtask');resolve();})),
    new Promise(resolve=>process.nextTick(()=>{record('nextTick');resolve();})),
    new Promise((resolve,reject)=>fs.stat('/proc/version',e=>{record('file');e?reject(e):resolve();})),
    new Promise((resolve,reject)=>dns.lookup('localhost',e=>{record('dns');e?reject(e):resolve();})),
    new Promise((resolve,reject)=>z.gzip('context',e=>{record('codec');e?reject(e):resolve();})),
    new Promise((resolve,reject)=>{const child=cp.spawn('/bin/sh',['-c','printf context']);child.stdout.on('data',()=>record('stdout'));child.on('error',reject);child.on('close',()=>{record('child');resolve();});}),
   ]);record('after');return values.sort((a,b)=>a[0].localeCompare(b[0]));
  }));console.log(JSON.stringify({values:await Promise.all(tasks),after:store()}));
 })();`)
})

test('bind and snapshot capture real independent contexts while preserving receivers and failures',()=>{
 compare(`return (async()=>{${imports}
  const receiver={name:'receiver'};const fn=function(first,second){return{store:store(),receiver:this.name,args:[first,second]};};
  const bound=a.run('captured',()=>b.run('second',()=>AsyncLocalStorage.bind(fn))),snapshot=a.run('snapshot',()=>AsyncLocalStorage.snapshot());
  const values=a.run('caller',()=>[bound.call(receiver,1,2),snapshot(()=>store())]);
  let thrown=false;try{snapshot(()=>{throw new Error('control');});}catch(e){thrown=e.message==='control';}
  console.log(JSON.stringify({values,length:bound.length,distinct:bound!==fn,thrown,after:store()}));
 })();`)
})

test('default values, enterWith, disable, exit and disposable scopes match current Node',()=>{
 compare(`return (async()=>{${imports}
  const named=new AsyncLocalStorage({name:42,defaultValue:'default'}),values=[named.name,named.getStore()];
  a.enterWith('entered');values.push(store());a.run('nested',()=>{b.enterWith('preserved');values.push(store());});values.push(store());
  a.exit(()=>values.push(store()));values.push(store());a.disable();values.push(store());
  const scope=named.withScope('scope');values.push(named.getStore());await Promise.resolve();values.push(named.getStore());scope.dispose();scope[Symbol.dispose]();values.push(named.getStore());
  const invalid=[];for(const options of [null,1,[],()=>{}])try{new AsyncLocalStorage(options);invalid.push('ok');}catch(e){invalid.push([e.name,e.code]);}
  console.log(JSON.stringify({values,invalid}));
 })();`)
})

test('unreachable promise reactions and stores can be collected as a cycle',()=>{
 compare(`return (async()=>{${imports}
  let ref;(()=>{const storage=new AsyncLocalStorage();const store={};const promise=new Promise(()=>{});store.promise=promise;storage.run(store,()=>promise.then(()=>storage.getStore()));ref=new WeakRef(store);})();
  await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));gc();
  console.log(JSON.stringify({collected:ref.deref()===undefined}));
 })();`)
})

test('pending native callbacks retain their store and release it after delivery',()=>{
 compare(`return (async()=>{${imports}
  let weak;const pending=a.run({id:'retained'},()=>new Promise(resolve=>{weak=new WeakRef(a.getStore());setTimeout(()=>resolve(a.getStore()?.id),5);}));
  gc();const retained=weak.deref()!==undefined,delivered=await pending;
  for(let round=0;round<40;round++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}
  console.log(JSON.stringify({retained,delivered,collected:weak.deref()===undefined}));
 })();`)
})

test('async generators and thenable assimilation preserve their continuation contexts',()=>{
 compare(`return (async()=>{${imports}
  const gate=Promise.withResolvers();async function* generate(){await gate.promise;yield store();await Promise.resolve();yield store();return store();}
  const iterator=generate(),pending=['first','second','third'].map(value=>a.run(value,()=>iterator.next()));a.run('resolver',()=>gate.resolve());
  const result=await Promise.all(pending);const assimilated=await a.run('thenable',async()=>await{then(resolve){resolve(store());}});
  console.log(JSON.stringify({result,assimilated,after:store()}));
 })();`)
})

test('real HTTP client and server callbacks run in their own registration contexts',()=>{
 compare(`return (async()=>{${imports}const http=await import('node:http');const values=[];
  const server=a.run('server',()=>http.createServer((request,response)=>{values.push(['request',a.getStore()]);response.end('context');}));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{await a.run('client',()=>new Promise((resolve,reject)=>{http.get('http://127.0.0.1:'+server.address().port+'/',response=>{values.push(['response',a.getStore()]);response.on('data',()=>values.push(['data',a.getStore()]));response.on('end',()=>{values.push(['end',a.getStore()]);resolve();});}).on('error',reject);}));}
  finally{await new Promise(resolve=>server.close(resolve));}
  console.log(JSON.stringify({values,after:store()}));
 })();`)
})

test('the actual AgentRegistry retains initiating agents across awaits and overlapping runs',()=>{
 const agent=new URL('../../deepseek-harness/packages/core/agent/lib/index.js',import.meta.url).pathname
 const cordis=createRequire(agent).resolve('@deepseek-ai/cordis')
 const value=compare(`return (async()=>{const{Context}=await import(${JSON.stringify(cordis)}),{default:Registry}=await import(${JSON.stringify(agent)});
  const ctx=new Context(),fiber=await ctx.plugin(Registry),agents=ctx.agents,alpha={id:'alpha'},beta={id:'beta'};
  try{const results=await Promise.all([alpha,beta].map(agent=>agents.withInitiator(agent,async()=>{const before=agents.requireInitiator()===agent;await Promise.resolve();await new Promise(resolve=>setTimeout(resolve,1));return{before,after:agents.requireInitiator()===agent};})));
   let absent=false;try{agents.requireInitiator();}catch(e){absent=e.message==='no initiating agent is active';}console.log(JSON.stringify({results,absent}));
  }finally{await fiber.dispose();}
 })();`);assert.deepEqual(value,{results:[{before:true,after:true},{before:true,after:true}],absent:true})
})

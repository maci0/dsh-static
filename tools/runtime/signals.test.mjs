import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
const run=(native,source)=>spawnSync(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:5000})
const compare=source=>{
  const expected=run(false,source),actual=run(true,source)
  assert.ifError(expected.error);assert.ifError(actual.error)
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  assert.equal(actual.signal,null)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
}

test('real process signals reach listeners with Node arguments and once/removal behavior',()=>{
  compare(`return(async()=>{const records=[];const done=Promise.withResolvers();const guard=setTimeout(()=>{throw Error('signal deadline')},1000);
    const ordinary=(...args)=>records.push(['ordinary',...args]);process.on('SIGUSR2',ordinary);
    process.once('SIGUSR2',(...args)=>{records.push(['once',...args]);queueMicrotask(()=>{process.off('SIGUSR2',ordinary);process.once('SIGUSR2',(...args)=>{records.push(['next',...args]);done.resolve()});process.kill(process.pid,'SIGUSR2')})});
    process.kill(process.pid,'SIGUSR2');await done.promise;clearTimeout(guard);console.log(JSON.stringify({records,count:process.listenerCount('SIGUSR2')}));})()`)
})

test('removing signal listeners restores actual default termination like Node',()=>{
  for(const mode of ['off','all','all-events','once']){
    const source=`const keep=setInterval(()=>{},1000),fn=()=>{};if(${JSON.stringify(mode)}==='once'){process.once('SIGTERM',()=>setTimeout(()=>process.kill(process.pid,'SIGTERM'),5));process.kill(process.pid,'SIGTERM');}else{process.on('SIGTERM',fn);if(${JSON.stringify(mode)}==='off')process.off('SIGTERM',fn);else if(${JSON.stringify(mode)}==='all-events')process.removeAllListeners();else process.removeAllListeners('SIGTERM');process.kill(process.pid,'SIGTERM');}`
    for(const native of [false,true]){const result=run(native,source);assert.ifError(result.error);assert.equal(result.signal,'SIGTERM',result.stderr);assert.equal(result.status,null)}
  }
})

test('signal watches alone do not keep the native event loop alive like Node',()=>{
  compare(`process.on('SIGUSR2',()=>{throw Error('unexpected signal')});console.log(JSON.stringify({listeners:process.listenerCount('SIGUSR2')}));`)
})

test('uncatchable signals reject registration with real libuv errors like Node',()=>{
  compare(`const results=[];for(const name of ['SIGKILL','SIGSTOP']){try{process.on(name,()=>{});results.push('unexpected')}catch(error){results.push([error.name,error.code,error.errno,error.syscall,process.listenerCount(name)])}}console.log(JSON.stringify(results));`)
})

test('native signal callbacks preserve watcher creation async context through awaits like Node',()=>{
  compare(`return import('node:async_hooks').then(async({AsyncLocalStorage})=>{const storage=new AsyncLocalStorage(),records=[];let first;const done=Promise.withResolvers();
    storage.run('creation',()=>process.on('SIGUSR2',first=async()=>{const before=storage.getStore();await Promise.resolve();records.push([before,storage.getStore()]);process.removeAllListeners('SIGUSR2');storage.run('replacement',()=>process.once('SIGUSR2',()=>{records.push(storage.getStore());done.resolve()}));process.kill(process.pid,'SIGUSR2')}));
    const guard=setTimeout(()=>{throw Error('signal context deadline')},1000);storage.run('sender',()=>process.kill(process.pid,'SIGUSR2'));await done.promise;clearTimeout(guard);console.log(JSON.stringify(records));});`)
})

test('throwing native signal listeners fail the owning application and drain its handles',()=>{
  const source=`process.on('SIGUSR2',()=>{throw Error('owned signal failure')});setTimeout(()=>{},1000);process.kill(process.pid,'SIGUSR2');`
  for(const native of [false,true]){const result=run(native,source);assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/owned signal failure/)}
})

test('EventEmitter bulk removal emits reverse removal events for strings, symbols and explicit undefined like Node',()=>{
  compare(`return import('node:events').then(({EventEmitter})=>{const emitter=new EventEmitter(),symbol=Symbol('owned'),events=[];function a(){}function b(){}function c(){}
    emitter.on('removeListener',(name,fn)=>events.push([String(name),(fn.listener||fn)===a?'a':(fn.listener||fn)===b?'b':(fn.listener||fn)===c?'c':'unexpected']));emitter.on('x',a);emitter.once('x',b);emitter.on(symbol,c);emitter.on(undefined,a);
    emitter.removeAllListeners(undefined);const undefinedCount=emitter.listenerCount(undefined);emitter.removeAllListeners('x');emitter.removeAllListeners();
    console.log(JSON.stringify({events,undefinedCount,remaining:emitter.eventNames().length}));});`)
})

test('native runtime thread metadata keeps Worker signal registration and teardown away from the main owner',()=>{
  const worker=`import{parentPort,threadId,isMainThread}from'node:worker_threads';process.on('SIGUSR2',()=>{throw Error('Worker received process signal')});process.on('SIGTERM',()=>{});process.removeAllListeners('SIGTERM');parentPort.postMessage({id:threadId,main:isMainThread});`
  const source=`const {Worker}=await import('node:worker_threads');const done=Promise.withResolvers();process.once('SIGUSR2',(...args)=>done.resolve(args));
    const workers=await Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{let value;const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(${JSON.stringify(worker)})),{execArgv:[]});worker.once('message',v=>value=v);worker.once('error',reject);worker.once('exit',code=>code===0?resolve(value):reject(Error('Worker exit')))})));
    const guard=setTimeout(()=>{throw Error('main signal deadline')},1000);process.kill(process.pid,'SIGUSR2');const args=await done.promise;clearTimeout(guard);console.log(JSON.stringify({args,workers:workers.sort((a,b)=>a.id-b.id),main:0}));`
  const expected=spawnSync(process.execPath,['--input-type=module','--eval',source],{encoding:'utf8',timeout:5000})
  const actual=spawnSync(new URL('./.build/fixture-signal-threads',import.meta.url).pathname,[],{encoding:'utf8',timeout:5000})
  assert.ifError(expected.error);assert.ifError(actual.error);assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
  assert.match(actual.stdout,/main signal ownership and four Worker runtime cleanups preserved native descriptor counts/)
})

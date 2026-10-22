import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
const invoke = (...args) => spawnSync(binary, args, { encoding: 'utf8', timeout: 10_000 })

test('native message endpoints retain FIFO queues across runtime migration and race-safe closure', () => {
  const result=spawnSync(new URL('./.build/fixture-message-port-threads',import.meta.url).pathname,[],{encoding:'utf8',timeout:20_000})
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/4160 FIFO messages crossed native runtime owners; 64000 shared increments, 2048 concurrent endpoint transfers, transferred endpoint queues, 2048-port chains\/rings, close races and native allocation\/descriptor cleanup passed/)
})

const comparePortOwners = publicPorts => {
  const control=new URL('./fixtures/message-port-runtime-control.mjs',import.meta.url).href
  const call=publicPorts?'module.runPublic(id,{incoming,outgoing})':"module.run(id,{listen:fn=>incoming.on('message',fn),send:value=>outgoing.postMessage(value),end:()=>outgoing.close(),close:()=>incoming.close()})"
  const worker=`import {parentPort,workerData} from 'node:worker_threads';const {id,incoming,outgoing,url}=workerData;const module=await import(url);const result=await ${call};parentPort.postMessage(result);`
  const source=`const {Worker,MessageChannel}=await import('node:worker_threads');const channels=Array.from({length:4},()=>new MessageChannel());
    const values=await Promise.all(channels.map((channel,index)=>new Promise((resolve,reject)=>{
      const incoming=channels[(index+3)%4].port2,outgoing=channel.port1;
      const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(${JSON.stringify(worker)})),{execArgv:[],workerData:{id:index+1,incoming,outgoing,url:${JSON.stringify(control)}},transferList:[incoming,outgoing]});let value;
      worker.on('message',message=>value=message);worker.once('error',reject);worker.once('exit',code=>code===0&&value?resolve(value):reject(Error('reference port worker exit')));
    })));
    if(values.some(value=>value.pid!==process.pid))throw Error('ports must connect real threads in this process');
    console.log(JSON.stringify(values.map(({pid,...value})=>value).sort((a,b)=>a.id-b.id)));`
  const expected=spawnSync(process.execPath,['--input-type=module','--eval',source],{encoding:'utf8',timeout:20_000})
  const actual=spawnSync(new URL('./.build/fixture-message-port-runtimes',import.meta.url).pathname,[control,...publicPorts?['--public']:[]],{encoding:'utf8',timeout:20_000})
  assert.ifError(expected.error);assert.ifError(actual.error)
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  const values=actual.stdout.split('\n').filter(line=>line.startsWith('{')).map(line=>{const {pid,...value}=JSON.parse(line);return value}).sort((a,b)=>a.id-b.id)
  assert.deepEqual(values,JSON.parse(expected.stdout))
  assert.match(actual.stdout,/four actual embedded runtimes exchanged native port messages and released their descriptors/)
}
test('the actual embedded loops exchange native port graphs between four private runtimes like Node Workers', () => comparePortOwners(false))
test('public MessagePorts transfer reply endpoints and graphs between four actual embedded runtimes like Node Workers', () => comparePortOwners(true))

test('native clone packets outlive the sender and share atomic storage across four native threads', () => {
  const result=spawnSync(new URL('./.build/fixture-clone-threads',import.meta.url).pathname,[],{encoding:'utf8',timeout:20_000})
  assert.ifError(result.error)
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/64 native serialized graphs survived their sender; four native readers shared 64000 atomic increments/)
})

test('structured clone transfers ArrayBuffers and preserves resizable buffers and aliases like Node', () => {
  const source=`const buffer=new ArrayBuffer(12,{maxByteLength:24}),unused=new ArrayBuffer(3),empty=new ArrayBuffer(0);
    const view=new Uint8Array(buffer,2,4),data=new DataView(buffer,1,7);view[0]=42;
    const source={buffer,view,data,again:view};source.self=source;
    const copy=structuredClone(source,{transfer:[buffer,unused,empty]});
    let detachedData;try{data.byteLength;}catch(error){detachedData=error.name;}
    copy.view[0]=17;copy.buffer.resize(20);
    console.log(JSON.stringify({sourceLength:buffer.byteLength,sourceView:view.length,detachedData,unused:unused.byteLength,empty:empty.detached,
      cycle:copy.self===copy,viewAlias:copy.again===copy.view,backing:copy.view.buffer===copy.buffer&&copy.data.buffer===copy.buffer,
      byte:copy.view[0],length:copy.buffer.byteLength,max:copy.buffer.maxByteLength,resizable:copy.buffer.resizable,offset:copy.view.byteOffset,dataLength:copy.data.byteLength}));`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('failed structured clones validate transfer lists without partially detaching buffers like Node', () => {
  const source=`return import('node:worker_threads').then(wt=>{
    const results=[];
    const attempt=(make,list,value)=>{const first=new ArrayBuffer(4),other=make();try{structuredClone(value??{first},{transfer:list(first,other)});results.push('unexpected');}catch(error){results.push([error.name,error.code,first.byteLength]);}};
    attempt(()=>({}), (a,b)=>[a,b]);
    attempt(()=>null, a=>[a,a]);
    attempt(()=>new SharedArrayBuffer(4),(a,b)=>[a,b]);
    attempt(()=>{const b=new ArrayBuffer(4);wt.markAsUntransferable(b);return b;},(a,b)=>[a,b]);
    attempt(()=>{const b=new ArrayBuffer(4);b.transfer();return b;},(a,b)=>[a,b]);
    attempt(()=>null,a=>[a],{fn(){}});
    const buffer=new ArrayBuffer(4);try{structuredClone({get value(){throw Error('getter failed');}},{transfer:[buffer]});}catch(error){results.push([error.message,buffer.byteLength]);}
    console.log(JSON.stringify(results));});`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('SharedArrayBuffer clones share bytes and retain graph and view identities like Node', () => {
  const source=`const shared=new SharedArrayBuffer(16),view=new Int32Array(shared),data=new DataView(shared,4,8);view[0]=42;
    const graph={shared,view,data,again:shared,map:new Map([[shared,view]]),set:new Set([shared])};graph.self=graph;
    const copy=structuredClone(graph);Atomics.add(copy.view,0,5);copy.data.setInt32(0,1234,true);
    console.log(JSON.stringify({different:copy.shared!==shared,kind:copy.shared instanceof SharedArrayBuffer,cycle:copy.self===copy,
      alias:copy.again===copy.shared,backing:copy.view.buffer===copy.shared&&copy.data.buffer===copy.shared,
      map:copy.map.get(copy.shared)===copy.view,set:copy.set.has(copy.shared),source:Atomics.load(view,0),data:view[1],length:copy.shared.byteLength}));`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('transfer detachment observes getter effects and detachability changes like Node', () => {
  const source=`return import('node:worker_threads').then(({markAsUntransferable})=>{
    const results=[];
    for(const action of ['mark','detach','throw']) {
      const a=new ArrayBuffer(4),b=new ArrayBuffer(4);
      try {structuredClone({get x(){if(action==='mark')markAsUntransferable(a);else if(action==='detach')a.transfer();else throw Error('getter');return 1;}},{transfer:[b,a]});results.push([action,'ok',a.detached,b.detached]);}
      catch(error){results.push([action,error.name,error.code,a.detached,b.detached]);}
    }
    console.log(JSON.stringify(results));});`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('structured clone preserves own array properties and prototype-named keys without copying inherited indices like Node', () => {
  const source=`const array=new Array(3),value={answer:42};Object.setPrototypeOf(array,Object.assign(Object.create(Array.prototype),{0:'inherited'}));
    array[2]=value;array.extra=value;Object.defineProperty(array,'__proto__',{value:value,enumerable:true});
    const record=JSON.parse('{"__proto__":{"private":true},"constructor":7}');const copy=structuredClone({array,record});
    console.log(JSON.stringify({length:copy.array.length,hole:!Object.hasOwn(copy.array,'0'),alias:copy.array[2]===copy.array.extra&&copy.array.extra===copy.array.__proto__,
      arrayPrototype:Object.getPrototypeOf(copy.array)===Array.prototype,recordPrototype:Object.getPrototypeOf(copy.record)===Object.prototype,
      ownPrototype:Object.hasOwn(copy.record,'__proto__'),private:copy.record.__proto__.private,constructor:copy.record.constructor}));`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('native scheduler fibers, exceptions and async-local stores stay on their owning OS threads', () => {
  const result = spawnSync(new URL('./.build/fixture-scheduler-threads', import.meta.url).pathname, [], { encoding: 'utf8', timeout: 20_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /2048 real timer waits across 64 fibers on eight native threads preserved argv, exception cells and async-local stores through owner cleanup/)
  assert.match(result.stdout, /136 real callback renames preserved their owners; 128 abandoned captures released on their runtime threads, native threads and descriptors returned to baseline/)
})

test('the actual embedded entry isolates concurrent full runtimes and releases their native descriptors like Node workers', () => {
  const control = new URL('./fixtures/runtime-threads-control.mjs', import.meta.url).href
  const workerSource = `import {parentPort,workerData} from 'node:worker_threads';const module=await import(workerData.url);parentPort.postMessage(await module.run(workerData.id));`
  const source = `const {Worker}=await import('node:worker_threads');
    const values=await Promise.all([1,2,3,4].map(id=>new Promise((resolve,reject)=>{
      const worker=new Worker(new URL('data:text/javascript,'+encodeURIComponent(${JSON.stringify(workerSource)})),{execArgv:[],workerData:{id,url:${JSON.stringify(control)}}});let value;
      worker.on('message',message=>value=message);worker.once('error',reject);
      worker.once('exit',code=>code===0&&value?resolve(value):reject(new Error('reference worker failed')));
    })));
    if(values.some(value=>value.pid!==process.pid))throw new Error('worker must share its parent process');
    console.log(JSON.stringify(values.map(({pid,...value})=>value).sort((a,b)=>a.id-b.id)));`
  const expected = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 30_000 })
  const actual = spawnSync(new URL('./.build/fixture-runtime-threads', import.meta.url).pathname, [control], { encoding: 'utf8', timeout: 30_000 })
  assert.ifError(expected.error); assert.ifError(actual.error)
  assert.equal(expected.status, 0, expected.stderr); assert.equal(actual.status, 0, actual.stderr)
  const values = actual.stdout.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)).map(({pid,...value})=>value).sort((a,b)=>a.id-b.id)
  assert.deepEqual(values, JSON.parse(expected.stdout))
  assert.match(actual.stdout, /four actual embedded runtimes completed on private native threads without descriptor growth/)
})

test('embedded runtime cleanup runs on its owning thread in reverse registration order before the host resumes', () => {
  const result = invoke('evaluate', 'dshTestRegisterRuntimeCleanup();')
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'runtime cleanup second\nruntime cleanup first\nnative host completed\n')
})

test('failed runtime shutdown drains actual native work on its owning thread before releasing the engine', () => {
  const result = invoke('evaluate', `dshTestQueueNativeShutdownWork(()=>{throw new Error('must not execute during cleanup')});throw new Error('native shutdown control');`)
  assert.ifError(result.error)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /native shutdown control/)
  assert.doesNotMatch(result.stderr, /must not execute during cleanup/)
  assert.equal(result.stdout, 'native request drained before runtime release\n')
})

test('unported Worker construction refuses before executing a worker file on the caller thread', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-worker-refusal-'))
  try {
    const entry = join(root, 'worker.cjs')
    writeFileSync(entry, 'globalThis.__workerCallerMutation=42;')
    const result = invoke('evaluate', `return import('node:worker_threads').then(wt=>{let code;try{new wt.Worker(${JSON.stringify(entry)})}catch(error){code=error.code}console.log(JSON.stringify({code,main:wt.isMainThread,thread:wt.threadId,mutated:globalThis.__workerCallerMutation??null}))});`)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), { code: 'ERR_NOT_IMPLEMENTED', main: true, thread: 0, mutated: null })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('main-thread worker metadata and environment-data storage preserve Node identities and deletion', () => {
  const source = `return import('node:worker_threads').then(wt=>{const key={},value={n:42};wt.setEnvironmentData(key,value);wt.setEnvironmentData('name',0);const before=[wt.getEnvironmentData(key)===value,wt.getEnvironmentData('name')];value.n++;const changed=wt.getEnvironmentData(key).n;wt.setEnvironmentData(key,undefined);wt.setEnvironmentData(NaN,7);console.log(JSON.stringify({before,changed,deleted:wt.getEnvironmentData(key)===undefined,nan:wt.getEnvironmentData(NaN),main:wt.isMainThread,thread:wt.threadId,parent:wt.parentPort,data:wt.workerData,limits:wt.resourceLimits,shared:Symbol.keyFor(wt.SHARE_ENV)??null}))});`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding: 'utf8', timeout: 10000 })
  const actual = invoke('evaluate', source)
  assert.ifError(expected.error); assert.ifError(actual.error)
  assert.equal(expected.status, 0, expected.stderr); assert.equal(actual.status, 0, actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]), JSON.parse(expected.stdout))
})

test('latest scriptc links the embedded runtime into a static executable', () => {
  const result = invoke('control', 'two words', '雪')
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  const lines = result.stdout.trim().split('\n')
  assert.deepEqual(JSON.parse(lines[0]), {
    answer: 42, version: '3.54.1', found: 'native runtime', read: 'persisted',
    args: ['control', 'two words', '雪'],
  })
  assert.deepEqual(lines.slice(1), ['embedded timer completed', 'native host completed'])
  const headers = spawnSync('readelf', ['-l', binary], { encoding: 'utf8' })
  assert.equal(headers.status, 0, headers.stderr)
  assert.doesNotMatch(headers.stdout, /INTERP/)
})

test('the native host preserves the embedded exit code', () => {
  const result = invoke('exit-code')
  assert.equal(result.error, undefined)
  assert.equal(result.status, 37, result.stderr)
  assert.equal(result.stdout, '')
})

test('error stacks retain the message and call frames for plugin diagnostics', () => {
  const result = invoke('evaluate', `function diagnosticFrame() { return new Error('diagnostic control'); } const error = diagnosticFrame(); if (!error.stack.startsWith('Error: diagnostic control\\n') || !error.stack.includes('diagnosticFrame (<input>:') || error.stack.includes('[object CallSite]')) throw new Error('missing error context: ' + error.stack); console.log(error.stack.split('\\n')[0]);`)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'Error: diagnostic control\nnative host completed\n')
})

test('uncaught microtask diagnostics preserve the real engine call frames', () => {
  const result = invoke('evaluate', `queueMicrotask(function microtaskDiagnosticFrame() { throw new Error('microtask diagnostic control'); });`)
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Uncaught Error: microtask diagnostic control/)
  assert.match(result.stderr, /microtaskDiagnosticFrame/)
})

test('system error lookup and fresh maps match the current Node runtime', () => {
  const source = `return import('node:util').then(util => {
    const map = util.getSystemErrorMap();
    const known = [...map].sort((a, b) => a[0] - b[0]).map(([code]) => [code, util.getSystemErrorName(code), util.getSystemErrorMessage(code)]);
    const unknown = [-999999, -2147483648, -2147483649, -9007199254740991].map(code => [util.getSystemErrorName(code), util.getSystemErrorMessage(code)]);
    const invalid = [0, -0, 1, NaN, Infinity, -Infinity, -1.5, -9007199254740992, 'ENOENT', undefined, null, 1n].map(value => {
      try { util.getSystemErrorName(value); return 'unexpected'; } catch (error) { return [error.name, error.code]; }
    });
    const first = known[0][0]; map.get(first)[0] = 'mutated'; map.clear();
    console.log(JSON.stringify({known, unknown, invalid, fresh: util.getSystemErrorMap().get(first)}));
  });`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding: 'utf8', timeout: 10_000 })
  const actual = invoke('evaluate', source)
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]), JSON.parse(expected.stdout))
})

for (const value of ['42', 'Promise.resolve("/module.mjs")', '"/module\\0.mjs"']) {
  test(`module resolver rejects invalid native boundary values: ${value}`, () => {
    const result = invoke('evaluate', `globalThis[Symbol.for('dsh.module-host')].setResolver(() => ${value}); return import('/__dsh_fixture__/entry.mjs').catch(error => console.log(error.name));`)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'TypeError\nnative host completed\n')
  })
}

test('native dependency names load their actual module code', () => {
  const result = invoke('packages')
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n')[0]), [
    'sharp/lib', 'node-pty/lib', 'koffi', 'chokidar', '@opentelemetry/api-logs',
  ])
})

test('native tables preserve CommonJS interop and ESM import metadata', () => {
  const result = invoke('modules')
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n')[0]), {
    result: 42, url: 'file:///__dsh_fixture__/entry.mjs',
  })
})

test('CommonJS named imports use the declared facade instead of guessed runtime properties', () => {
  const result = invoke('invalid-exports')
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes('hiddenName'), result.stderr)
  assert.equal(result.stdout, '')
})

for (const [mode, message] of [['throw', 'runtime throw control'], ['reject', 'runtime rejection control']]) {
  test(`the native host fails on an embedded ${mode}`, () => {
    const result = invoke(mode)
    assert.equal(result.error, undefined)
    assert.equal(result.status, 1)
    assert.ok(result.stderr.includes(message), result.stderr)
    assert.equal(result.stdout, '')
  })
}

const lifecycleCases = {
  'natural exit': `process.on('exit', code => console.log('exit', code, process._exiting));`,
  'exit code assignment': `process.exitCode = 37; process.on('exit', code => console.log('exit', code, process.exitCode));`,
  'listener override': `process.exitCode = 37; process.on('exit', code => { console.log('exit', code); process.exitCode = 23; });`,
  'explicit exit': `process.on('beforeExit', () => console.log('unexpected')); process.on('exit', code => { console.log('exit', code); process.exitCode = 23; }); process.exit(37); console.log('unreachable');`,
  'recursive explicit exit': `process.on('exit', code => { console.log('exit', code); process.exit(19); }); process.exit(37);`,
  'listener removal and once': `const off = () => console.log('unexpected'); process.on('custom', off); process.off('custom', off); process.once('custom', () => console.log('once')); process.emit('custom'); process.emit('custom');`,
  'beforeExit timer': `let calls = 0; process.on('beforeExit', code => { console.log('before', code); if (calls++ === 0) setTimeout(() => console.log('timer'), 5); }); process.on('exit', code => console.log('exit', code));`,
  'beforeExit microtask': `process.on('beforeExit', () => Promise.resolve().then(() => console.log('microtask'))); process.on('exit', code => console.log('exit', code));`,
  'exit drops async work': `process.on('exit', () => { setTimeout(() => console.log('unexpected'), 0); console.log('exit'); });`,
  'exit listener throw': `process.on('exit', () => { throw new Error('lifecycle control'); });`,
  'beforeExit listener throw': `process.on('beforeExit', () => { throw new Error('lifecycle control'); }); process.on('exit', code => console.log('exit', code, process.exitCode));`,
  'uncaught throw': `process.on('exit', code => console.log('exit', code, process.exitCode)); throw new Error('lifecycle control');`,
  'unhandled rejection': `process.on('exit', code => console.log('exit', code, process.exitCode)); Promise.reject(new Error('lifecycle control'));`,
  'stdio completion callbacks': `process.stdout.write('雪', () => process.stderr.write('written', () => { process.exitCode = 29; }));`,
}
for (const [name, source] of Object.entries(lifecycleCases)) {
  test(`process lifecycle matches Node: ${name}`, () => {
    const expected = spawnSync(process.execPath, ['-e', source], { encoding: 'utf8', timeout: 10_000 })
    const actual = invoke('evaluate', source)
    assert.equal(expected.error, undefined)
    assert.equal(actual.error, undefined)
    assert.equal(actual.status, expected.status, actual.stderr)
    // The probe's native host continuation only runs after an implicit successful exit.
    assert.equal(actual.stdout.replace(/native host completed\n$/, ''), expected.stdout)
    if (name === 'stdio completion callbacks') assert.equal(actual.stderr, expected.stderr)
    if (expected.status === 1) assert.ok(actual.stderr.includes('lifecycle control'), actual.stderr)
  })
}


test('live CommonJS imports preserve scope, static exports, reexports, and JSON interop', () => {
  const source = `return Promise.all([import('node:fs'),import('node:os'),import('node:path')]).then(async ([fs,os,path]) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-live-cjs-'));
    try {
      fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({type:'module'}));
      fs.writeFileSync(path.join(root,'dep.cjs'),"exports.answer=40;exports['hidden'+'Name']=99;");
      fs.mkdirSync(path.join(root,'common'));
      fs.writeFileSync(path.join(root,'common/package.json'),JSON.stringify({type:'commonjs'}));
      fs.writeFileSync(path.join(root,'common/offset.cjs'),'module.exports=2;');
      fs.writeFileSync(path.join(root,'common/index.js'),"exports.result=require('../dep.cjs').answer+require('./offset.cjs');exports.file=__filename;");
      fs.writeFileSync(path.join(root,'reexport.cjs'),"module.exports=require('./dep.cjs');exports.extra=7;");
      fs.writeFileSync(path.join(root,'good.mjs'),"import{result}from'./common/index.js';export default result;");
      fs.writeFileSync(path.join(root,'bad.mjs'),"import{hiddenName}from'./dep.cjs';export default hiddenName;");
      fs.writeFileSync(path.join(root,'state.json'),'{"answer":42}');
      const dep=await import(path.join(root,'dep.cjs'));
      const nested=await import(path.join(root,'common/index.js'));
      const forwarded=await import(path.join(root,'reexport.cjs'));
      const good=await import(path.join(root,'good.mjs'));
      const json=await import(path.join(root,'state.json'),{with:{type:'json'}});
      let bad;try{await import(path.join(root,'bad.mjs'));bad='unexpected';}catch(error){bad=error.name;}
      console.log(JSON.stringify({answer:dep.answer,hidden:dep.default.hiddenName,keys:Object.keys(dep).sort(),same:dep.default===dep['module.exports'],result:nested.result,file:path.relative(root,nested.file),reexport:forwarded.answer,extra:forwarded.extra,good:good.default,json:json.default,jsonKeys:Object.keys(json).sort(),bad}));
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding:'utf8', timeout:10_000 })
  const actual = invoke('resolve-evaluate', source)
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]), JSON.parse(expected.stdout))
})

test('native source-loader boundary rejects invalid output and preserves loader errors', () => {
  const source = `const host=globalThis[Symbol.for('dsh.module-host')];const results=[];
    for(const value of [42,[42,1],['',-1],['',1.5],Promise.resolve(['',1])]){
      host.setSourceLoader(()=>value);
      try{__scr_require('/__invalid_source__.cjs');results.push('unexpected');}catch(error){results.push(error.name);}
    }
    host.setSourceLoader(()=>{throw new Error('source loader failure');});
    try{__scr_require('/__invalid_source__.cjs');results.push('unexpected');}catch(error){results.push(error.message);}
    host.setSourceLoader((key,mode)=>['module.exports='+JSON.stringify([key,mode]),1]);
    results.push(__scr_require('/__source_control__.cjs'));
    console.log(JSON.stringify(results));`
  const actual = invoke('evaluate',source)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]), [
    'TypeError','TypeError','TypeError','TypeError','TypeError','source loader failure',['/__source_control__.cjs','require'],
  ])
})

test('uncloneable objects are refused recursively by structuredClone and message ports like Node', () => {
  const source = `return import('node:worker_threads').then(wt=>{
    const results=[];
    const clone=value=>{try{const result=structuredClone(value);return {ok:true,type:Object.prototype.toString.call(result)};}catch(error){return {name:error.name,code:error.code};}};
    const factories=[()=>({answer:42}),()=>new(class Marked{constructor(){this.answer=42;}})(),()=>new Error('marked'),()=>new DOMException('marked'),()=>new Blob(['marked']),()=>[],()=>new Map(),()=>new Set(),()=>new Date(0),()=>/x/g,()=>new ArrayBuffer(8),()=>new Uint8Array([1,2]),()=>new DataView(new ArrayBuffer(8)),()=>new Number(1),()=>new String('x'),()=>new Boolean(true),()=>Object(1n)];
    for(const make of factories){const value=make();results.push(clone(value));results.push(wt.markAsUncloneable(value));results.push(clone(value));results.push(clone({value}));}
    const marked={secret:'private'};wt.markAsUncloneable(marked);
    for(const value of [[marked],new Map([[marked,1]]),new Map([[1,marked]]),new Set([marked]),{nested:{marked}}]) results.push(clone(value));
    const channel=new wt.MessageChannel();
    try{channel.port1.postMessage(marked);results.push('unexpected');}catch(error){results.push([error.name,error.code]);}
    results.push(wt.receiveMessageOnPort(channel.port2));channel.port1.close();channel.port2.close();
    console.log(JSON.stringify(results));
  });`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('transferability markers persist for objects and ignore primitives like Node', () => {
  const source=`return import('node:worker_threads').then(wt=>{
    const results=[];
    for(const value of [undefined,null,0,'text',false,1n,Symbol('x'),()=>{}, {},[],new ArrayBuffer(8)]){
      results.push(wt.isMarkedAsUntransferable(value));results.push(wt.markAsUntransferable(value));results.push(wt.isMarkedAsUntransferable(value));results.push(wt.markAsUncloneable(value));
    }
    const buffer=new ArrayBuffer(8);wt.markAsUntransferable(buffer);
    try{structuredClone({buffer},{transfer:[buffer]});results.push('unexpected');}catch(error){results.push([error.name,error.code,buffer.byteLength]);}
    console.log(JSON.stringify(results));
  });`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('abort listeners resist stopped propagation, dispose safely, and handle already-aborted signals like Node', () => {
  const source=`return import('node:events').then(async events=>{
    const results=[];
    const record=(name,signal)=>function(event){results.push([name,this===signal,event instanceof Event,event.type,event.target===signal,event.currentTarget===signal,event.eventPhase,event.isTrusted]);};
    const controller=new AbortController();
    controller.signal.addEventListener('abort',event=>{results.push('stop');event.stopImmediatePropagation();});
    controller.signal.addEventListener('abort',()=>results.push('unexpected ordinary listener'));
    const kept=events.addAbortListener(controller.signal,record('resistant',controller.signal));
    const removed=events.addAbortListener(controller.signal,()=>results.push('unexpected disposed listener'));
    results.push(Object.getPrototypeOf(kept)===null,typeof kept[Symbol.dispose]);
    removed[Symbol.dispose]();removed[Symbol.dispose]();controller.abort();controller.abort();kept[Symbol.dispose]();
    const signal=AbortSignal.abort();
    events.addAbortListener(signal,record('already',signal));
    events.addAbortListener(signal,()=>results.push('unexpected canceled microtask'))[Symbol.dispose]();
    results.push('synchronous');await Promise.resolve();
    for(const value of [undefined,null,false,1,{}, {aborted:false}]){try{events.addAbortListener(value,()=>{});results.push('unexpected');}catch(error){results.push([error.name,error.code]);}}
    try{events.addAbortListener(new AbortController().signal,42);}catch(error){results.push([error.name,error.code]);}
    console.log(JSON.stringify(results));
  });`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('structured cloning preserves repeated objects and shared backing buffers like Node', () => {
  const source=`const boxed=new Number(42),date=new Date(17),regexp=/native/gi,buffer=new ArrayBuffer(12);
    const view=new Uint16Array(buffer,2,3),data=new DataView(buffer,1,8);view[0]=1234;
    const source={boxed,again:boxed,date,secondDate:date,regexp,secondRegExp:regexp,buffer,view,data};
    const copy=structuredClone(source);
    copy.view[0]=4321;
    console.log(JSON.stringify({boxed:copy.boxed.valueOf(),boxedAlias:copy.boxed===copy.again,date:copy.date.getTime(),dateAlias:copy.date===copy.secondDate,regexp:copy.regexp.source,flags:copy.regexp.flags,regexpAlias:copy.regexp===copy.secondRegExp,backing:copy.view.buffer===copy.buffer&&copy.data.buffer===copy.buffer,viewOffset:copy.view.byteOffset,dataOffset:copy.data.byteOffset,dataLength:copy.data.byteLength,sourceValue:view[0],copyValue:copy.view[0],independent:copy.buffer!==buffer}));`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10_000})
  const actual=invoke('evaluate',source)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('stream default high-water marks update real new stream instances and validate changes like Node',()=>{
 const source=`return import('node:stream').then(stream=>{
  const results=[],created=[];
  const snapshot=()=>{const values=[];for(const objectMode of [false,true]){const read=new stream.Readable({objectMode,read(){}}),write=new stream.Writable({objectMode,write(chunk,encoding,done){done();}}),duplex=new stream.Duplex({objectMode,read(){},write(chunk,encoding,done){done();}});created.push(read,write,duplex);values.push([stream.getDefaultHighWaterMark(objectMode),read.readableHighWaterMark,write.writableHighWaterMark,duplex.readableHighWaterMark,duplex.writableHighWaterMark]);}return values;};
  results.push(snapshot());
  for(const [mode,value]of [[false,12],[true,3],[false,0],[true,0]]){results.push(stream.setDefaultHighWaterMark(mode,value));results.push(snapshot());}
  for(const value of [undefined,null,'1',1n,{},NaN,Infinity,-1,1.5,9007199254740992])try{stream.setDefaultHighWaterMark(false,value);results.push('unexpected');}catch(error){results.push([error.name,error.code]);}
  const explicit=new stream.Readable({highWaterMark:17,read(){}});created.push(explicit);results.push(explicit.readableHighWaterMark);results.push(created[0].readableHighWaterMark);
  for(const value of created)value.destroy();console.log(JSON.stringify(results));
 });`;
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:5000});
 const actual=invoke('evaluate',source);
 assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr);
 assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout));
})

test('util.aborted validates asynchronously and resolves only on actual abort despite stopped propagation',()=>{
 const source=`return import('node:util').then(async util=>{
  const results=[];
  const capture=async(signal,resource)=>{try{const value=util.aborted(signal,resource);results.push(value instanceof Promise);await value;return 'resolved';}catch(error){return [error.name,error.code];}};
  for(const signal of [undefined,null,{},false,{aborted:false},Object.create(AbortSignal.prototype)])results.push(await capture(signal,{}));
  for(const resource of [undefined,null,false,0,'value',Symbol('resource')])results.push(await capture(AbortSignal.abort(),resource));
  for(const resource of [{},[],()=>{}]){
   const controller=new AbortController();controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());let settled=false;
   const pending=util.aborted(controller.signal,resource).then(value=>{settled=true;results.push(['settled',value,value instanceof Event,value.type,value.target===controller.signal,value.currentTarget===null,value.eventPhase,value.isTrusted,Object.keys(value),Object.prototype.toString.call(value)]);});await Promise.resolve();results.push(['pending',settled]);controller.abort('control');await pending;
   results.push(await capture(AbortSignal.abort('already'),resource));
  }
  console.log(JSON.stringify(results));
 });`;
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:5000});
 const actual=invoke('evaluate',source);
 assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr);
 assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout));
})

test('util.aborted does not retain a cyclic resource or resolve after that resource is collected',()=>{
 const source=`return import('node:util').then(async util=>{
  const controller=new AbortController();let resource={};resource.self=resource;const weak=new WeakRef(resource);let resolved=false;
  util.aborted(controller.signal,resource).then(()=>{resolved=true;});resource=null;
  for(let round=0;round<40;round++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}
  if(weak.deref())throw new Error('cyclic resource stayed alive');controller.abort();await new Promise(resolve=>setTimeout(resolve,0));await Promise.resolve();
  console.log(JSON.stringify({collected:!weak.deref(),resolved}));
 });`;
 const expected=spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:5000});
 const actual=invoke('evaluate',source);
 assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr);
 assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout));
})

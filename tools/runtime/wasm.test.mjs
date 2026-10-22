import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
const uint=n=>{const bytes=[];do{const byte=n&127;n=Math.floor(n/128);bytes.push(byte|(n?128:0))}while(n);return bytes}
const vector=items=>[...uint(items.length),...items.flat()]
const name=text=>{const bytes=[...Buffer.from(text)];return[...uint(bytes.length),...bytes]}
const section=(kind,bytes)=>[kind,...uint(bytes.length),...bytes]
const program=({types=[],imports=[],functions=[],tables=[],memories=[],globals=[],exports=[],elements=[],codes=[],start,custom=[]}={})=>[0,97,115,109,1,0,0,0,
 ...section(1,vector(types.map(([p,r])=>[0x60,...vector(p),...vector(r)]))),
 ...section(2,vector(imports.map(([mod,key,type])=>[...name(mod),...name(key),0,...uint(type)]))),
 ...section(3,vector(functions.map(uint))),
 ...(tables.length?section(4,vector(tables)):[]),
 ...(memories.length?section(5,vector(memories.map(([min,max])=>max===undefined?[0,...uint(min)]:[1,...uint(min),...uint(max)]))):[]),
 ...(globals.length?section(6,vector(globals)):[]),
 ...section(7,vector(exports.map(([key,kind,index])=>[...name(key),kind,...uint(index)]))),
 ...(start===undefined?[]:section(8,uint(start))),
 ...(elements.length?section(9,vector(elements)):[]),
 ...section(10,vector(codes.map(code=>{const body=[0,...code,0x0b];return[...uint(body.length),...body]}))),
 ...custom.flatMap(([key,data])=>section(0,[...name(key),...data]))]
const moduleSource=bytes=>`new Uint8Array(${JSON.stringify(bytes)})`
function invoke(source,native){
 const env={...process.env};for(const key of Object.keys(env))if(key.startsWith('DSH_')||['DEEPSEEK_API_KEY','NODE_TEST_CONTEXT'].includes(key))delete env[key]
 const result=spawnSync(native?binary:process.execPath,native?['evaluate',source]:['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{env,encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024})
 assert.ifError(result.error);assert.equal(result.status,0,`${result.signal??"exit"}: ${result.stderr}`);const line=result.stdout.split('\n').find(line=>line.startsWith('{'));assert.ok(line,result.stdout);return JSON.parse(line)
}
const compare=source=>{const expected=invoke(source,false),actual=invoke(source,true);assert.deepEqual(actual,expected);return actual}
const numericProgram=program({types:[[[0x7f,0x7f],[0x7f]],[[0x7e,0x7e],[0x7e]],[[],[0x7f,0x7c]],[[],[]]],functions:[0,1,2,3],exports:[['add',0,0],['alias',0,0],['wide',0,1],['multi',0,2],['trap',0,3]],codes:[[0x20,0,0x20,1,0x6a],[0x20,0,0x20,1,0x7c],[0x41,7,0x44,0,0,0,0,0,0,4,0x40],[0]]})

test('WebAssembly executes genuine numeric instructions, aliases, multi-results and traps',()=>{
 const result=compare(`const module=new WebAssembly.Module(${moduleSource(numericProgram)}),instance=new WebAssembly.Instance(module),e=instance.exports;let trap,bigint;try{e.trap()}catch(error){trap=error instanceof WebAssembly.RuntimeError}try{e.wide(1,2n)}catch(error){bigint=error.name}console.log(JSON.stringify({add:e.add(40,2),missing:e.add(),coerced:e.add('4',true),alias:e.add===e.alias,wide:String(e.wide(9007199254740993n,5n)),multi:e.multi(),trap,bigint,frozen:Object.isFrozen(e),nullPrototype:Object.getPrototypeOf(e)===null,tag:Object.prototype.toString.call(module),imports:WebAssembly.Module.imports(module),exports:WebAssembly.Module.exports(module)}))`)
 assert.equal(result.add,42);assert.equal(result.wide,'9007199254740998');assert.deepEqual(result.multi,[7,2.5]);assert.equal(result.trap,true)
})

test('WebAssembly imports preserve JavaScript exceptions, coercion, reentry and instance isolation',()=>{
 const bytes=program({types:[[[0x7f],[0x7f]]],imports:[['env','transform',0]],functions:[0],exports:[['run',0,1]],codes:[[0x20,0,0x10,0]]})
 const result=compare(`const module=new WebAssembly.Module(${moduleSource(bytes)}),error=new Error('import failed');let a,b;a=new WebAssembly.Instance(module,{env:{transform(value){if(value<0)throw error;if(value===99)return a.exports.run(2)+1;return value+10}}});b=new WebAssembly.Instance(module,{env:{transform:value=>value*3}});let identity;try{a.exports.run(-1)}catch(caught){identity=caught===error}const bad=new WebAssembly.Instance(module,{env:{transform:()=>({valueOf(){throw error}})}});let conversion;try{bad.exports.run(1)}catch(caught){conversion=caught===error}console.log(JSON.stringify({a:a.exports.run(4),b:b.exports.run(4),aAgain:a.exports.run(5),reentry:a.exports.run(99),identity,conversion,imports:WebAssembly.Module.imports(module)}))`)
 assert.deepEqual([result.a,result.b,result.aAgain,result.reentry,result.identity,result.conversion],[14,12,15,13,true,true])
})

test('each declared WebAssembly import retains its own getter result and exact numeric signature',()=>{
 const bytes=program({types:[[[0x7f],[0x7f]],[[0x7c],[0x7c]]],imports:[['env','same',0],['env','same',1]],exports:[['integer',0,0],['floating',0,1]]})
 compare(`let calls=0;const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)}),{env:{get same(){const add=++calls;return value=>value+add}}}).exports;console.log(JSON.stringify({calls,integer:e.integer(40),floating:e.floating(0.5),again:e.integer(10)}))`)
})

test('JavaScript WebAssembly imports receive genuine i32 i64 f32 and f64 values',()=>{
 const bytes=program({types:[[[0x7f,0x7e,0x7d,0x7c],[0x7c]]],imports:[['env','mixed',0]],functions:[0],exports:[['run',0,1]],codes:[[0x20,0,0x20,1,0x20,2,0x20,3,0x10,0]]})
 compare(`let values;const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)}),{env:{mixed(a,b,c,d){values=[a,String(b),c,d];return c+d}}}).exports;const result=e.run(4294967280,9007199254740995n,1.3,Math.PI);console.log(JSON.stringify({values,result}))`)
})

test('WebAssembly exported globals and function tables access actual engine storage and identity',()=>{
 const bytes=program({types:[[[],[0x7f]]],functions:[0],tables:[[0x70,1,2,3]],globals:[[0x7f,1,0x41,12,0x0b],[0x7e,0,0x42,1,0x0b]],exports:[['read',0,0],['counter',3,0],['constant',3,1],['slots',1,0]],elements:[[0,0x41,0,0x0b,1,0]],codes:[[0x23,0]]})
 compare(`const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)})).exports;const initial=e.counter.value;e.counter.value=35;let immutable,bounds;try{e.constant.value=2n}catch(error){immutable=error.name}try{e.slots.get(2)}catch(error){bounds=error.name}console.log(JSON.stringify({initial,value:e.counter.value,number:e.counter.valueOf(),read:e.read(),constant:String(e.constant.value),immutable,length:e.slots.length,identity:e.slots.get(0)===e.read,empty:e.slots.get(1),bounds,global:e.counter instanceof WebAssembly.Global,table:e.slots instanceof WebAssembly.Table}))`)
})

test('WebAssembly rejects invalid modules, namespaces and non-callable imports at real boundaries',()=>{
 const bytes=program({types:[[[],[0x7f]]],imports:[['env','value',0]]})
 compare(`const module=new WebAssembly.Module(${moduleSource(bytes)}),capture=fn=>{try{fn();return 'allowed'}catch(error){return error.name}};console.log(JSON.stringify({imports:[undefined,{}, {env:null},{env:{}},{env:{value:1}}].map(value=>capture(()=>new WebAssembly.Instance(module,value))),source:[null,1,'bytes',new DataView(new ArrayBuffer(8))].map(value=>capture(()=>WebAssembly.validate(value))),memory:[null,0,1.5,'2',NaN,undefined].map(initial=>capture(()=>new WebAssembly.Memory({initial,maximum:3})))}))`)
})

test('WebAssembly start functions run real imports and preserve thrown values during failed construction',()=>{
 const bytes=program({types:[[[],[]]],imports:[['env','begin',0]],start:0})
 compare(`const module=new WebAssembly.Module(${moduleSource(bytes)}),error={reason:'start failed'},seen=[];let identity;try{new WebAssembly.Instance(module,{env:{begin(){seen.push('failed');throw error}}})}catch(caught){identity=caught===error}new WebAssembly.Instance(module,{env:{begin(){seen.push('passed')}}});console.log(JSON.stringify({seen,identity}))`)
})

test('WebAssembly invokes its declared start once and leaves Emscripten-style exports explicit',()=>{
 const bytes=program({types:[[[0x7f],[]],[[],[]]],imports:[['env','record',0]],functions:[1,1,1],start:1,exports:[['__wasm_call_ctors',0,2],['__post_instantiate',0,3]],codes:[[0x41,1,0x10,0],[0x41,2,0x10,0],[0x41,3,0x10,0]]})
 compare(`const seen=[],e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)}),{env:{record:value=>seen.push(value)}}).exports,before=seen.slice();e.__wasm_call_ctors();e.__post_instantiate();console.log(JSON.stringify({before,seen}))`)
})

test('WebAssembly memory uses real zeroed pages and detaches only after successful native and opcode growth',()=>{
 const bytes=program({types:[[[0x7f],[0x7f]]],functions:[0],memories:[[1,3]],exports:[['grow',0,0],['memory',2,0],['alias',2,0]],codes:[[0x20,0,0x40,0]]})
 const result=compare(`const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)})).exports,m=e.memory,first=m.buffer,view=new Uint8Array(first);view[3]=207;const old=e.grow(1),detached=first.byteLength===0&&view.length===0,second=m.buffer,kept=new Uint8Array(second)[3],zeroed=new Uint8Array(second)[65536];const zero=e.grow(0),zeroDetached=second.byteLength===0,third=m.buffer;const failed=e.grow(9),failedPreserved=third===m.buffer&&third.byteLength===131072;const native=m.grow(1);let error;try{m.grow(1)}catch(caught){error=caught.name}console.log(JSON.stringify({old,detached,kept,zeroed,zero,zeroDetached,failed,failedPreserved,native,pages:m.buffer.byteLength/65536,error,alias:m===e.alias,shared:m.buffer===m.buffer,instance:m instanceof WebAssembly.Memory,tag:Object.prototype.toString.call(m)}))`)
 assert.equal(result.detached,true);assert.equal(result.zeroDetached,true);assert.equal(result.failedPreserved,true);assert.equal(result.pages,3)
})

test('WebAssembly growth detaches stale views before a JavaScript import executes',()=>{
 const bytes=program({types:[[[],[]]],imports:[['env','check',0]],functions:[0],memories:[[1,2]],exports:[['run',0,1],['memory',2,0]],codes:[[0x41,0,0x40,0,0x1a,0x10,0]]})
 compare(`let old,view,seen;const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(bytes)}),{env:{check(){let error;try{new DataView(old)}catch(caught){error=caught.name}seen={bytes:old.byteLength,length:view.length,error}}}}).exports;old=e.memory.buffer;view=new Uint8Array(old);e.run();console.log(JSON.stringify(seen))`)
})

test('standalone WebAssembly memory is engine-owned, nontransferable and bounded by its actual maximum',()=>{
 const result=compare(`const m=new WebAssembly.Memory({initial:0,maximum:2}),empty=m.buffer;const initial=m.grow(1),first=m.buffer;new Uint8Array(first)[4]=155;const outcomes=[];for(const name of ['transfer','transferToFixedLength']){try{ArrayBuffer.prototype[name].call(first);outcomes.push('allowed')}catch(error){outcomes.push(error.name)}}const grow=m.grow(1),second=m.buffer;let error;try{m.grow(1)}catch(caught){error=caught.name}console.log(JSON.stringify({initial,emptyDetached:empty.byteLength===0,outcomes,grow,detached:first.byteLength===0,preserved:new Uint8Array(second)[4],pages:second.byteLength/65536,error,transferOrdinary:new ArrayBuffer(3).transfer().byteLength}))`)
 assert.deepEqual(result.outcomes,['TypeError','TypeError']);assert.equal(result.preserved,155)
})

test('WebAssembly validates actual bytes, snapshots input, returns custom sections and supports async APIs',()=>{
 const bytes=program({custom:[['雪',[0,1,255]],['雪',[4,5]]]})
 compare(`return(async()=>{const bytes=${moduleSource(bytes)},module=await WebAssembly.compile(bytes.subarray(0));bytes.fill(0);const instance=await WebAssembly.instantiate(module),pair=await WebAssembly.instantiate(${moduleSource(bytes)});let compile,argument,link;try{new WebAssembly.Module(new Uint8Array([0,1]))}catch(error){compile=error instanceof WebAssembly.CompileError}try{WebAssembly.validate(1)}catch(error){argument=error.name}try{new WebAssembly.Instance({})}catch(error){link=error.name}console.log(JSON.stringify({valid:WebAssembly.validate(${moduleSource(bytes)}),invalid:WebAssembly.validate(bytes),compile,argument,link,sections:WebAssembly.Module.customSections(module,'雪').map(buffer=>Array.from(new Uint8Array(buffer))),instance:instance instanceof WebAssembly.Instance,pair:pair.module instanceof WebAssembly.Module&&pair.instance instanceof WebAssembly.Instance}))})();`)
})

test('WebAssembly retained exports and linear-memory buffers survive actual GC without retaining dead buffers',()=>{
 compare(`return(async()=>{let held,weak;{const e=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(numericProgram)})).exports;held=e.add}gc();const sum=held(20,22);let data;{const m=new WebAssembly.Memory({initial:1,maximum:2});data=m.buffer;new Uint8Array(data)[0]=219}gc();const byte=new Uint8Array(data)[0];weak=new WeakRef(data);data=null;held=null;let collected=false;for(let round=0;round<40;round++){await new Promise(resolve=>setTimeout(resolve,0));gc();if(!weak.deref()){collected=true;break}}console.log(JSON.stringify({sum,byte,collected}))})();`)
})

test('structured cloning produces genuine independent WebAssembly modules and refuses live engine resources',()=>{
 const storage=program({types:[[[],[]]],functions:[0],tables:[[0x70,0,1]],memories:[[1,2]],globals:[[0x7f,1,0x41,1,0x0b]],exports:[['memory',2,0],['global',3,0],['table',1,0],['fn',0,0]],codes:[[]]})
 const result=compare(`const module=new WebAssembly.Module(${moduleSource(numericProgram)}),copy=structuredClone({first:module,second:module});const storage=new WebAssembly.Instance(new WebAssembly.Module(${moduleSource(storage)})),e=storage.exports;const failures=[storage,e.memory,e.global,e.table,e.fn].map(value=>{try{structuredClone({nested:value});return 'allowed'}catch(error){return error.name}});new Uint8Array(e.memory.buffer)[0]=197;const bytes=structuredClone(e.memory.buffer);e.memory.grow(1);console.log(JSON.stringify({module:copy.first instanceof WebAssembly.Module,independent:copy.first!==module,alias:copy.first===copy.second,add:new WebAssembly.Instance(copy.first).exports.add(40,2),failures,byte:new Uint8Array(bytes)[0],length:bytes.byteLength}))`)
 assert.equal(result.add,42);assert.deepEqual(result.failures,Array(5).fill('DataCloneError'));assert.equal(result.byte,197)
})

const require=createRequire(import.meta.url),llhttpRoot=new URL('../../deepseek-harness/node_modules/.pnpm/undici@8.12.3/node_modules/undici/lib/llhttp/',import.meta.url)
for(const file of ['llhttp-wasm.js','llhttp_simd-wasm.js'])test(`actual Undici ${file} runs its parser and JavaScript callbacks`,()=>{
 const encoded=Buffer.from(require(new URL(file,llhttpRoot).pathname)).toString('base64')
 const result=compare(`const bytes=Buffer.from(${JSON.stringify(encoded)},'base64'),module=new WebAssembly.Module(bytes),events=[],body=[];let exports;const env=Object.fromEntries(WebAssembly.Module.imports(module).map(item=>[item.name,(...args)=>{if(item.name==='wasm_on_headers_complete')events.push(args[1]);if(item.name==='wasm_on_body')body.push(...new Uint8Array(exports.memory.buffer,args[1],args[2]));if(item.name==='wasm_on_message_complete')events.push('complete');return 0}]));exports=new WebAssembly.Instance(module,{env}).exports;const parser=exports.llhttp_alloc(2),response=Buffer.from('HTTP/1.1 202 Accepted\\r\\nContent-Length: 3\\r\\n\\r\\nA\\x80Z','latin1'),input=exports.malloc(response.length);new Uint8Array(exports.memory.buffer,input,response.length).set(response);const codes=[];for(let at=0;at<response.length;at++)codes.push(exports.llhttp_execute(parser,input+at,1));const status=exports.llhttp_get_status_code(parser);exports.llhttp_free(parser);exports.free(input);console.log(JSON.stringify({events,body,status,codes:codes.every(code=>code===0)}))`)
 assert.deepEqual(result,{events:[202,'complete'],body:[65,128,90],status:202,codes:true})
})

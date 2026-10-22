import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
function compare(source) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-vm-'))
  try {
    const options = { cwd: home, encoding: 'utf8', timeout: 15000, env: { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: '' } }
    const expected = spawnSync(process.execPath, ['--expose-gc', '-e', `Function(${JSON.stringify(source)})()`], options)
    const actual = spawnSync(binary, ['resolve-evaluate', source], options)
    assert.ifError(expected.error); assert.ifError(actual.error)
    assert.equal(expected.status, 0, expected.stderr); assert.equal(actual.status, 0, actual.stderr)
    const result = JSON.parse(actual.stdout.split('\n')[0])
    assert.deepEqual(result, JSON.parse(expected.stdout))
    return result
  } finally { rmSync(home, { recursive: true, force: true }) }
}

test('VM contexts preserve real lexical state, distinct intrinsics and write-through sandbox globals', () => {
  const result = compare(`return(async()=>{const vm=await import('node:vm');globalThis.__hostOnly=100;let x=99;
 const sandbox={x:1,parentBox:{changed:0},hostObject:Object,hostArray:Array,hostFunction:Function};sandbox.self=sandbox;
 const context=vm.createContext(sandbox),global=vm.runInContext('globalThis',context);
 const first=vm.runInContext('var added=2;let hidden=3;const fixed=4;x+=hidden;parentBox.changed++;[x,added,hidden,fixed,Array===hostArray,Object===hostObject,Function===hostFunction,typeof process,typeof require,typeof Buffer,this===globalThis,self===globalThis]',context);
 const second=vm.runInContext('hidden+=1;hidden',context);let fixed,missing;
 try{vm.runInContext('fixed=5',context)}catch(error){fixed=error.name}try{vm.runInContext('missingVariable',context)}catch(error){missing=error.name}
 vm.runInContext('function add(value){return x+value}',context);
 console.log(JSON.stringify({first,second,fixed,missing,x,sandbox:{x:sandbox.x,added:sandbox.added,hidden:sandbox.hidden??null,changed:sandbox.parentBox.changed,fn:sandbox.add(2)},same:context===sandbox,idempotent:vm.createContext(context)===context,globalDifferent:global!==sandbox,context:vm.isContext(context),fake:vm.isContext({__scr_vm_ctx:true}),isolated:vm.runInNewContext('typeof __hostOnly')}));
})();`)
  assert.equal(result.second, 4)
  assert.equal(result.sandbox.x, 4)
  assert.equal(result.missing, 'ReferenceError')
})

test('VM globals preserve getters, descriptors, constants and contextification identity', () => {
  compare(`return(async()=>{const vm=await import('node:vm');let getThis=false,setThis=false,stored=1;
 const sandbox={};Object.defineProperty(sandbox,'value',{get(){getThis=this===sandbox;return stored},set(value){setThis=this===sandbox;stored=value},configurable:true,enumerable:true});const context=vm.createContext(sandbox);
 const first=vm.runInContext('value=42;var added=7;var empty;[value,Object.getPrototypeOf(globalThis)===Object.prototype,Object.getPrototypeOf(Object.getPrototypeOf(globalThis))===Object.prototype]',context);
 const descriptor=Object.getOwnPropertyDescriptor(sandbox,'added');let freeze;
 try{vm.runInContext('Object.freeze(globalThis)',context)}catch(error){freeze=error.name}
 const constants=vm.runInContext('Infinity=4;[Infinity===1/0,delete Infinity]',context);
 const explicit=vm.createContext(vm.constants.DONT_CONTEXTIFY),same=vm.runInContext('globalThis',explicit)===explicit;Object.freeze(explicit);
 console.log(JSON.stringify({first,getThis,setThis,stored,descriptor,empty:Object.hasOwn(sandbox,'empty'),outsideObject:sandbox.Object??null,freeze,constants,same,frozen:Object.isFrozen(explicit)}));
})();`)
})

test('VM Script compiles once without execution and runs in independent real realms with source locations', () => {
  compare(`return(async()=>{const vm=await import('node:vm');const before=globalThis.__compileSideEffect??null;new vm.Script('globalThis.__compileSideEffect=1');const after=globalThis.__compileSideEffect??null;
 const script=new vm.Script('counter+=1;({counter,own:Array!==hostArray})',{filename:'compiled-control.js'}),a=vm.createContext({counter:0,hostArray:Array}),b=vm.createContext({counter:40,hostArray:Array});
 const values=[script.runInContext(a),script.runInContext(a),script.runInContext(b)];let syntax;
 try{new vm.Script('const = 1',{filename:'invalid-control.js'})}catch(error){syntax={name:error.name,host:error instanceof SyntaxError}}
 const location=new vm.Script('(async()=>{\\nthrow Error("location control")\\n})()',{filename:'workflow:control',lineOffset:-1});let failure;
 try{await location.runInContext(a)}catch(error){failure={message:error.message,file:error.stack.includes('workflow:control:1:')}}
 console.log(JSON.stringify({before,after,values,syntax,failure}));
})();`)
})

test('VM timeouts terminate hot loops despite catches, nest correctly and leave contexts reusable', () => {
  const result = compare(`return(async()=>{const vm=await import('node:vm'),context=vm.createContext({counter:0});const errors=[];
 for(const source of ['counter++;for(;;){}','try{for(;;){}}catch(error){for(;;){}}']){try{vm.runInContext(source,context,{timeout:25})}catch(error){errors.push({code:error.code,message:error.message,host:error instanceof Error})}}
 const nested=vm.createContext({inner:()=>vm.runInNewContext('for(;;){}',{}, {timeout:1000})});
 try{vm.runInContext('try{inner()}catch(error){caught=true;for(;;){}}',nested,{timeout:25})}catch(error){errors.push({code:error.code,message:error.message,host:error instanceof Error})}
 const counter=vm.runInContext('counter+41',context),caught=nested.caught??false;
 const asynchronous=await vm.runInNewContext('(async()=>{await wait();return 42})()',{wait:()=>new Promise(resolve=>setTimeout(resolve,60))},{timeout:25});
 console.log(JSON.stringify({errors,counter,caught,asynchronous}));
})();`)
  assert.equal(result.counter, 42)
  assert.equal(result.asynchronous, 42)
  assert.equal(result.caught, false)
})

test('VM runInThisContext and compileFunction use the chosen real global environment', () => {
  compare(`return(async()=>{const vm=await import('node:vm');let local=17;globalThis.__vmCounter=1;
 const main=vm.runInThisContext('__vmCounter+=1;typeof local'),context=vm.createContext({base:40});
 const add=vm.compileFunction('return base+value',['value'],{parsingContext:context,filename:'compiled-function.js'});
 console.log(JSON.stringify({main,counter:globalThis.__vmCounter,value:add(2),foreign:Object.getPrototypeOf(add)!==Function.prototype}));delete globalThis.__vmCounter;
})();`)
})

test('VM imports reject without a loader across realms, returned functions and dynamic evaluation', () => {
  const result = compare(`return(async()=>{const vm=await import('node:vm'),context=vm.createContext({}),errors=[];
 const entries=[
 ['context',()=>vm.runInContext('import("node:fs")',context)],
 ['main',()=>vm.runInThisContext('import("node:fs")')],
 ['returned',()=>vm.runInContext('()=>import("node:fs")',context)()],
 ['mainReturned',()=>vm.runInThisContext('()=>import("node:fs")')()],
 ['eval',()=>vm.runInThisContext('eval(\\'import("node:fs")\\')')],
 ['indirectEval',()=>vm.runInThisContext('(0,eval)(\\'import("node:fs")\\')')],
 ['Function',()=>vm.runInThisContext('Function(\\'return import("node:fs")\\')()')],
 ['compiledFunction',()=>vm.compileFunction('return import("node:fs")')()],
 ['explicitGlobal',()=>vm.runInContext('import("node:fs")',vm.createContext(vm.constants.DONT_CONTEXTIFY))],
 ];
 for(const [name,run]of entries){try{await run();errors.push({name,allowed:true})}catch(error){errors.push({name,code:error.code,message:error.message,host:error instanceof Error})}}
 let coerced=0;context.specifier={toString(){coerced++;throw Error('specifier refused')}};
 try{await vm.runInContext('import(specifier)',context)}catch(error){errors.push({name:'coercion',message:error.message})}
 const outside=await import('node:fs');console.log(JSON.stringify({errors,coerced,outside:typeof outside.readFileSync}));
})();`)
  assert.equal(result.errors.length, 10)
  assert.equal(result.coerced, 1)
  assert.equal(result.outside, 'function')
})

test('VM errors retain messages, workflow source locations and Cordis parse context', () => {
  const result = compare(`return(async()=>{const vm=await import('node:vm'),context=vm.createContext({}),errors=[];
 for(const [filename,code]of [['cordis-dyn-code.host.js','(async()=>{\\nreturn { type: "text" as const };\\n})()'],['cordis-dyn-empty.js','const = 1']]){
  try{new vm.Script(code,{filename})}catch(error){const lines=error.stack.split('\\n'),message=lines.findIndex(line=>line.startsWith('SyntaxError:'));
   errors.push({filename:lines[0],source:lines[1],caret:lines[2].includes('^'),gap:lines[3]==='',header:message===4,host:error instanceof SyntaxError});}}
 let runtime;try{await new vm.Script('(async()=>{\\nthrow Error("workflow failure")\\n})()',{filename:'workflow:diagnostic',lineOffset:-1}).runInContext(context)}catch(error){runtime={header:error.stack.split('\\n')[0],location:error.stack.includes('workflow:diagnostic:1:')}}
 const lazy=vm.runInContext('(()=>{const error=new Error("old");error.name="Changed";error.message="new";const before=error.stack.split("\\\\n")[0];error.message="later";return [before,error.stack.split("\\\\n")[0],typeof Error.prepareStackTrace]})()',context);
 const captured=vm.runInContext('(()=>{const target={name:"Captured",message:"old"};Error.captureStackTrace(target);target.message="new";const header=target.stack.split("\\\\n")[0];target.stack=42;return {header,assigned:target.stack,enumerable:Object.keys(target).includes("stack")}})()',context);
 const customized=vm.runInContext('Error.prepareStackTrace=()=>({custom:true});new Error("custom").stack',context);
 console.log(JSON.stringify({errors,runtime,lazy,captured,customized}));
})();`)
  assert.equal(result.runtime.header, 'Error: workflow failure')
  assert.deepEqual(result.lazy, ['Changed: new', 'Changed: new', 'undefined'])
})

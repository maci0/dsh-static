import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
function results(source) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-repl-'))
  try {
    writeFileSync(join(home, 'value.mjs'), 'export default 42;')
    writeFileSync(join(home, 'value.cjs'), 'module.exports=43;')
    const options = { cwd: home, encoding: 'utf8', timeout: 15000, env: { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: '' } }
    const expected = spawnSync(process.execPath, ['--expose-gc', '-e', `Function(${JSON.stringify(source)})()`], options)
    const actual = spawnSync(binary, ['resolve-evaluate', source], options)
    assert.ifError(expected.error); assert.ifError(actual.error)
    assert.equal(expected.status, 0, expected.stderr); assert.equal(actual.status, 0, actual.stderr)
    return [JSON.parse(expected.stdout), JSON.parse(actual.stdout.split('\n')[0])]
  } finally { rmSync(home, { recursive: true, force: true }) }
}
function compare(source) {
  const [expected, actual] = results(source)
  assert.deepEqual(actual, expected)
  return actual
}
const setup = `const {start}=await import('node:repl'),{PassThrough,Writable}=await import('node:stream');
const outputs=[];const create=()=>start({input:new PassThrough(),output:new Writable({write(chunk,encoding,callback){outputs.push(chunk.toString());callback()}}),terminal:false,prompt:'',ignoreUndefined:true});
const evaluate=(repl,code)=>new Promise((resolve,reject)=>repl.eval(code,repl.context,'ptc-repl',(error,value)=>error?reject(error):resolve({value})));
`;

test('process.chdir changes the real OS directory and preserves Node validation and syscall failures', () => {
  const value = compare(`const fs=require('node:fs'),path=require('node:path');const initial=process.cwd();fs.mkdirSync('directory 雪',{recursive:true});fs.writeFileSync('ordinary','file');const result=[];
 for(const directory of [null,1,true,{},'missing','ordinary']){try{process.chdir(directory);result.push('unexpected success')}catch(error){result.push({code:error.code,errno:error.errno??null,syscall:error.syscall??null,path:error.path??null,dest:error.dest??null,message:typeof directory==='string'?error.message:null})}}
 const returned=process.chdir('directory 雪');fs.writeFileSync('relative.txt','actual directory');const changed=process.cwd();process.chdir(initial);console.log(JSON.stringify({result,returned:returned??null,changed,bytes:fs.readFileSync(path.join('directory 雪','relative.txt'),'utf8')}));`)
  assert.equal(value.bytes, 'actual directory')
  assert.deepEqual(value.result.map(error => error.code), ['ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_TYPE', 'ENOENT', 'ENOTDIR'])
  const invalid = spawnSync(binary, ['evaluate', "const includes=String.prototype.includes;String.prototype.includes=()=>false;try{process.chdir('bad\\0path')}catch(error){console.log(error.code)}finally{String.prototype.includes=includes}"], { encoding: 'utf8', timeout: 10000 })
  assert.ifError(invalid.error); assert.equal(invalid.status, 0, invalid.stderr); assert.match(invalid.stdout, /ERR_INVALID_ARG_VALUE/)
})

test('REPL realms retain lexical declarations, top-level await, imports and genuine expression results', () => {
  const value = compare(`return(async()=>{${setup}
 const first=create(),second=create(),results=[];
 try{
  results.push(await evaluate(first,'let retained=21;'));
  results.push(await evaluate(first,'retained * 2'));
  results.push(await evaluate(first,'let doubled=await Promise.resolve(retained*2); doubled;'));
  results.push(await evaluate(first,'doubled + 1'));
  results.push(await evaluate(first,'{answer:42}'));
  results.push(await evaluate(first,'(await import("./value.mjs")).default'));
  results.push(await evaluate(first,'require("./value.cjs")'));
  results.push(await evaluate(second,'typeof retained'));
  results.push({differentObject:first.context.Object!==Object,sameGlobal:first.context.global===first.context,property:first.context.retained??null});
  let reset=0;first.on('reset',()=>reset++);first.resetContext();results.push(await evaluate(first,'typeof retained'));results.push({reset});
  await evaluate(first,'console.log("realm output",42)');
  console.log(JSON.stringify({results,outputs}));
 }finally{first.close();second.close()}
})();`)
  assert.equal(value.results[1].value, 42)
  assert.equal(value.results[2].value, 42)
  assert.equal(value.results[7].value, 'undefined')
  assert.deepEqual(value.outputs, ['', '', 'realm output 42\n'])
})

test('REPL async tool bindings preserve real error constructors and caller AsyncLocalStorage', () => {
  const value = compare(`return(async()=>{${setup}
 const {AsyncLocalStorage}=await import('node:async_hooks'),storage=new AsyncLocalStorage();
 const first=create(),second=create();class ToolError extends Error{}
 for(const repl of [first,second]){
  repl.context.ToolError=ToolError;
  repl.context.tools={async double(value){await new Promise(resolve=>setTimeout(resolve,1));return {value:value*2,store:storage.getStore()}},async fail(){throw new ToolError('denied')}};
 }
 try{
  const results=await Promise.all([first,second].map((repl,index)=>storage.run('owner'+index,()=>evaluate(repl,'const answer=await tools.double(21);let typed=false;try{await tools.fail()}catch(error){typed=error instanceof ToolError}({answer,typed})'))));
  console.log(JSON.stringify(results));
 }finally{first.close();second.close();storage.disable()}
})();`)
  assert.equal(value[0].value.answer.value, 42)
  assert.equal(value[0].value.typed, true)
})

test('REPL parsing has no side effects and uncaught runtime errors retain their messages', () => {
  const value = compare(`return(async()=>{${setup}
 const api=await import('node:repl'),repl=create();
 try{
  const syntax=['let valid=1;','await Promise.resolve(1)','const = 1;'].map(code=>api.isValidSyntax(code));
  api.isValidSyntax('globalThis.__dsh_repl_parse_side_effect=1;');
  let parse;try{await evaluate(repl,'const = 1;')}catch(error){parse=error.name}
  const record=await evaluate(repl,'Promise.resolve(42)'),rawPromise=typeof record.value.then==='function'&&!(record.value instanceof Promise),resolved=await record.value;
  const {types}=await import('node:util'),foreign=(await evaluate(repl,'Error("foreign")')).value,named=Error('named');named.name='Renamed';
  const nativeErrors=[foreign,named,Object.create(Error.prototype),{name:'Error',message:'fake'}].map(value=>types.isNativeError(value));
  const reported=Promise.withResolvers(),write=repl.output.write.bind(repl.output);let callback=false;
  repl.output.write=(chunk,...args)=>{if(String(chunk).includes('uncaught control'))reported.resolve();return write(chunk,...args)};
  repl.eval('throw Error("uncaught control")',repl.context,'ptc-repl',()=>{callback=true;reported.resolve()});
  await reported.promise;
  console.log(JSON.stringify({syntax,sideEffect:globalThis.__dsh_repl_parse_side_effect??null,parse,rawPromise,resolved,nativeErrors,callback,message:outputs.join('').includes('Error: uncaught control')}));
 }finally{repl.close()}
})();`)
  assert.deepEqual(value, { syntax: [true, true, false], sideEffect: null, parse: 'SyntaxError', rawPromise: true, resolved: 42, nativeErrors: [true,true,false,false], callback: false, message: true })
})

test('REPL context ownership survives GC while live and releases lexical state after close and collection', () => {
  const [expected, actual] = results(`return(async()=>{${setup}
 let repl=create(),payload={answer:42};const weak=new WeakRef(payload);repl.context.payload=payload;payload=null;
 await evaluate(repl,'let retained=payload;delete globalThis.payload;');
 await new Promise(resolve=>setTimeout(resolve,0));gc();const live=(await evaluate(repl,'retained.answer')).value;
 let heldContext=repl.context;repl.close();repl=null;
 await new Promise(resolve=>setTimeout(resolve,0));gc();const held=heldContext.Object!==undefined&&weak.deref()!==undefined;heldContext=null;
 for(let i=0;i<20;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}
 console.log(JSON.stringify({live,held,collected:weak.deref()===undefined}));
})();`)
  assert.equal(expected.live, 42)
  assert.equal(expected.held, true)
  // Engines may retain unreachable values; native context ownership must permit collection.
  assert.deepEqual(actual, { live: 42, held: true, collected: true })
})

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const binary = join(root, 'tools/runtime/.build/probe')
const entry = join(root, 'deepseek-harness/native/system/packages/entry/lib/flock.js')
const platform = join(root, 'deepseek-harness/native/system/packages/linux-x64')
const binding = `const {createRequire}=await import('node:module');
 const libc=process.report.getReport().header.glibcVersionRuntime?'glibc':'musl';
 const binding=createRequire(${JSON.stringify(entry)})(${JSON.stringify(platform)}+'/bin/'+libc+'/system.node');`
const options = { encoding: 'utf8', timeout: 10_000 }
const invoke = (source, extra = {}) => spawnSync(binary, ['resolve-evaluate', source], { ...options, ...extra })

function checked(result) {
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout.split('\n')[0])
}

test('the static flock port matches the real Node addon for asynchronous acquisition, contention and validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-flock-'))
  try {
    const source = `return (async()=>{
      const {tryLockExclusive}=await import(${JSON.stringify(entry)});${binding}
      const results=[];
      let sync=true;
      await new Promise(resolve=>{binding.tryLock(3,errno=>{results.push({errno,sync});resolve();});sync=false;});
      for(const fd of [3,4,5,-1,2147483647]) results.push(await tryLockExclusive(fd).then(()=>null,error=>({code:error.code,errno:error.errno,syscall:error.syscall})));
      for(const fd of [undefined,null,'3',3n,{},NaN,Infinity,-Infinity,0.5,2147483648,-2147483649]) {
        let sync=true;const promise=tryLockExclusive(fd);sync=false;
        results.push(await promise.then(()=>({unexpected:true}),error=>({sync,name:error.name})));
      }
      for(const callback of [undefined,null,42,{}]) {try{binding.tryLock(3,callback);results.push('unexpected');}catch(error){results.push(error.name);}}
      const concurrent=await Promise.all(Array.from({length:32},(_,i)=>tryLockExclusive(i%2?4:3).then(()=>null,error=>error.code)));
      console.log(JSON.stringify({results,concurrent}));
    })();`
    const run = native => {
      const fds = [openSync(join(dir, native ? 'native' : 'node'), 'w+'), openSync(join(dir, native ? 'native' : 'node'), 'r+'), openSync(join(dir,'other'),'w+')]
      try {
        const stdio = ['ignore','pipe','pipe',...fds]
        return checked(native ? invoke(source,{stdio}) : spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{...options,stdio}))
      } finally { for (const fd of fds) closeSync(fd) }
    }
    const expected = run(false)
    assert.deepEqual(expected.results.slice(0,6),[{errno:0,sync:false},null,{code:'EAGAIN',errno:11,syscall:'flock'},null,{code:'EBADF',errno:9,syscall:'flock'},{code:'EBADF',errno:9,syscall:'flock'}])
    assert.deepEqual(run(true), expected)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

test('flock completion throws fail the native invocation and explicit exit can abandon pending work', () => {
  const thrown = invoke(`return (async()=>{${binding}binding.tryLock(-1,()=>{throw new Error('flock completion control');});})();`)
  assert.ifError(thrown.error)
  assert.equal(thrown.status,1,thrown.stderr)
  assert.match(thrown.stderr,/flock completion control/)
  const exited = invoke(`return (async()=>{${binding}for(let i=0;i<128;i++)binding.tryLock(-1,()=>{throw new Error('late callback');});process.exit(23);})();`)
  assert.ifError(exited.error)
  assert.equal(exited.status,23,exited.stderr)
  assert.doesNotMatch(exited.stderr,/late callback/)
})

test('independent C flock holders and the static port exclude each other and process death releases ownership', async t => {
  const dir = mkdtempSync(join(tmpdir(),'dsh-flock-oracle-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const oracle = join(dir,'oracle')
  const compiled = spawnSync(join(root,'tools/zigcc'),['-target','x86_64-linux-musl','-O2','-static',join(root,'deepseek-harness/native/system/test/fixtures/flock-oracle.c'),'-o',oracle],options)
  assert.equal(compiled.status,0,compiled.stderr)
  const file=join(dir,'locked')
  const child=spawn(oracle,[file],{stdio:['pipe','pipe','pipe']})
  t.after(()=>child.kill('SIGKILL'))
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const next=async()=>JSON.parse((await lines.next()).value)
  assert.deepEqual(await next(),{ready:true})
  const command=async text=>{child.stdin.write(text+'\n');return next()}
  assert.deepEqual(await command('t'),{errno:0})
  let fd=openSync(file,'r+')
  const attempt=`return import(${JSON.stringify(entry)}).then(({tryLockExclusive})=>tryLockExclusive(3).then(()=>console.log(JSON.stringify({ok:true})),error=>console.log(JSON.stringify({code:error.code,errno:error.errno,syscall:error.syscall}))));`
  try {
    assert.deepEqual(checked(invoke(attempt,{stdio:['ignore','pipe','pipe',fd]})),{code:'EAGAIN',errno:11,syscall:'flock'})
    assert.deepEqual(await command('u'),{errno:0})
    assert.deepEqual(checked(invoke(attempt,{stdio:['ignore','pipe','pipe',fd]})),{ok:true})
    assert.deepEqual(await command('t'),{errno:11})
  } finally {closeSync(fd)}
  assert.deepEqual(await command('t'),{errno:0})
  assert.deepEqual(await command('u'),{errno:0})
  fd=openSync(file,'r+')
  const holder=spawn(binary,['resolve-evaluate',`return import(${JSON.stringify(entry)}).then(async({tryLockExclusive})=>{await tryLockExclusive(3);console.log('locked');setInterval(()=>{},1000);});`],{stdio:['ignore','pipe','pipe',fd]})
  closeSync(fd)
  t.after(()=>holder.kill('SIGKILL'))
  const heldLines=createInterface({input:holder.stdout})[Symbol.asyncIterator]()
  assert.equal((await heldLines.next()).value,'locked')
  assert.deepEqual(await command('t'),{errno:11})
  const dead=once(holder,'exit');holder.kill('SIGKILL');await dead
  assert.deepEqual(await command('t'),{errno:0})
  const done=once(child,'exit');child.stdin.end('q\n');await done
})

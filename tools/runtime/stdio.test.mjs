import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once,EventEmitter} from 'node:events'
import {closeSync,mkdtempSync,openSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
function launch(t,native,source,input='pipe'){
 const directory=mkdtempSync(join(tmpdir(),'dsh-stdio-')),env={...process.env,HOME:directory,USERPROFILE:directory,TMPDIR:directory}
 for(const name of Object.keys(env))if(name.startsWith('DSH_')||['DEEPSEEK_API_KEY','NODE_TEST_CONTEXT'].includes(name))delete env[name]
 const child=spawn(native?binary:process.execPath,native?['resolve-evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{cwd:directory,env,stdio:[input,'pipe','pipe']}),events=new EventEmitter(),frames=[]
 let stdout='',stderr='',failure
 const exited=once(child,'exit'),timer=setTimeout(()=>{failure=new Error('stdio control deadline');child.kill('SIGKILL');events.emit('change')},10000)
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8')
 child.stdout.on('data',chunk=>{stdout+=chunk;while(stdout.includes('\n')){const at=stdout.indexOf('\n'),line=stdout.slice(0,at);stdout=stdout.slice(at+1);if(native&&line.startsWith('native host'))continue;try{frames.push(JSON.parse(line))}catch(error){failure=error}}events.emit('change')})
 child.stderr.on('data',chunk=>stderr+=chunk)
 child.on('exit',()=>events.emit('change'))
 t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited}rmSync(directory,{recursive:true,force:true})})
 return {child,exited,frames,async frame(kind){for(;;){if(failure)throw failure;const frame=frames.find(row=>row.kind===kind);if(frame)return frame;if(child.exitCode!==null||child.signalCode!==null)throw new Error('stdio exited before '+kind+': '+stderr);await once(events,'change')}},async done(){const outcome=await exited;assert.deepEqual(outcome,[0,null],stderr);assert.ifError(failure);return frames}}
}

test('stdin delivers bytes before EOF, keeps timers running and resumes a paused four MiB pipe',async t=>{
 const first=Buffer.from([0xff,0,0xe9]),rest=Buffer.alloc(4*1024*1024);for(let i=0;i<rest.length;i++)rest[i]=i%251
 const expected=createHash('sha256').update(first).update(rest).digest('hex')
 for(const native of [false,true]){
  const source=`return(async()=>{const {Socket}=await import('node:net'),fs=await import('node:fs'),{createHash}=await import('node:crypto');const hash=createHash('sha256');let bytes=0,held=false;process.stdin.on('data',chunk=>{hash.update(chunk);bytes+=chunk.length;if(!held){held=true;process.stdin.pause();console.log(JSON.stringify({kind:'received',bytes}));setTimeout(()=>{console.log(JSON.stringify({kind:'timer'}));process.stdin.resume()},20)}});process.stdin.on('end',()=>{setTimeout(()=>{let retained=true;try{fs.fstatSync(0)}catch{retained=false}console.log(JSON.stringify({kind:'result',bytes,hash:hash.digest('hex'),retained}))},0)});console.log(JSON.stringify({kind:'ready',socket:process.stdin instanceof Socket,fd:process.stdin.fd,writable:process.stdin.writable,writableEnded:process.stdin.writableEnded,raw:typeof process.stdin.setRawMode}));})();`
  const session=launch(t,native,source)
  assert.deepEqual(await session.frame('ready'),{kind:'ready',socket:true,fd:0,writable:false,writableEnded:true,raw:'undefined'})
  session.child.stdin.write(first)
  assert.equal((await session.frame('received')).bytes,first.length)
  await session.frame('timer')
  session.child.stdin.end(rest)
  assert.deepEqual(await session.frame('result'),{kind:'result',bytes:first.length+rest.length,hash:expected,retained:true})
  await session.done()
 }
})

test('stdin unref releases event-loop liveness while its writer remains open',async t=>{
 for(const native of [false,true]){
  const session=launch(t,native,`process.stdin.resume();setTimeout(()=>{process.stdin.unref();console.log(JSON.stringify({kind:'unref'}))},20);`)
  await session.frame('unref');await session.done();assert.equal(session.child.stdin.writableEnded,false)
 }
})

test('the maintained ACP NDJSON adapter reads and writes through the real stdio web adapters',async t=>{
 const entry=new URL('../../deepseek-harness/packages/acp/acp/node_modules/@agentclientprotocol/sdk/dist/stream.js',import.meta.url).pathname
 for(const native of [false,true]){
  const source=`return(async()=>{const {Readable,Writable}=await import('node:stream'),{ndJsonStream}=await import(${JSON.stringify(entry)});const stream=ndJsonStream(Writable.toWeb(process.stdout),Readable.toWeb(process.stdin)),reader=stream.readable.getReader();console.log(JSON.stringify({kind:'ready'}));const frame=await reader.read();const writer=stream.writable.getWriter();await writer.write({kind:'adapter',message:frame.value});await reader.cancel();})();`
  const session=launch(t,native,source);await session.frame('ready');session.child.stdin.write(JSON.stringify({snow:'雪'})+'\n')
  assert.deepEqual(await session.frame('adapter'),{kind:'adapter',message:{snow:'雪'}});await session.done()
 }
})

test('inspecting stdin does not start reading or keep the process alive',async t=>{
 for(const native of [false,true]){
  const session=launch(t,native,`console.log(JSON.stringify({kind:'inspect',same:process.stdin===process.stdin,fd:process.stdin.fd}));`)
  assert.deepEqual(await session.frame('inspect'),{kind:'inspect',same:true,fd:0});await session.done()
 }
})

test('regular-file stdin preserves binary bytes and the original descriptor',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'dsh-stdin-file-'));t.after(()=>rmSync(directory,{recursive:true,force:true}))
 const bytes=Buffer.alloc(4*1024*1024),filename=join(directory,'input');for(let i=0;i<bytes.length;i++)bytes[i]=i%251;writeFileSync(filename,bytes)
 for(const native of [false,true]){
  const descriptor=openSync(filename,'r');let session
  try{session=launch(t,native,`return(async()=>{const fs=await import('node:fs'),{createHash}=await import('node:crypto');const hash=createHash('sha256');let chunks=0,bounded=true,timer=false;setTimeout(()=>timer=true,0);for await(const chunk of process.stdin){hash.update(chunk);chunks++;bounded&&=process.stdin.readableLength<=262144}fs.fstatSync(0);console.log(JSON.stringify({kind:'file',hash:hash.digest('hex'),partial:chunks>1,bounded,timer}))})();`,descriptor)}finally{closeSync(descriptor)}
  assert.deepEqual(await session.frame('file'),{kind:'file',hash:createHash('sha256').update(bytes).digest('hex'),partial:true,bounded:true,timer:true});await session.done()
 }
})

test('Writable normalizes typed-array views into actual bytes and rejects invalid chunks',async t=>{
 const source=`return(async()=>{const {Writable}=await import('node:stream');const chunks=[],errors=[];const stream=new Writable({write(chunk,encoding,callback){chunks.push({buffer:Buffer.isBuffer(chunk),hex:chunk.toString('hex'),encoding});callback()}});for(const chunk of [new Uint8Array([0,255]),new Uint16Array([0x1234]),new DataView(new Uint8Array([4,5,6,7]).buffer,1,2),new ArrayBuffer(2),null,2,{}])try{stream.write(chunk)}catch(error){errors.push({name:error.name,code:error.code})}await new Promise(resolve=>stream.end(resolve));console.log(JSON.stringify({kind:'writable',chunks,errors}))})();`
 const reports=[]
 for(const native of [false,true]){const session=launch(t,native,source);reports.push(await session.frame('writable'));await session.done()}
 assert.deepEqual(reports[1],reports[0]);assert.equal(reports[0].chunks.length,3);assert.equal(reports[0].chunks[2].hex,'0506');assert.equal(reports[0].errors.length,4)
})

test('stdout and stderr preserve invalid UTF-8, NULs and typed-array byte offsets',()=>{
 const source=`const bytes=new Uint8Array([8,0,255,254,65,9]);process.stdout.write(bytes.subarray(1,5));process.stderr.write(new DataView(bytes.buffer,1,4));`
 const expected=spawnSync(process.execPath,['-e',source]),actual=spawnSync(binary,['resolve-evaluate',source])
 assert.ifError(expected.error);assert.ifError(actual.error);assert.equal(expected.status,0);assert.equal(actual.status,0)
 assert.deepEqual(expected.stdout,Buffer.from([0,255,254,65]));assert.deepEqual(actual.stdout,Buffer.concat([expected.stdout,Buffer.from('native host completed\n')]))
 assert.deepEqual(actual.stderr,expected.stderr)
})

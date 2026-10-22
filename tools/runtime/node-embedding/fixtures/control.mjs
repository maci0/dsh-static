import assert from 'node:assert/strict'
import {fork,spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import * as tls from 'node:tls'
import {Worker} from 'node:worker_threads'

if(process.env.DSH_EMBED_CHILD_CONTROL) throw new Error('embedded host selected the wrong child entry')

const result={node:process.versions.node,execPath:process.execPath,checks:[]}
assert.equal(process.versions.node,'26.12.0')
const originalTitle=process.title
process.title='dsh-control'
assert.equal(process.title,'dsh-control')
process.title=originalTitle
const db=new DatabaseSync(':memory:')
db.exec('create virtual table texts using fts5(value)')
db.prepare('insert into texts values (?)').run('embedded engine')
assert.equal(db.prepare('select value from texts where texts match ?').get('engine').value,'embedded engine')
db.close()
result.checks.push('SQLite FTS5')

const root=mkdtempSync(join(tmpdir(),'dsh-node-embed-'))
try{
 const child=spawn('/bin/sh',['-c','cat; printf "%s" "$CONTROL" >&2'],{cwd:root,env:{PATH:'/usr/bin:/bin',CONTROL:'actual stderr'},stdio:['pipe','pipe','pipe']})
 let stdout='',stderr=''
 child.stdout.setEncoding('utf8').on('data',value=>stdout+=value)
 child.stderr.setEncoding('utf8').on('data',value=>stderr+=value)
 child.stdin.end('actual stdin 雪')
 const [code]=await once(child,'close')
 assert.equal(code,0);assert.equal(stdout,'actual stdin 雪');assert.equal(stderr,'actual stderr')
 result.checks.push('child process stdin/stdout/stderr')
}finally{rmSync(root,{recursive:true,force:true})}

const childEntry=new URL('./child-control.mjs',import.meta.url)
const forked=fork(childEntry,[],{env:{...process.env,DSH_EMBED_CHILD_CONTROL:'1'},stdio:['ignore','pipe','pipe','ipc']})
const childMessage=once(forked,'message'),childExit=once(forked,'exit')
const [received]=await Promise.race([childMessage,childExit.then(([code])=>{throw new Error('child entry exited before its IPC response: '+code);})])
assert.equal(received.kind,'actual child entry');assert.equal(received.url,childEntry.href);assert.notEqual(received.pid,process.pid)
assert.equal((await childExit)[0],0)
result.checks.push('fork executes the requested entry and exchanges IPC')

const shared=new SharedArrayBuffer(4)
const worker=new Worker(`const {parentPort,workerData,isMainThread,threadId}=require('node:worker_threads');Atomics.store(new Int32Array(workerData),0,42);parentPort.postMessage({isMainThread,threadId,pid:process.pid});`,{eval:true,workerData:shared})
const message=once(worker,'message'),ended=once(worker,'exit')
const [value]=await message
assert.equal(value.isMainThread,false);assert.ok(value.threadId>0);assert.equal(value.pid,process.pid)
assert.equal(Atomics.load(new Int32Array(shared),0),42)
assert.equal((await ended)[0],0)
result.checks.push('actual worker thread and shared memory')

const bytes=new Uint8Array([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11])
assert.equal(new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.add(20,22),42)
result.checks.push('WebAssembly execution')

const server=createServer((request,response)=>{
 response.writeHead(200,{'content-type':'text/event-stream'})
 response.write('data: first\n\n')
 setTimeout(()=>response.end('data: last\n\n'),100)
})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
try{
 const response=await fetch(`http://127.0.0.1:${server.address().port}/`)
 const reader=response.body.getReader()
 const first=await reader.read()
 assert.equal(new TextDecoder().decode(first.value),'data: first\n\n')
 const last=await reader.read()
 assert.equal(new TextDecoder().decode(last.value),'data: last\n\n')
 assert.equal((await reader.read()).done,true)
 result.checks.push('HTTP fetch with streamed body')
}finally{await new Promise(resolve=>server.close(resolve));server.closeAllConnections()}

const providerModule=await import(new URL('../../../../deepseek-harness/packages/web/web-fetch-http/lib/index.js',import.meta.url))
const providerServer=createServer((request,response)=>{response.writeHead(200,{'content-type':'text/plain; charset=windows-1252'});response.end(Buffer.from([65,128,90]));})
await new Promise(resolve=>providerServer.listen(0,'127.0.0.1',resolve))
try{
 const provider=new providerModule.HttpFetchProvider({maxResponseBytes:10000,maxBodyChars:10000,timeoutMs:3000,maxRedirects:2,userAgent:'dsh-native-control'},async()=>[{address:'127.0.0.1',family:4}])
 const response=await provider.fetch({url:`http://127.0.0.1:${providerServer.address().port}/`})
 assert.equal(response.statusCode,200);assert.deepEqual(response.body,{kind:'text',content:'A€Z'})
 result.checks.push('actual harness Web fetch provider retrieves and decodes')
}finally{await new Promise(resolve=>providerServer.close(resolve));providerServer.closeAllConnections()}

const keys=new URL('../../../../.scratch/node-26.12-embedding/node-v26.12.0/test/fixtures/keys/',import.meta.url)
const cert=readFileSync(new URL('agent1-cert.pem',keys))
const secure=tls.createServer({key:readFileSync(new URL('agent1-key.pem',keys)),cert},socket=>socket.end('verified TLS'))
secure.on('tlsClientError',()=>{})
await new Promise(resolve=>secure.listen(0,'127.0.0.1',resolve))
try{
 const options={host:'127.0.0.1',port:secure.address().port,servername:'agent1',ca:readFileSync(new URL('ca1-cert.pem',keys)),rejectUnauthorized:true}
 const client=tls.connect(options)
 let data='';client.setEncoding('utf8').on('data',chunk=>data+=chunk)
 await once(client,'secureConnect');assert.equal(client.authorized,true)
 await once(client,'end');assert.equal(data,'verified TLS');client.destroy()
 const wrong=tls.connect({...options,servername:'wrong.invalid'})
 const error=await new Promise(resolve=>wrong.once('error',resolve))
 assert.equal(error.code,'ERR_TLS_CERT_ALTNAME_INVALID');wrong.destroy()
 result.checks.push('TLS verification and hostname rejection')
}finally{await new Promise(resolve=>secure.close(resolve))}

const require=createRequire(new URL('../../../../deepseek-harness/packages/subprocess/subprocess-local/package.json',import.meta.url))
const koffi=require('koffi')
const library=koffi.load(null)
assert.equal(library.func('int getpid()')(),process.pid)
result.checks.push('actual Koffi native addon and FFI')
console.log(JSON.stringify(result))

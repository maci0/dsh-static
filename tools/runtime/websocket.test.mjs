import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import http from 'node:http'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'

const fixture=new URL('../../deepseek-harness/packages/test-support/native-embed/tests/native-binary.test.mjs',import.meta.url)
const gateway=createRequire(fixture).resolve('@deepseek-ai/dsh-api-gateway')
const {WebSocket}=createRequire(gateway)('ws')
const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source){
 const values=[spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10000}),spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:10000})].map(result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.split('\n')[0])})
 assert.deepEqual(values[1],values[0])
}

test('corked Writable and Duplex batches preserve writev bytes, callbacks and failures like Node',()=>{
 compare(`return import('node:stream').then(async({Writable,Duplex})=>{
  const results=[];
  for(const Constructor of [Writable,Duplex])for(const objectMode of [false,true])for(const delayed of [false,true])for(const failing of [false,true]){
   const batches=[],callbacks=[];let synchronous=true;
   const stream=new Constructor({objectMode,read(){},write(){throw Error('batch bypassed writev')},writev(chunks,done){batches.push(chunks.map(entry=>objectMode?entry.chunk.id:entry.chunk.toString()));const finish=()=>done(failing?Object.assign(Error('control'),{code:'ECONTROL'}):undefined);if(delayed)setTimeout(finish,1);else finish();}});
   stream.on('error',()=>{});
   const completed=new Promise(resolve=>{stream.cork();for(const [id,value] of [[1,'a'],[2,'bc']])stream.write(objectMode?{id}:value,error=>{callbacks.push([id,error?.code??null,synchronous]);if(callbacks.length===2)resolve();});});
   const queued=stream.writableLength;stream.uncork();const afterUncork=stream.writableLength;synchronous=false;await completed;
   results.push({objectMode,delayed,failing,queued,afterUncork,length:stream.writableLength,batches,callbacks});stream.destroy();
  }
  console.log(JSON.stringify(results));
 });`)
})

test('nested corks retain real queued bytes and end flushes the queue',()=>{
 compare(`return import('node:stream').then(async({Writable,Duplex})=>{
  const values=[];for(const Constructor of [Writable,Duplex]){
   const output=[];const stream=new Constructor({read(){},write(chunk,encoding,callback){output.push(chunk.toString());callback();}});
   stream.cork();stream.cork();stream.write('abc');stream.write('def');
   const first={output:[...output],length:stream.writableLength,state:stream._writableState.length,corks:stream.writableCorked};stream.uncork();
   const second={output:[...output],length:stream.writableLength,corks:stream.writableCorked};
   const finished=new Promise((resolve,reject)=>{stream.once('finish',resolve);stream.once('error',reject)});stream.end('tail');await finished;
   values.push({first,second,output,length:stream.writableLength,corks:stream.writableCorked});stream.destroy();
  }console.log(JSON.stringify(values));
 });`)
})

test('destroying a corked stream fails each buffered callback once without performing writes',()=>{
 compare(`return import('node:stream').then(async({Writable,Duplex})=>{
  const values=[];for(const Constructor of [Writable,Duplex]){
   const calls=[];const stream=new Constructor({read(){},write(chunk,encoding,callback){calls.push('unexpected write');callback();}});
   stream.cork();for(const name of ['first','second'])stream.write(name,error=>calls.push([name,error?.code]));
   const closed=new Promise(resolve=>stream.once('close',resolve));stream.destroy();await closed;
   values.push({calls,destroyed:stream.destroyed,length:stream.writableLength});
  }console.log(JSON.stringify(values));
 });`)
})

async function start(t,runtime,body){
 const home=mkdtempSync(join(tmpdir(),'dsh-upgrade-test-'))
 const env={...process.env,HOME:home,USERPROFILE:home};for(const name of ['DSH_HOME','DSH_INSTALL','DEEPSEEK_API_KEY'])delete env[name]
 const source=`return(async()=>{const http=await import('node:http'),{Duplex}=await import('node:stream'),{AsyncLocalStorage}=await import('node:async_hooks'),{createRequire}=await import('node:module');const {WebSocketServer}=createRequire(${JSON.stringify(gateway)})('ws');const report=value=>console.log(JSON.stringify(value));const server=http.createServer();${body};server.listen(0,'127.0.0.1',()=>report({type:'listen',port:server.address().port}));})();`
 const child=spawn(runtime==='Node'?process.execPath:binary,runtime==='Node'?['-e',`Function(${JSON.stringify(source)})()`]:['resolve-evaluate',source],{env,stdio:['ignore','pipe','pipe']})
 let output='',stderr='';const rows=[],peers=new Set()
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stderr.on('data',data=>stderr+=data)
 child.stdout.on('data',data=>{output+=data;while(output.includes('\n')){const at=output.indexOf('\n'),line=output.slice(0,at);output=output.slice(at+1);try{rows.push(JSON.parse(line))}catch{}}})
 const wait=async predicate=>{const until=Date.now()+15000;for(;;){const row=rows.find(predicate);if(row)return row;if(child.exitCode!==null||child.signalCode!==null)throw new Error(`${runtime} exited: ${stderr}`);if(Date.now()>until)throw new Error(`${runtime} timed out: ${JSON.stringify(rows)} ${stderr}`);await delay(5)}}
 t.after(async()=>{for(const peer of peers){if(peer instanceof WebSocket)peer.terminate();else peer.destroy()}if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited}rmSync(home,{recursive:true,force:true})})
 const {port}=await wait(row=>row.type==='listen')
 return {port,rows,wait,peers,child}
}
async function websocket(server){
 const socket=new WebSocket(`ws://127.0.0.1:${server.port}/`);socket.on('error',()=>{});server.peers.add(socket)
 await once(socket,'open',{signal:AbortSignal.timeout(10000)});return socket
}
async function raw(server){
 const request=http.get({host:'127.0.0.1',port:server.port,headers:{Connection:'Upgrade',Upgrade:'native-test'}})
 const [response,socket,head]=await once(request,'upgrade',{signal:AbortSignal.timeout(10000)})
 assert.equal(response.statusCode,101);socket.on('error',()=>{});server.peers.add(socket);socket.pause();return{socket,head}
}
const handshake=`socket.write(${JSON.stringify('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: native-test\r\n\r\n')},()=>{`

for(const runtime of ['Node','native']){
 test(`${runtime}: actual ws frames, writable state, ping/pong and graceful close use a genuine Duplex`,async t=>{
  const server=await start(t,runtime,`const wss=new WebSocketServer({noServer:true});server.on('upgrade',(request,socket,head)=>wss.handleUpgrade(request,socket,head,ws=>{let index=0;ws.on('message',(data,binary)=>{const current=++index;ws.send(data,{binary},error=>report({type:'ack',index:current,error:error?.code,amount:ws.bufferedAmount,duplex:socket instanceof Duplex,stateLength:socket._writableState.length,publicLength:socket.writableLength}));});ws.on('close',code=>report({type:'closed',code}));}));`)
  const socket=await websocket(server)
  for(const [index,payload]of ['text 雪',Buffer.alloc(1024*1024,0xa7)].entries()){
   const message=once(socket,'message',{signal:AbortSignal.timeout(10000)});socket.send(payload);const[data,binary]=await message
   assert.deepEqual(data,Buffer.from(payload));assert.equal(binary,typeof payload!=='string')
   const ack=await server.wait(row=>row.type==='ack'&&row.index===index+1)
   assert.deepEqual(ack,{type:'ack',index:index+1,amount:0,duplex:true,stateLength:0,publicLength:0})
  }
  const pong=once(socket,'pong',{signal:AbortSignal.timeout(10000)});socket.ping('real ping');assert.equal((await pong)[0].toString(),'real ping')
  const closed=once(socket,'close',{signal:AbortSignal.timeout(10000)});socket.close(1000,'finished');assert.equal((await closed)[0],1000)
  assert.equal((await server.wait(row=>row.type==='closed')).code,1000)
 })

 test(`${runtime}: a paused peer keeps real writes buffered until drain, then every byte and FIN arrives`,async t=>{
  const server=await start(t,runtime,`server.on('upgrade',(request,socket)=>{socket.on('error',error=>report({type:'error',code:error.code}));${handshake}const als=new AsyncLocalStorage();let completed=0;als.run('big',()=>socket.write(Buffer.alloc(16*1024*1024,0x61),error=>{completed++;report({type:'write',name:'big',code:error?.code,store:als.getStore()});}));als.run('tail',()=>socket.write('tail',error=>{completed++;report({type:'write',name:'tail',code:error?.code,store:als.getStore()});}));socket.end(()=>report({type:'finish'}));setTimeout(()=>report({type:'blocked',completed,length:socket.writableLength,stateLength:socket._writableState.length,duplex:socket instanceof Duplex}),50);});});`)
  const {socket,head}=await raw(server),chunks=[head]
  const blocked=await server.wait(row=>row.type==='blocked');assert.equal(blocked.completed,0);assert.ok(blocked.length>=16*1024*1024);assert.equal(blocked.stateLength,blocked.length);assert.equal(blocked.duplex,true)
  const ended=once(socket,'end',{signal:AbortSignal.timeout(15000)});socket.on('data',chunk=>chunks.push(chunk));socket.resume();await ended
  const output=Buffer.concat(chunks);assert.equal(output.length,16*1024*1024+4);assert.ok(output.subarray(0,-4).equals(Buffer.alloc(16*1024*1024,0x61)));assert.equal(output.subarray(-4).toString(),'tail')
  for(const name of ['big','tail'])assert.deepEqual(await server.wait(row=>row.type==='write'&&row.name===name),{type:'write',name,store:'big'})
  await server.wait(row=>row.type==='finish');assert.equal(server.rows.filter(row=>row.type==='error').length,0)
 })

 test(`${runtime}: peer reset fails pending and queued writes exactly once`,async t=>{
  const server=await start(t,runtime,`server.on('upgrade',(request,socket)=>{socket.on('error',error=>report({type:'error',code:error.code}));socket.on('close',()=>report({type:'closed'}));${handshake}let completed=0;for(const name of ['big','queued'])socket.write(name==='big'?Buffer.alloc(16*1024*1024,0x61):'queued',error=>{completed++;report({type:'write',name,code:error?.code});});socket.end(error=>report({type:'end',code:error?.code}));setTimeout(()=>report({type:'blocked',completed,length:socket.writableLength}),50);});});`)
  const {socket}=await raw(server);assert.equal((await server.wait(row=>row.type==='blocked')).completed,0);socket.resetAndDestroy()
  await server.wait(row=>row.type==='closed');for(const name of ['big','queued']){const row=await server.wait(row=>row.type==='write'&&row.name===name);assert.ok(['ECANCELED','ECONNRESET','EPIPE','ERR_STREAM_DESTROYED'].includes(row.code),JSON.stringify(row));assert.equal(server.rows.filter(row=>row.type==='write'&&row.name===name).length,1)}
  const end=await server.wait(row=>row.type==='end');assert.ok(['ECANCELED','ECONNRESET','EPIPE','ERR_STREAM_DESTROYED'].includes(end.code),JSON.stringify(end));assert.equal(server.rows.filter(row=>row.type==='end').length,1)
  assert.equal(server.rows.filter(row=>row.type==='error').length,1)
 })

 test(`${runtime}: upgraded sockets observe actual idle timeout and close`,async t=>{
  const server=await start(t,runtime,`server.on('upgrade',(request,socket)=>{${handshake}socket.setTimeout(30,()=>{report({type:'timeout'});socket.destroy();});socket.on('close',()=>report({type:'closed'}));});});`)
  const {socket}=await raw(server);socket.resume();await server.wait(row=>row.type==='timeout');await server.wait(row=>row.type==='closed');assert.equal(server.rows.filter(row=>row.type==='closed').length,1)
 })
}

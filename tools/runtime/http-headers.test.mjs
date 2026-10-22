import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import net from 'node:net'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
async function launch(t,native,source){
 const env={...process.env};for(const name of Object.keys(env))if(name.startsWith('DSH_')||['DEEPSEEK_API_KEY','NODE_TEST_CONTEXT'].includes(name))delete env[name]
 const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{env,stdio:['pipe','pipe','pipe']}),closed=once(child,'close');let stdout='',stderr=''
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
 const timer=setTimeout(()=>child.kill('SIGKILL'),7000);t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed}})
 return{child,async frame(kind){for(;;){const frame=stdout.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)).find(frame=>frame.kind===kind);if(frame)return frame;if(child.exitCode!==null||child.signalCode!==null)throw Error('Header control exited: '+stderr);await new Promise(resolve=>setTimeout(resolve,5))}},async done(){const result=await closed;assert.deepEqual(result,[0,null],stderr);clearTimeout(timer)}}
}

for(const fragmented of [false,true])test(`HTTP clients enforce the actual default header budget (${fragmented?'fragmented':'complete'} response)`,async t=>{
 for(const native of [false,true]){
  const sockets=new Set(),server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));socket.once('data',data=>{const length=Number(data.toString().match(/GET \/(\d+)/)[1]),head='HTTP/1.1 200 OK\r\nx: '+ 'a'.repeat(length)+'\r\n\r\n';if(!fragmented)socket.end(head);else{socket.write(head.slice(0,100));setTimeout(()=>socket.end(head.slice(100)),5)}})})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise(resolve=>server.close(resolve))})
  const session=await launch(t,native,`return(async()=>{const http=await import('node:http');const results=[];for(const length of [16380,16381,17000]){results.push(await new Promise(resolve=>{http.get({hostname:'127.0.0.1',port:${server.address().port},path:'/'+length,agent:false},response=>{response.resume();response.on('end',()=>resolve({status:response.statusCode,length:response.headers.x.length}))}).on('error',error=>resolve({code:error.code}))}))}console.log(JSON.stringify({kind:'result',max:http.maxHeaderSize,readonly:Object.getOwnPropertyDescriptor(http.default,'maxHeaderSize').set===undefined,results}))})();`)
  assert.deepEqual(await session.frame('result'),{kind:'result',max:16384,readonly:true,results:[{status:200,length:16380},{code:'HPE_HEADER_OVERFLOW'},{code:'HPE_HEADER_OVERFLOW'}]});await session.done()
 }
})

for(const fragmented of [false,true])test(`HTTP servers reject oversized ${fragmented?'fragmented':'complete'} request headers with 431`,async t=>{
 for(const native of [false,true]){
  const session=await launch(t,native,`return import('node:http').then(http=>{const server=http.createServer((request,response)=>response.end('accepted'));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({kind:'ready',port:server.address().port})));process.stdin.once('data',()=>server.close(()=>{process.stdin.destroy();console.log(JSON.stringify({kind:'closed'}))}))});`)
  const{port}=await session.frame('ready'),statuses=[]
  for(const length of [16353,16354,17000]){
   const socket=net.connect(port,'127.0.0.1'),chunks=[];socket.on('data',chunk=>chunks.push(chunk));socket.on('error',()=>{});const ended=new Promise(resolve=>socket.once('close',resolve));t.after(()=>socket.destroy())
   await once(socket,'connect');const request='GET / HTTP/1.1\r\nHost: localhost\r\nX: '+'a'.repeat(length)+'\r\nConnection: close\r\n\r\n'
   if(fragmented){socket.write(request.slice(0,100));await new Promise(resolve=>setTimeout(resolve,5));socket.end(request.slice(100))}else socket.end(request)
   await ended;statuses.push(Number(Buffer.concat(chunks).toString().split(' ')[1]))
  }
  assert.deepEqual(statuses,[200,431,431]);session.child.stdin.end('stop');await session.frame('closed');await session.done()
 }
})

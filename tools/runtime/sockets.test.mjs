import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source){
 const values=[spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024}),spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024})].map(result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);const line=result.stdout.split('\n').find(line=>line.startsWith('{'));assert.ok(line,result.stdout);return JSON.parse(line)})
 assert.deepEqual(values[1],values[0]);return values[0]
}
const imports=`const net=await import('node:net'),{once}=await import('node:events');`

test('unspecified local bind options follow Node defaults without rejecting Undici null addresses',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.end('bound'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const values=[];for(const option of [undefined,null,'',0,false,NaN]){const socket=net.createConnection({host:'127.0.0.1',port:server.address().port,localAddress:option,localPort:option}),chunks=[];socket.on('data',chunk=>chunks.push(chunk));const closed=once(socket,'close');await once(socket,'connect');const bound=socket.localAddress==='127.0.0.1'&&socket.localPort>0;await closed;values.push({bound,data:Buffer.concat(chunks).toString()})}const errors=[];for(const localAddress of [42,{},'not-ip']){const socket=new net.Socket();try{socket.connect({host:'127.0.0.1',port:server.address().port,localAddress})}catch(error){errors.push({name:error.name,code:error.code})}finally{socket.destroy()}}await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({values,errors}))})();`)
 assert.equal(result.values.length,6);for(const value of result.values)assert.deepEqual(value,{bound:true,data:'bound'});assert.equal(result.errors.length,3)
})

test('emitClose false suppresses shared stream close events while preserving errors',()=>{
 const result=compare(`return(async()=>{const {Readable,Writable,Duplex}=await import('node:stream');const result=[];for(const Constructor of [Readable,Writable,Duplex])for(const emitClose of [false,true]){const events=[];const stream=new Constructor({emitClose,read(){},write(chunk,encoding,callback){callback();}});stream.on('error',error=>events.push(error.message));stream.on('close',()=>events.push('close'));stream.destroy(new Error('expected'));await new Promise(resolve=>setTimeout(resolve,5));result.push({events,destroyed:stream.destroyed});}console.log(JSON.stringify({result}));})();`)
 assert.deepEqual(result.result.map(value=>value.events),[['expected'],['expected','close'],['expected'],['expected','close'],['expected'],['expected','close']])
})

test('real TCP sockets exchange binary data with before-connect writes, addresses and half closes',()=>{
 const result=compare(`return(async()=>{${imports}const request=Buffer.from('00ff41626300','hex'),response=Buffer.from('deadbeef00','hex');const values={};let accepted;
 const server=net.createServer({allowHalfOpen:true},socket=>{accepted=socket;values.instance=socket instanceof net.Socket;values.server=socket.server===server;values.peer=socket.remoteAddress==='127.0.0.1'&&socket.remoteFamily==='IPv4'&&socket.remotePort>0;const chunks=[];socket.on('data',chunk=>chunks.push(chunk));socket.on('end',()=>{values.request=Buffer.concat(chunks).toString('hex');socket.end(response);});});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const endpoint=server.address();values.address=endpoint.address==='127.0.0.1'&&endpoint.family==='IPv4'&&endpoint.port>0;
 const socket=new net.Socket({noDelay:true,keepAlive:true,keepAliveInitialDelay:1000});const chunks=[];socket.on('data',chunk=>chunks.push(chunk));const closed=once(socket,'close');socket.connect(endpoint.port,'127.0.0.1');socket.end(request);await closed;
 values.response=Buffer.concat(chunks).toString('hex');values.bytes=[socket.bytesRead,socket.bytesWritten,accepted.bytesRead,accepted.bytesWritten];values.destroyed=socket.destroyed;await new Promise(resolve=>server.close(resolve));values.listening=server.listening;console.log(JSON.stringify(values));})();`)
 assert.deepEqual(result.bytes,[5,6,6,5]);assert.equal(result.request,'00ff41626300');assert.equal(result.response,'deadbeef00')
})

test('Unix filesystem and Linux abstract endpoints perform actual echo and clean up bound paths',()=>{
 const result=compare(`return(async()=>{${imports}const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-net-'));const values=[];try{for(const endpoint of [path.join(root,'sock'),'\\0dsh-net-'+process.pid]){const server=net.createServer(socket=>socket.pipe(socket));await new Promise(resolve=>server.listen(endpoint,resolve));const address=server.address()===endpoint,client=net.createConnection(endpoint),chunks=[];client.on('data',chunk=>chunks.push(chunk));const closed=once(client,'close');client.end('unix-bytes');await closed;await new Promise(resolve=>server.close(resolve));values.push({address,value:Buffer.concat(chunks).toString(),removed:!fs.existsSync(endpoint)});}}finally{fs.rmSync(root,{recursive:true,force:true});}console.log(JSON.stringify({values}));})();`)
 assert.equal(result.values.length,2);for(const value of result.values)assert.equal(value.value,'unix-bytes')
})

test('family attempts use the real failed connection then connect the next DNS answer',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.end('connected'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const attempts=[],failures=[],lookups=[];const client=new net.Socket();client.on('connectionAttempt',(address,port,family)=>attempts.push([address,family]));client.on('connectionAttemptFailed',(address,port,family,error)=>failures.push([address,family,error.code]));client.on('lookup',(error,address,family)=>lookups.push([error?.code??null,address,family]));const chunks=[];client.on('data',chunk=>chunks.push(chunk));const closed=once(client,'close');client.connect({host:'control.test',port:server.address().port,lookup(host,options,callback){process.nextTick(()=>callback(null,[{address:'127.0.0.2',family:4},{address:'127.0.0.1',family:4}]));}});await closed;await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({attempts,failures,lookups,value:Buffer.concat(chunks).toString(),addresses:client.autoSelectFamilyAttemptedAddresses.map(value=>value.split(':')[0])}));})();`)
 assert.equal(result.value,'connected');assert.deepEqual(result.failures,[['127.0.0.2',4,'ECONNREFUSED']])
})

test('server close waits for accepted sockets and getConnections reports real connections',()=>{
 const result=compare(`return(async()=>{${imports}let accepted;const server=net.createServer(socket=>{accepted=socket;});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=net.createConnection({host:'127.0.0.1',port:server.address().port});client.on('error',()=>{});await once(client,'connect');while(!accepted)await new Promise(resolve=>setTimeout(resolve,1));const count=await new Promise((resolve,reject)=>server.getConnections((error,count)=>error?reject(error):resolve(count)));let closed=false;const closing=new Promise(resolve=>server.close(()=>{closed=true;resolve();}));await new Promise(resolve=>setTimeout(resolve,5));const before=closed;accepted.destroy();client.destroy();await closing;const after=await new Promise(resolve=>server.getConnections((error,count)=>resolve(count)));console.log(JSON.stringify({count,before,closed,after,listening:server.listening}));})();`)
 assert.deepEqual(result,{count:1,before:false,closed:true,after:0,listening:false})
})

test('unreachable idle socket cycles are collected without keeping the event loop alive',()=>{
 const result=compare(`return(async()=>{${imports}let weak;(()=>{const socket=new net.Socket();socket.on('data',()=>socket);weak=new WeakRef(socket);})();for(let i=0;i<10;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}console.log(JSON.stringify({collected:weak.deref()===undefined}));})();`)
 assert.equal(result.collected,true)
})

test('paused TCP peers apply real backpressure and deliver every byte before FIN',()=>{
 const result=compare(`return(async()=>{${imports}const size=16*1024*1024,payload=Buffer.alloc(size,0xa7);let received=0,valid=true,ended=false,accepted;const server=net.createServer(socket=>{accepted=socket;socket.pause();socket.on('data',chunk=>{received+=chunk.length;for(const byte of chunk)if(byte!==0xa7)valid=false;});socket.on('end',()=>{ended=true;});setTimeout(()=>socket.resume(),30);});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=net.createConnection(server.address().port,'127.0.0.1');client.resume();await once(client,'connect');let writeCount=0,endCount=0;const backpressure=!client.write(payload,error=>{if(error)throw error;writeCount++;});const queued=client.writableLength>0;client.end(()=>endCount++);await once(client,'close');await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({received,valid,ended,backpressure,queued,writeCount,endCount,written:client.bytesWritten,read:accepted.bytesRead}));})();`)
 assert.equal(result.received,16*1024*1024);assert.equal(result.valid,true);assert.equal(result.backpressure,true)
})

test('raw socket timeouts use native deadlines and preserve async context',()=>{
 const result=compare(`return(async()=>{${imports}const{AsyncLocalStorage}=await import('node:async_hooks');const storage=new AsyncLocalStorage(),values=[];const server=net.createServer(socket=>socket.resume());await new Promise(resolve=>storage.run('server',()=>server.listen(0,'127.0.0.1',resolve)));const client=new net.Socket();client.on('connect',()=>values.push(['connect',storage.getStore()]));const start=Date.now();storage.run('timer',()=>client.setTimeout(20,()=>{values.push(['timeout',storage.getStore()]);client.destroy();}));const closed=once(client,'close');storage.run('client',()=>client.connect(server.address().port,'127.0.0.1'));await closed;const elapsed=Date.now()-start;await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({values,deadline:elapsed>=15&&elapsed<500,timeout:client.timeout}));})();`)
 assert.equal(result.deadline,true)
})

test('TCP reset reaches the peer as a real reset error',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.resetAndDestroy());await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=net.createConnection(server.address().port,'127.0.0.1'),errors=[];client.on('error',error=>errors.push(error.code));client.resume();await new Promise(resolve=>client.on('close',resolve));await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({errors,destroyed:client.destroyed}));})();`)
 assert.deepEqual(result.errors,['ECONNRESET'])
})

test('cancelled DNS lookups cannot connect or emit success after destruction',()=>{
 const result=compare(`return(async()=>{${imports}const controller=new AbortController(),calls=[],client=new net.Socket({signal:controller.signal});client.on('lookup',()=>calls.push('lookup'));client.on('connect',()=>calls.push('connect'));client.on('ready',()=>calls.push('ready'));client.on('error',error=>calls.push(error.code));client.on('close',hadError=>calls.push(['close',hadError]));client.connect({host:'late.test',port:1,signal:controller.signal,lookup(host,options,callback){setTimeout(()=>callback(null,[{address:'127.0.0.1',family:4}]),10);}});controller.abort('cancelled');await new Promise(resolve=>setTimeout(resolve,25));console.log(JSON.stringify({calls,destroyed:client.destroyed}));})();`)
 assert.equal(result.destroyed,true);assert.ok(!result.calls.includes('connect'))
})

test('closed sockets can reconnect and servers can relisten using new native handles',()=>{
 const result=compare(`return(async()=>{${imports}const values=[],server=net.createServer(socket=>socket.end('round')),client=new net.Socket();for(let i=0;i<3;i++){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const chunks=[];const onData=chunk=>chunks.push(chunk);client.on('data',onData);const closed=once(client,'close');client.connect(server.address().port,'127.0.0.1');await closed;values.push({data:Buffer.concat(chunks).toString(),bytes:client.bytesRead,destroyed:client.destroyed});client.removeListener('data',onData);await new Promise(resolve=>server.close(resolve));}console.log(JSON.stringify({values}));})();`)
 assert.equal(result.values.length,3);assert.ok(result.values.every(value=>value.data==='round'))
})

test('binding a Unix endpoint preserves an existing regular file and reports the OS error',()=>{
 const result=compare(`return(async()=>{${imports}const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-net-file-'));const endpoint=path.join(root,'keep');fs.writeFileSync(endpoint,'preserved');try{const server=net.createServer(),error=once(server,'error');server.listen(endpoint);const[failure]=await error;await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({code:failure.code,contents:fs.readFileSync(endpoint,'utf8')}));}finally{fs.rmSync(root,{recursive:true,force:true});}})();`)
 assert.deepEqual(result,{code:'EADDRINUSE',contents:'preserved'})
})

test('IPv6 sockets and default dual-stack listeners report actual kernel endpoints',()=>{
 const result=compare(`return(async()=>{${imports}const values=[];for(const host of ['::1',undefined]){const server=net.createServer(socket=>socket.end('ipv6'));await new Promise(resolve=>server.listen({port:0,...(host?{host}:{})},resolve));const endpoint=server.address(),client=net.createConnection({port:endpoint.port,host:'::1'}),chunks=[];client.on('data',chunk=>chunks.push(chunk));const closed=once(client,'close');await once(client,'connect');const family=client.localFamily,remote=client.remoteAddress,local=client.localAddress;await closed;await new Promise(resolve=>server.close(resolve));values.push({family,remote,local,server: endpoint.family,value:Buffer.concat(chunks).toString()});}console.log(JSON.stringify({values}));})();`)
 assert.ok(result.values.every(value=>value.family==='IPv6'&&value.value==='ipv6'))
})

test('dropping excess connections uses real accepted sockets and reports their endpoints',()=>{
 const result=compare(`return(async()=>{${imports}let accepted;const server=net.createServer(socket=>{accepted=socket;socket.resume();});server.maxConnections=1;await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const first=net.createConnection(server.address().port,'127.0.0.1');first.resume();await once(first,'connect');while(!accepted)await new Promise(resolve=>setTimeout(resolve,1));const dropped=once(server,'drop');const second=net.createConnection(server.address().port,'127.0.0.1');second.resume();const secondClosed=once(second,'close');const[info]=await dropped;await secondClosed;const count=await new Promise(resolve=>server.getConnections((error,count)=>resolve(count)));const firstClosed=once(first,'close');first.end();await firstClosed;await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({count,drop:info.localAddress==='127.0.0.1'&&info.remoteAddress==='127.0.0.1'&&info.localFamily==='IPv4'&&info.remoteFamily==='IPv4'&&info.localPort>0&&info.remotePort>0}));})();`)
 assert.deepEqual(result,{count:1,drop:true})
})

test('repeated connections and failures release actual descriptors after close',()=>{
 const result=compare(`return(async()=>{${imports}const fs=await import('node:fs');const count=()=>fs.readdirSync('/proc/self/fd').length;const server=net.createServer(socket=>socket.end('ok'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));async function success(){const client=net.createConnection(server.address().port,'127.0.0.1');client.resume();await once(client,'close');}await success();const before=count();for(let i=0;i<30;i++)await success();const after=count(),port=server.address().port;await new Promise(resolve=>server.close(resolve));const errors=[];for(let i=0;i<10;i++){const client=net.createConnection(port,'127.0.0.1');client.on('error',error=>errors.push(error.code));await new Promise(resolve=>client.on('close',resolve));}await new Promise(resolve=>setTimeout(resolve,5));console.log(JSON.stringify({stable:after<=before,errors}));})();`)
 assert.equal(result.stable,true);assert.equal(result.errors.length,10)
})

test('adopting inherited fd 3 exchanges bytes over the actual owned duplex descriptor',async t=>{
 const payload=Buffer.from('00ff41424300010203','hex'),reports=[];
 for(const native of [false,true]){
  const source=`return(async()=>{const{Socket}=await import('node:net');const socket=new Socket({fd:3});socket.on('error',error=>{throw error;});socket.on('data',chunk=>socket.write(chunk));socket.on('close',()=>console.log(JSON.stringify({read:socket.bytesRead,written:socket.bytesWritten})));})();`;
  const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{stdio:['ignore','pipe','pipe','pipe']});
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(resolve=>child.once('exit',resolve));child.kill('SIGKILL');await exited;}});
  const chunks=[];let output='',stderr='';child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);child.stdio[3].on('data',chunk=>chunks.push(chunk));
  const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',(code,signal)=>resolve({code,signal}));});
  child.stdio[3].end(payload);const timer=setTimeout(()=>child.kill('SIGKILL'),10000);const status=await exited;clearTimeout(timer);
  assert.equal(status.code,0,stderr);assert.equal(status.signal,null);assert.deepEqual(Buffer.concat(chunks),payload);
  reports.push(JSON.parse(output.split('\n').find(line=>line.startsWith('{'))));
 }
 assert.deepEqual(reports,[{read:payload.length,written:payload.length},{read:payload.length,written:payload.length}]);
})

test('unref releases actual listener and socket event-loop liveness',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.unref());await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const socket=net.createConnection(server.address().port,'127.0.0.1');await once(socket,'connect');socket.unref();server.unref();socket.setTimeout(2000,()=>console.log('unexpected timeout'));console.log(JSON.stringify({connected:true}));})();`)
 assert.deepEqual(result,{connected:true})
})

test('active socket cycles survive GC until real I/O completes and are collectible after close',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.end('live'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));let weak;const done=new Promise((resolve,reject)=>{(()=>{const socket=net.createConnection(server.address().port,'127.0.0.1');weak=new WeakRef(socket);const chunks=[];socket.on('data',chunk=>{chunks.push(chunk);if(socket.destroyed)throw new Error('premature destruction');});socket.on('error',reject);socket.on('close',()=>resolve(Buffer.concat(chunks).toString()));})();});gc();const retained=weak.deref()!==undefined,value=await done;await new Promise(resolve=>server.close(resolve));for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}console.log(JSON.stringify({retained,value,collected:weak.deref()===undefined}));})();`)
 assert.deepEqual(result,{retained:true,value:'live',collected:true})
})

test('uncaught native socket callback errors propagate and explicit exit cancels pending I/O safely',()=>{
 for(const native of [false,true])for(const exit of [false,true]){
  const source=`return(async()=>{${imports}const server=net.createServer(socket=>${exit?'socket.pause()':"socket.end('throw')"});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=net.createConnection(server.address().port,'127.0.0.1');${exit?"await once(client,'connect');client.write(Buffer.alloc(16*1024*1024));process.exit(23);":"client.on('data',()=>{throw new Error('socket callback failure control');});"}})();`;
  const result=spawnSync(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10000});
  assert.ifError(result.error);assert.equal(result.signal,null,result.stderr);if(exit)assert.equal(result.status,23,result.stderr);else{assert.notEqual(result.status,0);assert.match(result.stderr,/socket callback failure control/);}
 }
})

test('peer reset settles active, queued and end callbacks exactly once with real errors',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>{socket.pause();setTimeout(()=>socket.resetAndDestroy(),25);});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=net.createConnection(server.address().port,'127.0.0.1'),calls=[],errors=[];client.on('error',error=>errors.push(error.code));await once(client,'connect');const closed=new Promise(resolve=>client.once('close',hadError=>resolve(hadError)));client.write(Buffer.alloc(16*1024*1024),error=>calls.push(['active',error?.code??null]));client.write('queued',error=>calls.push(['queued',error?.code??null]));client.end(error=>calls.push(['end',error?.code??null]));const hadError=await closed;await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({calls,errors,hadError}));})();`)
 assert.equal(result.calls.length,3);assert.equal(result.hadError,true)
})

test('current TCP keep-alive options and type of service operate on real kernel sockets',()=>{
 const result=compare(`return(async()=>{${imports}const values=[];for(const host of ['127.0.0.1','::1']){const server=net.createServer(socket=>socket.resume());await new Promise(resolve=>server.listen(0,host,resolve));const client=new net.Socket({typeOfService:32,keepAlive:true,keepAliveInitialDelay:1000});const cached=client.getTypeOfService();client.connect(server.address().port,host);await once(client,'connect');const initial=client.getTypeOfService();client.setTypeOfService(40);const changed=client.getTypeOfService(),returns=client.setNoDelay()===client&&client.setKeepAlive({enable:true,initialDelay:1000,interval:2000,count:4})===client&&client.setKeepAlive(false)===client;const invalid=[];for(const value of [undefined,'32',NaN,-1,256,1.5])try{client.setTypeOfService(value);invalid.push(null);}catch(error){invalid.push(error.code);}const closed=once(client,'close');client.end();await closed;await new Promise(resolve=>server.close(resolve));values.push({cached,initial,changed,returns,invalid});}console.log(JSON.stringify({values}));})();`)
 assert.ok(result.values.every(value=>value.initial===32&&value.changed===40&&value.returns))
})

test('resetting a socket without a transport delivers ERR_SOCKET_CLOSED',()=>{
 const result=compare(`return(async()=>{${imports}const socket=new net.Socket(),errors=[];socket.on('error',error=>errors.push(error.code));const closed=new Promise(resolve=>socket.once('close',resolve));socket.resetAndDestroy();const hadError=await closed;console.log(JSON.stringify({errors,hadError,destroyed:socket.destroyed}));})();`)
 assert.deepEqual(result.errors,['ERR_SOCKET_CLOSED'])
})

test('unused sockets finish and close without creating a fake transport',()=>{
 const result=compare(`return(async()=>{${imports}const results=[];for(const operation of ['end','destroy','write']){const socket=new net.Socket(),events=[];socket.on('error',error=>events.push(['error',error.code]));socket.on('finish',()=>events.push(['finish']));const closed=new Promise(resolve=>socket.once('close',(...args)=>{events.push(['close',...args]);resolve();}));if(operation==='write')socket.write('closed',error=>events.push(['write',error?.code]));else if(operation==='end'){const finished=once(socket,'finish');socket.end();await finished;events.push(['afterFinish',socket.destroyed,socket.pending]);socket.destroy();}else socket.destroy();await closed;results.push({operation,events,destroyed:socket.destroyed,pending:socket.pending});}console.log(JSON.stringify({results}));})();`)
 assert.equal(result.results.length,3)
})

test('an idle HTTP server and file watcher sleep while the native loop has no work',()=>{
 const result=compare(`return(async()=>{const http=await import('node:http'),fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-idle-net-')),watch=fs.watch(root,()=>{}),server=http.createServer((request,response)=>response.end('ok'));try{await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const ticks=()=>{const stat=fs.readFileSync('/proc/self/stat','utf8'),parts=stat.slice(stat.lastIndexOf(')')+2).split(' ');return Number(parts[11])+Number(parts[12]);};const before=ticks();await new Promise(resolve=>setTimeout(resolve,1000));const used=ticks()-before;console.log(JSON.stringify({idle:used<20}));}finally{watch.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});}})();`)
 assert.equal(result.idle,true)
})

test('unreferenced native sockets and timers still run while the HTTP loop is alive',()=>{
 const result=compare(`return(async()=>{${imports}const http=await import('node:http'),web=http.createServer();await new Promise(resolve=>web.listen(0,'127.0.0.1',resolve));let peer;const server=net.createServer(socket=>{peer=socket;socket.unref();});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));server.unref();const client=net.createConnection(server.address().port,'127.0.0.1');await once(client,'connect');client.unref();const start=Date.now();await new Promise(resolve=>client.setTimeout(20,resolve));const deadline=Date.now()-start<500;client.destroy();peer.destroy();await new Promise(resolve=>server.close(resolve));await new Promise(resolve=>web.close(resolve));console.log(JSON.stringify({deadline}));})();`)
 assert.deepEqual(result,{deadline:true})
})


test('a completed FIN callback succeeds before close when EOF arrived first',()=>{
 const result=compare(`return(async()=>{${imports}const server=net.createServer(socket=>socket.end('response'));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const client=new net.Socket({allowHalfOpen:true}),events=[];client.on('data',()=>{});client.on('end',()=>{events.push('end');client.end(error=>events.push(error?.code??'end callback'));});client.on('finish',()=>events.push('finish'));const closed=once(client,'close');client.connect(server.address().port,'127.0.0.1');await closed;events.push('close');await new Promise(resolve=>server.close(resolve));console.log(JSON.stringify({events}));})();`)
 assert.deepEqual(result.events,['end','end callback','finish','close'])
})

test('socket abort reports the original cause and removes its resistant listener after close',()=>{
 const result=compare(`return(async()=>{${imports}const controller=new AbortController(),cause={reason:'control'},errors=[];let weak,closed;(()=>{const socket=new net.Socket({signal:controller.signal});weak=new WeakRef(socket);socket.on('error',error=>errors.push({code:error.code,same:error.cause===cause}));closed=new Promise(resolve=>socket.once('close',resolve));})();controller.abort(cause);await closed;for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}console.log(JSON.stringify({errors,collected:weak.deref()===undefined,signalAlive:controller.signal.aborted}));})();`)
 assert.deepEqual(result,{errors:[{code:'ABORT_ERR',same:true}],collected:true,signalAlive:true})
})

test('Duplex automatic destruction waits for both halves and honors autoDestroy false',()=>{
 const result=compare(`return(async()=>{const {Duplex}=await import('node:stream'),{once}=await import('node:events'),values=[];for(const autoDestroy of [true,false]){let closes=0,destroys=0;const stream=new Duplex({autoDestroy,allowHalfOpen:false,read(){},write(chunk,encoding,callback){callback();},destroy(error,callback){destroys++;callback(error);}});stream.on('close',()=>closes++);const ended=once(stream,'end'),finished=once(stream,'finish');stream.resume();stream.push(null);await ended;await finished;await new Promise(resolve=>setTimeout(resolve,0));values.push({autoDestroy,destroyed:stream.destroyed,closes,destroys,writableEnded:stream.writableEnded});if(!stream.destroyed){const closed=once(stream,'close');stream.destroy();await closed;}}console.log(JSON.stringify({values}));})();`)
 assert.deepEqual(result.values,[{autoDestroy:true,destroyed:true,closes:1,destroys:1,writableEnded:true},{autoDestroy:false,destroyed:false,closes:0,destroys:0,writableEnded:true}])
})

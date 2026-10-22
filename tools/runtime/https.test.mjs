import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import https from 'node:https'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{after} from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname,fixtures=mkdtempSync(join(tmpdir(),'dsh-https-'))
const generated=spawnSync(new URL('./.build/fixture-tls-certificates',import.meta.url).pathname,[fixtures],{encoding:'utf8'});assert.equal(generated.status,0,generated.stderr);after(()=>rmSync(fixtures,{recursive:true,force:true}))
const pem=name=>readFileSync(join(fixtures,name+'.pem')),file=name=>JSON.stringify(join(fixtures,name+'.pem'))
async function server(t,options={},handler=(request,response)=>response.end('HTTPS response')){
 const peers=new Set(),value=https.createServer({key:pem('server-key'),cert:pem('server-cert'),...options},handler);value.on('connection',socket=>{peers.add(socket);socket.on('error',()=>{});socket.on('close',()=>peers.delete(socket))});value.on('tlsClientError',()=>{});await new Promise(resolve=>value.listen(0,'127.0.0.1',resolve));t.after(async()=>{for(const peer of peers)peer.destroy();await new Promise(resolve=>value.close(resolve));});return value.address().port
}
async function invoke(t,native,source){
 const home=mkdtempSync(join(tmpdir(),'dsh-https-home-')),env={...process.env,HOME:home,USERPROFILE:home};for(const key of ['DSH_HOME','DSH_INSTALL','DEEPSEEK_API_KEY'])delete env[key]
 const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);const exited=once(child,'exit'),timer=setTimeout(()=>child.kill('SIGKILL'),15000);t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}rmSync(home,{recursive:true,force:true});});const[status,signal]=await exited;clearTimeout(timer);assert.equal(signal,null,stderr);assert.equal(status,0,stderr);const line=stdout.split('\n').find(line=>line.startsWith('{'));assert.ok(line,stdout+'\n'+stderr);return JSON.parse(line)
}
async function compare(t,source){const expected=await invoke(t,false,source),actual=await invoke(t,true,source);assert.deepEqual(actual,expected);return actual}
const imports="const https=await import('node:https'),fs=await import('node:fs');"

test('HTTP header validators expose Node errors and reject injection in strict and relaxed modes',async t=>{
 const result=await compare(t,`return(async()=>{const {validateHeaderName,validateHeaderValue}=await import('node:http');const capture=fn=>{try{fn();return {ok:true}}catch(error){return {name:error.name,code:error.code??null,...error.code?{message:error.message}:{}}}};const names=['X-Test',"!#$%&'*+-.^_\u0060|~09AZaz",'',null,undefined,42,{},'bad name','bad:header','name\\r\\nx','雪'];const values=[undefined,null,true,42,'',[],['a','b'],{},'tab\\tspace é','bad\\r\\nHeader: x','bad\\0',...Array.from({length:256},(_,i)=>String.fromCharCode(i)),'雪'];console.log(JSON.stringify({names:names.flatMap(name=>[undefined,'Custom label'].map(label=>capture(()=>validateHeaderName(name,label)))),values:values.flatMap(value=>[false,true].map(lenient=>capture(()=>validateHeaderValue('X-Test',value,lenient))))}));})();`)
 assert.equal(result.names[0].ok,true);assert.equal(result.names[4].code,'ERR_INVALID_HTTP_TOKEN')
 assert.equal(result.values[0].code,'ERR_HTTP_INVALID_HEADER_VALUE');assert.equal(result.values[18].code,'ERR_INVALID_CHAR')
})

test('HTTPS GET verifies a real certificate and preserves request/response bytes and headers',async t=>{
 const port=await server(t,{},(request,response)=>{response.setHeader('x-control','encrypted');response.setHeader('content-type','application/octet-stream');response.end(Buffer.from('00ff41626300','hex'));})
 const value=await compare(t,`return(async()=>{${imports}const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),path:'/test?x=1',agent:false},response=>{const chunks=[];response.on('data',chunk=>chunks.push(chunk));response.on('error',reject);response.on('end',()=>resolve({status:response.statusCode,header:response.headers['x-control'],type:response.headers['content-type'],data:Buffer.concat(chunks).toString('hex'),complete:response.complete}));}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.equal(value.data,'00ff41626300');assert.equal(value.status,200)
})

for(const scenario of ['unknown-ca','hostname','expired','bad-san','allow-untrusted'])test('HTTPS certificate policy: '+scenario,async t=>{
 const port=await server(t,scenario==='expired'?{key:pem('expired-key'),cert:pem('expired-cert')}:scenario==='bad-san'?{key:pem('bad-san-key'),cert:pem('bad-san-cert')}: {})
 const value=await compare(t,`return(async()=>{${imports}const result=await new Promise(resolve=>{const request=https.get({hostname:'127.0.0.1',port:${port},servername:${JSON.stringify(scenario==='hostname'?'wrong.example':'localhost')},ca:fs.readFileSync(${file(['unknown-ca','allow-untrusted'].includes(scenario)?'other-cert':'ca-cert')}),rejectUnauthorized:${scenario!=='allow-untrusted'},agent:false},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve({data,status:response.statusCode}));});request.on('error',error=>resolve({code:error.code}));});console.log(JSON.stringify(result));})();`)
 if(scenario==='allow-untrusted')assert.deepEqual(value,{data:'HTTPS response',status:200});else assert.ok(value.code)
})

test('HTTPS POST preserves chunked binary bytes and completes actual write callbacks',async t=>{
 const port=await server(t,{},(request,response)=>{const chunks=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',()=>response.end(JSON.stringify({method:request.method,path:request.url,data:Buffer.concat(chunks).toString('hex'),chunked:request.headers['transfer-encoding']})));})
 const value=await compare(t,`return(async()=>{${imports}const {Buffer}=await import('node:buffer');const callbacks=[];let finished=false,synchronous=true;const result=await new Promise((resolve,reject)=>{const request=https.request({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),method:'POST',path:'/upload?x=2',agent:false},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve({response:JSON.parse(data),callbacks,finished}));});request.on('error',reject);request.on('finish',()=>finished=true);request.write(Buffer.from('00ff41626300','hex'),error=>{if(error)reject(error);callbacks.push({name:'write',synchronous});});request.end('tail',error=>{if(error)reject(error);callbacks.push({name:'end',synchronous});});synchronous=false;});console.log(JSON.stringify(result));})();`)
 assert.equal(value.response.data,'00ff416263007461696c');assert.equal(value.response.chunked,'chunked');assert.equal(value.finished,true);assert.deepEqual(value.callbacks,[{name:'write',synchronous:false},{name:'end',synchronous:false}])
})

test('HTTPS paused 16 MiB upload waits for actual drain and preserves every byte',async t=>{
 const port=await server(t,{},(request,response)=>{let length=0,valid=true;request.pause();setTimeout(()=>request.resume(),100);request.on('data',chunk=>{length+=chunk.length;valid&&=chunk.every(byte=>byte===109);});request.on('end',()=>response.end(JSON.stringify({length,valid})));})
 const value=await compare(t,`return(async()=>{${imports}const {Buffer}=await import('node:buffer');let callbacks=0,drains=0,finished=false;const result=await new Promise((resolve,reject)=>{const request=https.request({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),method:'POST',agent:false},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve({response:JSON.parse(data),callbacks,drains,finished,accepted,needDrain}));});request.on('error',reject);request.on('finish',()=>finished=true);request.once('drain',()=>{drains++;request.end(error=>{if(error)reject(error);callbacks++;});});const accepted=request.write(Buffer.alloc(16*1024*1024,109),error=>{if(error)reject(error);callbacks++;});const needDrain=request.writableNeedDrain;if(accepted)reject(new Error('Upload did not exercise backpressure'));});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{response:{length:16*1024*1024,valid:true},callbacks:2,drains:1,finished:true,accepted:false,needDrain:true})
})

test('HTTPS authenticates a client certificate using an encrypted private key',async t=>{
 const port=await server(t,{ca:pem('ca-cert'),requestCert:true,rejectUnauthorized:true},(request,response)=>response.end(JSON.stringify({authorized:request.socket.authorized,peer:request.socket.getPeerCertificate().subject.CN})))
 const value=await compare(t,`return(async()=>{${imports}const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),key:fs.readFileSync(${file('client-encrypted-key')}),cert:fs.readFileSync(${file('client-cert')}),passphrase:'control secret',agent:false},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve(JSON.parse(data)));}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.equal(value.authorized,true)
})

test('HTTPS Agent certificate options and Host header select real TLS identity and SNI',async t=>{
 const port=await server(t,{},(request,response)=>response.end(JSON.stringify({servername:request.socket.servername,host:request.headers.host})))
 const value=await compare(t,`return(async()=>{${imports}const agent=new https.Agent({ca:fs.readFileSync(${file('ca-cert')})});const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},headers:{Host:'localhost:${port}'},agent},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve(JSON.parse(data)));}).on('error',reject);});agent.destroy();console.log(JSON.stringify(result));})();`)
 assert.equal(value.servername,'localhost');assert.equal(value.host,`localhost:${port}`)
})

test('HTTP request validation rejects method, path and header injection before opening a connection',async t=>{
 const value=await compare(t,`return(async()=>{${imports}const results=[];for(const options of [{method:'GET\\r\\nInjected: x'},{path:'/\\r\\nInjected: x'},{headers:{'x\\r\\nInjected':'x'}},{headers:{x:'x\\r\\nInjected: x'}}]){try{const request=https.request({hostname:'127.0.0.1',port:1,...options});request.destroy();results.push('accepted');}catch(error){results.push(error.code);}}console.log(JSON.stringify({results}));})();`)
 assert.deepEqual(value.results,['ERR_INVALID_HTTP_TOKEN','ERR_UNESCAPED_CHARACTERS','ERR_INVALID_HTTP_TOKEN','ERR_INVALID_CHAR'])
})

test('HTTPS server rejects invalid credentials before opening a listener',async t=>{
 const value=await compare(t,`return(async()=>{${imports}let rejected=false;try{https.createServer({key:'invalid private key',cert:fs.readFileSync(${file('server-cert')})});}catch(error){rejected=!!error.code;}console.log(JSON.stringify({rejected}));})();`)
 assert.equal(value.rejected,true)
})

for(const cancel of ['abort','timeout','agent'])test('HTTPS '+cancel+' closes the actual pending request and preserves its error',async t=>{
 const port=await server(t,{},()=>{})
 const value=await compare(t,`return(async()=>{${imports}const controller=new AbortController(),cause=new Error('cancel control'),agent=new https.Agent({ca:fs.readFileSync(${file('ca-cert')})});let error,timeouts=0;const result=await new Promise(resolve=>{const request=https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',agent,signal:controller.signal});request.on('error',value=>error={code:value.code,cause:value.cause===cause,name:value.name});request.on('close',()=>{agent.destroy();resolve({error,timeouts,destroyed:request.destroyed});});${cancel==='abort'?"setTimeout(()=>controller.abort(cause),30);":"request.setTimeout(30,()=>{timeouts++;"+(cancel==='agent'?"agent.destroy();":"request.destroy(Object.assign(cause,{code:'CONTROL_TIMEOUT'}));")+"});"}});console.log(JSON.stringify(result));})();`)
 assert.equal(value.error.code,cancel==='abort'?'ABORT_ERR':cancel==='agent'?'ECONNRESET':'CONTROL_TIMEOUT');assert.equal(value.destroyed,true)
})

test('HTTPS response buffers bytes until a consumer reads the genuine Readable',async t=>{
 const port=await server(t,{},(request,response)=>response.end(Buffer.from('00ff41626300','hex')))
 const value=await compare(t,`return(async()=>{${imports}const {Readable}=await import('node:stream'),{Buffer}=await import('node:buffer');const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),agent:false},response=>{let ended=false;response.on('end',()=>ended=true);response.on('error',reject);setTimeout(async()=>{try{const before={ended,buffered:response.readableLength>0};const chunks=[];for await(const chunk of response)chunks.push(chunk);resolve({before,readable:response instanceof Readable,data:Buffer.concat(chunks).toString('hex'),complete:response.complete,ended:response.readableEnded});}catch(error){reject(error);}},50);}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{before:{ended:false,buffered:true},readable:true,data:'00ff41626300',complete:true,ended:true})
})

test('HTTPS response pause holds delivery and bounds buffering during a real 16 MiB download',async t=>{
 const port=await server(t,{},(request,response)=>response.end(Buffer.alloc(16*1024*1024,109)))
 const value=await compare(t,`return(async()=>{${imports}const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),highWaterMark:16384,agent:false},response=>{let length=0,valid=true,held=false,paused=false,leaks=0,bounded=false;response.on('error',reject);response.on('data',chunk=>{length+=chunk.length;valid&&=chunk.every(byte=>byte===109);if(paused)leaks++;if(!held){held=true;paused=true;response.pause();setTimeout(()=>{bounded=response.readableLength<=response.readableHighWaterMark+65536;paused=false;response.resume();},100);}});response.on('end',()=>resolve({length,valid,leaks,bounded,complete:response.complete}));}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{length:16*1024*1024,valid:true,leaks:0,bounded:true,complete:true})
})

test('HTTPS response piping respects a slow writable and preserves every byte',async t=>{
 const port=await server(t,{},(request,response)=>response.end(Buffer.alloc(2*1024*1024,42)))
 const value=await compare(t,`return(async()=>{${imports}const {Writable,pipeline}=await import('node:stream');let length=0,valid=true;const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),agent:false},response=>{const sink=new Writable({highWaterMark:1024,write(chunk,encoding,callback){length+=chunk.length;valid&&=chunk.every(byte=>byte===42);setTimeout(callback,1);}});pipeline(response,sink,error=>error?reject(error):resolve({length,valid,complete:response.complete}));}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{length:2*1024*1024,valid:true,complete:true})
})

test('HTTPS response encoding retains UTF-8 characters split across encrypted records',async t=>{
 const port=await server(t,{},(request,response)=>{response.write(Buffer.from([0xe2]));setTimeout(()=>{response.write(Buffer.from([0x82]));setTimeout(()=>response.end(Buffer.from([0xac])),30);},30);})
 const value=await compare(t,`return(async()=>{${imports}const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),agent:false},response=>{let data='';response.setEncoding('utf8');response.on('error',reject);response.on('data',chunk=>data+=chunk);response.on('end',()=>resolve({data,complete:response.complete}));}).on('error',reject);});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{data:'€',complete:true})
})

test('HTTPS premature response closure emits aborted and one error/close with incomplete bytes',async t=>{
 const port=await server(t,{},(request,response)=>{response.writeHead(200,{'Content-Length':'100'});response.write('partial');setTimeout(()=>response.destroy(),40);})
 const value=await compare(t,`return(async()=>{${imports}let requestErrors=0;const result=await new Promise((resolve,reject)=>{https.get({hostname:'127.0.0.1',port:${port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),agent:false},response=>{let data='',aborts=0,errors=[];response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('aborted',()=>aborts++);response.on('error',error=>errors.push(error.code));response.on('close',()=>resolve({data,aborts,errors,requestErrors,complete:response.complete,aborted:response.aborted,destroyed:response.destroyed}));}).on('error',()=>requestErrors++);});console.log(JSON.stringify(result));})();`)
 assert.deepEqual(value,{data:'partial',aborts:1,errors:['ECONNRESET'],requestErrors:0,complete:false,aborted:true,destroyed:true})
})

async function launchedServer(t,native,program,resolveModules=false){
 const home=mkdtempSync(join(tmpdir(),'dsh-https-server-')),env={...process.env,HOME:home,USERPROFILE:home,TMPDIR:home};for(const name of Object.keys(env))if(name.startsWith('DSH_')||name==='DEEPSEEK_API_KEY')delete env[name]
 const child=spawn(native?binary:process.execPath,native?[resolveModules?'resolve-evaluate':'evaluate',program]:['-e',`Function(${JSON.stringify(program)})()`],{env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',readyResolve,readyReject;const ready=new Promise((resolve,reject)=>{readyResolve=resolve;readyReject=reject});
 child.stdout.on('data',data=>{stdout+=data;const line=stdout.split('\n').find(line=>line.startsWith('{"port":'));if(line)readyResolve(JSON.parse(line).port)});child.stderr.on('data',data=>stderr+=data);
 const exited=once(child,'exit'),timer=setTimeout(()=>child.kill('SIGKILL'),15000);exited.then(()=>readyReject(new Error('Server exited before listening: '+stderr)));child.on('error',readyReject);
 t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}rmSync(home,{recursive:true,force:true})});
 return {port:await ready,async result(){const[status,signal]=await exited;clearTimeout(timer);assert.equal(signal,null,stderr);assert.equal(status,0,stderr);const line=stdout.split('\n').find(line=>line.startsWith('{"result":'));assert.ok(line,stdout+'\n'+stderr);return JSON.parse(line).result}}
}
const serverOptions=`key:fs.readFileSync(${file('server-key')}),cert:fs.readFileSync(${file('server-cert')}),ALPNProtocols:['http/1.1']`
async function peerRequest(port,options={},body){
 return new Promise((resolve,reject)=>{const request=https.request({hostname:'127.0.0.1',port,servername:'localhost',ca:pem('ca-cert'),ALPNProtocols:['http/1.1'],agent:false,...options},response=>{const chunks=[],socket=response.socket;response.on('error',reject);response.on('data',chunk=>chunks.push(chunk));response.on('end',()=>resolve({status:response.statusCode,alpn:socket.alpnProtocol,authorized:socket.authorized,data:Buffer.concat(chunks).toString()}))});request.on('error',reject);request.end(body)})
}
for(const mutual of [false,true])test('HTTPS server encrypts real requests and exposes actual socket identity'+(mutual?' with client authentication':''),async t=>{
 const source=`return(async()=>{${imports}const events=[];const server=https.createServer({${serverOptions},ca:fs.readFileSync(${file('ca-cert')}),requestCert:${mutual},rejectUnauthorized:true},(request,response)=>{events.push('request');const chunks=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',()=>{const socket=request.socket;response.end(JSON.stringify({method:request.method,path:request.url,data:Buffer.concat(chunks).toString('hex'),same:response.socket===socket,encrypted:socket.encrypted,authorized:socket.authorized,alpn:socket.alpnProtocol,protocol:socket.getProtocol(),servername:socket.servername,peer:socket.getPeerCertificate().subject?.CN??null,local:socket.localAddress,remote:socket.remoteAddress}));server.close();});});server.on('connection',()=>events.push('connection'));server.on('secureConnection',()=>events.push('secure'));server.on('close',()=>console.log(JSON.stringify({result:{events}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 const outputs=[];for(const native of [false,true]){const launched=await launchedServer(t,native,source);const response=await peerRequest(launched.port,{method:'POST',path:'/encrypted?x=1',...(mutual?{key:pem('client-key'),cert:pem('client-cert')}:{})},Buffer.from('00ff41626300','hex'));outputs.push({response:{...response,data:JSON.parse(response.data)},server:await launched.result()})}
 assert.deepEqual(outputs[1],outputs[0]);assert.equal(outputs[1].response.authorized,true);assert.equal(outputs[1].response.data.data,'00ff41626300');assert.equal(outputs[1].response.data.authorized,mutual);assert.deepEqual(outputs[1].server.events,['connection','secure','request'])
})

test('HTTPS server handshake timeout closes a real idle peer and reports the TLS error once',async t=>{
 const {default:net}=await import('node:net'),outputs=[];
 const source=`return(async()=>{${imports}const events=[];const server=https.createServer({${serverOptions},handshakeTimeout:40},()=>events.push('request'));server.on('connection',()=>events.push('connection'));server.on('tlsClientError',(error,socket)=>{events.push(error.code);socket.destroy();server.close();});server.on('close',()=>console.log(JSON.stringify({result:{events}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 for(const native of [false,true]){const launched=await launchedServer(t,native,source),peer=net.connect(launched.port,'127.0.0.1');peer.on('error',()=>{});t.after(()=>peer.destroy());await once(peer,'close');outputs.push(await launched.result())}
 assert.deepEqual(outputs[1],outputs[0]);assert.deepEqual(outputs[1].events,['connection','ERR_TLS_HANDSHAKE_TIMEOUT'])
})

for(const mode of ['missing','wrong-ca','allow-untrusted','allow-missing','plaintext'])test('HTTPS server rejects or explicitly allows actual peer: '+mode,async t=>{
 const {default:net}=await import('node:net'),outputs=[];
 const source=`return(async()=>{${imports}let requests=0,errors=0;const server=https.createServer({${serverOptions},ca:fs.readFileSync(${file(mode==='wrong-ca'||mode==='allow-untrusted'?'other-cert':'ca-cert')}),requestCert:${mode!=='plaintext'},rejectUnauthorized:${!['allow-untrusted','allow-missing'].includes(mode)}},(request,response)=>{requests++;response.end(JSON.stringify({authorized:request.socket.authorized,authorizationError:!!request.socket.authorizationError}));server.close();});server.on('tlsClientError',error=>{errors++;server.close();});server.on('close',()=>console.log(JSON.stringify({result:{requests,errors}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 for(const native of [false,true]){const launched=await launchedServer(t,native,source);let response=null,rejected=false;if(mode==='plaintext'){const peer=net.connect(launched.port,'127.0.0.1',()=>peer.end('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n'));peer.on('error',()=>{});t.after(()=>peer.destroy());await new Promise(resolve=>peer.once('close',resolve));rejected=true}else{try{response=await peerRequest(launched.port,['missing','allow-missing'].includes(mode)?{}:{key:pem('client-key'),cert:pem('client-cert')})}catch(error){rejected=!!error.code}}outputs.push({rejected,response:response?{...response,data:JSON.parse(response.data)}:null,server:await launched.result()})}
 assert.deepEqual(outputs[1],outputs[0]);assert.equal(outputs[1].server.requests,['allow-untrusted','allow-missing'].includes(mode)?1:0);assert.equal(outputs[1].server.errors,['allow-untrusted','allow-missing'].includes(mode)?0:1);assert.equal(outputs[1].rejected,!['allow-untrusted','allow-missing'].includes(mode))
})

test('HTTPS closeAllConnections destroys an encrypted peer while the listener accepts another request',async t=>{
 const {default:tls}=await import('node:tls'),outputs=[];
 const source=`return(async()=>{${imports}let connections=0,requests=0;const server=https.createServer({${serverOptions}},(request,response)=>{requests++;response.end('still listening');server.close();});server.on('secureConnection',()=>{connections++;if(connections===1)setTimeout(()=>server.closeAllConnections(),30);});server.on('close',()=>console.log(JSON.stringify({result:{connections,requests}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 for(const native of [false,true]){const launched=await launchedServer(t,native,source),peer=tls.connect({port:launched.port,host:'127.0.0.1',servername:'localhost',ca:pem('ca-cert')});peer.on('error',()=>{});t.after(()=>peer.destroy());await once(peer,'secureConnect');await once(peer,'close');const response=await peerRequest(launched.port);outputs.push({response,server:await launched.result()})}
 assert.deepEqual(outputs[1],outputs[0]);assert.equal(outputs[1].response.data,'still listening');assert.deepEqual(outputs[1].server,{connections:2,requests:1})
})

for(const idle of [false,true])test('HTTPS close waits for '+(idle?'an existing keep-alive response':'an active delayed response'),async t=>{
 const outputs=[];
 const source=`return(async()=>{${imports}let ended=false;const server=https.createServer({${serverOptions}},(request,response)=>{${idle?"response.end('complete');ended=true;setTimeout(()=>server.close(),50);":"server.close();setTimeout(()=>{response.end('complete');ended=true;},50);"}});server.on('close',()=>console.log(JSON.stringify({result:{ended}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 for(const native of [false,true]){const launched=await launchedServer(t,native,source),agent=new https.Agent({keepAlive:true,ca:pem('ca-cert')});t.after(()=>agent.destroy());const response=await peerRequest(launched.port,{agent});outputs.push({response,server:await launched.result()});agent.destroy()}
 assert.deepEqual(outputs[1],outputs[0]);assert.equal(outputs[1].response.data,'complete');assert.equal(outputs[1].server.ended,true)
})

test('HTTPS upgrade exchanges real ws text, binary, ping/pong and graceful close over TLS',async t=>{
 const {createRequire}=await import('node:module'),gateway=createRequire(new URL('../../deepseek-harness/packages/test-support/native-embed/tests/native-binary.test.mjs',import.meta.url)).resolve('@deepseek-ai/dsh-api-gateway'),{WebSocket}=createRequire(gateway)('ws'),outputs=[];
 const source=`return(async()=>{${imports}const {createRequire}=await import('node:module'),{WebSocketServer}=createRequire(${JSON.stringify(gateway)})('ws');const server=https.createServer({${serverOptions}}),wss=new WebSocketServer({noServer:true});let upgrades=0,messages=0;server.on('upgrade',(request,socket,head)=>{upgrades++;wss.handleUpgrade(request,socket,head,ws=>{ws.on('message',(data,binary)=>{messages++;ws.send(data,{binary});});ws.on('close',()=>server.close());});});server.on('close',()=>console.log(JSON.stringify({result:{upgrades,messages}})));server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({port:server.address().port})));})();`
 for(const native of [false,true]){const launched=await launchedServer(t,native,source,true),peer=new WebSocket(`wss://127.0.0.1:${launched.port}/`,{servername:'localhost',ca:pem('ca-cert')});peer.on('error',()=>{});t.after(()=>peer.terminate());await once(peer,'open',{signal:AbortSignal.timeout(10000)});const messages=[];for(const data of ['text 雪',Buffer.alloc(1024*1024,167)]){const received=once(peer,'message',{signal:AbortSignal.timeout(10000)});peer.send(data);const[reply,binary]=await received;assert.deepEqual(reply,Buffer.from(data));messages.push({length:reply.length,binary})}const pong=once(peer,'pong',{signal:AbortSignal.timeout(10000)});peer.ping('encrypted ping');assert.equal((await pong)[0].toString(),'encrypted ping');const closed=once(peer,'close',{signal:AbortSignal.timeout(10000)});peer.close(1000,'finished');assert.equal((await closed)[0],1000);outputs.push({messages,server:await launched.result()})}
 assert.deepEqual(outputs[1],outputs[0]);assert.deepEqual(outputs[1].server,{upgrades:1,messages:2})
})

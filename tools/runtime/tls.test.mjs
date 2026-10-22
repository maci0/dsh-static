import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test,{after} from 'node:test'
import tls from 'node:tls'
const binary=new URL('./.build/probe',import.meta.url).pathname
const fixtureTool=new URL('./.build/fixture-tls-certificates',import.meta.url).pathname
const fixtures=mkdtempSync(join(tmpdir(),'dsh-tls-'))
const generated=spawnSync(fixtureTool,[fixtures],{encoding:'utf8'});assert.equal(generated.status,0,generated.stderr)
after(()=>rmSync(fixtures,{recursive:true,force:true}))
const pem=name=>readFileSync(join(fixtures,name+'.pem'))
const file=name=>JSON.stringify(join(fixtures,name+'.pem'))
async function invoke(t,native,source){
 const home=mkdtempSync(join(tmpdir(),'dsh-tls-home-')),env={...process.env,HOME:home,USERPROFILE:home};for(const key of ['DSH_HOME','DSH_INSTALL','DEEPSEEK_API_KEY'])delete env[key]
 const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{env,stdio:['ignore','pipe','pipe']})
 let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
 const exited=once(child,'exit');const timer=setTimeout(()=>child.kill('SIGKILL'),15000)
 t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}rmSync(home,{recursive:true,force:true});})
 const[code,signal]=await exited;clearTimeout(timer);assert.equal(signal,null,stderr);assert.equal(code,0,stderr);const line=stdout.split('\n').find(line=>line.startsWith('{'));assert.ok(line,stdout+'\n'+stderr);return JSON.parse(line)
}
async function server(t,options={},listener=socket=>socket.end('encrypted response')){
 const peers=new Set(),errors=[],endpoint=tls.createServer({key:pem('server-key'),cert:pem('server-cert'),...options},listener)
 endpoint.on('connection',socket=>{peers.add(socket);socket.on('error',()=>{});socket.on('close',()=>peers.delete(socket))});endpoint.on('tlsClientError',error=>errors.push(error.code))
 await new Promise(resolve=>endpoint.listen(0,'127.0.0.1',resolve));t.after(async()=>{for(const peer of peers)peer.destroy();await new Promise(resolve=>endpoint.close(resolve));});return{port:endpoint.address().port,errors}
}
async function compare(t,source){const expected=await invoke(t,false,source),actual=await invoke(t,true,source);assert.deepEqual(actual,expected);return actual}
const imports="const tls=await import('node:tls'),fs=await import('node:fs');"

test('native TLS clients verify a real chain, SNI, ALPN and exported key material against Node',async t=>{
 const endpoint=await server(t,{ALPNProtocols:['dsh-test']},socket=>socket.end(JSON.stringify({payload:'encrypted response',binding:socket.exportKeyingMaterial(32,'dsh control').toString('hex')})))
 const result=await compare(t,`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),ALPNProtocols:['dsh-test']});const chunks=[];socket.on('data',chunk=>chunks.push(chunk));const closed=new Promise((resolve,reject)=>{socket.on('error',reject);socket.on('close',resolve);});const secure=await new Promise((resolve,reject)=>{socket.once('secureConnect',()=>{const cert=socket.getPeerCertificate();resolve({authorized:socket.authorized,error:socket.authorizationError??null,protocol:socket.getProtocol(),cipher:socket.getCipher(),servername:socket.servername,alpn:socket.alpnProtocol,cert:{subject:cert.subject,issuer:cert.issuer,ca:cert.ca,subjectaltname:cert.subjectaltname,fingerprint256:cert.fingerprint256,serialNumber:cert.serialNumber,valid_from:cert.valid_from,valid_to:cert.valid_to,raw:cert.raw.toString('hex')},finished:socket.getFinished().length,exported:socket.exportKeyingMaterial(32,'dsh control').toString('hex'),instance:socket instanceof tls.TLSSocket});});socket.once('error',reject);});await closed;const data=JSON.parse(Buffer.concat(chunks).toString());secure.binding=data.binding===secure.exported;delete secure.exported;console.log(JSON.stringify({secure,payload:data.payload}));})();`)
 assert.equal(result.secure.authorized,true);assert.equal(result.secure.binding,true);assert.equal(result.payload,'encrypted response')
})

for(const scenario of ['untrusted','hostname','expired','bad-san','allow-untrusted'])test('TLS certificate policy: '+scenario,async t=>{
 const endpoint=await server(t,scenario==='expired'?{key:pem('expired-key'),cert:pem('expired-cert')}:scenario==='bad-san'?{key:pem('bad-san-key'),cert:pem('bad-san-cert')}: {})
 const result=await compare(t,`return(async()=>{${imports}const options={host:'127.0.0.1',port:${endpoint.port},servername:${JSON.stringify(scenario==='hostname'?'wrong.example':'localhost')},ca:fs.readFileSync(${file(['untrusted','allow-untrusted'].includes(scenario)?'other-cert':'ca-cert')}),rejectUnauthorized:${scenario!=='allow-untrusted'}};const socket=tls.connect(options),chunks=[],errors=[];socket.on('data',chunk=>chunks.push(chunk));socket.on('error',error=>errors.push(error.code));let secure=false,authorization;socket.on('secureConnect',()=>{secure=true;authorization=socket.authorizationError??null;});await new Promise(resolve=>socket.on('close',resolve));console.log(JSON.stringify({secure,authorization,errors,data:Buffer.concat(chunks).toString(),authorized:socket.authorized}));})();`)
 if(scenario==='allow-untrusted'){assert.equal(result.secure,true);assert.equal(result.authorized,false);assert.equal(result.data,'encrypted response')}
 else{assert.equal(result.secure,false);assert.equal(result.errors.length,1);assert.equal(result.data,'')}
})

async function startServer(t,native,options,handler,setup=''){
 const source=`return(async()=>{const tls=await import('node:tls'),net=await import('node:net'),fs=await import('node:fs');const report=value=>console.log(JSON.stringify(value));const server=tls.createServer({key:fs.readFileSync(${file('server-key')}),cert:fs.readFileSync(${file('server-cert')}),${options}},socket=>{socket.on('error',()=>{});${handler}});${setup};server.on('tlsClientError',error=>report({type:'tlsClientError',code:error.code}));server.listen(0,'127.0.0.1',()=>report({type:'listen',port:server.address().port}));})();`;
 const home=mkdtempSync(join(tmpdir(),'dsh-tls-server-')),env={...process.env,HOME:home,USERPROFILE:home};for(const key of ['DSH_HOME','DSH_INSTALL','DEEPSEEK_API_KEY'])delete env[key]
 const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{env,stdio:['ignore','pipe','pipe']});let output='',stderr='';const rows=[],peers=new Set();child.stdout.on('data',chunk=>{output+=chunk;while(output.includes('\n')){const at=output.indexOf('\n'),line=output.slice(0,at);output=output.slice(at+1);if(line.startsWith('{'))rows.push(JSON.parse(line));}});child.stderr.on('data',chunk=>stderr+=chunk);
 t.after(async()=>{for(const peer of peers)peer.destroy();if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}rmSync(home,{recursive:true,force:true});});
 const wait=async predicate=>{const start=Date.now();while(Date.now()-start<10000){const row=rows.find(predicate);if(row)return row;if(child.exitCode!==null||child.signalCode!==null)throw new Error(stderr);await new Promise(resolve=>setTimeout(resolve,5));}throw new Error('TLS server timeout '+stderr+' '+JSON.stringify(rows));};
 const{port}=await wait(row=>row.type==='listen');return{port,peers,rows,wait};
}
async function nodeClient(endpoint,options={},input){
 const socket=tls.connect({host:'127.0.0.1',port:endpoint.port,servername:'localhost',ca:pem('ca-cert'),...options});endpoint.peers.add(socket);const chunks=[],errors=[];socket.on('data',chunk=>chunks.push(chunk));socket.on('error',error=>errors.push(error.code));let secure=false;socket.on('secureConnect',()=>{secure=true;if(input!==undefined)socket.end(input);});await new Promise(resolve=>socket.once('close',resolve));return{data:Buffer.concat(chunks),errors,secure};
}

test('native TLS servers exchange binary data and encrypted FIN with real Node clients',async t=>{
 const values=[];for(const native of [false,true]){
  const endpoint=await startServer(t,native,'allowHalfOpen:true',`const chunks=[];socket.on('data',chunk=>chunks.push(chunk));socket.on('end',()=>{const data=Buffer.concat(chunks);report({type:'request',hex:data.toString('hex'),instance:socket instanceof tls.TLSSocket,net:socket instanceof net.Socket,protocol:socket.getProtocol()});socket.end(Buffer.from('ff00416200','hex'));});`)
  const result=await nodeClient(endpoint,{},Buffer.from('00ffaa01020300','hex'));const request=await endpoint.wait(row=>row.type==='request');values.push({data:result.data.toString('hex'),errors:result.errors,request:{...request}});
 }assert.deepEqual(values[1],values[0]);assert.equal(values[1].request.hex,'00ffaa01020300');assert.equal(values[1].data,'ff00416200')
})

test('TLS rejects a non-canonical IP against a real DNS-only certificate before exposing plaintext',async t=>{
 const endpoint=await server(t,{key:pem('numeric-dns-key'),cert:pem('numeric-dns-cert')})
 const result=await compare(t,`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'2130706433',ca:fs.readFileSync(${file('ca-cert')})}),chunks=[],errors=[];let secure=false;socket.on('secureConnect',()=>secure=true);socket.on('data',chunk=>chunks.push(chunk));socket.on('error',error=>errors.push({code:error.code,reason:error.reason}));await new Promise(resolve=>socket.once('close',resolve));console.log(JSON.stringify({secure,errors,data:Buffer.concat(chunks).toString()}));})();`)
 assert.equal(result.secure,false);assert.equal(result.data,'');assert.deepEqual(result.errors,[{code:'ERR_TLS_CERT_ALTNAME_INVALID',reason:'Host is a non-canonical IP address'}])
})

test('TLS server mutual authentication verifies actual client certificates',async t=>{
 const values=[];for(const native of [false,true]){
  const endpoint=await startServer(t,native,`requestCert:true,rejectUnauthorized:true,ca:fs.readFileSync(${file('ca-cert')})`,"report({type:'client',authorized:socket.authorized,error:socket.authorizationError??null,cn:socket.getPeerCertificate().subject.CN});socket.end('mutual TLS');")
  const response=await nodeClient(endpoint,{key:pem('client-key'),cert:pem('client-cert')});const client=await endpoint.wait(row=>row.type==='client');values.push({client,data:response.data.toString(),errors:response.errors});
 }assert.deepEqual(values[1],values[0]);assert.equal(values[1].client.authorized,true);assert.equal(values[1].client.cn,'dsh client')
})

test('TLS 1.2 negotiation and encrypted private keys work with independent peers',async t=>{
 const endpoint=await server(t,{minVersion:'TLSv1.2',maxVersion:'TLSv1.2',key:pem('encrypted-key'),passphrase:'control secret'})
 const result=await compare(t,`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),minVersion:'TLSv1.2',maxVersion:'TLSv1.2'}),chunks=[];socket.on('data',chunk=>chunks.push(chunk));const closed=new Promise((resolve,reject)=>{socket.once('close',resolve);socket.once('error',reject);});let protocol;socket.on('secureConnect',()=>protocol=socket.getProtocol());await closed;console.log(JSON.stringify({protocol,data:Buffer.concat(chunks).toString()}));})();`)
 assert.equal(result.protocol,'TLSv1.2');assert.equal(result.data,'encrypted response')
 for(const native of [false,true]){
  const nativeEndpoint=await startServer(t,native,`key:fs.readFileSync(${file('encrypted-key')}),passphrase:'control secret',minVersion:'TLSv1.2',maxVersion:'TLSv1.2'`,"socket.end('TLS 1.2 server');")
  const response=await nodeClient(nativeEndpoint,{minVersion:'TLSv1.2',maxVersion:'TLSv1.2'});assert.equal(response.data.toString(),'TLS 1.2 server');assert.deepEqual(response.errors,[])
 }
})

test('TLS client writes retain real backpressure until a paused peer drains 16 MiB',async t=>{
 let count=0,valid=true;const endpoint=await server(t,{allowHalfOpen:true},socket=>{socket.pause();socket.on('data',chunk=>{count+=chunk.length;for(const value of chunk)if(value!==0xa6)valid=false;});socket.on('end',()=>socket.end(JSON.stringify({count,valid})));setTimeout(()=>socket.resume(),30);})
 const source=`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')})}),chunks=[];socket.on('data',chunk=>chunks.push(chunk));const closed=new Promise((resolve,reject)=>{socket.once('close',resolve);socket.once('error',reject);});await new Promise((resolve,reject)=>{socket.once('secureConnect',resolve);socket.once('error',reject);});let writes=0,ends=0;const blocked=!socket.write(Buffer.alloc(16*1024*1024,0xa6),error=>{if(error)throw error;writes++;});const queued=socket.writableLength>0;socket.end(error=>{if(error)throw error;ends++;});await closed;console.log(JSON.stringify({response:JSON.parse(Buffer.concat(chunks).toString()),blocked,queued,writes,ends,written:socket.bytesWritten}));})();`;
 const first=await invoke(t,false,source);count=0;valid=true;const second=await invoke(t,true,source);assert.deepEqual(second,first);assert.equal(second.response.count,16*1024*1024);assert.equal(second.response.valid,true);assert.equal(second.blocked,true);assert.equal(second.ends,1)
})

test('custom identity checks receive the real certificate and reject before exposing plaintext',async t=>{
 const endpoint=await server(t)
 const result=await compare(t,`return(async()=>{${imports}let checks=0,cn;const context=tls.createSecureContext({ca:fs.readFileSync(${file('ca-cert')})});const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',secureContext:context,checkServerIdentity(host,cert){checks++;cn=cert.subject.CN;return new Error('custom identity rejection');}}),errors=[],data=[];socket.on('error',error=>errors.push(error.message));socket.on('data',chunk=>data.push(chunk));await new Promise(resolve=>socket.once('close',resolve));console.log(JSON.stringify({checks,cn,authorization:socket.authorizationError,errors,data:Buffer.concat(data).toString()}));})();`)
 assert.equal(result.checks,1);assert.equal(result.cn,'localhost');assert.equal(result.data,'');assert.equal(result.authorization,'custom identity rejection')
})

test('TLS clients present genuine signed credentials when Node requests a client certificate',async t=>{
 const endpoint=await server(t,{requestCert:true,rejectUnauthorized:true,ca:pem('ca-cert')},socket=>socket.end(JSON.stringify({authorized:socket.authorized,cn:socket.getPeerCertificate().subject.CN})))
 const result=await compare(t,`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),key:fs.readFileSync(${file('client-key')}),cert:fs.readFileSync(${file('client-cert')})}),chunks=[];socket.on('data',chunk=>chunks.push(chunk));await new Promise((resolve,reject)=>{socket.on('close',resolve);socket.on('error',reject);});console.log(JSON.stringify(JSON.parse(Buffer.concat(chunks).toString())));})();`)
 assert.deepEqual(result,{authorized:true,cn:'dsh client'})
})

test('native TLS rejects missing requested credentials and times out actual stalled handshakes',async t=>{
 const results=[];for(const native of [false,true]){
  const missing=await startServer(t,native,`requestCert:true,rejectUnauthorized:true,ca:fs.readFileSync(${file('ca-cert')}),maxVersion:'TLSv1.2'`,"report({type:'unexpected secure'});socket.end('unexpected');")
  const response=await nodeClient(missing,{maxVersion:'TLSv1.2'});const failure=await missing.wait(row=>row.type==='tlsClientError');assert.ok(!missing.rows.some(row=>row.type==='unexpected secure'));results.push({data:response.data.toString(),secure:response.secure,errors:response.errors,serverError:failure.code})
  const stalled=await startServer(t,native,'handshakeTimeout:25',"report({type:'unexpected secure'});");const net=await import('node:net'),raw=net.createConnection(stalled.port,'127.0.0.1');stalled.peers.add(raw);raw.on('error',()=>{});await stalled.wait(row=>row.type==='tlsClientError');assert.equal(stalled.rows.find(row=>row.type==='tlsClientError').code,'ERR_TLS_HANDSHAKE_TIMEOUT');assert.ok(!stalled.rows.some(row=>row.type==='unexpected secure'))
 }assert.deepEqual(results[1],results[0]);assert.equal(results[1].secure,false);assert.equal(results[1].data,'')
})

test('TLS handshakes run over an actual user Duplex relay without private Node handles',async t=>{
 const endpoint=await server(t)
 const result=await compare(t,`return(async()=>{${imports}const net=await import('node:net'),{Duplex}=await import('node:stream');const raw=net.createConnection({port:${endpoint.port},host:'127.0.0.1',allowHalfOpen:true});const relay=new Duplex({allowHalfOpen:false,read(){raw.resume();},write(chunk,encoding,callback){raw.write(chunk,callback);},final(callback){raw.end(callback);},destroy(error,callback){raw.destroy(error);callback(error);}});raw.on('data',chunk=>{if(!relay.push(chunk))raw.pause();});raw.on('end',()=>relay.push(null));raw.on('error',error=>relay.destroy(error));const socket=tls.connect({socket:relay,servername:'localhost',ca:fs.readFileSync(${file('ca-cert')})}),chunks=[];socket.on('data',chunk=>chunks.push(chunk));await new Promise((resolve,reject)=>{socket.once('close',resolve);socket.once('error',reject);});console.log(JSON.stringify({data:Buffer.concat(chunks).toString(),authorized:socket.authorized,relayDestroyed:relay.destroyed}));})();`)
 assert.equal(result.data,'encrypted response');assert.equal(result.authorized,true)
})

test('TLS callback exceptions remain uncaught operation failures',async t=>{
 const endpoint=await server(t)
 const source=`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')})});socket.on('error',()=>{});socket.on('secureConnect',()=>{throw new Error('TLS callback failure control');});})();`;
 for(const native of [false,true]){
  const child=spawn(native?binary:process.execPath,native?['evaluate',source]:['-e',`Function(${JSON.stringify(source)})()`],{stdio:['ignore','ignore','pipe']});let stderr='';child.stderr.on('data',chunk=>stderr+=chunk);const exited=once(child,'exit'),timer=setTimeout(()=>child.kill('SIGKILL'),10000);const[code,signal]=await exited;clearTimeout(timer);assert.equal(signal,null,stderr);assert.notEqual(code,0);assert.match(stderr,/TLS callback failure control/)
 }
})

test('TLS cipher policy uses actual TLS 1.2 suites and server preference',async t=>{
 const values=[];for(const native of [false,true]){
  const endpoint=await startServer(t,native,"maxVersion:'TLSv1.2',ciphers:'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384'","socket.end(socket.getCipher().name);")
  const response=await nodeClient(endpoint,{maxVersion:'TLSv1.2',ciphers:'ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES128-GCM-SHA256'});values.push({data:response.data.toString(),errors:response.errors});
 }assert.deepEqual(values,[{data:'ECDHE-ECDSA-AES128-GCM-SHA256',errors:[]},{data:'ECDHE-ECDSA-AES128-GCM-SHA256',errors:[]}])
})

test('private-key passphrases preserve embedded NUL bytes',async t=>{
 for(const native of [false,true]){
  const endpoint=await startServer(t,native,`key:fs.readFileSync(${file('nul-encrypted-key')}),passphrase:'control\\0secret'`,"socket.end('NUL passphrase');")
  const response=await nodeClient(endpoint);assert.equal(response.data.toString(),'NUL passphrase');assert.deepEqual(response.errors,[])
 }
})

test('closed TLS resources release sockets and stores while abort retains its real cause',async t=>{
 const endpoint=await server(t)
 const result=await compare(t,`return(async()=>{${imports}const {AsyncLocalStorage}=await import('node:async_hooks'),storage=new AsyncLocalStorage();let weak;async function round(){await new Promise((resolve,reject)=>{const socket=storage.run('TLS context',()=>tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')})}));weak=new WeakRef(socket);socket.on('data',()=>{});socket.on('error',reject);socket.on('secureConnect',()=>{if(storage.getStore()!=='TLS context')reject(Error('lost TLS context'));});socket.on('close',resolve);});}await round();const before=fs.readdirSync('/proc/self/fd').length;for(let i=0;i<12;i++)await round();const stable=fs.readdirSync('/proc/self/fd').length<=before;for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}const collected=weak.deref()===undefined,controller=new AbortController(),cause={reason:'TLS abort'},errors=[];const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),signal:controller.signal});socket.on('error',error=>errors.push({code:error.code,cause:error.cause===cause}));const closed=new Promise(resolve=>socket.once('close',resolve));controller.abort(cause);await closed;console.log(JSON.stringify({stable,collected,errors}));})();`)
 assert.deepEqual(result,{stable:true,collected:true,errors:[{code:'ABORT_ERR',cause:true}]})
})

test('peer reset settles real encrypted active writes, queued writes and end callbacks once',async t=>{
 const endpoint=await server(t,{},socket=>{socket.pause();setTimeout(()=>socket.destroy(),25);})
 const source=`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')})}),calls=[],errors=[];socket.on('error',error=>errors.push(error.code));const closed=new Promise(resolve=>socket.once('close',hadError=>resolve(hadError)));await new Promise(resolve=>socket.once('secureConnect',resolve));socket.write(Buffer.alloc(16*1024*1024),error=>calls.push(['active',error?.code??null]));socket.write('queued',error=>calls.push(['queued',error?.code??null]));socket.end(error=>calls.push(['end',error?.code??null]));const hadError=await closed;console.log(JSON.stringify({calls,errors,hadError}));})();`
 // The peer's reset may reach the reader or the active writer first.
 for(const native of [false,true]){
  const result=await invoke(t,native,source)
  assert.deepEqual(result.calls.map(call=>call[0]),['active','queued','end']);assert.equal(result.errors.length,1);assert.equal(result.hadError,true)
  const [error]=result.errors;assert.ok(['EPIPE','ECONNRESET'].includes(error));assert.ok([error,'ECANCELED'].includes(result.calls[0][1]));assert.equal(result.calls[1][1],error);assert.equal(result.calls[2][1],error)
 }
})

test('TLS context rotation preserves client authentication policy',async t=>{
 const results=[];for(const native of [false,true]){
  const endpoint=await startServer(t,native,`requestCert:true,rejectUnauthorized:true,maxVersion:'TLSv1.2',ca:fs.readFileSync(${file('ca-cert')})`,"report({type:'authenticated',authorized:socket.authorized});socket.end('authenticated');",`server.setSecureContext({key:fs.readFileSync(${file('server-key')}),cert:fs.readFileSync(${file('server-cert')}),ca:fs.readFileSync(${file('ca-cert')}),maxVersion:'TLSv1.2'});`)
  const accepted=await nodeClient(endpoint,{maxVersion:'TLSv1.2',key:pem('client-key'),cert:pem('client-cert')}),missing=await nodeClient(endpoint,{maxVersion:'TLSv1.2'});await endpoint.wait(row=>row.type==='tlsClientError');results.push({accepted:accepted.data.toString(),missing:missing.data.toString(),errors:missing.errors,authenticated:endpoint.rows.filter(row=>row.type==='authenticated')});
 }assert.deepEqual(results[1],results[0]);assert.equal(results[1].accepted,'authenticated');assert.equal(results[1].missing,'');assert.deepEqual(results[1].authenticated,[{type:'authenticated',authorized:true}])
})

test('incompatible ALPN negotiation fails instead of reporting a fabricated protocol',async t=>{
 const endpoint=await server(t,{ALPNProtocols:['required-protocol']})
 const result=await compare(t,`return(async()=>{${imports}const socket=tls.connect({host:'127.0.0.1',port:${endpoint.port},servername:'localhost',ca:fs.readFileSync(${file('ca-cert')}),ALPNProtocols:['different-protocol']}),errors=[];let secure=false;socket.on('error',error=>errors.push(error.code));socket.on('secureConnect',()=>secure=true);await new Promise(resolve=>socket.once('close',resolve));console.log(JSON.stringify({secure,errors}));})();`)
 assert.equal(result.secure,false);assert.deepEqual(result.errors,['ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL'])
})

test('the native process reports the actual statically linked OpenSSL release',async t=>{
 const result=await invoke(t,true,"console.log(JSON.stringify({openssl:process.versions.openssl}));")
 const sources=JSON.parse(readFileSync(new URL('./vendor/versions.json',import.meta.url),'utf8'));assert.equal(result.openssl,sources.openssl.version)
})

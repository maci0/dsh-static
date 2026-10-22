import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import test from 'node:test'
import tls from 'node:tls'
import https from 'node:https'
import http from 'node:http'
import {createRequire} from 'node:module'
const root=fileURLToPath(new URL('../../',import.meta.url)),distribution=process.env.DSH_STAGED_DIST??join(root,'dist')

for(const secureWeb of [false,true])for(const native of [false,true])test(`${native?'relocated native':'Node reference'} CLI ${secureWeb?'HTTPS':'HTTP'} UI/RPC/WebSocket, real PTY/TLS plugin and configured browser`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'dsh-app TLS 雪-')),home=join(directory,'home'),fixtures=join(directory,'keys');mkdirSync(home);mkdirSync(fixtures,{mode:0o700})
 let child,exited,upstream;const peers=new Set();t.after(async()=>{try{for(const peer of peers)peer.destroy();if(child?.pid!==undefined&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}if(upstream)await new Promise(resolve=>upstream.close(resolve));}finally{rmSync(directory,{recursive:true,force:true});}})
 const generation=spawnSync(join(root,'tools/runtime/.build/fixture-tls-certificates'),[fixtures],{encoding:'utf8'});assert.equal(generation.status,0,generation.stderr)
 const commands=join(directory,'commands');mkdirSync(commands)
 const runtimeDirectory=join(directory,'runtime');mkdirSync(runtimeDirectory,{mode:0o700})
 const opener=join(commands,'browser-opener'),receipt=join(directory,'browser-url')
 writeFileSync(opener,'#!/bin/sh\nprintf \'%s\\n\' "$1" > "$BROWSER_RECEIPT"\n: > "$BROWSER_RECEIPT.ready"\n',{mode:0o700})
 const fixture=name=>readFileSync(join(fixtures,name+'.pem'))
 upstream=https.createServer({key:fixture('server-key'),cert:fixture('server-cert'),ca:fixture('ca-cert'),requestCert:true,rejectUnauthorized:true},(request,response)=>{const chunks=[];request.on('data',chunk=>chunks.push(chunk));request.on('end',()=>response.end(JSON.stringify({hex:Buffer.concat(chunks).toString('hex'),authorized:request.socket.authorized,cn:request.socket.getPeerCertificate().subject.CN,protocol:request.socket.getProtocol()})));})
 upstream.on('connection',socket=>{peers.add(socket);socket.on('error',()=>{});socket.on('close',()=>peers.delete(socket));});upstream.on('tlsClientError',()=>{});await new Promise((resolve,reject)=>{upstream.once('error',reject);upstream.listen(0,'127.0.0.1',resolve);})
 const plugin=join(directory,'tls-control.mjs'),patch=join(directory,'tls.yml')
 writeFileSync(plugin,`import tls from 'node:tls';import https from 'node:https'
import http from 'node:http'
import {createRequire} from 'node:module';import fs from 'node:fs';
 export const name='tls-control';
 export const inject=['subprocess'];
 export async function apply(ctx){
  const read=name=>fs.readFileSync(${JSON.stringify(fixtures)}+'/'+name+'.pem'),peers=new Set();
  const request=ca=>new Promise(resolve=>{const request=https.request({hostname:'127.0.0.1',port:${upstream.address().port},servername:'localhost',ca,key:read('client-encrypted-key'),cert:read('client-cert'),passphrase:'control secret',method:'POST',agent:false},response=>{let data='';response.setEncoding('utf8');response.on('data',chunk=>data+=chunk);response.on('error',error=>resolve({error:error.code}));response.on('end',()=>resolve({status:response.statusCode,data}));});request.on('error',error=>resolve({error:error.code}));request.setTimeout(5000,()=>request.destroy(new Error('HTTPS plugin deadline')));request.end(Buffer.from('00ff416263000102','hex'));});
  const httpsValid=await request(read('ca-cert')),httpsInvalid=await request(read('other-cert'));
  const terminal=await ctx.subprocess.spawnTerminal({argv:['/bin/sh','-c','stty -echo; printf ready; read input; stty size; printf "reply:%s\\n" "$input"'],cwd:${JSON.stringify(home)},rows:24,cols:80,terminalType:'dumb',graceMs:100,env:{PATH:'/usr/bin:/bin'}});
  ctx.effect(()=>()=>terminal.terminate());
  let terminalData='',inputSent=false;
  const outputDone=new Promise((resolve,reject)=>{terminal.output.on('error',reject);terminal.output.on('end',resolve);terminal.output.on('data',chunk=>{terminalData+=chunk.toString();if(!inputSent&&terminalData.includes('ready')){inputSent=true;void terminal.resize(97,33).then(()=>terminal.write('CLI snow 雪\\n')).catch(reject);}});});
  const terminalOutcome=await terminal.done;await outputDone;await terminal.terminate();const pty={data:terminalData,outcome:terminalOutcome,pid:terminal.pid>0};

  const server=tls.createServer({key:read('server-key'),cert:read('server-cert'),ca:read('ca-cert'),requestCert:true,rejectUnauthorized:true,allowHalfOpen:true,ALPNProtocols:['dsh-app-test']},socket=>{
   const chunks=[];socket.on('error',()=>{});socket.on('data',chunk=>chunks.push(chunk));socket.on('end',()=>socket.end(JSON.stringify({hex:Buffer.concat(chunks).toString('hex'),authorized:socket.authorized,cn:socket.getPeerCertificate().subject.CN,protocol:socket.getProtocol(),alpn:socket.alpnProtocol})));
  });
  server.on('connection',socket=>{peers.add(socket);socket.on('close',()=>peers.delete(socket));});server.on('tlsClientError',()=>{});
  ctx.effect(()=>()=>new Promise(resolve=>{for(const socket of peers)socket.destroy();server.close(resolve);}));
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  console.log('tls-control '+JSON.stringify({port:server.address().port,openssl:process.versions.openssl,httpsValid,httpsInvalid,pty}));
 }
 `)
 writeFileSync(patch,`- insert:\n    - id: tls-control\n      name: ${JSON.stringify(pathToFileURL(plugin).href)}\n`)
 const env={...process.env};for(const name of Object.keys(env))if(name.startsWith('DSH_')||['DEEPSEEK_API_KEY','NODE_TEST_CONTEXT','SSH_CONNECTION','SSH_TTY'].includes(name))delete env[name];Object.assign(env,{HOME:home,USERPROFILE:home,TMPDIR:home,DSH_HOME:home,DO_NOT_TRACK:'1',OTEL_SDK_DISABLED:'true',PATH:commands+':'+process.env.PATH,BROWSER:'browser-opener',BROWSER_RECEIPT:receipt,DISPLAY:'',WAYLAND_DISPLAY:'',XDG_CURRENT_DESKTOP:'X-Generic',DESKTOP_SESSION:'generic',XDG_RUNTIME_DIR:runtimeDirectory,DBUS_SESSION_BUS_ADDRESS:'unix:path='+join(runtimeDirectory,'bus')})
 const nodeHook=join(directory,'node-pty-reference.mjs');writeFileSync(nodeHook,`import {registerHooks} from 'node:module';registerHooks({resolve(specifier,context,next){if(specifier==='node-pty')return {url:${JSON.stringify(pathToFileURL(join(root,'tools/runtime/.build/node-pty-reference/lib/index.js')).href)},shortCircuit:true};return next(specifier,context)}});`);
 let command=process.execPath,args=['--expose-internals','--import',nodeHook,join(root,'deepseek-harness/apps/cli/lib/bin.js'),'--profile','web','--patch',patch,'--host','127.0.0.1','--port','0']
 if(native){const install=join(directory,'install');cpSync(distribution,install,{recursive:true});command='/usr/bin/bwrap';args=['--die-with-parent','--ro-bind','/','/','--dev','/dev','--tmpfs',root,'--setenv','PATH',commands+':/usr/bin:/bin',...['/usr/bin/node','/usr/bin/nodejs'].filter(existsSync).flatMap(path=>['--ro-bind','/dev/null',path]),'--bind',directory,directory,'--chdir',home,join(install,'dsh'),'--profile','web','--patch',patch,'--host','127.0.0.1','--port','0'];assert.equal(readFileSync(join(install,'licenses/vendor/openssl/LICENSE.txt'),'utf8'),readFileSync(join(root,'tools/runtime/vendor/openssl/LICENSE.txt'),'utf8'));}
 if(secureWeb)args.push('--tls-cert',join(fixtures,'server-cert.pem'),'--tls-key',join(fixtures,'server-key.pem'))
 child=spawn(command,args,{cwd:home,env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);exited=once(child,'exit');
 const start=Date.now();while(!/tls-control ({[^\n]+})/.test(stdout)||!/dsh web: https?:/.test(stdout)||!existsSync(receipt+'.ready')){if(child.exitCode!==null||child.signalCode!==null)throw new Error('CLI failed '+stderr);if(Date.now()-start>20000)throw new Error('TLS plugin/browser boot timeout '+stderr);await new Promise(resolve=>setTimeout(resolve,10));}
 assert.equal(readFileSync(receipt,'utf8').trim(),stdout.match(/dsh web: (https?:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)[1])
 const bootstrapUrl=readFileSync(receipt,'utf8').trim();assert.equal(new URL(bootstrapUrl).protocol,secureWeb?'https:':'http:')
 await verifyWeb(t,bootstrapUrl,fixture('ca-cert'))
 const metadata=JSON.parse(stdout.match(/tls-control ({[^\n]+})/)[1]);if(native)assert.equal(metadata.openssl,JSON.parse(readFileSync(join(root,'tools/runtime/vendor/versions.json'),'utf8')).openssl.version)
 assert.deepEqual(metadata.pty,{data:'ready33 97\r\nreply:CLI snow 雪\r\n',outcome:{exitCode:0,signal:null},pid:true})
 assert.equal(metadata.httpsValid.status,200);assert.deepEqual(JSON.parse(metadata.httpsValid.data),{hex:'00ff416263000102',authorized:true,cn:'dsh client',protocol:'TLSv1.3'});assert.ok(metadata.httpsInvalid.error);assert.equal(metadata.httpsInvalid.data,undefined)
 const read=name=>readFileSync(join(fixtures,name+'.pem')),payload=Buffer.from('00ff416263000102','hex')
 const connect=async ca=>{const socket=tls.connect({host:'127.0.0.1',port:metadata.port,servername:'localhost',ALPNProtocols:['dsh-app-test'],ca,key:read('client-key'),cert:read('client-cert')}),chunks=[],errors=[];peers.add(socket);socket.on('data',chunk=>chunks.push(chunk));socket.on('error',error=>errors.push(error.code));let secure=false;socket.once('secureConnect',()=>{secure=true;socket.end(payload);});const timer=setTimeout(()=>socket.destroy(new Error('TLS control deadline')),10000);await new Promise(resolve=>socket.once('close',resolve));clearTimeout(timer);return{secure,errors,data:Buffer.concat(chunks).toString()};}
 const valid=await connect(read('ca-cert'));assert.equal(valid.secure,true);assert.deepEqual(valid.errors,[]);assert.deepEqual(JSON.parse(valid.data),{hex:payload.toString('hex'),authorized:true,cn:'dsh client',protocol:'TLSv1.3',alpn:'dsh-app-test'})
 const invalid=await connect(read('other-cert'));assert.equal(invalid.secure,false);assert.equal(invalid.data,'');assert.equal(invalid.errors.length,1);assert.equal(child.exitCode,null)
})

async function verifyWeb(t,bootstrapUrl,ca){
 const origin=new URL(bootstrapUrl).origin,transport=bootstrapUrl.startsWith('https:')?https:http;
 const request=(input,options={})=>new Promise((resolve,reject)=>{const url=new URL(input,origin);assert.equal(url.origin,origin);const req=transport.request(url,{servername:'localhost',ca,agent:false,...options},res=>{const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks)}));});req.on('error',reject);req.setTimeout(5000,()=>req.destroy(new Error('Web HTTPS control deadline')));req.end(options.body);});
 const bootstrap=await request(bootstrapUrl);assert.ok([302,303].includes(bootstrap.status));const cookie=bootstrap.headers['set-cookie'].map(value=>value.split(';',1)[0]).join('; ');assert.ok(cookie);
 const page=await request('/',{headers:{cookie}});assert.equal(page.status,200);assert.match(page.body.toString(),/<html/i);const asset=page.body.toString().match(/(?:src|href)="([^" ]+\.js(?:\?[^" ]*)?)"/);assert.ok(asset);const script=await request(new URL(asset[1],origin));assert.equal(script.status,200);assert.ok(script.body.length>1000);
 assert.equal((await request('/api/session/list')).status,401);assert.equal((await request('/api/session/list',{headers:{cookie,host:'rebinding.invalid'}})).status,403);
 const rpc=body=>request('/api/session/list',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(body)});
 const invalid=await rpc({});assert.equal(invalid.status,200);assert.equal(JSON.parse(invalid.body).result.error.code,'gateway/bad-request');
 const response=await rpc({type:'client-request',rpcId:'https-session-control',method:'session/list',payload:{args:{_request:{}}}});assert.equal(response.status,200);assert.deepEqual(JSON.parse(response.body),{type:'server-response',rpcId:'https-session-control',result:{ok:true,value:{items:[]}}});
 const gateway=createRequire(new URL('../../deepseek-harness/packages/test-support/native-embed/tests/native-binary.test.mjs',import.meta.url)).resolve('@deepseek-ai/dsh-api-gateway'),{WebSocket}=createRequire(gateway)('ws');
 const socket=new WebSocket(origin.replace(/^http/,'ws')+'/api/remote.mux',{headers:{cookie},servername:'localhost',ca}),errors=[];socket.on('error',error=>errors.push(error));t.after(()=>socket.terminate());
 const ready=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('Remote event TLS deadline')),10000);const fail=error=>{clearTimeout(timer);reject(error)};socket.once('error',fail);socket.once('close',()=>fail(new Error('Remote event closed before ready')));socket.on('message',data=>{try{const frame=JSON.parse(data);if(frame.type==='error')fail(new Error('Remote event frame rejected'));else if(frame.type==='item'&&frame.streamId==='events'){clearTimeout(timer);resolve(frame.value)}}catch(error){fail(error)}});socket.once('open',()=>socket.send(JSON.stringify({type:'open',streamId:'events',endpoint:'$events',payload:{args:{}}})));});assert.ok(ready);assert.deepEqual(errors,[]);
 const closed=once(socket,'close',{signal:AbortSignal.timeout(10000)});socket.close(1000,'verified');await closed;
}

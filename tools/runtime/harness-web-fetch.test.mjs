import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {cpSync,existsSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import { fileURLToPath,pathToFileURL } from 'node:url'
import test from 'node:test'

const entry=fileURLToPath(new URL('../../deepseek-harness/packages/web/web-fetch-http/lib/index.js',import.meta.url))
const binary=fileURLToPath(new URL('./.build/probe',import.meta.url))
const root=fileURLToPath(new URL('../../',import.meta.url)),distribution=process.env.DSH_STAGED_DIST??join(root,'dist')
const environment=home=>({HOME:home,USERPROFILE:home,TMPDIR:home,PATH:'',LANG:'C.UTF-8',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',NO_PROXY:'*',DO_NOT_TRACK:'1',OTEL_SDK_DISABLED:'true'})

test('actual Web fetch provider rejects private destinations and invalid URLs like Node',t=>{
  const home=mkdtempSync(join(tmpdir(),'dsh-fetch-rejections-'));t.after(()=>rmSync(home,{recursive:true,force:true}))
  const source=`return import(${JSON.stringify(entry)}).then(async module=>{
    const provider=new module.HttpFetchProvider({maxResponseBytes:10000,maxBodyChars:10000,timeoutMs:3000,maxRedirects:2,userAgent:'dsh-native-control'});
    const results=[];
    for(const url of ['http://127.0.0.1/','http://localhost/','http://[::1]/','file:///etc/passwd','http://user:pass@example.invalid/']){
      try{await provider.fetch({url});results.push([url,'unexpected success']);}
      catch(error){results.push([url,error.name,error.code,error.message]);}
    }
    console.log(JSON.stringify(results));
  });`
  const options={encoding:'utf8',timeout:20_000,env:environment(home),cwd:home}
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
  const actual=spawnSync(binary,['resolve-evaluate',source],options)
  assert.equal(expected.error,undefined)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.error,undefined)
  assert.equal(actual.status,0,actual.stderr)
  const wanted=JSON.parse(expected.stdout)
  assert.deepEqual(wanted.map(result=>result[2]),['WEB_BLOCKED_URL','WEB_BLOCKED_URL','WEB_BLOCKED_URL','WEB_INVALID_URL','WEB_BLOCKED_URL'])
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),wanted)
})

test('relocated Web fetch provider matches Node for real bodies, redirects, limits and deadlines with external Node blocked',{timeout:60000},async t=>{
 const directory=mkdtempSync(join(tmpdir(),'dsh Web fetch 雪-')),home=join(directory,'home'),install=join(directory,'installed runtime 雪')
 let child,closed,timer,server;const sockets=new Set(),requests=[]
 t.after(async()=>{clearTimeout(timer);try{if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await closed}for(const socket of sockets)socket.destroy();if(server)await new Promise(resolve=>server.close(resolve))}finally{rmSync(directory,{recursive:true,force:true})}})
 mkdirSync(home);cpSync(distribution,install,{recursive:true})
 server=createServer((request,response)=>{
  requests.push({path:request.url,agent:request.headers['user-agent'],method:request.method})
  if(request.url==='/stall')return
  if(request.url==='/redirect'){response.writeHead(302,{location:'/latin'});response.end();return}
  if(request.url==='/cross'){response.writeHead(302,{location:`http://localhost:${server.address().port}/latin`});response.end();return}
  if(request.url==='/loop'){response.writeHead(302,{location:'/loop'});response.end();return}
  if(request.url==='/binary'){response.writeHead(200,{'content-type':'application/octet-stream'});response.end(Buffer.from([0,255]));return}
  response.writeHead(200,{'content-type':request.url==='/latin'?'text/plain; charset=windows-1252':'text/plain; charset=utf-8'})
  response.end(request.url==='/latin'?Buffer.from([65,128,90]):request.url==='/large'?'a'.repeat(4096):'actual snow 雪')
 })
 server.on('connection',socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket))})
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
 const target=pathToFileURL(join(install,'node_modules/@deepseek-ai/dsh-web-fetch-http/lib/index.js')).href
 const source=`const {HttpFetchProvider}=await import(${JSON.stringify(target)});const createProvider=timeoutMs=>new HttpFetchProvider({maxResponseBytes:64,maxBodyChars:20,timeoutMs,maxRedirects:2,userAgent:'dsh-native-fetch-control'},async()=>[{address:'127.0.0.1',family:4}]);const provider=createProvider(5000),deadlineProvider=createProvider(300);const results={};for(const path of ['/latin','/redirect','/unicode','/large','/cross','/loop','/binary','/stall']){try{results[path]={result:await (path==='/stall'?deadlineProvider:provider).fetch({url:'http://127.0.0.1:${server.address().port}'+path})}}catch(error){results[path]={error:{name:error.name,code:error.code}}}}console.log(JSON.stringify(results));`
 const values=[]
 for(const native of [false,true]){
  const env=environment(home),command=native?'/usr/bin/bwrap':process.execPath,args=native?['--die-with-parent','--ro-bind','/','/','--dev','/dev','--tmpfs',root,'--setenv','PATH','/__dsh_no_external_runtime__',...['/usr/bin/node','/usr/bin/nodejs'].filter(existsSync).flatMap(path=>['--ro-bind','/dev/null',path]),'--bind',directory,directory,'--chdir',home,join(install,'dsh'),'--input-type=module','--eval',source]:['--input-type=module','--eval',source]
  child=spawn(command,args,{cwd:home,env,stdio:['ignore','pipe','pipe']});let stdout='',stderr=''
  closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(status,signal)=>resolve({status,signal}))})
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk)
  timer=setTimeout(()=>child.kill('SIGKILL'),12000)
  const result=await closed;clearTimeout(timer);assert.deepEqual(result,{status:0,signal:null},`${native?'native':'Node'}: ${stderr}`)
  values.push(JSON.parse(stdout.trim()));child=undefined
 }
 const expected=values[0];assert.equal(expected['/latin'].result.body.content,'A€Z');assert.equal(expected['/redirect'].result.body.content,'A€Z');assert.match(expected['/redirect'].result.url,/\/latin$/)
 assert.equal(expected['/unicode'].result.body.content,'actual snow 雪');assert.equal(expected['/large'].result.truncated,true);assert.equal(expected['/large'].result.body.content,'a'.repeat(20))
 assert.equal(expected['/cross'].error.code,'WEB_REDIRECT_BLOCKED');assert.equal(expected['/loop'].error.code,'WEB_REDIRECT_BLOCKED');assert.equal(expected['/binary'].error.code,'WEB_UNSUPPORTED_CONTENT_TYPE');assert.equal(expected['/stall'].error.name,'WebError');assert.equal(expected['/stall'].error.code,'WEB_FETCH_TIMEOUT')
 assert.deepEqual(values[1],expected)
 assert.ok(requests.length>=20);assert.ok(requests.every(request=>request.agent==='dsh-native-fetch-control'&&request.method==='GET'))
})

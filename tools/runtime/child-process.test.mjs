import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source){
 const options={encoding:'utf8',timeout:15000,maxBuffer:8*1024*1024}
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
 const actual=spawnSync(binary,['evaluate',source],options)
 assert.ifError(expected.error);assert.equal(expected.status,0,expected.stderr)
 assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr)
 assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
 assert.equal(actual.stderr,expected.stderr)
}

test('child processes use real streams, stdin bytes, cwd, replacement environment and ordered completion',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:stream'),import('node:fs'),import('node:os'),import('node:path')]).then(async([cp,stream,fs,os,path])=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-child-control-'));try{
   const child=cp.spawn('/bin/sh',['-c','printf "%s" "$CONTROL" >&2; cat; printf "\\n%s" "$PWD"'],{cwd:root,env:{PATH:'/usr/bin:/bin',CONTROL:'stderr 雪'}});
   const checks=[child instanceof cp.ChildProcess,child.stdin instanceof stream.Writable,child.stdout instanceof stream.Readable,child.stderr instanceof stream.Readable,child.pid>0,child.exitCode,child.signalCode,child.killed];
   const output=[],errors=[],events=[];child.on('spawn',()=>events.push('spawn'));child.stdout.on('data',chunk=>output.push(chunk));child.stderr.on('data',chunk=>errors.push(chunk));
   const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',(code,signal)=>events.push(['exit',code,signal]));child.on('close',(code,signal)=>resolve([code,signal]));});
   child.stdin.end(Buffer.from([0,255,65,226,130,172,10]));const outcome=await done;const bytes=Buffer.concat(output),suffix=Buffer.from('\\n'+root);
   console.log(JSON.stringify({checks,outcome,payload:bytes.subarray(0,bytes.length-suffix.length).toString('hex'),cwd:bytes.subarray(-suffix.length).equals(suffix),stderr:Buffer.concat(errors).toString(),events,exitCode:child.exitCode,signalCode:child.signalCode}));
  }finally{fs.rmSync(root,{recursive:true,force:true})}
 });`)
})

test('child stdio supports ignored streams, inherited file descriptors and bidirectional extra pipes',()=>{
 compare(`return import('node:child_process').then(async cp=>{
   const child=cp.spawn('/bin/sh',['-c','printf file-output; printf extra-output >&3; read -r value <&4; printf "%s" "$value" >&2'],{stdio:['ignore',2,'pipe','pipe','pipe']});
   const checks=[child.stdin===null,child.stdout===null,child.stdio.length,child.stdio[0]===null,child.stdio[1]===null];
   let stderr='',extra='';child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);child.stdio[3].setEncoding('utf8').on('data',chunk=>extra+=chunk);
   const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(code,signal)=>resolve([code,signal]));});
   child.stdio[4].end('input 雪\\n');child.stdio[3].end();const outcome=await done;
   console.log(JSON.stringify({checks,outcome,stderr,extra}));
 });`)
})

test('spawn failure is asynchronous with Node error fields and closes without an exit event',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const child=cp.spawn('/dsh-missing-control-executable',['one','two']);let sync=true;const events=[];
  child.on('spawn',()=>events.push('unexpected spawn'));child.on('exit',()=>events.push('unexpected exit'));
  const result=await new Promise(resolve=>{child.on('error',error=>events.push({sync,name:error.name,code:error.code,errno:error.errno,path:error.path,syscall:error.syscall,spawnargs:error.spawnargs}));child.on('close',(code,signal)=>resolve({events,code,signal,pid:child.pid??null,exitCode:child.exitCode}));sync=false;});console.log(JSON.stringify(result));
 });`)
})

test('child signals and timeout preserve null exit status and actual termination signal',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const results=[];
  for(const options of [{},{timeout:50,killSignal:'SIGKILL'}]){
   const child=cp.spawn('/bin/sleep',['5'],{...options,stdio:'ignore'});
   child.on('error',error=>{throw error});const done=new Promise(resolve=>child.on('close',(code,signal)=>resolve([code,signal,child.exitCode,child.signalCode,child.killed])));
   if(!options.timeout){results.push(child.kill(0));results.push(child.kill('SIGTERM'));}
   results.push(await done);results.push(child.kill());
  }
  console.log(JSON.stringify(results));
 });`)
})

test('large child input and paused output preserve every byte through backpressure',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const input=Buffer.alloc(1024*1024+7);for(let i=0;i<input.length;i++)input[i]=i%251;
  const child=cp.spawn('/bin/cat',[],{stdio:['pipe','pipe','ignore']});const chunks=[];let paused=false,written=false;
  child.on('error',error=>{throw error});child.stdout.on('data',chunk=>{chunks.push(chunk);if(!paused){paused=true;child.stdout.pause();setTimeout(()=>child.stdout.resume(),20);}});
  const done=new Promise(resolve=>child.on('close',(code,signal)=>resolve([code,signal])));
  const accepted=child.stdin.write(input,error=>{if(error)throw error;written=true;});child.stdin.end();
  const outcome=await done,output=Buffer.concat(chunks);if(!output.equals(input))throw new Error('child dropped or changed bytes');
  console.log(JSON.stringify({outcome,accepted,written,paused,length:output.length,connected:child.connected}));
 });`)
})

test('child exit does not discard inherited pipe output from a surviving descendant',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const child=cp.spawn('/bin/sh',['-c','(sleep 0.08; printf late-output)& exit 0'],{stdio:['ignore','pipe','ignore']});const events=[];
  child.stdout.on('data',chunk=>events.push(['data',chunk.toString()]));child.on('exit',(code,signal)=>events.push(['exit',code,signal]));
  await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',(code,signal)=>{events.push(['close',code,signal]);resolve();});});console.log(JSON.stringify(events));
 });`)
})

test('abort signals, invalid signals and child reference methods match Node',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const controller=new AbortController(),child=cp.spawn('/bin/sleep',['5'],{stdio:'ignore',signal:controller.signal});const events=[];
  events.push([child.ref(),child.unref(),child.ref()]);
  for(const signal of ['bad-signal',{},null,NaN,34,64,65,-1])try{child.kill(signal);events.push('unexpected');}catch(error){events.push([error.name,error.code]);}
  child.on('error',error=>events.push([error.name,error.code,error.cause]));
  const done=new Promise(resolve=>child.on('close',(code,signal)=>{events.push([code,signal,child.killed]);resolve();}));
  controller.abort('control reason');await done;console.log(JSON.stringify(events));
 });`)
})

test('exceptions in child stream listeners fail the native process instead of disappearing',()=>{
 const source=`return import('node:child_process').then(cp=>{const child=cp.spawn('/bin/echo',['control']);child.stdout.on('data',()=>{throw new Error('child callback control');});child.stderr.resume();child.stdin.end();});`
 const actual=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:5000})
 assert.ifError(actual.error);assert.equal(actual.status,1);assert.match(actual.stderr,/child callback control/)
})

test('execFile and shell exec capture output, errors and callback-once semantics including promisify',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:util')]).then(async([cp,util])=>{
  const results=[];
  for(const [file,args,options]of [['/bin/sh',['-c','printf output; printf error >&2'],{}],['/bin/sh',['-c','printf nope; printf failure >&2; exit 7'],{}],['/dsh-no-execfile-control',[],{}],['/bin/sh',['-c','printf 123456789'],{maxBuffer:4}],['/bin/sh',['-c','printf binary'],{encoding:null}]]){
   let calls=0;const result=await new Promise(resolve=>cp.execFile(file,args,options,(error,stdout,stderr)=>{calls++;resolve({error:error?{name:error.name,code:error.code,signal:error.signal,cmd:error.cmd}:null,stdout:Buffer.isBuffer(stdout)?stdout.toString('hex'):stdout,stderr:Buffer.isBuffer(stderr)?stderr.toString('hex'):stderr});}));await new Promise(resolve=>setTimeout(resolve,10));results.push({...result,calls});
  }
  results.push(await util.promisify(cp.execFile)('/bin/sh',['-c','printf "%s" "$CONTROL"'],{env:{CONTROL:'env value'}}));
  results.push(await util.promisify(cp.exec)('printf shell-value'));
  console.log(JSON.stringify(results));
 });`)
})

test('child cancellation resists stopped propagation and unsupported process capabilities fail explicitly',()=>{
 compare(`return import('node:child_process').then(async cp=>{
  const controller=new AbortController();controller.signal.addEventListener('abort',event=>event.stopImmediatePropagation());
  const child=cp.spawn('/bin/sleep',['5'],{stdio:'ignore',signal:controller.signal}),events=[];
  const done=new Promise(resolve=>{child.on('error',error=>events.push([error.name,error.code]));child.on('close',(code,signal)=>{events.push([code,signal]);resolve();});});controller.abort();await done;console.log(JSON.stringify({events,sync:cp.execSync('printf sync-child',{encoding:'utf8'})}));
 });`)
 const source=`return import('node:child_process').then(cp=>{const results=[];for(const fn of [()=>cp.fork('/unused.mjs'),()=>cp.spawn('/bin/echo',[],{stdio:['pipe','pipe','pipe','ipc']})])try{fn();results.push('unexpected');}catch(error){results.push(error.code);}console.log(JSON.stringify(results));});`
 const actual=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:5000})
 assert.equal(actual.status,0,actual.stderr);assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),Array(2).fill('ERR_NOT_IMPLEMENTED'))
})

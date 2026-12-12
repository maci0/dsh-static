import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname,reference=new URL('./.build/node-pty-reference/package.json',import.meta.url).pathname
const installed=createRequire(new URL('../../deepseek-harness/packages/subprocess/subprocess-local/package.json',import.meta.url)).resolve('node-pty/package.json')
async function invoke(t,native,source){
 const home=mkdtempSync(join(tmpdir(),'dsh-pty-')),env={...process.env,HOME:home,USERPROFILE:home,TMPDIR:home,PTY_PACKAGE:native?installed:reference};for(const key of Object.keys(env))if(key.startsWith('DSH_')||key==='DEEPSEEK_API_KEY')delete env[key]
 const child=spawn(native?binary:process.execPath,native?['resolve-evaluate',source]:['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{cwd:home,env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);const exited=once(child,'exit'),timer=setTimeout(()=>child.kill('SIGKILL'),15000)
 t.after(async()=>{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}rmSync(home,{recursive:true,force:true})});const[status,signal]=await exited;clearTimeout(timer);assert.equal(signal,null,stderr);assert.equal(status,0,stderr);const line=stdout.split('\n').find(line=>line.startsWith('{'));assert.ok(line,stdout+'\n'+stderr);return JSON.parse(line)
}
async function compare(t,body){const source=`return(async()=>{${setup}${body}})();`,expected=await invoke(t,false,source),actual=await invoke(t,true,source);assert.deepEqual(actual,expected);return actual}
const setup=`const {createRequire}=await import('node:module'),fs=await import('node:fs'),tty=await import('node:tty');const pty=createRequire(process.env.PTY_PACKAGE)('./lib/index.js');
const run=(file,args,options={},receive)=>new Promise((resolve,reject)=>{const term=pty.spawn(file,args,{name:'xterm-256color',cols:80,rows:24,cwd:process.env.HOME,...options});let data='';let uncloneable=false;try{structuredClone(term._socket)}catch(error){uncloneable=error.name==='DataCloneError'}const metadata={pid:term.pid>0,fd:term.fd>=0,tty:tty.isatty(term.fd),stream:term._socket.isTTY,uncloneable};const timer=setTimeout(()=>{term.kill('SIGKILL');reject(new Error('PTY child deadline'));},7000);term.onData(chunk=>{data+=chunk;receive?.(term,chunk)});term.onExit(event=>{clearTimeout(timer);let reaped=false;try{process.kill(term.pid,0)}catch(error){reaped=error.code==='ESRCH'}resolve({data,event,...metadata,reaped})});});`

test('Readable compatibility setter changes its public flag without discarding bytes or resurrecting destruction',async t=>{
 const result=await compare(t,`const {Readable}=await import('node:stream');const stream=new Readable({read(){this.push('retained');this.push(null)}}),flags=[stream.readable];stream.readable=false;flags.push(stream.readable);stream.readable=1;flags.push(stream.readable);let data='';for await(const chunk of stream)data+=chunk;stream.destroy();stream.readable=true;flags.push(stream.readable);console.log(JSON.stringify({flags,data}));`)
 assert.deepEqual(result,{flags:[true,false,true,false],data:'retained'})
})

test('PTY child has a real controlling terminal, size, working directory and isolated environment',async t=>{
 const result=await compare(t,`const result=await run('/bin/sh',['-c','test -t 0 && test -t 1 && test -t 2 && printf "tty:yes\\n"; stty size; printf "%s|%s|" "$TERM" "$PTY_CONTROL"; test "$PWD" = "$HOME" && printf cwd-yes'],{env:{PATH:'/usr/bin:/bin',HOME:process.env.HOME,PTY_CONTROL:'space 雪'}});console.log(JSON.stringify(result));`)
 assert.equal(result.data,'tty:yes\r\n24 80\r\nxterm-256color|space 雪|cwd-yes');assert.equal(result.reaped,true);assert.equal(result.tty,true);assert.equal(result.uncloneable,true)
})

test('PTY write and resize affect the actual shell line discipline and kernel window size',async t=>{
 const result=await compare(t,`let sent=false,processName;const result=await run('/bin/sh',['-c','stty -echo; printf ready; read input; stty size; printf "reply:%s\\n" "$input"'],{},(term,chunk)=>{if(!sent&&chunk.includes('ready')){sent=true;processName=term.process;term.resize(101,37);term.write('snow 雪\\n');}});console.log(JSON.stringify({...result,processName}));`)
 assert.equal(result.data,'ready37 101\r\nreply:snow 雪\r\n');assert.equal(result.event.exitCode,0);assert.equal(result.processName,'/bin/sh')
})

test('PTY reports real nonzero status and signal termination and reaps every child',async t=>{
 const result=await compare(t,`const exited=await run('/bin/sh',['-c','exit 17']);let sent=false;const killed=await run('/bin/sh',['-c','printf ready; exec /bin/sleep 30'],{},(term,chunk)=>{if(!sent&&chunk.includes('ready')){sent=true;term.kill('SIGTERM')}});console.log(JSON.stringify({exited,killed}));`)
 assert.equal(result.exited.event.exitCode,17);assert.deepEqual(result.killed.event,{exitCode:0,signal:15});assert.equal(result.killed.reaped,true)
})

test('paused PTY output stays bounded and resumes without losing four MiB of real terminal bytes',async t=>{
 const result=await compare(t,`let held=false,paused=false,leaks=0,bounded=false,length=0,valid=true;const result=await run('/bin/sh',['-c',"head -c 4194304 /dev/zero | tr '\\\\000' x"],{},(term,chunk)=>{length+=chunk.length;valid&&=Array.from(chunk).every(c=>c==='x');if(paused)leaks++;if(!held){held=true;paused=true;term.pause();setTimeout(()=>{bounded=term._socket.readableLength<=term._socket.readableHighWaterMark+65536;paused=false;term.resume()},40);}});console.log(JSON.stringify({length,valid,leaks,bounded,event:result.event,reaped:result.reaped}));`)
 assert.deepEqual(result,{length:4194304,valid:true,leaks:0,bounded:true,event:{exitCode:0,signal:0},reaped:true})
})

test('PTY launch errors remain real child failures and invalid dimensions are rejected',async t=>{
 const result=await compare(t,`const missing=await run('/__dsh_absent_command__',[]),cwd=await run('/bin/echo',['not reached'],{cwd:'/__dsh_absent_directory__'});let invalid=false;const term=pty.spawn('/bin/sleep',['30'],{cols:80,rows:24});try{term.resize(0,24)}catch{invalid=true}const closed=new Promise(resolve=>term.onExit(resolve));term.kill('SIGTERM');await closed;console.log(JSON.stringify({missing:{status:missing.event.exitCode,diagnostic:missing.data.length>0},cwd:{status:cwd.event.exitCode,diagnostic:cwd.data.length>0},invalid}));`)
 assert.deepEqual(result,{missing:{status:1,diagnostic:true},cwd:{status:1,diagnostic:true},invalid:true})
})

test('PTY I/O retains registering async context and closed terminals release descriptors and JS references',async t=>{
 const result=await compare(t,`const {AsyncLocalStorage}=await import('node:async_hooks'),storage=new AsyncLocalStorage();await run('/bin/echo',['warm']);await new Promise(resolve=>setTimeout(resolve,0));const before=fs.readdirSync('/proc/self/fd').length;let weak,context=true;for(let i=0;i<16;i++)await storage.run('PTY context',()=>run('/bin/echo',['control'],{},term=>{context&&=storage.getStore()==='PTY context';weak=new WeakRef(term._socket)}));await new Promise(resolve=>setTimeout(resolve,0));const stable=fs.readdirSync('/proc/self/fd').length<=before;for(let i=0;i<30;i++){await new Promise(resolve=>setTimeout(resolve,0));gc();await new Promise(resolve=>setTimeout(resolve,0));if(!weak.deref())break;}console.log(JSON.stringify({context,stable,collected:weak.deref()===undefined}));`)
 assert.deepEqual(result,{context:true,stable:true,collected:true})
})

test('PTY resize delivers a real SIGWINCH to the foreground process',async t=>{
 const result=await compare(t,`let sent=false;const result=await run('/bin/sh',['-c',"stty -echo; trap 'stty size; exit 0' WINCH; printf ready; while :; do read input; done"],{},(term,chunk)=>{if(!sent&&chunk.includes('ready')){sent=true;term.resize(109,41);term.write('\\n')}});console.log(JSON.stringify(result));`)
 assert.equal(result.data,'ready41 109\r\n');assert.equal(result.event.exitCode,0)
})

test('TTY raw mode changes real terminal input rather than only the JavaScript flag',async t=>{
 const result=await compare(t,`let sent=false,raw=false;const result=await run('/bin/sh',['-c','printf ready; dd bs=1 count=1 2>/dev/null'],{},(term,chunk)=>{if(!sent&&chunk.includes('ready')){sent=true;term._socket.setRawMode(true);raw=term._socket.isRaw;term.write('Z')}});console.log(JSON.stringify({result,raw}));`)
 assert.equal(result.result.data,'readyZ');assert.equal(result.raw,true)
})

test('PTY open exposes actual master/slave descriptors with working I/O and close',async t=>{
 const result=await compare(t,`const binding=createRequire(process.env.PTY_PACKAGE)('./build/Release/pty.node'),fds=binding.open(80,24),master=new tty.ReadStream(fds.master),slave=new tty.ReadStream(fds.slave),metadata={master:tty.isatty(fds.master),slave:tty.isatty(fds.slave)};master.setEncoding('utf8');const received=new Promise((resolve,reject)=>{master.once('data',chunk=>resolve(chunk.toString()));master.once('error',reject)});fs.writeSync(fds.slave,Buffer.from('pair-control'));const data=await received;const closed=Promise.all([new Promise(resolve=>master.once('close',resolve)),new Promise(resolve=>slave.once('close',resolve))]);master.destroy();slave.destroy();await closed;console.log(JSON.stringify({metadata,data}));`)
 assert.deepEqual(result,{metadata:{master:true,slave:true},data:'pair-control'})
})

test('once uses the actual stream listener path, validates callbacks and resists nested emission',async t=>{
 const result=await compare(t,`const {Readable}=await import('node:stream'),{EventEmitter}=await import('node:events');const stream=new Readable({read(){this.push('once');this.push(null)}});const data=await new Promise(resolve=>stream.once('data',chunk=>resolve(chunk.toString())));stream.destroy();const emitter=new EventEmitter();let nested=false,calls=0,registered=0;const on=emitter.on;emitter.on=function(...args){registered++;return on.apply(this,args)};emitter.on('nested',()=>{if(!nested){nested=true;emitter.emit('nested')}});emitter.once('nested',()=>calls++);emitter.emit('nested');const invalid=[];for(const name of ['once','prependOnceListener'])try{emitter[name]('x',null)}catch(error){invalid.push(error.code)}console.log(JSON.stringify({data,calls,registered,invalid}));`)
 assert.deepEqual(result,{data:'once',calls:1,registered:2,invalid:['ERR_INVALID_ARG_TYPE','ERR_INVALID_ARG_TYPE']})
})

test('native engine exit kills and reaps its owned PTY child',async t=>{
 let child;const identity=pid=>{try{return readFileSync(`/proc/${pid}/stat`,'utf8').split(')')[1].trim().split(/\s+/)[19]}catch(error){if(error.code==='ENOENT')return undefined;throw error}};
 t.after(()=>{if(child&&identity(child.pid)===child.start)process.kill(child.pid,'SIGKILL')});
 child=await invoke(t,true,`return(async()=>{${setup}const term=pty.spawn('/bin/sleep',['30'],{cols:80,rows:24});const start=fs.readFileSync('/proc/'+term.pid+'/stat','utf8').split(')')[1].trim().split(/\\s+/)[19];console.log(JSON.stringify({pid:term.pid,start}));process.exit(0);})();`)
 assert.equal(identity(child.pid),undefined,'exiting the engine must reap its own child')
})

test('PTY native binding rejects malformed calls with actual Error objects',async t=>{
 const result=await compare(t,`const binding=createRequire(process.env.PTY_PACKAGE)('./build/Release/pty.node'),values=[];for(const call of [()=>binding.fork(),()=>binding.open(),()=>binding.resize(),()=>binding.process(),()=>binding.open('80',24),()=>binding.resize(1,'80',24,0,0),()=>binding.process('1','')])try{call();values.push(false)}catch(error){values.push(error instanceof Error)}console.log(JSON.stringify({values}));`)
 assert.deepEqual(result,{values:[true,true,true,true,true,true,true]})
})

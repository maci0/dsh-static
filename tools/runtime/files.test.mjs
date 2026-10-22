import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
const system=new URL('../../deepseek-harness/native/system/packages/entry/lib/flock.js',import.meta.url).pathname
function compare(source,timeout=10000,env=process.env){
 const options={encoding:'utf8',timeout,maxBuffer:1024*1024,env}
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
 const actual=spawnSync(binary,['resolve-evaluate',source],options)
 assert.ifError(expected.error);assert.equal(expected.status,0,expected.stderr)
 assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr)
 const value=JSON.parse(expected.stdout)
 assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),value)
 return value
}
const imports=`const fs=await import('node:fs');const fsp=await import('node:fs/promises');const os=await import('node:os');const path=await import('node:path');
 const root=await fsp.mkdtemp(path.join(os.tmpdir(),'dsh-real-file-'));`

test('native file state and shutdown stay isolated across actual OS threads and repeated private runtimes',()=>{
 const result=spawnSync(new URL('./.build/fixture-files-lifecycle',import.meta.url).pathname,[],{encoding:'utf8',timeout:20000,env:{...process.env,UV_THREADPOOL_SIZE:'4'}})
 assert.ifError(result.error);assert.equal(result.status,0,result.stderr)
 assert.match(result.stdout,/32 private runtimes drained running pipe reads, 4096 queued opens and 64 queued closes on four native threads without descriptor leaks/)
})

test('rename submits real async work, copies byte paths and preserves both syscall error paths',()=>{
 const value=compare(`return (async()=>{${imports}const cp=await import('node:child_process');try{
  const fifo=path.join(root,'fifo');if(cp.spawnSync('/usr/bin/mkfifo',[fifo]).status!==0)throw new Error('mkfifo failed');
  const handle=await fsp.open(fifo,'r+'),old=path.join(root,'old'),moved=path.join(root,'moved');
  const raw=Buffer.concat([Buffer.from(root+'/'),Buffer.from([255,254])]),destination=Buffer.from(raw);
  fs.writeFileSync(old,'callback');fs.writeFileSync(moved,'promise');
  const reads=Array.from({length:4},()=>handle.read(Buffer.alloc(1),0,1,null));await new Promise(queueMicrotask);
  let synchronous=true,callbackSync;const callbackResult=new Promise((resolve,reject)=>fs.rename(old,path.join(root,'callback'),function(error){callbackSync=synchronous;if(error)reject(error);else resolve([arguments.length,error]);}));
  const promise=fsp.rename(moved,destination);destination.fill(65);synchronous=false;
  const pending=[fs.existsSync(old),fs.existsSync(moved)];let timer=false;
  setTimeout(()=>{timer=true;fs.writeSync(handle.fd,Buffer.from('abcd'));},20);
  const callback=await callbackResult;await promise;await Promise.all(reads);await handle.close();
  const normalize=e=>({code:e.code,errno:e.errno,syscall:e.syscall,path:e.path===old,dest:e.dest===moved});
  let syncError;try{fs.renameSync(old,moved)}catch(e){syncError=normalize(e)}
  const asyncError=await fsp.rename(old,moved).then(()=>null,normalize);
  const callbackError=await new Promise(resolve=>fs.rename(old,moved,e=>resolve(normalize(e))));
  const invalid=[];for(const value of [undefined,42,'bad'])try{fs.rename(old,moved,value)}catch(e){invalid.push(e.code)}
  for(const value of [null,42,'bad\\0path',Buffer.from([0])]){
   const result=await fsp.rename(old,value).then(()=>null,e=>[e.name,e.code]);invalid.push(result);
  }
  console.log(JSON.stringify({pending,timer,callbackSync,callback,content:fs.readFileSync(raw,'utf8'),syncError,asyncError,callbackError,invalid}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`,10000,{...process.env,UV_THREADPOOL_SIZE:'4'})
 assert.deepEqual(value.pending,[true,true]);assert.equal(value.timer,true);assert.equal(value.callbackSync,false);assert.equal(value.content,'promise')
})

test('FileHandles preserve descriptor identity, file position, append, exclusive creation and real close',()=>{
 const value=compare(`return (async()=>{${imports}try{
  const file=path.join(root,'file'),moved=path.join(root,'moved');const handle=await fsp.open(file,'wx+',0o600);const events=[];handle.once('close',()=>events.push('close'));
  await handle.writeFile('abcdef');await handle.sync();await handle.datasync();
  const first=Buffer.alloc(3);const read=await handle.read(first,0,3,1);
  const wrote=await handle.write('雪',0,'utf8');
  const a=await handle.stat({bigint:true}),p=await fsp.stat(file,{bigint:true});
  await fsp.rename(file,moved);await fsp.writeFile(file,'replacement');
  const b=await handle.stat({bigint:true}),q=await fsp.stat(file,{bigint:true});
  await handle.writeFile('TAIL');await handle.truncate(7);await handle.chmod(0o640);
  const result={open:handle.fd>=0,read:[read.bytesRead,read.buffer===first,first.toString()],write:[wrote.bytesWritten,wrote.buffer],
   sameInode:a.ino===p.ino&&a.dev===p.dev,heldInode:b.ino===a.ino&&b.ino!==q.ino,content:await handle.readFile('utf8'),mode:Number((await handle.stat()).mode)&0o777};
  const closing=handle.close();result.closingFd=handle.fd;await closing;await handle.close();result.closedFd=handle.fd;result.events=events;
  result.closedError=await handle.readFile().then(()=>null,e=>({code:e.code,syscall:e.syscall}));
  const append=await fsp.open(moved,'a+');await append.writeFile('APPEND');await append.close();
  result.landed=await fsp.readFile(moved,'utf8');result.replacement=await fsp.readFile(file,'utf8');
  result.exclusive=await fsp.open(file,'wx').then(h=>h.close().then(()=>null),e=>({code:e.code,syscall:e.syscall,path:e.path===file}));
  console.log(JSON.stringify(result));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
 assert.equal(value.sameInode,true);assert.equal(value.heldInode,true);assert.equal(value.landed,'雪defTAPPEND');assert.equal(value.replacement,'replacement');assert.deepEqual(value.events,['close'])
})

test('real FileHandle locks exclude independent opens and release on close with bigint inode verification',()=>{
 const value=compare(`return (async()=>{${imports}const {tryLockExclusive}=await import(${JSON.stringify(system)});try{
  const file=path.join(root,'lock');const a=await fsp.open(file,'w'),b=await fsp.open(file,'w');
  const held=await a.stat({bigint:true}),current=await fsp.stat(file,{bigint:true});
  await tryLockExclusive(a.fd);const contender=await tryLockExclusive(b.fd).then(()=>null,e=>({code:e.code,errno:e.errno,syscall:e.syscall}));
  await a.close();await tryLockExclusive(b.fd);await b.close();
  console.log(JSON.stringify({identity:held.ino===current.ino&&held.dev===current.dev,contender,closed:[a.fd,b.fd]}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
 assert.equal(value.identity,true);assert.equal(value.contender.code,'EAGAIN');assert.deepEqual(value.closed,[-1,-1])
})

test('path stat, fstat and BigIntStats expose real identities, file kinds and current Node date fields',()=>{
 compare(`return (async()=>{${imports}try{
  const file=path.join(root,'file'),link=path.join(root,'link');await fsp.writeFile(file,'stat data');await fsp.symlink(file,link);
  const results=[];for(const big of [false,true]){
    const handle=await fsp.open(file,'r');const a=await handle.stat({bigint:big}),b=fs.statSync(file,{bigint:big}),c=await fsp.stat(file,{bigint:big}),l=fs.lstatSync(link,{bigint:big});
    const normalize=s=>({keys:Object.keys(s),name:s.constructor.name,instance:s instanceof fs.Stats,mode:Number(s.mode)&0o777,size:Number(s.size),
      types:[typeof s.ino,typeof s.dev,typeof s.atimeMs,typeof s.atimeNs],kinds:[s.isFile(),s.isDirectory(),s.isSymbolicLink(),s.isBlockDevice(),s.isCharacterDevice(),s.isFIFO(),s.isSocket()],
      dates:[s.atime,s.mtime,s.ctime,s.birthtime].every(v=>v instanceof Date&&Number.isFinite(v.getTime()))});
    results.push([normalize(a),normalize(l),a.ino===b.ino&&b.ino===c.ino,a.dev===b.dev,Number(a.mode)===Number(b.mode),a.mtimeMs===b.mtimeMs]);await handle.close();
  }
  console.log(JSON.stringify(results));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('async FileHandle I/O leaves the event loop responsive and close waits for an in-flight read',()=>{
 const value=compare(`return (async()=>{${imports}const cp=await import('node:child_process');try{
  const fifo=path.join(root,'fifo');const created=cp.spawnSync('/usr/bin/mkfifo',[fifo]);if(created.status!==0)throw new Error(String(created.stderr));
  const handle=await fsp.open(fifo,'r+');const events=[];handle.on('close',()=>events.push('close requested'));
  const buffer=Buffer.alloc(16);const read=handle.read(buffer,0,16,null).then(result=>{events.push('read');return result;});
  const closing=handle.close().then(()=>events.push('closed'));const whilePending=handle.fd>=0;
  const writer=new Promise((resolve,reject)=>setTimeout(()=>{events.push('timer');const child=cp.spawn('/bin/sh',['-c','printf delivered > "$1"','sh',fifo]);child.once('error',reject);child.once('close',code=>code===0?resolve():reject(new Error('writer failed')));},20));
  const result=await read;await closing;await writer;
  console.log(JSON.stringify({events,whilePending,data:buffer.subarray(0,result.bytesRead).toString(),fd:handle.fd}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
 assert.deepEqual(value.events,['close requested','timer','read','closed']);assert.equal(value.data,'delivered');assert.equal(value.whilePending,true)
})

test('descriptor fsync failures and exclusive-open errors propagate instead of reporting success',()=>{
 compare(`return (async()=>{${imports}try{
  const handle=await fsp.open('/proc/version','r');const results=[];
  for(const name of ['sync','datasync'])results.push(await handle[name]().then(()=>null,e=>({code:e.code,errno:e.errno,syscall:e.syscall})));
  await handle.close();const directory=await fsp.open(root,'r');await directory.sync();await directory.close();
  const file=path.join(root,'only');const a=await fsp.open(file,'wx',0o600);await a.close();
  results.push(await fsp.open(file,'wx').then(()=>null,e=>({code:e.code,errno:e.errno,syscall:e.syscall,path:e.path===file})));
  results.push(fs.statSync(path.join(root,'missing'),{throwIfNoEntry:false})===undefined);
  console.log(JSON.stringify(results));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('synchronous descriptors and callback open/stat/close operate on the same real file',()=>{
 compare(`return (async()=>{${imports}try{
  const file=path.join(root,'sync');const fd=fs.openSync(file,'w+',0o600);const wrote=fs.writeSync(fd,'hello');fs.fsyncSync(fd);fs.fdatasyncSync(fd);
  const buffer=Buffer.alloc(3);const count=fs.readSync(fd,buffer,0,3,1);fs.ftruncateSync(fd,4);fs.fchmodSync(fd,0o640);const stat=fs.fstatSync(fd,{bigint:true});fs.closeSync(fd);
  const opened=await new Promise((resolve,reject)=>fs.open(file,'r',(error,fd)=>error?reject(error):resolve(fd)));
  const callbackStat=await new Promise((resolve,reject)=>fs.fstat(opened,{bigint:true},(error,value)=>error?reject(error):resolve(value)));
  await new Promise((resolve,reject)=>fs.close(opened,error=>error?reject(error):resolve()));
  let closed;try{fs.fstatSync(opened)}catch(e){closed=[e.code,e.errno,e.syscall]}
  console.log(JSON.stringify({wrote,count,data:buffer.toString(),size:Number(stat.size),mode:Number(stat.mode)&0o777,same:stat.ino===callbackStat.ino,closed}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('FileHandle argument failures preserve Node error codes without consuming data or truncating existing files',()=>{
 compare(`return (async()=>{${imports}try{
  const file=path.join(root,'file');await fsp.writeFile(file,'untouched');const handle=await fsp.open(file,'r+');const results=[];
  const capture=async fn=>{try{const value=fn();return await Promise.resolve(value).then(async h=>{if(h?.close)await h.close();return null;},e=>({phase:'reject',code:e.code,name:e.name}));}catch(e){return {phase:'throw',code:e.code,name:e.name};}};
  for(const flags of ['bad',{},true,1.5,2147483648])results.push(await capture(()=>fsp.open(file,flags)));
  for(const mode of [-1,4294967296,{},'bad','888',1.5,null])results.push(await capture(()=>fsp.open(file,'r',mode)));
  for(const options of [1,true,()=>{},'not-an-encoding',{encoding:'not-an-encoding'},{signal:{aborted:true}}])results.push(await capture(()=>handle.readFile(options)));
  results.push(await handle.readFile('utf8'));
  for(const options of [null,{bigint:1},{bigint:null},false])results.push(await capture(()=>handle.stat(options)));
  for(const [offset,length,position] of [[-1,1,0],[0,-1,0],[0,30,0],[0,1,-2],[0,1,0.5],[0,1,'0'],[0,1,9223372036854775808n]])results.push(await capture(()=>handle.read(Buffer.alloc(8),offset,length,position)));
  await handle.close();results.push(await fsp.readFile(file,'utf8'));console.log(JSON.stringify(results));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('whole-file writes and recursive directories honor requested modes, exclusive flags and existing directory ownership',()=>{
 const value=compare(`return (async()=>{${imports}try{
  const directory=path.join(root,'private','nested');const made=await fsp.mkdir(directory,{recursive:true,mode:0o700});
  await fsp.chmod(path.join(root,'private'),0o750);const again=await fsp.mkdir(directory,{recursive:true,mode:0o777});
  const file=path.join(directory,'credentials');await fsp.writeFile(file,'owner-only',{mode:0o600,flag:'wx',flush:true});
  const exclusive=await fsp.writeFile(file,'must not replace',{mode:0o666,flag:'wx'}).then(()=>null,e=>e.code);
  const badData=await fsp.writeFile(file,undefined).then(()=>null,e=>e.code);
  const badFlush=await fsp.writeFile(file,'bad',{flush:1}).then(()=>null,e=>e.code);
  await fsp.appendFile(file,'!');const handle=await fsp.open(file,'r');const content=await fsp.readFile(handle,'utf8');await handle.close();
  console.log(JSON.stringify({created:made===path.join(root,'private'),again:again===undefined,modes:[fs.statSync(path.join(root,'private')).mode&0o777,fs.statSync(directory).mode&0o777,fs.statSync(file).mode&0o777],exclusive,badData,badFlush,content}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
 assert.deepEqual(value.modes,[0o750,0o700,0o600]);assert.equal(value.exclusive,'EEXIST');assert.equal(value.content,'owner-only!')
})

test('raw byte filenames keep their OS identity without replacement-character path conversion',()=>{
 compare(`return (async()=>{${imports}try{
  const file=Buffer.concat([Buffer.from(root+'/'),Buffer.from([255,254,65])]);const handle=await fsp.open(file,'wx+',0o600);await handle.writeFile('raw bytes');
  const held=await handle.stat({bigint:true}),current=await fsp.stat(file,{bigint:true});const data=Buffer.alloc(9);const result=await handle.read(data,0,9,0);await handle.close();
  const contents=await fsp.readFile(file,'utf8');console.log(JSON.stringify({same:held.ino===current.ino&&held.dev===current.dev,read:data.toString(),count:result.bytesRead,contents}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('aborted file and path metadata requests reject with Node cancellation without closing the caller handle',()=>{
 compare(`return (async()=>{${imports}try{
  const file=path.join(root,'file');await fsp.writeFile(file,'still present');const handle=await fsp.open(file,'r');
  const results=[];for(const fn of [()=>handle.stat({signal:AbortSignal.abort('control')}),()=>fsp.stat(file,{signal:AbortSignal.abort('control')}),()=>fsp.lstat(file,{signal:AbortSignal.abort('control')})])results.push(await fn().then(()=>null,e=>({name:e.name,code:e.code,cause:e.cause})));
  const controller=new AbortController();const pending=handle.stat({signal:controller.signal}).then(()=>({ok:true}),e=>({name:e.name,code:e.code,cause:e.cause}));queueMicrotask(()=>controller.abort('during stat'));results.push(await pending);
  results.push(handle.fd>=0);results.push(await handle.readFile('utf8'));await handle.close();console.log(JSON.stringify(results));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('the actual atomic-write package commits owner-only files and uses its real cross-process claim protocol',()=>{
 const module=new URL('../../deepseek-harness/packages/util/atomic-write/lib/index.js',import.meta.url).pathname
 const value=compare(`return (async()=>{${imports}const atomic=await import(${JSON.stringify(module)});try{
  const file=path.join(root,'private','credentials');await atomic.writeFileAtomic(file,'first',{mode:0o600,dirMode:0o700});const first=await fsp.stat(file,{bigint:true});
  await fsp.chmod(file,0o644);await atomic.writeFileAtomic(file,'second',{mode:0o600,dirMode:0o700});const second=await fsp.stat(file,{bigint:true});
  const locked=await atomic.withFileLock(file,async()=>{await atomic.writeFileAtomic(file,'locked',{mode:0o600,dirMode:0o700});return 'committed';});
  console.log(JSON.stringify({newInode:first.ino!==second.ino,mode:Number(second.mode)&0o777,dirMode:fs.statSync(path.dirname(file)).mode&0o777,locked,text:await fsp.readFile(file,'utf8'),files:await fsp.readdir(path.dirname(file))}));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
 assert.equal(value.newInode,true);assert.equal(value.mode,0o600);assert.equal(value.dirMode,0o700);assert.equal(value.text,'locked');assert.deepEqual(value.files,['credentials'])
})

test('sync and callback whole-file APIs preserve caller descriptors and owner-only modes',()=>{
 compare(`return (async()=>{${imports}try{
  const values=[];for(const form of ['sync','callback']){
    const file=path.join(root,form);const options={mode:0o600,flag:'wx',flush:true};
    if(form==='sync')fs.writeFileSync(file,'private',options);else await new Promise((resolve,reject)=>fs.writeFile(file,'private',options,error=>error?reject(error):resolve()));
    let exclusive,badData;
    try{if(form==='sync')fs.writeFileSync(file,'bad',options);else await new Promise((resolve,reject)=>fs.writeFile(file,'bad',options,error=>error?reject(error):resolve()));}catch(e){exclusive=e.code;}
    try{if(form==='sync')fs.writeFileSync(file,undefined);else fs.writeFile(file,undefined,()=>{});}catch(e){badData=e.code;}
    const fd=fs.openSync(file,'r+');
    if(form==='sync')fs.writeFileSync(fd,'X');else await new Promise((resolve,reject)=>fs.writeFile(fd,'X',error=>error?reject(error):resolve()));
    const remaining=form==='sync'?fs.readFileSync(fd,'utf8'):await new Promise((resolve,reject)=>fs.readFile(fd,'utf8',(error,data)=>error?reject(error):resolve(data)));
    const alive=fs.fstatSync(fd).isFile();fs.closeSync(fd);
    if(form==='sync')fs.appendFileSync(file,'!');else await new Promise((resolve,reject)=>fs.appendFile(file,'!',error=>error?reject(error):resolve()));
    values.push({mode:fs.statSync(file).mode&0o777,exclusive,badData,remaining,alive,text:fs.readFileSync(file,'utf8')});
  }
  console.log(JSON.stringify(values));
 }finally{await fsp.rm(root,{recursive:true,force:true})}})();`)
})

test('file callback throws fail the native process and exit can abandon queued opens safely',()=>{
 const thrown=spawnSync(binary,['resolve-evaluate',`return import('node:fs').then(fs=>fs.stat('/proc/version',()=>{throw new Error('file callback control');}));`],{encoding:'utf8',timeout:10000})
 assert.ifError(thrown.error);assert.equal(thrown.status,1,thrown.stderr);assert.match(thrown.stderr,/file callback control/)
 const exited=spawnSync(binary,['resolve-evaluate',`return import('node:fs/promises').then(fs=>{for(let i=0;i<128;i++)fs.open('/proc/version','r').then(()=>{throw new Error('late file callback');});process.exit(29);});`],{encoding:'utf8',timeout:10000})
 assert.ifError(exited.error);assert.equal(exited.status,29,exited.stderr);assert.equal(exited.stdout,'');assert.doesNotMatch(exited.stderr,/late file callback/)
})

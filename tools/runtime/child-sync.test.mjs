import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source){
 const options={timeout:15000,maxBuffer:16*1024*1024}
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
 const actual=spawnSync(binary,['evaluate',source],options)
 assert.ifError(expected.error);assert.equal(expected.status,0,expected.stderr.toString())
 assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr.toString()+' (signal='+actual.signal+')')
 const wanted=JSON.parse(expected.stdout.toString()),got=JSON.parse(actual.stdout.toString().split('\n')[0])
 if(Array.isArray(wanted)){assert.equal(got.length,wanted.length);for(let i=0;i<wanted.length;i++)assert.deepEqual(got[i],wanted[i],`case ${i}`)}else assert.deepEqual(got,wanted)
 assert.deepEqual(actual.stderr,expected.stderr)
 return actual.stderr
}
const describe=`const bytes=value=>value===null?null:Buffer.isBuffer(value)?{hex:value.toString('hex')}:value;
 const describe=result=>({status:result.status,signal:result.signal,pid:result.pid>0,stdout:bytes(result.stdout),stderr:bytes(result.stderr),output:result.output?.map(bytes)??null,error:result.error?{name:result.error.name,code:result.error.code,errno:result.error.errno,path:result.error.path,syscall:result.error.syscall,spawnargs:result.error.spawnargs}:undefined});`

test('synchronous processes preserve arbitrary bytes, real input, encodings, cwd, environment and argv0',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:fs'),import('node:os'),import('node:path'),import('node:url')]).then(([cp,fs,os,path,url])=>{${describe}
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-sync-control-'));try{
 const input=Buffer.from([0,255,65,226,130,172,10]);const values=[];
 for(const value of [input,new Uint16Array([0x4241,0xff00]),new DataView(input.buffer,input.byteOffset,input.byteLength),'text 雪'])values.push(describe(cp.spawnSync('/bin/cat',[],{input:value})));
 for(const encoding of ['utf8','latin1','hex','base64','buffer',null])values.push(describe(cp.spawnSync('/bin/cat',{input,encoding})));
 const result=cp.spawnSync('/bin/sh',['-c','printf "%s\\n%s\\n%s" "$CONTROL" "$PWD" "$0"'],{cwd:url.pathToFileURL(root),env:{CONTROL:'雪'},argv0:'actual argv0',encoding:'utf8'});values.push([result.status,result.stdout==='雪\\n'+root+'\\nactual argv0',result.stderr]);
 console.log(JSON.stringify(values));}finally{fs.rmSync(root,{recursive:true,force:true})}});`)
})

test('sync stdio captures extra pipes and preserves ownership and offsets of inherited descriptors',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:fs'),import('node:os'),import('node:path')]).then(([cp,fs,os,path])=>{${describe}
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-sync-fd-'));try{
 const file=path.join(root,'output'),fd=fs.openSync(file,'w');let result;try{result=cp.spawnSync('/bin/sh',['-c','printf parent-fd;printf extra >&3;printf stderr >&2'],{stdio:['ignore',fd,'pipe','pipe']});fs.writeSync(fd,Buffer.from('tail'));}finally{fs.closeSync(fd)}
 console.log(JSON.stringify([describe(result),fs.readFileSync(file,'utf8'),describe(cp.spawnSync('/bin/true',{stdio:'ignore'})),describe(cp.spawnSync('/bin/sh',['-c','printf inherited >&2'],{stdio:['ignore','ignore','inherit']}))]));
 }finally{fs.rmSync(root,{recursive:true,force:true})}});`)
})

test('spawnSync reports actual launch failures, exit status, signals and pipe write errors',()=>{
 compare(`return import('node:child_process').then(cp=>{${describe}
 const output=[cp.spawnSync('/dsh-sync-missing',['one','two']),cp.spawnSync('/bin/sh',['-c','printf out;printf err >&2;exit 7']),cp.spawnSync('/bin/sh',['-c','kill -TERM $$']),cp.spawnSync('/bin/true',{input:Buffer.alloc(8*1024*1024),maxBuffer:Infinity})].map(describe);console.log(JSON.stringify(output));});`)
})

test('synchronous timeout records the actual kill signal and waits for a child that handles it',()=>{
 compare(`return import('node:child_process').then(cp=>{${describe}
 const output=[];for(const killSignal of ['SIGTERM','SIGKILL'])output.push(describe(cp.spawnSync('/bin/sh',['-c','printf before-timeout;exec /bin/sleep 2'],{timeout:40,killSignal})));
 output.push(describe(cp.spawnSync('/bin/sh',['-c','trap "" TERM;printf ignored;sleep 0.1;exit 7'],{timeout:40})));console.log(JSON.stringify(output));});`)
})

test('sync capture handles large duplex I/O, maxBuffer overflow and surviving descendants',()=>{
 compare(`return import('node:child_process').then(cp=>{${describe}
 const input=Buffer.alloc(2*1024*1024+7);for(let i=0;i<input.length;i++)input[i]=i%251;const transfer=cp.spawnSync('/bin/cat',{input,maxBuffer:Infinity});if(!transfer.stdout.equals(input))throw new Error('sync bytes changed');
 const limited=cp.spawnSync('/bin/sh',['-c','printf 12345678901234567890;exec /bin/sleep 2'],{maxBuffer:10});
 const late=cp.spawnSync('/bin/sh',['-c','(sleep 0.03;printf late)&printf early']);
 const descendantTimeout=cp.spawnSync('/bin/sh',['-c','(sleep 0.12;printf late)&printf early'],{timeout:40});
 console.log(JSON.stringify([{status:transfer.status,length:transfer.stdout.length},describe(limited),describe(late),describe(descendantTimeout)]));});`)
})

test('execFileSync and execSync return bytes or decoded text and throw with real captured result fields',()=>{
 compare(`return import('node:child_process').then(cp=>{${describe}
 const capture=call=>{try{return ['ok',bytes(call())]}catch(error){return {name:error.name,message:error.message,code:error.code,...describe(error)}}};
 const output=[capture(()=>cp.execFileSync('/bin/cat',{input:Buffer.from([0,255,65])})),capture(()=>cp.execFileSync('/bin/sh',['-c','printf text;printf stderr >&2'],{encoding:'utf8',stdio:'pipe'})),capture(()=>cp.execSync('printf shell;printf err >&2',{encoding:'utf8',stdio:'pipe'})),capture(()=>cp.execSync('printf stdout;printf stderr >&2;exit 4',{stdio:'pipe'})),capture(()=>cp.execFileSync('/dsh-sync-missing',['one'],{stdio:'pipe'})),capture(()=>cp.execSync('exec /bin/sleep 2',{timeout:30,stdio:'pipe'}))];console.log(JSON.stringify(output));});`)
})

test('sync execution actually blocks JavaScript callbacks without pumping the shared libuv loop',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:fs/promises')]).then(async([cp,fs])=>{
 const events=[];setTimeout(()=>events.push('timer'),0);const file=fs.readFile('/etc/hosts').then(()=>events.push('file'));Promise.resolve().then(()=>events.push('microtask'));
 const child=cp.spawn('/bin/sleep',['0.01'],{stdio:'ignore'});const closed=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(status,signal)=>{events.push('child');resolve([status,signal])})});
 cp.execFileSync('/bin/sleep',['0.03']);const before=[...events];await file;const outcome=await closed;await new Promise(resolve=>setTimeout(resolve,10));console.log(JSON.stringify({before,completed:[...events].sort(),outcome}));});`)
})

test('sync child validation rejects bad arguments and IPC while valid defaults remain compatible',()=>{
 compare(`return import('node:child_process').then(cp=>{const capture=call=>{try{const r=call();return ['ok',r.status,r.signal]}catch(error){return [error.name,error.code]}};
 const options=[{timeout:-1},{timeout:'1'},{timeout:1.5},{maxBuffer:-1},{maxBuffer:'1'},{killSignal:'SIG_UNKNOWN'},{killSignal:{}},{shell:1},{input:1},{input:new ArrayBuffer(2)},{stdio:['pipe','pipe','ipc']},{cwd:'bad\\0path'},{argv0:'bad\\0argv'},null,{signal:{}},{input:0},{maxBuffer:null},{maxBuffer:0}];
 console.log(JSON.stringify(options.map(options=>capture(()=>cp.spawnSync('/bin/true',[],options)))));});`)
})

test('execFileSync default stderr forwarding retains genuine binary bytes',()=>{
 const command=String.raw`printf '\377\000A' >&2;printf ok`
 const stderr=compare(`return import('node:child_process').then(cp=>{const result=cp.execFileSync('/bin/sh',['-c',${JSON.stringify(command)}]);console.log(JSON.stringify(result.toString()));});`)
 assert.equal(stderr.toString('hex'),'ff0041')
})

test('repeated sync success, failure and timeout close real descriptors and reap their children',()=>{
 compare(`return Promise.all([import('node:child_process'),import('node:fs')]).then(([cp,fs])=>{
 const run=()=>{cp.spawnSync('/bin/cat',{input:'owned input'});cp.spawnSync('/dsh-sync-missing');cp.spawnSync('/bin/sleep',['0.02'],{timeout:1});};run();
 const before=fs.readdirSync('/proc/self/fd').length;for(let i=0;i<20;i++)run();const after=fs.readdirSync('/proc/self/fd').length;
 if(after!==before)throw new Error('sync descriptor leak: '+before+' -> '+after);
 const children=fs.readFileSync('/proc/self/task/'+process.pid+'/children','utf8').trim();if(children)throw new Error('sync child was not reaped');
 console.log(JSON.stringify({stableDescriptors:true,reaped:true,signalIgnored:process.kill(process.pid,'SIGPIPE')}));});`)
})

test('sync and async child credentials use real libuv UID/GID options with Node validation',()=>{
 const identity={uid:process.getuid(),gid:process.getgid()}
 compare(`return import('node:child_process').then(async cp=>{
 const options=${JSON.stringify(identity)};const sync=cp.spawnSync('/usr/bin/id',['-u'],{...options,encoding:'utf8'});
 const child=cp.spawn('/usr/bin/id',['-g'],options);let output='';child.stdout.on('data',chunk=>output+=chunk);const outcome=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(status,signal)=>resolve([status,signal]))});
 const capture=call=>{try{call();return 'unexpected success'}catch(error){return [error.name,error.code]}};
 const errors=[];for(const key of ['uid','gid'])for(const value of ['1000',1.5,2147483648,-2147483649])for(const method of ['spawn','spawnSync'])errors.push(capture(()=>cp[method]('/bin/true',[],{[key]:value})));
 console.log(JSON.stringify({sync:[sync.status,sync.stdout===String(options.uid)+'\\n'],async:[outcome,output===String(options.gid)+'\\n'],errors}));});`)
})

test('process.kill delivers real named signals and reports actual errno without silently probing on bad names',()=>{
 compare(`return import('node:child_process').then(async cp=>{
 const capture=call=>{try{return ['ok',call()]}catch(error){return {name:error.name,code:error.code,errno:error.errno,syscall:error.syscall}}};
 const checks=[capture(()=>process.kill(process.pid,0)),capture(()=>process.kill(String(process.pid),0)),capture(()=>process.kill(process.pid,'SIGPIPE')),capture(()=>process.kill(process.pid,'SIG_UNKNOWN')),capture(()=>process.kill(process.pid,'sigpipe')),capture(()=>process.kill(process.pid,'15')),capture(()=>process.kill(process.pid,999)),capture(()=>process.kill(2147483647,0)),capture(()=>process.kill(1.5,0))];
 const child=cp.spawn('/bin/sleep',['2']);child.on('error',error=>{throw error});const closed=new Promise(resolve=>child.on('close',(status,signal)=>resolve([status,signal])));checks.push(process.kill(child.pid,'SIGUSR1'),await closed);console.log(JSON.stringify(checks));});`)
})

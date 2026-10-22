((host, streams, EventEmitter, Buffer, process) => {
  const {Readable, Writable, Duplex} = streams;
  const invalid = (name, value) => Object.assign(new TypeError(`Invalid ${name}: ${String(value)}`), {code:'ERR_INVALID_ARG_TYPE'});
  const text = (value, name) => {
    if (typeof value !== 'string') throw invalid(name, value);
    if (value.includes('\0')) throw Object.assign(new TypeError(`${name} must not contain null bytes`), {code:'ERR_INVALID_ARG_VALUE'});
    return value;
  };
  const signals = host.signals();
  const signalNumber = value => {
    if (value === 0 || (typeof value === 'number' && Object.values(signals).includes(value))) return value;
    if (typeof value === 'string' && Object.hasOwn(signals,value.toUpperCase())) return signals[value.toUpperCase()];
    throw Object.assign(new TypeError(`Unknown signal: ${String(value)}`), {code:'ERR_UNKNOWN_SIGNAL'});
  };
  const unsupported = name => { throw Object.assign(new Error(`child_process ${name} is not implemented`), {code:'ERR_NOT_IMPLEMENTED'}); };
  function optionsFor(file, args, options) {
    text(file,'file');
    if (!file.length) throw Object.assign(new TypeError('file must not be empty'), {code:'ERR_INVALID_ARG_VALUE'});
    if (!Array.isArray(args)) throw invalid('args',args);
    args = args.map((value,index)=>text(String(value),`args[${index}]`));
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw invalid('options',options);
    for (const name of ['uid','gid']) if (options[name] != null) {
      if(typeof options[name]!=='number')throw invalid(name,options[name]);
      if(!Number.isInteger(options[name])||options[name]<-2147483648||options[name]>2147483647)throw Object.assign(new RangeError('Invalid '+name),{code:'ERR_OUT_OF_RANGE'});
    }
    if (options.detached !== undefined && typeof options.detached !== 'boolean') throw invalid('detached',options.detached);
    if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw invalid('signal',options.signal);
    if (options.timeout !== undefined && (!Number.isInteger(options.timeout) || options.timeout < 0)) throw Object.assign(new RangeError('Invalid timeout'),{code:'ERR_OUT_OF_RANGE'});
    const killSignal = signalNumber(options.killSignal ?? 'SIGTERM');
    let cwd = options.cwd;
    if (cwd instanceof URL) cwd = host.urlToPath(cwd.href);
    if (cwd !== undefined) cwd = text(cwd,'cwd');
    let env = null;
    if (options.env !== undefined && options.env !== null) {
      if (typeof options.env !== 'object') throw invalid('env',options.env);
      env = Object.entries(options.env).filter(([,value])=>value !== undefined).map(([key,value])=>text(key,'env key')+'='+text(String(value),'env value'));
    }
    let stdio = options.stdio ?? 'pipe';
    if (typeof stdio === 'string') stdio = [stdio,stdio,stdio];
    if (!Array.isArray(stdio)) throw invalid('stdio',stdio);
    stdio = Array.from({length:Math.max(3,stdio.length)},(_,index)=>{
      let value = stdio[index];
      if (value === undefined || value === null) value = index < 3 ? 'pipe' : 'ignore';
      if (value === 'pipe' || value === 'overlapped') return -1;
      if (value === 'ignore') return -2;
      if (value === 'inherit') return index;
      if (value && typeof value === 'object' && Number.isInteger(value.fd)) value = value.fd;
      if (Number.isInteger(value) && value >= 0) return value;
      if (value === 'ipc') unsupported('IPC channel');
      throw Object.assign(new TypeError('Invalid stdio value'),{code:'ERR_INVALID_ARG_VALUE'});
    });
    const argv0 = options.argv0 === undefined ? file : text(options.argv0,'argv0');
    return {file,args:[argv0,...args],cwd,env,stdio,detached:options.detached===true,uid:options.uid,gid:options.gid,killSignal,signal:options.signal,timeout:options.timeout??0};
  }
  class ChildProcess extends EventEmitter {
    constructor() {
      super();
      this.pid=undefined; this.stdin=null; this.stdout=null; this.stderr=null; this.stdio=[];
      this.connected=false;
      this.killed=false; this.exitCode=null; this.signalCode=null; this._id=0; this._exited=false; this._closed=false;
    }
    spawn(options) {
      const spec=optionsFor(options.file,options.args?.slice(1)??[],options);
      spec.args=options.args??spec.args;
      return this._start(spec);
    }
    _start(spec) {
      this.spawnfile=spec.file;this.spawnargs=spec.args.slice();
      let processClosed=false;
      const maybeClose=()=>{
        if(this._closed || !processClosed || this.stdio.some(pipe=>pipe&&!pipe.closed))return;
        this._closed=true;
        if(this._timer)clearTimeout(this._timer);
        this._abortHandle?.[Symbol.dispose]();
        this.emit('close',this.exitCode,this.signalCode);
      };
      const onNative=(event,index,value,extra)=>{
        const pipe=this.stdio[index];
        if(event==='data') { if(pipe&&!pipe.push(Buffer.from(value)))host.childRead(this._id,index,false); }
        else if(event==='end') { if(pipe)pipe.push(null); }
        else if(event==='pipeError') { if(pipe)pipe.destroy(value); }
        else if(event==='exit') {
          this._exited=true;this.exitCode=value;this.signalCode=extra;
          this.stdin?.destroy();
          this.emit('exit',value,extra);
          process.nextTick(()=>{for(const output of this.stdio.slice(1))if(output?.readable)output.resume();});
        } else if(event==='processClose') { processClosed=true;maybeClose(); }
      };
      const result=host.childSpawn(spec.file,spec.args,spec.cwd??null,spec.env,spec.stdio,spec.detached,onNative,spec.uid,spec.gid);
      this._id=result.id;this.pid=result.pid;
      for(let index=0;index<spec.stdio.length;index++){
        if(spec.stdio[index]!==-1){this.stdio.push(null);continue;}
        const readable=index!==0,writable=index!==1&&index!==2;
        const handlers={
          read:()=>host.childRead(this._id,index,true),
          write:(chunk,encoding,callback)=>host.childWrite(this._id,index,chunk,callback),
          final:callback=>host.childEnd(this._id,index,callback),
          destroy:(error,callback)=>{host.childClose(this._id,index);callback(error);},
        };
        const pipe=readable&&writable?new Duplex(handlers):readable?new Readable(handlers):new Writable(handlers);
        pipe.ref=()=>{host.childRef(this._id,index,true);return pipe;};
        pipe.unref=()=>{host.childRef(this._id,index,false);return pipe;};
        pipe.once('close',maybeClose);
        if(readable)pipe.once('end',()=>pipe.destroy());
        else pipe.once('finish',()=>pipe.destroy());
        this.stdio.push(pipe);
      }
      [this.stdin,this.stdout,this.stderr]=this.stdio;
      if(result.error){
        this.exitCode=result.error.errno;this._exited=true;
        Object.assign(result.error,{path:spec.file,syscall:'spawn '+spec.file,spawnargs:spec.args.slice(1)});
        result.error.message='spawn '+spec.file+' '+result.error.code;
        process.nextTick(()=>{for(const pipe of this.stdio)pipe?.destroy();this.emit('error',result.error);processClosed=true;maybeClose();});
      }else{
        process.nextTick(()=>this.emit('spawn'));
        if(spec.timeout)this._timer=setTimeout(()=>this.kill(spec.killSignal),spec.timeout);
        if(spec.signal){
          this._abort=()=>{if(this.kill(spec.killSignal))this.emit('error',Object.assign(new Error('The operation was aborted'),{name:'AbortError',code:'ABORT_ERR',cause:spec.signal.reason}));};
          this._abortHandle=globalThis[Symbol.for('dsh.add-abort-listener')](spec.signal,this._abort);
        }
      }
      return result.error?.errno??0;
    }
    kill(signal='SIGTERM') {
      const number=signalNumber(signal);
      if(this._exited || !this._id)return false;
      const error=host.childKill(this._id,number);
      if(error===null){this.killed=true;return true;}
      error.message='kill '+error.code;error.syscall='kill';
      if(error.code==='EINVAL'||error.code==='ENOSYS')throw error;
      if(error.code!=='ESRCH')this.emit('error',error);
      return false;
    }
    ref(){if(this._id)host.childRef(this._id,-1,true);}
    unref(){if(this._id)host.childRef(this._id,-1,false);}
    [Symbol.dispose](){if(!this.killed)this.kill();}
  }
  function spawn(file,args=[],options={}){
    if(!Array.isArray(args)){options=args??{};args=[];}
    if(options.shell){
      const shell=typeof options.shell==='string'?text(options.shell,'shell'):'/bin/sh';
      args=['-c',[file,...args].join(' ')];file=shell;
    }
    const child=new ChildProcess();
    child._start(optionsFor(file,args,options));
    return child;
  }
  function execFile(file,args=[],options={},callback){
    if(typeof args==='function'){callback=args;args=[];options={};}
    else if(!Array.isArray(args)){callback=typeof options==='function'?options:callback;options=args??{};args=[];}
    else if(typeof options==='function'){callback=options;options={};}
    if(callback!==undefined&&typeof callback!=='function')throw invalid('callback',callback);
    options=options??{};
    const maxBuffer=options.maxBuffer??1024*1024;
    if(typeof maxBuffer!=='number'||!(maxBuffer>=0))throw Object.assign(new RangeError('Invalid maxBuffer'),{code:'ERR_OUT_OF_RANGE'});
    const child=spawn(file,args,{...options,stdio:'pipe'});
    const encoding=options.encoding===null||options.encoding==='buffer'?null:options.encoding??'utf8';
    const chunks=[[],[]],sizes=[0,0];let failure;
    for(const [index,pipe]of [child.stdout,child.stderr].entries())pipe.on('data',chunk=>{
      const available=Math.max(0,maxBuffer-sizes[index]);
      chunks[index].push(chunk.length>available?chunk.subarray(0,available):chunk);
      sizes[index]+=chunk.length;
      if(sizes[index]>maxBuffer&&!failure){failure=Object.assign(new RangeError((index?'stderr':'stdout')+' maxBuffer length exceeded'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'});child.kill(options.killSignal??'SIGTERM');}
    });
    child.on('error',error=>{failure??=error;});
    child.once('close',(code,signal)=>{
      const output=chunks.map(parts=>{const bytes=Buffer.concat(parts);return encoding?bytes.toString(encoding):bytes;});
      const cmd=[file,...args].join(' ');
      if(!failure&&(code!==0||signal))failure=Object.assign(new Error('Command failed: '+cmd+'\n'+output[1]),{code,killed:child.killed,signal});
      if(failure)failure.cmd=cmd;
      if(callback)callback(failure??null,...output);
    });
    return child;
  }
  function exec(command,options,callback){
    text(command,'command');
    if(typeof options==='function'){callback=options;options={};}
    options=options??{};
    return execFile(typeof options.shell==='string'?options.shell:'/bin/sh',['-c',command],{...options,shell:false},callback);
  }
  for(const fn of [execFile,exec])fn[Symbol.for('nodejs.util.promisify.custom')]=(...args)=>{
    let child;
    const promise=new Promise((resolve,reject)=>{child=fn(...args,(error,stdout,stderr)=>{if(error){error.stdout=stdout;error.stderr=stderr;reject(error);}else resolve({stdout,stderr});});});
    promise.child=child;return promise;
  };
  function spawnSync(file,args=[],options={}) {
    if(!Array.isArray(args)){options=args??{};args=[];}
    if(options===null||typeof options!=='object'||Array.isArray(options))throw invalid('options',options);
    options={...options};
    const timeout=options.timeout??0,maxBuffer=options.maxBuffer===undefined?1024*1024:options.maxBuffer===null?0:options.maxBuffer;
    if(typeof timeout!=='number')throw invalid('timeout',timeout);
    if(!Number.isSafeInteger(timeout)||timeout<0)throw Object.assign(new RangeError('Invalid timeout'),{code:'ERR_OUT_OF_RANGE'});
    if(typeof maxBuffer!=='number')throw invalid('options.maxBuffer',maxBuffer);
    if(!(maxBuffer>=0))throw Object.assign(new RangeError('Invalid maxBuffer'),{code:'ERR_OUT_OF_RANGE'});
    if(options.killSignal!=null&&typeof options.killSignal!=='string'&&typeof options.killSignal!=='number')throw invalid('options.killSignal',options.killSignal);
    if(options.shell!==undefined&&typeof options.shell!=='boolean'&&typeof options.shell!=='string')throw invalid('options.shell',options.shell);
    let stdio=options.stdio||'pipe';
    if(Array.isArray(stdio)){
      if(stdio.includes('ipc'))throw Object.assign(new Error('IPC cannot be used synchronously'),{code:'ERR_IPC_SYNC_FORK'});
      stdio=stdio.map(value=>typeof value==='number'&&value<0?'pipe':value);
    }
    const spec=optionsFor(file,args,{...options,stdio,timeout,signal:undefined});
    if(options.shell){
      const shell=typeof options.shell==='string'?text(options.shell,'shell'):'/bin/sh';
      spec.args=[options.argv0??shell,'-c',[file,...spec.args.slice(1)].join(' ')];spec.file=shell;
    }
    let input=null;
    if(options.input){
      if(typeof options.input==='string')input=Buffer.from(options.input,options.encoding);
      else if(ArrayBuffer.isView(options.input))input=Buffer.from(options.input.buffer,options.input.byteOffset,options.input.byteLength);
      else throw invalid('options.input',options.input);
    }
    const result=host.childSpawnSync(spec.file,spec.args,spec.cwd??null,spec.env,spec.stdio,spec.detached,input,timeout,maxBuffer,spec.killSignal,spec.uid,spec.gid);
    if(result.output)result.output=result.output.map(value=>{
      if(value===null)return null;
      const buffer=Buffer.from(value);
      return typeof options.encoding==='string'&&options.encoding!=='buffer'?buffer.toString(options.encoding):buffer;
    });
    result.stdout=result.output?.[1];result.stderr=result.output?.[2];
    if(result.error)Object.assign(result.error,{message:'spawnSync '+spec.file+' '+result.error.code,path:spec.file,syscall:'spawnSync '+spec.file,spawnargs:spec.args.slice(1)});
    return result;
  }
  function syncResult(result,command,inheritStderr){
    if(inheritStderr&&result.stderr?.length)host.childSyncStderr(typeof result.stderr==='string'?Buffer.from(result.stderr):result.stderr);
    if(result.error)throw Object.assign(result.error,result);
    if(result.status!==0)throw Object.assign(new Error('Command failed: '+command+(result.stderr?.length?'\n'+result.stderr.toString():'')),result);
    return result.stdout;
  }
  function execFileSync(file,args=[],options={}){
    if(!Array.isArray(args)){options=args??{};args=[];}
    options=options??{};
    return syncResult(spawnSync(file,args,options),[options.argv0??file,...args].join(' '),!options.stdio);
  }
  function execSync(command,options={}){
    text(command,'command');options=options??{};
    return syncResult(spawnSync(command,[],{...options,shell:typeof options.shell==='string'?options.shell:true}),command,!options.stdio);
  }
  return {ChildProcess,spawn,execFile,exec,spawnSync,execFileSync,execSync};
})

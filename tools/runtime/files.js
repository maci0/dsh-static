// Descriptor and Stats semantics follow Node 26.12.0 lib/internal/fs/{promises,utils}.js; vendor/node/LICENSE.
((host, fs, Buffer, EventEmitter) => {
  'use strict';
  const constants = fs.constants;
  const invalid = (name, value) => Object.assign(new TypeError(`Invalid ${name}: ${String(value)}`), {code:'ERR_INVALID_ARG_TYPE'});
  const range = name => Object.assign(new RangeError(`${name} is out of range`), {code:'ERR_OUT_OF_RANGE'});
  const int = (value, name, min=0, max=2147483647) => {
    if (typeof value !== 'number') throw invalid(name,value);
    if (!Number.isInteger(value) || value<min || value>max) throw range(name);
    return value;
  };
  const pathOf = value => {
    if (value instanceof URL) value = host.urlToPath(value.href);
    else if (value instanceof Uint8Array) {
      if(value.includes(0))throw Object.assign(new TypeError('path must not contain null bytes'),{code:'ERR_INVALID_ARG_VALUE'});
      return Buffer.from(value);
    }
    if (typeof value !== 'string') throw invalid('path',value);
    if (value.includes('\0')) throw Object.assign(new TypeError('path must not contain null bytes'),{code:'ERR_INVALID_ARG_VALUE'});
    return value;
  };
  function modeOf(value,fallback) {
    value??=fallback;
    if (typeof value==='string') {
      if (!/^[0-7]+$/.test(value)) throw Object.assign(new TypeError('Invalid mode'),{code:'ERR_INVALID_ARG_VALUE'});
      value=parseInt(value,8);
    }
    return int(value,'mode',0,4294967295);
  }
  function flagsOf(value) {
    if (value==null) return constants.O_RDONLY;
    if (typeof value==='number') return int(value,'flags',-2147483648,2147483647);
    const c=constants;
    const flags={r:c.O_RDONLY,'r+':c.O_RDWR,rs:c.O_RDONLY|c.O_SYNC,sr:c.O_RDONLY|c.O_SYNC,
      'rs+':c.O_RDWR|c.O_SYNC,'sr+':c.O_RDWR|c.O_SYNC,
      w:c.O_TRUNC|c.O_CREAT|c.O_WRONLY,'w+':c.O_TRUNC|c.O_CREAT|c.O_RDWR,
      wx:c.O_TRUNC|c.O_CREAT|c.O_WRONLY|c.O_EXCL,xw:c.O_TRUNC|c.O_CREAT|c.O_WRONLY|c.O_EXCL,
      'wx+':c.O_TRUNC|c.O_CREAT|c.O_RDWR|c.O_EXCL,'xw+':c.O_TRUNC|c.O_CREAT|c.O_RDWR|c.O_EXCL,
      a:c.O_APPEND|c.O_CREAT|c.O_WRONLY,'a+':c.O_APPEND|c.O_CREAT|c.O_RDWR,
      ax:c.O_APPEND|c.O_CREAT|c.O_WRONLY|c.O_EXCL,xa:c.O_APPEND|c.O_CREAT|c.O_WRONLY|c.O_EXCL,
      'ax+':c.O_APPEND|c.O_CREAT|c.O_RDWR|c.O_EXCL,'xa+':c.O_APPEND|c.O_CREAT|c.O_RDWR|c.O_EXCL,
      as:c.O_APPEND|c.O_CREAT|c.O_WRONLY|c.O_SYNC,sa:c.O_APPEND|c.O_CREAT|c.O_WRONLY|c.O_SYNC,
      'as+':c.O_APPEND|c.O_CREAT|c.O_RDWR|c.O_SYNC,'sa+':c.O_APPEND|c.O_CREAT|c.O_RDWR|c.O_SYNC};
    if (typeof value==='string' && Object.hasOwn(flags,value)) return flags[value];
    throw Object.assign(new TypeError('Invalid flags'),{code:'ERR_INVALID_ARG_VALUE'});
  }
  const request = (op,target,value=null,position=null) => new Promise((resolve,reject) => {
    host.fileRequest(op,target,value,position,(error,result)=>error?reject(error):resolve(result));
  });
  const sync = (op,target,value=null,position=null) => host.fileRequest(op,target,value,position,null);
  const names=['dev','mode','nlink','uid','gid','rdev','blksize','ino','size','blocks'];
  const times=['atime','mtime','ctime','birthtime'];
  class StatsBase {
    isFile(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFREG;}
    isDirectory(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFDIR;}
    isSymbolicLink(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFLNK;}
    isBlockDevice(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFBLK;}
    isCharacterDevice(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFCHR;}
    isFIFO(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFIFO;}
    isSocket(){return (Number(this.mode)&constants.S_IFMT)===constants.S_IFSOCK;}
  }
  class Stats extends StatsBase {
    constructor(...values){super();names.forEach((name,i)=>this[name]=values[i]);times.forEach((name,i)=>this[name+'Ms']=values[10+i*2]*1000+values[11+i*2]/1e6);}
  }
  class BigIntStats extends StatsBase {
    constructor(...values){super();names.forEach((name,i)=>this[name]=values[i]);const nanos=times.map((_,i)=>values[10+i*2]*1000000000n+values[11+i*2]);times.forEach((name,i)=>this[name+'Ms']=nanos[i]/1000000n);times.forEach((name,i)=>this[name+'Ns']=nanos[i]);}
  }
  for (const proto of [Stats.prototype,BigIntStats.prototype]) for(const name of times) {
    Object.defineProperty(proto,name,{enumerable:true,configurable:true,
      get(){const value=new Date(Math.round(Number(this[name+'Ms'])));Object.defineProperty(this,name,{value,writable:true,configurable:true,enumerable:true});return value;},
      set(value){Object.defineProperty(this,name,{value,writable:true,configurable:true,enumerable:true});},
    });
  }
  const stats = values => typeof values[0]==='bigint' ? new BigIntStats(...values) : new Stats(...values);
  const statOptions = options => {
    if (options===undefined) return false;
    if (!options || typeof options!=='object') throw invalid('options',options);
    return options.bigint===true;
  };
  const statSync = (op,path,options) => {
    const big=statOptions(options);
    try{return stats(sync(op,pathOf(path),big));}catch(error){if(options?.throwIfNoEntry===false&&(error.code==='ENOENT'||error.code==='ENOTDIR'))return;throw error;}
  };
  const bytes = value => {
    if (!ArrayBuffer.isView(value)) throw invalid('buffer',value);
    return new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
  };
  function readArgs(buffer,offset,length,position) {
    if (!ArrayBuffer.isView(buffer)) {
      if (buffer!==undefined && buffer!==null && typeof buffer!=='object') throw invalid('options',buffer);
      ({buffer=Buffer.alloc(16384),offset=0,length=buffer.byteLength-offset,position=null}=buffer??{});
    }
    if (offset!==null && typeof offset==='object') ({offset=0,length=buffer.byteLength-offset,position=null}=offset);
    offset=offset==null?0:int(offset,'offset');
    length=(length??(buffer.byteLength-offset))|0;
    position=position==null?-1:position;
    if(typeof position==='bigint'){if(position < -1n || position > 9223372036854775807n)throw range('position');}
    else int(position,'position',-1,Number.MAX_SAFE_INTEGER);
    const view=bytes(buffer);
    if(length!==0 && view.length===0)throw Object.assign(new TypeError('buffer is empty'),{code:'ERR_INVALID_ARG_VALUE'});
    if(length<0 || offset>view.length || length>view.length-offset)throw range('length');
    return {buffer,view,offset,length,position};
  }
  function writeArgs(buffer,offset,length,position) {
    const original=buffer;
    if(typeof buffer==='string') return {buffer:original,view:Buffer.from(buffer,typeof length==='string'?length:'utf8'),position:typeof offset==='number'?offset:-1};
    const view=bytes(buffer);
    if(view.length===0)return {buffer:original,view,position:-1};
    if(typeof offset==='object')({offset=0,length=view.length-offset,position=null}=offset??{});
    offset=offset==null?0:int(offset,'offset');
    length=typeof length==='number'?int(length,'length'):view.length-offset;
    if(offset>view.length || length>view.length-offset)throw range('length');
    position=typeof position==='number'?int(position,'position',-1,Number.MAX_SAFE_INTEGER):-1;
    return {buffer:original,view:view.subarray(offset,offset+length),position};
  }
  function fileOptions(options) {
    if(typeof options==='string')options={encoding:options};
    if(options==null || typeof options==='function')options={};
    if(typeof options!=='object')throw invalid('options',options);
    if(options.encoding && options.encoding!=='buffer' && !Buffer.isEncoding(options.encoding))
      throw Object.assign(new TypeError('Unknown encoding: '+options.encoding),{code:'ERR_INVALID_ARG_VALUE'});
    if(options.signal!==undefined && (options.signal===null || typeof options.signal!=='object' || !('aborted' in options.signal)))throw invalid('options.signal',options.signal);
    return options;
  }
  function readOptions(options) {
    options=fileOptions(options);
    if(options.buffer!==undefined)throw Object.assign(new Error('readFile user buffers are not implemented'),{code:'ERR_NOT_IMPLEMENTED'});
    return options;
  }
  function writeOptions(options) {
    options=fileOptions(options);modeOf(options.mode,0o666);
    if(options.flush!==undefined && options.flush!==null && typeof options.flush!=='boolean')throw invalid('options.flush',options.flush);
    return options;
  }
  function writeData(data,options) {
    if(typeof data==='string')return Buffer.from(data,options.encoding||'utf8');
    if(ArrayBuffer.isView(data))return data;
    if(data!==null&&typeof data==='object'&&(typeof data[Symbol.iterator]==='function'||typeof data[Symbol.asyncIterator]==='function'))return data;
    throw invalid('data',data);
  }
  const abort = signal => {
    if(signal?.aborted)throw Object.assign(new Error('The operation was aborted',{cause:signal.reason}),{name:'AbortError',code:'ABORT_ERR'});
  };
  function statSignal(options) {
    const signal=options?.signal;
    if(signal!==undefined&&(signal===null||typeof signal!=='object'||!('aborted' in signal)))throw invalid('options.signal',signal);
    abort(signal);return signal;
  }
  async function raceWithSignal(operation,signal) {
    if(signal===undefined)return operation;
    let cancel;const cancelled=new Promise((_,reject)=>{cancel=reject;});
    const listener=EventEmitter.addAbortListener(signal,()=>{try{abort(signal);}catch(error){cancel(error);}});
    try{return await Promise.race([operation,cancelled]);}finally{listener[Symbol.dispose]();}
  }
  function track(state,operation) {
    state.pending.add(operation);
    operation.then(()=>state.pending.delete(operation),()=>state.pending.delete(operation));
    return operation;
  }
  async function readAll(target,options) {
    abort(options.signal);const metadata=stats(await request('fstat',target,false));
    const limit=metadata.isFile()?metadata.size:0;const chunks=[];let total=0;
    for(;;){
      abort(options.signal);const chunk=await request('read',target,limit?Math.min(65536,limit-total):65536,-1);
      if(!chunk.length)break;chunks.push(Buffer.from(chunk));total+=chunk.length;if(limit&&total>=limit)break;
    }
    const result=Buffer.concat(chunks);return options.encoding?result.toString(options.encoding):result;
  }
  async function writeAll(target,data,options) {
    abort(options.signal);
    const write=async value=>{const buffer=typeof value==='string'?Buffer.from(value,options.encoding||'utf8'):bytes(value);let at=0;
      while(at<buffer.length){abort(options.signal);const count=await request('write',target,buffer.subarray(at,at+65536),-1);if(!count)throw Object.assign(new Error('write made no progress'),{code:'EIO',syscall:'write'});at+=count;}};
    if(typeof data!=='string'&&!ArrayBuffer.isView(data))for await(const chunk of data)await write(chunk);
    else await write(data);
  }
  const slots=new WeakMap();
  const stateOf = handle => {const state=slots.get(handle);if(!state)throw invalid('FileHandle',handle);return state;};
  async function use(handle,syscall,fn) {
    const state=stateOf(handle);
    if(state.closed)throw Object.assign(new Error('file closed'),{code:'EBADF',syscall});
    const operation=Promise.resolve().then(()=>fn(state.native));
    return track(state,operation);
  }
  const token={};
  class FileHandle extends EventEmitter {
    constructor(native,key){
      super();if(key!==token)throw new TypeError('Illegal constructor');
      const state={native,pending:new Set(),closed:false,closing:null};slots.set(this,state);
      globalThis[Symbol.for('dsh.clone-markers')].markAsUncloneable(this);
      this.close=()=>{
        if(state.closed)return Promise.resolve();
        if(state.closing)return state.closing;
        state.closing=(async()=>{
          while(state.pending.size)await Promise.allSettled([...state.pending]);
          state.closed=true;
          await request('close',native);
        })();
        this.emit('close');return state.closing;
      };
    }
    get fd(){const state=stateOf(this);return state.closed?-1:host.fileFd(state.native);}
    read(buffer,offset,length,position){return use(this,'read',async native=>{
      const args=readArgs(buffer,offset,length,position);
      const data=args.length===0?new Uint8Array():await request('read',native,args.length,args.position);
      bytes(args.buffer).set(data,args.offset);
      return {__proto__:null,bytesRead:data.length,buffer:args.buffer};
    });}
    write(buffer,offset,length,position){return use(this,'write',async native=>{
      const args=writeArgs(buffer,offset,length,position);
      const count=args.view.length===0?0:await request('write',native,args.view,args.position);
      return {__proto__:null,bytesWritten:count,buffer:args.buffer};
    });}
    readFile(options){return use(this,'readFile',native=>readAll(native,readOptions(options)));}
    writeFile(data,options){return use(this,'writeFile',native=>{options=writeOptions(options);return writeAll(native,writeData(data,options),options);});}
    appendFile(data,options){return this.writeFile(data,options);}
    stat(options){return use(this,'fstat',async native=>{
      const big=statOptions(options),signal=statSignal(options);
      const operation=track(stateOf(this),request('fstat',native,big));
      return stats(await raceWithSignal(operation,signal));
    });}
    sync(){return use(this,'fsync',native=>request('fsync',native));}
    datasync(){return use(this,'fdatasync',native=>request('fdatasync',native));}
    truncate(length=0){return use(this,'ftruncate',native=>request('ftruncate',native,Math.max(0,int(length,'len',-Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER))));}
    chmod(mode){return use(this,'fchmod',native=>request('fchmod',native,modeOf(mode)));}
    async [Symbol.asyncDispose](){await this.close();}
  }
  // Keep unported operations explicit until their descriptor and stream contracts are implemented.
  for(const name of ['chown','utimes','readv','writev','createReadStream','createWriteStream','readableWebStream','readLines','pull','pullSync','writer']) {
    FileHandle.prototype[name]=function(){throw Object.assign(new Error(`FileHandle.${name} is not implemented`),{code:'ERR_NOT_IMPLEMENTED'});};
  }
  fs.Stats=Stats;
  fs.statSync=(path,options)=>statSync('stat',path,options);
  fs.lstatSync=(path,options)=>statSync('lstat',path,options);
  fs.fstatSync=(fd,options)=>stats(sync('fstat',int(fd,'fd'),statOptions(options)));
  fs.openSync=(path,flags,mode)=>sync('open',pathOf(path),flagsOf(flags),modeOf(mode,0o666));
  fs.closeSync=fd=>sync('close',int(fd,'fd'));
  fs.readSync=(fd,buffer,offset,length,position)=>{const a=readArgs(buffer,offset,length,position);const data=a.length===0?new Uint8Array():sync('read',int(fd,'fd'),a.length,a.position);a.view.set(data,a.offset);return data.length;};
  fs.writeSync=(fd,buffer,offset,length,position)=>{const a=writeArgs(buffer,offset,length,position);return a.view.length?sync('write',int(fd,'fd'),a.view,a.position):0;};
  fs.fsyncSync=fd=>sync('fsync',int(fd,'fd'));
  fs.fdatasyncSync=fd=>sync('fdatasync',int(fd,'fd'));
  fs.ftruncateSync=(fd,length=0)=>sync('ftruncate',int(fd,'fd'),Math.max(0,int(length,'len',-Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER)));
  fs.fchmodSync=(fd,mode)=>sync('fchmod',int(fd,'fd'),modeOf(mode));
  fs.renameSync=(oldPath,newPath)=>sync('rename',pathOf(oldPath),pathOf(newPath));
  const validateCallback=cb=>{if(typeof cb!=='function')throw invalid('callback',cb);return cb;};
  const callback=(operation,cb)=>operation.then(value=>queueMicrotask(()=>cb(null,value)),error=>queueMicrotask(()=>cb(error)));
  fs.rename=(oldPath,newPath,cb)=>{
    validateCallback(cb);const source=pathOf(oldPath),destination=pathOf(newPath);
    callback(request('rename',source,destination),error=>cb(error));
  };
  fs.promises.rename=async(oldPath,newPath)=>request('rename',pathOf(oldPath),pathOf(newPath));
  fs.open=(path,flags,mode,cb)=>{
    if(typeof flags==='function'){cb=flags;flags=undefined;}else if(typeof mode==='function'){cb=mode;mode=undefined;}
    validateCallback(cb);const target=pathOf(path),bits=flagsOf(flags),permissions=modeOf(mode,0o666);
    callback(request('open',target,bits,permissions),cb);
  };
  fs.close=(fd,cb=error=>{if(error)throw error;})=>{validateCallback(cb);callback(request('close',int(fd,'fd')),error=>cb(error));};
  fs.read=(fd,...args)=>{
    const cb=validateCallback(args.pop());fd=int(fd,'fd');const a=readArgs(...args);
    const operation=a.length?request('read',fd,a.length,a.position):Promise.resolve(new Uint8Array());
    callback(operation.then(data=>{bytes(a.buffer).set(data,a.offset);return data.length;}),(error,count)=>cb(error,error?0:count,a.buffer));
  };
  fs.write=(fd,...args)=>{
    const cb=validateCallback(args.pop());fd=int(fd,'fd');const a=writeArgs(...args);
    const operation=a.view.length?request('write',fd,a.view,a.position):Promise.resolve(0);
    callback(operation,(error,count)=>cb(error,error?0:count,a.buffer));
  };
  for(const [name,op] of [['stat','stat'],['lstat','lstat'],['fstat','fstat']])fs[name]=(target,options,cb)=>{
    if(typeof options==='function'){cb=options;options=undefined;}validateCallback(cb);
    const value=op==='fstat'?int(target,'fd'):pathOf(target),big=statOptions(options);
    callback(request(op,value,big).then(stats),cb);
  };
  function directoryOptions(options) {
    if(typeof options==='number'||typeof options==='string')options={mode:options};options??={};
    if(typeof options!=='object')throw invalid('options',options);
    if(options.recursive!==undefined && typeof options.recursive!=='boolean')throw invalid('options.recursive',options.recursive);
    return {mode:modeOf(options.mode,0o777),recursive:options.recursive===true};
  }
  function parentPath(path) {
    if(path instanceof Uint8Array){while(path.length>1&&path[path.length-1]===47)path=path.subarray(0,path.length-1);const i=path.lastIndexOf(47);return i<0?'.':i===0?'/':path.subarray(0,i);}
    path=path.replace(/\/+$/,'');const index=path.lastIndexOf('/');return index<0?'.':index===0?'/':path.slice(0,index);
  }
  async function mkdir(path,options) {
    try{await request('mkdir',path,options.mode);return options.recursive?(typeof path==='string'?path:path.toString()):undefined;}
    catch(error){
      if(!options.recursive)throw error;
      if(error.code==='EEXIST'){if((await request('stat',path,false).then(stats)).isDirectory())return;throw error;}
      const parent=parentPath(path);if(error.code!=='ENOENT'||parent===path)throw error;
      const created=await mkdir(parent,options);
      try{await request('mkdir',path,options.mode);}catch(error){if(error.code!=='EEXIST'||!(await request('stat',path,false).then(stats)).isDirectory())throw error;}
      return created??(typeof path==='string'?path:path.toString());
    }
  }
  function mkdirSync(path,options) {
    try{sync('mkdir',path,options.mode);return options.recursive?(typeof path==='string'?path:path.toString()):undefined;}
    catch(error){
      if(!options.recursive)throw error;
      if(error.code==='EEXIST'){if(stats(sync('stat',path,false)).isDirectory())return;throw error;}
      const parent=parentPath(path);if(error.code!=='ENOENT'||parent===path)throw error;
      const created=mkdirSync(parent,options);
      try{sync('mkdir',path,options.mode);}catch(error){if(error.code!=='EEXIST'||!stats(sync('stat',path,false)).isDirectory())throw error;}
      return created??(typeof path==='string'?path:path.toString());
    }
  }
  fs.mkdirSync=(path,options)=>mkdirSync(pathOf(path),directoryOptions(options));
  fs.mkdir=(path,options,cb)=>{if(typeof options==='function'){cb=options;options=undefined;}validateCallback(cb);const target=pathOf(path),opts=directoryOptions(options);callback(mkdir(target,opts),cb);};
  fs.promises.mkdir=async(path,options)=>mkdir(pathOf(path),directoryOptions(options));
  async function openedFile(path,options,flag,fn) {
    const handle=await fs.promises.open(path,options.flag||flag,options.mode);
    let error,result,failed=false;
    try{result=await fn(handle);}catch(cause){error=cause;failed=true;}
    try{await handle.close();}catch(cause){if(failed)throw new AggregateError([error,cause],'File operation and close failed');throw cause;}
    if(failed)throw error;return result;
  }
  fs.promises.open=async(path,flags,mode)=>new FileHandle(await request('openHandle',pathOf(path),flagsOf(flags),modeOf(mode,0o666)),token);
  fs.promises.stat=async(path,options)=>{const big=statOptions(options),signal=statSignal(options);try{return stats(await raceWithSignal(request('stat',pathOf(path),big),signal));}catch(error){if(options?.throwIfNoEntry===false&&(error.code==='ENOENT'||error.code==='ENOTDIR'))return;throw error;}};
  fs.promises.lstat=async(path,options)=>{const big=statOptions(options),signal=statSignal(options);return stats(await raceWithSignal(request('lstat',pathOf(path),big),signal));};
  fs.promises.readFile=async(file,options)=>{
    options=readOptions(options);abort(options.signal);
    return file instanceof FileHandle?file.readFile(options):openedFile(pathOf(file),options,'r',handle=>handle.readFile(options));
  };
  fs.promises.writeFile=async(file,data,options)=>{
    options=writeOptions(options);data=writeData(data,options);abort(options.signal);
    const write=async handle=>{await handle.writeFile(data,options);if(options.flush===true)await handle.sync();};
    if(file instanceof FileHandle)return file.writeFile(data,options);
    return openedFile(pathOf(file),options,'w',write);
  };
  fs.promises.appendFile=async(file,data,options)=>fs.promises.writeFile(file,data,{...fileOptions(options),flag:fileOptions(options).flag||'a'});
  function syncFile(file,options,flag,fn) {
    const owned=typeof file!=='number';const fd=owned?fs.openSync(pathOf(file),options.flag||flag,options.mode):int(file,'fd');
    let result,error,failed=false;
    try{result=fn(fd);}catch(cause){error=cause;failed=true;}
    if(owned)try{fs.closeSync(fd);}catch(cause){if(failed)throw new AggregateError([error,cause],'File operation and close failed');throw cause;}
    if(failed)throw error;return result;
  }
  fs.readFileSync=(file,options)=>{
    options=readOptions(options);
    return syncFile(file,options,'r',fd=>{
      const metadata=fs.fstatSync(fd),limit=metadata.isFile()?metadata.size:0;const chunks=[];let total=0;
      for(;;){const chunk=sync('read',fd,limit?Math.min(65536,limit-total):65536,-1);if(!chunk.length)break;chunks.push(Buffer.from(chunk));total+=chunk.length;if(limit&&total>=limit)break;}
      const result=Buffer.concat(chunks);return options.encoding?result.toString(options.encoding):result;
    });
  };
  fs.writeFileSync=(file,data,options)=>{
    options=writeOptions(options);if(typeof data==='string')data=Buffer.from(data,options.encoding||'utf8');const buffer=bytes(data);
    return syncFile(file,options,'w',fd=>{
      let at=0;while(at<buffer.length){const count=sync('write',fd,buffer.subarray(at,at+65536),-1);if(!count)throw Object.assign(new Error('write made no progress'),{code:'EIO',syscall:'write'});at+=count;}
      if(options.flush===true)fs.fsyncSync(fd);
    });
  };
  fs.appendFileSync=(file,data,options)=>{const opts=fileOptions(options);return fs.writeFileSync(file,data,{...opts,flag:opts.flag||'a'});};
  fs.readFile=(file,options,cb)=>{
    if(typeof options==='function'){cb=options;options=undefined;}validateCallback(cb);options=readOptions(options);
    if(typeof file==='number'){file=int(file,'fd');callback(readAll(file,options),cb);}
    else{file=pathOf(file);callback(fs.promises.readFile(file,options),cb);}
  };
  fs.writeFile=(file,data,options,cb)=>{
    if(typeof options==='function'){cb=options;options=undefined;}validateCallback(cb);options=writeOptions(options);
    if(typeof data==='string')data=Buffer.from(data,options.encoding||'utf8');else bytes(data);
    if(typeof file==='number'){
      file=int(file,'fd');const target=file;
      callback(writeAll(target,data,options).then(async()=>{if(options.flush===true)await request('fsync',target);}),cb);
    }else{file=pathOf(file);callback(fs.promises.writeFile(file,data,options),cb);}
  };
  fs.appendFile=(file,data,options,cb)=>{
    if(typeof options==='function'){cb=options;options=undefined;}const opts=fileOptions(options);return fs.writeFile(file,data,{...opts,flag:opts.flag||'a'},cb);
  };
  function globArguments(pattern,options={}) {
    const invalid=name=>Object.assign(new TypeError('Invalid '+name+' argument'),{code:'ERR_INVALID_ARG_TYPE'});
    if(options===null||typeof options!=='object'||Array.isArray(options))throw invalid('options');
    const patterns=typeof pattern==='string'?[pattern]:Array.isArray(pattern)?Array.from(pattern):null;
    if(patterns===null||patterns.some(value=>typeof value!=='string'))throw invalid('patterns');
    const cwd=options.cwd??'.';
    const exclude=options.exclude??[];
    if(typeof exclude==='function')throw Object.assign(new Error('Glob callback exclusions are not implemented'),{code:'ERR_NOT_IMPLEMENTED'});
    if(!Array.isArray(exclude)||exclude.some(value=>typeof value!=='string'))throw invalid('options.exclude');
    const followSymlinks=options.followSymlinks??false;
    if(typeof followSymlinks!=='boolean')throw invalid('options.followSymlinks');
    const withFileTypes=!!options.withFileTypes;
    return {patterns:JSON.stringify(patterns),cwd,exclude,followSymlinks,withFileTypes,empty:!patterns.length};
  }
  function globOptions(query) {
    let cwd=query.cwd;if(cwd instanceof URL)cwd=host.urlToPath(cwd.href);
    if(typeof cwd!=='string')throw Object.assign(new TypeError('Invalid options.cwd argument'),{code:'ERR_INVALID_ARG_TYPE'});
    return JSON.stringify({cwd,exclude:query.exclude,followSymlinks:query.followSymlinks,withFileTypes:query.withFileTypes});
  }
  function globResult(result,withFileTypes) {
    if(!result.ok){
      const error=new(result.name==='TypeError'?TypeError:result.name==='RangeError'?RangeError:Error)(result.message);
      if(result.code)error.code=result.code;throw error;
    }
    if(!withFileTypes)return result.paths;
    const kinds={32768:1,16384:2,40960:3,4096:4,49152:5,8192:6,24576:7};
    return result.entries.map(entry=>new fs.Dirent(entry.name,kinds[entry.mode&61440]??0,entry.parentPath));
  }
  const globRequest=query=>query.empty?Promise.resolve([]):new Promise((resolve,reject)=>{
    host.globAsync(query.patterns,globOptions(query),(error,result)=>error?reject(error):resolve(result));
  }).then(result=>globResult(result,query.withFileTypes));
  fs.globSync=function globSync(pattern,options){const query=globArguments(pattern,options);return globResult(host.globSync(query.patterns,globOptions(query)),query.withFileTypes);};
  fs.glob=function glob(pattern,options,cb){
    if(typeof options==='function'){cb=options;options=undefined;}validateCallback(cb);
    const query=globArguments(pattern,options);globRequest(query).then(result=>cb(null,result),cb);
  };
  fs.promises.glob=async function* glob(pattern,options){yield* await globRequest(globArguments(pattern,options));};
  return fs;
})

((host, streams, EventEmitter, Buffer, process, getDNS, ip) => {
  const invalid=(name,value)=>Object.assign(new TypeError(`Invalid ${name}: ${String(value)}`),{code:'ERR_INVALID_ARG_TYPE'});
  const coded=(code,message,Constructor=Error)=>Object.assign(new Constructor(message),{code});
  const unsupported=name=>{throw coded('ERR_NOT_IMPLEMENTED',`net ${name} is not implemented`);};
  const mark=value=>globalThis[Symbol.for('dsh.clone-markers')]?.markAsUncloneable(value);
  const accept=Symbol('accepted native socket'),legacy=Symbol('legacy HTTP socket');
  const Base=host.upgradeSocketFactory(host,streams,Buffer);
  let autoFamily=true,attemptTimeout=250;
  function port(value,name='port'){
    if((typeof value!=='number'&&typeof value!=='string')||(typeof value==='string'&&!value.trim())||+value!==(value>>>0)||+value>65535)throw coded('ERR_SOCKET_BAD_PORT',`Invalid ${name}`,RangeError);
    return +value;
  }
  function integer(value,name,min=0,max=2147483647){if(typeof value!=='number')throw invalid(name,value);if(!Number.isInteger(value)||value<min||value>max)throw coded('ERR_OUT_OF_RANGE',`Invalid ${name}`,RangeError);return value;}
  function object(value,name){if(value===null||typeof value!=='object'||Array.isArray(value))throw invalid(name,value);return value;}
  function path(value){if(typeof value!=='string')throw invalid('path',value);if(!value.length||(!value.startsWith('\0')&&value.includes('\0')))throw coded('ERR_INVALID_ARG_VALUE','Invalid socket path',TypeError);return Buffer.from(value);}
  function argsFor(args){
    const callback=typeof args.at(-1)==='function'?args.pop():undefined;
    let options;
    if(args[0]!==null&&typeof args[0]==='object')options={...object(args[0],'options')};
    else if(typeof args[0]==='string'&&Number.isNaN(Number(args[0])))options={path:args[0]};
    else options={port:args[0],...(typeof args[1]==='string'?{host:args[1]}:{})};
    return {options,callback,args};
  }
  const transport={asyncContextBind:host.asyncContextBind,
    sockWrite(resource,chunk,callback){const error=host.netWrite(resource,chunk,callback);if(error)process.nextTick(()=>callback(error));},
    sockEnd(resource,callback){const result=host.netEnd(resource,callback);if(result===true)process.nextTick(()=>callback());else if(result)process.nextTick(()=>callback(result));},
    sockControl(resource,...args){const error=host.netControl(resource,...args);if(error)throw error;},
  };
  class NativeSocket extends Base {
    constructor(options={}){
      if(typeof options==='number')options={fd:options};else if(options==null)options={};else object(options,'options');
      for(const name of ['onread','blockList','read','write','writev','destroy','final'])if(options[name]!==undefined)unsupported(name);
      if(options.readable===false)unsupported('disabled readable half');
      for(const name of ['highWaterMark','readableHighWaterMark','writableHighWaterMark'])if(options[name]!==undefined)integer(options[name],name,0,Number.MAX_SAFE_INTEGER);
      const old=options[legacy]!==undefined;
      super(old?options[legacy]:null,{...options,signal:undefined,allowHalfOpen:options.allowHalfOpen??false,emitClose:old},old?host:transport);
      if(options.writable===false)this._wEnded=this._wFinished=true;
      this._legacy=old;this.connecting=false;this.timeout=0;this._token=0;this._attempt=0;this._lastInfo={bytesRead:0,bytesWritten:0,pendingBytes:0};
      this._socketClosed=false;this._closeScheduled=false;this._destroyDone=false;this._destroyHadError=false;
      this._noDelay=options.noDelay;this._keepAlive=options.keepAlive;this._keepAliveDelay=options.keepAliveInitialDelay??0;this._keepAliveInterval=undefined;this._keepAliveCount=undefined;this._tos=options.typeOfService;
      if(this._tos!==undefined)this._validateTOS(this._tos);
      this._unref=false;mark(this);
      if(!old){
        const onEvent=(...args)=>this._event(...args);
        this._id=options[accept]??host.netCreate(onEvent,false);mark(this._id);
        if(options.pauseOnCreate)host.netControl(this._id,'read',false);
        if(options[accept]){const error=host.netAdopt(this._id,onEvent);if(error)throw error;this._applySettings();}
        else if(options.fd!==undefined){integer(options.fd,'fd');const error=host.netAdopt(this._id,options.fd,!!options[Symbol.for('dsh.stdio')]);if(error){host.netClose(this._id,false);throw error;}this._applySettings();}
      }
      if(options.signal!==undefined)this._attachAbort(options.signal);
    }
    _info(){return this._id?(this._legacy?(host.sockInfo?.(this._id)??this._lastInfo):host.netInfo(this._id)):this._lastInfo;}
    get bytesRead(){return this._info().bytesRead??0;}
    get _bytesDispatched(){return this._info().bytesWritten??0;}
    get bytesWritten(){const info=this._info();return (info.bytesWritten??0)+(info.pendingBytes??0)+this._wQueue.reduce((n,item)=>n+item.chunk.length,0);}
    get bufferSize(){return this.destroyed?undefined:this.writableLength;}
    get pending(){return this.connecting||this.destroyed||(!this._legacy&&!this._info().hasHandle);}
    get readyState(){return this.connecting?'opening':this.readable?this.writable?'open':'readOnly':this.writable?'writeOnly':'closed';}
    address(){return this.destroyed?{}:{...(this._info().local??{})};}
    _peer(){if(!this._peerCache&&!this.connecting&&!this.destroyed)this._peerCache=this._info().remote;return this._peerCache??{};}
    get localAddress(){return this.address().address;}get localFamily(){return this.address().family;}get localPort(){return this.address().port;}
    get remoteAddress(){return this._peer().address;}get remoteFamily(){return this._peer().family;}get remotePort(){return this._peer().port;}
    _applySettings(){
      if(this._noDelay!==undefined)this.setNoDelay(this._noDelay);
      if(this._keepAlive!==undefined)this.setKeepAlive(this._keepAlive,this._keepAliveDelay,this._keepAliveInterval,this._keepAliveCount);
      if(this._tos!==undefined)this.setTypeOfService(this._tos);
      if(this._unref)this.unref();
    }
    _attachAbort(signal){
      if(!(signal instanceof AbortSignal))throw invalid('signal',signal);
      this._abortHandle?.[Symbol.dispose]();
      const abort=()=>this.destroy(Object.assign(new Error('The operation was aborted'),{name:'AbortError',code:'ABORT_ERR',cause:signal.reason}));
      if(signal.aborted)process.nextTick(abort);else this._abortHandle=globalThis[Symbol.for('dsh.add-abort-listener')](signal,abort);
    }
    _event(name,first,second){
      if(name==='data'){this._push(first);return;}
      if(name==='end'){this._end();return;}
      if(name==='error'){this.destroy(first);return;}
      if(name==='timeout'){if(!this.destroyed)this.emit('timeout');return;}
      if(name==='connect'){this._attemptResult(first,second);return;}
      if(name==='close'){
        this._lastInfo=this._info();this._id=null;
        process.nextTick(()=>{this._nativeClosed=true;if(!this.destroyed)this.destroy();this._closeIfReady();});
      }
    }
    _closeIfReady(){
      if(this._nativeClosed&&this._destroyDone&&!this._closeScheduled){this._closeScheduled=true;process.nextTick(()=>{this._socketClosed=true;if(this._destroyHadError===undefined)this.emit('close');else this.emit('close',this._destroyHadError);});}
    }
    _nativeClose(){if(this._legacy)this._lastInfo=this._info();return super._nativeClose();}
    _destroy(error,callback){
      if(this._legacy){this._lastInfo=this._info();return super._destroy(error,callback);}
      this._destroyHadError=this.connecting||this._connectOptions||this._info().hasHandle?!!error:undefined;this.connecting=false;this._token++;
      if(this._attemptTimer)clearTimeout(this._attemptTimer);this._abortHandle?.[Symbol.dispose]();
      if(this._id)host.netClose(this._id,false);else this._nativeClosed=true;
      callback(error);this._destroyDone=true;this._closeIfReady();
    }
    _reset(){
      if(!this._socketClosed)throw coded('ERR_SOCKET_CLOSED','Socket is still closing');
      Object.assign(this,{destroyed:false,_rBuf:[],_rLen:0,_rEnded:false,_rEmittedEnd:false,_reading:false,_readRequested:false,_rErrored:null,_closeEmitted:false,
        _wQueue:[],_endCallbacks:[],_wLen:0,_writing:false,_wCorked:0,_wEnded:false,_wFinished:false,_needDrain:false,_wErrored:null,_wCloseEmitted:false,_finalCalled:false,
        _nativeClosed:false,_socketClosed:false,_closeScheduled:false,_destroyDone:false,_destroyHadError:false,_peerCache:undefined,_lastInfo:{bytesRead:0,bytesWritten:0,pendingBytes:0}});
      this.removeListener('end',this._halfClose);this.once('end',this._halfClose);
      this._id=host.netCreate((...args)=>this._event(...args),false);mark(this._id);
    }
    connect(...args){
      if(this._legacy)unsupported('connect on an HTTP upgrade');
      const {options,callback}=argsFor(args);if(this.connecting)throw coded('ERR_SOCKET_CONNECTING','Socket is already connecting');
      for(const name of ['blockList','handle'])if(options[name]!==undefined)unsupported(name);
      if(options.lookup!==undefined&&typeof options.lookup!=='function')throw invalid('lookup',options.lookup);
      if(options.host!==undefined&&typeof options.host!=='string')throw invalid('host',options.host);
      if(options.family!==undefined&&![0,4,6].includes(options.family))throw coded('ERR_INVALID_ARG_VALUE','Invalid family',TypeError);
      if(options.localAddress&&!ip.isIP(options.localAddress))throw coded('ERR_INVALID_IP_ADDRESS','Invalid localAddress',TypeError);
      if(options.autoSelectFamily!==undefined&&typeof options.autoSelectFamily!=='boolean')throw invalid('autoSelectFamily',options.autoSelectFamily);
      const address=options.host||'localhost',socketPath=options.path!==undefined?path(options.path):undefined;
      const requestedPort=socketPath?0:port(options.port,'options.port'),localPort=options.localPort?port(options.localPort,'options.localPort'):0;
      const budget=options.autoSelectFamilyAttemptTimeout===undefined?attemptTimeout:Math.max(10,integer(options.autoSelectFamilyAttemptTimeout,'autoSelectFamilyAttemptTimeout',1));
      if(this.destroyed)this._reset();
      if(callback)this.once('connect',callback);
      this.connecting=true;const token=++this._token;this._connectOptions={options,address,port:requestedPort,localPort,budget,pipe:!!socketPath};
      this._connectErrors=[];this._addresses=[];this._addressIndex=0;this._multiple=false;
      host.netPrepare(this._id);
      if(socketPath){this._addresses=[{address:socketPath,family:0}];this._nextAttempt();return this;}
      const family=ip.isIP(address);
      if(family){this._addresses=[{address,family}];this._nextAttempt();return this;}
      const multiple=(options.autoSelectFamily??autoFamily)&&!options.family&&!options.localAddress;
      const lookup=options.lookup??getDNS().lookup;
      const lookupOptions={family:options.family??0,hints:options.hints??0,...(multiple?{all:true}:{})};
      let answered=false;
      const finish=(error,value,version)=>{
        if(answered||this.destroyed||token!==this._token)return;answered=true;
        if(error){this.emit('lookup',error,undefined,undefined,address);this.destroy(error);return;}
        let addresses=multiple?value:[{address:value,family:version}];
        if(!Array.isArray(addresses)||!addresses.length){this.destroy(coded('ERR_INVALID_IP_ADDRESS','Lookup returned no address'));return;}
        const unique=[];for(const entry of addresses){
          const family=ip.isIP(entry.address);
          if(!family||entry.family!==family){this.destroy(coded(!family?'ERR_INVALID_IP_ADDRESS':'ERR_INVALID_ADDRESS_FAMILY','Invalid lookup result',TypeError));return;}
          this.emit('lookup',null,entry.address,entry.family,address);
          if(!unique.some(item=>item.address===entry.address&&item.family===entry.family))unique.push(entry);
        }
        if(multiple){const first=unique.filter(item=>item.family===unique[0].family),other=unique.filter(item=>item.family!==unique[0].family);addresses=[];while(first.length||other.length){if(first.length)addresses.push(first.shift());if(other.length)addresses.push(other.shift());}}else addresses=unique;
        this._multiple=multiple&&addresses.length>1;if(this._multiple)this.autoSelectFamilyAttemptedAddresses=[];this._addresses=addresses;this._nextAttempt();
      };
      try{lookup(address,lookupOptions,finish);}catch(error){process.nextTick(()=>{if(!this.destroyed&&token===this._token)this.destroy(error);});}
      return this;
    }
    _nextAttempt(){
      if(this.destroyed||!this.connecting)return;
      const candidate=this._addresses[this._addressIndex++],spec=this._connectOptions;
      if(!candidate){const errors=this._connectErrors;const error=this._multiple?new AggregateError(errors,errors[0]?.message):errors[0]??coded('ENOTFOUND','No usable address');if(this._multiple&&errors[0]){error.code=errors[0].code;}this.destroy(error);return;}
      const generation=++this._attempt;this._candidate=candidate;
      if(this._multiple)this.autoSelectFamilyAttemptedAddresses.push(candidate.address+':'+spec.port);
      if(!spec.pipe)this.emit('connectionAttempt',candidate.address,spec.port,candidate.family);
      const error=host.netConnect(this._id,candidate.address,spec.port,spec.options.localAddress||null,spec.localPort,generation);
      if(error)process.nextTick(()=>this._attemptResult(error,generation));
      else if(this._multiple&&this._addressIndex<this._addresses.length){
        this._attemptTimer=setTimeout(()=>{if(this.destroyed||generation!==this._attempt)return;const error=coded('ETIMEDOUT','connect ETIMEDOUT');error.syscall='connect';this.emit('connectionAttemptTimeout',candidate.address,spec.port,candidate.family);this._connectErrors.push(Object.assign(error,{address:candidate.address,port:spec.port}));this._nextAttempt();},spec.budget);this._attemptTimer.unref?.();
      }
    }
    _attemptResult(error,generation){
      if(this.destroyed||generation!==this._attempt)return;
      if(this._attemptTimer)clearTimeout(this._attemptTimer);this._attemptTimer=null;
      const spec=this._connectOptions,candidate=this._candidate;
      if(error){
        if(spec.pipe)error.address=spec.options.path;else{error.address=candidate.address;error.port=spec.port;error.message='connect '+error.code+' '+candidate.address+':'+spec.port;}
        if(!spec.pipe)this.emit('connectionAttemptFailed',candidate.address,spec.port,candidate.family,error);
        this._connectErrors.push(error);this._nextAttempt();return;
      }
      this.connecting=false;this._applySettings();this.emit('connect');this.emit('ready');
    }
    setNoDelay(enable=true){this._noDelay=!!enable;return super.setNoDelay(enable);}
    setKeepAlive(enable=false,delay,interval,count){
      if(this._legacy)return super.setKeepAlive(enable,delay);
      if(enable!==null&&typeof enable==='object'){const options=enable;enable=options.enable;delay=options.initialDelay;interval=options.interval;count=options.count;}
      this._keepAlive=!!enable;this._keepAliveDelay=delay;this._keepAliveInterval=interval;this._keepAliveCount=count;
      const initial=(~~(delay/1000))>>>0,spacing=interval===undefined?1:(~~(interval/1000))>>>0,probes=Number.isInteger(count)&&count>=0&&count<=4294967295?count:10;
      // Node ignores the libuv status here; invalid probe settings still apply SO_KEEPALIVE.
      if(this._id)host.netControl(this._id,'keepAlive',!!enable,initial,spacing,probes);return this;
    }
    _validateTOS(value){if(typeof value!=='number'||Number.isNaN(value))throw invalid('tos',value);integer(value,'tos',0,255);}
    setTypeOfService(value){
      this._validateTOS(value);if(this._legacy)unsupported('type of service on an HTTP upgrade');this._tos=value;
      if(this._id&&this._info().hasHandle){const error=host.netControl(this._id,'setTOS',value);if(error)throw error;}return this;
    }
    getTypeOfService(){
      if(this._legacy)unsupported('type of service on an HTTP upgrade');if(!this._id||!this._info().hasHandle)return this._tos??0;
      const result=host.netControl(this._id,'getTOS',null);if(typeof result!=='number')throw result;return result;
    }
    setTimeout(milliseconds,callback){
      if(typeof milliseconds!=='number')throw invalid('msecs',milliseconds);
      if(!Number.isFinite(milliseconds)||milliseconds<0)throw coded('ERR_OUT_OF_RANGE','Invalid msecs',RangeError);
      if(milliseconds>2147483647)milliseconds=1;this.timeout=milliseconds;return super.setTimeout(milliseconds,callback);
    }
    ref(){if(this._legacy)return super.ref();this._unref=false;if(this._id)host.netControl(this._id,'ref',true);return this;}
    unref(){if(this._legacy)return super.unref();this._unref=true;if(this._id)host.netControl(this._id,'ref',false);return this;}
    destroySoon(){if(this.writableFinished)this.destroy();else{this.once('finish',()=>this.destroy());this.end();}}
    resetAndDestroy(){
      if(this._legacy)unsupported('reset on an HTTP upgrade');
      if(this.connecting){this.once('connect',()=>this.resetAndDestroy());return this;}
      if(!this._id||!this._info().hasHandle)return this.destroy(coded('ERR_SOCKET_CLOSED','Socket is closed'));
      const error=host.netClose(this._id,true);if(error)this.emit('error',error);return this.destroy();
    }
  }
  function Socket(options){return Reflect.construct(NativeSocket,[options],new.target||Socket);}
  Socket.prototype=NativeSocket.prototype;Object.setPrototypeOf(Socket,Base);Object.defineProperty(Socket.prototype,'constructor',{value:Socket,writable:true,configurable:true});
  host.createUpgradeSocket=id=>new Socket({[legacy]:id});
  class NativeServer extends EventEmitter {
    constructor(options={},listener){
      super();if(typeof options==='function'){listener=options;options={};}else if(options==null)options={};else object(options,'options');
      if(listener!==undefined&&typeof listener!=='function')throw invalid('connectionListener',listener);
      if(options.blockList!==undefined)unsupported('blockList');
      this._options={...options};this._sockets=new Set();this._id=null;this._listening=false;this._closing=false;this._nativeClosed=true;this._token=0;this._unref=false;this._closeScheduled=false;
      if(listener)this.on('connection',listener);mark(this);
    }
    get listening(){return this._listening;}
    address(){if(!this._listening)return null;return this._path??host.netInfo(this._id).local??null;}
    listen(...args){
      if(this._listening||this._id||this._pendingListen)throw coded('ERR_SERVER_ALREADY_LISTEN','Server is already listening');
      const normalized=argsFor(args),{options,callback}=normalized;
      if(options.handle!==undefined)unsupported('bound handles');
      if(options.host!==undefined&&typeof options.host!=='string')throw invalid('host',options.host);
      const bytes=options.path!==undefined?path(options.path):null;
      if(options.port===undefined&&!bytes&&options.fd===undefined)throw coded('ERR_INVALID_ARG_VALUE','Missing listen endpoint',TypeError);
      const selectedPort=bytes||options.fd!==undefined?0:port(options.port),fd=options.fd===undefined?-1:integer(options.fd,'fd');
      let backlog=options.backlog??(typeof normalized.args[2]==='number'?normalized.args[2]:typeof normalized.args[1]==='number'?normalized.args[1]:511);backlog=integer(backlog,'backlog',1);
      if(callback)this.once('listening',callback);const token=++this._token;this._pendingListen=true;this._closeScheduled=false;this._closing=false;this._path=options.path;
      if(options.signal!==undefined){const signal=options.signal;if(!(signal instanceof AbortSignal))throw invalid('signal',signal);this._abortHandle?.[Symbol.dispose]();if(signal.aborted){process.nextTick(()=>this.close());return this;}this._abortHandle=globalThis[Symbol.for('dsh.add-abort-listener')](signal,()=>this.close());}
      const start=address=>{
        if(token!==this._token)return;this._pendingListen=false;this._nativeClosed=false;
        const resource=host.netCreate((name,first)=>this._event(name,first,token),true);this._id=resource;mark(resource);
        if(this._unref)host.netControl(resource,'ref',false);
        const error=host.netListen(resource,address,selectedPort,backlog,(options.ipv6Only?1:0)|(options.reusePort?2:0),fd);
        if(error){Object.assign(error,{address:options.path??options.host??'::',port:selectedPort});process.nextTick(()=>this.emit('error',error));host.netClose(resource,false);return;}
        this._listening=true;process.nextTick(()=>{if(token===this._token&&this._listening)this.emit('listening');});
      };
      if(bytes)start(bytes);else if(!options.host||ip.isIP(options.host)||fd>=0)start(options.host??'');
      else getDNS().lookup(options.host,{family:options.ipv6Only?6:0},(error,address)=>{if(token!==this._token)return;if(error){this._pendingListen=false;this.emit('error',error);}else start(address);});
      return this;
    }
    _event(name,first,token){
      if(name==='close'){this._id=null;this._nativeClosed=true;this._maybeClose();return;}
      if(name==='error'){this.emit('error',first);return;}
      if(name!=='connection')return;
      if(!this._listening||token!==this._token){host.netClose(first,false);return;}
      const socket=new Socket({...this._options,[accept]:first,pauseOnCreate:this._options.pauseOnConnect});
      if(this.maxConnections!=null&&this._sockets.size>=this.maxConnections){const local=socket.address();this.emit('drop',{localAddress:local.address,localPort:local.port,localFamily:local.family,remoteAddress:socket.remoteAddress,remotePort:socket.remotePort,remoteFamily:socket.remoteFamily});socket.destroy();return;}
      socket.server=this;this._sockets.add(socket);socket.once('close',()=>{this._sockets.delete(socket);this._maybeClose();});this.emit('connection',socket);
    }
    getConnections(callback){if(typeof callback!=='function')throw invalid('callback',callback);process.nextTick(()=>callback(null,this._sockets.size));return this;}
    close(callback){
      if(callback!==undefined&&typeof callback!=='function')throw invalid('callback',callback);
      const notRunning=!this._listening;if(callback)this.once('close',()=>callback(notRunning?coded('ERR_SERVER_NOT_RUNNING','Server is not running'):undefined));
      this._token++;this._pendingListen=false;this._closing=true;this._listening=false;this._abortHandle?.[Symbol.dispose]();
      if(this._id)host.netClose(this._id,false);else this._nativeClosed=true;this._maybeClose();return this;
    }
    _maybeClose(){if(this._closing&&this._nativeClosed&&!this._sockets.size&&!this._closeScheduled){this._closeScheduled=true;process.nextTick(()=>{this._closing=false;this.emit('close');});}}
    ref(){this._unref=false;if(this._id)host.netControl(this._id,'ref',true);return this;}
    unref(){this._unref=true;if(this._id)host.netControl(this._id,'ref',false);return this;}
    async [Symbol.asyncDispose](){if(this._listening||this._closing)await new Promise((resolve,reject)=>this.close(error=>error?reject(error):resolve()));}
  }
  function Server(options,listener){return Reflect.construct(NativeServer,[options,listener],new.target||Server);}
  Server.prototype=NativeServer.prototype;Object.setPrototypeOf(Server,EventEmitter);Object.defineProperty(Server.prototype,'constructor',{value:Server,writable:true,configurable:true});
  function createServer(options,listener){return new Server(options,listener);}
  function createConnection(...args){const options=args[0]!==null&&typeof args[0]==='object'?args[0]:{};return new Socket(options).connect(...args);}
  return {...ip,Socket,Stream:Socket,Server,createServer,createConnection,connect:createConnection,
    getDefaultAutoSelectFamily(){return autoFamily;},setDefaultAutoSelectFamily(value){if(typeof value!=='boolean')throw invalid('value',value);autoFamily=value;},
    getDefaultAutoSelectFamilyAttemptTimeout(){return attemptTimeout;},setDefaultAutoSelectFamilyAttemptTimeout(value){attemptTimeout=Math.max(10,integer(value,'value',1));}};
})

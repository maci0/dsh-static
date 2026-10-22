((host,net,streams,process,Buffer,checkServerIdentity,rootCertificates)=>{
  const {Duplex}=streams,invalid=(name)=>Object.assign(new TypeError(`Invalid ${name}`),{code:'ERR_INVALID_ARG_TYPE'});
  const coded=(code,message)=>Object.assign(new Error(message),{code}),unsupported=name=>{throw coded('ERR_NOT_IMPLEMENTED',`TLS ${name} is not implemented`);};
  const mark=value=>globalThis[Symbol.for('dsh.clone-markers')]?.markAsUncloneable(value);
  const bytes=(value,name)=>{if(typeof value==='string')return Buffer.from(value);if(ArrayBuffer.isView(value))return Buffer.from(value.buffer,value.byteOffset,value.byteLength);throw invalid(name);};
  const list=(value,name)=>value==null?null:(Array.isArray(value)?value:[value]).map(item=>bytes(item,name));
  const versions={'TLSv1':769,'TLSv1.1':770,'TLSv1.2':771,'TLSv1.3':772};
  const defaultCiphers='TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';
  function contextOptions(options){
    if(options===null||typeof options!=='object')throw invalid('options');
    for(const name of ['pfx','secureProtocol','dhparam','sessionIdContext','ticketKeys','privateKeyEngine','privateKeyIdentifier','clientCertEngine','partialChain','allowPartialTrustChain'])if(options[name]!==undefined)unsupported(name);
    const minVersion=options.minVersion??mod.DEFAULT_MIN_VERSION,maxVersion=options.maxVersion??mod.DEFAULT_MAX_VERSION;
    if(!(minVersion in versions)||!(maxVersion in versions))throw coded('ERR_TLS_INVALID_PROTOCOL_VERSION','Invalid TLS protocol version');
    let key=options.key,passphrase=options.passphrase;
    if(Array.isArray(key)){if(key.length!==1)unsupported('multiple private keys');key=key[0];}
    if(key&&typeof key==='object'&&!ArrayBuffer.isView(key)){passphrase=key.passphrase??passphrase;key=key.pem;}
    if(passphrase!==undefined&&typeof passphrase!=='string')throw invalid('passphrase');
    if(options.secureOptions!==undefined&&(!Number.isSafeInteger(options.secureOptions)||options.secureOptions<0))throw invalid('secureOptions');
    const ciphers=options.ciphers??mod.DEFAULT_CIPHERS;if(typeof ciphers!=='string')throw invalid('ciphers');
    const entries=ciphers.split(':'),ciphersuites=entries.filter(name=>name.startsWith('TLS_')).join(':'),legacy=entries.filter(name=>!name.startsWith('TLS_')).join(':');
    for(const name of ['sigalgs','ecdhCurve'])if(options[name]!==undefined&&typeof options[name]!=='string')throw invalid(name);
    return {ca:list(options.ca,'ca'),cert:list(options.cert,'cert'),key:key==null?null:bytes(key,'key'),passphrase,crl:list(options.crl,'crl'),minVersion:versions[minVersion],maxVersion:versions[maxVersion],ciphers:legacy,ciphersuites,secureOptions:options.secureOptions,honorCipherOrder:options.honorCipherOrder,sigalgs:options.sigalgs,ecdhCurve:options.ecdhCurve==='auto'?undefined:options.ecdhCurve};
  }
  function SecureContext(options={}){const self=Object.create(new.target?.prototype??SecureContext.prototype);self.context=host.tlsContext(contextOptions(options));mark(self);mark(self.context);return self;}
  function createSecureContext(options={}){return new SecureContext(options);}
  function alpn(value){
    if(value==null)return Buffer.alloc(0);if(ArrayBuffer.isView(value)){
      const data=bytes(value,'ALPNProtocols');for(let i=0;i<data.length;){const n=data[i++];if(!n||i+n>data.length)throw coded('ERR_OUT_OF_RANGE','Invalid ALPN protocol list');i+=n;}return data;
    }
    if(!Array.isArray(value))throw invalid('ALPNProtocols');return Buffer.concat(value.flatMap(value=>{const data=bytes(value,'ALPN protocol');if(!data.length||data.length>255)throw coded('ERR_OUT_OF_RANGE','Invalid ALPN protocol length');return[Buffer.from([data.length]),data];}));
  }
  host.httpsServerOptions=(options)=>{
    if(options===null||typeof options!=='object')throw invalid('options');
    for(const name of ['SNICallback','ALPNCallback','pskCallback','pskIdentityHint'])if(options[name]!==undefined)unsupported(name);
    const context=createSecureContext({...options,honorCipherOrder:options.honorCipherOrder??true});
    const timeout=options.handshakeTimeout??120000;if(typeof timeout!=='number'||!Number.isFinite(timeout)||timeout<0)throw invalid('handshakeTimeout');
    const requestCert=!!options.requestCert;
    return {server:true,context:context.context,alpn:alpn(options.ALPNProtocols??['http/1.1']),requestCert,rejectUnauthorized:options.rejectUnauthorized!==false,handshakeTimeout:timeout,
      verify(error,peer){return requestCert?(error??(!Object.keys(peer).length?coded('UNABLE_TO_GET_ISSUER_CERT','unable to get issuer certificate'):null)):null;}};
  };
  host.httpsServerSocket=(socket,id,options)=>{
    const info=()=>host.sockTLSInfo(id),certificate=value=>{if(value?.raw)value.raw=Buffer.from(value.raw);return value;};
    const state=info(),authorizationError=options.verify(state.verifyError,state.peer);socket.encrypted=true;socket.secureConnecting=false;socket.authorized=options.requestCert&&!authorizationError;
    socket.authorizationError=authorizationError?.code??null;socket.servername=state.servername;socket.alpnProtocol=state.alpn;
    socket.getPeerCertificate=(detailed=false)=>{if(detailed)unsupported('detailed certificate chain');return certificate(info()?.peer??null);};
    socket.getCertificate=()=>certificate(info()?.certificate??null);socket.getProtocol=()=>info()?.protocol??null;socket.getCipher=()=>info()?.cipher;
    socket.getFinished=()=>{const value=info()?.finished;return value?Buffer.from(value):value;};socket.getPeerFinished=()=>{const value=info()?.peerFinished;return value?Buffer.from(value):value;};socket.isSessionReused=()=>info()?.reused??null;
    return socket;
  };
  host.httpsOptions=(options,hostname,hostHeader)=>{
    for(const name of ['socket','createConnection','socketPath','lookup','localAddress','localPort','family','session'])if(options[name]!==undefined)unsupported('HTTPS '+name);
    const context=options.secureContext??createSecureContext(options);if(!(context instanceof SecureContext))throw invalid('secureContext');
    let servername=options.servername;
    if(!servername&&servername!==''){servername=hostHeader||hostname;if(typeof servername!=='string')throw invalid('headers.host');if(servername.startsWith('[')){const end=servername.indexOf(']');if(end!==-1)servername=servername.slice(1,end);}else servername=servername.split(':',1)[0];if(net.isIP(servername))servername='';}
    if(typeof servername!=='string')throw invalid('servername');
    const identity=options.checkServerIdentity??checkServerIdentity;if(typeof identity!=='function')throw invalid('checkServerIdentity');
    return {context:context.context,servername,alpn:alpn(options.ALPNProtocols),rejectUnauthorized:options.rejectUnauthorized!==false,
      verify(error,peer){if(error)return error;if(!Object.keys(peer).length)return coded('UNABLE_TO_GET_ISSUER_CERT','unable to get issuer certificate');if(peer.raw)peer.raw=Buffer.from(peer.raw);return identity(servername||hostname,peer);}};
  };
  function TLSSocket(socket,options={}){
    if(options===null||typeof options!=='object')throw invalid('options');if(socket!=null&&!(socket instanceof Duplex))throw invalid('socket');
    for(const name of ['SNICallback','ALPNCallback','pskCallback','pskIdentityHint','onread','enableTrace','requestOCSP','clientCertEngine'])if(options[name]!==undefined)unsupported(name);
    const self=Reflect.construct(Duplex,[{allowHalfOpen:options.allowHalfOpen??false,highWaterMark:options.highWaterMark,readableHighWaterMark:options.readableHighWaterMark,writableHighWaterMark:options.writableHighWaterMark,emitClose:false}],new.target||TLSSocket);
    const context=options.secureContext??createSecureContext(options);if(!(context instanceof SecureContext))throw invalid('secureContext');
    const server=!!options.isServer;if(options.servername!==undefined&&typeof options.servername!=='string')throw invalid('servername');
    Object.assign(self,{encrypted:true,authorized:false,authorizationError:null,secureConnecting:true,servername:null,alpnProtocol:null,_serverSide:server,_requestCert:!!options.requestCert,_rejectUnauthorized:options.rejectUnauthorized!==false,
      _parent:socket??new net.Socket({allowHalfOpen:true}),_tlsContext:context,_started:server,_secure:false,_pumping:false,_nativeClosed:socket?.closed??false,_destroyDone:false,_closeScheduled:false,_cipherQueue:[],_cipherActive:null,_pendingPlain:null,_plainRead:0,_plainWritten:0,_acceptRead:true,_endSeen:false,_checkIdentity:options.checkServerIdentity??checkServerIdentity,_hostname:options.servername||options.host||'localhost',_handshakeTimeout:null});
    if(typeof self._checkIdentity!=='function')throw invalid('checkServerIdentity');
    self._tls=host.tlsCreate(context.context,server,self._requestCert,self._rejectUnauthorized,options.servername??null,alpn(options.ALPNProtocols),options.session==null?null:bytes(options.session,'session'));mark(self);mark(self._tls);
    const bind=host.asyncContextBind;
    self._onData=bind(chunk=>{if(!self.destroyed){self._accept(host.tlsStep(self._tls,0,bytes(chunk,'encrypted data')));self._pump();}});
    self._onEnd=bind(()=>{if(!self.destroyed){if(!self._secure){self.destroy(coded('ECONNRESET','Client network socket disconnected before secure TLS connection was established'));return;}self._accept(host.tlsStep(self._tls,4,null));self._pump();}});
    self._onError=bind(error=>self.destroy(error));
    self._onClose=bind(()=>{self._nativeClosed=true;if(!self.destroyed)self.destroy();self._closeIfReady();self._detach();});
    self._onConnect=bind(()=>{self.emit('connect');self.emit('ready');if(self._started)self._pump();});
    self._parent.on('data',self._onData);self._parent.on('end',self._onEnd);self._parent.on('error',self._onError);self._parent.on('close',self._onClose);self._parent.on('connect',self._onConnect);
    if(options.signal!==undefined){if(!(options.signal instanceof AbortSignal))throw invalid('signal');const abort=()=>self.destroy(Object.assign(coded('ABORT_ERR','The operation was aborted'),{name:'AbortError',cause:options.signal.reason}));if(options.signal.aborted)process.nextTick(abort);else self._abortHandle=globalThis[Symbol.for('dsh.add-abort-listener')](options.signal,abort);}
    if(options.handshakeTimeout!==undefined){if(typeof options.handshakeTimeout!=='number'||!Number.isFinite(options.handshakeTimeout)||options.handshakeTimeout<0)throw invalid('handshakeTimeout');if(options.handshakeTimeout)self._handshakeTimeout=setTimeout(()=>self.destroy(coded('ERR_TLS_HANDSHAKE_TIMEOUT','TLS handshake timeout')),options.handshakeTimeout);}
    self.once('end',()=>{if(!self.allowHalfOpen&&!self.writableEnded&&!self.destroyed)self.end();});
    if(server)process.nextTick(()=>self._pump());return self;
  }
  Object.setPrototypeOf(TLSSocket,net.Socket);Object.setPrototypeOf(TLSSocket.prototype,net.Socket.prototype);
  Object.defineProperties(TLSSocket.prototype,Object.getOwnPropertyDescriptors({
    get connecting(){return this._parent?.connecting??false;},get pending(){return this._parent?.pending??true;},get timeout(){return this._parent?.timeout??0;},
    get bytesRead(){return this._plainRead;},get _bytesDispatched(){return this._plainWritten;},get bytesWritten(){return this._plainWritten+(this._pendingPlain&&!this._pendingPlain.transport?this._pendingPlain.chunk.length:0)+this._wQueue.reduce((n,entry)=>n+entry.chunk.length,0);},
    get bufferSize(){return this.destroyed?undefined:this.writableLength;},
    get localAddress(){return this._parent.localAddress;},get localPort(){return this._parent.localPort;},get localFamily(){return this._parent.localFamily;},get remoteAddress(){return this._parent.remoteAddress;},get remotePort(){return this._parent.remotePort;},get remoteFamily(){return this._parent.remoteFamily;},
    address(){return this._parent.address?.()??{};},ref(){this._parent.ref?.();return this;},unref(){this._parent.unref?.();return this;},
    setNoDelay(value){this._parent.setNoDelay?.(value);return this;},setKeepAlive(...args){this._parent.setKeepAlive?.(...args);return this;},setTypeOfService(value){return this._parent.setTypeOfService(value),this;},getTypeOfService(){return this._parent.getTypeOfService();},
    setTimeout(milliseconds,callback){if(callback!==undefined){if(typeof callback!=='function')throw invalid('callback');this.once('timeout',callback);}if(!this._onTimeout){this._onTimeout=host.asyncContextBind(()=>this.emit('timeout'));this._parent.on('timeout',this._onTimeout);}this._parent.setTimeout?.(milliseconds);return this;},
    pause(){this._acceptRead=false;this._parent.pause();return Duplex.prototype.pause.call(this);},resume(){this._acceptRead=true;const value=Duplex.prototype.resume.call(this);if(this._started)this._pump();if(!this.destroyed)this._parent.resume();return value;},
    _read(){this._acceptRead=true;if(this._started)this._pump();if(!this.destroyed)this._parent.resume();},
    _write(chunk,encoding,callback){this._pendingPlain={chunk,callback:host.asyncContextBind(callback),transport:false};this._pump();},
    _final(callback){if(!this._secure){this._finalWait=host.asyncContextBind(callback);return;}this._shutdown(callback);},
    _shutdown(callback){const state=host.tlsStep(this._tls,2,null);this._send(state.output,error=>{if(error){callback(error);return;}this._parent.end(callback);});if(state.error)this.destroy(state.error);},
    _maybeClose(){if(this._nativeClosed&&!this.destroyed)this.destroy();},
    _start(){if(this._started)return;this._started=true;if(!this._parent.connecting&&!this._parent.pending)this._pump();},
    connect(...args){if(this._serverSide)throw coded('ERR_SOCKET_CLOSED','Server TLS socket cannot connect');this._parent.connect(...args);this._start();return this;},
    _accept(state){
      this._send(state.output);
      if(state.error){this.destroy(state.error);return;}
      if(state.ready&&!this._secure){
        const info=host.tlsInfo(this._tls);let error=info.verifyError;
        if(this._serverSide&&!this._requestCert)error=null;
        else if(!Object.keys(info.peer).length)error=coded('UNABLE_TO_GET_ISSUER_CERT','unable to get issuer certificate');
        else if(!error&&!this._serverSide)error=this._checkIdentity(this._hostname,this._certificate(info.peer));
        this.authorized=!error&&(!this._serverSide||this._requestCert);this.authorizationError=error?(error.code||error.message):null;
        if(error&&this._rejectUnauthorized){this.destroy(error);return;}
        this._secure=true;this.secureConnecting=false;this.servername=info.servername;this.alpnProtocol=info.alpn;
        if(this._handshakeTimeout)clearTimeout(this._handshakeTimeout);this._handshakeTimeout=null;
        this.emit('secure');if(!this._serverSide)this.emit('secureConnect');
      }
      if(!this.destroyed&&state.data){const data=Buffer.from(state.data);this._plainRead+=data.length;if(!this.push(data)){this._acceptRead=false;this._parent.pause();}}
      if(!this.destroyed&&state.ended&&!this._endSeen){this._endSeen=true;this.push(null);}
    },
    _pump(){
      if(this._pumping||this.destroyed||!this._started)return;this._pumping=true;
      try{
        if(!this._secure)this._accept(host.tlsStep(this._tls,0,null));
        if(this._secure&&!this.destroyed){
          const pending=this._pendingPlain;
          if(pending&&!pending.transport){
            if(!pending.chunk.length){pending.transport=true;this._send(Buffer.alloc(0),error=>this._completePlain(error));}
            else{const state=host.tlsStep(this._tls,1,pending.chunk);if(state.consumed){if(state.consumed!==pending.chunk.length)throw coded('ERR_TLS_PARTIAL_WRITE','TLS engine only consumed part of a write');this._plainWritten+=state.consumed;pending.transport=true;this._send(state.output,error=>this._completePlain(error));state.output=null;}this._accept(state);}
          }
          if(this._finalWait){const callback=this._finalWait;this._finalWait=null;this._shutdown(callback);}
          while(!this.destroyed&&this._acceptRead&&!this._endSeen){const state=host.tlsStep(this._tls,3,null);this._accept(state);if(!state.data)break;}
        }
      }finally{this._pumping=false;}
    },
    _completePlain(error){const pending=this._pendingPlain;if(!pending)return;this._pendingPlain=null;pending.callback(error);},
    _send(data,callback){if(!data?.length){if(callback)process.nextTick(()=>callback());return;}this._cipherQueue.push({data,callback});this._flushCipher();},
    _flushCipher(){
      if(this._cipherActive||!this._cipherQueue.length||this.destroyed)return;const entry=this._cipherQueue.shift();this._cipherActive=entry;
      try{this._parent.write(Buffer.from(entry.data),host.asyncContextBind(error=>{if(this._cipherActive!==entry)return;this._cipherActive=null;entry.callback?.(error);if(error)this.destroy(error);else this._flushCipher();}));}catch(error){this._cipherActive=null;entry.callback?.(error);this.destroy(error);}
    },
    _destroy(error,callback){
      if(this._handshakeTimeout)clearTimeout(this._handshakeTimeout);this._abortHandle?.[Symbol.dispose]();this._parent.removeListener('data',this._onData);this._parent.removeListener('end',this._onEnd);
      const failure=error??coded('ERR_STREAM_DESTROYED','TLS socket destroyed');
      for(const entry of this._cipherQueue.splice(0))if(entry.callback)process.nextTick(()=>entry.callback(failure));
      if(this._pendingPlain&&!this._pendingPlain.transport)this._completePlain(failure);
      if(this._finalWait){const done=this._finalWait;this._finalWait=null;done(failure);}
      if(this._tls){host.tlsClose(this._tls);this._tls=null;}
      this._closeHadError=!!error;if(!this._nativeClosed)this._parent.destroy(error);
      callback(error);this._destroyDone=true;this._closeIfReady();
    },
    _closeIfReady(){if(this._nativeClosed&&this._destroyDone&&!this._closeScheduled){this._closeScheduled=true;process.nextTick(()=>this.emit('close',this._closeHadError));}},
    _detach(){this._parent.removeListener('error',this._onError);this._parent.removeListener('close',this._onClose);this._parent.removeListener('connect',this._onConnect);if(this._onTimeout)this._parent.removeListener('timeout',this._onTimeout);},
    _certificate(value){if(value.raw)value.raw=Buffer.from(value.raw);return value;},
    getPeerCertificate(detailed=false){if(detailed)unsupported('detailed certificate chain');return this._tls?this._certificate(host.tlsInfo(this._tls).peer):null;},
    getCertificate(){return this._tls?this._certificate(host.tlsInfo(this._tls).certificate):null;},getCipher(){return this._tls?host.tlsInfo(this._tls).cipher:undefined;},getProtocol(){return this._tls?host.tlsInfo(this._tls).protocol:null;},
    getFinished(){const value=this._tls?host.tlsInfo(this._tls).finished:undefined;return value?Buffer.from(value):value;},getPeerFinished(){const value=this._tls?host.tlsInfo(this._tls).peerFinished:undefined;return value?Buffer.from(value):value;},
    isSessionReused(){return this._tls?host.tlsInfo(this._tls).reused:null;},
    exportKeyingMaterial(length,label,context){if(!this._tls||!this._secure)throw coded('ERR_TLS_INVALID_STATE','TLS socket is not established');if(typeof label!=='string')throw invalid('label');return Buffer.from(host.tlsExportKey(this._tls,length,label,context));},
    getSession(){return unsupported('session extraction');},getTLSTicket(){return unsupported('ticket extraction');},getPeerX509Certificate(){return unsupported('X509 object');},getX509Certificate(){return unsupported('X509 object');},getEphemeralKeyInfo(){return unsupported('ephemeral key details');},getSharedSigalgs(){return unsupported('shared signature algorithms');},setMaxSendFragment(){return unsupported('max fragment');},renegotiate(){return unsupported('renegotiation');},disableRenegotiation(){return this;},enableTrace(){return unsupported('trace');},setServername(){return unsupported('post-construction SNI');},setSession(){return unsupported('post-construction session');},setKeyCert(){return unsupported('key/cert replacement');},
  }));
  class Server extends net.Server {
    constructor(options={},listener){
      if(typeof options==='function'){listener=options;options={};}if(options===null||typeof options!=='object')throw invalid('options');
      if(listener!==undefined&&typeof listener!=='function')throw invalid('secureConnectionListener');
      for(const name of ['SNICallback','ALPNCallback','pskCallback','pskIdentityHint'])if(options[name]!==undefined)unsupported(name);
      super({allowHalfOpen:true,pauseOnConnect:options.pauseOnConnect,noDelay:options.noDelay,keepAlive:options.keepAlive,keepAliveInitialDelay:options.keepAliveInitialDelay,highWaterMark:options.highWaterMark});
      this._tlsOptions={...options};this._secureContext=createSecureContext({...options,honorCipherOrder:options.honorCipherOrder??true});
      this.on('connection',socket=>{const secure=new TLSSocket(socket,{...this._tlsOptions,secureContext:this._secureContext,isServer:true,handshakeTimeout:options.handshakeTimeout??120000});secure.server=this;let ready=false;secure.once('secure',()=>{ready=true;this.emit('secureConnection',secure);});secure.on('error',error=>{if(!ready)this.emit('tlsClientError',error,secure);});});
      if(listener)this.on('secureConnection',listener);
    }
    setSecureContext(options){const context=createSecureContext({...options,honorCipherOrder:options.honorCipherOrder??true});this._secureContext=context;}
    addContext(){return unsupported('SNI context routing');}getTicketKeys(){return unsupported('server ticket keys');}setTicketKeys(){return unsupported('server ticket keys');}
  }
  function connect(...args){
    const callback=typeof args.at(-1)==='function'?args.pop():undefined;let options;
    if(args[0]!==null&&typeof args[0]==='object')options={...args[0]};
    else if(typeof args[0]==='string'&&Number.isNaN(Number(args[0])))options={...args[1],path:args[0]};
    else{const hostName=typeof args[1]==='string'?args[1]:undefined;options={...(hostName?args[2]:args[1]),port:args[0],...(hostName?{host:hostName}:{})};}
    const socket=new TLSSocket(options.socket,{...options,isServer:false});if(callback)socket.once('secureConnect',callback);
    if(!options.socket)socket._parent.connect({...options,signal:undefined});socket._start();return socket;
  }
  const mod={TLSSocket,Server,SecureContext,connect,createServer:(options,listener)=>new Server(options,listener),createSecureContext,checkServerIdentity,rootCertificates,DEFAULT_CIPHERS:defaultCiphers,DEFAULT_MIN_VERSION:'TLSv1.2',DEFAULT_MAX_VERSION:'TLSv1.3'};return mod;
})

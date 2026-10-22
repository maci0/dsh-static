((host, {Duplex}, Buffer) => {
  const destroyed=()=>Object.assign(new Error('Socket closed before the operation completed'),{code:'ERR_STREAM_DESTROYED'});
  const unsupported=name=>{throw Object.assign(new Error(`Socket ${name} is not implemented`),{code:'ERR_NOT_IMPLEMENTED'});};
  return class UpgradeSocket extends Duplex {
    constructor(id,options={},transport=host){
      super({allowHalfOpen:false,...options});this._transport=transport;this._id=id;this._nativeClosed=false;this._pendingWrite=null;this._pendingFinish=null;
      this._halfClose=()=>{if(!this.allowHalfOpen&&!this.writableEnded&&!this.destroyed)this.end();};this.once('end',this._halfClose);
    }
    _read(){if(!this.destroyed)this._transport.sockControl(this._id,'read',true);}
    _write(chunk,encoding,callback){
      const complete=host.asyncContextBind(error=>{if(this._pendingWrite!==complete)return;this._pendingWrite=null;callback(error);});
      this._pendingWrite=complete;
      try{this._transport.sockWrite(this._id,chunk,complete);}catch(error){complete(error);}
    }
    _writev(chunks,callback){this._write(Buffer.concat(chunks.map(entry=>entry.chunk)),'buffer',callback);}
    _final(callback){
      const complete=host.asyncContextBind(error=>{if(this._pendingFinish!==complete)return;this._pendingFinish=null;callback(error);});
      this._pendingFinish=complete;
      try{this._transport.sockEnd(this._id,complete);}catch(error){complete(error);}
    }
    _destroy(error,callback){
      const pending=[this._pendingWrite,this._pendingFinish];
      this._transport.sockDestroy(this._id);this._nativeClosed=true;
      for(const complete of pending)if(complete)complete(error||destroyed());
      callback(error);
    }
    _maybeClose(){if(this._nativeClosed&&!this.destroyed)this.destroy();}
    _push(bytes){if(!this.destroyed&&!this.push(Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)))this._transport.sockControl(this._id,'read',false);}
    _end(){if(!this.destroyed)this.push(null);}
    _nativeClose(){this._nativeClosed=true;this.destroy();}
    pause(){if(!this.destroyed)this._transport.sockControl(this._id,'read',false);return super.pause();}
    resume(){if(!this.destroyed)this._transport.sockControl(this._id,'read',true);return super.resume();}
    setNoDelay(enable=true){if(!this.destroyed)this._transport.sockControl(this._id,'noDelay',!!enable);return this;}
    setTimeout(milliseconds,callback){
      if(typeof milliseconds!=='number'||!Number.isFinite(milliseconds)||milliseconds<0)throw Object.assign(new RangeError('Invalid socket timeout'),{code:'ERR_OUT_OF_RANGE'});
      if(callback!==undefined){if(typeof callback!=='function')throw Object.assign(new TypeError('Invalid timeout callback'),{code:'ERR_INVALID_ARG_TYPE'});this.once('timeout',callback);}
      if(!this.destroyed)this._transport.sockControl(this._id,'timeout',milliseconds);return this;
    }
    ref(){return unsupported('ref');}
    unref(){return unsupported('unref');}
    setKeepAlive(){return unsupported('setKeepAlive');}
  };
})

// Stream validation/flush conventions follow Node 26.12.0 lib/zlib.js (vendor/node/LICENSE).
((host, streams, Buffer) => {
  'use strict';
  const {Transform}=streams;
  const constants={...host.codecConstants(),Z_DEFAULT_WINDOWBITS:15,Z_MIN_WINDOWBITS:8,Z_MAX_WINDOWBITS:15,
    Z_MIN_CHUNK:64,Z_MAX_CHUNK:Infinity,Z_DEFAULT_CHUNK:16384,Z_MIN_MEMLEVEL:1,Z_MAX_MEMLEVEL:9,Z_DEFAULT_MEMLEVEL:8,
    Z_MIN_LEVEL:-1,Z_MAX_LEVEL:9,Z_DEFAULT_LEVEL:-1,ZSTD_COMPRESS:10,ZSTD_DECOMPRESS:11};
  const invalid=(name,value)=>Object.assign(new TypeError(`Invalid ${name}: ${String(value)}`),{code:'ERR_INVALID_ARG_TYPE'});
  const range=name=>Object.assign(new RangeError(`${name} is out of range`),{code:'ERR_OUT_OF_RANGE'});
  const number=(value,name,min,max,fallback)=>{
    if(value===undefined||Number.isNaN(value))return fallback;
    if(typeof value!=='number')throw invalid(name,value);
    if(value<min||value>max)throw range(name);
    return value;
  };
  function bytes(value,name='buffer',strings=true){
    if(strings&&typeof value==='string')return Buffer.from(value);
    if(value instanceof Uint8Array)return value;
    if(ArrayBuffer.isView(value))return new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
    if(value instanceof ArrayBuffer)return new Uint8Array(value);
    throw invalid(name,value);
  }
  function optionsFor(kind,compressing,options){
    if(options==null)options={};
    const zstd=kind===4;
    const bound=zstd?2:5;
    const flush=number(options.flush,'options.flush',0,bound,0);
    const finishFlush=number(options.finishFlush,'options.finishFlush',0,bound,zstd?2:4);
    const chunkSize=number(options.chunkSize,'options.chunkSize',64,Number.MAX_SAFE_INTEGER,16384);
    const maxOutputLength=number(options.maxOutputLength,'options.maxOutputLength',1,Number.MAX_SAFE_INTEGER,Buffer.kMaxLength??2147483647);
    if(!Number.isInteger(chunkSize)||!Number.isInteger(maxOutputLength))throw range('options.chunkSize or maxOutputLength');
    const dictionary=options.dictionary===undefined?null:bytes(options.dictionary,'options.dictionary',false);
    const config={dictionary,params:[],pledgedSrcSize:null,reject:options.rejectGarbageAfterEnd===true};
    if(zstd){
      const params=options.params;
      const maximum=compressing?402:100;
      if(params)for(const key of Object.keys(params)){
        const index=+key,value=params[key];
        if(!Number.isInteger(index)||index<0||index>maximum)throw Object.assign(new RangeError(`Invalid Zstd parameter ${key}`),{code:'ERR_ZSTD_INVALID_PARAM'});
        if(typeof value!=='number'&&typeof value!=='boolean')throw invalid('options.params[key]',value);
        config.params.push(index,Number(value)|0);
      }
      if(options.pledgedSrcSize!==undefined){
        const value=options.pledgedSrcSize;
        if(typeof value!=='number')throw invalid('options.pledgedSrcSize',value);
        if(!Number.isSafeInteger(value)||value<0)throw range('options.pledgedSrcSize');
        config.pledgedSrcSize=value;
      }
    }else{
      config.level=Math.trunc(number(options.level,'options.level',-1,9,-1));
      config.memLevel=Math.trunc(number(options.memLevel,'options.memLevel',1,9,8));
      config.strategy=Math.trunc(number(options.strategy,'options.strategy',0,4,0));
      config.windowBits=!compressing&&kind!==1&&(options.windowBits==null||options.windowBits===0)?0:Math.trunc(number(options.windowBits,'options.windowBits',kind===2&&compressing?9:8,15,15));
      if(kind===1&&compressing&&config.windowBits===8)config.windowBits=9;
    }
    return {kind,compressing,config,flush:Math.trunc(flush),finishFlush:Math.trunc(finishFlush),chunkSize,maxOutputLength,info:options.info===true};
  }
  const slots=new WeakMap(),flushes=new WeakMap();
  const stateOf=stream=>{const state=slots.get(stream);if(!state)throw invalid('codec receiver',stream);return state;};
  function output(stream,result){
    stream.bytesWritten+=result[1];
    const data=result[0];return Buffer.from(data.buffer,data.byteOffset,data.byteLength);
  }
  class Codec extends Transform {
    constructor(kind,compressing,options){
      const spec=optionsFor(kind,compressing,options);
      super(options??{});
      const native=host.codecCreate(kind,compressing?1:0,spec.config);
      slots.set(this,{...spec,native,closed:false});this.bytesWritten=0;
      globalThis[Symbol.for('dsh.clone-markers')].markAsUncloneable(this);
    }
    _transform(chunk,encoding,callback){
      const state=stateOf(this),flush=flushes.get(chunk)??state.flush;
      try{host.codecUpdate(state.native,bytes(chunk),flush,Number.MAX_SAFE_INTEGER,(error,result)=>{
        if(error){callback(error);return;}
        try{const data=output(this,result);if(data.length)this.push(data);callback();}catch(error){callback(error);}
      });}catch(error){callback(error);}
    }
    _flush(callback){
      const state=stateOf(this);
      try{host.codecUpdate(state.native,new Uint8Array(),state.finishFlush,Number.MAX_SAFE_INTEGER,(error,result)=>{
        if(error){callback(error);return;}
        try{const data=output(this,result);if(data.length)this.push(data);callback();}catch(error){callback(error);}
      });}catch(error){callback(error);}
    }
    _destroy(error,callback){const state=stateOf(this);if(!state.closed){state.closed=true;host.codecClose(state.native);}callback(error);}
    close(callback){
      if(callback){if(typeof callback!=='function')throw invalid('callback',callback);if(this.closed)queueMicrotask(callback);else this.once('close',callback);}
      this.destroy();
    }
    flush(kind,callback){
      const state=stateOf(this);
      if(typeof kind==='function'){callback=kind;kind=undefined;}
      kind=number(kind,'kind',0,state.kind===4?2:5,state.kind===4?1:3);
      if(this.writableFinished){if(callback)queueMicrotask(callback);return;}
      if(this.writableEnded){if(callback)this.once('end',callback);return;}
      const chunk=Buffer.alloc(0);flushes.set(chunk,Math.trunc(kind));this.write(chunk,'',callback);
    }
    reset(){host.codecReset(stateOf(this).native);}
    params(){throw Object.assign(new Error('Codec parameter changes are not implemented'),{code:'ERR_NOT_IMPLEMENTED'});}
    _processChunk(chunk,flush,callback){
      const state=stateOf(this);
      if(callback){
        host.codecUpdate(state.native,bytes(chunk),flush,state.maxOutputLength,(error,result)=>{
          if(error){this.close();callback(error);return;}
          const data=output(this,result);this.close();callback(null,data);
        });return;
      }
      try{return output(this,host.codecUpdate(state.native,bytes(chunk),flush,state.maxOutputLength,null));}finally{this.close();}
    }
  }
  const result={constants,codes:{}};
  for(const [name,value]of Object.entries(constants))if(/^Z_(?:OK|STREAM_END|NEED_DICT|ERRNO|STREAM_ERROR|DATA_ERROR|MEM_ERROR|BUF_ERROR|VERSION_ERROR)$/.test(name)){result.codes[name]=value;result.codes[value]=name;}
  const classes=[['Deflate',0,true],['Inflate',0,false],['DeflateRaw',1,true],['InflateRaw',1,false],['Gzip',2,true],['Gunzip',2,false],['Unzip',3,false],['ZstdCompress',4,true],['ZstdDecompress',4,false]];
  for(const [name,kind,compressing]of classes){
    const Constructor=class extends Codec{constructor(options){super(kind,compressing,options);}};
    Object.defineProperty(Constructor,'name',{value:name});result[name]=Constructor;result['create'+name]=options=>new Constructor(options);
    const api=name[0].toLowerCase()+name.slice(1);
    result[api+'Sync']=(input,options)=>{
      const data=bytes(input),engine=new Constructor(options),state=stateOf(engine);
      const buffer=engine._processChunk(data,state.finishFlush);
      return state.info?{buffer,engine}:buffer;
    };
    result[api]=(input,options,callback)=>{
      if(typeof options==='function'){callback=options;options=undefined;}
      if(typeof callback!=='function')throw invalid('callback',callback);
      const data=bytes(input),engine=new Constructor(options),state=stateOf(engine);
      host.codecUpdate(state.native,data,state.finishFlush,state.maxOutputLength,(error,value)=>{
        if(error){engine.close();callback(error);return;}
        const buffer=output(engine,value);engine.close();callback(null,state.info?{buffer,engine}:buffer);
      });
    };
  }
  result.crc32=(data,value=0)=>{
    if(typeof value!=='number')throw invalid('value',value);
    if(!Number.isInteger(value)||value<0||value>4294967295)throw range('value');
    return host.codecCrc(bytes(data,'data'),value);
  };
  for(const name of ['BrotliCompress','BrotliDecompress']){
    const fail=()=>{throw Object.assign(new Error('Brotli transport is not implemented'),{code:'ERR_NOT_IMPLEMENTED'});};
    result[name]=class{constructor(){fail();}};result['create'+name]=fail;
    const api=name[0].toLowerCase()+name.slice(1);result[api]=fail;result[api+'Sync']=fail;
  }
  return result;
})

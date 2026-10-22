// User/resource timing follows Node 26.12.0 internal/perf; vendor/node/LICENSE.
((host)=>{
  const origin=host.performanceOrigin(),entryState=new WeakMap(),listState=new WeakMap(),token=Symbol('performance entry');
  const observers=new Set(),pending=new Set(),markTimings=new Map();
  const buffers={mark:[],measure:[],resource:[]},supported=Object.freeze(['mark','measure','resource']);
  const reserved=new Set(['nodeStart','v8Start','environment','loopStart','loopExit','bootstrapComplete']);
  let dispatchPending=false,resourceLimit=250,overflowPending=false,overflow=[];
  const coded=(code,message,Type=TypeError)=>Object.assign(new Type(message),{code});
  const missing=name=>coded('ERR_MISSING_ARGS',`The "${name}" argument must be specified`);
  const unsupported=name=>{throw coded('ERR_NOT_IMPLEMENTED',`perf_hooks ${name} is not implemented`,Error)};
  const state=(entry,type)=>{const value=entryState.get(entry);if(!value||type&&value.type!==type)throw coded('ERR_INVALID_THIS','Invalid performance entry receiver');return value};
  const sorted=entries=>entries.slice().sort((a,b)=>a.startTime-b.startTime);
  const filter=(entries,name,type)=>sorted(entries.filter(entry=>(name===undefined||entry.name===name)&&(type===undefined||entry.entryType===type)));
  const all=()=>[...buffers.mark,...buffers.measure,...buffers.resource];
  const now=()=>{const time=host.hrtime();return(time[0]-origin[1])*1000+(time[1]-origin[2])/1e6};
  const object=(value,name)=>{if(!value||typeof value!=='object'||Array.isArray(value))throw coded('ERR_INVALID_ARG_TYPE',`${name} must be an object`)};
  const timestamp=value=>{if(typeof value!=='number')throw coded('ERR_INVALID_ARG_TYPE','startTime must be a number');if(value<0)throw coded('ERR_PERFORMANCE_INVALID_TIMESTAMP',`${value} is not a valid timestamp`);return value};
  const detail=value=>value==null?null:structuredClone(value);
  class PerformanceEntry{
    constructor(secret,name,type,startTime,duration){if(secret!==token)throw coded('ERR_ILLEGAL_CONSTRUCTOR','Illegal constructor');entryState.set(this,{name,type,startTime,duration})}
    get name(){return state(this).name}
    get entryType(){return state(this).type}
    get startTime(){return state(this).startTime}
    get duration(){return state(this).duration}
    toJSON(){return{name:this.name,entryType:this.entryType,startTime:this.startTime,duration:this.duration}}
  }
  class PerformanceMark extends PerformanceEntry{
    constructor(name,options){if(!arguments.length)throw missing('name');name=`${name}`;if(reserved.has(name))throw coded('ERR_INVALID_ARG_VALUE','Invalid performance mark name');if(options!=null)object(options,'options');const start=timestamp(options?.startTime??now());markTimings.set(name,start);const copied=detail(options?.detail);super(token,name,'mark',start,0);state(this).detail=copied}
    get detail(){return state(this,'mark').detail}
    toJSON(){return{...super.toJSON(),detail:this.detail}}
  }
  class PerformanceMeasure extends PerformanceEntry{
    constructor(secret,name,start,duration,detail){if(secret!==token)throw coded('ERR_ILLEGAL_CONSTRUCTOR','Illegal constructor');super(token,name,'measure',start,duration);state(this).detail=detail}
    get detail(){return state(this,'measure').detail}
    toJSON(){return{...super.toJSON(),detail:this.detail}}
  }
  const timing=entry=>state(entry,'resource').timing;
  const resourceFields={workerStart:'finalServiceWorkerStartTime',redirectStart:'redirectStartTime',redirectEnd:'redirectEndTime',fetchStart:'postRedirectStartTime',requestStart:'finalNetworkRequestStartTime',finalResponseHeadersStart:'finalNetworkResponseStartTime',responseEnd:'endTime',encodedBodySize:'encodedBodySize',decodedBodySize:'decodedBodySize'};
  const connectionFields={domainLookupStart:'domainLookupStartTime',domainLookupEnd:'domainLookupEndTime',connectStart:'connectionStartTime',connectEnd:'connectionEndTime',secureConnectionStart:'secureConnectionStartTime',nextHopProtocol:'ALPNNegotiatedProtocol'};
  class PerformanceResourceTiming extends PerformanceEntry{
    constructor(secret,name,info,initiator,cacheMode,bodyInfo,status,delivery){if(secret!==token)throw coded('ERR_ILLEGAL_CONSTRUCTOR','Illegal constructor');super(token,name,'resource');Object.assign(state(this),{timing:info,initiator,cacheMode,bodyInfo,status,delivery})}
    get name(){return state(this,'resource').name}
    get startTime(){return timing(this).startTime}
    get duration(){const value=timing(this);return value.endTime-value.startTime}
    get initiatorType(){return state(this,'resource').initiator}
    get firstInterimResponseStart(){return timing(this).firstInterimNetworkResponseStartTime??0}
    get responseStart(){const value=timing(this);return value.firstInterimNetworkResponseStartTime||value.finalNetworkResponseStartTime}
    get transferSize(){return state(this,'resource').cacheMode==='local'?0:this.encodedBodySize+300}
    get deliveryType(){return state(this,'resource').delivery}
    get responseStatus(){return state(this,'resource').status}
    get renderBlockingStatus(){return timing(this).renderBlocking===true?'blocking':'non-blocking'}
    get contentType(){return state(this,'resource').bodyInfo?.contentType??''}
    get contentEncoding(){return state(this,'resource').bodyInfo?.contentEncoding??''}
    toJSON(){const result=super.toJSON();for(const key of ['initiatorType','nextHopProtocol','workerStart','redirectStart','redirectEnd','fetchStart','domainLookupStart','domainLookupEnd','connectStart','connectEnd','secureConnectionStart','requestStart','finalResponseHeadersStart','firstInterimResponseStart','responseStart','responseEnd','transferSize','encodedBodySize','decodedBodySize','deliveryType','responseStatus','renderBlockingStatus','contentType','contentEncoding'])result[key]=this[key];return result}
  }
  for(const [name,key]of Object.entries(resourceFields))Object.defineProperty(PerformanceResourceTiming.prototype,name,{get(){return timing(this)[key]},enumerable:true,configurable:true});
  for(const [name,key]of Object.entries(connectionFields))Object.defineProperty(PerformanceResourceTiming.prototype,name,{get(){return timing(this).finalConnectionTimingInfo?.[key]},enumerable:true,configurable:true});
  for(const Constructor of [PerformanceEntry,PerformanceMark,PerformanceMeasure,PerformanceResourceTiming]){
    Object.defineProperty(Constructor.prototype,Symbol.toStringTag,{value:Constructor.name,configurable:true});
    for(const name of Object.getOwnPropertyNames(Constructor.prototype))if(name!=='constructor')Object.defineProperty(Constructor.prototype,name,{enumerable:true});
  }
  class PerformanceObserverEntryList{
    constructor(secret,entries){if(secret!==token)throw coded('ERR_ILLEGAL_CONSTRUCTOR','Illegal constructor');listState.set(this,sorted(entries))}
    getEntries(){if(!listState.has(this))throw coded('ERR_INVALID_THIS','Invalid performance list receiver');return listState.get(this).slice()}
    getEntriesByType(type){if(!arguments.length)throw missing('type');return filter(this.getEntries(),undefined,`${type}`)}
    getEntriesByName(name,type){if(!arguments.length)throw missing('name');return filter(this.getEntries(),`${name}`,type??undefined)}
  }
  const observerState=new WeakMap();
  function schedule(){if(dispatchPending)return;dispatchPending=true;setImmediate(()=>{dispatchPending=false;const batch=[...pending];pending.clear();for(const observer of batch){const value=observerState.get(observer),entries=observer.takeRecords();if(entries.length)Reflect.apply(value.callback,observer,[new PerformanceObserverEntryList(token,entries),observer])}})}
  function enqueue(entry){for(const observer of observers){const value=observerState.get(observer);if(value.types.has(entry.entryType)){value.entries.push(entry);pending.add(observer)}}if(pending.size)schedule()}
  class PerformanceObserver{
    constructor(callback){if(typeof callback!=='function')throw coded('ERR_INVALID_ARG_TYPE','callback must be a function');observerState.set(this,{callback,types:new Set(),entries:[],mode:undefined})}
    observe(options={}){
      object(options,'options');const value=observerState.get(this);if(!value)throw coded('ERR_INVALID_THIS','Invalid observer receiver');const{entryTypes,type,buffered}=options;
      if(entryTypes===undefined&&type===undefined)throw missing('options.entryTypes or options.type');
      if(entryTypes!=null&&type!=null)throw coded('ERR_INVALID_ARG_VALUE','entryTypes and type cannot be used together');
      const mode=entryTypes!==undefined?'multiple':'single';if(value.mode&&value.mode!==mode)throw new DOMException('PerformanceObserver cannot change observation mode','InvalidModificationError');value.mode=mode;
      if(mode==='multiple'){if(!Array.isArray(entryTypes))throw coded('ERR_INVALID_ARG_TYPE','entryTypes must be an array');value.types=new Set(entryTypes.filter(type=>supported.includes(type)))}
      else{if(!supported.includes(type))return;value.types.add(type);if(buffered){value.entries.push(...filter(all(),undefined,type));pending.add(this);schedule()}}
      if(value.types.size)observers.add(this);else this.disconnect();
    }
    takeRecords(){const value=observerState.get(this);if(!value)throw coded('ERR_INVALID_THIS','Invalid observer receiver');const result=value.entries;value.entries=[];return result}
    disconnect(){const value=observerState.get(this);if(!value)throw coded('ERR_INVALID_THIS','Invalid observer receiver');observers.delete(this);pending.delete(this);value.entries=[];value.types.clear();value.mode=undefined}
  }
  Object.defineProperty(PerformanceObserver,'supportedEntryTypes',{value:supported,enumerable:true});
  const getMark=name=>{if(name===undefined)return;if(typeof name==='number')return timestamp(name);name=`${name}`;if(reserved.has(name))return unsupported('nodeTiming marks');if(!markTimings.has(name))throw new DOMException(`The "${name}" performance mark has not been set`,'SyntaxError');return markTimings.get(name)};
  let performance;
  function bufferResource(entry){
    if(buffers.resource.length<resourceLimit&&!overflowPending){buffers.resource.push(entry);return}
    overflow.push(entry);if(overflowPending)return;overflowPending=true;
    setImmediate(()=>{while(overflow.length){const before=overflow.length;performance.dispatchEvent(new Event('resourcetimingbufferfull'));const count=Math.max(Math.min(resourceLimit-buffers.resource.length,overflow.length),0);buffers.resource.push(...overflow.splice(0,count));if(overflow.length===before)overflow=[]}overflowPending=false});
  }
  class Performance extends EventTarget{
    #handler=null;
    constructor(secret){super();if(secret!==token)throw coded('ERR_ILLEGAL_CONSTRUCTOR','Illegal constructor')}
    get timeOrigin(){return origin[0]}
    now(){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');return now()}
    mark(name,options){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(!arguments.length)throw missing('name');const entry=new PerformanceMark(name,options);enqueue(entry);buffers.mark.push(entry);return entry}
    measure(name,startOrOptions,endMark){
      if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(!arguments.length)throw missing('name');if(typeof name!=='string')throw coded('ERR_INVALID_ARG_TYPE','name must be a string');
      startOrOptions??=0;let start,end,duration,valid=false;
      if(typeof startOrOptions==='object'){({start,end,duration}=startOrOptions);valid=start!==undefined||end!==undefined}
      if(valid&&(endMark!==undefined||start!==undefined&&end!==undefined&&duration!==undefined))throw coded('ERR_PERFORMANCE_MEASURE_INVALID_OPTIONS','Invalid measure options');
      if(endMark!==undefined)end=getMark(endMark);else if(valid&&end!==undefined)end=getMark(end);else if(valid&&start!==undefined&&duration!==undefined)end=getMark(start)+getMark(duration);else end=now();
      if(typeof startOrOptions==='string')start=getMark(startOrOptions);else if(valid&&start!==undefined)start=getMark(start);else if(valid&&duration!==undefined&&end!==undefined)start=end-getMark(duration);else start=0;
      const entry=new PerformanceMeasure(token,name,start,end-start,detail(startOrOptions?.detail));enqueue(entry);buffers.measure.push(entry);return entry;
    }
    markResourceTiming(info,url,initiator,global,cacheMode,bodyInfo,status,delivery=''){
      if(cacheMode!==''&&cacheMode!=='local')throw coded('ERR_INTERNAL_ASSERTION',"cache must be an empty string or 'local'",Error);
      const entry=new PerformanceResourceTiming(token,url,info,initiator,cacheMode,bodyInfo,status,delivery);enqueue(entry);bufferResource(entry);return entry;
    }
    getEntries(){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');return sorted(all())}
    getEntriesByName(name,type){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(!arguments.length)throw missing('name');return filter(all(),`${name}`,type===undefined?undefined:`${type}`)}
    getEntriesByType(type){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(!arguments.length)throw missing('type');return filter(all(),undefined,`${type}`)}
    clearMarks(name){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(name!==undefined){name=`${name}`;if(reserved.has(name))throw coded('ERR_INVALID_ARG_VALUE','Invalid performance mark name');markTimings.delete(name)}else markTimings.clear();buffers.mark=name===undefined?[]:buffers.mark.filter(entry=>entry.name!==name)}
    clearMeasures(name){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');buffers.measure=name===undefined?[]:buffers.measure.filter(entry=>entry.name!==`${name}`)}
    clearResourceTimings(name){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');buffers.resource=name===undefined?[]:buffers.resource.filter(entry=>entry.name!==`${name}`)}
    setResourceTimingBufferSize(size){if(this!==performance)throw coded('ERR_INVALID_THIS','Invalid performance receiver');if(!arguments.length)throw missing('maxSize');resourceLimit=(+size)>>>0}
    get onresourcetimingbufferfull(){return this.#handler}
    set onresourcetimingbufferfull(value){if(this.#handler)this.removeEventListener('resourcetimingbufferfull',this.#handler);this.#handler=typeof value==='function'?value:null;if(this.#handler)this.addEventListener('resourcetimingbufferfull',this.#handler)}
    eventLoopUtilization(){return unsupported('eventLoopUtilization')}
    timerify(){return unsupported('timerify')}
  }
  performance=new Performance(token);
  const result={performance,Performance,PerformanceEntry,PerformanceMark,PerformanceMeasure,PerformanceResourceTiming,PerformanceObserver,PerformanceObserverEntryList,monitorEventLoopDelay:()=>unsupported('monitorEventLoopDelay'),constants:{}};
  for(const name of ['performance','Performance','PerformanceEntry','PerformanceMark','PerformanceMeasure','PerformanceResourceTiming','PerformanceObserver'])Object.defineProperty(globalThis,name,{value:result[name],writable:true,configurable:true});
  return result;
})

((host)=>{
  const token=Symbol('WebAssembly native resource'),buffers=new WeakMap();
  const cloneMarkers=globalThis[Symbol.for('dsh.clone-markers')];
  const mark=value=>cloneMarkers.markAsUncloneable(value);
  const unavailable=name=>{throw Object.assign(new Error(`WebAssembly ${name} is not implemented`),{code:'ERR_NOT_IMPLEMENTED'})};
  class CompileError extends Error{}class LinkError extends Error{}class RuntimeError extends Error{}
  for(const Type of [CompileError,LinkError,RuntimeError])Object.defineProperty(Type.prototype,'name',{value:Type.name,writable:true,configurable:true});
  host.wasmErrors(CompileError,LinkError,RuntimeError);
  const bytes=source=>{
    if(source instanceof ArrayBuffer)return new Uint8Array(source);
    if(ArrayBuffer.isView(source)&&!(source instanceof DataView))return new Uint8Array(source.buffer,source.byteOffset,source.byteLength);
    throw new TypeError('WebAssembly source must be a BufferSource');
  };
  const options=value=>{if(value?.builtins?.length||value?.importedStringConstants!==undefined)unavailable('compilation options')};
  let nativeModule;
  class Module{
    #native;#bytes;
    constructor(source,compileOptions){options(compileOptions);this.#bytes=bytes(source).slice();this.#native=host.wasmModule(this.#bytes);cloneMarkers.registerClone(this,()=>new Module(this.#bytes));cloneMarkers.registerSerializer(this,'WebAssembly.Module',()=>this.#bytes)}
    static{nativeModule=value=>value.#native}
    static imports(module){return host.wasmModuleInfo(module.#native,true)}
    static exports(module){return host.wasmModuleInfo(module.#native,false)}
    static customSections(module,name){
      const source=module.#bytes;name=`${name}`;const found=[];let position=8;
      const integer=()=>{let result=0,shift=0,byte;do{byte=source[position++];result+=(byte&127)*2**shift;shift+=7}while(byte&128);return result};
      while(position<source.length){const kind=source[position++],length=integer(),end=position+length;if(kind===0){const size=integer(),sectionName=new TextDecoder().decode(source.subarray(position,position+size));position+=size;if(sectionName===name)found.push(source.slice(position,end).buffer)}position=end}return found;
    }
  }
  cloneMarkers.registerDeserializer('WebAssembly.Module',source=>new Module(source));
  const index=(value,name)=>{const number=+value;if(!Number.isFinite(number)||number<0||Math.trunc(number)>0xffffffff)throw new TypeError(`WebAssembly ${name} must be a non-negative 32-bit index`);return Math.trunc(number)};
  const unsigned=value=>{const result=[];do{const byte=value&127;value=Math.floor(value/128);result.push(byte|(value?128:0))}while(value);return result};
  const section=(kind,data)=>[kind,...unsigned(data.length),...data];
  class Memory{
    #instance;
    constructor(descriptor,secret){
      mark(this);
      if(secret===token){this.#instance=descriptor;return}
      if(descriptor===null||typeof descriptor!=='object'&&typeof descriptor!=='function')throw new TypeError('WebAssembly memory descriptor must be an object');
      if(descriptor.shared||descriptor.address==='i64')unavailable('shared or memory64 storage');
      const initialValue=descriptor.initial,minimumValue=descriptor.minimum,maximumValue=descriptor.maximum;
      if(initialValue!==undefined&&minimumValue!==undefined)throw new TypeError('WebAssembly memory initial and minimum are mutually exclusive');
      const initial=index(initialValue!==undefined?initialValue:minimumValue,'memory initial'),maximum=maximumValue===undefined?undefined:index(maximumValue,'memory maximum');
      if(initial>65536||maximum!==undefined&&(maximum<initial||maximum>65536))throw new RangeError('WebAssembly memory page limit exceeded');
      // WAMR allocates the standalone memory in a real owner module.
      const binary=new Uint8Array([0,97,115,109,1,0,0,0,...section(5,[1,maximum===undefined?0:1,...unsigned(initial),...(maximum===undefined?[]:unsigned(maximum))]),...section(7,[1,6,109,101,109,111,114,121,2,0])]);
      this.#instance=host.wasmInstantiate(host.wasmModule(binary),{});
    }
    get buffer(){const buffer=host.wasmMemoryBuffer(this.#instance);buffers.set(buffer,this.#instance);return buffer}
    grow(delta){return host.wasmMemoryGrow(this.#instance,index(delta,'memory growth'))}
  }
  class Global{
    #instance;#name;
    constructor(instance,name,secret){if(secret!==token)unavailable('standalone Global construction');mark(this);this.#instance=instance;this.#name=name}
    get value(){return host.wasmGlobal(this.#instance,this.#name)}
    set value(value){host.wasmGlobal(this.#instance,this.#name,value)}
    valueOf(){return this.value}
  }
  class Table{
    #instance;#name;
    constructor(instance,name,secret){if(secret!==token)unavailable('standalone Table construction');mark(this);this.#instance=instance;this.#name=name}
    get length(){return host.wasmTable(this.#instance,this.#name)}
    get(indexValue){return host.wasmTable(this.#instance,this.#name,index(indexValue,'table index'))}
    set(){return unavailable('table mutation')}
    grow(){return unavailable('table growth')}
  }
  class Instance{
    #instance;#exports;
    constructor(module,imports={}){
      mark(this);
      const native=nativeModule(module);if(imports===null||typeof imports!=='object'&&typeof imports!=='function')throw new TypeError('WebAssembly imports must be an object');
      const instance=host.wasmInstantiate(native,imports),exports=Object.create(null);let memory;
      for(const item of Module.exports(module)){
        let value;
        if(item.kind==='function')value=host.wasmExportFunction(instance,item.name);
        else if(item.kind==='memory')value=memory??=new Memory(instance,token);
        else if(item.kind==='global')value=new Global(instance,item.name,token);
        else if(item.kind==='table')value=new Table(instance,item.name,token);
        else unavailable(`export kind ${item.kind}`);
        Object.defineProperty(exports,item.name,{value,enumerable:true});
      }
      this.#instance=instance;this.#exports=Object.freeze(exports);
    }
    get exports(){return this.#exports}
  }
  for(const Type of [Module,Instance,Memory,Global,Table])Object.defineProperty(Type.prototype,Symbol.toStringTag,{value:`WebAssembly.${Type.name}`,configurable:true});
  const api={};for(const [name,value]of Object.entries({Module,Instance,Memory,Global,Table,CompileError,LinkError,RuntimeError,
    validate(source,compileOptions){options(compileOptions);source=bytes(source);try{host.wasmModule(source);return true}catch(error){if(error instanceof CompileError)return false;throw error}},
    async compile(source,compileOptions){return new Module(source,compileOptions)},
    async instantiate(source,imports,compileOptions){if(source instanceof Module)return new Instance(source,imports);const module=new Module(source,compileOptions);return{module,instance:new Instance(module,imports)}},
    async compileStreaming(){return unavailable('streaming compilation')},
    async instantiateStreaming(){return unavailable('streaming instantiation')}
  }))Object.defineProperty(api,name,{value,writable:true,configurable:true});
  Object.defineProperty(api,Symbol.toStringTag,{value:'WebAssembly',configurable:true});return api;
})

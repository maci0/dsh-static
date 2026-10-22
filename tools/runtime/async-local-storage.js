// Frame and scope semantics follow Node 26.12.0 internal/async_local_storage (vendor/node/LICENSE).
((host) => {
  'use strict';
  const invalid=(name)=>Object.assign(new TypeError(`${name} has an invalid type`),{code:'ERR_INVALID_ARG_TYPE'});
  class RunScope {
    #storage;#prior;#disposed=false;
    constructor(storage,store){this.#storage=storage;this.#prior=storage.getStore();storage.enterWith(store);}
    dispose(){if(!this.#disposed){this.#disposed=true;this.#storage.enterWith(this.#prior);}}
    [Symbol.dispose](){this.dispose();}
  }
  return class AsyncLocalStorage {
    #defaultValue;#name;
    constructor(options={}){
      if(options===null||typeof options!=='object'||Array.isArray(options))throw invalid('options');
      this.#defaultValue=options.defaultValue;
      if(options.name!==undefined)this.#name=`${options.name}`;
    }
    get name(){return this.#name||'';}
    getStore(){const frame=host.asyncContextGet();return frame?.has(this)?frame.get(this):this.#defaultValue;}
    enterWith(store){const frame=new Map(host.asyncContextGet());frame.set(this,store);host.asyncContextSet(frame);}
    run(store,callback,...args){
      const prior=this.getStore();
      if(Object.is(prior,store))return Reflect.apply(callback,null,args);
      this.enterWith(store);
      try{return Reflect.apply(callback,null,args);}finally{this.enterWith(prior);}
    }
    exit(callback,...args){return this.run(undefined,callback,...args);}
    disable(){host.asyncContextGet()?.delete(this);}
    withScope(store){return new RunScope(this,store);}
    static bind(callback){
      if(typeof callback!=='function')throw invalid('fn');
      const bound=host.asyncContextBind(callback);
      Object.defineProperties(bound,{length:{value:callback.length,configurable:true},name:{value:'bound',configurable:true}});
      return bound;
    }
    static snapshot(){return this.bind((callback,...args)=>callback(...args));}
  };
})

import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
const run=(command,args)=>spawnSync(command,args,{encoding:'utf8',timeout:15_000})
const compare=source=>{
  const expected=run(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`])
  const actual=run(binary,['evaluate',source])
  assert.ifError(expected.error);assert.ifError(actual.error)
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  const value=JSON.parse(actual.stdout.split('\n')[0]);assert.deepEqual(value,JSON.parse(expected.stdout));return value
}

test('native ports move through postMessage and structuredClone with graph identity and their existing queues like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,MessagePort,receiveMessageOnPort})=>{
    const carrier=new MessageChannel(),leaf=new MessageChannel(),buffer=new ArrayBuffer(8),closes=[];new Uint8Array(buffer)[0]=42;
    leaf.port1.on('close',()=>closes.push('old'));leaf.port1.on('message',()=>{throw Error('old listener must not move')});leaf.port2.postMessage('queued');
    const value={port:leaf.port1,again:leaf.port1,buffer,view:new Uint8Array(buffer)};value.self=value;value.map=new Map([[leaf.port1,leaf.port1]]);
    carrier.port1.postMessage(value,[leaf.port1,buffer]);const m=receiveMessageOnPort(carrier.port2).message;
    const first=receiveMessageOnPort(m.port);leaf.port2.postMessage('after');const next=receiveMessageOnPort(m.port);
    m.port.postMessage('reply');const reply=receiveMessageOnPort(leaf.port2);leaf.port1.postMessage('dropped');const dropped=receiveMessageOnPort(leaf.port2)===undefined;
    const secondBuffer=new ArrayBuffer(4);const copy=structuredClone({port:m.port,again:m.port,buffer:secondBuffer},{transfer:new Set([m.port,secondBuffer])});
    leaf.port2.postMessage('cloned');const cloned=receiveMessageOnPort(copy.port);await new Promise(resolve=>setTimeout(resolve,10));
    console.log(JSON.stringify({port:m.port instanceof MessagePort,identity:m.port===m.again&&m.map.get(m.port)===m.port&&m.self===m,bytes:m.view[0],bufferAlias:m.view.buffer===m.buffer,detached:buffer.byteLength,
      first,next,reply,dropped,oldRef:leaf.port1.hasRef(),listeners:m.port.listenerCount('message'),closes,copy:copy.port instanceof MessagePort&&copy.port!==m.port&&copy.port===copy.again,copyDetached:secondBuffer.byteLength,cloned}));
    for(const p of [carrier.port1,carrier.port2,leaf.port1,leaf.port2,m.port,copy.port])p.close();
  });`)
})

test('native MessageEvents expose all transferred ports and preserve one-shot reply queues like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,MessagePort,receiveMessageOnPort})=>{
    const c=new MessageChannel(),leaf=new MessageChannel(),extra=new MessageChannel();leaf.port2.postMessage('before');
    const received=new Promise(resolve=>c.port2.onmessage=event=>{
      const p=event.data.port;const result={ports:event.ports.length,identity:event.ports[0]===p&&p===event.data.again,extra:event.ports[1] instanceof MessagePort,
        queued:[receiveMessageOnPort(p).message,receiveMessageOnPort(p).message],ref:p.hasRef()};
      p.postMessage({answer:42});p.close();event.ports[1].close();resolve(result);
    });
    c.port1.postMessage({port:leaf.port1,again:leaf.port1},[leaf.port1,extra.port1]);leaf.port2.postMessage('in-transit');
    const result=await received;result.reply=await new Promise(resolve=>leaf.port2.once('message',resolve));
    console.log(JSON.stringify(result));for(const p of [c.port1,c.port2,leaf.port1,leaf.port2,extra.port1,extra.port2])p.close();
  });`)
})

test('native port transfer validation and getter mutations match Node without detaching buffers on clone failure',()=>{
  compare(`return import('node:worker_threads').then(({MessageChannel,receiveMessageOnPort,markAsUntransferable,markAsUncloneable})=>{
    const results=[];
    for(const kind of ['unlisted','duplicate','source','closed','detached','unreferenced','marked-transfer','marked-clone','getter-close','getter-detach','getter-mark']){
      const c=new MessageChannel(),leaf=new MessageChannel(),buffer=new ArrayBuffer(4),events=[];let value={port:leaf.port1},transfer=[leaf.port1,buffer];
      if(kind==='unlisted')transfer=[buffer];if(kind==='duplicate')transfer.unshift(leaf.port1);if(kind==='source')transfer.unshift(c.port1);if(kind==='closed')leaf.port1.close();
      if(kind==='detached')structuredClone(leaf.port1,{transfer:[leaf.port1]}).close();if(kind==='unreferenced')value=42;
      if(kind==='marked-transfer')markAsUntransferable(leaf.port1);if(kind==='marked-clone')markAsUncloneable(leaf.port1);
      if(kind.startsWith('getter-'))value={get value(){events.push('getter');if(kind==='getter-close')leaf.port1.close();if(kind==='getter-detach')structuredClone(leaf.port1,{transfer:[leaf.port1]}).close();if(kind==='getter-mark')markAsUntransferable(leaf.port1);return leaf.port1;}};
      try{c.port1.postMessage(value,transfer);const m=receiveMessageOnPort(c.port2).message;m?.port?.close();m?.value?.close();results.push([kind,'success',buffer.byteLength,events]);}
      catch(error){results.push([kind,error.name,error.code,error instanceof DOMException,buffer.byteLength,events]);}
      for(const p of [c.port1,c.port2,leaf.port1,leaf.port2])p.close();
    }
    console.log(JSON.stringify(results));
  });`)
})

test('a native port closed by a graph getter still transfers when it is absent from that graph like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,receiveMessageOnPort})=>{
    const c=new MessageChannel(),leaf=new MessageChannel();leaf.port2.postMessage('queued');
    const received=new Promise(resolve=>c.port2.onmessage=event=>{const p=event.ports[0],first=receiveMessageOnPort(p);leaf.port2.postMessage('after');const next=receiveMessageOnPort(p);p.close();resolve({value:event.data.value,ports:event.ports.length,first,next});});
    c.port1.postMessage({get value(){leaf.port1.close();return 42;}},[leaf.port1]);console.log(JSON.stringify(await received));
    for(const p of [c.port1,c.port2,leaf.port1,leaf.port2])p.close();
  });`)
})

test('transferred native ports capture the receiving and synchronous clone async contexts like Node',()=>{
  compare(`return Promise.all([import('node:worker_threads'),import('node:async_hooks')]).then(async([{MessageChannel},{AsyncLocalStorage}])=>{
    const storage=new AsyncLocalStorage();let carrier,leaf;
    storage.run('receiver',()=>carrier=new MessageChannel());storage.run('source',()=>leaf=new MessageChannel());
    const received=new Promise(resolve=>carrier.port2.once('message',port=>resolve(port)));carrier.port1.postMessage(leaf.port1,[leaf.port1]);const port=await received;
    const done=storage.run('listener',()=>new Promise(resolve=>port.once('message',async value=>{const before=storage.getStore();await Promise.resolve();resolve([before,storage.getStore(),value]);})));
    leaf.port2.postMessage(42);const asynchronous=await done;
    const copy=storage.run('clone',()=>structuredClone(port,{transfer:[port]}));
    const synchronous=storage.run('clone-listener',()=>new Promise(resolve=>copy.once('message',()=>resolve(storage.getStore()))));leaf.port2.postMessage(43);
    console.log(JSON.stringify({asynchronous,synchronous:await synchronous}));for(const p of [carrier.port1,carrier.port2,leaf.port1,leaf.port2,port,copy])p.close();
  });`)
})

test('native transferred-port wrapper cycles release their roots and restore descriptors like Node',()=>{
  compare(`return Promise.all([import('node:worker_threads'),import('node:fs')]).then(async([{MessageChannel},fs])=>{
    const warm=new MessageChannel();warm.port1.close();warm.port2.close();await new Promise(resolve=>setTimeout(resolve,10));const before=fs.readdirSync('/proc/self/fd').length,weak=[];
    (()=>{for(let n=0;n<64;n++){const a=new MessageChannel(),b=new MessageChannel();weak.push(new WeakRef(a.port1),new WeakRef(a.port2),new WeakRef(b.port1),new WeakRef(b.port2));
      a.port1.postMessage({port:b.port2},[b.port2]);b.port1.postMessage({port:a.port2},[a.port2]);a.port1.close();b.port1.close();}})();
    let collected=false;for(let n=0;n<40;n++){await new Promise(resolve=>setTimeout(resolve,1));gc();if(weak.every(ref=>ref.deref()===undefined)){collected=true;break}}
    await new Promise(resolve=>setTimeout(resolve,10));console.log(JSON.stringify({collected,stable:fs.readdirSync('/proc/self/fd').length===before}));
  });`)
})

test('native MessagePorts serialize cyclic graphs, sparse properties, native errors, views, blobs and WebAssembly modules like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,receiveMessageOnPort})=>{
    const c=new MessageChannel(),object={answer:42},array=new Array(4);array[2]=object;array.extra=object;Object.defineProperty(array,'__proto__',{value:object,enumerable:true});
    const buffer=new ArrayBuffer(12),view=new Uint16Array(buffer,2,3),data=new DataView(buffer,1,7);view[0]=1234;
    const shared=new SharedArrayBuffer(8),sharedView=new Int32Array(shared);sharedView[0]=17;
    const error=new TypeError('native error',{cause:object});error.stack='preserved error stack';
    const module=new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0]));
    const value={object,array,buffer,view,data,shared,sharedView,error,blob:new Blob(['hello'],{type:'TEXT/PLAIN'}),dom:new DOMException('bad','NetworkError'),module,boxed:Object(17n)};
    value.self=value;value.map=new Map([[object,view]]);value.set=new Set([object,array]);value.regexp=/native/gi;value.regexpAgain=value.regexp;
    c.port1.postMessage(value,[buffer]);const first=receiveMessageOnPort(c.port2),second=receiveMessageOnPort(c.port2);const m=first.message;
    m.sharedView[0]=23;c.port1.close();c.port2.close();
    console.log(JSON.stringify({detached:buffer.detached,empty:second===undefined,cycle:m.self===m,alias:m.array[2]===m.object&&m.array.extra===m.object&&m.array.__proto__===m.object,
      hole:!Object.hasOwn(m.array,'0'),length:m.array.length,prototype:Object.getPrototypeOf(m.array)===Array.prototype,map:m.map.get(m.object)===m.view,set:m.set.has(m.object)&&m.set.has(m.array),regexp:m.regexp===m.regexpAgain&&m.regexp.flags==='gi',
      buffer:m.view.buffer===m.buffer&&m.data.buffer===m.buffer,offset:m.view.byteOffset,dataOffset:m.data.byteOffset,byte:m.view[0],shared:m.sharedView.buffer===m.shared,sourceShared:sharedView[0],
      error:m.error instanceof TypeError,cause:m.error.cause===m.object,stack:m.error.stack,message:m.error.message,blob:await m.blob.text(),type:m.blob.type,dom:[m.dom.name,m.dom.message,m.dom.code],module:m.module instanceof WebAssembly.Module,boxed:m.boxed.valueOf().toString()}));
  });`)
})

test('native port delivery runs after microtasks and supplies actual MessageEvents and both close events like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,MessagePort})=>{
    const {port1:p,port2:q}=new MessageChannel(),events=[],closes=[];
    const done=Promise.all([p,q].map((port,index)=>new Promise(resolve=>port.once('close',event=>{closes.push([index,event.type,event.target===port]);resolve();}))));
    q.ref();let receiver=true;const propertyData=[];
    p.on('message',function(value){receiver&&=this===p;events.push(value===undefined?'undefined':value);if(value===42)p.close();});
    let envelope;
    p.onmessage=event=>{propertyData.push(event.data===null?'null':String(event.data));envelope=[event instanceof MessageEvent,event.target===p,event.currentTarget===p,event.eventPhase,event.origin,event.lastEventId,event.ports.length,event.isTrusted];};
    q.postMessage(undefined);q.postMessage(42);events.push('sync');Promise.resolve().then(()=>events.push('microtask'));
    await done;
    console.log(JSON.stringify({events,receiver,envelope,propertyData,closes:closes.sort((a,b)=>a[0]-b[0]),shared:MessagePort===globalThis.MessagePort,tag:Object.prototype.toString.call(p)}));
  });`)
})

test('a stopped native receiving port retains messages ahead of peer closure like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,receiveMessageOnPort})=>{
    const c=new MessageChannel(),events=[];c.port1.on('close',()=>events.push('closed'));c.port2.postMessage(1);c.port2.postMessage(2);c.port2.close();
    await new Promise(resolve=>setTimeout(resolve,10));const before=events.slice(),first=receiveMessageOnPort(c.port1),second=receiveMessageOnPort(c.port1),empty=receiveMessageOnPort(c.port1)===undefined;
    await new Promise(resolve=>setTimeout(resolve,10));const after=events.slice();c.port1.close();
    const later=new MessageChannel();const closed=new Promise(resolve=>later.port1.once('close',resolve));later.port2.postMessage(42);later.port2.close();
    await new Promise(resolve=>setTimeout(resolve,10));const delayed=await new Promise(resolve=>later.port1.once('message',resolve));await closed;
    console.log(JSON.stringify({before,first,second,empty,after,delayed}));
  });`)
})

test('native port close preserves synchronous queue reads until its actual close callback like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,receiveMessageOnPort})=>{
    const c=new MessageChannel(),closes=[];c.port1.on('close',()=>closes.push(1));c.port2.on('close',()=>closes.push(2));
    c.port1.postMessage('queued');c.port2.close();const queued=receiveMessageOnPort(c.port2),referenced=c.port2.hasRef();
    c.port2.postMessage('dropped');const dropped=receiveMessageOnPort(c.port1)===undefined;
    await new Promise(resolve=>setTimeout(resolve,10));c.port1.close();c.port2.close();
    console.log(JSON.stringify({queued,referenced,dropped,closes:closes.sort()}));
  });`)
})

test('native port messages drain their microtasks before the next message and actual handle-close events like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel})=>{
    const {port1:p,port2:q}=new MessageChannel(),events=[],closed=[];q.ref();
    const done=Promise.all([p,q].map((port,index)=>new Promise(resolve=>port.once('close',()=>{events.push('close'+index);closed.push(index);resolve()}))));
    p.onmessage=event=>{events.push(event.data);queueMicrotask(()=>events.push('micro'+event.data));if(event.data===2){p.close();queueMicrotask(()=>{events.push('closing microtask');Promise.resolve().then(()=>events.push('nested microtask'))})}};
    q.postMessage(1);q.postMessage(2);await done;
    console.log(JSON.stringify({messages:events.filter(value=>!String(value).startsWith('close')),closeAfterMicrotask:events.indexOf('close0')>events.indexOf('nested microtask'),closed:closed.sort()}));
  });`)
})

test('a continuous native port producer yields to real timers like Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel})=>{
    const {port1:p,port2:q}=new MessageChannel();let seen=0;const limit=100000;let finish;const done=new Promise(resolve=>finish=resolve);
    p.on('message',value=>{seen++;if(seen===1)setTimeout(()=>{p.close();q.close();finish()},20);if(value<limit)q.postMessage(value+1)});
    q.postMessage(0);await done;console.log(JSON.stringify({early:seen<limit,receivedAny:seen>0}));
  });`)
})

test('native port listeners, ref state, once removal and synchronous queue pulls match Node',()=>{
  compare(`return import('node:worker_threads').then(async({MessageChannel,receiveMessageOnPort})=>{
    const {port1:p,port2:q}=new MessageChannel(),states=[p.hasRef()],fn=()=>{};
    p.on('message',fn);states.push(p.hasRef(),p.listenerCount('message'));p.on('message',fn);states.push(p.listenerCount('message'));
    p.unref();states.push(p.hasRef());p.on('message',()=>{});states.push(p.hasRef());p.removeAllListeners('message');states.push(p.hasRef());
    q.postMessage(17);await new Promise(resolve=>setTimeout(resolve,5));states.push(receiveMessageOnPort(p)===undefined);
    p.on('message',fn);p.off('message',fn);q.postMessage(18);await new Promise(resolve=>setTimeout(resolve,5));states.push(receiveMessageOnPort(p).message);
    const once=new Promise(resolve=>p.once('message',resolve));q.postMessage(42);q.postMessage(43);states.push(await once,p.listenerCount('message'),p.hasRef(),receiveMessageOnPort(p).message);
    states.push(p.ref(),p.unref(),p.start(),p.close());q.close();
    console.log(JSON.stringify(states));
  });`)
})

test('native port transfer failures and closed-port posts preserve Node validation and detachment behavior',()=>{
  compare(`return import('node:worker_threads').then(({MessageChannel,MessagePort,receiveMessageOnPort,markAsUntransferable})=>{
    const results=[];try{new MessagePort()}catch(error){results.push([error.name,error.code]);}
    const c=new MessageChannel();
    for(const kind of ['function','duplicate','marked','shared','getter']){
      const buffer=new ArrayBuffer(8);let value={buffer},transfer=[buffer];
      if(kind==='function')value={fn(){}};if(kind==='duplicate')transfer.push(buffer);if(kind==='marked')markAsUntransferable(buffer);if(kind==='shared')transfer.push(new SharedArrayBuffer(4));if(kind==='getter')value={get field(){throw Error('getter failed')}};
      try{c.port1.postMessage(value,transfer);results.push('unexpected');}catch(error){results.push([kind,error.name,error.code,buffer.byteLength]);}
      results.push(receiveMessageOnPort(c.port2)===undefined);
    }
    const protectedBuffer=new ArrayBuffer(8);markAsUntransferable(protectedBuffer);try{protectedBuffer.transfer();results.push('unexpected');}catch(error){results.push([error.name,protectedBuffer.byteLength]);}
    c.port1.close();const buffer=new ArrayBuffer(8);try{c.port1.postMessage(()=>{},[buffer]);}catch(error){results.push([error.name,error.code,buffer.byteLength]);}
    c.port1.postMessage(42,[buffer]);results.push(buffer.byteLength);c.port2.close();
    console.log(JSON.stringify(results));
  });`)
})

test('native port postMessage accepts current options and iterable transfer lists with Node getter order',()=>{
  compare(`return import('node:worker_threads').then(({MessageChannel,MessagePort,receiveMessageOnPort})=>{
    const results=[];
    for(const kind of ['null','undefined','array','options','empty','set','function','invalidIterator','iterableGetter','optionsGetter','number','string']){
      const c=new MessageChannel(),buffer=new ArrayBuffer(4),seen=[];let argument;
      if(kind==='null')argument=null;if(kind==='array')argument=[buffer];if(kind==='options')argument={transfer:[buffer]};if(kind==='empty')argument={};if(kind==='set')argument=new Set([buffer]);
      if(kind==='function'){argument=()=>{};argument.transfer=[buffer];}if(kind==='invalidIterator')argument={transfer:[buffer],[Symbol.iterator]:123};
      if(kind==='iterableGetter')argument={get[Symbol.iterator](){seen.push('iterator');return function*(){seen.push('iterate');yield buffer}}};
      if(kind==='optionsGetter')argument={get[Symbol.iterator](){seen.push('iterator');return undefined},get transfer(){seen.push('transfer');return[buffer]}};
      if(kind==='number')argument=42;if(kind==='string')argument='bad';
      try{c.port1.postMessage({buffer},argument);results.push([kind,buffer.byteLength,receiveMessageOnPort(c.port2).message.buffer.byteLength,seen]);}
      catch(error){results.push([kind,error.name,error.code,buffer.byteLength,seen]);}
      c.port1.close();c.port2.close();
    }
    try{MessagePort.prototype.postMessage.call({},()=>{});}catch(error){results.push([error.name,error.code]);}
    console.log(JSON.stringify(results));
  });`)
})

test('structured clone and native port views ignore user constructors and own view accessors like Node',()=>{
  compare(`return import('node:worker_threads').then(({MessageChannel,receiveMessageOnPort})=>{
    const buffer=new ArrayBuffer(16),view=new Uint16Array(buffer,2,3),data=new DataView(buffer,1,8);view[0]=42;
    for(const value of [view,data])for(const name of ['constructor','buffer','byteOffset','byteLength'])Object.defineProperty(value,name,{get(){throw Error('user accessor must not run')}});
    const direct=structuredClone({view,data});const c=new MessageChannel();c.port1.postMessage({view,data});const copy=receiveMessageOnPort(c.port2).message;c.port1.close();c.port2.close();
    console.log(JSON.stringify([direct.view[0],direct.view.byteOffset,direct.data.byteOffset,direct.view.buffer===direct.data.buffer,copy.view[0],copy.view.byteOffset,copy.data.byteOffset,copy.view.buffer===copy.data.buffer]));
  });`)
})

test('native port callbacks and their awaits retain the creation async context like Node',()=>{
  compare(`return Promise.all([import('node:worker_threads'),import('node:async_hooks')]).then(async([{MessageChannel},{AsyncLocalStorage}])=>{
    const storage=new AsyncLocalStorage();let c;storage.run('creation',()=>{c=new MessageChannel()});
    const done=storage.run('listener',()=>new Promise(resolve=>c.port1.once('message',async value=>{const before=storage.getStore();await Promise.resolve();const after=storage.getStore();c.port1.close();c.port2.close();resolve([before,after,value]);})));
    storage.run('sender',()=>c.port2.postMessage(42));console.log(JSON.stringify(await done));
  });`)
})

test('structured clone and native ports preserve error types, causes and absent non-string stacks like Node',()=>{
  compare(`return import('node:worker_threads').then(({MessageChannel,receiveMessageOnPort})=>{
    const results=[];for(const Constructor of [Error,TypeError,RangeError,URIError,ReferenceError,SyntaxError,EvalError]){
      for(const stack of [undefined,42,{private:true},'kept']){
        const error=new Constructor('message',{cause:{answer:42}});error.stack=stack;const direct=structuredClone(error),c=new MessageChannel();c.port1.postMessage(error);const copy=receiveMessageOnPort(c.port2).message;c.port1.close();c.port2.close();
        results.push([direct instanceof Constructor,copy instanceof Constructor,direct.message,copy.message,direct.cause.answer,copy.cause.answer,typeof direct.stack,typeof copy.stack,direct.stack,copy.stack]);
      }
    }console.log(JSON.stringify(results));
  });`)
})

test('unreferenced native port cycles are collected and restore descriptor counts like Node',()=>{
  compare(`return Promise.all([import('node:worker_threads'),import('node:fs')]).then(async([{MessageChannel},fs])=>{
    const warm=new MessageChannel();warm.port1.close();warm.port2.close();await new Promise(resolve=>setTimeout(resolve,10));const before=fs.readdirSync('/proc/self/fd').length;
    const weak=[];for(let n=0;n<64;n++){const c=new MessageChannel();weak.push(new WeakRef(c.port1),new WeakRef(c.port2));}
    let collected=false;for(let n=0;n<40;n++){await new Promise(resolve=>setTimeout(resolve,1));gc();if(weak.every(ref=>ref.deref()===undefined)){collected=true;break}}
    await new Promise(resolve=>setTimeout(resolve,10));console.log(JSON.stringify({collected,stable:fs.readdirSync('/proc/self/fd').length===before}));
  });`)
})

test('throwing native port callbacks propagate and release handles during runtime shutdown',()=>{
  const source=`return import('node:worker_threads').then(({MessageChannel})=>{const c=new MessageChannel();c.port1.on('message',()=>{throw Error('native port callback failure')});c.port2.postMessage(42);});`
  for(const [command,args] of [[process.execPath,['-e',`Function(${JSON.stringify(source)})()`]],[binary,['evaluate',source]]]){
    const result=run(command,args);assert.ifError(result.error);assert.equal(result.status,1,result.stderr);assert.match(result.stderr,/native port callback failure/)
  }
})

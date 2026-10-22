import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createRequire} from 'node:module'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
const checked=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.split('\n')[0])}
const invoke=source=>spawnSync(binary,['resolve-evaluate',source],{encoding:'utf8',timeout:5000,maxBuffer:4*1024*1024})
function compare(source){const expected=checked(spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:5000,maxBuffer:4*1024*1024}));const actual=checked(invoke(source));assert.deepEqual(actual,expected);return actual}

test('finished observes real Web readable completion without consuming or locking queued data',()=>{
 const result=compare(`return(async()=>{const {finished}=await import('node:stream');let controller,called=0,details;const stream=new ReadableStream({start(value){controller=value;value.enqueue('kept');value.close()}});const pending=new Promise(resolve=>finished(stream,{readable:false,error:false},function(error){called++;details={same:this===stream,error:error??null,args:arguments.length};resolve()}));const locked=stream.locked;await new Promise(resolve=>setTimeout(resolve,5));const before=called,reader=stream.getReader(),first=await reader.read();await pending;const end=await reader.read();reader.releaseLock();console.log(JSON.stringify({locked,before,first,end,called,details}))})();`)
 assert.equal(result.locked,false);assert.equal(result.before,0);assert.equal(result.first.value,'kept');assert.equal(result.called,1)
})

test('finished waits for actual Web writable close and restores its registering async context',()=>{
 const result=compare(`return(async()=>{const {finished}=await import('node:stream'),{AsyncLocalStorage}=await import('node:async_hooks'),als=new AsyncLocalStorage();let release,enteredResolve,called=0,context;const entered=new Promise(resolve=>enteredResolve=resolve),stream=new WritableStream({close(){enteredResolve();return new Promise(resolve=>release=resolve)}});const pending=als.run('subscriber',()=>new Promise(resolve=>finished(stream,function(){context=als.getStore();called++;resolve()})));const locked=stream.locked,writer=stream.getWriter();await writer.write('real');const closing=als.run('producer',()=>writer.close());await entered;const before=called;release();await Promise.all([pending,closing,writer.closed]);writer.releaseLock();console.log(JSON.stringify({locked,before,called,context,unlocked:!stream.locked}))})();`)
 assert.deepEqual(result,{locked:false,before:0,called:1,context:'subscriber',unlocked:true})
})

test('finished propagates actual Web stream error identity without acquiring a reader',()=>{
 compare(`return(async()=>{const {finished}=await import('node:stream');const results=[];for(const reason of [new Error('source failed'),null,undefined,17]){let controller;const stream=new ReadableStream({start(value){controller=value}});const pending=new Promise(resolve=>finished(stream,{error:false},function(error){resolve({identity:error===reason,same:this===stream,locked:stream.locked})}));controller.error(reason);results.push(await pending)}console.log(JSON.stringify({results}))})();`)
})

test('finished handles genuine aborts once despite stopped propagation and rejects fake signals',()=>{
 const result=compare(`return(async()=>{const {finished}=await import('node:stream');let controller,called=0;const stream=new ReadableStream({start(value){controller=value}}),abort=new AbortController(),reason={source:'caller'};abort.signal.addEventListener('abort',event=>event.stopImmediatePropagation());const pending=new Promise(resolve=>finished(stream,{signal:abort.signal},error=>{called++;resolve({name:error.name,code:error.code,cause:error.cause===reason})}));abort.abort(reason);const error=await pending;controller.close();await new Promise(resolve=>setTimeout(resolve,5));const early=new AbortController();early.abort(reason);let sync=true;const asynchronous=await new Promise(resolve=>{finished(new ReadableStream(),{signal:early.signal},()=>resolve(!sync));sync=false});let invalidCalled=0,invalid;const closed=new ReadableStream({start(value){value.close()}});try{finished(closed,{signal:1},()=>invalidCalled++)}catch(error){invalid=error.code}await new Promise(resolve=>setTimeout(resolve,5));console.log(JSON.stringify({error,called,asynchronous,invalid,invalidCalled}))})();`)
 assert.equal(result.called,1);assert.equal(result.error.cause,true);assert.equal(result.invalidCalled,0);assert.equal(result.invalid,'ERR_INVALID_ARG_TYPE')
})

test('finished shares real Web completion across observers and matches Node cancellation timing',()=>{
 const result=compare(`return(async()=>{const {finished}=await import('node:stream');let release,cancelDone=false;const stream=new ReadableStream({cancel(){return new Promise(resolve=>release=()=>{cancelDone=true;resolve()})}}),calls=[];const first=new Promise(resolve=>{const cleanup=finished(stream,()=>{calls.push('first');resolve()});cleanup()}),second=new Promise(resolve=>finished(stream,()=>{calls.push('second');resolve()}));const cancel=stream.cancel('caller');await Promise.all([first,second]);const beforeCancelSettles=cancelDone;release();await cancel;console.log(JSON.stringify({calls,beforeCancelSettles,cancelDone,locked:stream.locked}))})();`)
 assert.deepEqual(result,{calls:['first','second'],beforeCancelSettles:false,cancelDone:true,locked:false})
})

test('pending Web finished observations do not keep otherwise unreachable streams alive',()=>{
 const result=compare(`return(async()=>{const {finished}=await import('node:stream');let stream=new ReadableStream(),weak=new WeakRef(stream);finished(stream,()=>{throw new Error('unreachable stream completed')});stream=null;let collected=false;for(let round=0;round<40;round++){await new Promise(resolve=>setTimeout(resolve,0));gc();if(!weak.deref()){collected=true;break}}console.log(JSON.stringify({collected}))})();`)
 assert.equal(result.collected,true)
})

test('stream predicates report genuine Node and Web read history, closure and errors',()=>{
 const result=compare(`return(async()=>{const s=await import('node:stream'),snapshot=value=>[s.isReadable(value),s.isWritable(value),s.isDestroyed(value),s.isErrored(value),s.isDisturbed(value)];let controller;const web=new ReadableStream({start(value){controller=value}}),states=[snapshot(web)],reader=web.getReader();states.push(snapshot(web));controller.enqueue('data');await reader.read();states.push(snapshot(web));reader.releaseLock();controller.close();states.push(snapshot(web));const bad=new ReadableStream({start(value){value.error()}});states.push(snapshot(bad));const writable=new WritableStream();states.push(snapshot(writable));await writable.close();states.push(snapshot(writable));const node=new s.Readable({read(){}});node.on('error',()=>{});states.push(snapshot(node));node.push('read');node.read(0);states.push(snapshot(node));node.read();states.push(snapshot(node));node.destroy(new Error('stopped'));await new Promise(resolve=>setTimeout(resolve,0));states.push(snapshot(node));states.push(snapshot({}),snapshot(null),snapshot({errored:new Error('plain')}));console.log(JSON.stringify({states,alias:s.Readable.isDisturbed===s.isDisturbed}))})();`)
 assert.equal(result.states[0][4],false);assert.equal(result.states[2][4],true);assert.equal(result.states[4][3],true);assert.equal(result.alias,true)
})

test('an idle pull runs once and allows timers and later reads to make progress',()=>{
 compare(`return (async()=>{
  let pulls=0,controller;const stream=new ReadableStream({start(c){controller=c;},pull(){pulls++;}});
  await new Promise(resolve=>setTimeout(resolve,5));const initial=pulls;const reader=stream.getReader(),next=reader.read();
  await new Promise(resolve=>setTimeout(resolve,5));const requested=pulls;controller.enqueue('hello');controller.close();
  console.log(JSON.stringify({initial,requested,value:await next,ended:await reader.read()}));
 })();`)
})

test('Writable.toWeb honors native backpressure and waits for actual final completion',()=>{
 const result=compare(`return(async()=>{const {Writable}=await import('node:stream');const result=[];for(const highWaterMark of [1,65536]){let writeCallback,finalCallback,written=false,closed=false;const writable=new Writable({highWaterMark,write(chunk,encoding,callback){writeCallback=callback},final(callback){finalCallback=callback}});const writer=Writable.toWeb(writable).getWriter();const writing=writer.write(new Uint8Array([0,255])).then(()=>written=true);await new Promise(resolve=>setTimeout(resolve,10));const earlyWrite=written;writeCallback();await writing;const closing=writer.close().then(()=>closed=true);await new Promise(resolve=>setTimeout(resolve,10));const earlyClose=closed;finalCallback();await closing;result.push({earlyWrite,earlyClose,written,closed})}console.log(JSON.stringify({result}))})();`)
 assert.deepEqual(result.result,[{earlyWrite:false,earlyClose:false,written:true,closed:true},{earlyWrite:true,earlyClose:false,written:true,closed:true}])
})

test('readable queue strategies track actual queued sizes, pending reads and validation',()=>{
 compare(`return (async()=>{
  let controller;const sizes=[];const stream=new ReadableStream({start(c){controller=c;}},{highWaterMark:8,size(chunk){sizes.push(chunk.length);return chunk.length;}});
  const values=[controller.desiredSize];controller.enqueue(new Uint8Array(3));values.push(controller.desiredSize);controller.enqueue(new Uint8Array(6));values.push(controller.desiredSize);
  const reader=stream.getReader();await reader.read();values.push(controller.desiredSize);await reader.read();values.push(controller.desiredSize);
  const pending=reader.read();controller.enqueue(new Uint8Array(4));await pending;values.push(controller.desiredSize);controller.close();values.push(controller.desiredSize);
  const errors=[];for(const options of [{highWaterMark:-1},{highWaterMark:NaN},{size:3}])try{new ReadableStream({},options);errors.push('ok');}catch(e){errors.push(e.name);}
  for(const size of [-1,NaN,Infinity]){let c;const s=new ReadableStream({start(value){c=value;}},{size:()=>size});const r=s.getReader();try{c.enqueue('bad');errors.push('ok');}catch(e){errors.push(e.name);}try{await r.read();}catch(e){errors.push(e.name);}}
  console.log(JSON.stringify({values,sizes,errors}));
 })();`)
})

test('byte-stream BYOB readers transfer the supplied buffer and expose real byte controllers',()=>{
 const result=compare(`return(async()=>{const web=await import('node:stream/web');let controller,request;const stream=new ReadableStream({type:'bytes',pull(c){controller=c;request=c.byobRequest;request.view.set([0,255,65]);request.respond(3);c.close()}});const reader=stream.getReader({mode:'byob'}),buffer=new ArrayBuffer(16),first=await reader.read(new Uint8Array(buffer,2,8)),end=await reader.read(new Uint8Array(4));console.log(JSON.stringify({bytes:Array.from(first.value),offset:first.value.byteOffset,detached:buffer.byteLength===0,done:first.done,end:{done:end.done,length:end.value.byteLength},reader:reader instanceof web.ReadableStreamBYOBReader,controller:controller instanceof web.ReadableByteStreamController,request:request instanceof web.ReadableStreamBYOBRequest}))})();`)
 assert.deepEqual(result,{bytes:[0,255,65],offset:2,detached:true,done:false,end:{done:true,length:0},reader:true,controller:true,request:true})
})

test('WritableStream serializes queued writes, enforces writer locks and finishes after all writes',()=>{
 const result=compare(`return(async()=>{const events=[];let release,started;const gate=new Promise(resolve=>release=resolve),begin=new Promise(resolve=>started=resolve);const stream=new WritableStream({async write(chunk){events.push('start '+chunk);if(chunk==='first'){started();await gate}events.push('end '+chunk)},close(){events.push('close')}},{highWaterMark:1});const writer=stream.getWriter(),first=writer.write('first');await begin;const second=writer.write('second'),desired=writer.desiredSize,closing=writer.close();let lock;try{stream.getWriter()}catch(error){lock=error.name}const pending=events.slice();release();await Promise.all([first,second,closing,writer.closed]);writer.releaseLock();console.log(JSON.stringify({pending,events,desired,lock,unlocked:!stream.locked}))})();`)
 assert.deepEqual(result,{pending:['start first'],events:['start first','end first','start second','end second','close'],desired:-1,lock:'TypeError',unlocked:true})
})

test('pipeTo cancels the source with the real destination failure',()=>{
 const result=compare(`return(async()=>{let canceled;const source=new ReadableStream({pull(controller){controller.enqueue('data')},cancel(reason){canceled=reason.message}}),destination=new WritableStream({write(){throw new Error('destination failed')}});let rejected;try{await source.pipeTo(destination)}catch(error){rejected=error.message}console.log(JSON.stringify({rejected,canceled,sourceUnlocked:!source.locked,destinationUnlocked:!destination.locked}))})();`)
 assert.deepEqual(result,{rejected:'destination failed',canceled:'destination failed',sourceUnlocked:true,destinationUnlocked:true})
})

test('tee preserves the remaining branch when its sibling cancels and iteration closes its source',()=>{
 const result=compare(`return(async()=>{const [left,right]=ReadableStream.from([1,2,3]).tee();const values=[];await Promise.all([left.cancel('left canceled'),(async()=>{for await(const value of right)values.push(value)})()]);let returned=0;const iterable={*[Symbol.iterator](){try{yield 'first';yield 'second'}finally{returned++}}};const first=[];for await(const value of ReadableStream.from(iterable)){first.push(value);break}console.log(JSON.stringify({values,first,returned}))})();`)
 assert.deepEqual(result,{values:[1,2,3],first:['first'],returned:1})
})

test('web adapters preserve Node Duplex completion on both projection directions',()=>{
 const result=compare(`return(async()=>{const {Duplex,Readable,Writable}=await import('node:stream');const duplex=new Duplex({allowHalfOpen:true,read(){this.push(Buffer.from([0,255]));this.push(null)},write(chunk,encoding,callback){callback()}});const bytes=[];for await(const chunk of Readable.toWeb(duplex))bytes.push(...chunk);const writableStillOpen=duplex.writable;duplex.destroy();const output=new Duplex({allowHalfOpen:true,read(){},write(chunk,encoding,callback){callback()}}),writer=Writable.toWeb(output).getWriter();await writer.write(new Uint8Array([3]));let closed=false;const closing=writer.close().then(()=>closed=true);await new Promise(resolve=>setTimeout(resolve,10));const beforeReadableEnd=closed;output.push(null);output.resume();await closing;console.log(JSON.stringify({bytes,writableStillOpen,beforeReadableEnd,readableEnded:output.readableEnded}))})();`)
 assert.deepEqual(result,{bytes:[0,255],writableStillOpen:true,beforeReadableEnd:false,readableEnded:true})
})

test('Readable.toWeb bounds prefetch while its consumer pauses and preserves four MiB',()=>{
 const result=compare(`return(async()=>{const {Readable}=await import('node:stream'),{createHash}=await import('node:crypto');let produced=0;const input=new Readable({highWaterMark:65536,read(){if(produced===256)this.push(null);else{produced++;this.push(Buffer.alloc(16384,produced%251))}}}),web=Readable.toWeb(input);await new Promise(resolve=>setTimeout(resolve,10));const bounded=produced<32;const hash=createHash('sha256');let bytes=0;for await(const chunk of web){hash.update(chunk);bytes+=chunk.byteLength}console.log(JSON.stringify({bounded,bytes,hash:hash.digest('hex')}))})();`)
 assert.equal(result.bounded,true);assert.equal(result.bytes,4*1024*1024)
})

test('Writable.toWeb propagates native failure to writes and writer.closed and delivers abort reasons',()=>{
 const result=compare(`return(async()=>{const {Writable}=await import('node:stream');const failing=new Writable({highWaterMark:1,write(chunk,encoding,callback){setTimeout(()=>callback(new Error('native failure')),0)}}),writer=Writable.toWeb(failing).getWriter();const closed=writer.closed.catch(error=>error.message),writing=writer.write(new Uint8Array([1,2])).catch(error=>error.message);const failures=await Promise.all([writing,closed]);let reason;const writable=new Writable({write(chunk,encoding,callback){callback()},destroy(error,callback){reason=error.message;setTimeout(()=>callback(error),0)}}),aborting=Writable.toWeb(writable).getWriter(),aborted=aborting.closed.catch(error=>error.message),ended=new Promise(resolve=>writable.once('close',resolve));await aborting.abort(new Error('requested abort'));await ended;console.log(JSON.stringify({failures,reason,closed:await aborted,destroyed:writable.destroyed}))})();`)
 assert.deepEqual(result,{failures:['native failure','native failure'],reason:'requested abort',closed:'requested abort',destroyed:true})
})

test('Readable.toWeb byte mode supports BYOB and cancellation reaches the underlying stream',()=>{
 const result=compare(`return(async()=>{const {Readable}=await import('node:stream');const input=new Readable({read(){this.push(Buffer.from([0,255,65]));this.push(null)}}),reader=Readable.toWeb(input,{type:'bytes'}).getReader({mode:'byob'});const first=await reader.read(new Uint8Array(8)),end=await reader.read(new Uint8Array(4));let reason;const pending=new Readable({read(){},destroy(error,callback){reason=error;callback()}}),canceling=Readable.toWeb(pending).getReader();await canceling.cancel('reader canceled');console.log(JSON.stringify({bytes:Array.from(first.value),done:end.done,reason,destroyed:pending.destroyed}))})();`)
 assert.deepEqual(result,{bytes:[0,255,65],done:true,reason:'reader canceled',destroyed:true})
})

test('the actual upstream session ZIP stream finishes and produces independently readable bytes',()=>{
 const entry=new URL('../../deepseek-harness/packages/session-query/session-log-export/lib/index.js',import.meta.url).pathname
 const {unzipSync}=createRequire(entry)('fflate')
 const value=checked(invoke(`return import(${JSON.stringify(entry)}).then(async module=>{
  const data=Buffer.alloc(192*1024);let seed=1;for(let i=0;i<data.length;i++){seed=(Math.imul(seed,1664525)+1013904223)|0;data[i]=seed>>>24;}
  const root=JSON.stringify({type:'session',version:4,id:'zip-control',createdAt:1,isSeeded:false,delegationDepth:0,padding:data.toString('base64')})+'\\n';
  const deps={sessionQuery:{traceSession:async()=>{await new Promise(resolve=>setTimeout(resolve,5));return{descendants:[]};}}};
  const stream=module.streamSessionLogZip(deps,root,'zip-control',true,6,new AbortController().signal);
  await new Promise(resolve=>setTimeout(resolve,5));const chunks=[];for await(const chunk of stream){chunks.push(Buffer.from(chunk));await new Promise(resolve=>setTimeout(resolve,1));}console.log(JSON.stringify({root,zip:Buffer.concat(chunks).toString('base64')}));
 });`))
 const files=unzipSync(Buffer.from(value.zip,'base64'));assert.equal(new TextDecoder().decode(files['session.v4.jsonl']),value.root)
})

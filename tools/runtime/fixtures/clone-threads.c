#include "clone-data.h"
#include <assert.h>
#include <pthread.h>
#include <stdio.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(value) do { if (!(value)) { fprintf(stderr,"native clone assertion at %d\n",__LINE__); abort(); } } while (0)
enum { THREADS=4, MESSAGES=16, INCREMENTS=1000 };
static DshCloneData *messages[THREADS][MESSAGES], *reply;
static pthread_barrier_t ready;
static pthread_t main_thread;
static atomic_size_t native_allocations;

/* Only the fixture's clone-data object routes its allocations here. */
void *dsh_clone_test_malloc(size_t size) {
  void *pointer=malloc(size);
  if(pointer) atomic_fetch_add(&native_allocations,1);
  return pointer;
}
void *dsh_clone_test_calloc(size_t count,size_t size) {
  void *pointer=calloc(count,size);
  if(pointer) atomic_fetch_add(&native_allocations,1);
  return pointer;
}
void dsh_clone_test_free(void *pointer) {
  if(pointer) { CHECK(atomic_fetch_sub(&native_allocations,1)>0); free(pointer); }
}

static JSContext *context(JSRuntime **runtime) {
  *runtime=JS_NewRuntime(); CHECK(*runtime);
  dsh_clone_runtime_init(*runtime);
  JSContext *ctx=JS_NewContext(*runtime); CHECK(ctx); return ctx;
}
static JSValue evaluate(JSContext *ctx,const char *source) {
  JSValue result=JS_Eval(ctx,source,strlen(source),"native-clone-control.js",JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(result)) {
    JSValue error=JS_GetException(ctx); const char *text=JS_ToCString(ctx,error);
    fprintf(stderr,"native clone JavaScript: %s\n",text?text:"exception"); abort();
  }
  return result;
}
static void *send_messages(void *opaque) {
  (void)opaque; JSRuntime *runtime; JSContext *ctx=context(&runtime);
  JSValue graph=evaluate(ctx,
    "const shared=new SharedArrayBuffer(4), buffer=new ArrayBuffer(8);"
    "const value={shared,view:new Int32Array(shared),buffer,bytes:new Uint8Array(buffer),"
    "date:new Date(17),regexp:/native/gi,bigint:12345678901234567890n};"
    "value.bytes[0]=42;value.self=value;value.map=new Map([[value,value.view]]);"
    "value.set=new Set([value,value.map]);value.secondRegExp=value.regexp;value");
  for (int i=0;i<THREADS;i++) for(int n=0;n<MESSAGES;n++) {
    messages[i][n]=dsh_clone_write(ctx,graph); CHECK(messages[i][n]);
  }
  // Failure after a SAB has been visited must release the serializer's temporary table.
  JSValue invalid=evaluate(ctx,"({shared,invalid:()=>{}})");
  CHECK(!dsh_clone_write(ctx,invalid));
  JSValue first_error=JS_GetException(ctx); JS_FreeValue(ctx,first_error);
  JS_RunGC(runtime); JSMemoryUsage before,after; JS_ComputeMemoryUsage(runtime,&before);
  for(int n=0;n<64;n++) {
    CHECK(!dsh_clone_write(ctx,invalid)); JSValue error=JS_GetException(ctx); JS_FreeValue(ctx,error);
  }
  JS_RunGC(runtime); JS_ComputeMemoryUsage(runtime,&after);
  CHECK(after.malloc_size==before.malloc_size);
  JS_FreeValue(ctx,invalid); JS_FreeValue(ctx,graph);
  JS_FreeContext(ctx); JS_FreeRuntime(runtime); return NULL;
}
static void *receive_messages(void *opaque) {
  size_t index=(size_t)opaque; CHECK(!pthread_equal(main_thread,pthread_self()));
  JSRuntime *runtime; JSContext *ctx=context(&runtime);
  int status=pthread_barrier_wait(&ready); CHECK(!status||status==PTHREAD_BARRIER_SERIAL_THREAD);
  JSValue global=JS_GetGlobalObject(ctx);
  for(int n=0;n<MESSAGES;n++) {
    JSValue value=dsh_clone_read(ctx,messages[index][n]); CHECK(!JS_IsException(value));
    dsh_clone_free(messages[index][n]); messages[index][n]=NULL;
    CHECK(JS_SetPropertyStr(ctx,global,"message",value)>=0);
    JSValue checked=evaluate(ctx,
      "(()=>{const m=message;const checks={cycle:m.self===m,sharedView:m.view.buffer===m.shared,"
      "bytes:m.bytes.buffer===m.buffer,map:m.map.get(m)===m.view,set:m.set.has(m)&&m.set.has(m.map),"
      "date:m.date.getTime()===17,regexp:m.regexp.source==='native'&&m.regexp.flags==='gi'&&m.regexp===m.secondRegExp,"
      "bigint:m.bigint===12345678901234567890n,byte:m.bytes[0]===42};"
      "for(const key of Object.keys(checks))if(!checks[key])throw Error('corrupt cloned graph: '+key);"
      "m.bytes[0]=7;for(let i=0;i<1000;i++)Atomics.add(m.view,0,1);})()");
    JS_FreeValue(ctx,checked);
  }
  if (!index) { JSValue value=JS_GetPropertyStr(ctx,global,"message"); reply=dsh_clone_write(ctx,value); CHECK(reply); JS_FreeValue(ctx,value); }
  JS_FreeValue(ctx,global); JS_FreeContext(ctx); JS_FreeRuntime(runtime); return NULL;
}
int main(void) {
  main_thread=pthread_self();
  pthread_t source; CHECK(!pthread_create(&source,NULL,send_messages,NULL)); CHECK(!pthread_join(source,NULL));
  // The producer's runtime is already gone when any consumer can read a packet.
  CHECK(!pthread_barrier_init(&ready,NULL,THREADS)); pthread_t threads[THREADS];
  for(size_t i=0;i<THREADS;i++) CHECK(!pthread_create(&threads[i],NULL,receive_messages,(void *)i));
  for(int i=0;i<THREADS;i++) CHECK(!pthread_join(threads[i],NULL));
  CHECK(!pthread_barrier_destroy(&ready));
  JSRuntime *runtime; JSContext *ctx=context(&runtime);
  JSValue value=dsh_clone_read(ctx,reply); CHECK(!JS_IsException(value)); dsh_clone_free(reply);
  JSValue global=JS_GetGlobalObject(ctx); CHECK(JS_SetPropertyStr(ctx,global,"result",value)>=0); JS_FreeValue(ctx,global);
  JSValue checked=evaluate(ctx,"Atomics.load(result.view,0)" ); int32_t total;
  CHECK(!JS_ToInt32(ctx,&total,checked)); CHECK(total==THREADS*MESSAGES*INCREMENTS);
  JS_FreeValue(ctx,checked); JS_FreeContext(ctx); JS_FreeRuntime(runtime);
  CHECK(!atomic_load(&native_allocations));
  printf("64 native serialized graphs survived their sender; four native readers shared %d atomic increments and released their runtimes\n",total);
  return 0;
}

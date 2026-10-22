#include "bridge.h"
#include "message-port.h"
#include "runtime-cleanup.h"
#include <dirent.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

extern uv_loop_t *dsh_uv_loop(void);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern void scr_island_host_enter(void),scr_island_bridge_exception(void);
#define CHECK(value) do { if(!(value)) { fprintf(stderr,"full runtime port assertion at %d\n",__LINE__); abort(); } } while(0)
enum { OWNERS=4 };
typedef struct {
  DshRuntimeInvocation invocation;
  DshMessagePort *incoming,*outgoing;
  JSContext *ctx;
  JSValue callback;
  pthread_t thread;
  const char *control;
  char number[16],*argv[3],*record;
  int id;
  bool listening,cleaned,signal_idle;
} Owner;
static _Thread_local Owner *owner;
static pthread_barrier_t started,idle_listening;
static const char source[]=
  "const id=Number(__scr_require('node:process').argv[2]);"
  "import('/__dsh_runtime__/module-loader.mjs').then(()=>import(__dshPortControl))"
  ".then(module=>module.run(id,__dshPortTransport)).then(__dshPortResult)"
  ".catch(error=>{__scr_require('node:console').error(error.stack||String(error));throw error});";
static const char public_source[]=
  "const id=Number(__scr_require('node:process').argv[2]),api=globalThis[Symbol.for('dsh.message-ports')];"
  "const transport={incoming:api.adoptResource(__dshAdoptNativePort(0)),outgoing:api.adoptResource(__dshAdoptNativePort(1))};"
  "import('/__dsh_runtime__/module-loader.mjs').then(()=>import(__dshPortControl))"
  ".then(module=>module.runPublic(id,transport)).then(__dshPortResult)"
  ".catch(error=>{__scr_require('node:console').error(error.stack||String(error));throw error});";

static void cleanup(void) {
  CHECK(owner&&pthread_equal(owner->thread,pthread_self()));
  if(owner->incoming) { CHECK(!dsh_message_release(owner->incoming)); owner->incoming=NULL; }
  if(owner->outgoing) { CHECK(!dsh_message_release(owner->outgoing)); owner->outgoing=NULL; }
  if(!JS_IsUndefined(owner->callback)) { JS_FreeValue(owner->ctx,owner->callback); owner->callback=JS_UNDEFINED; }
  owner->cleaned=true;
}
static void incoming(DshMessagePort *port,void *opaque) {
  CHECK(opaque==owner&&pthread_equal(owner->thread,pthread_self())); DshCloneData *data;
  scr_island_host_enter();
  while(owner->incoming&&(data=dsh_message_receive(port))) {
    JSValue value=dsh_clone_read(owner->ctx,data); dsh_clone_free(data);
    if(JS_IsException(value)) { scr_island_bridge_exception(); uv_stop(dsh_uv_loop()); return; }
    JSValue callback=JS_DupValue(owner->ctx,owner->callback);
    JSValue result=JS_Call(owner->ctx,callback,JS_UNDEFINED,1,&value);
    JS_FreeValue(owner->ctx,callback); JS_FreeValue(owner->ctx,value);
    if(JS_IsException(result)) { scr_island_bridge_exception(); uv_stop(dsh_uv_loop()); JS_FreeValue(owner->ctx,result); return; }
    JS_FreeValue(owner->ctx,result);
  }
}
static JSValue listen_messages(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc!=1||!JS_IsFunction(ctx,argv[0])||owner->listening) return JS_ThrowTypeError(ctx,"One native message listener required");
  owner->callback=dsh_async_context_bind(ctx,argv[0]); if(JS_IsException(owner->callback)) { owner->callback=JS_UNDEFINED; return JS_EXCEPTION; }
  CHECK(!dsh_runtime_atexit(cleanup)); owner->listening=true;
  int error=dsh_message_attach(owner->incoming,dsh_uv_loop(),incoming,owner);
  if(error) return JS_ThrowInternalError(ctx,"Cannot attach native port: %s",strerror(error));
  if(owner->signal_idle) { int status=pthread_barrier_wait(&idle_listening); CHECK(!status||status==PTHREAD_BARRIER_SERIAL_THREAD); }
  return JS_UNDEFINED;
}
static JSValue send_message(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc!=1||!owner->outgoing) return JS_ThrowTypeError(ctx,"Native sending endpoint is closed");
  DshCloneData *data=dsh_clone_write(ctx,argv[0]); if(!data) return JS_EXCEPTION;
  int error=dsh_message_post(owner->outgoing,data);
  if(error) { dsh_clone_free(data); return JS_ThrowInternalError(ctx,"Cannot post native message: %s",strerror(error)); }
  return JS_UNDEFINED;
}
static JSValue end(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)ctx;(void)self;(void)argc;(void)argv;
  if(owner->outgoing) { CHECK(!dsh_message_release(owner->outgoing)); owner->outgoing=NULL; }
  return JS_UNDEFINED;
}
static JSValue close_incoming(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)ctx;(void)self;(void)argc;(void)argv;
  if(owner->incoming) { CHECK(!dsh_message_release(owner->incoming)); owner->incoming=NULL; }
  return JS_UNDEFINED;
}
static JSValue adopt_native(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int32_t index;
  if(argc!=1||JS_ToInt32(ctx,&index,argv[0])<0||index<0||index>1)return JS_ThrowTypeError(ctx,"Native endpoint index required");
  DshMessagePort **slot=index?&owner->outgoing:&owner->incoming;
  if(!*slot)return JS_ThrowTypeError(ctx,"Native endpoint already adopted");
  if(!owner->listening){CHECK(!dsh_runtime_atexit(cleanup));owner->listening=true;}
  DshMessagePort *endpoint=*slot;*slot=NULL;return dsh_ports_adopt(ctx,endpoint);
}
static JSValue result(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self; CHECK(argc==1&&!owner->record&&pthread_equal(owner->thread,pthread_self()));
  JSValue pid=JS_GetPropertyStr(ctx,argv[0],"pid"),id=JS_GetPropertyStr(ctx,argv[0],"id"); int32_t p,i;
  CHECK(!JS_ToInt32(ctx,&p,pid)&&!JS_ToInt32(ctx,&i,id)); CHECK(p==getpid()&&i==owner->id); JS_FreeValue(ctx,pid); JS_FreeValue(ctx,id);
  JSValue json=JS_JSONStringify(ctx,argv[0],JS_UNDEFINED,JS_UNDEFINED); CHECK(!JS_IsException(json));
  const char *text=JS_ToCString(ctx,json); CHECK(text); owner->record=strdup(text); CHECK(owner->record); JS_FreeCString(ctx,text); JS_FreeValue(ctx,json);
  return JS_UNDEFINED;
}
/* This private transport API is linked only into this C fixture. */
void dsh_fixture_install(JSContext *ctx) {
  CHECK(owner); owner->ctx=ctx; owner->callback=JS_UNDEFINED;
  JSValue global=JS_GetGlobalObject(ctx),transport=JS_NewObject(ctx);
  const struct { const char *name; JSCFunction *function; } methods[]={{"listen",listen_messages},{"send",send_message},{"end",end},{"close",close_incoming}};
  for(size_t n=0;n<sizeof methods/sizeof methods[0];n++) CHECK(JS_SetPropertyStr(ctx,transport,methods[n].name,JS_NewCFunction(ctx,methods[n].function,methods[n].name,1))>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshPortControl",JS_NewString(ctx,owner->control))>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshPortTransport",transport)>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshPortResult",JS_NewCFunction(ctx,result,"nativePortResult",1))>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshAdoptNativePort",JS_NewCFunction(ctx,adopt_native,"adoptNativePort",1))>=0);
  JS_FreeValue(ctx,global);
}
static void initialize(Owner *current,int id,const char *control,char *executable) {
  *current=(Owner){.id=id,.control=control,.callback=JS_UNDEFINED}; snprintf(current->number,sizeof current->number,"%d",id);
  current->argv[0]=executable;current->argv[1]=current->number;
  current->invocation=(DshRuntimeInvocation){.source=(const uint8_t *)source,.source_len=sizeof source-1,.argv=current->argv,.argc=2,.status=1};
}
static void *execute(void *opaque) {
  owner=opaque; owner->thread=pthread_self();
  if(owner->id) { int error=pthread_barrier_wait(&started); CHECK(!error||error==PTHREAD_BARRIER_SERIAL_THREAD); }
  dsh_runtime_execute(&owner->invocation);
  CHECK(owner->cleaned&&!owner->incoming&&!owner->outgoing&&JS_IsUndefined(owner->callback)); owner=NULL; return NULL;
}
static int descriptors(void) {
  DIR *directory=opendir("/proc/self/fd");CHECK(directory);int count=0;struct dirent *entry;
  while((entry=readdir(directory))) if(entry->d_name[0]!='.') count++;
  CHECK(!closedir(directory));return count;
}
int main(int argc,char **argv) {
  CHECK(argc==2||(argc==3&&!strcmp(argv[2],"--public")));bool public_ports=argc==3;
  pthread_attr_t attributes;CHECK(!pthread_attr_init(&attributes));CHECK(!pthread_attr_setstacksize(&attributes,8*1024*1024));
  Owner warm;initialize(&warm,0,argv[1],argv[0]);DshMessagePort *warm_ports[2];CHECK(!dsh_message_channel(warm_ports));warm.incoming=warm_ports[0];warm.outgoing=warm_ports[1];
  const char failure[]="__dshPortTransport.listen(()=>{});throw Error('expected native port shutdown control');";
  warm.invocation.source=(const uint8_t *)failure;warm.invocation.source_len=sizeof failure-1;
  pthread_t thread;CHECK(!pthread_create(&thread,&attributes,execute,&warm));CHECK(!pthread_join(thread,NULL));CHECK(warm.invocation.status==1);
  int before=descriptors();
  // A referenced endpoint alone must retain and wake the actual embedded event loop.
  Owner idle;initialize(&idle,0,argv[1],argv[0]);idle.signal_idle=true;DshMessagePort *idle_ports[2];CHECK(!dsh_message_channel(idle_ports));idle.incoming=idle_ports[1];
  const char idle_source[]="__dshPortTransport.listen(value=>{__dshPortResult({id:0,pid:__scr_require('node:process').pid,answer:value});__dshPortTransport.close();});";
  idle.invocation.source=(const uint8_t *)idle_source;idle.invocation.source_len=sizeof idle_source-1;
  JSRuntime *encoder=JS_NewRuntime();CHECK(encoder);dsh_clone_runtime_init(encoder);JSContext *ctx=JS_NewContext(encoder);CHECK(ctx);
  DshCloneData *late=dsh_clone_write(ctx,JS_NewInt32(ctx,42));CHECK(late);JS_FreeContext(ctx);JS_FreeRuntime(encoder);
  CHECK(!pthread_barrier_init(&idle_listening,NULL,2));CHECK(!pthread_create(&thread,&attributes,execute,&idle));
  int status=pthread_barrier_wait(&idle_listening);CHECK(!status||status==PTHREAD_BARRIER_SERIAL_THREAD);
  CHECK(!usleep(50000));CHECK(!dsh_message_post(idle_ports[0],late));CHECK(!dsh_message_release(idle_ports[0]));
  CHECK(!pthread_join(thread,NULL));CHECK(!idle.invocation.status&&idle.record&&strstr(idle.record,"\"answer\":42"));free(idle.record);
  CHECK(!pthread_barrier_destroy(&idle_listening));CHECK(descriptors()==before);
  if(public_ports) {
    Owner failed;initialize(&failed,0,argv[1],argv[0]);DshMessagePort *pair[2];CHECK(!dsh_message_channel(pair));failed.incoming=pair[0];failed.outgoing=pair[1];
    const char failure[]="const api=globalThis[Symbol.for('dsh.message-ports')];const p=api.adoptResource(__dshAdoptNativePort(0));api.adoptResource(__dshAdoptNativePort(1));p.on('message',()=>{});throw Error('expected public port teardown');";
    failed.invocation.source=(const uint8_t *)failure;failed.invocation.source_len=sizeof failure-1;
    CHECK(!pthread_create(&thread,&attributes,execute,&failed));CHECK(!pthread_join(thread,NULL));CHECK(failed.invocation.status==1);CHECK(descriptors()==before);
  }
  Owner owners[OWNERS];pthread_t threads[OWNERS];CHECK(!pthread_barrier_init(&started,NULL,OWNERS));
  for(int i=0;i<OWNERS;i++) {
    initialize(&owners[i],i+1,argv[1],argv[0]);
    if(public_ports){owners[i].invocation.source=(const uint8_t *)public_source;owners[i].invocation.source_len=sizeof public_source-1;}
  }
  for(int i=0;i<OWNERS;i++) {DshMessagePort *ports[2];CHECK(!dsh_message_channel(ports));owners[i].outgoing=ports[0];owners[(i+1)%OWNERS].incoming=ports[1];}
  for(int i=0;i<OWNERS;i++) CHECK(!pthread_create(&threads[i],&attributes,execute,&owners[i]));
  for(int i=0;i<OWNERS;i++) {CHECK(!pthread_join(threads[i],NULL));CHECK(!owners[i].invocation.status&&owners[i].record);}
  CHECK(!pthread_barrier_destroy(&started));CHECK(!pthread_attr_destroy(&attributes));CHECK(descriptors()==before);
  for(int i=0;i<OWNERS;i++) {puts(owners[i].record);free(owners[i].record);}
  puts("four actual embedded runtimes exchanged native port messages and released their descriptors");return 0;
}

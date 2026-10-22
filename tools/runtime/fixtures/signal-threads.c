#include "bridge.h"
#include "runtime-cleanup.h"
#include "scr_runtime.h"
#include "quickjs.h"
#include <dirent.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(value) do {if(!(value)){fprintf(stderr,"native signal assertion at %d\n",__LINE__);abort();}}while(0)
enum { WORKERS=4 };
typedef struct {DshRuntimeInvocation invocation;pthread_t thread;char *record;int id;unsigned released;bool cleaned;} Owner;
typedef struct {Owner *owner;unsigned references;} Capture;
static _Thread_local Owner *owner;
static pthread_barrier_t ready;
static pthread_mutex_t mutex=PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed=PTHREAD_COND_INITIALIZER;
static bool released,finished;
static const char warm_source[]="const fn=()=>{};process.on('SIGUSR2',fn);process.off('SIGUSR2',fn);";
static const char worker_source[]=
  "const {threadId,isMainThread}=__scr_require('node:worker_threads');"
  "if(isMainThread||threadId!==__dshSignalId)throw Error('native Worker metadata');"
  "process.on('SIGUSR2',()=>{throw Error('Worker received process signal')});"
  "process.on('SIGTERM',()=>{});__dshLegacyWatch();__dshReady();__dshWaitRelease();"
  "process.removeAllListeners('SIGTERM');__dshReport({id:threadId,main:isMainThread});";
static const char main_source[]=
  "const {threadId,isMainThread}=__scr_require('node:worker_threads');"
  "if(!isMainThread||threadId!==0)throw Error('native main metadata');"
  "const first=Promise.withResolvers(),second=Promise.withResolvers();"
  "process.once('SIGUSR2',(...args)=>{process.once('SIGUSR2',(...next)=>second.resolve(next));__dshRelease();first.resolve(args)});"
  "__dshReady();const guard=setTimeout(()=>{throw Error('native main signal deadline')},3000);process.kill(process.pid,'SIGUSR2');"
  "first.promise.then(async args=>{__dshWaitFinished();process.kill(process.pid,'SIGUSR2');const next=await second.promise;"
  "if(JSON.stringify(args)!==JSON.stringify(next))throw Error('native signal arguments');clearTimeout(guard);__dshReport({args:next,main:threadId});});";
static void synchronize(pthread_barrier_t *barrier) {int error=pthread_barrier_wait(barrier);CHECK(!error||error==PTHREAD_BARRIER_SERIAL_THREAD);}
static void *retain_capture(void *value) {Capture *capture=value;CHECK(pthread_equal(capture->owner->thread,pthread_self()));capture->references++;return capture;}
static void release_capture(void *value) {Capture *capture=value;CHECK(pthread_equal(capture->owner->thread,pthread_self()));if(!--capture->references){capture->owner->released++;free(capture);}}
static void never_deliver(ScrClosure *callback) {(void)callback;CHECK(false);}
static JSValue legacy_watch(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;(void)argc;(void)argv;CHECK(owner->id>0);scr_events_install();
  Capture *capture=malloc(sizeof *capture);CHECK(capture);*capture=(Capture){owner,1};
  ScrClosure *callback=scr_closure_new((void *)never_deliver,1);callback->caps[0]=scr_box_new_obj(retain_capture,release_capture,NULL);scr_box_set_ref(callback->caps[0],capture);
  scr_signal_on(SIGUSR2,callback,false);return JS_UNDEFINED;
}
static JSValue ready_now(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {(void)ctx;(void)self;(void)argc;(void)argv;synchronize(&ready);return JS_UNDEFINED;}
static JSValue release_workers(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)ctx;(void)self;(void)argc;(void)argv;CHECK(owner->id==0);CHECK(!pthread_mutex_lock(&mutex));released=true;CHECK(!pthread_cond_broadcast(&changed));CHECK(!pthread_mutex_unlock(&mutex));return JS_UNDEFINED;
}
static JSValue wait_release(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)ctx;(void)self;(void)argc;(void)argv;CHECK(owner->id>0);CHECK(!pthread_mutex_lock(&mutex));while(!released)CHECK(!pthread_cond_wait(&changed,&mutex));CHECK(!pthread_mutex_unlock(&mutex));return JS_UNDEFINED;
}
static JSValue wait_finished(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)ctx;(void)self;(void)argc;(void)argv;CHECK(owner->id==0);CHECK(!pthread_mutex_lock(&mutex));while(!finished)CHECK(!pthread_cond_wait(&changed,&mutex));CHECK(!pthread_mutex_unlock(&mutex));return JS_UNDEFINED;
}
static JSValue report(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;CHECK(argc==1&&!owner->record&&pthread_equal(owner->thread,pthread_self()));JSValue json=JS_JSONStringify(ctx,argv[0],JS_UNDEFINED,JS_UNDEFINED);CHECK(!JS_IsException(json));
  const char *text=JS_ToCString(ctx,json);CHECK(text);owner->record=strdup(text);CHECK(owner->record);JS_FreeCString(ctx,text);JS_FreeValue(ctx,json);return JS_UNDEFINED;
}
static void cleanup(void) {CHECK(owner&&pthread_equal(owner->thread,pthread_self()));CHECK(owner->id==0||owner->released==1);owner->cleaned=true;}
void dsh_fixture_install(JSContext *ctx) {
  CHECK(owner);CHECK(!dsh_runtime_atexit(cleanup));JSValue global=JS_GetGlobalObject(ctx);
  const struct {const char *name;JSCFunction *function;} methods[]={{"__dshReady",ready_now},{"__dshRelease",release_workers},{"__dshWaitRelease",wait_release},{"__dshWaitFinished",wait_finished},{"__dshLegacyWatch",legacy_watch},{"__dshReport",report}};
  for(size_t i=0;i<sizeof methods/sizeof methods[0];i++)CHECK(JS_SetPropertyStr(ctx,global,methods[i].name,JS_NewCFunction(ctx,methods[i].function,methods[i].name,1))>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshSignalId",JS_NewInt32(ctx,owner->id))>=0);JS_FreeValue(ctx,global);
}
static void initialize(Owner *current,int id,const char *source,char **argv) {*current=(Owner){.id=id,.invocation={.source=(const uint8_t *)source,.source_len=strlen(source),.argv=argv,.argc=1,.status=1,.thread_id=id}};}
static void *execute(void *value) {owner=value;owner->thread=pthread_self();dsh_runtime_execute(&owner->invocation);CHECK(owner->cleaned&&!owner->invocation.status);owner=NULL;return NULL;}
static int descriptors(void) {DIR *directory=opendir("/proc/self/fd");CHECK(directory);int count=0;struct dirent *entry;while((entry=readdir(directory)))if(entry->d_name[0]!='.')count++;CHECK(!closedir(directory));return count;}
int main(int argc,char **argv) {
  (void)argc;pthread_attr_t attributes;CHECK(!pthread_attr_init(&attributes));CHECK(!pthread_attr_setstacksize(&attributes,8*1024*1024));
  struct sigaction original;CHECK(!sigaction(SIGUSR2,NULL,&original));Owner warm;initialize(&warm,0,warm_source,argv);pthread_t thread;CHECK(!pthread_create(&thread,&attributes,execute,&warm));CHECK(!pthread_join(thread,NULL));int before=descriptors();
  CHECK(!pthread_barrier_init(&ready,NULL,WORKERS+1));Owner main_owner,workers[WORKERS];pthread_t main_thread,threads[WORKERS];initialize(&main_owner,0,main_source,argv);
  CHECK(!pthread_create(&main_thread,&attributes,execute,&main_owner));
  for(int i=0;i<WORKERS;i++){initialize(&workers[i],i+1,worker_source,argv);CHECK(!pthread_create(&threads[i],&attributes,execute,&workers[i]));}
  for(int i=0;i<WORKERS;i++)CHECK(!pthread_join(threads[i],NULL));
  CHECK(!pthread_mutex_lock(&mutex));finished=true;CHECK(!pthread_cond_broadcast(&changed));CHECK(!pthread_mutex_unlock(&mutex));CHECK(!pthread_join(main_thread,NULL));
  CHECK(!pthread_barrier_destroy(&ready));CHECK(!pthread_attr_destroy(&attributes));CHECK(descriptors()==before);struct sigaction restored;CHECK(!sigaction(SIGUSR2,NULL,&restored));CHECK(restored.sa_handler==original.sa_handler);
  CHECK(main_owner.record);size_t length=strlen(main_owner.record);CHECK(length&&main_owner.record[length-1]=='}');main_owner.record[length-1]=0;printf("%s,\"workers\":[",main_owner.record);
  for(int i=0;i<WORKERS;i++){CHECK(workers[i].record);printf("%s%s",i?",":"",workers[i].record);free(workers[i].record);}puts("]}");free(main_owner.record);
  puts("main signal ownership and four Worker runtime cleanups preserved native descriptor counts");return 0;
}

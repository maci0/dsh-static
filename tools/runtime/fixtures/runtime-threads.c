#include "bridge.h"
#include "quickjs.h"
#include <dirent.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define CHECK(value) do { if (!(value)) { fprintf(stderr,"private runtime assertion at %d\n",__LINE__); abort(); } } while (0)
enum { THREADS=4 };
typedef struct {
  DshRuntimeInvocation invocation;
  pthread_t owner;
  int id;
  const char *control;
  char number[16], *argv[3], *record;
} Owner;
static _Thread_local Owner *current;
static pthread_barrier_t start;
static const char source[]=
  "const id=Number(__scr_require('node:process').argv[2]);"
  "import('/__dsh_runtime__/module-loader.mjs').then(()=>import(__dshRuntimeControl))"
  ".then(module=>module.run(id)).then(dshTestRuntimeDone)"
  ".catch(error=>{__scr_require('node:console').error(error.stack||String(error));throw error});";

static JSValue runtime_done(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self; CHECK(current && !current->record && pthread_equal(current->owner,pthread_self()));
  CHECK(argc==1 && JS_IsObject(argv[0]));
  JSValue id=JS_GetPropertyStr(ctx,argv[0],"id"),pid=JS_GetPropertyStr(ctx,argv[0],"pid"); int32_t owner_id,process_id;
  CHECK(!JS_ToInt32(ctx,&owner_id,id) && !JS_ToInt32(ctx,&process_id,pid));
  JS_FreeValue(ctx,id); JS_FreeValue(ctx,pid); CHECK(owner_id==current->id && process_id==getpid());
  JSValue json=JS_JSONStringify(ctx,argv[0],JS_UNDEFINED,JS_UNDEFINED); CHECK(!JS_IsException(json));
  const char *text=JS_ToCString(ctx,json); CHECK(text); current->record=strdup(text); CHECK(current->record);
  JS_FreeCString(ctx,text); JS_FreeValue(ctx,json); return JS_UNDEFINED;
}
/* This hook is linked only into this fixture, never the application binary. */
void dsh_fixture_install(JSContext *ctx) {
  CHECK(current); JSValue global=JS_GetGlobalObject(ctx);
  CHECK(JS_SetPropertyStr(ctx,global,"__dshRuntimeControl",JS_NewString(ctx,current->control))>=0);
  CHECK(JS_SetPropertyStr(ctx,global,"dshTestRuntimeDone",JS_NewCFunction(ctx,runtime_done,"runtimeDone",1))>=0);
  JS_FreeValue(ctx,global);
}
static void *execute_owner(void *opaque) {
  Owner *owner=opaque; current=owner; owner->owner=pthread_self();
  if (owner->id) { int status=pthread_barrier_wait(&start); CHECK(!status||status==PTHREAD_BARRIER_SERIAL_THREAD); }
  dsh_runtime_execute(&owner->invocation);
  CHECK(!owner->invocation.status && owner->record); current=NULL; return NULL;
}
static void initialize(Owner *owner,int id,char *executable,const char *control) {
  *owner=(Owner){.id=id,.control=control}; snprintf(owner->number,sizeof owner->number,"%d",id);
  owner->argv[0]=executable; owner->argv[1]=owner->number;
  owner->invocation=(DshRuntimeInvocation){.source=(const uint8_t *)source,.source_len=sizeof source-1,.argv=owner->argv,.argc=2,.status=1};
}
static int descriptors(void) {
  DIR *directory=opendir("/proc/self/fd"); CHECK(directory); int count=0; struct dirent *entry;
  while ((entry=readdir(directory))) if(entry->d_name[0]!='.')count++;
  CHECK(!closedir(directory)); return count;
}
int main(int argc,char **argv) {
  CHECK(argc==2); pthread_attr_t attributes; CHECK(!pthread_attr_init(&attributes));
  CHECK(!pthread_attr_setstacksize(&attributes,8*1024*1024));
  // Warm process-owned libraries and pools before checking per-runtime descriptor ownership.
  Owner warm; initialize(&warm,0,argv[0],argv[1]); pthread_t thread;
  CHECK(!pthread_create(&thread,&attributes,execute_owner,&warm)); CHECK(!pthread_join(thread,NULL)); free(warm.record);
  int before=descriptors(); CHECK(!pthread_barrier_init(&start,NULL,THREADS));
  Owner owners[THREADS]; pthread_t threads[THREADS];
  for (int i=0;i<THREADS;i++) { initialize(&owners[i],i+1,argv[0],argv[1]); CHECK(!pthread_create(&threads[i],&attributes,execute_owner,&owners[i])); }
  for (int i=0;i<THREADS;i++) CHECK(!pthread_join(threads[i],NULL));
  CHECK(!pthread_barrier_destroy(&start)); CHECK(!pthread_attr_destroy(&attributes));
  int after=descriptors();if(after!=before)fprintf(stderr,"native descriptor count before=%d after=%d\n",before,after);
  CHECK(after==before);
  for(int i=0;i<THREADS;i++){puts(owners[i].record);free(owners[i].record);}
  puts("four actual embedded runtimes completed on private native threads without descriptor growth");
  return 0;
}

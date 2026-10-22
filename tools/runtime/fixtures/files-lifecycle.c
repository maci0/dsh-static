#include "quickjs.h"
#include <dirent.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <uv.h>

extern int dsh_files_install(JSContext *, JSValue);
extern void dsh_files_teardown(JSContext *);
static _Thread_local uv_loop_t *current_loop;
uv_loop_t *dsh_uv_loop(void) { return current_loop; }
bool scr_exc_pending(void) { return false; }
void scr_island_bridge_exception(void) { abort(); }

#define CHECK(value) do { if (!(value)) { fprintf(stderr,"file lifecycle assertion at %d\n",__LINE__); abort(); } } while (0)
typedef struct Gate {
  int fd, writer;
  bool entered;
  uv_timer_t timer;
} Gate;
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t entered = PTHREAD_COND_INITIALIZER;
static pthread_barrier_t read_barrier, teardown_barrier;
static Gate *gates[4];
static void synchronize(pthread_barrier_t *barrier) {
  int result=pthread_barrier_wait(barrier);
  CHECK(!result || result==PTHREAD_BARRIER_SERIAL_THREAD);
}

ssize_t __real_read(int, void *, size_t);
ssize_t __wrap_read(int fd, void *bytes, size_t size) {
  CHECK(!pthread_mutex_lock(&mutex));
  for (size_t i=0;i<4;i++) if (gates[i] && gates[i]->fd==fd) {
    gates[i]->entered=true;
    CHECK(!pthread_cond_broadcast(&entered));
  }
  CHECK(!pthread_mutex_unlock(&mutex));
  return __real_read(fd,bytes,size);
}
static void release_read(uv_timer_t *timer) {
  Gate *gate = timer->data;
  CHECK(write(gate->writer,"x",1)==1);
  uv_close((uv_handle_t *)timer,NULL);
}
static void evaluate(JSContext *ctx, const char *source) {
  JSValue value = JS_Eval(ctx,source,strlen(source),"file-lifecycle.js",JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(value)) {
    JSValue error=JS_GetException(ctx); const char *message=JS_ToCString(ctx,error);
    fprintf(stderr,"file lifecycle JavaScript: %s\n",message?message:"exception"); abort();
  }
  JS_FreeValue(ctx,value);
}
static int descriptor_count(void) {
  DIR *directory=opendir("/proc/self/fd"); CHECK(directory);
  int count=0; struct dirent *entry;
  while ((entry=readdir(directory))) if (entry->d_name[0]!='.') count++;
  CHECK(!closedir(directory)); return count;
}
static void *exercise(void *opaque) {
  size_t index=(size_t)opaque;
  for (int round=0;round<8;round++) {
    uv_loop_t loop; CHECK(!uv_loop_init(&loop)); current_loop=&loop;
    JSRuntime *runtime=JS_NewRuntime(); CHECK(runtime);
    JSContext *ctx=JS_NewContext(runtime); CHECK(ctx);
    // Different allocation orders expose accidental reuse of another runtime's native class IDs.
    for (int n=0;n<round%4;n++) { JSClassID id=0; JSClassDef definition={.class_name="BeforeFile"};
      JS_NewClassID(runtime,&id); CHECK(!JS_NewClass(runtime,id,&definition)); }
    JSValue host=JS_NewObject(ctx); CHECK(!JS_IsException(host));
    CHECK(!dsh_files_install(ctx,host));
    JSValue global=JS_GetGlobalObject(ctx); CHECK(JS_SetPropertyStr(ctx,global,"host",host)>=0);
    int descriptors[2]; CHECK(!pipe(descriptors));
    char source[256]; snprintf(source,sizeof source,
      "host.fileRequest('openHandle','/proc/self/fd/%d',0,0,(error,file)=>{if(error)throw error;globalThis.file=file;});",descriptors[0]);
    evaluate(ctx,source);
    evaluate(ctx,"host.fileRequest('openHandle','/proc/version',0,0,(error,file)=>{if(error)throw error;globalThis.closingFile=file;});");
    CHECK(!uv_run(&loop,UV_RUN_DEFAULT));
    int closing_fd=open("/proc/version",O_RDONLY); CHECK(closing_fd>=0);
    CHECK(JS_SetPropertyStr(ctx,global,"closingFd",JS_NewInt32(ctx,closing_fd))>=0);
    JSValue file=JS_GetPropertyStr(ctx,global,"file");
    JSValue host_value=JS_GetPropertyStr(ctx,global,"host");
    JSValue fd_method=JS_GetPropertyStr(ctx,host_value,"fileFd"); JS_FreeValue(ctx,host_value);
    JSValue fd_value=JS_Call(ctx,fd_method,JS_UNDEFINED,1,&file); int32_t fd;
    CHECK(!JS_IsException(fd_value) && !JS_ToInt32(ctx,&fd,fd_value));
    JS_FreeValue(ctx,fd_value); JS_FreeValue(ctx,fd_method); JS_FreeValue(ctx,file);
    Gate gate={.fd=fd,.writer=descriptors[1]};
    CHECK(!pthread_mutex_lock(&mutex)); gates[index]=&gate; CHECK(!pthread_mutex_unlock(&mutex));
    evaluate(ctx,"globalThis.late=0;host.fileRequest('read',file,1,-1,()=>{late++;});globalThis.file=null;");
    CHECK(!pthread_mutex_lock(&mutex));
    while (!gate.entered) CHECK(!pthread_cond_wait(&entered,&mutex));
    CHECK(!pthread_mutex_unlock(&mutex));
    synchronize(&read_barrier);
    evaluate(ctx,"for(let i=0;i<128;i++)host.fileRequest('open','/proc/version',0,0,()=>{late++;});");
    evaluate(ctx,"host.fileRequest('close',closingFile,null,null,()=>{late++;});closingFile=null;host.fileRequest('close',closingFd,null,null,()=>{late++;});");
    CHECK(!uv_timer_init(&loop,&gate.timer)); gate.timer.data=&gate;
    CHECK(!uv_timer_start(&gate.timer,release_read,10,0));
    dsh_files_teardown(ctx); JS_RunGC(runtime);
    synchronize(&teardown_barrier);
    CHECK(!uv_run(&loop,UV_RUN_DEFAULT));
    evaluate(ctx,"if(late!==0)throw new Error('callback entered a stopped runtime');");
    CHECK(!uv_loop_close(&loop));
    CHECK(!pthread_mutex_lock(&mutex)); gates[index]=NULL; CHECK(!pthread_mutex_unlock(&mutex));
    CHECK(!close(descriptors[0]) && !close(descriptors[1]));
    JS_FreeValue(ctx,global); JS_FreeContext(ctx); JS_FreeRuntime(runtime); current_loop=NULL;
  }
  return NULL;
}
static void warm_work(uv_work_t *work) { (void)work; }
static void warm_done(uv_work_t *work,int status) { (void)work; CHECK(!status); }
int main(void) {
  // Start libuv's process-wide pool before taking the descriptor baseline.
  uv_loop_t loop; uv_work_t work; CHECK(!uv_loop_init(&loop));
  CHECK(!uv_queue_work(&loop,&work,warm_work,warm_done)); CHECK(!uv_run(&loop,UV_RUN_DEFAULT)); CHECK(!uv_loop_close(&loop));
  int before=descriptor_count(); pthread_t threads[4];
  CHECK(!pthread_barrier_init(&read_barrier,NULL,4)); CHECK(!pthread_barrier_init(&teardown_barrier,NULL,4));
  for (size_t i=0;i<4;i++) CHECK(!pthread_create(&threads[i],NULL,exercise,(void *)i));
  for (size_t i=0;i<4;i++) CHECK(!pthread_join(threads[i],NULL));
  CHECK(!pthread_barrier_destroy(&read_barrier)); CHECK(!pthread_barrier_destroy(&teardown_barrier));
  CHECK(descriptor_count()==before);
  puts("32 private runtimes drained running pipe reads, 4096 queued opens and 64 queued closes on four native threads without descriptor leaks");
  return 0;
}

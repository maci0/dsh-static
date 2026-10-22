#include "quickjs.h"
#include "bridge.h"
#include <stdlib.h>
#include <string.h>
#include <uv.h>

extern uv_loop_t *dsh_uv_loop(void);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern void scr_island_host_enter(void),scr_island_bridge_exception(void);
extern int scr_island_drain_jobs(void);
extern bool scr_exc_pending(void);
typedef struct Signal Signal;
struct Signal {
  uv_signal_t handle;
  JSContext *ctx;
  JSValue callback;
  char *name;
  Signal *next;
};
static _Thread_local Signal *signals;
static _Thread_local bool stopping;
static JSValue signal_error(JSContext *ctx,int status) {
  JSValue error=JS_NewError(ctx);if(JS_IsException(error))return error;
  if(JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,uv_err_name(status)))<0||
     JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,uv_err_name(status)))<0||
     JS_SetPropertyStr(ctx,error,"errno",JS_NewInt32(ctx,status))<0||
     JS_SetPropertyStr(ctx,error,"syscall",JS_NewString(ctx,"uv_signal_start"))<0){JS_FreeValue(ctx,error);return JS_EXCEPTION;}
  return JS_Throw(ctx,error);
}
static void closed(uv_handle_t *handle) {
  Signal *signal=handle->data;free(signal->name);free(signal);
}
static void stop(Signal *signal) {
  if(uv_signal_stop(&signal->handle))abort();
  JSValue callback=signal->callback;signal->callback=JS_UNDEFINED;JS_FreeValue(signal->ctx,callback);
  uv_close((uv_handle_t *)&signal->handle,closed);
}
static void delivered(uv_signal_t *handle,int number) {
  Signal *signal=handle->data;if(stopping)return;scr_island_host_enter();
  // Once/remove callbacks may close the watcher during this invocation.
  JSValue callback=JS_DupValue(signal->ctx,signal->callback),argument=JS_NewInt32(signal->ctx,number);
  JSValue result=JS_Call(signal->ctx,callback,JS_UNDEFINED,1,&argument);
  if(JS_IsException(result))scr_island_bridge_exception();
  JS_FreeValue(signal->ctx,result);JS_FreeValue(signal->ctx,callback);
  if(!scr_exc_pending())scr_island_drain_jobs();
  if(scr_exc_pending())uv_stop(dsh_uv_loop());
}
static Signal **find(const char *name) {
  Signal **at=&signals;while(*at&&strcmp((*at)->name,name))at=&(*at)->next;return at;
}
static JSValue start_signal(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(dsh_runtime_thread_id()!=0)return JS_UNDEFINED;
  if(argc<3||!JS_IsString(argv[0])||!JS_IsFunction(ctx,argv[2]))return JS_ThrowTypeError(ctx,"Signal name, number and callback required");
  int32_t number;if(JS_ToInt32(ctx,&number,argv[1])<0)return JS_EXCEPTION;
  const char *name=JS_ToCString(ctx,argv[0]);if(!name)return JS_EXCEPTION;
  if(*find(name)){JS_FreeCString(ctx,name);return JS_UNDEFINED;}
  Signal *signal=calloc(1,sizeof *signal);
  if(!signal){JS_FreeCString(ctx,name);return JS_ThrowOutOfMemory(ctx);}
  signal->name=strdup(name);JS_FreeCString(ctx,name);signal->ctx=ctx;
  if(!signal->name){free(signal);return JS_ThrowOutOfMemory(ctx);}
  signal->callback=dsh_async_context_bind(ctx,argv[2]);
  if(JS_IsException(signal->callback)){free(signal->name);free(signal);return JS_EXCEPTION;}
  int error=uv_signal_init(dsh_uv_loop(),&signal->handle);
  if(error){JS_FreeValue(ctx,signal->callback);free(signal->name);free(signal);return signal_error(ctx,error);}
  signal->handle.data=signal;error=uv_signal_start(&signal->handle,delivered,number);
  if(error){JS_FreeValue(ctx,signal->callback);signal->callback=JS_UNDEFINED;uv_close((uv_handle_t *)&signal->handle,closed);return signal_error(ctx,error);}
  uv_unref((uv_handle_t *)&signal->handle);signal->next=signals;signals=signal;return JS_UNDEFINED;
}
static JSValue stop_signal(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;if(dsh_runtime_thread_id()!=0)return JS_UNDEFINED;
  if(argc<1||!JS_IsString(argv[0]))return JS_ThrowTypeError(ctx,"Signal name required");
  const char *name=JS_ToCString(ctx,argv[0]);if(!name)return JS_EXCEPTION;
  Signal **at=find(name);JS_FreeCString(ctx,name);
  if(*at){Signal *signal=*at;*at=signal->next;stop(signal);}
  return JS_UNDEFINED;
}
static JSValue runtime_thread_id(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;(void)argc;(void)argv;return JS_NewInt32(ctx,dsh_runtime_thread_id());
}
void dsh_signals_teardown(JSContext *ctx) {
  (void)ctx;stopping=true;
  while(signals){Signal *signal=signals;signals=signal->next;stop(signal);}
}
int dsh_signals_install(JSContext *ctx,JSValue host) {
  const struct {const char *name;JSCFunction *function;int argc;} methods[]={
    {"signalStart",start_signal,3},{"signalStop",stop_signal,1},{"runtimeThreadId",runtime_thread_id,0}};
  for(size_t i=0;i<sizeof methods/sizeof methods[0];i++)if(JS_SetPropertyStr(ctx,host,methods[i].name,JS_NewCFunction(ctx,methods[i].function,methods[i].name,methods[i].argc))<0)return -1;
  return 0;
}

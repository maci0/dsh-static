#include <stdlib.h>
#include <string.h>
#include <uv.h>
#include "quickjs.h"
#include "glob-library.h"
extern uv_loop_t *dsh_uv_loop(void);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern void scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);

typedef struct GlobJob {
  uv_work_t work;
  JSContext *ctx;
  JSValue callback;
  char *patterns,*options;
  size_t pattern_size,option_size,size;
  uint8_t *bytes;
  int error;
  struct GlobJob *next;
} GlobJob;
static _Thread_local GlobJob *pending;
static _Thread_local bool stopping;
static void free_job(GlobJob *job) {
  free(job->patterns);free(job->options);free(job->bytes);free(job);
}
static void glob_work(uv_work_t *request) {
  GlobJob *job=request->data;
  job->error=dsh_glob_library((const uint8_t *)job->patterns,job->pattern_size,
    (const uint8_t *)job->options,job->option_size,&job->bytes,&job->size);
}
static void glob_done(uv_work_t *request,int status) {
  GlobJob *job=request->data; GlobJob **link=&pending;
  while(*link&&*link!=job)link=&(*link)->next;
  if(*link)*link=job->next;
  if(!stopping){
    JSContext *ctx=job->ctx; JSValue error=JS_NULL,result=JS_UNDEFINED;
    if(status<0||job->error){
      error=JS_NewError(ctx);
      if(!JS_IsException(error))JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,status<0?uv_strerror(status):strerror(job->error)));
    }else result=JS_ParseJSON(ctx,(char *)job->bytes,job->size,"<native-glob-result>");
    if(JS_IsException(error)||JS_IsException(result)||JS_HasException(ctx)){
      scr_island_bridge_exception();uv_stop(dsh_uv_loop());
    }else if(!scr_exc_pending()){
      JSValue args[]={error,result};JSValue returned=JS_Call(ctx,job->callback,JS_UNDEFINED,2,args);
      if(JS_IsException(returned)){scr_island_bridge_exception();uv_stop(dsh_uv_loop());}
      JS_FreeValue(ctx,returned);
    }
    JS_FreeValue(ctx,error);JS_FreeValue(ctx,result);JS_FreeValue(ctx,job->callback);
  }
  free_job(job);
}

/* Library-mode exports use byte spans; no value crosses runtime instances. */

static JSValue glob_sync(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc < 2 || !JS_IsString(argv[0]) || !JS_IsString(argv[1])) return JS_ThrowTypeError(ctx, "Native glob requires serialized arguments");
  size_t pattern_size, option_size;
  const char *patterns = JS_ToCStringLen(ctx, &pattern_size, argv[0]);
  if (!patterns) return JS_EXCEPTION;
  const char *options = JS_ToCStringLen(ctx, &option_size, argv[1]);
  if (!options) { JS_FreeCString(ctx, patterns); return JS_EXCEPTION; }
  uint8_t *bytes = NULL; size_t size = 0;
  int error = dsh_glob_library((const uint8_t *)patterns, pattern_size, (const uint8_t *)options, option_size, &bytes, &size);
  JS_FreeCString(ctx, patterns); JS_FreeCString(ctx, options);
  if (error) return JS_ThrowInternalError(ctx, "Native glob service failed: %s", strerror(error));
  JSValue result = JS_ParseJSON(ctx, (char *)bytes, size, "<native-glob-result>");
  free(bytes);
  return result;
}

static JSValue glob_async(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc<3||!JS_IsString(argv[0])||!JS_IsString(argv[1])||!JS_IsFunction(ctx,argv[2]))
    return JS_ThrowTypeError(ctx,"Native glob requires serialized arguments and a callback");
  GlobJob *job=calloc(1,sizeof *job);
  if(!job)return JS_ThrowOutOfMemory(ctx);
  job->ctx=ctx;job->callback=JS_UNDEFINED;job->work.data=job;
  const char *patterns=JS_ToCStringLen(ctx,&job->pattern_size,argv[0]);
  if(!patterns)goto fail;
  job->patterns=malloc(job->pattern_size+1);
  if(job->patterns)memcpy(job->patterns,patterns,job->pattern_size+1);
  JS_FreeCString(ctx,patterns);
  if(!job->patterns){JS_ThrowOutOfMemory(ctx);goto fail;}
  const char *options=JS_ToCStringLen(ctx,&job->option_size,argv[1]);
  if(!options)goto fail;
  job->options=malloc(job->option_size+1);
  if(job->options)memcpy(job->options,options,job->option_size+1);
  JS_FreeCString(ctx,options);
  if(!job->options){JS_ThrowOutOfMemory(ctx);goto fail;}
  job->callback=dsh_async_context_bind(ctx,argv[2]);
  if(JS_IsException(job->callback))goto fail;
  int error=uv_queue_work(dsh_uv_loop(),&job->work,glob_work,glob_done);
  if(error){JS_ThrowInternalError(ctx,"Cannot queue glob work: %s",uv_strerror(error));goto fail;}
  job->next=pending;pending=job;return JS_UNDEFINED;
fail:
  JS_FreeValue(ctx,job->callback);free_job(job);return JS_EXCEPTION;
}
void dsh_glob_teardown(JSContext *ctx) {
  stopping=true;
  for(GlobJob *job=pending;job;job=job->next){JS_FreeValue(ctx,job->callback);job->callback=JS_UNDEFINED;uv_cancel((uv_req_t *)&job->work);}
}
int dsh_glob_install(JSContext *ctx, JSValue host) {
  if(JS_SetPropertyStr(ctx,host,"globSync",JS_NewCFunction(ctx,glob_sync,"globSync",2))<0)return -1;
  return JS_SetPropertyStr(ctx,host,"globAsync",JS_NewCFunction(ctx,glob_async,"globAsync",3));
}

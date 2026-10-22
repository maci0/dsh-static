#include "quickjs.h"

extern const char dsh_async_context_script[],dsh_async_context_script_end[];

JSValue dsh_async_context_call(JSContext *ctx,JSValueConst frame,JSValueConst callback,JSValueConst self,int argc,JSValueConst *argv) {
  JSRuntime *runtime=JS_GetRuntime(ctx);
  JSValue prior=JS_GetAsyncContext(runtime);
  JS_SetAsyncContext(runtime,frame);
  JSValue result=JS_Call(ctx,callback,self,argc,argv);
  JS_SetAsyncContext(runtime,prior);JS_FreeValue(ctx,prior);
  return result;
}

static JSValue bound_call(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv,int magic,JSValueConst *data) {
  (void)magic;
  return dsh_async_context_call(ctx,data[1],data[0],self,argc,argv);
}

JSValue dsh_async_context_bind(JSContext *ctx,JSValueConst callback) {
  if(!JS_IsFunction(ctx,callback))return JS_ThrowTypeError(ctx,"Expected an async callback");
  JSValue frame=JS_GetAsyncContext(JS_GetRuntime(ctx));
  JSValueConst data[]={callback,frame};
  JSValue result=JS_NewCFunctionData(ctx,bound_call,0,0,2,data);
  JS_FreeValue(ctx,frame);return result;
}

static JSValue get_context(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;(void)argc;(void)argv;
  return JS_GetAsyncContext(JS_GetRuntime(ctx));
}
static JSValue set_context(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  JS_SetAsyncContext(JS_GetRuntime(ctx),argc?argv[0]:JS_UNDEFINED);return JS_UNDEFINED;
}
static JSValue bind_context(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  return dsh_async_context_bind(ctx,argc?argv[0]:JS_UNDEFINED);
}

int dsh_async_context_install(JSContext *ctx,JSValue host) {
  JS_SetPropertyStr(ctx,host,"asyncContextGet",JS_NewCFunction(ctx,get_context,"asyncContextGet",0));
  JS_SetPropertyStr(ctx,host,"asyncContextSet",JS_NewCFunction(ctx,set_context,"asyncContextSet",1));
  JS_SetPropertyStr(ctx,host,"asyncContextBind",JS_NewCFunction(ctx,bind_context,"asyncContextBind",1));
  if(JS_HasException(ctx))return -1;
  JSValue factory=JS_Eval(ctx,dsh_async_context_script,dsh_async_context_script_end-dsh_async_context_script,"<async-context>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"asyncLocalStorageFactory",factory)<0?-1:0;
}

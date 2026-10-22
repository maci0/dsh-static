#include <time.h>
#include "quickjs.h"

extern const char dsh_performance_script[],dsh_performance_script_end[];
static struct timespec wall_origin,monotonic_origin;
static int clock_error;

__attribute__((constructor)) static void initialize_performance_clock(void){
  clock_error=clock_gettime(CLOCK_REALTIME,&wall_origin)||clock_gettime(CLOCK_MONOTONIC,&monotonic_origin);
}

static JSValue clock_origin(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;(void)argv;
  if(clock_error)return JS_ThrowInternalError(ctx,"Native performance clock initialization failed");
  JSValue result=JS_NewArray(ctx);
  if(JS_IsException(result))return result;
  if(JS_SetPropertyUint32(ctx,result,0,JS_NewFloat64(ctx,(double)wall_origin.tv_sec*1000+wall_origin.tv_nsec/1e6))<0||
     JS_SetPropertyUint32(ctx,result,1,JS_NewFloat64(ctx,(double)monotonic_origin.tv_sec))<0||
     JS_SetPropertyUint32(ctx,result,2,JS_NewFloat64(ctx,(double)monotonic_origin.tv_nsec))<0){JS_FreeValue(ctx,result);return JS_EXCEPTION;}
  return result;
}

int dsh_performance_install(JSContext *ctx,JSValue host){
  JSValue factory=JS_Eval(ctx,dsh_performance_script,dsh_performance_script_end-dsh_performance_script,"<native-performance>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;
  if(JS_SetPropertyStr(ctx,host,"performanceFactory",factory)<0)return -1;
  return JS_SetPropertyStr(ctx,host,"performanceOrigin",JS_NewCFunction(ctx,clock_origin,"performanceOrigin",0))<0?-1:0;
}

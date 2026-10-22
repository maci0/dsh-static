#include "quickjs.h"
#include "../runtime-cleanup.h"
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <uv.h>

extern uv_loop_t *dsh_uv_loop(void);
typedef struct {
  uv_work_t request;
  JSContext *ctx;
  JSValue callback;
  pthread_t owner;
} ShutdownWork;
static void shutdown_work(uv_work_t *request) {
  ShutdownWork *work=request->data;
  if (pthread_equal(work->owner,pthread_self())) abort();
  uv_sleep(30);
}
static void shutdown_done(uv_work_t *request,int status) {
  ShutdownWork *work=request->data;
  if (status || !pthread_equal(work->owner,pthread_self())) abort();
  JS_FreeValue(work->ctx,work->callback);
  free(work);
  puts("native request drained before runtime release");
}
static JSValue queue_shutdown_work(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if (!argc || !JS_IsFunction(ctx,argv[0])) return JS_ThrowTypeError(ctx,"shutdown callback required");
  ShutdownWork *work=calloc(1,sizeof *work);
  if (!work) return JS_ThrowOutOfMemory(ctx);
  work->ctx=ctx; work->callback=JS_DupValue(ctx,argv[0]); work->owner=pthread_self(); work->request.data=work;
  int status=uv_queue_work(dsh_uv_loop(),&work->request,shutdown_work,shutdown_done);
  if (status) {
    JS_FreeValue(ctx,work->callback); free(work);
    return JS_ThrowInternalError(ctx,"shutdown work: %s",uv_strerror(status));
  }
  return JS_UNDEFINED;
}

static _Thread_local pthread_t cleanup_owner;
static void cleanup_first(void) {
  if (!pthread_equal(cleanup_owner, pthread_self())) abort();
  puts("runtime cleanup first");
}
static void cleanup_second(void) {
  if (!pthread_equal(cleanup_owner, pthread_self())) abort();
  puts("runtime cleanup second");
}
static JSValue register_cleanup(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self; (void)argc; (void)argv;
  cleanup_owner = pthread_self();
  if (dsh_runtime_atexit(cleanup_first) || dsh_runtime_atexit(cleanup_second)) return JS_ThrowOutOfMemory(ctx);
  return JS_UNDEFINED;
}

static JSValue force_gc(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self; (void)argc; (void)argv;
  JS_RunGC(JS_GetRuntime(ctx));
  return JS_UNDEFINED;
}

static JSValue bytecode_roundtrip(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx,"source string required");
  size_t length;
  const char *source = JS_ToCStringLen(ctx,&length,argv[0]);
  if (!source) return JS_EXCEPTION;
  JSValue compiled = JS_Eval(ctx,source,length,"roundtrip-input.js",JS_EVAL_TYPE_GLOBAL|JS_EVAL_FLAG_COMPILE_ONLY);
  JS_FreeCString(ctx,source);
  if (JS_IsException(compiled)) return compiled;
  uint8_t *bytes = JS_WriteObject(ctx,&length,compiled,JS_WRITE_OBJ_BYTECODE);
  JS_FreeValue(ctx,compiled);
  if (!bytes) return JS_EXCEPTION;
  JSValue restored = JS_ReadObject(ctx,bytes,length,JS_READ_OBJ_BYTECODE);
  js_free(ctx,bytes);
  return JS_IsException(restored) ? restored : JS_EvalFunction(ctx,restored);
}

/* Linked only into the fixture probe, never either application host. */
void dsh_fixture_install(JSContext *ctx) {
  JSValue global = JS_GetGlobalObject(ctx);
  JS_DefinePropertyValueStr(ctx, global, "gc", JS_NewCFunction(ctx, force_gc, "dsh-test-gc", 0), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_DefinePropertyValueStr(ctx, global, "dshTestBytecodeRoundtrip", JS_NewCFunction(ctx, bytecode_roundtrip, "dsh-test-bytecode-roundtrip", 1), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_DefinePropertyValueStr(ctx, global, "dshTestRegisterRuntimeCleanup", JS_NewCFunction(ctx, register_cleanup, "dsh-test-register-cleanup", 0), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_DefinePropertyValueStr(ctx, global, "dshTestQueueNativeShutdownWork", JS_NewCFunction(ctx, queue_shutdown_work, "dsh-test-shutdown-work", 1), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_FreeValue(ctx, global);
}

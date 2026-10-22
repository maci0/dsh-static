/* Static QuickJS port of native/system's asynchronous flock binding (BSD-3-Clause; see native/system/LICENSE). */
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <sys/file.h>
#include <uv.h>
#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);

extern uv_loop_t *dsh_uv_loop(void);
extern void scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);

typedef struct Lock {
  uv_work_t work;
  JSContext *ctx;
  JSValue callback;
  int fd, error;
  struct Lock *next;
} Lock;
static _Thread_local Lock *pending;
static _Thread_local bool stopping;

static void execute_lock(uv_work_t *work) {
  Lock *job = work->data;
  job->error = flock(job->fd, LOCK_EX | LOCK_NB) == 0 ? 0 : errno;
}

static void complete_lock(uv_work_t *work, int status) {
  Lock *job = work->data;
  Lock **link = &pending;
  while (*link && *link != job) link = &(*link)->next;
  if (*link) *link = job->next;
  if (!stopping) {
    if (status < 0) {
      JS_ThrowInternalError(job->ctx,"flock async work failed: %s",uv_strerror(status));
      scr_island_bridge_exception();
      uv_stop(dsh_uv_loop());
    } else if (!scr_exc_pending()) {
      JSValue error = JS_NewInt32(job->ctx,job->error);
      JSValue result = JS_Call(job->ctx,job->callback,JS_UNDEFINED,1,&error);
      if (JS_IsException(result)) { scr_island_bridge_exception(); uv_stop(dsh_uv_loop()); }
      JS_FreeValue(job->ctx,result);
    }
    JS_FreeValue(job->ctx,job->callback);
  }
  free(job);
}

static JSValue try_lock(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  double fd;
  if (argc < 1 || !JS_IsNumber(argv[0])) return JS_ThrowTypeError(ctx,"fd must be a number");
  if (JS_ToFloat64(ctx,&fd,argv[0]) < 0) return JS_EXCEPTION;
  if (!isfinite(fd) || fd < INT_MIN || fd > INT_MAX || trunc(fd) != fd)
    return JS_ThrowRangeError(ctx,"fd must be a signed C int");
  if (argc < 2 || !JS_IsFunction(ctx,argv[1])) return JS_ThrowTypeError(ctx,"callback must be a function");
  Lock *job = calloc(1,sizeof *job);
  if (!job) return JS_ThrowOutOfMemory(ctx);
  job->ctx = ctx; job->fd = (int)fd; job->callback = dsh_async_context_bind(ctx,argv[1]); job->work.data = job;
  if(JS_IsException(job->callback)){free(job);return JS_EXCEPTION;}
  int error = uv_queue_work(dsh_uv_loop(),&job->work,execute_lock,complete_lock);
  if (error < 0) {
    JS_FreeValue(ctx,job->callback); free(job);
    return JS_ThrowInternalError(ctx,"Cannot queue flock async work: %s",uv_strerror(error));
  }
  job->next = pending; pending = job;
  return JS_UNDEFINED;
}

void dsh_flock_teardown(JSContext *ctx) {
  stopping = true;
  for (Lock *job = pending; job; job = job->next) {
    JS_FreeValue(ctx,job->callback); job->callback = JS_UNDEFINED;
    uv_cancel((uv_req_t *)&job->work);
  }
  /* The owning loop drains completions after their JS callbacks have been released. */
}

int dsh_flock_install(JSContext *ctx, JSValue host) {
  return JS_SetPropertyStr(ctx,host,"tryLock",JS_NewCFunction(ctx,try_lock,"tryLock",2));
}

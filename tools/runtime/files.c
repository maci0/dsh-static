#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <uv.h>
#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);

extern uv_loop_t *dsh_uv_loop(void);
extern void scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);
extern const char dsh_files_script[], dsh_files_script_end[];

typedef struct { int fd; unsigned refs; } File;
typedef struct FileJob {
  uv_fs_t request;
  JSContext *ctx;
  JSValue callback;
  File *file;
  int operation;
  bool bigint;
  char *path, *destination, *bytes;
  struct FileJob *next;
} FileJob;
static const char *const operations[] = {
  "open", "openHandle", "close", "read", "write", "fstat", "fsync", "fdatasync", "ftruncate", "fchmod", "stat", "lstat", "mkdir", "rename"
};
static _Thread_local JSClassID file_class;
static _Thread_local FileJob *pending;
static _Thread_local bool stopping;

static void file_release(File *file) {
  if (file && --file->refs == 0) {
    if (file->fd >= 0) close(file->fd);
    free(file);
  }
}
static void file_finalize(JSRuntime *runtime, JSValue value) {
  (void)runtime;
  file_release(JS_GetOpaque(value,file_class));
}
static JSValue file_value(JSContext *ctx, int fd) {
  File *file = malloc(sizeof *file);
  if (!file) { close(fd); return JS_ThrowOutOfMemory(ctx); }
  *file = (File){.fd=fd,.refs=1};
  JSValue value = JS_NewObjectClass(ctx,file_class);
  if (JS_IsException(value)) { file_release(file); return value; }
  JS_SetOpaque(value,file);
  return value;
}
static JSValue file_fd(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  File *file = argc ? JS_GetOpaque2(ctx,argv[0],file_class) : NULL;
  if (!argc) return JS_ThrowTypeError(ctx,"Missing native FileHandle");
  return file ? JS_NewInt32(ctx,file->fd) : JS_EXCEPTION;
}

static JSValue syscall_error(JSContext *ctx, int status, const char *syscall, const char *path, const char *destination) {
  JSValue error = JS_NewError(ctx);
  if (JS_IsException(error)) return error;
  const char *pattern = destination ? "%s: %s, %s '%s' -> '%s'" : path ? "%s: %s, %s '%s'" : "%s: %s, %s";
  int length = snprintf(NULL, 0, pattern, uv_err_name(status), uv_strerror(status), syscall, path ? path : "", destination);
  if (length < 0) { JS_FreeValue(ctx, error); return JS_ThrowRangeError(ctx, "System error message is too long"); }
  char *message = js_malloc(ctx, (size_t)length + 1);
  if (!message) { JS_FreeValue(ctx, error); return JS_EXCEPTION; }
  snprintf(message, (size_t)length + 1, pattern, uv_err_name(status), uv_strerror(status), syscall, path ? path : "", destination);
  JSValue text = JS_NewStringLen(ctx, message, (size_t)length); js_free(ctx, message);
  if (JS_IsException(text)) { JS_FreeValue(ctx, error); return JS_EXCEPTION; }
  if (JS_SetPropertyStr(ctx,error,"message",text) < 0 ||
      JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,uv_err_name(status))) < 0 ||
      JS_SetPropertyStr(ctx,error,"errno",JS_NewInt32(ctx,status)) < 0 ||
      JS_SetPropertyStr(ctx,error,"syscall",JS_NewString(ctx,syscall)) < 0 ||
      (path && JS_SetPropertyStr(ctx,error,"path",JS_NewString(ctx,path)) < 0) ||
      (destination && JS_SetPropertyStr(ctx,error,"dest",JS_NewString(ctx,destination)) < 0)) {
    JS_FreeValue(ctx,error); return JS_EXCEPTION;
  }
  return error;
}
static JSValue file_error(FileJob *job, int status) {
  return syscall_error(job->ctx, status, job->operation == 1 ? "open" : operations[job->operation], job->path, job->destination);
}
static JSValue change_directory(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  bool string = argc && JS_IsString(argv[0]);
  size_t length = 0;
  const char *directory = string ? JS_ToCStringLen(ctx, &length, argv[0]) : NULL;
  if (string && !directory) return JS_EXCEPTION;
  // Reject NUL at the native boundary so libc cannot receive a truncated path.
  if (!string || memchr(directory, 0, length)) {
    if (directory) JS_FreeCString(ctx, directory);
    JS_ThrowTypeError(ctx, string ? "directory must not contain null bytes" : "directory must be a string");
    JSValue error = JS_GetException(ctx);
    JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, string ? "ERR_INVALID_ARG_VALUE" : "ERR_INVALID_ARG_TYPE"));
    return JS_Throw(ctx, error);
  }
  int status = uv_chdir(directory);
  JSValue result = JS_UNDEFINED;
  if (status < 0) {
    char previous[PATH_MAX]; size_t capacity = sizeof previous;
    const char *path = uv_cwd(previous, &capacity) == 0 ? previous : NULL;
    result = JS_Throw(ctx, syscall_error(ctx, status, "chdir", path, directory));
  }
  JS_FreeCString(ctx, directory);
  return result;
}

static JSValue stat_values(JSContext *ctx, const uv_stat_t *stat, bool bigint) {
  const uint64_t fields[] = {stat->st_dev,stat->st_mode,stat->st_nlink,stat->st_uid,stat->st_gid,
    stat->st_rdev,stat->st_blksize,stat->st_ino,stat->st_size,stat->st_blocks};
  const uv_timespec_t times[] = {stat->st_atim,stat->st_mtim,stat->st_ctim,stat->st_birthtim};
  JSValue result = JS_NewArray(ctx);
  if (JS_IsException(result)) return result;
  for (uint32_t i=0;i<10;i++) {
    JSValue value = bigint ? JS_NewBigInt64(ctx,(int64_t)fields[i]) : JS_NewFloat64(ctx,(double)fields[i]);
    if (JS_SetPropertyUint32(ctx,result,i,value)<0) goto fail;
  }
  for (uint32_t i=0;i<4;i++) {
    JSValue seconds = bigint ? JS_NewBigInt64(ctx,times[i].tv_sec) : JS_NewFloat64(ctx,times[i].tv_sec);
    JSValue nanos = bigint ? JS_NewBigInt64(ctx,times[i].tv_nsec) : JS_NewFloat64(ctx,times[i].tv_nsec);
    if (JS_SetPropertyUint32(ctx,result,10+i*2,seconds)<0) {JS_FreeValue(ctx,nanos); goto fail;}
    if (JS_SetPropertyUint32(ctx,result,11+i*2,nanos)<0) goto fail;
  }
  return result;
fail:
  JS_FreeValue(ctx,result); return JS_EXCEPTION;
}

static JSValue result_value(FileJob *job) {
  JSContext *ctx = job->ctx;
  switch (job->operation) {
    case 0: case 4: return JS_NewInt64(ctx,job->request.result);
    case 1: return file_value(ctx,(int)job->request.result);
    case 3: return JS_NewUint8ArrayCopy(ctx,(const uint8_t *)job->bytes,(size_t)job->request.result);
    case 5: case 10: case 11: return stat_values(ctx,&job->request.statbuf,job->bigint);
    default: return JS_UNDEFINED;
  }
}
static void free_job(FileJob *job) {
  file_release(job->file);
  uv_fs_req_cleanup(&job->request);
  free(job->path); free(job->destination); free(job->bytes); free(job);
}
static void file_done(uv_fs_t *request) {
  FileJob *job = request->data;
  FileJob **link = &pending;
  while (*link && *link != job) link = &(*link)->next;
  if (*link) *link = job->next;
  if (stopping) {
    if (job->operation <= 1 && request->result >= 0) close((int)request->result);
  } else {
    JSValue error = request->result < 0 ? file_error(job,(int)request->result) : JS_NULL;
    JSValue value = request->result < 0 ? JS_UNDEFINED : result_value(job);
    if (JS_IsException(error) || JS_IsException(value) || JS_HasException(job->ctx)) {
      scr_island_bridge_exception(); uv_stop(dsh_uv_loop());
    } else if (!scr_exc_pending()) {
      JSValue args[] = {error,value};
      JSValue returned = JS_Call(job->ctx,job->callback,JS_UNDEFINED,2,args);
      if (JS_IsException(returned)) {scr_island_bridge_exception(); uv_stop(dsh_uv_loop());}
      JS_FreeValue(job->ctx,returned);
    }
    JS_FreeValue(job->ctx,error); JS_FreeValue(job->ctx,value); JS_FreeValue(job->ctx,job->callback);
  }
  free_job(job);
}

static bool integer(JSContext *ctx, JSValueConst value, int64_t min, int64_t max, int64_t *result) {
  double number;
  if (!JS_IsNumber(value) || JS_ToFloat64(ctx,&number,value)<0 || !isfinite(number) ||
      trunc(number)!=number || number < min || number > max) {
    JS_ThrowTypeError(ctx,"Invalid native file integer"); return false;
  }
  *result = (int64_t)number; return true;
}
static char *copy_path(JSContext *ctx, JSValueConst value) {
  size_t length = 0;
  bool string = JS_IsString(value);
  const char *path = string ? JS_ToCStringLen(ctx,&length,value) : (const char *)JS_GetUint8Array(ctx,&length,value);
  if (!path && JS_HasException(ctx)) return NULL;
  char *copy = NULL;
  if (length && memchr(path,0,length)) JS_ThrowTypeError(ctx,"File path contains NUL");
  else {
    copy = malloc(length+1);
    if (copy) {if (length) memcpy(copy,path,length); copy[length]=0;}
    else JS_ThrowOutOfMemory(ctx);
  }
  if (string) JS_FreeCString(ctx,path);
  return copy;
}
static JSValue file_request(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc < 5 || !JS_IsString(argv[0]) || (!JS_IsNull(argv[4]) && !JS_IsFunction(ctx,argv[4])))
    return JS_ThrowTypeError(ctx,"Invalid native file request");
  const char *name = JS_ToCString(ctx,argv[0]);
  if (!name) return JS_EXCEPTION;
  int operation;
  int count = sizeof operations / sizeof *operations;
  for (operation=0;operation<count;operation++) if (!strcmp(name,operations[operation])) break;
  JS_FreeCString(ctx,name);
  if (operation==count) return JS_ThrowTypeError(ctx,"Unknown native file operation");
  bool async = !JS_IsNull(argv[4]);
  if (operation==1 && !async) return JS_ThrowTypeError(ctx,"FileHandle open requires asynchronous ownership");
  FileJob *job = calloc(1,sizeof *job);
  if (!job) return JS_ThrowOutOfMemory(ctx);
  job->ctx = ctx; job->operation = operation; job->request.data = job;
  job->callback = JS_UNDEFINED;
  int64_t fd=-1, first=0, second=0;
  if (operation <= 1 || operation >= 10) {
    job->path = copy_path(ctx,argv[1]);
    if (!job->path) goto fail;
  } else if (JS_IsNumber(argv[1])) {
    if (!integer(ctx,argv[1],0,INT_MAX,&fd)) goto fail;
  } else {
    job->file = JS_GetOpaque2(ctx,argv[1],file_class);
    if (!job->file) goto fail;
    job->file->refs++; fd = job->file->fd;
  }
  if (operation==13 && !(job->destination=copy_path(ctx,argv[2]))) goto fail;
  if (operation <= 1) {
    if (!integer(ctx,argv[2],INT_MIN,INT_MAX,&first) || !integer(ctx,argv[3],0,UINT_MAX,&second)) goto fail;
  } else if (operation == 3 || operation == 4) {
    if (JS_IsBigInt(argv[3])) {
      if (JS_ToBigInt64(ctx,&second,argv[3])<0) goto fail;
      JSValue exact = JS_NewBigInt64(ctx,second);
      bool valid = second >= -1 && JS_IsStrictEqual(ctx,exact,argv[3]);
      JS_FreeValue(ctx,exact);
      if (!valid) {JS_ThrowRangeError(ctx,"Invalid native file position"); goto fail;}
    } else if (!integer(ctx,argv[3],-1,INT64_C(9007199254740991),&second)) goto fail;
    if (operation == 3) {
      if (!integer(ctx,argv[2],0,INT_MAX,&first)) goto fail;
      job->bytes = malloc(first ? (size_t)first : 1);
    } else {
      size_t length;
      uint8_t *bytes = JS_GetUint8Array(ctx,&length,argv[2]);
      if (!bytes && JS_HasException(ctx)) goto fail;
      if (length > INT_MAX) {JS_ThrowRangeError(ctx,"File request is too large"); goto fail;}
      first = (int64_t)length;
      job->bytes = malloc(length ? length : 1);
      if (job->bytes && length) memcpy(job->bytes,bytes,length);
    }
    if (!job->bytes) {JS_ThrowOutOfMemory(ctx); goto fail;}
  } else if (operation == 8 || operation == 9 || operation == 12) {
    if (!integer(ctx,argv[2],0,operation!=8 ? UINT_MAX : INT64_C(9007199254740991),&first)) goto fail;
  }
  if (operation==5 || operation==10 || operation==11) {
    if (!JS_IsBool(argv[2])) {JS_ThrowTypeError(ctx,"Native stat bigint must be boolean"); goto fail;}
    job->bigint = JS_ToBool(ctx,argv[2]);
  }
  if(async){job->callback=dsh_async_context_bind(ctx,argv[4]);if(JS_IsException(job->callback))goto fail;}
  uv_fs_cb callback = async ? file_done : NULL;
  uv_loop_t *loop = dsh_uv_loop();
  uv_buf_t buffer = uv_buf_init(job->bytes,(unsigned int)first);
  int status;
  switch (operation) {
    case 0: case 1: status=uv_fs_open(loop,&job->request,job->path,(int)first,(int)second,callback); break;
    case 2: status=uv_fs_close(loop,&job->request,(int)fd,callback); break;
    case 3: status=uv_fs_read(loop,&job->request,(int)fd,&buffer,1,second,callback); break;
    case 4: status=uv_fs_write(loop,&job->request,(int)fd,&buffer,1,second,callback); break;
    case 5: status=uv_fs_fstat(loop,&job->request,(int)fd,callback); break;
    case 6: status=uv_fs_fsync(loop,&job->request,(int)fd,callback); break;
    case 7: status=uv_fs_fdatasync(loop,&job->request,(int)fd,callback); break;
    case 8: status=uv_fs_ftruncate(loop,&job->request,(int)fd,first,callback); break;
    case 9: status=uv_fs_fchmod(loop,&job->request,(int)fd,(int)first,callback); break;
    case 10: status=uv_fs_stat(loop,&job->request,job->path,callback); break;
    case 11: status=uv_fs_lstat(loop,&job->request,job->path,callback); break;
    case 12: status=uv_fs_mkdir(loop,&job->request,job->path,(int)first,callback); break;
    default: status=uv_fs_rename(loop,&job->request,job->path,job->destination,callback); break;
  }
  if (status < 0) {
    JSValue error = file_error(job,status);
    JS_FreeValue(ctx,job->callback);free_job(job); return JS_IsException(error) ? error : JS_Throw(ctx,error);
  }
  if (operation==2 && job->file) job->file->fd=-1;
  if (async) {
    job->next=pending; pending=job;
    return JS_UNDEFINED;
  }
  JSValue value = result_value(job);
  free_job(job); return value;
fail:
  JS_FreeValue(ctx,job->callback);free_job(job); return JS_EXCEPTION;
}

void dsh_files_teardown(JSContext *ctx) {
  stopping = true;
  for (FileJob *job=pending;job;job=job->next) {
    JS_FreeValue(ctx,job->callback); job->callback=JS_UNDEFINED;
    // Close has already taken descriptor ownership; cancelling it would orphan the descriptor.
    if (job->operation != 2) uv_cancel((uv_req_t *)&job->request);
  }
}
int dsh_files_install(JSContext *ctx, JSValue host) {
  if (pending) { JS_ThrowInternalError(ctx,"Native file requests from the previous runtime have not drained"); return -1; }
  // Each runtime allocates its own class ID; completions must drain before its thread can start another runtime.
  file_class = 0; stopping = false;
  JSClassDef definition = {.class_name="DshFile",.finalizer=file_finalize};
  JS_NewClassID(JS_GetRuntime(ctx),&file_class);
  if (JS_NewClass(JS_GetRuntime(ctx),file_class,&definition)<0) return -1;
  JS_SetPropertyStr(ctx,host,"fileFd",JS_NewCFunction(ctx,file_fd,"fileFd",1));
  JS_SetPropertyStr(ctx,host,"chdir",JS_NewCFunction(ctx,change_directory,"chdir",1));
  JS_SetPropertyStr(ctx,host,"fileRequest",JS_NewCFunction(ctx,file_request,"fileRequest",5));
  if (JS_HasException(ctx)) return -1;
  JSValue factory = JS_Eval(ctx,dsh_files_script,dsh_files_script_end-dsh_files_script,"<native-files>",JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return -1;
  return JS_SetPropertyStr(ctx,host,"filesFactory",factory)<0 ? -1 : 0;
}

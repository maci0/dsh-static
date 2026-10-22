#include "clone-data.h"
#include <stddef.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef union {
  struct { atomic_size_t references; } state;
  max_align_t alignment;
} SharedHeader;

struct DshCloneData {
  uint8_t *bytes;
  size_t size;
  JSSABTab shared;
};

static void *shared_alloc(void *opaque, size_t size) {
  (void)opaque;
  if (size > SIZE_MAX - sizeof(SharedHeader)) return NULL;
  SharedHeader *header = malloc(sizeof *header + size);
  if (!header) return NULL;
  atomic_init(&header->state.references, 1);
  return header + 1;
}
static void shared_dup(void *opaque, void *pointer) {
  (void)opaque;
  SharedHeader *header = (SharedHeader *)pointer - 1;
  atomic_fetch_add_explicit(&header->state.references, 1, memory_order_relaxed);
}
static void shared_free(void *opaque, void *pointer) {
  (void)opaque;
  SharedHeader *header = (SharedHeader *)pointer - 1;
  if (atomic_fetch_sub_explicit(&header->state.references, 1, memory_order_acq_rel) == 1) free(header);
}
void dsh_clone_runtime_init(JSRuntime *runtime) {
  const JSSharedArrayBufferFunctions functions = {
    .sab_alloc=shared_alloc, .sab_dup=shared_dup, .sab_free=shared_free,
  };
  JS_SetSharedArrayBufferFunctions(runtime, &functions);
}

DshCloneData *dsh_clone_write(JSContext *ctx, JSValueConst value) {
  size_t size;
  JSSABTab shared;
  uint8_t *bytes = JS_WriteObject2(ctx, &size, value, JS_WRITE_OBJ_REFERENCE | JS_WRITE_OBJ_SAB, &shared);
  if (!bytes) return NULL;
  DshCloneData *data = calloc(1, sizeof *data);
  if (data) {
    data->size = size;
    data->bytes = malloc(size);
    if (shared.len) data->shared.tab = malloc(shared.len * sizeof *shared.tab);
  }
  if (!data || !data->bytes || (shared.len && !data->shared.tab)) {
    dsh_clone_free(data);
    js_free(ctx, bytes); js_free(ctx, shared.tab);
    JS_ThrowOutOfMemory(ctx); return NULL;
  }
  memcpy(data->bytes, bytes, size);
  for (size_t i=0; i<shared.len; i++) {
    data->shared.tab[i] = shared.tab[i];
    shared_dup(NULL, shared.tab[i]);
  }
  data->shared.len = shared.len;
  js_free(ctx, bytes); js_free(ctx, shared.tab);
  return data;
}
JSValue dsh_clone_read(JSContext *ctx, const DshCloneData *data) {
  // Native pointers are accepted only from this process's private serializer.
  return JS_ReadObject(ctx, data->bytes, data->size, JS_READ_OBJ_REFERENCE | JS_READ_OBJ_SAB);
}
void dsh_clone_free(DshCloneData *data) {
  if (!data) return;
  for (size_t i=0; i<data->shared.len; i++) shared_free(NULL, data->shared.tab[i]);
  free(data->shared.tab); free(data->bytes); free(data);
}

static JSValue buffer_kind(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)ctx; (void)self;
  return JS_NewInt32(ctx, argc ? JS_IsArrayBuffer(argv[0]) ? 1 : JS_IsSharedArrayBuffer(argv[0]) ? 2 : 0 : 0);
}
static JSValue buffer_clone(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc || (!JS_IsArrayBuffer(argv[0]) && !JS_IsSharedArrayBuffer(argv[0])))
    return JS_ThrowTypeError(ctx, "Expected an ArrayBuffer or SharedArrayBuffer");
  DshCloneData *data = dsh_clone_write(ctx, argv[0]);
  if (!data) return JS_EXCEPTION;
  JSValue result = dsh_clone_read(ctx, data);
  dsh_clone_free(data); return result;
}
static JSValue transferable(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  return JS_NewBool(ctx, argc && JS_IsTransferableArrayBuffer(argv[0]));
}
static JSValue detach(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc) return JS_ThrowTypeError(ctx, "Expected an ArrayBuffer");
  if (JS_DetachArrayBufferForTransfer(ctx, argv[0]) < 0) return JS_EXCEPTION;
  return JS_UNDEFINED;
}
static JSValue mark_buffer(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc) JS_SetArrayBufferNonTransferable(ctx,argv[0]);
  return JS_UNDEFINED;
}
static JSValue view_type(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  int type=argc?JS_GetTypedArrayType(argv[0]):-1;
  if(type>=0) {
    JSValue buffer=JS_GetTypedArrayBuffer(ctx,argv[0],NULL,NULL,NULL);
    if(JS_IsException(buffer)) return buffer;
    JS_FreeValue(ctx,buffer);
  }
  return JS_NewInt32(ctx,type);
}
int dsh_clone_install(JSContext *ctx, JSValue host) {
  if (JS_SetPropertyStr(ctx,host,"arrayBufferKind",JS_NewCFunction(ctx,buffer_kind,"arrayBufferKind",1)) < 0 ||
      JS_SetPropertyStr(ctx,host,"cloneArrayBuffer",JS_NewCFunction(ctx,buffer_clone,"cloneArrayBuffer",1)) < 0 ||
      JS_SetPropertyStr(ctx,host,"transferableArrayBuffer",JS_NewCFunction(ctx,transferable,"transferableArrayBuffer",1)) < 0 ||
      JS_SetPropertyStr(ctx,host,"markBufferUntransferable",JS_NewCFunction(ctx,mark_buffer,"markBufferUntransferable",1)) < 0 ||
      JS_SetPropertyStr(ctx,host,"arrayViewType",JS_NewCFunction(ctx,view_type,"arrayViewType",1)) < 0) return -1;
  return JS_SetPropertyStr(ctx,host,"detachArrayBuffer",JS_NewCFunction(ctx,detach,"detachArrayBuffer",1));
}

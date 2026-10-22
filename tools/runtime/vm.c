#include "quickjs.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <uv.h>

extern JSContext *dsh_realm_context(JSContext *, JSValueConst);
extern const char dsh_vm_script[], dsh_vm_script_end[];
static _Thread_local JSClassID global_class, script_class;
typedef struct { JSValue sandbox, intrinsics; } Global;
typedef struct { uint8_t *bytes; size_t length; } Script;
typedef struct Deadline { uint64_t at; uint32_t milliseconds; bool expired; JSContext *context; struct Deadline *previous; } Deadline;
static _Thread_local Deadline *active_deadline;
static _Thread_local JSContext *host_context;

static JSValue missing_import(JSContext *ctx, JSValueConst specifier, JSValueConst attributes, void *opaque) {
  (void)specifier; (void)attributes;
  JSValue error = JS_NewError(opaque);
  if (JS_IsException(error)) return error;
  JS_DefinePropertyValueStr(ctx, error, "message", JS_NewString(ctx, "A dynamic import callback was not specified."), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_DefinePropertyValueStr(ctx, error, "code", JS_NewString(ctx, "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING"), JS_PROP_C_W_E);
  return JS_Throw(ctx, error);
}

static void free_descriptor(JSContext *ctx, JSPropertyDescriptor *descriptor) {
  JS_FreeValue(ctx, descriptor->value); JS_FreeValue(ctx, descriptor->getter); JS_FreeValue(ctx, descriptor->setter);
}
static int descriptor(JSContext *ctx, JSValueConst object, JSAtom atom, bool *readonly, bool *accessor, bool *fixed) {
  JSPropertyDescriptor desc;
  int found = JS_GetOwnProperty(ctx, &desc, object, atom);
  if (found > 0) {
    *accessor = !!(desc.flags & JS_PROP_GETSET);
    *readonly = *accessor ? JS_IsUndefined(desc.setter) : !(desc.flags & JS_PROP_WRITABLE);
    *fixed = !(desc.flags & JS_PROP_CONFIGURABLE);
    free_descriptor(ctx, &desc);
  } else *readonly = *accessor = *fixed = false;
  return found;
}
static void global_finalize(JSRuntime *rt, JSValueConst object) {
  Global *global = JS_GetOpaque(object, global_class);
  if (!global) return;
  JS_FreeValueRT(rt, global->sandbox); JS_FreeValueRT(rt, global->intrinsics); js_free_rt(rt, global);
}
static void global_mark(JSRuntime *rt, JSValueConst object, JS_MarkFunc *mark) {
  Global *global = JS_GetOpaque(object, global_class);
  if (global) { JS_MarkValue(rt, global->sandbox, mark); JS_MarkValue(rt, global->intrinsics, mark); }
}
static int global_own(JSContext *ctx, JSPropertyDescriptor *desc, JSValueConst object, JSAtom atom) {
  Global *global = JS_GetOpaque(object, global_class);
  int found = JS_GetOwnProperty(ctx, desc, global->sandbox, atom);
  return found ? found : JS_GetOwnProperty(ctx, desc, global->intrinsics, atom);
}
static int global_has(JSContext *ctx, JSValueConst object, JSAtom atom) {
  Global *global = JS_GetOpaque(object, global_class);
  int found = JS_HasProperty(ctx, global->sandbox, atom);
  return found ? found : JS_HasProperty(ctx, global->intrinsics, atom);
}
static JSValue global_get(JSContext *ctx, JSValueConst object, JSAtom atom, JSValueConst receiver) {
  (void)receiver;
  Global *global = JS_GetOpaque(object, global_class);
  int found = JS_HasProperty(ctx, global->sandbox, atom);
  if (found < 0) return JS_EXCEPTION;
  JSValue value = JS_GetProperty(ctx, found ? global->sandbox : global->intrinsics, atom);
  if (JS_IsStrictEqual(ctx, value, global->sandbox)) { JS_FreeValue(ctx, value); return JS_DupValue(ctx, object); }
  return value;
}
static int set(JSContext *ctx, JSValueConst object, JSAtom atom, JSValueConst value, int flags) {
  return JS_SetPropertyValue(ctx, object, JS_AtomToValue(ctx, atom), JS_DupValue(ctx, value), flags);
}
static int global_set(JSContext *ctx, JSValueConst object, JSAtom atom, JSValueConst value, JSValueConst receiver, int flags) {
  (void)receiver;
  Global *global = JS_GetOpaque(object, global_class);
  bool readonly, accessor, fixed;
  if (descriptor(ctx, global->intrinsics, atom, &readonly, &accessor, &fixed) < 0) return -1;
  if (readonly) return set(ctx, global->intrinsics, atom, value, flags);
  if (descriptor(ctx, global->sandbox, atom, &readonly, &accessor, &fixed) < 0) return -1;
  if (readonly) return set(ctx, global->sandbox, atom, value, flags);
  if (set(ctx, global->sandbox, atom, value, 0) < 0) return -1;
  if (descriptor(ctx, global->sandbox, atom, &readonly, &accessor, &fixed) < 0) return -1;
  if (accessor) return 1;
  return set(ctx, global->intrinsics, atom, value, flags);
}
static int global_define(JSContext *ctx, JSValueConst object, JSAtom atom, JSValueConst value, JSValueConst getter, JSValueConst setter, int flags) {
  Global *global = JS_GetOpaque(object, global_class);
  bool readonly, accessor, fixed;
  int present = descriptor(ctx, global->intrinsics, atom, &readonly, &accessor, &fixed);
  if (present < 0) return -1;
  if (present && readonly && fixed) {
    present = JS_GetOwnProperty(ctx, NULL, global->sandbox, atom);
    if (present) return present;
    return JS_DefineProperty(ctx, global->intrinsics, atom, value, getter, setter, flags);
  }
  int result = JS_DefineProperty(ctx, global->sandbox, atom, value, getter, setter, flags & ~JS_PROP_THROW);
  return result ? result : JS_DefineProperty(ctx, global->intrinsics, atom, value, getter, setter, flags);
}
static int global_delete(JSContext *ctx, JSValueConst object, JSAtom atom) {
  Global *global = JS_GetOpaque(object, global_class);
  int deleted = JS_DeleteProperty(ctx, global->sandbox, atom, 0);
  return deleted > 0 ? JS_DeleteProperty(ctx, global->intrinsics, atom, 0) : deleted;
}
static int global_keys(JSContext *ctx, JSPropertyEnum **result, uint32_t *length, JSValueConst object) {
  Global *global = JS_GetOpaque(object, global_class);
  JSPropertyEnum *target = NULL, *intrinsics = NULL; uint32_t count = 0, native_count = 0;
  int flags = JS_GPN_STRING_MASK | JS_GPN_SYMBOL_MASK;
  if (JS_GetOwnPropertyNames(ctx, &target, &count, global->sandbox, flags) < 0) return -1;
  if (JS_GetOwnPropertyNames(ctx, &intrinsics, &native_count, global->intrinsics, flags) < 0) { JS_FreePropertyEnum(ctx, target, count); return -1; }
  JSPropertyEnum *keys = js_malloc(ctx, ((size_t)count + native_count + 1) * sizeof *keys);
  if (!keys) { JS_FreePropertyEnum(ctx, target, count); JS_FreePropertyEnum(ctx, intrinsics, native_count); return -1; }
  uint32_t used = 0;
  for (uint32_t i = 0; i < count + native_count; i++) {
    JSAtom atom = i < count ? target[i].atom : intrinsics[i - count].atom;
    bool duplicate = false;
    for (uint32_t j = 0; j < used; j++) if (keys[j].atom == atom) { duplicate = true; break; }
    if (!duplicate) keys[used++] = (JSPropertyEnum){ .atom = JS_DupAtom(ctx, atom), .is_enumerable = false };
  }
  JS_FreePropertyEnum(ctx, target, count); JS_FreePropertyEnum(ctx, intrinsics, native_count);
  *result = keys; *length = used; return 0;
}
static int global_prevent_extensions(JSContext *ctx, JSValueConst object) { (void)ctx; (void)object; return 0; }
static JSClassExoticMethods global_exotic = { .get_own_property = global_own, .get_own_property_names = global_keys,
  .delete_property = global_delete, .define_own_property = global_define, .has_property = global_has,
  .get_property = global_get, .set_property = global_set, .prevent_extensions = global_prevent_extensions };

/* Node's default VM console has no output target or argument formatting. */
static JSValue console_discard(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)ctx; (void)self; (void)argc; (void)argv; return JS_UNDEFINED;
}
static JSValue task_run(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc || !JS_IsFunction(ctx, argv[0])) return JS_ThrowTypeError(ctx, "Expected a task callback");
  return JS_Call(ctx, argv[0], JS_UNDEFINED, 0, NULL);
}
static JSValue create_task(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "Expected a task name");
  JSValue task = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, task, "run", JS_NewCFunction(ctx, task_run, "run", 1)); return task;
}
static JSValue console_context(JSContext *, JSValueConst, int, JSValueConst *);
static JSValue default_console(JSContext *ctx, JSValueConst intrinsics) {
  JSValue object = JS_NewObject(ctx);
  static const char *methods[] = { "debug", "error", "info", "log", "warn", "dir", "dirxml", "table", "trace",
    "group", "groupCollapsed", "groupEnd", "clear", "count", "countReset", "assert", "profile", "profileEnd", "time", "timeLog", "timeEnd", "timeStamp" };
  for (size_t i = 0; i < sizeof methods / sizeof *methods; i++) JS_SetPropertyStr(ctx, object, methods[i], JS_NewCFunction(ctx, console_discard, methods[i], 0));
  JS_SetPropertyStr(ctx, object, "context", JS_NewCFunction(ctx, console_context, "context", 0));
  JS_SetPropertyStr(ctx, object, "createTask", JS_NewCFunction(ctx, create_task, "createTask", 1));
  JSValue symbol = JS_GetPropertyStr(ctx, intrinsics, "Symbol"), tag = JS_GetPropertyStr(ctx, symbol, "toStringTag");
  JS_FreeValue(ctx, symbol);
  JSAtom atom = JS_ValueToAtom(ctx, tag); JS_FreeValue(ctx, tag);
  JS_DefinePropertyValue(ctx, object, atom, JS_NewString(ctx, "console"), JS_PROP_CONFIGURABLE); JS_FreeAtom(ctx, atom);
  if (JS_HasException(ctx)) { JS_FreeValue(ctx, object); return JS_EXCEPTION; }
  return object;
}
static JSValue console_context(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self; (void)argc; (void)argv;
  JSValue global = JS_GetGlobalObject(ctx); Global *data = JS_GetOpaque(global, global_class);
  JSValue result = default_console(ctx, data ? data->intrinsics : global); JS_FreeValue(ctx, global); return result;
}
static JSValue prepare_context(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc) return JS_ThrowTypeError(ctx, "Expected a context");
  JSContext *target = dsh_realm_context(ctx, argv[0]); if (!target) return JS_EXCEPTION;
  JS_SetContextDynamicImportHook(target, missing_import, host_context);
  JSValue global = JS_GetGlobalObject(target); Global *data = JS_GetOpaque(global, global_class);
  JSValue record = data ? data->intrinsics : global, console = default_console(target, record);
  int result = JS_IsException(console) ? -1 : JS_DefinePropertyValueStr(target, record, "console", console, JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
  JS_FreeValue(target, global); return result < 0 ? JS_EXCEPTION : JS_UNDEFINED;
}

JSContext *dsh_vm_new_context(JSContext *parent, JSValueConst sandbox) {
  JSContext *ctx = JS_NewContext(JS_GetRuntime(parent));
  if (!ctx) { JS_ThrowOutOfMemory(parent); return NULL; }
  JSValue prototype = JS_NewObject(ctx), object = JS_NewObjectProtoClass(ctx, prototype, global_class);
  JS_FreeValue(ctx, prototype);
  if (JS_IsException(object)) { JS_FreeContext(ctx); return NULL; }
  Global *global = js_mallocz(ctx, sizeof *global);
  if (!global) { JS_FreeValue(ctx, object); JS_FreeContext(ctx); return NULL; }
  global->sandbox = JS_DupValue(ctx, sandbox); global->intrinsics = JS_GetGlobalObject(ctx); JS_SetOpaque(object, global);
  if (JS_SetPropertyStr(ctx, global->intrinsics, "globalThis", JS_DupValue(ctx, object)) < 0 ||
      JS_SetContextGlobalObject(ctx, object, global->intrinsics) < 0) {
    JS_FreeValue(ctx, object); JS_FreeContext(ctx); return NULL;
  }
  JS_FreeValue(ctx, object); return ctx;
}
static void script_finalize(JSRuntime *rt, JSValueConst object) {
  Script *script = JS_GetOpaque(object, script_class);
  if (script) { js_free_rt(rt, script->bytes); js_free_rt(rt, script); }
}
static JSValue compile_script(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc < 3 || !JS_IsString(argv[0]) || !JS_IsString(argv[1])) return JS_ThrowTypeError(ctx, "Expected source, filename and line offset");
  int32_t offset; if (JS_ToInt32(ctx, &offset, argv[2]) < 0) return JS_EXCEPTION;
  if (offset == INT32_MAX) return JS_ThrowRangeError(ctx, "lineOffset is too large");
  size_t length; const char *source = JS_ToCStringLen(ctx, &length, argv[0]);
  if (!source) return JS_EXCEPTION;
  const char *filename = JS_ToCString(ctx, argv[1]);
  if (!filename) { JS_FreeCString(ctx, source); return JS_EXCEPTION; }
  JSValue compiled = JS_CompileGlobalScript(ctx, source, length, filename, offset + 1);
  JS_FreeCString(ctx, source); JS_FreeCString(ctx, filename);
  if (JS_IsException(compiled)) return compiled;
  size_t size; uint8_t *bytes = JS_WriteObject(ctx, &size, compiled, JS_WRITE_OBJ_BYTECODE);
  JS_FreeValue(ctx, compiled);
  if (!bytes) return JS_EXCEPTION;
  JSValue object = JS_NewObjectClass(ctx, script_class);
  if (JS_IsException(object)) { js_free(ctx, bytes); return object; }
  Script *script = js_mallocz(ctx, sizeof *script);
  if (!script) { js_free(ctx, bytes); JS_FreeValue(ctx, object); return JS_EXCEPTION; }
  *script = (Script){ .bytes = bytes, .length = size }; JS_SetOpaque(object, script); return object;
}
static int interrupt(JSRuntime *rt, void *opaque) {
  (void)rt; (void)opaque;
  if (!active_deadline) return 0;
  uint64_t now = uv_hrtime(); Deadline *earliest = NULL;
  for (Deadline *frame = active_deadline; frame; frame = frame->previous) {
    if (frame->expired) return 1;
    if (frame->at && frame->at <= now && (!earliest || frame->at < earliest->at)) earliest = frame;
  }
  if (earliest) earliest->expired = true;
  return earliest != NULL;
}
static JSValue run_script(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc < 3) return JS_ThrowTypeError(ctx, "Expected script, context and timeout");
  Script *script = JS_GetOpaque2(ctx, argv[0], script_class); if (!script) return JS_EXCEPTION;
  JSContext *target = dsh_realm_context(ctx, argv[1]); if (!target) return JS_EXCEPTION;
  double timeout; if (JS_ToFloat64(ctx, &timeout, argv[2]) < 0) return JS_EXCEPTION;
  if (!isfinite(timeout) || timeout < 0 || timeout > UINT32_MAX || floor(timeout) != timeout) return JS_ThrowRangeError(ctx, "Invalid VM timeout");
  JSValue compiled = JS_ReadObject(target, script->bytes, script->length, JS_READ_OBJ_BYTECODE);
  if (JS_IsException(compiled)) return compiled;
  JS_SetScriptDynamicImportHook(compiled, missing_import, host_context);
  Deadline frame = { .at = timeout ? uv_hrtime() + (uint64_t)timeout * 1000000 : 0,
    .milliseconds = (uint32_t)timeout, .context = target, .previous = active_deadline };
  active_deadline = &frame;
  JSValue result = JS_EvalFunction(target, compiled);
  Deadline *expired = NULL;
  for (Deadline *at = &frame; at; at = at->previous) if (at->expired) { expired = at; break; }
  if (expired) {
    JS_FreeValue(ctx, result);
    JSValue prior = JS_GetException(ctx); JS_ClearUncatchableError(ctx, prior); JS_FreeValue(ctx, prior);
    char message[100]; snprintf(message, sizeof message, "Script execution timed out after %ums", expired->milliseconds);
    JSValue error = JS_NewError(expired->context);
    if (!JS_IsException(error)) {
      JS_DefinePropertyValueStr(ctx, error, "message", JS_NewString(ctx, message), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
      JS_DefinePropertyValueStr(ctx, error, "code", JS_NewString(ctx, "ERR_SCRIPT_EXECUTION_TIMEOUT"), JS_PROP_C_W_E);
      if (expired != &frame) JS_SetUncatchableError(ctx, error);
      result = JS_Throw(ctx, error);
    } else result = error;
  }
  active_deadline = frame.previous;
  return result;
}
int dsh_vm_install(JSContext *ctx, JSValue host) {
  host_context = ctx;
  JSRuntime *rt = JS_GetRuntime(ctx);
  if (!global_class) JS_NewClassID(rt, &global_class);
  if (!script_class) JS_NewClassID(rt, &script_class);
  JSClassDef global = { .class_name = "ContextGlobal", .finalizer = global_finalize, .gc_mark = global_mark, .exotic = &global_exotic };
  JSClassDef script = { .class_name = "CompiledScript", .finalizer = script_finalize };
  if (JS_NewClass(rt, global_class, &global) < 0 || JS_NewClass(rt, script_class, &script) < 0) return -1;
  JS_SetInterruptHandler(rt, interrupt, NULL);
  JS_SetPropertyStr(ctx, host, "vmCompile", JS_NewCFunction(ctx, compile_script, "vmCompile", 3));
  JS_SetPropertyStr(ctx, host, "vmRun", JS_NewCFunction(ctx, run_script, "vmRun", 3));
  JS_SetPropertyStr(ctx, host, "vmDefaults", JS_NewCFunction(ctx, prepare_context, "vmDefaults", 1));
  if (JS_HasException(ctx)) return -1;
  JSValue factory = JS_Eval(ctx, dsh_vm_script, dsh_vm_script_end - dsh_vm_script, "<vm>", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return -1;
  return JS_SetPropertyStr(ctx, host, "vmFactory", factory) < 0 ? -1 : 0;
}

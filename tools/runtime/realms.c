#include "quickjs.h"
#include <string.h>

extern const char dsh_repl_script[], dsh_repl_script_end[];
extern JSContext *dsh_vm_new_context(JSContext *, JSValueConst);
static _Thread_local JSClassID realm_class;
typedef struct Realm { JSContext *context; struct Realm *next; } Realm;
static _Thread_local Realm *realms;

static void realm_finalizer(JSRuntime *rt, JSValue object) {
  Realm *realm = JS_GetOpaque(object, realm_class);
  if (!realm) return;
  Realm **at = &realms;
  while (*at && *at != realm) at = &(*at)->next;
  if (*at) *at = realm->next;
  if (realm->context) JS_FreeContext(realm->context);
  js_free_rt(rt, realm);
}
static void realm_mark(JSRuntime *rt, JSValueConst object, JS_MarkFunc *mark) {
  Realm *realm = JS_GetOpaque(object, realm_class);
  if (realm) JS_MarkContextRef(rt, realm->context, mark);
}
static JSValue create_realm(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  JSValue object = JS_NewObjectClass(ctx, realm_class);
  if (JS_IsException(object)) return object;
  Realm *realm = js_mallocz(ctx, sizeof *realm);
  if (!realm) { JS_FreeValue(ctx, object); return JS_EXCEPTION; }
  realm->context = argc && JS_ToBool(ctx, argv[0]) ? JS_DupContext(ctx) :
    argc > 1 && JS_IsObject(argv[1]) ? dsh_vm_new_context(ctx, argv[1]) : JS_NewContext(JS_GetRuntime(ctx));
  if (!realm->context) { js_free(ctx, realm); JS_FreeValue(ctx, object); return JS_ThrowOutOfMemory(ctx); }
  realm->next = realms; realms = realm; JS_SetOpaque(object, realm);
  if (JS_SetPropertyStr(ctx, object, "global", JS_GetGlobalObject(realm->context)) < 0) {
    JS_FreeValue(ctx, object); return JS_EXCEPTION;
  }
  return object;
}
JSContext *dsh_realm_context(JSContext *ctx, JSValueConst object) {
  Realm *realm = JS_GetOpaque2(ctx, object, realm_class);
  if (!realm) return NULL;
  if (!realm->context) { JS_ThrowTypeError(ctx, "Context has been released"); return NULL; }
  return realm->context;
}
static JSValue evaluate_realm(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc < 3) return JS_ThrowTypeError(ctx, "Expected context, source and filename");
  Realm *realm = JS_GetOpaque2(ctx, argv[0], realm_class);
  if (!realm) return JS_EXCEPTION;
  if (!realm->context) return JS_ThrowTypeError(ctx, "Context has been released");
  size_t length; const char *source = JS_ToCStringLen(ctx, &length, argv[1]);
  if (!source) return JS_EXCEPTION;
  const char *filename = JS_ToCString(ctx, argv[2]);
  if (!filename) { JS_FreeCString(ctx, source); return JS_EXCEPTION; }
  int flags = JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_ASYNC;
  if (argc > 3 && JS_ToBool(ctx, argv[3])) flags |= JS_EVAL_FLAG_STRICT;
  JSValue result = JS_Eval(realm->context, source, length, filename, flags);
  JS_FreeCString(ctx, source); JS_FreeCString(ctx, filename);
  return result;
}
static JSValue check_syntax(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc) return JS_ThrowTypeError(ctx, "Expected source");
  size_t length; const char *source = JS_ToCStringLen(ctx, &length, argv[0]);
  if (!source) return JS_EXCEPTION;
  JSContext *parser = JS_NewContext(JS_GetRuntime(ctx));
  if (!parser) { JS_FreeCString(ctx, source); return JS_ThrowOutOfMemory(ctx); }
  JSValue compiled = JS_Eval(parser, source, length, "repl", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_ASYNC | JS_EVAL_FLAG_COMPILE_ONLY);
  JS_FreeCString(ctx, source);
  bool valid = !JS_IsException(compiled);
  JS_FreeValue(parser, compiled);
  if (!valid) {
    JSValue error = JS_GetException(parser), name = JS_GetPropertyStr(parser, error, "name");
    const char *text = JS_ToCString(parser, name);
    bool syntax = text && !strcmp(text, "SyntaxError");
    if (text) JS_FreeCString(parser, text);
    JS_FreeValue(parser, name);
    if (!syntax) { JS_FreeContext(parser); return JS_Throw(ctx, error); }
    JS_FreeValue(parser, error);
  }
  JS_FreeContext(parser);
  return JS_NewBool(ctx, valid);
}
static JSValue is_native_error(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  return JS_NewBool(ctx, argc && JS_IsError(argv[0]));
}
void dsh_realms_prepare_teardown(void) {
  for (;;) {
    Realm *realm = realms;
    while (realm && !realm->context) realm = realm->next;
    if (!realm) break;
    JSContext *context = realm->context; realm->context = NULL;
    if (context) JS_FreeContext(context);
  }
}
int dsh_realms_install(JSContext *ctx, JSValue host) {
  if (!realm_class) JS_NewClassID(JS_GetRuntime(ctx), &realm_class);
  JSClassDef definition = { .class_name = "NativeRealm", .finalizer = realm_finalizer, .gc_mark = realm_mark };
  if (JS_NewClass(JS_GetRuntime(ctx), realm_class, &definition) < 0) return -1;
  JS_SetPropertyStr(ctx, host, "realmCreate", JS_NewCFunction(ctx, create_realm, "realmCreate", 1));
  JS_SetPropertyStr(ctx, host, "realmEvaluate", JS_NewCFunction(ctx, evaluate_realm, "realmEvaluate", 3));
  JS_SetPropertyStr(ctx, host, "realmCheckSyntax", JS_NewCFunction(ctx, check_syntax, "realmCheckSyntax", 1));
  JS_SetPropertyStr(ctx, host, "isNativeError", JS_NewCFunction(ctx, is_native_error, "isNativeError", 1));
  if (JS_HasException(ctx)) return -1;
  JSValue factory = JS_Eval(ctx, dsh_repl_script, dsh_repl_script_end - dsh_repl_script, "<repl>", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return -1;
  return JS_SetPropertyStr(ctx, host, "replFactory", factory) < 0 ? -1 : 0;
}

#include <stdlib.h>
#include <string.h>
#include <uv.h>
#include "ada_c.h"
#include "quickjs.h"

extern const char dsh_tls_script[], dsh_tls_script_end[];
static const char *root_certificates[] = {
#define NODE_WANT_INTERNALS 1
#include "vendor/node/node_root_certs.h"
#undef NODE_WANT_INTERNALS
};

static JSValue tls_roots(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self; (void)argc; (void)argv;
  JSValue result = JS_NewArray(ctx);
  if (JS_IsException(result)) return result;
  for (size_t i=0; i<sizeof root_certificates/sizeof *root_certificates; i++) {
    if (JS_SetPropertyUint32(ctx,result,(uint32_t)i,JS_NewString(ctx,root_certificates[i])) < 0) {JS_FreeValue(ctx,result); return JS_EXCEPTION;}
  }
  return result;
}

static JSValue domain_convert(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv, int unicode) {
  (void)self;
  if (!argc) {
    JS_ThrowTypeError(ctx, "The \"domain\" argument must be specified");
    JSValue error = JS_GetException(ctx);
    if (JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx, "ERR_MISSING_ARGS")) < 0) {JS_FreeValue(ctx,error); return JS_EXCEPTION;}
    return JS_Throw(ctx,error);
  }
  size_t size;
  const char *input = JS_ToCStringLen(ctx, &size, argv[0]);
  if (!input) return JS_EXCEPTION;
  if (!size) {JS_FreeCString(ctx,input); return JS_NewString(ctx,"");}
  /* Node uses a special-scheme URL's hostname setter before IDNA decoding. */
  ada_url url = ada_parse("ws://x",6);
  if (!url || !ada_is_valid(url)) {ada_free(url); JS_FreeCString(ctx,input); return JS_ThrowInternalError(ctx,"Cannot allocate URL parser");}
  bool valid = ada_set_hostname(url,input,size);
  JS_FreeCString(ctx,input);
  if (!valid) {ada_free(url); return JS_NewString(ctx,"");}
  ada_string host = ada_get_hostname(url);
  JSValue result;
  if (unicode) {
    ada_owned_string output = ada_idna_to_unicode(host.data,host.length);
    result = JS_NewStringLen(ctx,output.data,output.length);
    ada_free_owned_string(output);
  } else result = JS_NewStringLen(ctx,host.data,host.length);
  ada_free(url);
  return result;
}

static JSValue canonical_ip(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx,"IP address must be a string");
  const char *input = JS_ToCString(ctx,argv[0]);
  if (!input) return JS_EXCEPTION;
  uint8_t bytes[16]; char output[INET6_ADDRSTRLEN]; int family = AF_INET;
  if (uv_inet_pton(family,input,bytes) != 0 && uv_inet_pton(family=AF_INET6,input,bytes) != 0) {JS_FreeCString(ctx,input); return JS_UNDEFINED;}
  JS_FreeCString(ctx,input);
  if (uv_inet_ntop(family,bytes,output,sizeof output) != 0) return JS_ThrowInternalError(ctx,"Cannot canonicalize IP address");
  return JS_NewString(ctx,output);
}

int dsh_url_install(JSContext *ctx, JSValue host) {
  JS_SetPropertyStr(ctx,host,"domainToASCII",JS_NewCFunctionMagic(ctx,domain_convert,"domainToASCII",1,JS_CFUNC_generic_magic,0));
  JS_SetPropertyStr(ctx,host,"domainToUnicode",JS_NewCFunctionMagic(ctx,domain_convert,"domainToUnicode",1,JS_CFUNC_generic_magic,1));
  JS_SetPropertyStr(ctx,host,"canonicalIP",JS_NewCFunction(ctx,canonical_ip,"canonicalIP",1));
  JS_SetPropertyStr(ctx,host,"tlsRootCertificates",JS_NewCFunction(ctx,tls_roots,"tlsRootCertificates",0));
  if (JS_HasException(ctx)) return -1;
  JSValue factory = JS_Eval(ctx,dsh_tls_script,dsh_tls_script_end-dsh_tls_script,"<native-tls-identity>",JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return -1;
  return JS_SetPropertyStr(ctx,host,"tlsIdentityFactory",factory)<0?-1:0;
}

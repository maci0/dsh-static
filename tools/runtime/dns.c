#include <arpa/inet.h>
#include <netdb.h>
#include <stdlib.h>
#include <stdio.h>
#include <limits.h>
#include <string.h>
#include <uv.h>
#include <unicode/uidna.h>
#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern int dsh_async_context_install(JSContext *,JSValue);
extern int dsh_performance_install(JSContext *,JSValue);
extern int dsh_wasm_install(JSContext *,JSValue);
extern int dsh_signals_install(JSContext *,JSValue);
extern void dsh_signals_teardown(JSContext *);

/* The engine and uv callbacks run on one thread; only libuv's OS work uses its pool. */
extern void scr_island_bridge_exception(void);
extern void scr_island_host_enter(void);
extern bool scr_exc_pending(void);
static _Thread_local uv_loop_t loop;
static _Thread_local uv_prepare_t foreign_turn;
static void foreign_ready(uv_prepare_t *handle) { (void)handle; }
static _Thread_local JSContext *context;
static _Thread_local bool initialized, stopping;

typedef struct Lookup {
  union { uv_getaddrinfo_t address; uv_getnameinfo_t service; } request;
  bool reverse;
  JSValue callback;
  char *hostname;
  struct Lookup *next;
} Lookup;
static _Thread_local Lookup *pending;
extern int dsh_pty_install(JSContext *,JSValue);
extern void dsh_pty_teardown(JSContext *);
extern int dsh_child_install(JSContext *,JSValue);
extern void dsh_child_teardown(JSContext *);
extern int dsh_flock_install(JSContext *,JSValue);
extern void dsh_flock_teardown(JSContext *);
extern int dsh_files_install(JSContext *,JSValue);
extern void dsh_files_teardown(JSContext *);
extern void dsh_glob_teardown(JSContext *);
extern void dsh_ports_teardown(JSContext *);
extern int dsh_codecs_install(JSContext *,JSValue);
extern void dsh_codecs_teardown(JSContext *);
extern int dsh_tls_install(JSContext *,JSValue);
extern int dsh_realms_install(JSContext *,JSValue);
extern int dsh_vm_install(JSContext *,JSValue);
extern void dsh_tls_teardown(JSContext *);
extern int dsh_sockets_install(JSContext *,JSValue);
extern void dsh_sockets_teardown(JSContext *);
uv_loop_t *dsh_uv_loop(void) { return &loop; }

static JSValue lookup_error(JSContext *ctx, int status, const char *operation, const char *hostname) {
  const char *code = status == UV_EAI_NONAME || status == UV_EAI_NODATA ? "ENOTFOUND" : uv_err_name(status);
  JSValue error = JS_NewError(ctx);
  if (JS_IsException(error)) return error;
  const char *host = hostname ? hostname : "";
  size_t size = strlen(operation) + strlen(code) + strlen(host) + 3;
  char *buffer = malloc(size);
  if (!buffer) { JS_FreeValue(ctx,error); return JS_ThrowOutOfMemory(ctx); }
  snprintf(buffer,size,"%s %s %s",operation,code,host);
  bool failed = JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,buffer)) < 0 ||
                JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,code)) < 0 ||
                JS_SetPropertyStr(ctx,error,"errno",JS_NewInt32(ctx,status)) < 0 ||
                JS_SetPropertyStr(ctx,error,"syscall",JS_NewString(ctx,operation)) < 0 ||
                JS_SetPropertyStr(ctx,error,"hostname",JS_NewString(ctx,host)) < 0;
  free(buffer);
  if (failed) { JS_FreeValue(ctx,error); return JS_EXCEPTION; }
  return error;
}

static void release_lookup(Lookup *job) {
  Lookup **link = &pending;
  while (*link && *link != job) link = &(*link)->next;
  if (*link) *link = job->next;
  if (context) JS_FreeValue(context,job->callback);
  free(job->hostname);
  free(job);
}

static void deliver(Lookup *job, JSValue error, JSValue result) {
  if (JS_IsException(error) || JS_IsException(result) || JS_HasException(context)) {
    scr_island_bridge_exception(); uv_stop(&loop);
  } else if (!stopping && !scr_exc_pending()) {
    JSValue args[] = {error,result};
    JSValue returned = JS_Call(context,job->callback,JS_UNDEFINED,2,args);
    if (JS_IsException(returned)) { scr_island_bridge_exception(); uv_stop(&loop); }
    JS_FreeValue(context,returned);
  }
  JS_FreeValue(context,error);
  JS_FreeValue(context,result);
}

static void address_done(uv_getaddrinfo_t *request, int status, struct addrinfo *addresses) {
  Lookup *job = request->data;
  if (!stopping) {
    JSValue result = JS_NewArray(context);
    uint32_t count = 0;
    if (!JS_IsException(result) && status == 0) for (struct addrinfo *item = addresses; item; item = item->ai_next) {
      char address[INET6_ADDRSTRLEN];
      void *bytes = item->ai_family == AF_INET ? (void *)&((struct sockaddr_in *)item->ai_addr)->sin_addr :
                    item->ai_family == AF_INET6 ? (void *)&((struct sockaddr_in6 *)item->ai_addr)->sin6_addr : NULL;
      if (!bytes || uv_inet_ntop(item->ai_family,bytes,address,sizeof address) != 0) continue;
      JSValue entry = JS_NewObject(context);
      if (JS_IsException(entry)) break;
      if (JS_SetPropertyStr(context,entry,"address",JS_NewString(context,address)) < 0 ||
          JS_SetPropertyStr(context,entry,"family",JS_NewInt32(context,item->ai_family == AF_INET ? 4 : 6)) < 0) {
        JS_FreeValue(context,entry);
        break;
      }
      if (JS_SetPropertyUint32(context,result,count++,entry) < 0) break;
    }
    if (!count && !status) status = UV_EAI_NODATA;
    JSValue error = JS_HasException(context) ? JS_EXCEPTION : status < 0 ? lookup_error(context,status,"getaddrinfo",job->hostname) : JS_NULL;
    deliver(job,error,result);
  }
  uv_freeaddrinfo(addresses);
  release_lookup(job);
}

static void service_done(uv_getnameinfo_t *request, int status, const char *hostname, const char *service) {
  Lookup *job = request->data;
  if (!stopping) {
    JSValue result = JS_NewObject(context);
    if (!JS_IsException(result) && !status) {
      if (JS_SetPropertyStr(context,result,"hostname",JS_NewString(context,hostname)) >= 0)
        JS_SetPropertyStr(context,result,"service",JS_NewString(context,service));
    }
    JSValue error = JS_HasException(context) ? JS_EXCEPTION : status < 0 ? lookup_error(context,status,"getnameinfo",job->hostname) : JS_NULL;
    deliver(job,error,result);
  }
  release_lookup(job);
}

static JSValue lookup_start(JSContext *ctx, JSValueConst this_value, int argc, JSValueConst *argv) {
  (void)this_value; (void)argc;
  size_t length;
  const char *hostname = JS_ToCStringLen(ctx,&length,argv[0]);
  if (!hostname) return JS_EXCEPTION;
  if (!length || memchr(hostname,0,length) || length > INT32_MAX || !JS_IsFunction(ctx,argv[3])) {
    JS_FreeCString(ctx,hostname);
    return JS_ThrowTypeError(ctx,"Invalid native DNS lookup arguments");
  }
  int32_t family, hints;
  if (JS_ToInt32(ctx,&family,argv[1]) < 0 || JS_ToInt32(ctx,&hints,argv[2]) < 0) {JS_FreeCString(ctx,hostname); return JS_EXCEPTION;}
  if ((family != 0 && family != 4 && family != 6) || (hints & ~(AI_ADDRCONFIG | AI_ALL | AI_V4MAPPED))) {
    JS_FreeCString(ctx,hostname);
    return JS_ThrowTypeError(ctx,"Invalid native DNS lookup options");
  }
  Lookup *job = calloc(1,sizeof *job);
  if (!job) { JS_FreeCString(ctx,hostname); return JS_ThrowOutOfMemory(ctx); }
  job->hostname = strdup(hostname);
  UErrorCode status = U_ZERO_ERROR;
  UIDNA *idna = uidna_openUTS46(UIDNA_NONTRANSITIONAL_TO_ASCII | UIDNA_CHECK_BIDI | UIDNA_CHECK_CONTEXTJ,&status);
  UIDNAInfo info = UIDNA_INFO_INITIALIZER;
  char ascii[1024];
  int32_t size = U_SUCCESS(status) ? uidna_nameToASCII_UTF8(idna,hostname,(int32_t)length,ascii,sizeof ascii,&info,&status) : 0;
  if (idna) uidna_close(idna);
  JS_FreeCString(ctx,hostname);
  if (!job->hostname) {free(job); return JS_ThrowOutOfMemory(ctx);}
  uint32_t url_ignored = UIDNA_ERROR_EMPTY_LABEL | UIDNA_ERROR_LABEL_TOO_LONG | UIDNA_ERROR_DOMAIN_NAME_TOO_LONG |
                         UIDNA_ERROR_LEADING_HYPHEN | UIDNA_ERROR_TRAILING_HYPHEN | UIDNA_ERROR_HYPHEN_3_4;
  if (U_FAILURE(status) || (info.errors & ~url_ignored) || size <= 0 || size >= (int32_t)sizeof ascii) {
    JSValue error = lookup_error(ctx,UV_EINVAL,"getaddrinfo",job->hostname);
    free(job->hostname); free(job); return JS_Throw(ctx,error);
  }
  ascii[size] = 0;
  job->callback = dsh_async_context_bind(ctx,argv[3]);
  if(JS_IsException(job->callback)){free(job->hostname);free(job);return JS_EXCEPTION;}
  job->request.address.data = job;
  struct addrinfo options = {.ai_family = family == 4 ? AF_INET : family == 6 ? AF_INET6 : AF_UNSPEC,
                             .ai_socktype = SOCK_STREAM, .ai_flags = hints};
  int error = uv_getaddrinfo(&loop,&job->request.address,address_done,ascii,NULL,&options);
  if (error < 0) {
    JSValue value = lookup_error(ctx,error,"getaddrinfo",job->hostname);
    release_lookup(job);
    return JS_Throw(ctx,value);
  }
  job->next = pending; pending = job;
  return JS_UNDEFINED;
}

static JSValue service_start(JSContext *ctx, JSValueConst this_value, int argc, JSValueConst *argv) {
  (void)this_value; (void)argc;
  size_t length;
  const char *address = JS_ToCStringLen(ctx,&length,argv[0]);
  int32_t port;
  if (!address) return JS_EXCEPTION;
  if (JS_ToInt32(ctx,&port,argv[1]) < 0) {JS_FreeCString(ctx,address);return JS_EXCEPTION;}
  struct sockaddr_storage storage;
  if (memchr(address,0,length) || port < 0 || port > 65535 || !JS_IsFunction(ctx,argv[2]) ||
      (uv_ip4_addr(address,port,(struct sockaddr_in *)&storage) < 0 && uv_ip6_addr(address,port,(struct sockaddr_in6 *)&storage) < 0)) {
    JS_FreeCString(ctx,address); return JS_ThrowTypeError(ctx,"Invalid native DNS service arguments");
  }
  Lookup *job = calloc(1,sizeof *job);
  if (!job) {JS_FreeCString(ctx,address);return JS_ThrowOutOfMemory(ctx);}
  job->reverse = true;
  job->hostname = strdup(address);
  JS_FreeCString(ctx,address);
  if (!job->hostname) {free(job);return JS_ThrowOutOfMemory(ctx);}
  job->callback = dsh_async_context_bind(ctx,argv[2]);
  if(JS_IsException(job->callback)){free(job->hostname);free(job);return JS_EXCEPTION;}
  job->request.service.data = job;
  int error = uv_getnameinfo(&loop,&job->request.service,service_done,(struct sockaddr *)&storage,0);
  if (error < 0) {
    JSValue value = lookup_error(ctx,error,"getnameinfo",job->hostname);
    release_lookup(job); return JS_Throw(ctx,value);
  }
  job->next = pending; pending = job;
  return JS_UNDEFINED;
}

bool dsh_uv_pending(void) { return initialized && uv_loop_alive(&loop); }
int dsh_uv_timeout(void) {
  if (!initialized || stopping) return -1;
  /* The outer loop owns liveness; include unref handles only during its turns. */
  uv_prepare_start(&foreign_turn,foreign_ready);
  int timeout = uv_backend_timeout(&loop);
  uv_prepare_stop(&foreign_turn);
  return timeout;
}
int dsh_uv_pollfd(void) { return initialized ? uv_backend_fd(&loop) : -1; }
void dsh_uv_poll(void) {
  if (initialized && !stopping) {
    scr_island_host_enter();
    uv_prepare_start(&foreign_turn,foreign_ready);
    uv_run(&loop,UV_RUN_NOWAIT);
    uv_prepare_stop(&foreign_turn);
  }
}

void dsh_uv_teardown(JSContext *ctx) {
  if (!initialized) return;
  stopping = true;
  dsh_signals_teardown(ctx);
  dsh_ports_teardown(ctx);
  dsh_tls_teardown(ctx);
  dsh_sockets_teardown(ctx);
  dsh_codecs_teardown(ctx);
  dsh_files_teardown(ctx);
  dsh_glob_teardown(ctx);
  dsh_flock_teardown(ctx);
  dsh_pty_teardown(ctx);
  dsh_child_teardown(ctx);
  for (Lookup *job = pending; job; job = job->next) {
    JS_FreeValue(ctx,job->callback); job->callback = JS_UNDEFINED;
    uv_cancel(job->reverse ? (uv_req_t *)&job->request.service : (uv_req_t *)&job->request.address);
  }
  uv_close((uv_handle_t *)&foreign_turn,NULL);
  // C requests may already be running and uncancellable; finish their ownership before freeing the engine.
  while (uv_run(&loop,UV_RUN_DEFAULT)) {}
  context = NULL;
  int error = uv_loop_close(&loop);
  if (error) { fprintf(stderr,"dsh: native event loop did not close: %s\n",uv_strerror(error)); abort(); }
  initialized = false;
}

int dsh_uv_install(JSContext *ctx, JSValue host) {
  int error = uv_loop_init(&loop);
  if (error < 0) { JS_ThrowInternalError(ctx,"libuv initialization failed: %s",uv_strerror(error)); return -1; }
  error = uv_prepare_init(&loop,&foreign_turn);
  if (error < 0) { uv_loop_close(&loop); JS_ThrowInternalError(ctx,"libuv prepare failed: %s",uv_strerror(error)); return -1; }
  initialized = true; context = ctx;
  if (JS_SetPropertyStr(ctx,host,"dnsLookup",JS_NewCFunction(ctx,lookup_start,"dnsLookup",4)) < 0 ||
      JS_SetPropertyStr(ctx,host,"dnsLookupService",JS_NewCFunction(ctx,service_start,"dnsLookupService",3)) < 0) return -1;
  JSValue constants = JS_NewObject(ctx);
  if (JS_IsException(constants)) return -1;
  if (JS_SetPropertyStr(ctx,constants,"ADDRCONFIG",JS_NewInt32(ctx,AI_ADDRCONFIG)) < 0 ||
      JS_SetPropertyStr(ctx,constants,"ALL",JS_NewInt32(ctx,AI_ALL)) < 0 ||
      JS_SetPropertyStr(ctx,constants,"V4MAPPED",JS_NewInt32(ctx,AI_V4MAPPED)) < 0) {
    JS_FreeValue(ctx,constants); return -1;
  }
  if (JS_SetPropertyStr(ctx,host,"dnsConstants",constants) < 0) return -1;
  if (dsh_child_install(ctx,host) < 0) return -1;
  if(dsh_pty_install(ctx,host)<0)return -1;
  if (dsh_flock_install(ctx,host) < 0) return -1;
  if (dsh_files_install(ctx,host) < 0) return -1;
  if(dsh_codecs_install(ctx,host)<0)return -1;
  if(dsh_sockets_install(ctx,host)<0)return -1;
  if(dsh_performance_install(ctx,host)<0)return -1;
  if(dsh_wasm_install(ctx,host)<0)return -1;
  if(dsh_tls_install(ctx,host)<0)return -1;
  if(dsh_realms_install(ctx,host)<0)return -1;
  if(dsh_vm_install(ctx,host)<0)return -1;
  if(dsh_signals_install(ctx,host)<0)return -1;
  return dsh_async_context_install(ctx,host);
}

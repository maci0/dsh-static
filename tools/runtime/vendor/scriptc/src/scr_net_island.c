/* The island's node:http/node:https CLIENT ↔ the socket units — the one
 * translation unit referencing BOTH scr_http/scr_tls and the engine (the
 * scr_zlib_island.c precedent): cc.ts compiles it exactly when a
 * --dynamic build links the socket units, and the emitted main calls
 * scr_net_island_install before any island entry. Builds without it keep
 * the island's "does not provide the 'node:http' builtin" refusal.
 *
 * The shape is the native fetch bridge's, one level lower: the island's
 * http/https shims (scr_island.c's bootstrap) call host.httpStart with a
 * request description and a callbacks object; this unit runs ONE
 * ScrHttpClientReq per exchange over scr_net (+ the scr_tls client
 * transport for https, SNI/verify against the request hostname while the
 * socket dials the blocking-lookup answer), and minted runtime closures
 * feed status/headers/body/error events back into the engine from the
 * net dispatch station. No redirects, no decompression, no default
 * accept-* headers — node:http's client semantics, not fetch's; the wire
 * head is the static lane's (scr_http_client_send_head: user headers,
 * Host, Connection: keep-alive, the framing header), with the Host
 * header pre-filled here from the HOSTNAME because the dial target may
 * be a resolved IP.
 *
 * Ownership mirrors scr_fetch.c exactly: each exchange is refcounted —
 * the live registry holds +1 and every minted listener closure's box
 * holds +1; settling releases the engine callbacks object and the client
 * handle, and teardown (registered with the island) frees whatever is
 * still live before the engine goes down, so the island audit stays
 * zero. */
#ifdef SCR_DYNAMIC

#include "scr_runtime.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uv.h>

#include "quickjs.h"
extern JSValue dsh_async_context_call(JSContext *,JSValueConst,JSValueConst,JSValueConst,int,JSValueConst *);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern JSValue dsh_socket_fd_info(JSContext *,int);
extern const char dsh_upgrade_socket_script[],dsh_upgrade_socket_script_end[];

extern void *dsh_tls_http_create(JSContext *,JSValueConst,void *,void(*)(void *,JSValueConst),void(*)(void *));
extern void dsh_tls_http_wrap(ScrNetSocket *,void *);
extern void dsh_tls_http_on_ready(void *,void(*)(void *));
extern JSValue dsh_tls_http_info(JSContext *,ScrNetSocket *);

static void ni_oom(void) {
  fputs("scriptc: out of memory\n", stderr);
  abort();
}

/* ── exchanges ───────────────────────────────────────────────────────── */

typedef struct NiReq {
  size_t rc; /* the live registry's +1 plus one per minted listener box */
  int id;
  JSContext *ctx;
  JSValue cbs; /* { onResponse, onData, onEnd, onError, onResError,
                *   onTimeout, onClose } — owned while live */
  JSValue async_context,tls_error,writes;
  uint32_t write_count;bool flush_pending;
  bool cbs_live;
  ScrHttpClientReq *client; /* +1 */
  bool responded;
  bool done; /* settled: no callback ever fires again */
  struct NiReq *next;
} NiReq;

static SCR_TL NiReq *ni_live = NULL; /* registry: +1 each */
static SCR_TL int ni_next_id = 1;

static NiReq *ni_retain(NiReq *t) {
  t->rc++;
  return t;
}

static void ni_release(NiReq *t) {
  if (--t->rc > 0) return;
  if (t->client) scr_http_client_release(t->client);
  if (t->cbs_live) {JS_FreeValue(t->ctx, t->cbs);JS_FreeValue(t->ctx,t->async_context);JS_FreeValue(t->ctx,t->tls_error);JS_FreeValue(t->ctx,t->writes);}
  free(t);
}

static void *ni_retain_v(void *p) { return ni_retain((NiReq *)p); }
static void ni_release_v(void *p) { ni_release((NiReq *)p); }

/* Settle: drop the client, free the engine callbacks, leave the registry.
 * Idempotent. */
static void ni_settle(NiReq *t) {
  if (t->done) return;
  t->done = true;
  if (t->client) {
    scr_http_client_release(t->client);
    t->client = NULL;
  }
  if (t->cbs_live) {
    JS_FreeValue(t->ctx, t->cbs);
    JS_FreeValue(t->ctx,t->async_context);t->async_context=JS_UNDEFINED;JS_FreeValue(t->ctx,t->tls_error);t->tls_error=JS_UNDEFINED;JS_FreeValue(t->ctx,t->writes);t->writes=JS_UNDEFINED;
    t->cbs = JS_UNDEFINED;
    t->cbs_live = false;
  }
  for (NiReq **link = &ni_live; *link; link = &(*link)->next) {
    if (*link == t) {
      *link = t->next;
      ni_release(t); /* the registry's +1 */
      return;
    }
  }
}

static void ni_tls_error(void *opaque,JSValueConst error){NiReq *t=opaque;if(t->cbs_live&&JS_IsUndefined(t->tls_error))t->tls_error=JS_DupValue(t->ctx,error);}

static NiReq *ni_find(int id) {
  for (NiReq *t = ni_live; t; t = t->next) {
    if (t->id == id) return t;
  }
  return NULL;
}

/* Callback exceptions enter the loop's uncaught-error path. */
static void ni_call(NiReq *t, const char *name, int argc, JSValueConst *argv) {
  if (!t->cbs_live) return;
  scr_island_host_enter();
  JSContext *ctx = t->ctx;
  JSValue fn = JS_GetPropertyStr(ctx, t->cbs, name);
  JSValue r = dsh_async_context_call(ctx,t->async_context,fn,JS_UNDEFINED,argc,argv);
  JS_FreeValue(ctx, fn);
  if (JS_IsException(r)) {
    scr_island_bridge_exception();
    return;
  }
  JS_FreeValue(ctx, r);
}

/* ── minted listener closures (caps[0] boxes the exchange) ───────────── */

static ScrClosure *ni_closure(NiReq *t, void *fn) {
  ScrClosure *cb = scr_closure_new(fn, 1);
  ScrBox *box = scr_box_new_obj(&ni_retain_v, &ni_release_v, NULL);
  scr_box_set_ref(box, ni_retain(t));
  cb->caps[0] = box;
  return cb;
}

static NiReq *ni_from(ScrClosure *cb) { return (NiReq *)scr_box_get_ref(cb->caps[0]); }

/* ── listener callbacks ──────────────────────────────────────────────── */

static void ni_on_data(ScrClosure *cb, ScrBytes *chunk /*borrowed*/) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if (!t->done && chunk->len > 0) {
    JSValue u8 = JS_NewUint8ArrayCopy(t->ctx, chunk->data, chunk->len);
    ni_call(t, "onData", 1, (JSValueConst *)&u8);
    JS_FreeValue(t->ctx, u8);
  }
  ni_release(t);
}

static void ni_on_end(ScrClosure *cb) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if (!t->done) ni_call(t, "onEnd", 0, NULL);
  ni_release(t);
}

/* Mid-body death: 'aborted' on the RESPONSE (Node's shape — the shim
 * emits it on the res). */
static void ni_on_res_error(ScrClosure *cb, ScrStr *msg /*borrowed*/) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if (!t->done) {
    JSValue m = JS_NewStringLen(t->ctx, msg->data, msg->len);
    ni_call(t, "onResError", 1, (JSValueConst *)&m);
    JS_FreeValue(t->ctx, m);
  }
  ni_release(t);
}

static void ni_on_response(ScrClosure *cb, ScrHttpReq *res /*+1*/) {
  NiReq *t = ni_from(cb);
  if (t == NULL) {
    scr_http_req_release(res);
    return;
  }
  if (t->done) {
    scr_http_req_release(res);
    ni_release(t);
    return;
  }
  t->responded = true;
  JSContext *ctx = t->ctx;
  ScrArr *raw = scr_http_req_raw_headers(res);
  size_t nraw = (size_t)scr_arr_len(raw);
  JSValue hdrs = JS_NewArray(ctx);
  for (size_t i = 0; i < nraw; i++) {
    ScrStr *s = (ScrStr *)scr_arr_get_ref(raw, (double)i);
    JS_SetPropertyUint32(ctx, hdrs, (uint32_t)i, JS_NewStringLen(ctx, s->data, s->len));
    scr_str_release(s);
  }
  scr_arr_release(raw);
  ScrStr *stext = scr_http_req_status_message(res);
  JSValue argv[3] = {
      JS_NewInt32(ctx, (int)scr_http_req_status(res)),
      JS_NewStringLen(ctx, stext ? stext->data : "", stext ? stext->len : 0),
      hdrs,
  };
  if (stext) scr_str_release(stext);
  ni_call(t, "onResponse", 3, argv);
  for (int i = 0; i < 3; i++) JS_FreeValue(ctx, argv[i]);
  /* body listeners, registered inside the 'response' emit (the parser
   * delivers body bytes only after this returns) */
  scr_http_req_on_data(res, ni_closure(t, (void *)&ni_on_data), &ni_on_data, false);
  scr_http_req_on_end(res, ni_closure(t, (void *)&ni_on_end), false);
  scr_http_req_on_error(res, ni_closure(t, (void *)&ni_on_res_error), &ni_on_res_error, false);
  scr_http_req_release(res);
  ni_release(t);
}

static void ni_on_client_error(ScrClosure *cb, ScrStr *msg /*borrowed*/) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if (!t->done && !t->responded) {
    /* the net layer's message IS Node's ('connect ECONNREFUSED ip:port',
     * 'getaddrinfo ENOTFOUND host', 'socket hang up') — the shim shapes
     * the Error and derives the code. The exchange settles at the close
     * that always follows, so 'error' precedes 'close' like Node. */
    JSValue m = JS_IsUndefined(t->tls_error)?JS_NewStringLen(t->ctx,msg->data,msg->len):JS_DupValue(t->ctx,t->tls_error);
    ni_call(t, "onError", 1, (JSValueConst *)&m);
    JS_FreeValue(t->ctx, m);
  }
  ni_release(t);
}

static void ni_on_timeout(ScrClosure *cb) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if (!t->done) ni_call(t, "onTimeout", 0, NULL);
  ni_release(t);
}

/* The exchange's 'close' (deferred through the http emit queue — Node's
 * later-than-the-handler ordering: res 'end', req 'close', res 'close'). */
static void ni_flush_writes(NiReq *t);
static void ni_on_close(ScrClosure *cb) {
  NiReq *t = ni_from(cb);
  if (t == NULL) return;
  if(t->write_count)ni_flush_writes(t);
  if(!scr_exc_pending())ni_call(t, "onClose", 1, &t->tls_error); /* no-op once settled */
  ni_settle(t);
  ni_release(t);
}

/* ── host functions (called by the http shim, inside the engine) ─────── */

/* host.httpStart(secure, host, port, path, method, timeoutMs,
 * headersFlat, cbs) → id. The request head buffers until write/end
 * pushes bytes; the shim starts the exchange lazily at first write/end/
 * flushHeaders so setHeader-after-construction keeps working. */
static JSValue ni_host_start(JSContext *ctx, JSValueConst this_val, int argc,
                             JSValueConst *argv) {
  (void)this_val;
  if (argc < 8) return JS_ThrowTypeError(ctx, "httpStart: bad arity");
  bool secure = JS_ToBool(ctx, argv[0]) > 0;
  if (secure && argc < 9) return JS_ThrowTypeError(ctx,"HTTPS context options required");
  const char *host = JS_ToCString(ctx, argv[1]);
  if (!host) return JS_EXCEPTION;
  int32_t port = 0;
  JS_ToInt32(ctx, &port, argv[2]);
  const char *path = JS_ToCString(ctx, argv[3]);
  const char *method = JS_ToCString(ctx, argv[4]);
  double timeout_ms = 0;
  JS_ToFloat64(ctx, &timeout_ms, argv[5]);
  if (!path || !method) {
    JS_FreeCString(ctx, host);
    if (path) JS_FreeCString(ctx, path);
    if (method) JS_FreeCString(ctx, method);
    return JS_EXCEPTION;
  }

  ScrStr *hostname = scr_str_new(host, strlen(host));
  ScrStr *pathstr = scr_str_new(path, strlen(path));
  ScrStr *methodstr = scr_str_new(method, strlen(method));
  JS_FreeCString(ctx, host);
  JS_FreeCString(ctx, path);
  JS_FreeCString(ctx, method);

  /* user headers, plus Host from the HOSTNAME (the dial target below may
   * be a resolved IP; Node's rule — the default port stays off) */
  JSValue lenv = JS_GetPropertyStr(ctx, argv[6], "length");
  uint32_t hn = 0;
  JS_ToUint32(ctx, &hn, lenv);
  JS_FreeValue(ctx, lenv);
  ScrArr *pairs = scr_arr_new(SCR_ELEM_STR, hn + 2);
  bool has_host = false;
  for (uint32_t i = 0; i + 1 < hn; i += 2) {
    JSValue nv = JS_GetPropertyUint32(ctx, argv[6], i);
    JSValue vv = JS_GetPropertyUint32(ctx, argv[6], i + 1);
    size_t nlen = 0, vlen = 0;
    const char *hname = JS_ToCStringLen(ctx, &nlen, nv);
    const char *hvalue = JS_ToCStringLen(ctx, &vlen, vv);
    if (hname && hvalue) {
      if (nlen == 4) {
        char l[4];
        for (int k = 0; k < 4; k++) l[k] = (char)(hname[k] | 0x20);
        if (memcmp(l, "host", 4) == 0) has_host = true;
      }
      scr_arr_push_ref(pairs, scr_str_new(hname, nlen));
      scr_arr_push_ref(pairs, scr_str_new(hvalue, vlen));
    }
    if (hname) JS_FreeCString(ctx, hname);
    if (hvalue) JS_FreeCString(ctx, hvalue);
    JS_FreeValue(ctx, nv);
    JS_FreeValue(ctx, vv);
  }
  int default_port = secure ? 443 : 80;
  if (!has_host) {
    char authority[300];
    int alen;
    bool v6 = memchr(hostname->data, ':', hostname->len) != NULL;
    if (port != default_port) {
      alen = snprintf(authority, sizeof authority, v6 ? "[%.*s]:%d" : "%.*s:%d",
                      (int)hostname->len, hostname->data, port);
    } else {
      alen = snprintf(authority, sizeof authority, v6 ? "[%.*s]" : "%.*s",
                      (int)hostname->len, hostname->data);
    }
    scr_arr_push_ref(pairs, scr_str_new("Host", 4));
    scr_arr_push_ref(pairs, scr_str_new(authority, (size_t)alen));
  }

  NiReq *t = calloc(1, sizeof *t);
  if (!t) ni_oom();
  t->rc = 1; /* the registry's */
  t->ctx = ctx;
  t->id = ni_next_id++;
  t->cbs = JS_DupValue(ctx, argv[7]);
  t->async_context=JS_GetAsyncContext(JS_GetRuntime(ctx));
  t->cbs_live = true;t->tls_error=JS_UNDEFINED;t->writes=JS_NewArray(ctx);

  void *transport=secure?dsh_tls_http_create(ctx,argv[8],ni_retain(t),ni_tls_error,ni_release_v):NULL;
  if(secure&&!transport){ni_settle(t);ni_release(t);scr_str_release(hostname);scr_str_release(pathstr);scr_str_release(methodstr);scr_arr_release(pairs);return JS_EXCEPTION;}
  ScrStr *dial = scr_net_blocking_lookup(hostname);
  ScrHttpClientReq *c;
  if (secure) {
    c = scr_http_request_ex(dial, (double)port, pathstr, methodstr, timeout_ms, pairs, false,
                             NULL, NULL, 443, &dsh_tls_http_wrap, transport);
  } else {
    c = scr_http_request_ex(dial, (double)port, pathstr, methodstr, timeout_ms, pairs, false,
                             NULL, NULL, 80, NULL, NULL);
  }
  scr_str_release(dial);
  scr_str_release(hostname);
  scr_str_release(pathstr);
  scr_str_release(methodstr);
  scr_arr_release(pairs);

  t->client = c; /* the constructor's +1 */
  scr_http_client_on_response(c, ni_closure(t, (void *)&ni_on_response), &ni_on_response, true);
  scr_http_client_on_error(c, ni_closure(t, (void *)&ni_on_client_error), &ni_on_client_error, false);
  scr_http_client_on_timeout(c, ni_closure(t, (void *)&ni_on_timeout), false);
  scr_http_client_on_close(c, ni_closure(t, (void *)&ni_on_close), true);

  t->next = ni_live;
  ni_live = t;
  return JS_NewInt32(ctx, t->id);
}

static void ni_flush_writes(NiReq *t) {
  scr_island_host_enter();t->flush_pending=false;
  if(t->cbs_live){
    ScrNetSocket *socket=t->client?scr_http_client_socket(t->client):NULL;
    JSValue error=JS_NULL;
    if(!socket||!JS_IsUndefined(t->tls_error)||(scr_net_sock_closed(socket)&&scr_net_sock_pending_bytes(socket)>0)){
      if(!JS_IsUndefined(t->tls_error))error=JS_DupValue(t->ctx,t->tls_error);
      else{error=JS_NewError(t->ctx);int code=socket?scr_net_sock_io_errno(socket):0;if(!code)code=ECONNRESET;JS_SetPropertyStr(t->ctx,error,"code",JS_NewString(t->ctx,uv_err_name(-code)));JS_SetPropertyStr(t->ctx,error,"message",JS_NewString(t->ctx,"HTTP write did not complete"));}
    }
    scr_net_sock_release(socket);
    JSValue callbacks=t->writes;t->writes=JS_NewArray(t->ctx);uint32_t count=t->write_count;t->write_count=0;
    for(uint32_t i=0;i<count;i++){
      JSValue fn=JS_GetPropertyUint32(t->ctx,callbacks,i);
      if(!scr_exc_pending()){JSValue returned=JS_Call(t->ctx,fn,JS_UNDEFINED,1,&error);if(JS_IsException(returned))scr_island_bridge_exception();JS_FreeValue(t->ctx,returned);}
      JS_FreeValue(t->ctx,fn);
    }
    JS_FreeValue(t->ctx,callbacks);JS_FreeValue(t->ctx,error);
  }
}
static void ni_on_flush(ScrClosure *cb){NiReq *t=ni_from(cb);if(!t)return;ni_flush_writes(t);ni_release(t);}

static int ni_queue_flush(NiReq *t,JSValueConst callback) {
  JSValue bound=dsh_async_context_bind(t->ctx,callback);if(JS_IsException(bound))return -1;
  if(JS_SetPropertyUint32(t->ctx,t->writes,t->write_count++,bound)<0)return -1;
  if(!t->flush_pending){ScrNetSocket *socket=scr_http_client_socket(t->client);if(socket){t->flush_pending=true;scr_net_sock_on_write_flush(socket,ni_closure(t,(void *)&ni_on_flush));scr_net_sock_release(socket);}}
  return 0;
}
static JSValue ni_host_pending(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;int32_t id;if(JS_ToInt32(ctx,&id,argv[0])<0)return JS_EXCEPTION;NiReq *t=ni_find(id);ScrNetSocket *socket=t&&t->client?scr_http_client_socket(t->client):NULL;size_t n=socket?scr_net_sock_pending_bytes(socket):0;scr_net_sock_release(socket);return JS_NewInt64(ctx,(int64_t)n);
}

static JSValue ni_host_response_read(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;int32_t id;if(JS_ToInt32(ctx,&id,argv[0])<0)return JS_EXCEPTION;
  NiReq *t=ni_find(id);ScrNetSocket *socket=t&&t->client?scr_http_client_socket(t->client):NULL;
  if(socket){ScrNetSocket *result=JS_ToBool(ctx,argv[1])?scr_net_sock_resume(socket):scr_net_sock_pause(socket);scr_net_sock_release(result);scr_net_sock_release(socket);}
  return JS_UNDEFINED;
}

/* host.httpWrite(id, u8) / host.httpEnd(id[, u8]) — body bytes. */
static JSValue ni_host_write(JSContext *ctx, JSValueConst this_val, int argc,
                             JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiReq *t = ni_find(id);
  if (t == NULL || t->client == NULL) return JS_ThrowTypeError(ctx,"HTTP request is closed");
  if(argc>2&&JS_IsFunction(ctx,argv[2])&&ni_queue_flush(t,argv[2])<0)return JS_EXCEPTION;
  size_t blen = 0;
  uint8_t *bytes = JS_GetUint8Array(ctx, &blen, argv[1]);
  if (bytes != NULL && blen > 0) {
    ScrBytes *b = scr_bytes_new(SCR_BYTES_U8, (double)blen);
    memcpy(b->data, bytes, blen);
    scr_http_client_write_bytes(t->client, b);
    scr_bytes_release(b);
  }
  return JS_UNDEFINED;
}

static JSValue ni_host_end(JSContext *ctx, JSValueConst this_val, int argc,
                           JSValueConst *argv) {
  (void)this_val;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiReq *t = ni_find(id);
  if (t == NULL || t->client == NULL) return JS_ThrowTypeError(ctx,"HTTP request is closed");
  if(argc>2&&JS_IsFunction(ctx,argv[2])&&ni_queue_flush(t,argv[2])<0)return JS_EXCEPTION;
  if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
    size_t blen = 0;
    uint8_t *bytes = JS_GetUint8Array(ctx, &blen, argv[1]);
    if (bytes != NULL || blen == 0) {
      ScrBytes *b = scr_bytes_new(SCR_BYTES_U8, (double)blen);
      if (blen > 0) memcpy(b->data, bytes, blen);
      scr_http_client_end_bytes(t->client, b);
      scr_bytes_release(b);
      return JS_UNDEFINED;
    }
  }
  scr_http_client_end(t->client);
  return JS_UNDEFINED;
}

/* host.httpDestroy(id): tears the connection down NOW and lets the
 * natural teardown events flow — Node's destroy() mid-flight emits
 * 'socket hang up' then 'close' (oracle-pinned by the island-http
 * fixture), which is exactly the premature-close path scr_http.c
 * classifies; after a completed response the teardown is quiet. The
 * close event settles the exchange. */
static JSValue ni_host_destroy(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiReq *t = ni_find(id);
  if (t != NULL && t->client != NULL) scr_http_client_destroy(t->client);
  return JS_UNDEFINED;
}

/* host.httpSetTimeout(id, ms): the socket idle timer (0 disables). */
static JSValue ni_host_set_timeout(JSContext *ctx, JSValueConst this_val, int argc,
                                   JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  double ms = 0;
  JS_ToFloat64(ctx, &ms, argv[1]);
  NiReq *t = ni_find(id);
  if (t != NULL && t->client != NULL) scr_http_client_set_timeout(t->client, ms);
  return JS_UNDEFINED;
}

/* ── HTTP server (createServer / listen) ─────────────────────────────── */

typedef struct NiExch {
  size_t rc;
  int id;
  int srv_id;
  JSContext *ctx;
  ScrHttpReq *req;
  ScrHttpRes *res;
  bool done;
  struct NiExch *next;
} NiExch;

typedef struct NiSock {
  size_t rc;
  int id;
  int srv_id;
  JSContext *ctx;
  ScrNetSocket *sock;
  JSValue write_cb, finish_cb;
  bool secure, established, upgraded, tls_error;
  bool done;
  struct NiSock *next;
} NiSock;

typedef struct NiSrv {
  size_t rc;
  int id;
  JSContext *ctx;
  JSValue cbs;
  JSValue async_context;
  JSValue secure_options;
  bool cbs_live;
  ScrNetServer *srv;
  bool done, closed;
  struct NiSrv *next;
} NiSrv;

static SCR_TL NiExch *ni_exch = NULL;
static SCR_TL NiSrv *ni_srvs = NULL;
static SCR_TL NiSock *ni_socks = NULL;

static void ni_sock_settle(NiSock *s);
static void ni_tls_server_error(void *,JSValueConst);
static NiSrv *ni_srv_from(ScrClosure *cb);
static NiSrv *ni_srv_find(int id);
static void ni_srv_call(NiSrv *t, const char *name, int argc, JSValueConst *argv);
static void ni_srv_release(NiSrv *t);

static NiSrv *ni_srv_retain(NiSrv *t) {
  t->rc++;
  return t;
}
static void ni_srv_release(NiSrv *t) {
  if (--t->rc > 0) return;
  if (t->srv) scr_net_server_release(t->srv);
  if (t->cbs_live) {JS_FreeValue(t->ctx, t->cbs);JS_FreeValue(t->ctx,t->async_context);JS_FreeValue(t->ctx,t->secure_options);}
  free(t);
}
static void *ni_srv_retain_v(void *p) { return ni_srv_retain((NiSrv *)p); }
static void ni_srv_release_v(void *p) { ni_srv_release((NiSrv *)p); }

static NiExch *ni_exch_retain(NiExch *e) {
  e->rc++;
  return e;
}
static void ni_exch_release(NiExch *e) {
  if (--e->rc > 0) return;
  free(e);
}
static void *ni_exch_retain_v(void *p) { return ni_exch_retain((NiExch *)p); }
static void ni_exch_release_v(void *p) { ni_exch_release((NiExch *)p); }

static NiExch *ni_exch_find(int id) {
  for (NiExch *e = ni_exch; e; e = e->next) {
    if (e->id == id) return e;
  }
  return NULL;
}
static NiSrv *ni_srv_find(int id) {
  for (NiSrv *s = ni_srvs; s; s = s->next) {
    if (s->id == id) return s;
  }
  return NULL;
}

static void ni_exch_settle(NiExch *e) {
  if (e->done) return;
  e->done = true;
  if (e->req) {
    scr_http_req_release(e->req);
    e->req = NULL;
  }
  if (e->res) {
    scr_http_res_release(e->res);
    e->res = NULL;
  }
  for (NiExch **link = &ni_exch; *link; link = &(*link)->next) {
    if (*link == e) {
      *link = e->next;
      ni_exch_release(e);
      return;
    }
  }
}

static void ni_srv_settle(NiSrv *t) {
  if (t->done) return;
  t->done = true;
  for (NiExch *e = ni_exch; e; ) {
    NiExch *next = e->next;
    if (e->srv_id == t->id) {
      if (e->res) scr_http_res_destroy(e->res);
      ni_exch_settle(e);
    }
    e = next;
  }
  for (NiSock *s = ni_socks; s; ) {
    NiSock *next = s->next;
    if (s->srv_id == t->id) {
      if (s->sock) scr_net_sock_destroy(s->sock);
      ni_sock_settle(s);
    }
    s = next;
  }
  if (t->srv) {
    scr_net_server_close(t->srv, NULL);
    scr_net_server_release(t->srv);
    t->srv = NULL;
  }
  if (t->cbs_live) {
    JS_FreeValue(t->ctx, t->cbs);
    JS_FreeValue(t->ctx,t->secure_options);t->secure_options=JS_UNDEFINED;
    JS_FreeValue(t->ctx,t->async_context);t->async_context=JS_UNDEFINED;
    t->cbs = JS_UNDEFINED;
    t->cbs_live = false;
  }
  for (NiSrv **link = &ni_srvs; *link; link = &(*link)->next) {
    if (*link == t) {
      *link = t->next;
      ni_srv_release(t);
      return;
    }
  }
}

static void ni_srv_call(NiSrv *t, const char *name, int argc, JSValueConst *argv) {
  if (!t->cbs_live) return;
  scr_island_host_enter();
  JSContext *ctx = t->ctx;
  JSValue fn = JS_GetPropertyStr(ctx, t->cbs, name);
  JSValue r = dsh_async_context_call(ctx,t->async_context,fn,JS_UNDEFINED,argc,argv);
  JS_FreeValue(ctx, fn);
  if (JS_IsException(r)) {
    scr_island_bridge_exception();
    return;
  }
  JS_FreeValue(ctx, r);
}

static ScrClosure *ni_exch_closure(NiExch *e, void *fn) {
  ScrClosure *cb = scr_closure_new(fn, 1);
  ScrBox *box = scr_box_new_obj(&ni_exch_retain_v, &ni_exch_release_v, NULL);
  scr_box_set_ref(box, ni_exch_retain(e));
  cb->caps[0] = box;
  return cb;
}
static NiExch *ni_exch_from(ScrClosure *cb) { return (NiExch *)scr_box_get_ref(cb->caps[0]); }

static void ni_on_req_data(ScrClosure *cb, ScrBytes *chunk /*borrowed*/) {
  NiExch *e = ni_exch_from(cb);
  if (e == NULL || e->done) return;
  NiSrv *t = ni_srv_find(e->srv_id);
  if (t != NULL && chunk != NULL && chunk->len > 0) {
    JSValue argv[2] = {
        JS_NewInt32(e->ctx, e->id),
        JS_NewUint8ArrayCopy(e->ctx, chunk->data, chunk->len),
    };
    ni_srv_call(t, "onReqData", 2, argv);
    JS_FreeValue(e->ctx, argv[0]);
    JS_FreeValue(e->ctx, argv[1]);
  }
}

static void ni_on_req_end(ScrClosure *cb) {
  NiExch *e = ni_exch_from(cb);
  if (e == NULL || e->done) return;
  NiSrv *t = ni_srv_find(e->srv_id);
  if (t != NULL) {
    JSValue id = JS_NewInt32(e->ctx, e->id);
    ni_srv_call(t, "onReqEnd", 1, (JSValueConst *)&id);
    JS_FreeValue(e->ctx, id);
  }
}

static NiSock *ni_sock_retain(NiSock *s) {
  s->rc++;
  return s;
}
static void ni_sock_release(NiSock *s) {
  if (--s->rc > 0) return;
  if (s->sock) scr_net_sock_release(s->sock);
  free(s);
}
static void *ni_sock_retain_v(void *p) { return ni_sock_retain((NiSock *)p); }
static void ni_sock_release_v(void *p) { ni_sock_release((NiSock *)p); }

static NiSock *ni_sock_find(int id) {
  for (NiSock *s = ni_socks; s; s = s->next) {
    if (s->id == id) return s;
  }
  return NULL;
}

static void ni_sock_settle(NiSock *s) {
  if (s->done) return;
  s->done = true;
  JS_FreeValue(s->ctx,s->write_cb);s->write_cb=JS_UNDEFINED;
  JS_FreeValue(s->ctx,s->finish_cb);s->finish_cb=JS_UNDEFINED;
  if (s->sock) {
    scr_net_sock_release(s->sock);
    s->sock = NULL;
  }
  for (NiSock **link = &ni_socks; *link; link = &(*link)->next) {
    if (*link == s) {
      *link = s->next;
      ni_sock_release(s);
      return;
    }
  }
}

static ScrClosure *ni_sock_closure(NiSock *s, void *fn) {
  ScrClosure *cb = scr_closure_new(fn, 1);
  ScrBox *box = scr_box_new_obj(&ni_sock_retain_v, &ni_sock_release_v, NULL);
  scr_box_set_ref(box, ni_sock_retain(s));
  cb->caps[0] = box;
  return cb;
}
static NiSock *ni_sock_from(ScrClosure *cb) { return (NiSock *)scr_box_get_ref(cb->caps[0]); }

static void ni_on_sock_data(ScrClosure *cb, ScrBytes *chunk) {
  NiSock *s = ni_sock_from(cb);
  if (s == NULL) return;
  if (s->done) {ni_sock_release(s);return;}
  NiSrv *t = ni_srv_find(s->srv_id);
  if (t != NULL && chunk != NULL && chunk->len > 0) {
    JSValue argv[2] = {
        JS_NewInt32(s->ctx, s->id),
        JS_NewUint8ArrayCopy(s->ctx, chunk->data, chunk->len),
    };
    ni_srv_call(t, "onSockData", 2, argv);
    JS_FreeValue(s->ctx, argv[0]);
    JS_FreeValue(s->ctx, argv[1]);
  }
  ni_sock_release(s);
}

static void ni_on_sock_end(ScrClosure *cb) {
  NiSock *s = ni_sock_from(cb);
  if (s == NULL) return;
  if (s->done) {ni_sock_release(s);return;}
  NiSrv *t = ni_srv_find(s->srv_id);
  if (t != NULL) {
    JSValue id = JS_NewInt32(s->ctx, s->id);
    ni_srv_call(t, "onSockEnd", 1, (JSValueConst *)&id);
    JS_FreeValue(s->ctx, id);
  }
  ni_sock_release(s);
}

static JSValue ni_sock_error(JSContext *ctx,int error,const char *operation) {
  JSValue value=JS_NewError(ctx);
  if(JS_IsException(value))return value;
  const char *code=error?uv_err_name(-error):"ERR_STREAM_DESTROYED";
  char message[160];snprintf(message,sizeof message,"%s %s",operation,code);
  JS_SetPropertyStr(ctx,value,"message",JS_NewString(ctx,message));
  JS_SetPropertyStr(ctx,value,"code",JS_NewString(ctx,code));
  if(error){JS_SetPropertyStr(ctx,value,"errno",JS_NewInt32(ctx,-error));JS_SetPropertyStr(ctx,value,"syscall",JS_NewString(ctx,operation));}
  return value;
}
static void ni_sock_complete(NiSock *s,JSValue *slot,JSValueConst error) {
  JSValue callback=*slot;*slot=JS_UNDEFINED;
  if(JS_IsException(error)||JS_HasException(s->ctx))scr_island_bridge_exception();
  if(JS_IsFunction(s->ctx,callback)&&!scr_exc_pending()&&!JS_HasException(s->ctx)){
    scr_island_host_enter();
    JSValue result=JS_Call(s->ctx,callback,JS_UNDEFINED,1,&error);
    if(JS_IsException(result))scr_island_bridge_exception();
    JS_FreeValue(s->ctx,result);
  }
  JS_FreeValue(s->ctx,callback);
}
static void ni_on_sock_write(ScrClosure *cb) {
  NiSock *s=ni_sock_from(cb);if(!s)return;
  if(!s->done){
    int code=scr_net_sock_io_errno(s->sock);
    bool lost=scr_net_sock_closed(s->sock)&&scr_net_sock_pending_bytes(s->sock)>0;
    JSValue error=code||lost?ni_sock_error(s->ctx,code,"write"):JS_NULL;
    ni_sock_complete(s,&s->write_cb,error);JS_FreeValue(s->ctx,error);
  }
  ni_sock_release(s);
}
static void ni_on_sock_finish(ScrClosure *cb) {
  NiSock *s=ni_sock_from(cb);if(!s)return;
  if(!s->done)ni_sock_complete(s,&s->finish_cb,JS_NULL);
  ni_sock_release(s);
}
static void ni_on_sock_error(ScrClosure *cb,ScrStr *message) {
  (void)message;NiSock *s=ni_sock_from(cb);if(!s)return;
  if(!s->done){
    NiSrv *server=ni_srv_find(s->srv_id);
    JSValue args[]={JS_NewInt32(s->ctx,s->id),ni_sock_error(s->ctx,scr_net_sock_io_errno(s->sock),"read")};
    if(server&&!s->secure)ni_srv_call(server,"onSockError",2,args);
    JS_FreeValue(s->ctx,args[0]);JS_FreeValue(s->ctx,args[1]);
  }
  ni_sock_release(s);
}
static void ni_on_sock_close(ScrClosure *cb) {
  NiSock *s=ni_sock_from(cb);if(!s)return;
  if(!s->done){
    JSValue error=ni_sock_error(s->ctx,scr_net_sock_io_errno(s->sock),"write");
    ni_sock_complete(s,&s->write_cb,error);ni_sock_complete(s,&s->finish_cb,scr_net_sock_write_finished(s->sock)?JS_NULL:error);JS_FreeValue(s->ctx,error);
    NiSrv *server=ni_srv_find(s->srv_id);JSValue id=JS_NewInt32(s->ctx,s->id);
    if(server)ni_srv_call(server,"onSockClose",1,&id);JS_FreeValue(s->ctx,id);
    ni_sock_settle(s);
    if(server&&server->closed){bool pending=false;for(NiSock *other=ni_socks;other;other=other->next)if(other->srv_id==server->id)pending=true;if(!pending)ni_srv_settle(server);}
  }
  ni_sock_release(s);
}
static void ni_on_sock_timeout(ScrClosure *cb) {
  NiSock *s=ni_sock_from(cb);if(!s)return;
  if(!s->done&&s->secure&&!s->established){
    JSValue error=JS_NewError(s->ctx);JS_SetPropertyStr(s->ctx,error,"code",JS_NewString(s->ctx,"ERR_TLS_HANDSHAKE_TIMEOUT"));JS_SetPropertyStr(s->ctx,error,"message",JS_NewString(s->ctx,"TLS handshake timeout"));ni_tls_server_error(s,error);JS_FreeValue(s->ctx,error);if(!s->done&&s->sock)scr_net_sock_destroy(s->sock);
  }else if(!s->done){NiSrv *server=ni_srv_find(s->srv_id);JSValue id=JS_NewInt32(s->ctx,s->id);if(server)ni_srv_call(server,"onSockTimeout",1,&id);JS_FreeValue(s->ctx,id);}
  ni_sock_release(s);
}

static NiSock *ni_socket_for(ScrNetSocket *socket){for(NiSock *s=ni_socks;s;s=s->next)if(s->sock==socket&&!s->done)return s;return NULL;}
static NiSock *ni_accept_socket(NiSrv *t,ScrNetSocket *sock){
  NiSock *s = calloc(1, sizeof *s);
  if (!s) ni_oom();
  s->rc = 1;
  s->id = ni_next_id++;
  s->srv_id = t->id;
  s->ctx = t->ctx;
  s->sock = scr_net_sock_retain(sock);
  s->write_cb=s->finish_cb=JS_UNDEFINED;
  s->next = ni_socks;
  ni_socks = s;
  /* The JS Duplex owns half-close ordering after its readable end event. */
  scr_net_sock_set_half_open(sock,true);
  scr_net_sock_on_data(sock, ni_sock_closure(s, (void *)&ni_on_sock_data), &ni_on_sock_data, false);
  scr_net_sock_on_end(sock, ni_sock_closure(s, (void *)&ni_on_sock_end), false);
  scr_net_sock_on_close(sock,ni_sock_closure(s,(void *)&ni_on_sock_close),true);
  scr_net_sock_on_error(sock,ni_sock_closure(s,(void *)&ni_on_sock_error),&ni_on_sock_error,false);
  scr_net_sock_on_timeout(sock,ni_sock_closure(s,(void *)&ni_on_sock_timeout),false);

  return s;
}
static void ni_tls_server_error(void *owner,JSValueConst error){
  NiSock *s=owner;if(s->done||s->tls_error)return;s->tls_error=true;NiSrv *t=ni_srv_find(s->srv_id);
  if(t){JSValue args[]={JS_NewInt32(s->ctx,s->id),JS_DupValue(s->ctx,error)};ni_srv_call(t,"onTLSClientError",2,args);JS_FreeValue(s->ctx,args[0]);JS_FreeValue(s->ctx,args[1]);}
}
static void ni_tls_server_ready(void *owner){
  NiSock *s=owner;if(s->done)return;s->established=true;scr_net_sock_set_timeout(s->sock,0);NiSrv *t=ni_srv_find(s->srv_id);
  if(t){JSValue id=JS_NewInt32(s->ctx,s->id);ni_srv_call(t,"onSecureConnection",1,&id);JS_FreeValue(s->ctx,id);}
}
typedef struct {ScrNetNativeConnFn parser;void *context;void(*free)(void *);int srv_id;} NiAccept;
static void ni_accept_free(void *opaque){NiAccept *a=opaque;if(a->free)a->free(a->context);free(a);}
static void ni_on_connection(void *opaque,ScrNetSocket *sock){
  NiAccept *a=opaque;NiSrv *t=ni_srv_find(a->srv_id);if(!t||t->done){scr_net_sock_destroy(sock);return;}
  NiSock *s=ni_accept_socket(t,sock);s->secure=!JS_IsUndefined(t->secure_options);
  if(s->secure){
    void *transport=dsh_tls_http_create(t->ctx,t->secure_options,ni_sock_retain(s),ni_tls_server_error,ni_sock_release_v);
    if(!transport){scr_island_bridge_exception();scr_net_sock_destroy(sock);return;}
    dsh_tls_http_on_ready(transport,ni_tls_server_ready);dsh_tls_http_wrap(sock,transport);
    JSValue value=JS_GetPropertyStr(t->ctx,t->secure_options,"handshakeTimeout");double ms=0;JS_ToFloat64(t->ctx,&ms,value);JS_FreeValue(t->ctx,value);scr_net_sock_set_timeout(sock,ms);
  }
  a->parser(a->context,sock);
  JSValue id=JS_NewInt32(t->ctx,s->id);ni_srv_call(t,"onConnection",1,&id);JS_FreeValue(t->ctx,id);
}
static void ni_on_upgrade(ScrClosure *cb, ScrHttpReq *req, ScrNetSocket *sock, ScrBytes *head) {
  NiSrv *t = ni_srv_from(cb);
  if (t == NULL || t->done) {
    if (req) scr_http_req_release(req);
    if (sock) scr_net_sock_release(sock);
    if (head) scr_bytes_release(head);
    if (t) ni_srv_release(t);
    return;
  }
  NiSock *s=ni_socket_for(sock);if(!s)s=ni_accept_socket(t,sock);
  s->upgraded=true;
  scr_net_sock_release(sock);

  JSContext *ctx = t->ctx;
  ScrStr *method = scr_http_req_method(req);
  ScrStr *url = scr_http_req_url(req);
  ScrArr *raw = scr_http_req_raw_headers(req);
  size_t nraw = (size_t)scr_arr_len(raw);
  JSValue hdrs = JS_NewArray(ctx);
  for (size_t i = 0; i < nraw; i++) {
    ScrStr *h = (ScrStr *)scr_arr_get_ref(raw, (double)i);
    JS_SetPropertyUint32(ctx, hdrs, (uint32_t)i, JS_NewStringLen(ctx, h->data, h->len));
    scr_str_release(h);
  }
  scr_arr_release(raw);
  JSValue headv = JS_NewUint8ArrayCopy(ctx, head && head->len ? head->data : (const uint8_t *)"",
                                       head ? head->len : 0);
  JSValue argv[5] = {
      JS_NewInt32(ctx, s->id),
      JS_NewStringLen(ctx, method ? method->data : "GET", method ? method->len : 3),
      JS_NewStringLen(ctx, url ? url->data : "/", url ? url->len : 1),
      hdrs,
      headv,
  };
  if (method) scr_str_release(method);
  if (url) scr_str_release(url);
  ni_srv_call(t, "onUpgrade", 5, argv);
  for (int i = 0; i < 5; i++) JS_FreeValue(ctx, argv[i]);
  if (req) scr_http_req_release(req);
  if (head) scr_bytes_release(head);
  ni_srv_release(t);
}

static ScrClosure *ni_srv_closure(NiSrv *t, void *fn) {
  ScrClosure *cb = scr_closure_new(fn, 1);
  ScrBox *box = scr_box_new_obj(&ni_srv_retain_v, &ni_srv_release_v, NULL);
  scr_box_set_ref(box, ni_srv_retain(t));
  cb->caps[0] = box;
  return cb;
}
static NiSrv *ni_srv_from(ScrClosure *cb) { return (NiSrv *)scr_box_get_ref(cb->caps[0]); }

static void ni_on_listening(ScrClosure *cb) {
  NiSrv *t = ni_srv_from(cb);
  if (t == NULL) return;
  if (!t->done && t->srv) {
    JSContext *ctx = t->ctx;
    ScrStr *ip = scr_net_server_addr_ip(t->srv);
    ScrStr *fam = scr_net_server_addr_family(t->srv);
    JSValue argv[3] = {
        JS_NewStringLen(ctx, ip ? ip->data : "0.0.0.0", ip ? ip->len : 7),
        JS_NewInt32(ctx, (int)scr_net_server_port(t->srv)),
        JS_NewStringLen(ctx, fam ? fam->data : "IPv4", fam ? fam->len : 4),
    };
    if (ip) scr_str_release(ip);
    if (fam) scr_str_release(fam);
    ni_srv_call(t, "onListening", 3, argv);
    for (int i = 0; i < 3; i++) JS_FreeValue(ctx, argv[i]);
  }
  ni_srv_release(t);
}

static void ni_on_srv_error(ScrClosure *cb, ScrStr *msg) {
  NiSrv *t = ni_srv_from(cb);
  if (t == NULL) return;
  if (!t->done && msg) {
    JSValue m = JS_NewStringLen(t->ctx, msg->data, msg->len);
    ni_srv_call(t, "onError", 1, (JSValueConst *)&m);
    JS_FreeValue(t->ctx, m);
  }
  ni_srv_release(t);
}

static void ni_on_request(ScrClosure *cb, ScrHttpReq *req, ScrHttpRes *res) {
  NiSrv *t = ni_srv_from(cb);
  if (t == NULL) {
    scr_http_req_release(req);
    scr_http_res_release(res);
    return;
  }
  if (t->done) {
    scr_http_req_release(req);
    scr_http_res_release(res);
    ni_srv_release(t);
    return;
  }
  NiExch *e = calloc(1, sizeof *e);
  if (!e) ni_oom();
  e->rc = 1;
  e->id = ni_next_id++;
  e->srv_id = t->id;
  e->ctx = t->ctx;
  e->req = req;
  e->res = res;
  e->next = ni_exch;
  ni_exch = e;

  JSContext *ctx = t->ctx;
  ScrStr *method = scr_http_req_method(req);
  ScrStr *url = scr_http_req_url(req);
  ScrArr *raw = scr_http_req_raw_headers(req);
  size_t nraw = (size_t)scr_arr_len(raw);
  JSValue hdrs = JS_NewArray(ctx);
  for (size_t i = 0; i < nraw; i++) {
    ScrStr *s = (ScrStr *)scr_arr_get_ref(raw, (double)i);
    JS_SetPropertyUint32(ctx, hdrs, (uint32_t)i, JS_NewStringLen(ctx, s->data, s->len));
    scr_str_release(s);
  }
  scr_arr_release(raw);
  ScrNetSocket *socket=scr_http_req_socket(req);NiSock *accepted=ni_socket_for(socket);scr_net_sock_release(socket);
  JSValue argv[5] = {
      JS_NewInt32(ctx, e->id),
      JS_NewStringLen(ctx, method ? method->data : "GET", method ? method->len : 3),
      JS_NewStringLen(ctx, url ? url->data : "/", url ? url->len : 1),
      hdrs,
      JS_NewInt32(ctx,accepted?accepted->id:0),
  };
  if (method) scr_str_release(method);
  if (url) scr_str_release(url);
  scr_http_req_on_data(req, ni_exch_closure(e, (void *)&ni_on_req_data), &ni_on_req_data, false);
  scr_http_req_on_end(req, ni_exch_closure(e, (void *)&ni_on_req_end), false);
  ni_srv_call(t, "onRequest", 5, argv);
  for (int i = 0; i < 5; i++) JS_FreeValue(ctx, argv[i]);
  ni_srv_release(t);
}

static void ni_on_server_closed(ScrClosure *cb){
  NiSrv *t=ni_srv_from(cb);if(t&&!t->done){t->closed=true;ni_srv_call(t,"onClose",0,NULL);bool pending=false;for(NiSock *s=ni_socks;s;s=s->next)if(s->srv_id==t->id)pending=true;if(!pending)ni_srv_settle(t);}if(t)ni_srv_release(t);
}
/* host.httpListen(host, port, cbs) -> serverId */
static JSValue ni_host_listen(JSContext *ctx, JSValueConst this_val, int argc,
                              JSValueConst *argv) {
  (void)this_val;
  if (argc < 3) return JS_ThrowTypeError(ctx, "httpListen: bad arity");
  const char *host = JS_ToCString(ctx, argv[0]);
  if (!host) return JS_EXCEPTION;
  int32_t port = 0;
  JS_ToInt32(ctx, &port, argv[1]);

  NiSrv *t = calloc(1, sizeof *t);
  if (!t) ni_oom();
  t->rc = 1;
  t->ctx = ctx;
  t->id = ni_next_id++;
  t->cbs = JS_DupValue(ctx, argv[2]);
  t->secure_options=argc>3&&!JS_IsNull(argv[3])?JS_DupValue(ctx,argv[3]):JS_UNDEFINED;
  t->async_context=JS_GetAsyncContext(JS_GetRuntime(ctx));
  t->cbs_live = true;

  t->srv = scr_http_create_server(ni_srv_closure(t, (void *)&ni_on_request), &ni_on_request);
  NiAccept *accept=calloc(1,sizeof *accept);if(!accept)ni_oom();accept->srv_id=t->id;
  scr_net_server_get_native_conn(t->srv,&accept->parser,&accept->context,&accept->free);
  scr_net_server_set_native_conn(t->srv,ni_on_connection,accept,ni_accept_free);
  scr_net_server_on_close(t->srv,ni_srv_closure(t,(void *)&ni_on_server_closed),true);
  scr_http_server_on_upgrade(t->srv, ni_srv_closure(t, (void *)&ni_on_upgrade), &ni_on_upgrade, false);
  scr_net_server_on_error(t->srv, ni_srv_closure(t, (void *)&ni_on_srv_error), &ni_on_srv_error, false);
  ScrStr *h = scr_str_new(host, strlen(host));
  JS_FreeCString(ctx, host);
  scr_net_listen_opts(t->srv, (double)port, h, false, ni_srv_closure(t, (void *)&ni_on_listening));
  scr_str_release(h);

  t->next = ni_srvs;
  ni_srvs = t;
  return JS_NewInt32(ctx, t->id);
}

static JSValue ni_host_res_write_head(JSContext *ctx, JSValueConst this_val, int argc,
                                      JSValueConst *argv) {
  (void)this_val;
  if (argc < 2) return JS_UNDEFINED;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiExch *e = ni_exch_find(id);
  if (e == NULL || e->res == NULL || e->done) return JS_UNDEFINED;
  int32_t status = 200;
  JS_ToInt32(ctx, &status, argv[1]);
  if (argc < 3 || JS_IsUndefined(argv[2]) || JS_IsNull(argv[2])) {
    scr_http_res_write_head(e->res, (double)status);
    return JS_UNDEFINED;
  }
  JSValue lenv = JS_GetPropertyStr(ctx, argv[2], "length");
  uint32_t n = 0;
  JS_ToUint32(ctx, &n, lenv);
  JS_FreeValue(ctx, lenv);
  ScrArr *names = scr_arr_new(SCR_ELEM_STR, n / 2 + 1);
  ScrArr *values = scr_arr_new(SCR_ELEM_STR, n / 2 + 1);
  for (uint32_t i = 0; i + 1 < n; i += 2) {
    JSValue nv = JS_GetPropertyUint32(ctx, argv[2], i);
    JSValue vv = JS_GetPropertyUint32(ctx, argv[2], i + 1);
    size_t nlen = 0, vlen = 0;
    const char *hname = JS_ToCStringLen(ctx, &nlen, nv);
    const char *hvalue = JS_ToCStringLen(ctx, &vlen, vv);
    if (hname && hvalue) {
      scr_arr_push_ref(names, scr_str_new(hname, nlen));
      scr_arr_push_ref(values, scr_str_new(hvalue, vlen));
    }
    if (hname) JS_FreeCString(ctx, hname);
    if (hvalue) JS_FreeCString(ctx, hvalue);
    JS_FreeValue(ctx, nv);
    JS_FreeValue(ctx, vv);
  }
  scr_http_res_write_head_n(e->res, (double)status, names, values);
  scr_arr_release(names);
  scr_arr_release(values);
  return JS_UNDEFINED;
}

static JSValue ni_host_res_write(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv) {
  (void)this_val;
  if (argc < 2) return JS_UNDEFINED;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiExch *e = ni_exch_find(id);
  if (e == NULL || e->res == NULL || e->done) return JS_UNDEFINED;
  size_t blen = 0;
  uint8_t *bytes = JS_GetUint8Array(ctx, &blen, argv[1]);
  if (bytes == NULL && blen != 0) return JS_UNDEFINED;
  ScrBytes *b = scr_bytes_new(SCR_BYTES_U8, (double)blen);
  if (blen > 0 && bytes) memcpy(b->data, bytes, blen);
  scr_http_res_write_bytes(e->res, b);
  scr_bytes_release(b);
  return JS_UNDEFINED;
}

static JSValue ni_host_res_end(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
  (void)this_val;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiExch *e = ni_exch_find(id);
  if (e == NULL || e->res == NULL || e->done) return JS_UNDEFINED;
  if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
    size_t blen = 0;
    uint8_t *bytes = JS_GetUint8Array(ctx, &blen, argv[1]);
    if (bytes != NULL || blen == 0) {
      ScrBytes *b = scr_bytes_new(SCR_BYTES_U8, (double)blen);
      if (blen > 0 && bytes) memcpy(b->data, bytes, blen);
      scr_http_res_end_bytes(e->res, b);
      scr_bytes_release(b);
      ni_exch_settle(e);
      return JS_UNDEFINED;
    }
  }
  scr_http_res_end(e->res);
  ni_exch_settle(e);
  return JS_UNDEFINED;
}

static JSValue ni_host_res_destroy(JSContext *ctx, JSValueConst this_val, int argc,
                                   JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiExch *e = ni_exch_find(id);
  if (e == NULL || e->done) return JS_UNDEFINED;
  if (e->res) scr_http_res_destroy(e->res);
  ni_exch_settle(e);
  return JS_UNDEFINED;
}

static JSValue ni_host_sock_info(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int32_t id;if(argc<1||JS_ToInt32(ctx,&id,argv[0])<0)return JS_EXCEPTION;
  NiSock *s=ni_sock_find(id);
  if(!s||s->done||!s->sock)return JS_UNDEFINED;
  JSValue value=dsh_socket_fd_info(ctx,scr_net_sock_fd(s->sock));if(JS_IsException(value))return value;
  JS_SetPropertyStr(ctx,value,"bytesRead",JS_NewFloat64(ctx,scr_net_sock_bytes_read(s->sock)));
  JS_SetPropertyStr(ctx,value,"bytesWritten",JS_NewFloat64(ctx,scr_net_sock_bytes_written(s->sock)));
  if(JS_HasException(ctx)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}return value;
}

static JSValue ni_host_sock_write(JSContext *ctx, JSValueConst this_val, int argc,
                                  JSValueConst *argv) {
  (void)this_val;
  if (argc < 3 || !JS_IsFunction(ctx,argv[2])) return JS_ThrowTypeError(ctx,"Socket write requires a callback");
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiSock *s = ni_sock_find(id);
  if (s == NULL || s->sock == NULL || s->done || scr_net_sock_closed(s->sock)) return JS_Throw(ctx,ni_sock_error(ctx,0,"write"));
  if(!JS_IsUndefined(s->write_cb))return JS_ThrowTypeError(ctx,"Socket already has a pending write");
  size_t blen = 0;
  uint8_t *bytes = JS_GetUint8Array(ctx, &blen, argv[1]);
  if (bytes == NULL && JS_HasException(ctx)) return JS_EXCEPTION;
  s->write_cb=dsh_async_context_bind(ctx,argv[2]);if(JS_IsException(s->write_cb)){s->write_cb=JS_UNDEFINED;return JS_EXCEPTION;}
  scr_net_sock_on_write_flush(s->sock,ni_sock_closure(s,(void *)&ni_on_sock_write));
  if (blen > 0 && bytes) scr_net_sock_write_native(s->sock, (const char *)bytes, blen);
  return JS_UNDEFINED;
}

static JSValue ni_host_sock_end(JSContext *ctx, JSValueConst this_val, int argc,
                                JSValueConst *argv) {
  (void)this_val;
  if(argc<2||!JS_IsFunction(ctx,argv[1]))return JS_ThrowTypeError(ctx,"Socket end requires a callback");
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiSock *s = ni_sock_find(id);
  if (s == NULL || s->sock == NULL || s->done || (scr_net_sock_closed(s->sock)&&!scr_net_sock_write_finished(s->sock))) return JS_Throw(ctx,ni_sock_error(ctx,0,"end"));
  if(!JS_IsUndefined(s->finish_cb))return JS_ThrowTypeError(ctx,"Socket already has a pending finish");
  s->finish_cb=dsh_async_context_bind(ctx,argv[1]);if(JS_IsException(s->finish_cb)){s->finish_cb=JS_UNDEFINED;return JS_EXCEPTION;}
  scr_net_sock_on_finish(s->sock,ni_sock_closure(s,(void *)&ni_on_sock_finish));
  scr_net_sock_end(s->sock);
  return JS_UNDEFINED;
}

static JSValue ni_host_sock_control(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int32_t id;
  if(argc<3||JS_ToInt32(ctx,&id,argv[0])<0)return JS_ThrowTypeError(ctx,"Invalid socket control");
  const char *operation=JS_ToCString(ctx,argv[1]);if(!operation)return JS_EXCEPTION;
  NiSock *s=ni_sock_find(id);
  if(!s||s->done||!s->sock){JS_FreeCString(ctx,operation);return JS_UNDEFINED;}
  if(!strcmp(operation,"read")){
    ScrNetSocket *owned=JS_ToBool(ctx,argv[2])?scr_net_sock_resume(s->sock):scr_net_sock_pause(s->sock);scr_net_sock_release(owned);
  }else if(!strcmp(operation,"noDelay")){
    scr_net_sock_release(scr_net_sock_set_nodelay(s->sock,JS_ToBool(ctx,argv[2])));
  }else if(!strcmp(operation,"timeout")){
    double milliseconds;if(JS_ToFloat64(ctx,&milliseconds,argv[2])<0){JS_FreeCString(ctx,operation);return JS_EXCEPTION;}
    scr_net_sock_set_timeout(s->sock,milliseconds);
  }else{JS_FreeCString(ctx,operation);return JS_ThrowTypeError(ctx,"Unknown socket control");}
  JS_FreeCString(ctx,operation);return JS_UNDEFINED;
}

static JSValue ni_host_sock_destroy(JSContext *ctx, JSValueConst this_val, int argc,
                                    JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiSock *s = ni_sock_find(id);
  if (s == NULL || s->done) return JS_UNDEFINED;
  if (s->sock) scr_net_sock_destroy(s->sock);
  ni_sock_settle(s);
  return JS_UNDEFINED;
}

static JSValue ni_host_server_close(JSContext *ctx, JSValueConst this_val, int argc,
                                    JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  NiSrv *t = ni_srv_find(id);
  if (t != NULL&&t->srv) {scr_http_server_close_idle(t->srv,true);scr_net_server_close(t->srv,NULL);}
  return JS_UNDEFINED;
}

static JSValue ni_host_server_connections_close(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;int32_t id;if(argc<1||JS_ToInt32(ctx,&id,argv[0])<0)return JS_EXCEPTION;
  for(NiSock *s=ni_socks;s;s=s->next)if(s->srv_id==id&&!s->done&&!s->upgraded&&s->sock)scr_net_sock_destroy(s->sock);
  return JS_UNDEFINED;
}
static JSValue ni_host_sock_tls_info(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;int32_t id;if(argc<1||JS_ToInt32(ctx,&id,argv[0])<0)return JS_EXCEPTION;NiSock *s=ni_sock_find(id);return s&&!s->done&&s->sock?dsh_tls_http_info(ctx,s->sock):JS_NULL;
}
/* ── attach / teardown (registered with the island) ──────────────────── */
extern size_t scr_http_max_header_size(void);
static JSValue ni_host_max_header_size(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;(void)argv;return JS_NewInt64(ctx,(int64_t)scr_http_max_header_size());
}

static void ni_attach(void *jsctx, void *host_obj) {
  JSContext *ctx = (JSContext *)jsctx;
  JSValueConst host = *(JSValueConst *)host_obj;
  JS_SetPropertyStr(ctx,host,"httpMaxHeaderSize",JS_NewCFunction(ctx,ni_host_max_header_size,"httpMaxHeaderSize",0));
  JS_SetPropertyStr(ctx, host, "httpStart", JS_NewCFunction(ctx, ni_host_start, "httpStart", 9));
  JS_SetPropertyStr(ctx, host, "httpWrite", JS_NewCFunction(ctx, ni_host_write, "httpWrite", 3));
  JS_SetPropertyStr(ctx, host, "httpEnd", JS_NewCFunction(ctx, ni_host_end, "httpEnd", 3));
  JS_SetPropertyStr(ctx,host,"httpPending",JS_NewCFunction(ctx,ni_host_pending,"httpPending",1));
  JS_SetPropertyStr(ctx,host,"httpResponseRead",JS_NewCFunction(ctx,ni_host_response_read,"httpResponseRead",2));
  JS_SetPropertyStr(ctx, host, "httpDestroy", JS_NewCFunction(ctx, ni_host_destroy, "httpDestroy", 1));
  JS_SetPropertyStr(ctx, host, "httpSetTimeout", JS_NewCFunction(ctx, ni_host_set_timeout, "httpSetTimeout", 2));
  JS_SetPropertyStr(ctx, host, "httpListen", JS_NewCFunction(ctx, ni_host_listen, "httpListen", 4));
  JS_SetPropertyStr(ctx, host, "httpResWriteHead", JS_NewCFunction(ctx, ni_host_res_write_head, "httpResWriteHead", 3));
  JS_SetPropertyStr(ctx, host, "httpResWrite", JS_NewCFunction(ctx, ni_host_res_write, "httpResWrite", 2));
  JS_SetPropertyStr(ctx, host, "httpResEnd", JS_NewCFunction(ctx, ni_host_res_end, "httpResEnd", 2));
  JS_SetPropertyStr(ctx, host, "httpResDestroy", JS_NewCFunction(ctx, ni_host_res_destroy, "httpResDestroy", 1));
  JS_SetPropertyStr(ctx,host,"httpServerCloseAllConnections",JS_NewCFunction(ctx,ni_host_server_connections_close,"httpServerCloseAllConnections",1));
  JS_SetPropertyStr(ctx,host,"sockTLSInfo",JS_NewCFunction(ctx,ni_host_sock_tls_info,"sockTLSInfo",1));
  JS_SetPropertyStr(ctx, host, "httpServerClose", JS_NewCFunction(ctx, ni_host_server_close, "httpServerClose", 1));
  JS_SetPropertyStr(ctx, host, "sockInfo", JS_NewCFunction(ctx, ni_host_sock_info, "sockInfo", 1));
  JS_SetPropertyStr(ctx, host, "sockWrite", JS_NewCFunction(ctx, ni_host_sock_write, "sockWrite", 3));
  JS_SetPropertyStr(ctx, host, "sockEnd", JS_NewCFunction(ctx, ni_host_sock_end, "sockEnd", 2));
  JS_SetPropertyStr(ctx, host, "sockDestroy", JS_NewCFunction(ctx, ni_host_sock_destroy, "sockDestroy", 1));
  JS_SetPropertyStr(ctx, host, "sockControl", JS_NewCFunction(ctx, ni_host_sock_control, "sockControl", 3));
  JSValue factory=JS_Eval(ctx,dsh_upgrade_socket_script,dsh_upgrade_socket_script_end-dsh_upgrade_socket_script,"<upgrade-socket>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory)){scr_island_bridge_exception();return;}
  JS_SetPropertyStr(ctx,host,"upgradeSocketFactory",factory);
}

/* Exchanges still live at engine teardown free their engine values FIRST
 * so the island's counting allocator returns to zero (the net/http exit
 * cleanups — atexit LIFO, registered later so run earlier — have already
 * dropped the listener closures). */
static void ni_teardown(void) {
  while (ni_socks) ni_sock_settle(ni_socks);
  while (ni_exch) ni_exch_settle(ni_exch);
  while (ni_srvs) ni_srv_settle(ni_srvs);
  while (ni_live) ni_settle(ni_live);
}

void scr_net_island_install(void) {
  static SCR_TL bool installed = false;
  if (installed) return;
  installed = true;
  /* the loop hooks, exactly the fetch unit's reasoning: a graph whose
   * only socket user is the island's http client must still pump */
  scr_net_install();
  scr_island_set_netmod(&ni_attach, &ni_teardown);
}

#endif /* SCR_DYNAMIC */

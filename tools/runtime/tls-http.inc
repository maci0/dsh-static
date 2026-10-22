/* Real fd BIOs for the existing HTTP parser; SSL_CTX and identity rules are shared with node:tls. */
#include <errno.h>
#include "scr_runtime.h"
extern JSValue dsh_async_context_call(JSContext *,JSValueConst,JSValueConst,JSValueConst,int,JSValueConst *);
extern void scr_island_host_enter(void),scr_island_bridge_exception(void);
typedef struct TLSHTTP {
  SSL *ssl;
  TLSALPN alpn;
  ScrNetSocket *socket;
  JSContext *ctx;
  JSValue verify,frame;
  void *owner;
  void (*on_error)(void *,JSValueConst);
  void (*release)(void *);
  void (*on_ready)(void *);
  bool bound,failed,reject;
  size_t retry_length;
  struct TLSHTTP *next;
} TLSHTTP;
static _Thread_local TLSHTTP *http_transports;
static void tls_http_values(TLSHTTP *t){if(!t->ctx)return;JS_FreeValue(t->ctx,t->verify);JS_FreeValue(t->ctx,t->frame);t->verify=t->frame=JS_UNDEFINED;t->ctx=NULL;}
void dsh_tls_http_free(void *opaque){
  TLSHTTP *t=opaque;if(!t)return;TLSHTTP **at=&http_transports;while(*at&&*at!=t)at=&(*at)->next;if(*at)*at=t->next;
  tls_http_values(t);SSL_free(t->ssl);free(t->alpn.data);if(t->release)t->release(t->owner);free(t);
}
static void tls_http_fail(TLSHTTP *t,JSValue error){
  if(t->failed){if(t->ctx)JS_FreeValue(t->ctx,error);return;}t->failed=true;
  if(!t->ctx){scr_net_sock_transport_error(t->socket,NULL);return;}
  if(JS_IsException(error)||JS_HasException(t->ctx)){scr_island_bridge_exception();scr_net_sock_transport_error(t->socket,NULL);return;}
  if(t->on_error)t->on_error(t->owner,error);
  JSValue value=JS_GetPropertyStr(t->ctx,error,"message");const char *message=JS_IsException(value)?NULL:JS_ToCString(t->ctx,value);
  if(!message&&JS_HasException(t->ctx)){scr_island_bridge_exception();scr_net_sock_transport_error(t->socket,NULL);}
  else scr_net_sock_transport_error(t->socket,message?message:"HTTPS TLS failure");
  if(message)JS_FreeCString(t->ctx,message);JS_FreeValue(t->ctx,value);JS_FreeValue(t->ctx,error);
}
static JSValue tls_http_ssl_error(TLSHTTP *t){if(!t->ctx)return JS_UNDEFINED;scr_island_host_enter();return openssl_error(t->ctx,t->ssl);}
static int tls_http_handshake(void *opaque){
  TLSHTTP *t=opaque;if(t->failed||!t->ctx){if(t->socket)scr_net_sock_transport_error(t->socket,NULL);return -1;}
  scr_island_host_enter();
  if(!t->bound){if(!SSL_set_fd(t->ssl,scr_net_sock_fd(t->socket))){tls_http_fail(t,tls_http_ssl_error(t));return -1;}t->bound=true;}
  ERR_clear_error();int result=SSL_do_handshake(t->ssl);
  if(result<=0){int error=SSL_get_error(t->ssl,result);if(error==SSL_ERROR_WANT_READ)return 0;if(error==SSL_ERROR_WANT_WRITE){scr_net_sock_transport_want_write(t->socket);return 0;}tls_http_fail(t,tls_http_ssl_error(t));return -1;}
  long verification=SSL_get_verify_result(t->ssl);JSValue args[2]={verification==X509_V_OK?JS_NULL:error_value(t->ctx,verify_code(verification),X509_verify_cert_error_string(verification)),JS_UNDEFINED};
  X509 *peer=SSL_get1_peer_certificate(t->ssl);args[1]=certificate(t->ctx,peer);X509_free(peer);
  scr_island_host_enter();JSValue decision=JS_HasException(t->ctx)?JS_EXCEPTION:dsh_async_context_call(t->ctx,t->frame,t->verify,JS_UNDEFINED,2,args);
  JS_FreeValue(t->ctx,args[0]);JS_FreeValue(t->ctx,args[1]);
  if(JS_IsException(decision)||JS_HasException(t->ctx)){tls_http_fail(t,decision);return -1;}
  if(!JS_IsNull(decision)&&!JS_IsUndefined(decision)){if(t->reject){tls_http_fail(t,decision);return -1;}JS_FreeValue(t->ctx,decision);}
  JS_FreeValue(t->ctx,t->verify);JS_FreeValue(t->ctx,t->frame);t->verify=t->frame=JS_UNDEFINED;return 1;
}
static ssize_t tls_http_read(void *opaque,char *buffer,size_t length){
  TLSHTTP *t=opaque;if(!t->ssl){errno=ECONNRESET;return -1;}ERR_clear_error();size_t count=0;int result=SSL_read_ex(t->ssl,buffer,length,&count);
  if(result>0)return (ssize_t)count;int error=SSL_get_error(t->ssl,result);
  if(error==SSL_ERROR_ZERO_RETURN)return 0;
  if(error==SSL_ERROR_WANT_READ||error==SSL_ERROR_WANT_WRITE){if(error==SSL_ERROR_WANT_WRITE)scr_net_sock_transport_want_write(t->socket);errno=EAGAIN;return -1;}
  /* Node delivers an actual TCP EOF to HTTP framing, which rejects incomplete bodies. */
  if(error==SSL_ERROR_SSL&&ERR_GET_REASON(ERR_peek_last_error())==SSL_R_UNEXPECTED_EOF_WHILE_READING){ERR_clear_error();return 0;}
  /* Keep the original TLS error instead of collapsing it to a fake successful EOF. */
  if(t->ctx)tls_http_fail(t,tls_http_ssl_error(t));errno=ECONNRESET;return -1;
}
static ssize_t tls_http_write(void *opaque,const char *buffer,size_t length){
  TLSHTTP *t=opaque;if(!t->ssl){errno=EPIPE;return -1;}ERR_clear_error();size_t n=t->retry_length?t->retry_length:length>16384?16384:length,count=0;
  int result=SSL_write_ex(t->ssl,buffer,n,&count);if(result>0){t->retry_length=0;return (ssize_t)count;}
  int error=SSL_get_error(t->ssl,result);if(error==SSL_ERROR_WANT_READ||error==SSL_ERROR_WANT_WRITE){t->retry_length=n;if(error==SSL_ERROR_WANT_WRITE)scr_net_sock_transport_want_write(t->socket);errno=EAGAIN;return -1;}
  if(t->ctx)tls_http_fail(t,tls_http_ssl_error(t));errno=EPIPE;return -1;
}
static bool tls_http_pending(void *opaque){TLSHTTP *t=opaque;return t->ssl&&SSL_pending(t->ssl)>0;}
static int tls_http_shutdown(void *opaque){
  TLSHTTP *t=opaque;if(!t->ssl)return -1;ERR_clear_error();int result=SSL_shutdown(t->ssl);if(result>=0)return 1;int error=SSL_get_error(t->ssl,result);
  if(error==SSL_ERROR_WANT_WRITE){scr_net_sock_transport_want_write(t->socket);return 0;}
  if(error==SSL_ERROR_WANT_READ)return (SSL_get_shutdown(t->ssl)&SSL_SENT_SHUTDOWN)?1:0;
  if(t->ctx)tls_http_fail(t,tls_http_ssl_error(t));return -1;
}
static void tls_http_established(void *opaque){TLSHTTP *t=opaque;if(t->on_ready)t->on_ready(t->owner);}
static const ScrNetTransportOps HTTPS_OPS={.xread=tls_http_read,.xwrite=tls_http_write,.handshake=tls_http_handshake,.on_established=tls_http_established,.pending=tls_http_pending,.shutdown_write=tls_http_shutdown,.free=dsh_tls_http_free};
JSValue dsh_tls_http_info(JSContext *ctx,ScrNetSocket *socket){TLSHTTP *t=scr_net_sock_transport_ctx_for(socket,&HTTPS_OPS);return t&&t->ssl?ssl_info(ctx,t->ssl):JS_NULL;}
void dsh_tls_http_on_ready(void *opaque,void(*callback)(void *)){((TLSHTTP *)opaque)->on_ready=callback;}
void dsh_tls_http_wrap(ScrNetSocket *socket,void *opaque){TLSHTTP *t=opaque;t->socket=socket;scr_net_sock_set_transport(socket,&HTTPS_OPS,t);}
void *dsh_tls_http_create(JSContext *ctx,JSValueConst options,void *owner,void(*on_error)(void *,JSValueConst),void(*release)(void *)){
  TLSHTTP *t=calloc(1,sizeof *t);if(!t){release(owner);JS_ThrowOutOfMemory(ctx);return NULL;}
  t->owner=owner;t->on_error=on_error;t->release=release;t->ctx=ctx;t->verify=t->frame=JS_UNDEFINED;
  JSValue value=JS_GetPropertyStr(ctx,options,"context");TLSContext *context=get_context(ctx,value);if(context)t->ssl=SSL_new(context->ctx);JS_FreeValue(ctx,value);
  if(t->ssl){
    value=JS_GetPropertyStr(ctx,options,"server");bool server=JS_ToBool(ctx,value);JS_FreeValue(ctx,value);
    value=JS_GetPropertyStr(ctx,options,"requestCert");bool request=JS_ToBool(ctx,value);JS_FreeValue(ctx,value);
    value=JS_GetPropertyStr(ctx,options,"rejectUnauthorized");t->reject=JS_ToBool(ctx,value);JS_FreeValue(ctx,value);
    if(server)SSL_set_accept_state(t->ssl);else SSL_set_connect_state(t->ssl);
    SSL_set_verify(t->ssl,!server||request?SSL_VERIFY_PEER|(server&&t->reject?SSL_VERIFY_FAIL_IF_NO_PEER_CERT:0):SSL_VERIFY_NONE,allow_verify);SSL_set_mode(t->ssl,SSL_MODE_ENABLE_PARTIAL_WRITE|SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    t->verify=JS_GetPropertyStr(ctx,options,"verify");t->frame=JS_GetAsyncContext(JS_GetRuntime(ctx));
    if(!server){value=JS_GetPropertyStr(ctx,options,"servername");size_t length=0;const char *name=JS_ToCStringLen(ctx,&length,value);
    if(name){if(memchr(name,0,length)){JS_ThrowTypeError(ctx,"NUL in TLS servername");}else if(length&&!SSL_set_tlsext_host_name(t->ssl,name))JS_Throw(ctx,openssl_error(ctx,t->ssl));JS_FreeCString(ctx,name);}JS_FreeValue(ctx,value);}
    value=JS_GetPropertyStr(ctx,options,"alpn");size_t n=0;uint8_t *protocols=JS_GetUint8Array(ctx,&n,value);
    if(protocols||!JS_HasException(ctx)){
      if(n>UINT_MAX)JS_ThrowRangeError(ctx,"ALPN list is too large");
      else if(server){if(n){t->alpn.data=malloc(n);if(!t->alpn.data)JS_ThrowOutOfMemory(ctx);else{memcpy(t->alpn.data,protocols,n);t->alpn.length=n;}}SSL_set_app_data(t->ssl,&t->alpn);SSL_CTX_set_alpn_select_cb(context->ctx,select_alpn,NULL);}
      else if(SSL_set_alpn_protos(t->ssl,protocols,(unsigned int)n)!=0)JS_Throw(ctx,openssl_error(ctx,t->ssl));
    }JS_FreeValue(ctx,value);
  }
  if(!t->ssl||!JS_IsFunction(ctx,t->verify)||JS_HasException(ctx)){
    if(!JS_HasException(ctx))JS_Throw(ctx,openssl_error(ctx,t->ssl));dsh_tls_http_free(t);return NULL;
  }
  t->next=http_transports;http_transports=t;return t;
}
static void tls_http_teardown(void){for(TLSHTTP *t=http_transports;t;t=t->next){tls_http_values(t);if(t->socket)scr_net_sock_transport_error(t->socket,NULL);SSL_free(t->ssl);t->ssl=NULL;}}

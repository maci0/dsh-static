/* Real stream handles; lifecycle/error semantics follow Node 26.12 net.js and libuv 1.53. */
#include <limits.h>
#include <errno.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <uv.h>
#include "quickjs.h"
extern uv_loop_t *dsh_uv_loop(void);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern JSValue dsh_async_context_call(JSContext *,JSValueConst,JSValueConst,JSValueConst,int,JSValueConst *);
extern void scr_island_bridge_exception(void),scr_island_host_enter(void);
extern bool scr_exc_pending(void);
extern const char dsh_socket_script[],dsh_socket_script_end[];
typedef struct Net Net;
typedef struct Transport Transport;
typedef struct NetWrite NetWrite;
typedef struct NetEnd NetEnd;
struct Transport {
  union {uv_tcp_t tcp;uv_pipe_t pipe;uv_tty_t tty;} handle;
  uv_connect_t connect;
  Net *owner;
  Transport *next;
  int generation;
  bool pipe,tty;
};
struct NetWrite {uv_write_t request;Net *owner;JSValue callback;char *bytes;size_t size;size_t offset;bool submitted;};
struct NetEnd {uv_shutdown_t request;Net *owner;JSValue callback;bool submitted;};
struct Net {
  int refs,handles;
  bool object_live,listed,stopping,server,connecting,connect_pending,connected,closing,closed;
  bool read_wanted,read_ended,write_ended,referenced,timer_initialized,timer_active;
  JSRuntime *runtime;
  JSValue self,root,callback,frame,timer_frame;
  uint64_t bytes_read,bytes_written,timeout;
  uv_timer_t timer;
  Transport *transports,*current;
  NetWrite *write;
  NetEnd *end;
  Net *next;
};
static _Thread_local JSContext *context;
static _Thread_local bool stopping;
static _Thread_local JSClassID resource_class;
static _Thread_local Net *resources;
static int net_close(Net *,bool);
static void net_check_close(Net *),net_refresh(Net *),net_start_read(Net *);
static void net_release(Net *s){if(--s->refs==0)free(s);}
static void net_retain(Net *s){s->refs++;}
static void net_free_value(Net *s,JSValue *value){JSValue old=*value;*value=JS_UNDEFINED;if(!JS_IsUndefined(old))JS_FreeValueRT(s->runtime,old);}
static JSValue net_error(JSContext *ctx,int status,const char *operation){
  JSValue error=JS_NewError(ctx);if(JS_IsException(error))return error;
  const char *code=uv_err_name(status);char message[192];snprintf(message,sizeof message,"%s %s",operation,code);
  JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,message));JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,code));
  JS_SetPropertyStr(ctx,error,"errno",JS_NewInt32(ctx,status));JS_SetPropertyStr(ctx,error,"syscall",JS_NewString(ctx,operation));
  if(JS_HasException(ctx)){JS_FreeValue(ctx,error);return JS_EXCEPTION;}return error;
}
static JSValue net_coded(JSContext *ctx,const char *code,const char *message){
  JSValue value=JS_NewError(ctx);if(JS_IsException(value))return value;
  JS_SetPropertyStr(ctx,value,"code",JS_NewString(ctx,code));JS_SetPropertyStr(ctx,value,"message",JS_NewString(ctx,message));
  if(JS_HasException(ctx)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}return value;
}
static void net_root(Net *s){if(s->object_live&&JS_IsUndefined(s->root))s->root=JS_DupValue(context,s->self);}
static void net_unroot_if_idle(Net *s){
  if(!s->connected&&!s->connect_pending&&!s->timer_active&&!(s->closing&&s->handles))net_free_value(s,&s->root);
}
static void net_emit_frame(Net *s,JSValueConst frame,const char *name,JSValue first,JSValue second){
  if(!stopping&&!s->stopping&&context&&s->object_live&&!scr_exc_pending()&&JS_IsFunction(context,s->callback)){
    scr_island_host_enter();JSValue fn=JS_DupValue(context,s->callback),saved=JS_DupValue(context,frame);
    JSValue args[]={JS_NewString(context,name),first,second};
    if(JS_HasException(context))scr_island_bridge_exception();
    else{JSValue result=dsh_async_context_call(context,saved,fn,JS_UNDEFINED,3,args);if(JS_IsException(result))scr_island_bridge_exception();JS_FreeValue(context,result);}
    JS_FreeValue(context,args[0]);JS_FreeValue(context,fn);JS_FreeValue(context,saved);
  }
  JS_FreeValueRT(s->runtime,first);JS_FreeValueRT(s->runtime,second);
}
static void net_emit(Net *s,const char *name,JSValue first,JSValue second){net_emit_frame(s,s->frame,name,first,second);}
static void net_complete(Net *s,JSValue *slot,int status,const char *operation){
  JSValue callback=*slot;*slot=JS_UNDEFINED;
  if(!stopping&&!s->stopping&&context&&s->object_live&&!scr_exc_pending()&&JS_IsFunction(context,callback)){
    JSValue error=status<0?net_error(context,status,operation):JS_NULL;
    if(JS_IsException(error)||JS_HasException(context))scr_island_bridge_exception();
    else{scr_island_host_enter();JSValue value=JS_Call(context,callback,JS_UNDEFINED,1,&error);if(JS_IsException(value))scr_island_bridge_exception();JS_FreeValue(context,value);}
    JS_FreeValue(context,error);
  }
  if(!JS_IsUndefined(callback))JS_FreeValueRT(s->runtime,callback);
}
static uv_stream_t *net_stream(Transport *t){return t?(uv_stream_t *)&t->handle:NULL;}
static void net_remove(Net *s){
  if(!s->listed)return;
  Net **at=&resources;while(*at&&*at!=s)at=&(*at)->next;if(*at)*at=s->next;s->listed=false;
}
static void net_clear_js(Net *s){
  net_free_value(s,&s->callback);net_free_value(s,&s->frame);net_free_value(s,&s->timer_frame);
  if(s->write)net_free_value(s,&s->write->callback);if(s->end)net_free_value(s,&s->end->callback);
}
static void net_finalizer(JSRuntime *rt,JSValue value){
  (void)rt;Net *s=JS_GetOpaque(value,resource_class);if(!s)return;
  s->object_live=false;s->stopping=true;net_remove(s);net_clear_js(s);net_close(s,false);net_release(s);
}
static void net_mark(JSRuntime *rt,JSValueConst value,JS_MarkFunc *mark){
  Net *s=JS_GetOpaque(value,resource_class);if(!s)return;
  JS_MarkValue(rt,s->callback,mark);JS_MarkValue(rt,s->frame,mark);JS_MarkValue(rt,s->timer_frame,mark);
  if(s->write)JS_MarkValue(rt,s->write->callback,mark);if(s->end)JS_MarkValue(rt,s->end->callback,mark);
  /* root is external ownership by active I/O, not an edge owned by the JS object. */
}
static JSValue net_new(JSContext *ctx,JSValueConst callback,bool server){
  Net *s=calloc(1,sizeof *s);if(!s)return JS_ThrowOutOfMemory(ctx);
  s->refs=1;s->runtime=JS_GetRuntime(ctx);s->server=server;s->read_wanted=true;s->referenced=true;
  s->root=s->timer_frame=JS_UNDEFINED;s->callback=JS_DupValue(ctx,callback);s->frame=JS_GetAsyncContext(s->runtime);
  JSValue object=JS_NewObjectClass(ctx,resource_class);
  if(JS_IsException(object)){net_clear_js(s);free(s);return object;}
  s->self=object;s->object_live=true;s->listed=true;s->next=resources;resources=s;JS_SetOpaque(object,s);return object;
}
static Net *net_arg(JSContext *ctx,int argc,JSValueConst *argv){if(!argc){JS_ThrowTypeError(ctx,"Missing socket resource");return NULL;}return JS_GetOpaque2(ctx,argv[0],resource_class);}
static void net_check_close(Net *s){
  if(!s->closing||s->handles||s->closed)return;
  s->closed=true;s->connecting=s->connect_pending=s->connected=s->timer_active=false;
  net_emit(s,"close",JS_UNDEFINED,JS_UNDEFINED);net_clear_js(s);net_unroot_if_idle(s);
}
static void net_transport_closed(uv_handle_t *handle){
  Transport *t=handle->data;Net *s=t->owner;Transport **at=&s->transports;
  while(*at&&*at!=t)at=&(*at)->next;if(*at)*at=t->next;if(s->current==t)s->current=NULL;
  s->handles--;free(t);net_check_close(s);net_release(s);
}
static void net_timer_closed(uv_handle_t *handle){Net *s=handle->data;s->timer_initialized=false;s->handles--;net_check_close(s);net_release(s);}
static Transport *net_transport(Net *s,bool pipe,int *error){
  Transport *t=calloc(1,sizeof *t);if(!t){*error=UV_ENOMEM;return NULL;}
  *error=pipe?uv_pipe_init(dsh_uv_loop(),&t->handle.pipe,0):uv_tcp_init(dsh_uv_loop(),&t->handle.tcp);
  if(*error<0){free(t);return NULL;}
  t->owner=s;t->pipe=pipe;t->handle.tcp.data=t;t->connect.data=t;t->next=s->transports;s->transports=t;s->current=t;
  s->handles++;net_retain(s);if(!s->referenced)uv_unref((uv_handle_t *)&t->handle);return t;
}
static int net_close(Net *s,bool reset){
  if(s->closing)return 0;
  int reset_error=0;
  s->closing=true;s->connected=s->connecting=s->connect_pending=s->timer_active=false;
  if(s->write&&!s->write->submitted){NetWrite *w=s->write;s->write=NULL;net_complete(s,&w->callback,UV_ECANCELED,"write");free(w->bytes);free(w);}
  if(s->end&&!s->end->submitted){NetEnd *end=s->end;s->end=NULL;net_complete(s,&end->callback,UV_ECANCELED,"shutdown");free(end);}
  for(Transport *t=s->transports;t;t=t->next)if(!uv_is_closing((uv_handle_t *)&t->handle)){
    int error=reset&&t==s->current&&!t->pipe&&!t->tty?uv_tcp_close_reset(&t->handle.tcp,net_transport_closed):UV_EINVAL;
    if(error<0){if(reset&&t==s->current)reset_error=error;uv_close((uv_handle_t *)&t->handle,net_transport_closed);}
  }
  if(s->timer_initialized&&!uv_is_closing((uv_handle_t *)&s->timer))uv_close((uv_handle_t *)&s->timer,net_timer_closed);
  if(s->handles)net_root(s);net_check_close(s);return reset_error;
}
static void net_alloc(uv_handle_t *handle,size_t suggested,uv_buf_t *buffer){(void)handle;buffer->len=suggested;buffer->base=malloc(suggested);if(!buffer->base)buffer->len=0;}
static void net_maybe_finish(Net *s){if(s->read_ended&&s->write_ended&&!s->closing)net_close(s,false);}
static void net_read(uv_stream_t *stream,ssize_t count,const uv_buf_t *buffer){
  Transport *t=stream->data;Net *s=t->owner;
  if(t==s->current&&!s->closing&&!s->stopping&&!stopping){
    if(count>0){s->bytes_read+=(uint64_t)count;net_refresh(s);net_emit(s,"data",JS_NewUint8ArrayCopy(context,(uint8_t *)buffer->base,(size_t)count),JS_UNDEFINED);}
    else if(count==UV_EOF){s->read_ended=true;uv_read_stop(stream);net_emit(s,"end",JS_UNDEFINED,JS_UNDEFINED);net_maybe_finish(s);}
    else if(count<0){uv_read_stop(stream);net_emit(s,"error",net_error(context,(int)count,"read"),JS_UNDEFINED);}
  }
  free(buffer->base);
}
static void net_start_read(Net *s){
  if(s->connected&&s->current&&s->read_wanted&&!s->read_ended&&!s->closing){
    int error=uv_read_start(net_stream(s->current),net_alloc,net_read);
    if(error<0&&error!=UV_EALREADY)net_emit(s,"error",net_error(context,error,"read"),JS_UNDEFINED);
  }
}
static void net_timeout(uv_timer_t *timer){Net *s=timer->data;s->timer_active=false;net_emit_frame(s,s->timer_frame,"timeout",JS_UNDEFINED,JS_UNDEFINED);net_unroot_if_idle(s);}
static void net_refresh(Net *s){if(s->timeout&&s->timer_initialized&&!s->closing){s->timer_active=true;uv_timer_start(&s->timer,net_timeout,s->timeout,0);net_root(s);}}
static void net_write_done(uv_write_t *request,int status){
  NetWrite *w=request->data;Net *s=w->owner;if(s->write==w)s->write=NULL;
  net_complete(s,&w->callback,status,"write");free(w->bytes);free(w);
}
static int net_submit_write(Net *s){
  NetWrite *w=s->write;if(!w||w->submitted)return 0;
  uv_buf_t buffer=uv_buf_init(w->bytes,(unsigned int)w->size);
  int sent=w->size?uv_try_write(net_stream(s->current),&buffer,1):0;
  if(sent<0&&sent!=UV_EAGAIN&&sent!=UV_ENOSYS)return sent;
  if(sent>0){w->offset=(size_t)sent;s->bytes_written+=w->offset;net_refresh(s);}
  if(w->offset==w->size){s->write=NULL;net_complete(s,&w->callback,0,"write");free(w->bytes);free(w);return 0;}
  buffer=uv_buf_init(w->bytes+w->offset,(unsigned int)(w->size-w->offset));w->request.data=w;
  int error=uv_write(&w->request,net_stream(s->current),&buffer,1,net_write_done);
  if(error==0){w->submitted=true;s->bytes_written+=w->size-w->offset;net_refresh(s);}return error;
}
static void net_end_done(uv_shutdown_t *request,int status){
  NetEnd *end=request->data;Net *s=end->owner;if(s->end==end)s->end=NULL;
  if(status>=0)s->write_ended=true;net_complete(s,&end->callback,status,"shutdown");free(end);net_maybe_finish(s);
}
static int net_submit_end(Net *s){NetEnd *end=s->end;if(!end||end->submitted)return 0;end->request.data=end;int status=uv_shutdown(&end->request,net_stream(s->current),net_end_done);if(status==0)end->submitted=true;return status;}
static void net_connected(uv_connect_t *request,int status){
  Transport *t=request->data;Net *s=t->owner;if(t!=s->current||s->closing||s->stopping||stopping)return;
  s->connect_pending=false;
  if(status==0){s->connected=true;s->connecting=false;net_refresh(s);}
  net_emit(s,"connect",status<0?net_error(context,status,"connect"):JS_NULL,JS_NewInt32(context,t->generation));
  if(status==0&&!s->closing){
    net_start_read(s);
    int error=net_submit_write(s);if(error<0&&s->write){NetWrite *w=s->write;s->write=NULL;net_complete(s,&w->callback,error,"write");free(w->bytes);free(w);}
    if(!s->closing){error=net_submit_end(s);if(error<0&&s->end){NetEnd *end=s->end;s->end=NULL;net_complete(s,&end->callback,error,"shutdown");free(end);}}
  }
  net_unroot_if_idle(s);
}
static bool net_int(JSContext *ctx,JSValueConst value,int minimum,int maximum,int *output){
  double number;if(!JS_IsNumber(value)||JS_ToFloat64(ctx,&number,value)<0){JS_ThrowTypeError(ctx,"Native socket integer required");return false;}
  if(!isfinite(number)||trunc(number)!=number||number<minimum||number>maximum){JS_ThrowRangeError(ctx,"Invalid native socket integer");return false;}*output=(int)number;return true;
}
static bool net_string(JSContext *ctx,JSValueConst value,char **output){
  if(!JS_IsString(value)){JS_ThrowTypeError(ctx,"Native socket address must be a string");return false;}
  size_t length;const char *text=JS_ToCStringLen(ctx,&length,value);if(!text)return false;
  if(memchr(text,0,length)){JS_FreeCString(ctx,text);JS_ThrowTypeError(ctx,"NUL in IP address");return false;}
  *output=malloc(length+1);if(!*output){JS_FreeCString(ctx,text);JS_ThrowOutOfMemory(ctx);return false;}
  memcpy(*output,text,length+1);JS_FreeCString(ctx,text);return true;
}
static int net_address(const char *text,int port,struct sockaddr_storage *storage){
  memset(storage,0,sizeof *storage);
  return strchr(text,':')?uv_ip6_addr(text,port,(struct sockaddr_in6 *)storage):uv_ip4_addr(text,port,(struct sockaddr_in *)storage);
}
static JSValue create_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){(void)self;if(argc<2||!JS_IsFunction(ctx,argv[0]))return JS_ThrowTypeError(ctx,"Socket callback required");return net_new(ctx,argv[0],JS_ToBool(ctx,argv[1]));}
static JSValue prepare_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(s->server||s->closing)return JS_ThrowTypeError(ctx,"Socket cannot connect");
  s->connecting=true;net_free_value(s,&s->frame);s->frame=JS_GetAsyncContext(s->runtime);return JS_UNDEFINED;
}
static JSValue connect_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<6||s->server||s->closing)return JS_ThrowTypeError(ctx,"Invalid socket connect");
  int port,local_port,generation;if(!net_int(ctx,argv[2],0,65535,&port)||!net_int(ctx,argv[4],0,65535,&local_port)||!net_int(ctx,argv[5],0,INT_MAX,&generation))return JS_EXCEPTION;
  bool pipe=JS_GetTypedArrayType(argv[1])>=0;int error=0;
  if(s->current&&!uv_is_closing((uv_handle_t *)&s->current->handle))uv_close((uv_handle_t *)&s->current->handle,net_transport_closed);
  Transport *t=net_transport(s,pipe,&error);if(!t)return net_error(ctx,error,"connect");t->generation=generation;s->connecting=true;net_root(s);
  if(pipe){
    size_t length;uint8_t *name=JS_GetUint8Array(ctx,&length,argv[1]);if(!name&&JS_HasException(ctx))return JS_EXCEPTION;
    error=uv_pipe_connect2(&t->connect,&t->handle.pipe,(char *)name,length,UV_PIPE_NO_TRUNCATE,net_connected);
  }else{
    char *address=NULL,*local=NULL;if(!net_string(ctx,argv[1],&address))return JS_EXCEPTION;
    struct sockaddr_storage remote,bound;error=net_address(address,port,&remote);
    if(!JS_IsNull(argv[3])){if(!net_string(ctx,argv[3],&local)){free(address);return JS_EXCEPTION;}}
    if(error==0&&(local||local_port)){error=net_address(local?local:strchr(address,':')?"::":"0.0.0.0",local_port,&bound);if(!error)error=uv_tcp_bind(&t->handle.tcp,(struct sockaddr *)&bound,0);}
    if(!error)error=uv_tcp_connect(&t->connect,&t->handle.tcp,(struct sockaddr *)&remote,net_connected);
    free(local);free(address);
  }
  s->connect_pending=error==0;if(error<0)net_unroot_if_idle(s);
  return error<0?net_error(ctx,error,"connect"):JS_NULL;
}
static void net_accept(uv_stream_t *stream,int status){
  Transport *listener=stream->data;Net *server=listener->owner;if(server->closing||server->stopping||stopping)return;
  if(status<0){net_emit(server,"error",net_error(context,status,"accept"),JS_UNDEFINED);return;}
  JSValue object=net_new(context,JS_UNDEFINED,false);if(JS_IsException(object)){scr_island_bridge_exception();return;}
  Net *socket=JS_GetOpaque(object,resource_class);int error;Transport *accepted=net_transport(socket,listener->pipe,&error);
  if(accepted){error=uv_accept(stream,net_stream(accepted));if(!error){socket->connected=true;net_root(socket);net_emit(server,"connection",JS_DupValue(context,object),JS_UNDEFINED);}}
  if(error){net_close(socket,false);net_emit(server,"error",net_error(context,error,"accept"),JS_UNDEFINED);}
  JS_FreeValue(context,object);
}
static JSValue listen_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<6||!s->server||s->current||s->closing)return JS_ThrowTypeError(ctx,"Invalid socket listen");
  int port,backlog,flags,fd;
  if(!net_int(ctx,argv[2],0,65535,&port)||!net_int(ctx,argv[3],1,INT_MAX,&backlog)||!net_int(ctx,argv[4],0,3,&flags)||!net_int(ctx,argv[5],-1,INT_MAX,&fd))return JS_EXCEPTION;
  bool pipe=fd>=0?uv_guess_handle(fd)==UV_NAMED_PIPE:JS_GetTypedArrayType(argv[1])>=0;int error;Transport *t=net_transport(s,pipe,&error);
  if(!t)return net_error(ctx,error,"listen");
  net_free_value(s,&s->frame);s->frame=JS_GetAsyncContext(s->runtime);
  if(fd>=0)error=pipe?uv_pipe_open(&t->handle.pipe,fd):uv_tcp_open(&t->handle.tcp,fd);
  else if(pipe){size_t length;uint8_t *name=JS_GetUint8Array(ctx,&length,argv[1]);if(!name&&JS_HasException(ctx))return JS_EXCEPTION;error=uv_pipe_bind2(&t->handle.pipe,(char *)name,length,UV_PIPE_NO_TRUNCATE);}
  else{
    char *address=NULL;if(!net_string(ctx,argv[1],&address))return JS_EXCEPTION;
    struct sockaddr_storage storage;error=net_address(*address?address:"::",port,&storage);
    if(!error)error=uv_tcp_bind(&t->handle.tcp,(struct sockaddr *)&storage,(unsigned int)flags);
    if(!*address&&(error==UV_EAFNOSUPPORT||error==UV_EADDRNOTAVAIL)){
      uv_close((uv_handle_t *)&t->handle,net_transport_closed);t=net_transport(s,false,&error);
      if(t){error=uv_ip4_addr("0.0.0.0",port,(struct sockaddr_in *)&storage);if(!error)error=uv_tcp_bind(&t->handle.tcp,(struct sockaddr *)&storage,(unsigned int)(flags&2));}
    }
    free(address);
  }
  if(!error)error=uv_listen(net_stream(t),backlog,net_accept);
  if(error)return net_error(ctx,error,"listen");s->connected=true;net_root(s);return JS_NULL;
}
static JSValue adopt_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<2||s->server||s->closing)return JS_ThrowTypeError(ctx,"Invalid socket adoption");
  if(JS_IsFunction(ctx,argv[1])){net_free_value(s,&s->callback);s->callback=JS_DupValue(ctx,argv[1]);net_free_value(s,&s->frame);s->frame=JS_GetAsyncContext(s->runtime);net_start_read(s);return JS_NULL;}
  int fd;if(!net_int(ctx,argv[1],0,INT_MAX,&fd))return JS_EXCEPTION;
  uv_handle_type type=uv_guess_handle(fd);if(type!=UV_TCP&&type!=UV_NAMED_PIPE)return net_coded(ctx,"ERR_INVALID_FD_TYPE","Unsupported socket descriptor type");
  int error;Transport *t=net_transport(s,type==UV_NAMED_PIPE,&error);if(!t)return net_error(ctx,error,"open");
  bool preserve=argc>2&&JS_ToBool(ctx,argv[2]);
  if(preserve){fd=fcntl(fd,F_DUPFD_CLOEXEC,3);if(fd<0)return net_error(ctx,uv_translate_sys_error(errno),"dup");}
  error=t->pipe?uv_pipe_open(&t->handle.pipe,fd):uv_tcp_open(&t->handle.tcp,fd);
  if(error&&preserve)close(fd);
  if(!error){s->connected=true;net_root(s);net_start_read(s);}return error<0?net_error(ctx,error,"open"):JS_NULL;
}
static JSValue descriptor_type(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;int fd;if(argc<1||!net_int(ctx,argv[0],0,INT_MAX,&fd))return JS_ThrowTypeError(ctx,"Descriptor required");
  uv_handle_type type=uv_guess_handle(fd);return JS_NewString(ctx,type==UV_TTY?"tty":type==UV_FILE?"file":type==UV_TCP||type==UV_NAMED_PIPE?"pipe":"unknown");
}
static JSValue create_tty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;int fd;if(argc<2||!JS_IsFunction(ctx,argv[1])||!net_int(ctx,argv[0],0,INT_MAX,&fd))return JS_ThrowTypeError(ctx,"TTY requires a descriptor and callback");
  JSValue object=net_new(ctx,argv[1],false);if(JS_IsException(object))return object;Net *s=JS_GetOpaque(object,resource_class);Transport *t=calloc(1,sizeof *t);
  if(!t){JS_FreeValue(ctx,object);return JS_ThrowOutOfMemory(ctx);}int error=uv_tty_init(dsh_uv_loop(),&t->handle.tty,fd,1);
  if(error){free(t);JS_FreeValue(ctx,object);return JS_Throw(ctx,net_error(ctx,error,"uv_tty_init"));}
  t->owner=s;t->tty=true;t->handle.tty.data=t;t->next=s->transports;s->transports=t;s->current=t;s->handles++;net_retain(s);s->connected=true;s->write_ended=true;s->read_wanted=false;net_root(s);return object;
}
static JSValue raw_tty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;if(argc<2||!s->current||!s->current->tty||s->closing)return JS_ThrowTypeError(ctx,"TTY stream is closed");
  int error=uv_tty_set_mode(&s->current->handle.tty,JS_ToBool(ctx,argv[1])?UV_TTY_MODE_RAW:UV_TTY_MODE_NORMAL);return error?JS_Throw(ctx,net_error(ctx,error,"uv_tty_set_mode")):JS_UNDEFINED;
}
static JSValue write_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<3||!JS_IsFunction(ctx,argv[2])||s->server)return JS_ThrowTypeError(ctx,"Invalid socket write");
  if(s->closing||(!s->connected&&!s->connecting))return net_coded(ctx,"ERR_SOCKET_CLOSED","Socket is closed");
  if(s->write)return JS_ThrowTypeError(ctx,"Socket write already pending");
  size_t length;uint8_t *bytes=JS_GetUint8Array(ctx,&length,argv[1]);if(!bytes&&JS_HasException(ctx))return JS_EXCEPTION;
  if(length>UINT_MAX)return JS_ThrowRangeError(ctx,"Socket write is too large");
  NetWrite *w=calloc(1,sizeof *w);if(!w)return JS_ThrowOutOfMemory(ctx);w->bytes=malloc(length?length:1);
  if(!w->bytes){free(w);return JS_ThrowOutOfMemory(ctx);}memcpy(w->bytes,bytes,length);w->size=length;w->owner=s;w->callback=dsh_async_context_bind(ctx,argv[2]);
  if(JS_IsException(w->callback)){free(w->bytes);free(w);return JS_EXCEPTION;}s->write=w;
  int error=s->connected?net_submit_write(s):0;
  if(error<0){s->write=NULL;net_free_value(s,&w->callback);free(w->bytes);free(w);return net_error(ctx,error,"write");}return JS_NULL;
}
static JSValue end_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<2||!JS_IsFunction(ctx,argv[1])||s->server)return JS_ThrowTypeError(ctx,"Invalid socket shutdown");
  if(s->closing)return net_coded(ctx,"ERR_SOCKET_CLOSED","Socket is closed");
  if(!s->connecting&&!s->connected)return JS_TRUE;
  if(s->end)return JS_ThrowTypeError(ctx,"Socket shutdown already pending");
  NetEnd *end=calloc(1,sizeof *end);if(!end)return JS_ThrowOutOfMemory(ctx);end->owner=s;end->callback=dsh_async_context_bind(ctx,argv[1]);
  if(JS_IsException(end->callback)){free(end);return JS_EXCEPTION;}s->end=end;int error=s->connected?net_submit_end(s):0;
  if(error<0){s->end=NULL;net_free_value(s,&end->callback);free(end);return net_error(ctx,error,"shutdown");}return JS_NULL;
}
static JSValue close_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  bool reset=argc>1&&JS_ToBool(ctx,argv[1]);if(reset&&s->current&&s->current->pipe)return net_coded(ctx,"ERR_INVALID_HANDLE_TYPE","Only TCP sockets can be reset");
  net_retain(s);int error=net_close(s,reset);net_release(s);return error<0?net_error(ctx,error,"reset"):JS_NULL;
}
static JSValue control_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  if(argc<3)return JS_ThrowTypeError(ctx,"Invalid socket control");
  char *op=NULL;if(!net_string(ctx,argv[1],&op))return JS_EXCEPTION;int error=0;
  if(!strcmp(op,"read")){s->read_wanted=JS_ToBool(ctx,argv[2]);if(!s->read_wanted&&s->current)uv_read_stop(net_stream(s->current));else net_start_read(s);}
  else if(!strcmp(op,"ref")){s->referenced=JS_ToBool(ctx,argv[2]);for(Transport *t=s->transports;t;t=t->next)if(s->referenced)uv_ref((uv_handle_t *)&t->handle);else uv_unref((uv_handle_t *)&t->handle);}
  else if(!strcmp(op,"noDelay")){if(s->current&&!s->current->pipe)error=uv_tcp_nodelay(&s->current->handle.tcp,JS_ToBool(ctx,argv[2]));}
  else if(!strcmp(op,"keepAlive")){
    double delay,interval,count;
    if(argc<6||JS_ToFloat64(ctx,&delay,argv[3])<0||JS_ToFloat64(ctx,&interval,argv[4])<0||JS_ToFloat64(ctx,&count,argv[5])<0){free(op);return JS_EXCEPTION;}
    if(!isfinite(delay)||trunc(delay)!=delay||delay<0||delay>UINT_MAX||!isfinite(interval)||trunc(interval)!=interval||interval<0||interval>UINT_MAX||!isfinite(count)||trunc(count)!=count||count<0||count>UINT_MAX){free(op);return JS_ThrowRangeError(ctx,"Invalid native keep-alive options");}
    if(s->current&&!s->current->pipe)error=uv_tcp_keepalive_ex(&s->current->handle.tcp,JS_ToBool(ctx,argv[2]),(unsigned int)delay,(unsigned int)interval,(unsigned int)count);
  }else if(!strcmp(op,"getTOS")||!strcmp(op,"setTOS")){
    uv_os_fd_t fd;struct sockaddr_storage address;socklen_t length=sizeof address;int value=0;
    error=s->current?uv_fileno((uv_handle_t *)&s->current->handle,&fd):UV_EBADF;
    if(!error&&getsockname((int)fd,(struct sockaddr *)&address,&length)<0)error=uv_translate_sys_error(errno);
    if(!error){
      int level=address.ss_family==AF_INET?IPPROTO_IP:IPPROTO_IPV6,option=address.ss_family==AF_INET?IP_TOS:IPV6_TCLASS;
      if(address.ss_family!=AF_INET&&address.ss_family!=AF_INET6)error=UV_EINVAL;
      else if(!strcmp(op,"setTOS")){if(!net_int(ctx,argv[2],0,255,&value)){free(op);return JS_EXCEPTION;}if(setsockopt((int)fd,level,option,&value,sizeof value)<0)error=uv_translate_sys_error(errno);}
      else{length=sizeof value;if(getsockopt((int)fd,level,option,&value,&length)<0)error=uv_translate_sys_error(errno);}
    }
    bool get=!strcmp(op,"getTOS");free(op);return error<0?net_error(ctx,error,get?"getTypeOfService":"setTypeOfService"):get?JS_NewInt32(ctx,value):JS_NULL;
  }else if(!strcmp(op,"timeout")){
    double milliseconds;if(JS_ToFloat64(ctx,&milliseconds,argv[2])<0){free(op);return JS_EXCEPTION;}
    if(!isfinite(milliseconds)||milliseconds<0||milliseconds>INT_MAX){free(op);return JS_ThrowRangeError(ctx,"Invalid socket timeout");}
    s->timeout=(uint64_t)milliseconds;
    net_free_value(s,&s->timer_frame);s->timer_frame=JS_GetAsyncContext(s->runtime);
    if(!s->timer_initialized&&s->timeout){error=uv_timer_init(dsh_uv_loop(),&s->timer);if(!error){s->timer_initialized=true;s->timer.data=s;s->handles++;net_retain(s);uv_unref((uv_handle_t *)&s->timer);}}
    if(!error&&s->timer_initialized){uv_timer_stop(&s->timer);s->timer_active=false;if(s->timeout)net_refresh(s);else net_unroot_if_idle(s);}
  }else{free(op);return JS_ThrowTypeError(ctx,"Unknown socket control");}
  free(op);return error<0?net_error(ctx,error,"setsockopt"):JS_NULL;
}
static int net_add_address(JSContext *ctx,JSValueConst object,int fd,bool remote){
  struct sockaddr_storage storage;socklen_t length=sizeof storage;
  int result=remote?getpeername(fd,(struct sockaddr *)&storage,&length):getsockname(fd,(struct sockaddr *)&storage,&length);if(result)return 0;
  int family=storage.ss_family;if(family!=AF_INET&&family!=AF_INET6)return 0;
  char address[INET6_ADDRSTRLEN];int port;
  if(family==AF_INET){uv_ip4_name((struct sockaddr_in *)&storage,address,sizeof address);port=ntohs(((struct sockaddr_in *)&storage)->sin_port);}
  else{uv_ip6_name((struct sockaddr_in6 *)&storage,address,sizeof address);port=ntohs(((struct sockaddr_in6 *)&storage)->sin6_port);}
  JSValue value=JS_NewObject(ctx);if(JS_IsException(value))return -1;
  JS_SetPropertyStr(ctx,value,"address",JS_NewString(ctx,address));JS_SetPropertyStr(ctx,value,"family",JS_NewString(ctx,family==AF_INET?"IPv4":"IPv6"));JS_SetPropertyStr(ctx,value,"port",JS_NewInt32(ctx,port));
  return JS_SetPropertyStr(ctx,object,remote?"remote":"local",value);
}
JSValue dsh_socket_fd_info(JSContext *ctx,int fd){
  JSValue result=JS_NewObject(ctx);if(JS_IsException(result))return result;
  if(fd>=0&&(net_add_address(ctx,result,fd,false)<0||net_add_address(ctx,result,fd,true)<0)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static JSValue info_socket(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;Net *s=net_arg(ctx,argc,argv);if(!s)return JS_EXCEPTION;
  uv_os_fd_t fd;int raw=s->current&&uv_fileno((uv_handle_t *)&s->current->handle,&fd)==0?(int)fd:-1;
  JSValue result=dsh_socket_fd_info(ctx,raw);if(JS_IsException(result))return result;
  JS_SetPropertyStr(ctx,result,"bytesRead",JS_NewInt64(ctx,(int64_t)s->bytes_read));JS_SetPropertyStr(ctx,result,"bytesWritten",JS_NewInt64(ctx,(int64_t)s->bytes_written));
  JS_SetPropertyStr(ctx,result,"pendingBytes",JS_NewInt64(ctx,s->write&&!s->write->submitted?(int64_t)s->write->size:0));
  JS_SetPropertyStr(ctx,result,"pipe",JS_NewBool(ctx,s->current&&s->current->pipe));
  JS_SetPropertyStr(ctx,result,"hasHandle",JS_NewBool(ctx,s->current!=NULL));
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
void dsh_sockets_teardown(JSContext *ctx){
  (void)ctx;stopping=true;Net *head=resources;resources=NULL;
  for(Net *s=head;s;s=s->next){net_retain(s);s->listed=false;}
  for(Net *s=head;s;){Net *next=s->next;s->next=NULL;s->stopping=true;net_clear_js(s);net_close(s,false);net_free_value(s,&s->root);net_release(s);s=next;}
  context=NULL;
}
int dsh_sockets_install(JSContext *ctx,JSValue host){
  context=ctx;JSClassDef definition={.class_name="DshSocketResource",.finalizer=net_finalizer,.gc_mark=net_mark};JSRuntime *runtime=JS_GetRuntime(ctx);JS_NewClassID(runtime,&resource_class);
  if(JS_NewClass(runtime,resource_class,&definition)<0)return -1;
  const struct{const char *name;JSCFunction *fn;int argc;} methods[]={
    {"fdType",descriptor_type,1},{"ttyCreate",create_tty,2},{"ttyRaw",raw_tty,2},{"netCreate",create_socket,2},{"netPrepare",prepare_socket,1},{"netConnect",connect_socket,6},{"netListen",listen_socket,6},{"netAdopt",adopt_socket,2},
    {"netWrite",write_socket,3},{"netEnd",end_socket,2},{"netClose",close_socket,2},{"netControl",control_socket,6},{"netInfo",info_socket,1}};
  for(size_t i=0;i<sizeof methods/sizeof methods[0];i++)if(JS_SetPropertyStr(ctx,host,methods[i].name,JS_NewCFunction(ctx,methods[i].fn,methods[i].name,methods[i].argc))<0)return -1;
  JSValue factory=JS_Eval(ctx,dsh_socket_script,dsh_socket_script_end-dsh_socket_script,"<native-sockets>",JS_EVAL_TYPE_GLOBAL);if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"socketFactory",factory)<0?-1:0;
}

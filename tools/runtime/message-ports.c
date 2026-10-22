#include "message-port.h"
#include <stdlib.h>
#include <string.h>

extern uv_loop_t *dsh_uv_loop(void);
extern void scr_island_host_enter(void),scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);
extern int scr_island_drain_jobs(void);
extern JSValue dsh_async_context_call(JSContext *,JSValueConst,JSValueConst,JSValueConst,int,JSValueConst *);
extern const char dsh_message_ports_script[],dsh_message_ports_script_end[];
typedef struct LocalPort LocalPort;
struct LocalPort {
  LocalPort *next;
  DshMessagePort *endpoint;
  JSContext *ctx;
  JSRuntime *runtime;
  JSValue self,root,callback,frame;
  int references;
  bool object_live,listed,started,listening,referenced,closing,closed,close_pending;
};
static _Thread_local JSClassID port_class;
static _Thread_local LocalPort *ports;
static _Thread_local bool stopping;
static JSValue read_packet(JSContext *,DshMessagePacket *);

static void retain(LocalPort *port) { port->references++; }
static void release(LocalPort *port) { if(!--port->references) free(port); }
static void free_value(LocalPort *port,JSValue *slot) {
  JSValue value=*slot;*slot=JS_UNDEFINED;JS_FreeValueRT(port->runtime,value);
}
static void unlink_port(LocalPort *port) {
  if(!port->listed) return;
  LocalPort **at=&ports;while(*at&&*at!=port)at=&(*at)->next;
  if(*at) *at=port->next;
  port->listed=false;
}
static void root(LocalPort *port) {
  if(port->object_live&&JS_IsUndefined(port->root)) port->root=JS_DupValue(port->ctx,port->self);
}
static void refresh_root(LocalPort *port) {
  if(port->close_pending||(!port->closed&&(port->listening||port->referenced||port->closing))) root(port);
  else free_value(port,&port->root);
}
static void close_native(LocalPort *port) {
  if(port->endpoint) {
    if(port->object_live&&!stopping){port->close_pending=true;root(port);}
    if(dsh_message_release(port->endpoint)) abort();port->endpoint=NULL;
  }
  port->closed=true;port->closing=port->started=port->listening=port->referenced=false;
}
static void clear_js(LocalPort *port) {
  free_value(port,&port->callback);free_value(port,&port->frame);free_value(port,&port->root);
}
static void finalizer(JSRuntime *runtime,JSValue value) {
  (void)runtime;LocalPort *port=JS_GetOpaque(value,port_class);if(!port)return;
  port->object_live=false;unlink_port(port);close_native(port);clear_js(port);release(port);
}
static void mark(JSRuntime *runtime,JSValueConst value,JS_MarkFunc *visit) {
  LocalPort *port=JS_GetOpaque(value,port_class);if(!port)return;
  JS_MarkValue(runtime,port->callback,visit);JS_MarkValue(runtime,port->frame,visit);
  // root is an external active-handle reference, not a JS-object-owned edge.
}
static void emit(LocalPort *port,const char *kind,JSValue value) {
  if(!stopping&&port->object_live&&!scr_exc_pending()&&JS_IsFunction(port->ctx,port->callback)) {
    JSValue fn=JS_DupValue(port->ctx,port->callback),frame=JS_DupValue(port->ctx,port->frame);
    JSValue arguments[]={JS_NewString(port->ctx,kind),value};
    if(JS_HasException(port->ctx)) scr_island_bridge_exception();
    else {
      JSValue result=dsh_async_context_call(port->ctx,frame,fn,JS_UNDEFINED,2,arguments);
      if(JS_IsException(result)) scr_island_bridge_exception();
      JS_FreeValue(port->ctx,result);
    }
    JS_FreeValue(port->ctx,arguments[0]);JS_FreeValue(port->ctx,fn);JS_FreeValue(port->ctx,frame);
  }
  JS_FreeValueRT(port->runtime,value);
  if(!stopping&&!scr_exc_pending())scr_island_drain_jobs();
}
static void closed(void *opaque) {
  LocalPort *port=opaque;
  if(port->endpoint) {
    if(dsh_message_release(port->endpoint))abort();port->endpoint=NULL;
  }
  port->closed=true;port->closing=port->started=port->listening=port->referenced=port->close_pending=false;
  if(!stopping)scr_island_host_enter();
  emit(port,"close",JS_UNDEFINED);clear_js(port);
  if(scr_exc_pending())uv_stop(dsh_uv_loop());
  release(port);
}
static void ready(DshMessagePort *endpoint,void *opaque) {
  LocalPort *port=opaque;retain(port);scr_island_host_enter();
  // Match Node's queue snapshot/minimum batch so producers cannot starve I/O.
  size_t remaining=dsh_message_count(endpoint);if(remaining<1000)remaining=1000;
  while(!stopping&&port->endpoint&&port->started&&!scr_exc_pending()) {
    if(!remaining--){dsh_message_wake(endpoint);break;}
    DshMessagePacket *packet=dsh_message_receive_packet(endpoint);if(!packet)break;
    JSValue value=read_packet(port->ctx,packet);
    if(JS_IsException(value)) { scr_island_bridge_exception();break; }
    emit(port,"message",value);
  }
  if(port->endpoint&&dsh_message_closed(endpoint)&&!dsh_message_pending(endpoint)&&!scr_exc_pending()) {
    close_native(port);
  }
  if(scr_exc_pending())uv_stop(dsh_uv_loop());
  release(port);
}
static JSValue new_port(JSContext *ctx,DshMessagePort *endpoint) {
  LocalPort *port=calloc(1,sizeof *port);
  if(!port) { dsh_message_release(endpoint);return JS_ThrowOutOfMemory(ctx); }
  port->endpoint=endpoint;port->ctx=ctx;port->runtime=JS_GetRuntime(ctx);port->references=1;
  port->root=port->callback=JS_UNDEFINED;port->frame=JS_GetAsyncContext(port->runtime);
  JSValue value=JS_NewObjectClass(ctx,port_class);
  if(JS_IsException(value)) {close_native(port);clear_js(port);free(port);return value;}
  port->self=value;port->object_live=port->listed=true;port->next=ports;ports=port;JS_SetOpaque(value,port);
  int error=dsh_message_attach(endpoint,dsh_uv_loop(),ready,port);
  if(error) { JS_FreeValue(ctx,value);return JS_ThrowInternalError(ctx,"Cannot attach MessagePort: %s",strerror(error)); }
  retain(port);if(dsh_message_on_close(endpoint,closed,port))abort();
  if(dsh_message_ref(endpoint,false)) abort();
  return value;
}
JSValue dsh_ports_adopt(JSContext *ctx,DshMessagePort *endpoint) {return new_port(ctx,endpoint);}
static JSValue read_packet(JSContext *ctx,DshMessagePacket *packet) {
  JSValue result=JS_UNDEFINED,transferred=JS_UNDEFINED,graph=JS_UNDEFINED;
  size_t count=dsh_message_packet_count(packet);
  if(count>UINT32_MAX){JS_ThrowRangeError(ctx,"Too many transferred MessagePorts");goto fail;}
  result=JS_NewArray(ctx);if(JS_IsException(result))goto fail;
  transferred=JS_NewArray(ctx);if(JS_IsException(transferred))goto fail;
  DshCloneData *data=dsh_message_packet_data(packet);
  if(!data){JS_ThrowInternalError(ctx,"Missing native message data");goto fail;}
  graph=dsh_clone_read(ctx,data);dsh_clone_free(data);
  if(JS_IsException(graph))goto fail;
  for(uint32_t i=0;i<count;i++) {
    DshMessagePort *endpoint=dsh_message_packet_port(packet,i);
    if(!endpoint){JS_ThrowInternalError(ctx,"Missing transferred MessagePort");goto fail;}
    JSValue value=new_port(ctx,endpoint);if(JS_IsException(value))goto fail;
    if(JS_SetPropertyUint32(ctx,transferred,i,value)<0)goto fail;
  }
  if(JS_SetPropertyUint32(ctx,result,0,graph)<0){graph=JS_UNDEFINED;goto fail;}graph=JS_UNDEFINED;
  if(JS_SetPropertyUint32(ctx,result,1,transferred)<0){transferred=JS_UNDEFINED;goto fail;}transferred=JS_UNDEFINED;
  dsh_message_discard(packet);return result;
fail:
  JS_FreeValue(ctx,graph);JS_FreeValue(ctx,transferred);JS_FreeValue(ctx,result);dsh_message_discard(packet);return JS_EXCEPTION;
}
static LocalPort *argument(JSContext *ctx,int argc,JSValueConst *argv) {
  if(!argc) {JS_ThrowTypeError(ctx,"Missing native MessagePort");return NULL;}
  return JS_GetOpaque2(ctx,argv[0],port_class);
}
static JSValue create(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;(void)argc;(void)argv;DshMessagePort *pair[2];
  int error=dsh_message_channel(pair);if(error)return JS_ThrowInternalError(ctx,"Cannot create MessageChannel: %s",strerror(error));
  JSValue first=new_port(ctx,pair[0]);if(JS_IsException(first)){dsh_message_release(pair[1]);return first;}
  JSValue second=new_port(ctx,pair[1]);if(JS_IsException(second)){JS_FreeValue(ctx,first);return second;}
  JSValue result=JS_NewArray(ctx);
  if(JS_IsException(result)){JS_FreeValue(ctx,first);JS_FreeValue(ctx,second);return result;}
  if(JS_SetPropertyUint32(ctx,result,0,first)<0){JS_FreeValue(ctx,second);JS_FreeValue(ctx,result);return JS_EXCEPTION;}
  if(JS_SetPropertyUint32(ctx,result,1,second)<0){JS_FreeValue(ctx,result);return JS_EXCEPTION;}
  return result;
}
static JSValue set_callback(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(argc<2||!JS_IsFunction(ctx,argv[1]))return JS_ThrowTypeError(ctx,"Native port callback required");
  free_value(port,&port->callback);port->callback=JS_DupValue(ctx,argv[1]);return JS_UNDEFINED;
}
static void clone_error(JSContext *ctx,const char *message) {
  JSValue error=JS_NewError(ctx);if(JS_IsException(error))return;
  if(JS_SetPropertyStr(ctx,error,"name",JS_NewString(ctx,"DataCloneError"))<0||
     JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,message))<0){JS_FreeValue(ctx,error);return;}
  JS_Throw(ctx,error);
}
static int array_length(JSContext *ctx,JSValueConst array,uint32_t *count) {
  if(!JS_IsArray(array)){JS_ThrowTypeError(ctx,"Native transfer arrays required");return -1;}
  JSValue length=JS_GetPropertyStr(ctx,array,"length");int error=JS_ToUint32(ctx,count,length);JS_FreeValue(ctx,length);return error;
}
static DshMessagePacket *prepare_packet(JSContext *ctx,LocalPort *source,JSValueConst graph,JSValueConst buffers,JSValueConst transferred) {
  uint32_t buffer_count,port_count;
  if(array_length(ctx,buffers,&buffer_count)||array_length(ctx,transferred,&port_count))return NULL;
  size_t count=(size_t)buffer_count+port_count,retained=0;
  JSValue *values=count?calloc(count,sizeof *values):NULL;
  if(count&&!values){JS_ThrowOutOfMemory(ctx);return NULL;}
  for(;retained<count;retained++) {
    values[retained]=JS_GetPropertyUint32(ctx,retained<buffer_count?buffers:transferred,(uint32_t)(retained<buffer_count?retained:retained-buffer_count));
    if(JS_IsException(values[retained]))goto fail;
  }
  for(uint32_t i=0;i<port_count;i++) {
    LocalPort *port=JS_GetOpaque2(ctx,values[(size_t)buffer_count+i],port_class);if(!port)goto fail;
    if(!port->endpoint){clone_error(ctx,"MessagePort in transfer list is already detached");goto fail;}
    if(port==source){clone_error(ctx,"Transfer list contains source port");goto fail;}
    for(uint32_t j=0;j<i;j++)if(JS_GetOpaque(values[(size_t)buffer_count+j],port_class)==port){clone_error(ctx,"Transfer list contains duplicate MessagePort");goto fail;}
  }
  DshCloneData *data=dsh_clone_write(ctx,graph);if(!data)goto fail;
  DshMessagePacket *packet=dsh_message_prepare_ports(data,port_count);
  if(!packet){dsh_clone_free(data);JS_ThrowOutOfMemory(ctx);goto fail;}
  for(uint32_t i=0;i<buffer_count;i++)if(JS_DetachArrayBufferForTransfer(ctx,values[i])<0){dsh_message_discard(packet);goto fail;}
  for(uint32_t i=0;i<port_count;i++) {
    LocalPort *port=JS_GetOpaque(values[(size_t)buffer_count+i],port_class);
    int error=dsh_message_detach(port->endpoint);
    if(error){JS_ThrowInternalError(ctx,"Cannot detach MessagePort: %s",strerror(error));dsh_message_discard(packet);goto fail;}
    port->close_pending=port->closing=true;port->started=false;root(port);
    error=dsh_message_transfer(packet,i,port->endpoint);
    if(error){JS_ThrowInternalError(ctx,"Cannot transfer MessagePort: %s",strerror(error));dsh_message_discard(packet);goto fail;}
    port->endpoint=NULL;port->closed=true;port->closing=port->listening=port->referenced=false;
  }
  for(size_t i=0;i<retained;i++)JS_FreeValue(ctx,values[i]);free(values);return packet;
fail:
  for(size_t i=0;i<retained;i++)JS_FreeValue(ctx,values[i]);free(values);return NULL;
}
static JSValue post(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(argc<4)return JS_ThrowTypeError(ctx,"Native port graph and transfer arrays required");
  DshMessagePacket *packet=prepare_packet(ctx,port,argv[1],argv[2],argv[3]);if(!packet)return JS_EXCEPTION;
  dsh_message_commit(port->closing?NULL:port->endpoint,packet);return JS_UNDEFINED;
}
static JSValue clone_packet(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;if(argc<3)return JS_ThrowTypeError(ctx,"Native graph and transfer arrays required");
  DshMessagePacket *packet=prepare_packet(ctx,NULL,argv[0],argv[1],argv[2]);if(!packet)return JS_EXCEPTION;
  return read_packet(ctx,packet);
}
static JSValue transferable(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  return JS_NewBool(ctx,port->endpoint&&!port->closing&&!port->closed);
}
static JSValue receive(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(!port->endpoint)return JS_UNDEFINED;
  DshMessagePacket *packet=dsh_message_receive_packet(port->endpoint);
  if(!packet){if(dsh_message_closed(port->endpoint))close_native(port);return JS_UNDEFINED;}
  return read_packet(ctx,packet);
}
static JSValue start(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(port->endpoint&&!port->closing){port->started=true;dsh_message_wake(port->endpoint);}return JS_UNDEFINED;
}
static JSValue listen_port(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(port->endpoint&&!port->closing) {
    port->listening=port->started=port->referenced=argc>1&&JS_ToBool(ctx,argv[1]);
    if(dsh_message_ref(port->endpoint,port->referenced))abort();
    refresh_root(port);if(port->started)dsh_message_wake(port->endpoint);
  }
  return JS_UNDEFINED;
}
static JSValue reference(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(port->endpoint&&!port->closing) {
    port->referenced=argc>1&&JS_ToBool(ctx,argv[1]);if(dsh_message_ref(port->endpoint,port->referenced))abort();refresh_root(port);
  }
  return JS_UNDEFINED;
}
static JSValue forget(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  port->listening=false;refresh_root(port);return JS_UNDEFINED;
}
static JSValue has_ref(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  return JS_NewBool(ctx,port->endpoint&&!port->closing&&dsh_message_has_ref(port->endpoint));
}
static JSValue close_port(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;LocalPort *port=argument(ctx,argc,argv);if(!port)return JS_EXCEPTION;
  if(port->endpoint&&!port->closing) {
    port->closing=port->close_pending=true;port->started=false;root(port);
    // Keep the endpoint and its queue until the actual handle-close callback.
    if(dsh_message_detach(port->endpoint))abort();
  }
  return JS_UNDEFINED;
}
void dsh_ports_teardown(JSContext *ctx) {
  (void)ctx;stopping=true;
  while(ports) {LocalPort *port=ports;retain(port);unlink_port(port);close_native(port);clear_js(port);release(port);}
}
int dsh_ports_install(JSContext *ctx,JSValue host) {
  JSRuntime *runtime=JS_GetRuntime(ctx);JS_NewClassID(runtime,&port_class);
  JSClassDef definition={.class_name="DshMessagePort",.finalizer=finalizer,.gc_mark=mark};
  if(JS_NewClass(runtime,port_class,&definition)<0)return -1;
  const struct{const char *name;JSCFunction *function;int argc;} methods[]={
    {"portCreate",create,0},{"portCallback",set_callback,2},{"portPost",post,4},{"portReceive",receive,1},
    {"portClone",clone_packet,3},{"portTransferable",transferable,1},
    {"portStart",start,1},{"portListen",listen_port,2},{"portForget",forget,1},{"portRef",reference,2},{"portHasRef",has_ref,1},{"portClose",close_port,1}};
  for(size_t i=0;i<sizeof methods/sizeof methods[0];i++)if(JS_SetPropertyStr(ctx,host,methods[i].name,JS_NewCFunction(ctx,methods[i].function,methods[i].name,methods[i].argc))<0)return -1;
  JSValue factory=JS_Eval(ctx,dsh_message_ports_script,dsh_message_ports_script_end-dsh_message_ports_script,"<native-message-ports>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"messagePortFactory",factory);
}

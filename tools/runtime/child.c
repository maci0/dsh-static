#include <limits.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <uv.h>
#include "scr_runtime.h"
#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);

extern uv_loop_t *dsh_uv_loop(void);
extern const char dsh_child_script[], dsh_child_script_end[];
extern void scr_island_host_enter(void);
extern void scr_island_bridge_exception(void);
static pthread_once_t sigpipe_once = PTHREAD_ONCE_INIT;
static int sigpipe_error;
static void ignore_sigpipe_once(void) {
  struct sigaction ignore={.sa_handler=SIG_IGN}; sigemptyset(&ignore.sa_mask);
  if (sigaction(SIGPIPE,&ignore,NULL)<0) sigpipe_error=errno;
}

typedef struct Child Child;
typedef struct {
  uv_pipe_t handle;
  Child *child;
  int index;
  bool initialized;
} Pipe;
struct Child {
  uv_process_t process;
  int id, count, handles;
  bool spawned;
  Pipe *pipes;
  JSValue callback;
  Child *next;
};
typedef struct {
  union {uv_write_t write;uv_shutdown_t shutdown;} request;
  JSValue callback;
  char *bytes;
  Pipe *pipe;
} Write;
static _Thread_local Child *children;
static _Thread_local JSContext *context;
static _Thread_local int next_id=1;
static _Thread_local bool stopping;

static JSValue uv_error(int code) {
  JSValue error=JS_NewError(context);
  if(JS_IsException(error))return error;
  if(JS_SetPropertyStr(context,error,"message",JS_NewString(context,uv_strerror(code)))<0 ||
     JS_SetPropertyStr(context,error,"code",JS_NewString(context,uv_err_name(code)))<0 ||
     JS_SetPropertyStr(context,error,"errno",JS_NewInt32(context,code))<0){JS_FreeValue(context,error);return JS_EXCEPTION;}
  return error;
}
static void call(JSValue function,int argc,JSValue *argv) {
  if(stopping || !context || scr_exc_pending())return;
  scr_island_host_enter();
  JSValue result=JS_Call(context,function,JS_UNDEFINED,argc,argv);
  if(JS_IsException(result))scr_island_bridge_exception();
  JS_FreeValue(context,result);
}
static void event(Child *child,const char *name,int index,JSValue value,JSValue extra) {
  JSValue args[]={JS_NewString(context,name),JS_NewInt32(context,index),value,extra};
  if(JS_HasException(context))scr_island_bridge_exception();
  else call(child->callback,4,args);
  for(int i=0;i<4;i++)JS_FreeValue(context,args[i]);
}
static Child *find_child(int id) {
  for(Child *child=children;child;child=child->next)if(child->id==id)return child;
  return NULL;
}
static void release_child(Child *child) {
  if(child->handles)return;
  Child **link=&children;
  while(*link&&*link!=child)link=&(*link)->next;
  if(*link)*link=child->next;
  if(context)JS_FreeValue(context,child->callback);
  free(child->pipes);free(child);
}
static void pipe_closed(uv_handle_t *handle) {
  Pipe *pipe=handle->data;
  Child *child=pipe->child;
  pipe->initialized=false;
  child->handles--;
  release_child(child);
}
static void close_pipe(Pipe *pipe) {
  if(pipe->initialized&&!uv_is_closing((uv_handle_t *)&pipe->handle))uv_close((uv_handle_t *)&pipe->handle,pipe_closed);
}
static void process_closed(uv_handle_t *handle) {
  Child *child=handle->data;
  if(!stopping)event(child,"processClose",-1,JS_UNDEFINED,JS_UNDEFINED);
  child->handles--;
  release_child(child);
}
static void process_exited(uv_process_t *process,int64_t status,int signal) {
  Child *child=process->data;
  const char *name=signal?scr_signal_name(signal):NULL;
  if(!stopping)event(child,"exit",-1,signal?JS_NULL:JS_NewInt64(context,status),signal?JS_NewString(context,name?name:"unknown"):JS_NULL);
  uv_close((uv_handle_t *)process,process_closed);
}
static void alloc_read(uv_handle_t *handle,size_t suggested,uv_buf_t *buffer) {
  (void)handle;
  buffer->base=malloc(suggested);
  buffer->len=buffer->base?suggested:0;
}
static void read_pipe(uv_stream_t *stream,ssize_t count,const uv_buf_t *buffer) {
  Pipe *pipe=stream->data;
  if(!stopping) {
    if(count>0)event(pipe->child,"data",pipe->index,JS_NewUint8ArrayCopy(context,(uint8_t *)buffer->base,count),JS_UNDEFINED);
    else if(count<0) {
      uv_read_stop(stream);
      event(pipe->child,count==UV_EOF?"end":"pipeError",pipe->index,count==UV_EOF?JS_UNDEFINED:uv_error((int)count),JS_UNDEFINED);
    }
  }
  free(buffer->base);
}
static char *string_value(JSContext *ctx,JSValueConst value) {
  if(!JS_IsString(value)){JS_ThrowTypeError(ctx,"Native child string required");return NULL;}
  size_t size;
  const char *text=JS_ToCStringLen(ctx,&size,value);
  if(!text)return NULL;
  if(memchr(text,0,size)){JS_FreeCString(ctx,text);JS_ThrowTypeError(ctx,"NUL in child argument");return NULL;}
  char *copy=malloc(size+1);
  if(copy)memcpy(copy,text,size+1);
  else JS_ThrowOutOfMemory(ctx);
  JS_FreeCString(ctx,text);
  return copy;
}
static void free_strings(char **strings) {
  if(!strings)return;
  for(char **at=strings;*at;at++)free(*at);
  free(strings);
}
static char **string_array(JSContext *ctx,JSValueConst value) {
  if(!JS_IsArray(value)){JS_ThrowTypeError(ctx,"Native child array required");return NULL;}
  JSValue length=JS_GetPropertyStr(ctx,value,"length");uint32_t count;
  int error=JS_ToUint32(ctx,&count,length);JS_FreeValue(ctx,length);
  if(error<0)return NULL;
  if(count>INT_MAX){JS_ThrowRangeError(ctx,"Too many child arguments");return NULL;}
  char **strings=calloc((size_t)count+1,sizeof *strings);
  if(!strings){JS_ThrowOutOfMemory(ctx);return NULL;}
  for(uint32_t i=0;i<count;i++){
    JSValue item=JS_GetPropertyUint32(ctx,value,i);
    strings[i]=string_value(ctx,item);JS_FreeValue(ctx,item);
    if(!strings[i]){free_strings(strings);return NULL;}
  }
  return strings;
}
static bool child_credentials(JSContext *ctx,int argc,JSValueConst *argv,int start,uv_process_options_t *options){
  if(argc<start+2){JS_ThrowTypeError(ctx,"Missing child credential arguments");return false;}
  for(int i=0;i<2;i++)if(!JS_IsNull(argv[start+i])&&!JS_IsUndefined(argv[start+i])){
    if(!JS_IsNumber(argv[start+i])){JS_ThrowTypeError(ctx,"Child credential must be a number");return false;}
    double value;if(JS_ToFloat64(ctx,&value,argv[start+i])<0)return false;
    if(!isfinite(value)||trunc(value)!=value||value<INT32_MIN||value>INT32_MAX){JS_ThrowRangeError(ctx,"Invalid child credential");return false;}
    options->flags|=i?UV_PROCESS_SETGID:UV_PROCESS_SETUID;
    if(i)options->gid=(uv_gid_t)(int32_t)value;else options->uid=(uv_uid_t)(int32_t)value;
  }
  return true;
}
static JSValue spawn_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc<7||!JS_IsFunction(ctx,argv[6])||!JS_IsArray(argv[4]))return JS_ThrowTypeError(ctx,"Invalid child spawn arguments");
  char *file=string_value(ctx,argv[0]),*cwd=NULL;
  char **args=NULL,**env=NULL;
  Child *child=NULL;uv_stdio_container_t *stdio=NULL;
  JSValue result=JS_NewObject(ctx);
  if(JS_IsException(result))goto cleanup;
  if(!file)goto cleanup;
  args=string_array(ctx,argv[1]);if(!args)goto cleanup;
  if(!args[0]||!file[0]){JS_ThrowTypeError(ctx,"Child executable and argv[0] required");goto cleanup;}
  if(!JS_IsNull(argv[2])){cwd=string_value(ctx,argv[2]);if(!cwd)goto cleanup;}
  if(!JS_IsNull(argv[3])){env=string_array(ctx,argv[3]);if(!env)goto cleanup;}
  JSValue length=JS_GetPropertyStr(ctx,argv[4],"length");uint32_t count;
  int converted=JS_ToUint32(ctx,&count,length);JS_FreeValue(ctx,length);
  if(converted<0)goto cleanup;
  if(count<3||count>INT_MAX||next_id==INT_MAX){JS_ThrowRangeError(ctx,"Invalid child stdio count");goto cleanup;}
  child=calloc(1,sizeof *child);stdio=calloc(count,sizeof *stdio);
  if(!child||!stdio){JS_ThrowOutOfMemory(ctx);goto cleanup;}
  child->pipes=calloc(count,sizeof *child->pipes);
  if(!child->pipes){JS_ThrowOutOfMemory(ctx);goto cleanup;}
  child->callback=dsh_async_context_bind(ctx,argv[6]);if(JS_IsException(child->callback))goto cleanup;
  child->id=next_id++;child->count=(int)count;
  child->next=children;children=child;
  for(uint32_t i=0;i<count;i++){
    JSValue item=JS_GetPropertyUint32(ctx,argv[4],i);int32_t mode;
    converted=JS_ToInt32(ctx,&mode,item);JS_FreeValue(ctx,item);
    if(converted<0)goto handles_error;
    if(mode==-2)stdio[i].flags=UV_IGNORE;
    else if(mode>=0){stdio[i].flags=UV_INHERIT_FD;stdio[i].data.fd=mode;}
    else if(mode==-1){
      Pipe *pipe=&child->pipes[i];pipe->child=child;pipe->index=i;
      int error=uv_pipe_init(dsh_uv_loop(),&pipe->handle,0);
      if(error<0){JS_Throw(ctx,uv_error(error));goto handles_error;}
      pipe->initialized=true;pipe->handle.data=pipe;child->handles++;
      stdio[i].flags=UV_CREATE_PIPE|(i==0?UV_READABLE_PIPE:i<3?UV_WRITABLE_PIPE:UV_READABLE_PIPE|UV_WRITABLE_PIPE);
      stdio[i].data.stream=(uv_stream_t *)&pipe->handle;
    }else{JS_ThrowTypeError(ctx,"Invalid child stdio mode");goto handles_error;}
  }
  uv_process_options_t options={.exit_cb=process_exited,.file=file,.args=args,.env=env,.cwd=cwd,
    .flags=JS_ToBool(ctx,argv[5])?UV_PROCESS_DETACHED:0,.stdio_count=(int)count,.stdio=stdio};
  if(!child_credentials(ctx,argc,argv,7,&options))goto handles_error;
  int error=uv_spawn(dsh_uv_loop(),&child->process,&options);
  child->process.data=child;child->handles++;child->spawned=error==0;
  JS_SetPropertyStr(ctx,result,"id",JS_NewInt32(ctx,child->id));
  if(error<0){
    JS_SetPropertyStr(ctx,result,"error",uv_error(error));
    for(int i=0;i<child->count;i++)close_pipe(&child->pipes[i]);
    uv_close((uv_handle_t *)&child->process,process_closed);
  }else JS_SetPropertyStr(ctx,result,"pid",JS_NewInt32(ctx,child->process.pid));
  goto cleanup;
handles_error:
  for(int i=0;i<child->count;i++)close_pipe(&child->pipes[i]);
  if(!child->handles)release_child(child);
  child=NULL;
cleanup:
  if(child&&!child->id){free(child->pipes);free(child);}
  free(stdio);free(file);free(cwd);free_strings(args);free_strings(env);
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}
  return result;
}
static Pipe *pipe_argument(JSContext *ctx,int argc,JSValueConst *argv) {
  int32_t id,index;
  if(argc<2||JS_ToInt32(ctx,&id,argv[0])<0||JS_ToInt32(ctx,&index,argv[1])<0)return NULL;
  Child *child=find_child(id);
  if(!child||index<0||index>=child->count)return NULL;
  Pipe *pipe=&child->pipes[index];
  return pipe->initialized&&!uv_is_closing((uv_handle_t *)&pipe->handle)?pipe:NULL;
}
static JSValue read_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  Pipe *pipe=pipe_argument(ctx,argc,argv);
  if(!pipe)return JS_UNDEFINED;
  int error=JS_ToBool(ctx,argv[2])?uv_read_start((uv_stream_t *)&pipe->handle,alloc_read,read_pipe):uv_read_stop((uv_stream_t *)&pipe->handle);
  if(error<0&&error!=UV_EALREADY)return JS_Throw(ctx,uv_error(error));
  return JS_UNDEFINED;
}
static void write_done(uv_write_t *request,int status) {
  Write *write=(Write *)request;
  if(!stopping){JSValue error=status<0?uv_error(status):JS_NULL;call(write->callback,1,&error);JS_FreeValue(context,error);}
  if(context)JS_FreeValue(context,write->callback);
  free(write->bytes);free(write);
}
static void shutdown_done(uv_shutdown_t *request,int status) {
  Write *write=(Write *)request;
  if(!stopping){JSValue error=status<0?uv_error(status):JS_NULL;call(write->callback,1,&error);JS_FreeValue(context,error);}
  if(context)JS_FreeValue(context,write->callback);
  free(write);
}
static JSValue write_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc<4||!JS_IsFunction(ctx,argv[3]))return JS_ThrowTypeError(ctx,"Invalid child write callback");
  Pipe *pipe=pipe_argument(ctx,argc,argv);size_t length;
  uint8_t *bytes=JS_GetUint8Array(ctx,&length,argv[2]);if(!bytes)return JS_EXCEPTION;
  if(length>UINT_MAX)return JS_ThrowRangeError(ctx,"Child write is too large");
  Write *write=calloc(1,sizeof *write);
  if(!write)return JS_ThrowOutOfMemory(ctx);
  write->bytes=malloc(length?length:1);
  if(!write->bytes){free(write);return JS_ThrowOutOfMemory(ctx);}
  memcpy(write->bytes,bytes,length);write->callback=dsh_async_context_bind(ctx,argv[3]);write->pipe=pipe;
  if(JS_IsException(write->callback)){free(write->bytes);free(write);return JS_EXCEPTION;}
  uv_buf_t buffer=uv_buf_init(write->bytes,(unsigned)length);
  int error=pipe?uv_write(&write->request.write,(uv_stream_t *)&pipe->handle,&buffer,1,write_done):UV_EPIPE;
  if(error<0)write_done(&write->request.write,error);
  return JS_UNDEFINED;
}
static JSValue end_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc<3||!JS_IsFunction(ctx,argv[2]))return JS_ThrowTypeError(ctx,"Invalid child end callback");
  Pipe *pipe=pipe_argument(ctx,argc,argv);
  Write *write=calloc(1,sizeof *write);if(!write)return JS_ThrowOutOfMemory(ctx);
  write->callback=dsh_async_context_bind(ctx,argv[2]);write->pipe=pipe;
  if(JS_IsException(write->callback)){free(write);return JS_EXCEPTION;}
  int error=pipe?uv_shutdown(&write->request.shutdown,(uv_stream_t *)&pipe->handle,shutdown_done):UV_EPIPE;
  if(error<0)shutdown_done(&write->request.shutdown,error);
  return JS_UNDEFINED;
}
static JSValue close_child_pipe(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;Pipe *pipe=pipe_argument(ctx,argc,argv);if(pipe)close_pipe(pipe);return JS_UNDEFINED;
}
static JSValue kill_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int32_t id,signal;
  if(argc<2||JS_ToInt32(ctx,&id,argv[0])<0||JS_ToInt32(ctx,&signal,argv[1])<0)return JS_EXCEPTION;
  Child *child=find_child(id);
  int error=child&&child->spawned&&!uv_is_closing((uv_handle_t *)&child->process)?uv_process_kill(&child->process,signal):UV_ESRCH;
  return error<0?uv_error(error):JS_NULL;
}
static JSValue ref_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int32_t id,index;
  if(argc<3||JS_ToInt32(ctx,&id,argv[0])<0||JS_ToInt32(ctx,&index,argv[1])<0)return JS_EXCEPTION;
  Child *child=find_child(id);if(!child)return JS_UNDEFINED;
  uv_handle_t *handle=index==-1?(uv_handle_t *)&child->process:index>=0&&index<child->count&&child->pipes[index].initialized?(uv_handle_t *)&child->pipes[index].handle:NULL;
  if(handle&&!uv_is_closing(handle)){if(JS_ToBool(ctx,argv[2]))uv_ref(handle);else uv_unref(handle);}
  return JS_UNDEFINED;
}
void dsh_child_teardown(JSContext *ctx) {
  stopping=true;
  for(Child *child=children;child;child=child->next){
    JS_FreeValue(ctx,child->callback);child->callback=JS_UNDEFINED;
    for(int i=0;i<child->count;i++)close_pipe(&child->pipes[i]);
    if(child->spawned&&!uv_is_closing((uv_handle_t *)&child->process))uv_close((uv_handle_t *)&child->process,process_closed);
  }
}
#include "child-sync.inc"

int dsh_child_install(JSContext *ctx,JSValue host) {
  context=ctx;
  /* Node ignores SIGPIPE so a closed child pipe reports EPIPE instead of killing the host. */
  int error=pthread_once(&sigpipe_once,ignore_sigpipe_once);
  if(error||sigpipe_error){JS_Throw(ctx,uv_error(uv_translate_sys_error(error?error:sigpipe_error)));return -1;}
  JS_SetPropertyStr(ctx,host,"childSpawnSync",JS_NewCFunction(ctx,spawn_sync_child,"childSpawnSync",12));
  JS_SetPropertyStr(ctx,host,"childSyncStderr",JS_NewCFunction(ctx,sync_stderr,"childSyncStderr",1));
  JS_SetPropertyStr(ctx,host,"childSpawn",JS_NewCFunction(ctx,spawn_child,"childSpawn",9));
  JS_SetPropertyStr(ctx,host,"childRead",JS_NewCFunction(ctx,read_child,"childRead",3));
  JS_SetPropertyStr(ctx,host,"childWrite",JS_NewCFunction(ctx,write_child,"childWrite",4));
  JS_SetPropertyStr(ctx,host,"childEnd",JS_NewCFunction(ctx,end_child,"childEnd",3));
  JS_SetPropertyStr(ctx,host,"childClose",JS_NewCFunction(ctx,close_child_pipe,"childClose",2));
  JS_SetPropertyStr(ctx,host,"childKill",JS_NewCFunction(ctx,kill_child,"childKill",2));
  JS_SetPropertyStr(ctx,host,"childRef",JS_NewCFunction(ctx,ref_child,"childRef",3));
  if(JS_HasException(ctx))return -1;
  JSValue factory=JS_Eval(ctx,dsh_child_script,dsh_child_script_end-dsh_child_script,"<native-child-process>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"childProcessFactory",factory)<0?-1:0;
}

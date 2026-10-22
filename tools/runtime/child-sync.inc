/* Private-loop synchronous process semantics follow Node 26.12.0 spawn_sync.cc; vendor/node/LICENSE. */
#include <math.h>
#include <signal.h>
#include <errno.h>
#include <unistd.h>
typedef struct SyncChild SyncChild;
typedef struct {
  uv_pipe_t handle;
  uv_write_t write;
  uv_shutdown_t shutdown;
  SyncChild *child;
  char *bytes;
  size_t length,capacity;
  bool initialized;
} SyncPipe;
struct SyncChild {
  uv_loop_t loop;
  uv_process_t process;
  uv_timer_t timer;
  SyncPipe *pipes;
  int count,error,pipe_error,signal,kill_signal;
  int64_t status;
  size_t captured;
  double max_buffer;
  bool spawned,killed,timer_initialized;
};
static void sync_close(uv_handle_t *handle){if(!uv_is_closing(handle))uv_close(handle,NULL);}
static void sync_close_pipes(SyncChild *child){
  for(int i=0;i<child->count;i++)if(child->pipes[i].initialized)sync_close((uv_handle_t *)&child->pipes[i].handle);
}
static void sync_kill(SyncChild *child){
  if(child->killed)return;
  child->killed=true;
  if(child->spawned&&child->status<0){
    int error=uv_process_kill(&child->process,child->kill_signal);
    if(error<0&&error!=UV_ESRCH){if(!child->error)child->error=error;uv_process_kill(&child->process,SIGKILL);}
  }
  sync_close_pipes(child);
  if(child->timer_initialized)sync_close((uv_handle_t *)&child->timer);
}
static void sync_timeout(uv_timer_t *timer){SyncChild *child=timer->data;if(!child->error)child->error=UV_ETIMEDOUT;sync_kill(child);}
static void sync_exit(uv_process_t *process,int64_t status,int signal){
  SyncChild *child=process->data;child->status=status;child->signal=signal;
  sync_close((uv_handle_t *)process);
}
static void sync_allocate(uv_handle_t *handle,size_t suggested,uv_buf_t *buffer){
  (void)handle;(void)suggested;
  buffer->len=65536;buffer->base=malloc(buffer->len);
  if(!buffer->base)buffer->len=0;
}
static void sync_read(uv_stream_t *stream,ssize_t count,const uv_buf_t *buffer){
  SyncPipe *pipe=stream->data;SyncChild *child=pipe->child;
  if(count>0){
    size_t size=(size_t)count;
    if(size>SIZE_MAX-pipe->length||size>SIZE_MAX-child->captured){if(!child->error)child->error=UV_ENOMEM;sync_kill(child);}
    else{
      size_t required=pipe->length+size;
      if(required>pipe->capacity){
        size_t capacity=pipe->capacity>SIZE_MAX/2?required:pipe->capacity*2;
        if(capacity<required)capacity=required;
        char *bytes=realloc(pipe->bytes,capacity);
        if(!bytes){if(!child->error)child->error=UV_ENOMEM;sync_kill(child);free(buffer->base);return;}
        pipe->bytes=bytes;pipe->capacity=capacity;
      }
      memcpy(pipe->bytes+pipe->length,buffer->base,size);pipe->length=required;child->captured+=size;
      if(child->max_buffer>0&&child->captured>child->max_buffer){if(!child->error)child->error=UV_ENOBUFS;sync_kill(child);}
    }
  }else if(count<0){
    uv_read_stop(stream);
    if(count!=UV_EOF&&!child->pipe_error)child->pipe_error=(int)count;
  }
  free(buffer->base);
}
static void sync_written(uv_write_t *request,int status){
  SyncPipe *pipe=request->data;if(status<0&&!pipe->child->pipe_error)pipe->child->pipe_error=status;
}
static void sync_shutdown(uv_shutdown_t *request,int status){
  SyncPipe *pipe=request->data;
  if(status<0&&status!=UV_ENOTCONN&&!pipe->child->pipe_error)pipe->child->pipe_error=status;
}
static JSValue spawn_sync_child(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;
  if(argc<12||!JS_IsArray(argv[4]))return JS_ThrowTypeError(ctx,"Invalid synchronous child arguments");
  char *file=string_value(ctx,argv[0]),*cwd=NULL;char **args=NULL,**env=NULL;
  uv_stdio_container_t *stdio=NULL;SyncChild child={.status=-1};bool loop_initialized=false;
  JSValue result=JS_UNDEFINED;
  if(!file)goto cleanup;
  args=string_array(ctx,argv[1]);if(!args)goto cleanup;
  if(!file[0]||!args[0]){JS_ThrowTypeError(ctx,"Child executable and argv[0] required");goto cleanup;}
  if(!JS_IsNull(argv[2])){cwd=string_value(ctx,argv[2]);if(!cwd)goto cleanup;}
  if(!JS_IsNull(argv[3])){env=string_array(ctx,argv[3]);if(!env)goto cleanup;}
  JSValue length=JS_GetPropertyStr(ctx,argv[4],"length");uint32_t count;
  int converted=JS_ToUint32(ctx,&count,length);JS_FreeValue(ctx,length);if(converted<0)goto cleanup;
  if(count<3||count>INT_MAX){JS_ThrowRangeError(ctx,"Invalid child stdio count");goto cleanup;}
  double timeout;
  if(JS_ToFloat64(ctx,&timeout,argv[7])<0||JS_ToFloat64(ctx,&child.max_buffer,argv[8])<0||JS_ToInt32(ctx,&child.kill_signal,argv[9])<0)goto cleanup;
  if(!isfinite(timeout)||timeout<0||timeout>9007199254740991.||trunc(timeout)!=timeout||isnan(child.max_buffer)||child.max_buffer<0){JS_ThrowRangeError(ctx,"Invalid synchronous child limits");goto cleanup;}
  size_t input_length=0;uint8_t *input=NULL;
  if(!JS_IsNull(argv[6])){input=JS_GetUint8Array(ctx,&input_length,argv[6]);if(!input&&JS_HasException(ctx))goto cleanup;}
  if(input_length>UINT_MAX){JS_ThrowRangeError(ctx,"Child input is too large");goto cleanup;}
  child.count=(int)count;child.pipes=calloc(count,sizeof *child.pipes);stdio=calloc(count,sizeof *stdio);
  if(!child.pipes||!stdio){JS_ThrowOutOfMemory(ctx);goto cleanup;}
  int error=uv_loop_init(&child.loop);if(error<0){JS_Throw(ctx,uv_error(error));goto cleanup;}loop_initialized=true;
  for(uint32_t i=0;i<count;i++){
    JSValue value=JS_GetPropertyUint32(ctx,argv[4],i);int32_t mode;
    converted=JS_ToInt32(ctx,&mode,value);JS_FreeValue(ctx,value);if(converted<0)goto cleanup;
    if(mode==-2)stdio[i].flags=UV_IGNORE;
    else if(mode>=0){stdio[i].flags=UV_INHERIT_FD;stdio[i].data.fd=mode;}
    else if(mode==-1){
      SyncPipe *pipe=&child.pipes[i];pipe->child=&child;
      error=uv_pipe_init(&child.loop,&pipe->handle,0);if(error<0){child.error=error;goto complete;}
      pipe->initialized=true;pipe->handle.data=pipe;
      stdio[i].flags=UV_CREATE_PIPE|(i==0?UV_READABLE_PIPE:UV_WRITABLE_PIPE);stdio[i].data.stream=(uv_stream_t *)&pipe->handle;
    }else{JS_ThrowTypeError(ctx,"Invalid child stdio mode");goto cleanup;}
  }
  if(timeout>0){
    error=uv_timer_init(&child.loop,&child.timer);if(error<0){child.error=error;goto complete;}
    child.timer_initialized=true;child.timer.data=&child;uv_unref((uv_handle_t *)&child.timer);
    error=uv_timer_start(&child.timer,sync_timeout,(uint64_t)timeout,0);if(error<0){child.error=error;goto complete;}
  }
  uv_process_options_t options={.exit_cb=sync_exit,.file=file,.args=args,.env=env,.cwd=cwd,.flags=JS_ToBool(ctx,argv[5])?UV_PROCESS_DETACHED:0,.stdio_count=(int)count,.stdio=stdio};
  if(!child_credentials(ctx,argc,argv,10,&options))goto cleanup;
  error=uv_spawn(&child.loop,&child.process,&options);child.process.data=&child;
  if(error<0){child.error=error;goto complete;}child.spawned=true;
  for(uint32_t i=0;i<count;i++)if(child.pipes[i].initialized){
    SyncPipe *pipe=&child.pipes[i];
    if(i==0){
      if(input_length){
        uv_buf_t buffer=uv_buf_init((char *)input,(unsigned int)input_length);pipe->write.data=pipe;
        error=uv_write(&pipe->write,(uv_stream_t *)&pipe->handle,&buffer,1,sync_written);
        if(error<0){if(!child.pipe_error)child.pipe_error=error;sync_kill(&child);break;}
      }
      pipe->shutdown.data=pipe;error=uv_shutdown(&pipe->shutdown,(uv_stream_t *)&pipe->handle,sync_shutdown);
    }else error=uv_read_start((uv_stream_t *)&pipe->handle,sync_allocate,sync_read);
    if(error<0){if(!child.pipe_error)child.pipe_error=error;sync_kill(&child);break;}
  }
  uv_run(&child.loop,UV_RUN_DEFAULT);
complete:
  result=JS_NewObject(ctx);if(JS_IsException(result))goto cleanup;
  JS_SetPropertyStr(ctx,result,"pid",JS_NewInt32(ctx,child.spawned?child.process.pid:0));
  JS_SetPropertyStr(ctx,result,"status",child.status>=0&&!child.signal?JS_NewInt64(ctx,child.status):JS_NULL);
  const char *signal=child.signal?scr_signal_name(child.signal):NULL;
  JS_SetPropertyStr(ctx,result,"signal",child.signal?JS_NewString(ctx,signal?signal:"unknown"):JS_NULL);
  if(child.error||child.pipe_error)JS_SetPropertyStr(ctx,result,"error",uv_error(child.error?child.error:child.pipe_error));
  JSValue output=child.spawned?JS_NewArray(ctx):JS_NULL;
  if(JS_IsException(output))goto cleanup;
  if(child.spawned)for(int i=0;i<child.count;i++){
    SyncPipe *pipe=&child.pipes[i];JSValue value=i>0&&pipe->initialized?JS_NewUint8ArrayCopy(ctx,(uint8_t *)(pipe->bytes?pipe->bytes:""),pipe->length):JS_NULL;
    if(JS_IsException(value)||JS_SetPropertyUint32(ctx,output,(uint32_t)i,value)<0){JS_FreeValue(ctx,output);goto cleanup;}
  }
  JS_SetPropertyStr(ctx,result,"output",output);
cleanup:
  if(loop_initialized){
    sync_close_pipes(&child);
    if(child.timer_initialized)sync_close((uv_handle_t *)&child.timer);
    if(child.process.type==UV_PROCESS)sync_close((uv_handle_t *)&child.process);
    uv_run(&child.loop,UV_RUN_DEFAULT);
    if(uv_loop_close(&child.loop)){fputs("Synchronous child loop did not close\n",stderr);abort();}
  }
  if(child.pipes){for(int i=0;i<child.count;i++)free(child.pipes[i].bytes);free(child.pipes);}
  free(stdio);free(file);free(cwd);free_strings(args);free_strings(env);
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static JSValue sync_stderr(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc<1)return JS_ThrowTypeError(ctx,"Missing stderr buffer");
  size_t size;uint8_t *bytes=JS_GetUint8Array(ctx,&size,argv[0]);if(!bytes&&JS_HasException(ctx))return JS_EXCEPTION;
  while(size){ssize_t count=write(2,bytes,size);if(count<0){if(errno==EINTR)continue;return JS_Throw(ctx,uv_error(uv_translate_sys_error(errno)));}bytes+=count;size-=(size_t)count;}
  return JS_UNDEFINED;
}

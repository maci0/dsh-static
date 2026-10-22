/* Native codec state and worker ownership; Node error/concatenation rules follow src/node_zlib.cc (vendor/node/LICENSE). */
#include <limits.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uv.h>
#include <zlib.h>
#include <zstd.h>
#include <zstd_errors.h>
#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);

extern uv_loop_t *dsh_uv_loop(void);
extern void scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);
extern const char dsh_codecs_script[],dsh_codecs_script_end[];

typedef struct Codec {
  unsigned refs;
  bool compressing,busy,closed,initialized,complete,emitted,ignoring,reject,after_complete,pledge_checked;
  int kind,prefix_size,possible;
  uint64_t pledge,consumed;
  z_stream z;
  ZSTD_CCtx *compressor;
  ZSTD_DCtx *decoder;
  uint8_t *dictionary;
  size_t dictionary_size;
} Codec;
typedef struct CodecJob {
  uv_work_t work;
  JSContext *ctx;
  JSValue callback;
  Codec *codec;
  uint8_t *input,*output;
  size_t length,used,capacity,limit,consumed;
  int flush,error;
  const char *code;
  char message[160];
  struct CodecJob *next;
} CodecJob;
static _Thread_local JSClassID codec_class;
static _Thread_local CodecJob *pending;
static _Thread_local bool stopping;

#define ZSTD_ERRORS(V) \
 V(no_error) V(GENERIC) V(prefix_unknown) V(version_unsupported) V(frameParameter_unsupported) \
 V(frameParameter_windowTooLarge) V(corruption_detected) V(checksum_wrong) V(literals_headerWrong) \
 V(dictionary_corrupted) V(dictionary_wrong) V(dictionaryCreation_failed) V(parameter_unsupported) \
 V(parameter_combination_unsupported) V(parameter_outOfBound) V(tableLog_tooLarge) V(maxSymbolValue_tooLarge) \
 V(maxSymbolValue_tooSmall) V(stabilityCondition_notRespected) V(stage_wrong) V(init_missing) \
 V(memory_allocation) V(workSpace_tooSmall) V(dstSize_tooSmall) V(srcSize_wrong) V(dstBuffer_null) \
 V(noForwardProgress_destFull) V(noForwardProgress_inputEmpty)
static const char *zstd_code(ZSTD_ErrorCode error) {
  switch(error) {
#define CASE(name) case ZSTD_error_##name: return "ZSTD_error_" #name;
    ZSTD_ERRORS(CASE)
#undef CASE
    default: return "ZSTD_error_GENERIC";
  }
}
static const char *zlib_code(int error) {
  switch(error) {
    case Z_NEED_DICT:return "Z_NEED_DICT"; case Z_STREAM_ERROR:return "Z_STREAM_ERROR";
    case Z_DATA_ERROR:return "Z_DATA_ERROR"; case Z_MEM_ERROR:return "Z_MEM_ERROR";
    case Z_BUF_ERROR:return "Z_BUF_ERROR"; case Z_VERSION_ERROR:return "Z_VERSION_ERROR";
    default:return "Z_ERRNO";
  }
}
static void close_codec(Codec *codec) {
  if(codec->initialized){if(codec->compressing)deflateEnd(&codec->z);else inflateEnd(&codec->z);codec->initialized=false;}
  ZSTD_freeCCtx(codec->compressor);codec->compressor=NULL;
  ZSTD_freeDCtx(codec->decoder);codec->decoder=NULL;
}
static void release_codec(Codec *codec) {
  if(codec&&--codec->refs==0){close_codec(codec);free(codec->dictionary);free(codec);}
}
static void finalize_codec(JSRuntime *runtime,JSValue value){(void)runtime;release_codec(JS_GetOpaque(value,codec_class));}
static JSValue error_value(JSContext *ctx,const char *code,int error,const char *message) {
  JSValue value;
  if(!strcmp(code,"ERR_BUFFER_TOO_LARGE")){JS_ThrowRangeError(ctx,"%s",message);value=JS_GetException(ctx);}
  else if(!strcmp(code,"ERR_TRAILING_JUNK_AFTER_STREAM_END")){JS_ThrowTypeError(ctx,"%s",message);value=JS_GetException(ctx);}
  else value=JS_NewError(ctx);
  if(JS_IsException(value))return value;
  if(JS_SetPropertyStr(ctx,value,"message",JS_NewString(ctx,message))<0||JS_SetPropertyStr(ctx,value,"code",JS_NewString(ctx,code))<0||
     (error!=INT_MIN&&JS_SetPropertyStr(ctx,value,"errno",JS_NewInt32(ctx,error))<0)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}
  return value;
}
static JSValue throw_error(JSContext *ctx,const char *code,int error,const char *message) {
  JSValue value=error_value(ctx,code,error,message);return JS_IsException(value)?value:JS_Throw(ctx,value);
}
static void fail_job(CodecJob *job,const char *code,int error,const char *message) {
  job->code=code;job->error=error;snprintf(job->message,sizeof job->message,"%s",message);
}
static bool append_output(CodecJob *job,const void *data,size_t length) {
  if(length>job->limit-job->used){char message[128];snprintf(message,sizeof message,"Cannot create a Buffer larger than %zu bytes",job->limit);fail_job(job,"ERR_BUFFER_TOO_LARGE",INT_MIN,message);return false;}
  if(job->used+length>job->capacity){
    size_t capacity=job->capacity?job->capacity:16384;
    while(capacity<job->used+length){if(capacity>SIZE_MAX/2){capacity=job->used+length;break;}capacity*=2;}
    if(capacity>job->limit)capacity=job->limit;
    void *memory=realloc(job->output,capacity);
    if(!memory){fail_job(job,"ERR_MEMORY_ALLOCATION_FAILED",INT_MIN,"Cannot allocate codec output");return false;}
    job->output=memory;job->capacity=capacity;
  }
  if(length)memcpy(job->output+job->used,data,length);
  job->used+=length;return true;
}
static bool zstd_failure(CodecJob *job,size_t status) {
  if(!ZSTD_isError(status))return false;
  ZSTD_ErrorCode error=ZSTD_getErrorCode(status);fail_job(job,zstd_code(error),error,ZSTD_getErrorString(error));return true;
}
static void process_zstd(CodecJob *job) {
  Codec *codec=job->codec;
  ZSTD_inBuffer input={job->input,job->length,0};
  uint8_t bytes[16384];
  if(!codec->compressing&&codec->ignoring)return;
  if(!codec->compressing&&codec->complete&&!input.size)return;
  for(;;){
    if(!codec->compressing&&codec->complete&&input.pos<input.size){codec->after_complete=true;codec->prefix_size=0;codec->possible=3;codec->complete=false;}
    if(!codec->compressing&&codec->after_complete&&codec->prefix_size<4){
      static const uint8_t magic[]={0x28,0xb5,0x2f,0xfd},skip[]={0x50,0x2a,0x4d,0x18};
      size_t offset=0;
      while(codec->prefix_size<4&&input.pos+offset<input.size){int index=codec->prefix_size++;uint8_t byte=job->input[input.pos+offset++];
        if(byte!=magic[index])codec->possible&=~1;
        if((index==0&&(byte&0xf0)!=skip[0])||(index!=0&&byte!=skip[index]))codec->possible&=~2;
      }
      if(!codec->possible){
        codec->complete=true;codec->after_complete=false;
        if(codec->reject)fail_job(job,"ERR_TRAILING_JUNK_AFTER_STREAM_END",INT_MIN,"Trailing junk found after the end of the compressed stream");else codec->ignoring=true;
        break;
      }
    }
    ZSTD_outBuffer output={bytes,sizeof bytes,0};
    size_t before=input.pos;
    size_t status=codec->compressing?ZSTD_compressStream2(codec->compressor,&output,&input,(ZSTD_EndDirective)job->flush):ZSTD_decompressStream(codec->decoder,&output,&input);
    codec->consumed+=input.pos-before;
    if(zstd_failure(job,status)||!append_output(job,bytes,output.pos))break;
    if(codec->compressing){
      if(output.pos)codec->emitted=true;
      codec->complete=status==0&&job->flush==ZSTD_e_end;
      if(codec->complete){
        codec->emitted=false;
        if(!codec->pledge_checked&&codec->pledge!=ZSTD_CONTENTSIZE_UNKNOWN){
          codec->pledge_checked=true;
          if(codec->consumed!=codec->pledge){fail_job(job,"ZSTD_error_srcSize_wrong",ZSTD_error_srcSize_wrong,ZSTD_getErrorString(ZSTD_error_srcSize_wrong));break;}
        }
      }
      if(input.pos==input.size&&(job->flush==ZSTD_e_continue||status==0))break;
    }else{
      codec->complete=status==0;
      if(codec->complete)codec->after_complete=false;
      if(input.pos==input.size&&output.pos<sizeof bytes)break;
    }
    if(input.pos==before&&output.pos==0){fail_job(job,"Z_BUF_ERROR",Z_BUF_ERROR,"unexpected end of file");break;}
  }
  job->consumed=input.pos;
  if(!job->code&&!codec->compressing&&job->flush==ZSTD_e_end&&!codec->complete){
    if(codec->after_complete&&codec->prefix_size<4){
      if(codec->reject)fail_job(job,"ERR_TRAILING_JUNK_AFTER_STREAM_END",INT_MIN,"Trailing junk found after the end of the compressed stream");
    }else fail_job(job,"Z_BUF_ERROR",Z_BUF_ERROR,"unexpected end of file");
  }
}
static void process_zlib(CodecJob *job) {
  Codec *codec=job->codec;z_stream *stream=&codec->z;
  stream->next_in=job->input;stream->avail_in=(uInt)job->length;
  uint8_t bytes[16384];
  if(codec->ignoring)return;
  for(;;){
    if(codec->complete&&!codec->compressing){
      bool gzip=codec->kind==2||(codec->kind==3&&stream->state&&codec->possible==2);
      if(!stream->avail_in)break;
      if(gzip&&stream->next_in[0]==0){codec->ignoring=true;break;}
      if(gzip&&!codec->reject){inflateReset(stream);codec->complete=false;}
      else{
        if(codec->reject)fail_job(job,"ERR_TRAILING_JUNK_AFTER_STREAM_END",INT_MIN,"Trailing junk found after the end of the compressed stream");else codec->ignoring=true;
        break;
      }
    }
    if(codec->kind==3&&codec->possible==0&&stream->avail_in){codec->possible=stream->next_in[0]==0x1f?2:1;}
    stream->next_out=bytes;stream->avail_out=sizeof bytes;
    uInt before=stream->avail_in;
    int status=codec->compressing?deflate(stream,job->flush):inflate(stream,job->flush);
    if(status==Z_NEED_DICT&&codec->dictionary_size){
      status=inflateSetDictionary(stream,codec->dictionary,(uInt)codec->dictionary_size);
      if(status==Z_OK)continue;
      status=Z_NEED_DICT;
    }
    if(status!=Z_OK&&status!=Z_STREAM_END&&status!=Z_BUF_ERROR){
      const char *message=status==Z_NEED_DICT?(codec->dictionary_size?"Bad dictionary":"Missing dictionary"):stream->msg?stream->msg:"Zlib error";
      fail_job(job,zlib_code(status),status,message);break;
    }
    size_t produced=sizeof bytes-stream->avail_out;
    if(!append_output(job,bytes,produced))break;
    if(produced)codec->emitted=true;
    codec->complete=status==Z_STREAM_END;
    if(codec->complete&&codec->compressing){codec->emitted=false;break;}
    if(codec->complete&&!codec->compressing){if(stream->avail_in)continue;break;}
    if(stream->avail_in==0&&stream->avail_out!=0){
      if(job->flush==Z_FINISH)fail_job(job,"Z_BUF_ERROR",Z_BUF_ERROR,stream->msg?stream->msg:"unexpected end of file");
      break;
    }
    if(before==stream->avail_in&&!produced){if(job->flush==Z_FINISH)fail_job(job,"Z_BUF_ERROR",Z_BUF_ERROR,"unexpected end of file");break;}
  }
  job->consumed=job->length-stream->avail_in;
}
static void process_job(uv_work_t *work){CodecJob *job=work->data;if(job->codec->kind==4)process_zstd(job);else process_zlib(job);}
static JSValue result_value(CodecJob *job) {
  if(job->code)return throw_error(job->ctx,job->code,job->error,job->message);
  JSValue result=JS_NewArray(job->ctx);
  if(JS_IsException(result))return result;
  if(JS_SetPropertyUint32(job->ctx,result,0,JS_NewUint8ArrayCopy(job->ctx,job->output,job->used))<0||
     JS_SetPropertyUint32(job->ctx,result,1,JS_NewInt64(job->ctx,job->consumed))<0){JS_FreeValue(job->ctx,result);return JS_EXCEPTION;}
  return result;
}
static void free_job(CodecJob *job){release_codec(job->codec);free(job->input);free(job->output);free(job);}
static void job_done(uv_work_t *work,int status) {
  CodecJob *job=work->data;
  CodecJob **link=&pending;while(*link&&*link!=job)link=&(*link)->next;if(*link)*link=job->next;
  job->codec->busy=false;
  if(!stopping){
    JSValue error=JS_NULL,value=JS_UNDEFINED;
    if(status<0)error=error_value(job->ctx,"ERR_ZLIB_BINDING_CLOSED",INT_MIN,"Codec work was cancelled");
    else if(job->code)error=error_value(job->ctx,job->code,job->error,job->message);
    else if(job->codec->closed)error=error_value(job->ctx,"ERR_ZLIB_BINDING_CLOSED",INT_MIN,"Codec is closed");
    else value=result_value(job);
    if(JS_IsException(error)||JS_IsException(value)||JS_HasException(job->ctx)){scr_island_bridge_exception();uv_stop(dsh_uv_loop());}
    else if(!scr_exc_pending()){
      JSValue args[]={error,value};JSValue returned=JS_Call(job->ctx,job->callback,JS_UNDEFINED,2,args);
      if(JS_IsException(returned)){scr_island_bridge_exception();uv_stop(dsh_uv_loop());}JS_FreeValue(job->ctx,returned);
    }
    JS_FreeValue(job->ctx,error);JS_FreeValue(job->ctx,value);JS_FreeValue(job->ctx,job->callback);
  }
  if(job->codec->closed)close_codec(job->codec);
  free_job(job);
}
static bool integer(JSContext *ctx,JSValueConst value,int64_t min,int64_t max,int64_t *result) {
  double number;
  if(!JS_IsNumber(value)||JS_ToFloat64(ctx,&number,value)<0||!isfinite(number)||trunc(number)!=number||number<min||number>max){JS_ThrowTypeError(ctx,"Invalid native codec integer");return false;}
  *result=(int64_t)number;return true;
}
static bool option(JSContext *ctx,JSValueConst options,const char *key,int64_t min,int64_t max,int64_t *result) {
  JSValue value=JS_GetPropertyStr(ctx,options,key);bool ok=!JS_IsException(value)&&integer(ctx,value,min,max,result);JS_FreeValue(ctx,value);return ok;
}
static JSValue create_codec(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  int64_t kind,enc,level,window,mem,strategy;
  if(argc<3||!integer(ctx,argv[0],0,4,&kind)||!integer(ctx,argv[1],0,1,&enc)||!JS_IsObject(argv[2]))return JS_ThrowTypeError(ctx,"Invalid native codec config");
  Codec *codec=calloc(1,sizeof *codec);if(!codec)return JS_ThrowOutOfMemory(ctx);
  codec->refs=1;codec->kind=(int)kind;codec->compressing=enc;codec->pledge=ZSTD_CONTENTSIZE_UNKNOWN;
  JSValue value=JS_GetPropertyStr(ctx,argv[2],"reject");codec->reject=JS_ToBool(ctx,value);JS_FreeValue(ctx,value);
  value=JS_GetPropertyStr(ctx,argv[2],"dictionary");
  if(!JS_IsNull(value)){
    size_t length;uint8_t *data=JS_GetUint8Array(ctx,&length,value);
    if((!data&&JS_HasException(ctx))||length>UINT_MAX){JS_FreeValue(ctx,value);goto fail;}
    codec->dictionary=malloc(length?length:1);if(!codec->dictionary){JS_FreeValue(ctx,value);JS_ThrowOutOfMemory(ctx);goto fail;}
    if(length)memcpy(codec->dictionary,data,length);codec->dictionary_size=length;
  }
  JS_FreeValue(ctx,value);
  if(kind==4){
    if(enc)codec->compressor=ZSTD_createCCtx();else codec->decoder=ZSTD_createDCtx();
    if((enc&&!codec->compressor)||(!enc&&!codec->decoder)){JS_ThrowOutOfMemory(ctx);goto fail;}
    value=JS_GetPropertyStr(ctx,argv[2],"params");
    if(JS_IsException(value))goto fail;
    if(!JS_IsArray(value)){JS_FreeValue(ctx,value);JS_ThrowTypeError(ctx,"Invalid native codec parameters");goto fail;}
    JSValue length_value=JS_GetPropertyStr(ctx,value,"length");uint32_t length;
    if(JS_IsException(length_value)||JS_ToUint32(ctx,&length,length_value)<0){JS_FreeValue(ctx,length_value);JS_FreeValue(ctx,value);goto fail;}JS_FreeValue(ctx,length_value);
    if(length%2){JS_FreeValue(ctx,value);JS_ThrowTypeError(ctx,"Invalid native codec parameter pairs");goto fail;}
    for(uint32_t i=0;i<length;i+=2){
      JSValue key=JS_GetPropertyUint32(ctx,value,i),val=JS_GetPropertyUint32(ctx,value,i+1);int64_t k,v;
      bool valid=integer(ctx,key,0,INT_MAX,&k)&&integer(ctx,val,INT_MIN,INT_MAX,&v);JS_FreeValue(ctx,key);JS_FreeValue(ctx,val);
      if(!valid){JS_FreeValue(ctx,value);goto fail;}
      size_t status=enc?ZSTD_CCtx_setParameter(codec->compressor,(ZSTD_cParameter)k,(int)v):ZSTD_DCtx_setParameter(codec->decoder,(ZSTD_dParameter)k,(int)v);
      if(ZSTD_isError(status)){JS_FreeValue(ctx,value);throw_error(ctx,"ERR_ZSTD_PARAM_SET_FAILED",-1,"Setting parameter failed");goto fail;}
    }
    JS_FreeValue(ctx,value);
    value=JS_GetPropertyStr(ctx,argv[2],"pledgedSrcSize");
    if(!JS_IsNull(value)){int64_t pledge;if(!integer(ctx,value,0,INT64_C(9007199254740991),&pledge)){JS_FreeValue(ctx,value);goto fail;}codec->pledge=(uint64_t)pledge;}
    JS_FreeValue(ctx,value);
    size_t status=enc?ZSTD_CCtx_setPledgedSrcSize(codec->compressor,codec->pledge):0;
    if(!ZSTD_isError(status)&&codec->dictionary_size)status=enc?ZSTD_CCtx_loadDictionary(codec->compressor,codec->dictionary,codec->dictionary_size):ZSTD_DCtx_loadDictionary(codec->decoder,codec->dictionary,codec->dictionary_size);
    if(ZSTD_isError(status)){throw_error(ctx,"ERR_ZLIB_DICTIONARY_LOAD_FAILED",-1,"Failed to load zstd dictionary");goto fail;}
  }else{
    if(!option(ctx,argv[2],"level",-1,9,&level)||!option(ctx,argv[2],"windowBits",0,15,&window)||!option(ctx,argv[2],"memLevel",1,9,&mem)||!option(ctx,argv[2],"strategy",0,4,&strategy))goto fail;
    int bits=kind==1?-(int)window:kind==2?(int)window+16:kind==3?(int)window+32:(int)window;
    int status=enc?deflateInit2(&codec->z,(int)level,Z_DEFLATED,bits,(int)mem,(int)strategy):inflateInit2(&codec->z,bits);
    if(status!=Z_OK){throw_error(ctx,zlib_code(status),status,"Zlib initialization failed");goto fail;}codec->initialized=true;
    if(codec->dictionary_size&&(enc||kind==1)){
      status=enc?deflateSetDictionary(&codec->z,codec->dictionary,(uInt)codec->dictionary_size):inflateSetDictionary(&codec->z,codec->dictionary,(uInt)codec->dictionary_size);
      if(status!=Z_OK){throw_error(ctx,zlib_code(status),status,"Failed to set dictionary");goto fail;}
    }
  }
  value=JS_NewObjectClass(ctx,codec_class);if(JS_IsException(value))goto fail;JS_SetOpaque(value,codec);return value;
fail:
  release_codec(codec);return JS_EXCEPTION;
}
static JSValue update_codec(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int64_t flush,limit;
  Codec *codec=argc?JS_GetOpaque2(ctx,argv[0],codec_class):NULL;
  if(!codec||argc<5)return JS_ThrowTypeError(ctx,"Invalid native codec update");
  if(codec->closed)return throw_error(ctx,"ERR_ZLIB_BINDING_CLOSED",INT_MIN,"Codec is closed");
  if(codec->busy)return throw_error(ctx,"ERR_INVALID_STATE",INT_MIN,"Codec already has pending work");
  if(!integer(ctx,argv[2],0,codec->kind==4?2:6,&flush)||!integer(ctx,argv[3],1,INT64_C(9007199254740991),&limit))return JS_EXCEPTION;
  bool async=!JS_IsNull(argv[4]);if(async&&!JS_IsFunction(ctx,argv[4]))return JS_ThrowTypeError(ctx,"Invalid native codec callback");
  size_t length;uint8_t *data=JS_GetUint8Array(ctx,&length,argv[1]);if((!data&&JS_HasException(ctx))||length>UINT_MAX)return JS_ThrowRangeError(ctx,"Invalid native codec input");
  CodecJob *job=calloc(1,sizeof *job);if(!job)return JS_ThrowOutOfMemory(ctx);
  job->input=malloc(length?length:1);if(!job->input){free(job);return JS_ThrowOutOfMemory(ctx);}
  if(length)memcpy(job->input,data,length);job->length=length;job->limit=(size_t)limit;job->flush=(int)flush;
  codec->refs++;codec->busy=true;job->codec=codec;job->ctx=ctx;job->work.data=job;
  if(!async){process_job(&job->work);codec->busy=false;JSValue result=result_value(job);free_job(job);return result;}
  job->callback=dsh_async_context_bind(ctx,argv[4]);
  if(JS_IsException(job->callback)){codec->busy=false;free_job(job);return JS_EXCEPTION;}
  int error=uv_queue_work(dsh_uv_loop(),&job->work,process_job,job_done);
  if(error<0){codec->busy=false;JS_FreeValue(ctx,job->callback);free_job(job);return throw_error(ctx,"ERR_ZLIB_INITIALIZATION_FAILED",error,uv_strerror(error));}
  job->next=pending;pending=job;return JS_UNDEFINED;
}
static JSValue codec_close(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;Codec *codec=argc?JS_GetOpaque2(ctx,argv[0],codec_class):NULL;
  if(!codec)return JS_ThrowTypeError(ctx,"Missing native codec");codec->closed=true;if(!codec->busy)close_codec(codec);return JS_UNDEFINED;
}
static JSValue codec_reset(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;Codec *codec=argc?JS_GetOpaque2(ctx,argv[0],codec_class):NULL;
  if(!codec)return JS_ThrowTypeError(ctx,"Missing native codec");
  if(codec->closed||codec->busy)return throw_error(ctx,"ERR_INVALID_STATE",INT_MIN,"Codec is closed or busy");
  if(codec->compressing&&codec->emitted&&!codec->complete&&(codec->kind==2||codec->kind==4))return throw_error(ctx,"ERR_ZLIB_INCOMPLETE_FRAME",codec->kind==4?60:Z_STREAM_ERROR,"Cannot reset an incomplete compressed frame");
  if(codec->kind==4){
    size_t status=codec->compressing?ZSTD_CCtx_reset(codec->compressor,ZSTD_reset_session_only):ZSTD_DCtx_reset(codec->decoder,ZSTD_reset_session_only);
    if(codec->compressing&&!ZSTD_isError(status))status=ZSTD_CCtx_setPledgedSrcSize(codec->compressor,codec->pledge);
    if(ZSTD_isError(status))return throw_error(ctx,zstd_code(ZSTD_getErrorCode(status)),ZSTD_getErrorCode(status),ZSTD_getErrorName(status));
  }else{
    int status=codec->compressing?deflateReset(&codec->z):inflateReset(&codec->z);
    if(status!=Z_OK)return throw_error(ctx,zlib_code(status),status,"Codec reset failed");
    if(codec->dictionary_size&&(codec->compressing||codec->kind==1)){
      status=codec->compressing?deflateSetDictionary(&codec->z,codec->dictionary,(uInt)codec->dictionary_size):inflateSetDictionary(&codec->z,codec->dictionary,(uInt)codec->dictionary_size);
      if(status!=Z_OK)return throw_error(ctx,zlib_code(status),status,"Codec dictionary reset failed");
    }
  }
  codec->complete=false;codec->consumed=0;codec->pledge_checked=false;codec->emitted=false;codec->ignoring=false;codec->after_complete=false;codec->prefix_size=0;codec->possible=0;return JS_UNDEFINED;
}
static JSValue codec_crc(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;int64_t previous;
  if(argc<2||!integer(ctx,argv[1],0,UINT_MAX,&previous))return JS_EXCEPTION;
  size_t length;uint8_t *data=JS_GetUint8Array(ctx,&length,argv[0]);if(!data&&JS_HasException(ctx))return JS_EXCEPTION;
  return JS_NewUint32(ctx,(uint32_t)crc32_z((uLong)previous,data,length));
}
static JSValue codec_versions(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;(void)argv;JSValue result=JS_NewObject(ctx);
  JS_SetPropertyStr(ctx,result,"zlib",JS_NewString(ctx,zlibVersion()));JS_SetPropertyStr(ctx,result,"zstd",JS_NewString(ctx,ZSTD_versionString()));return result;
}
static JSValue codec_constants(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;(void)argc;(void)argv;JSValue result=JS_NewObject(ctx);
#define C(name) JS_SetPropertyStr(ctx,result,#name,JS_NewInt32(ctx,name));
  C(Z_NO_FLUSH) C(Z_PARTIAL_FLUSH) C(Z_SYNC_FLUSH) C(Z_FULL_FLUSH) C(Z_FINISH) C(Z_BLOCK) C(Z_TREES)
  C(Z_OK) C(Z_STREAM_END) C(Z_NEED_DICT) C(Z_ERRNO) C(Z_STREAM_ERROR) C(Z_DATA_ERROR) C(Z_MEM_ERROR) C(Z_BUF_ERROR) C(Z_VERSION_ERROR)
  C(Z_NO_COMPRESSION) C(Z_BEST_SPEED) C(Z_BEST_COMPRESSION) C(Z_DEFAULT_COMPRESSION) C(Z_FILTERED) C(Z_HUFFMAN_ONLY) C(Z_RLE) C(Z_FIXED) C(Z_DEFAULT_STRATEGY) C(ZLIB_VERNUM)
  C(ZSTD_e_continue) C(ZSTD_e_flush) C(ZSTD_e_end) C(ZSTD_fast) C(ZSTD_dfast) C(ZSTD_greedy) C(ZSTD_lazy) C(ZSTD_lazy2) C(ZSTD_btlazy2) C(ZSTD_btopt) C(ZSTD_btultra) C(ZSTD_btultra2)
  C(ZSTD_c_compressionLevel) C(ZSTD_c_windowLog) C(ZSTD_c_hashLog) C(ZSTD_c_chainLog) C(ZSTD_c_searchLog) C(ZSTD_c_minMatch) C(ZSTD_c_targetLength) C(ZSTD_c_strategy)
  C(ZSTD_c_enableLongDistanceMatching) C(ZSTD_c_ldmHashLog) C(ZSTD_c_ldmMinMatch) C(ZSTD_c_ldmBucketSizeLog) C(ZSTD_c_ldmHashRateLog)
  C(ZSTD_c_contentSizeFlag) C(ZSTD_c_checksumFlag) C(ZSTD_c_dictIDFlag) C(ZSTD_c_nbWorkers) C(ZSTD_c_jobSize) C(ZSTD_c_overlapLog) C(ZSTD_d_windowLogMax)
#undef C
#define E(name) JS_SetPropertyStr(ctx,result,"ZSTD_error_" #name,JS_NewInt32(ctx,ZSTD_error_##name));
  ZSTD_ERRORS(E)
#undef E
  JS_SetPropertyStr(ctx,result,"ZSTD_CLEVEL_DEFAULT",JS_NewInt32(ctx,ZSTD_CLEVEL_DEFAULT));return result;
}
void dsh_codecs_teardown(JSContext *ctx){
  stopping=true;for(CodecJob *job=pending;job;job=job->next){JS_FreeValue(ctx,job->callback);job->callback=JS_UNDEFINED;uv_cancel((uv_req_t *)&job->work);}
  // The owning loop drains running work before the engine releases native codecs.
}
int dsh_codecs_install(JSContext *ctx,JSValue host){
  JSClassDef definition={.class_name="DshCodec",.finalizer=finalize_codec};JS_NewClassID(JS_GetRuntime(ctx),&codec_class);
  if(JS_NewClass(JS_GetRuntime(ctx),codec_class,&definition)<0)return -1;
  JS_SetPropertyStr(ctx,host,"codecCreate",JS_NewCFunction(ctx,create_codec,"codecCreate",3));
  JS_SetPropertyStr(ctx,host,"codecUpdate",JS_NewCFunction(ctx,update_codec,"codecUpdate",5));
  JS_SetPropertyStr(ctx,host,"codecClose",JS_NewCFunction(ctx,codec_close,"codecClose",1));
  JS_SetPropertyStr(ctx,host,"codecReset",JS_NewCFunction(ctx,codec_reset,"codecReset",1));
  JS_SetPropertyStr(ctx,host,"codecCrc",JS_NewCFunction(ctx,codec_crc,"codecCrc",2));
  JS_SetPropertyStr(ctx,host,"codecConstants",JS_NewCFunction(ctx,codec_constants,"codecConstants",0));
  JS_SetPropertyStr(ctx,host,"codecVersions",JS_NewCFunction(ctx,codec_versions,"codecVersions",0));
  if(JS_HasException(ctx))return -1;
  JSValue factory=JS_Eval(ctx,dsh_codecs_script,dsh_codecs_script_end-dsh_codecs_script,"<native-codecs>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;return JS_SetPropertyStr(ctx,host,"codecsFactory",factory)<0?-1:0;
}

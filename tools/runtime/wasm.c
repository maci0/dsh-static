#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wasm_export.h>
#include "quickjs.h"

extern const char dsh_wasm_script[],dsh_wasm_script_end[];
static _Thread_local JSClassID module_class,instance_class,function_class;
static _Thread_local JSValue errors[3]={JS_UNDEFINED,JS_UNDEFINED,JS_UNDEFINED};
static _Thread_local bool initialized;
typedef struct {uint8_t *bytes,*loaded;size_t size;wasm_module_t module;} Module;
typedef struct Instance Instance;
typedef struct Import {wasm_func_type_t type;JSValue callback;Instance *owner;struct Import *next;} Import;
typedef struct Function {JSValue owner;wasm_function_inst_t function;} Function;
typedef struct CachedFunction {wasm_function_inst_t function;JSValue wrapper;struct CachedFunction *next;} CachedFunction;
struct Instance {JSContext *ctx;JSValue module,buffer,exception;bool has_exception;wasm_module_inst_t instance;wasm_exec_env_t env;Import *imports;CachedFunction *functions;Instance *next;};
static _Thread_local Instance *instances;
extern bool dsh_wamr_bind_function(wasm_module_t,uint32_t,void (*)(wasm_exec_env_t,uint64_t *),void *);
extern wasm_function_inst_t dsh_wamr_table_function(wasm_module_inst_t,const wasm_table_inst_t *,uint32_t);

static JSValue wasm_error(JSContext *ctx,int kind,const char *message){
 JSValue text=JS_NewString(ctx,message),error=JS_CallConstructor(ctx,errors[kind],1,&text);JS_FreeValue(ctx,text);
 return JS_IsException(error)?error:JS_Throw(ctx,error);
}
static JSValue unsupported(JSContext *ctx,const char *message){
 JSValue error=JS_NewError(ctx);if(JS_IsException(error))return error;
 if(JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,message))<0||JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,"ERR_NOT_IMPLEMENTED"))<0){JS_FreeValue(ctx,error);return JS_EXCEPTION;}
 return JS_Throw(ctx,error);
}
static bool numeric(wasm_valkind_t kind){return kind==WASM_I32||kind==WASM_I64||kind==WASM_F32||kind==WASM_F64;}
static JSValue from_wasm(JSContext *ctx,const wasm_val_t *value){
 switch(value->kind){case WASM_I32:return JS_NewInt32(ctx,value->of.i32);case WASM_I64:return JS_NewBigInt64(ctx,value->of.i64);case WASM_F32:return JS_NewFloat64(ctx,value->of.f32);case WASM_F64:return JS_NewFloat64(ctx,value->of.f64);default:return unsupported(ctx,"WebAssembly reference and vector values are not implemented");}
}
static bool to_wasm(JSContext *ctx,JSValueConst value,wasm_valkind_t kind,wasm_val_t *out){
 out->kind=kind;double number;
 switch(kind){case WASM_I32:return JS_ToInt32(ctx,&out->of.i32,value)==0;case WASM_I64:return JS_ToBigInt64(ctx,&out->of.i64,value)==0;case WASM_F32:if(JS_ToFloat64(ctx,&number,value)<0)return false;out->of.f32=(float)number;return true;case WASM_F64:return JS_ToFloat64(ctx,&out->of.f64,value)==0;default:unsupported(ctx,"WebAssembly reference and vector values are not implemented");return false;}
}
static void module_finalizer(JSRuntime *rt,JSValue value){Module *m=JS_GetOpaque(value,module_class);if(m){if(m->module)wasm_runtime_unload(m->module);js_free_rt(rt,m->loaded);js_free_rt(rt,m->bytes);js_free_rt(rt,m);}}
static void instance_finalizer(JSRuntime *rt,JSValue value){
 Instance *i=JS_GetOpaque(value,instance_class);if(!i)return;
 Instance **link=&instances;while(*link&&*link!=i)link=&(*link)->next;if(*link)*link=i->next;
 if(i->env)wasm_runtime_destroy_exec_env(i->env);if(i->instance)wasm_runtime_deinstantiate(i->instance);
 Import *item=i->imports;while(item){Import *next=item->next;JS_FreeValueRT(rt,item->callback);js_free_rt(rt,item);item=next;}
 CachedFunction *entry=i->functions;while(entry){CachedFunction *next=entry->next;JS_FreeValueRT(rt,entry->wrapper);js_free_rt(rt,entry);entry=next;}
 JS_FreeValueRT(rt,i->buffer);JS_FreeValueRT(rt,i->exception);JS_FreeValueRT(rt,i->module);js_free_rt(rt,i);
}
static void instance_mark(JSRuntime *rt,JSValue value,JS_MarkFunc *mark){
 Instance *i=JS_GetOpaque(value,instance_class);if(!i)return;
 JS_MarkValue(rt,i->module,mark);JS_MarkValue(rt,i->buffer,mark);JS_MarkValue(rt,i->exception,mark);
 for(Import *item=i->imports;item;item=item->next)JS_MarkValue(rt,item->callback,mark);
 for(CachedFunction *item=i->functions;item;item=item->next)JS_MarkValue(rt,item->wrapper,mark);
}
static void function_finalizer(JSRuntime *rt,JSValue value){Function *f=JS_GetOpaque(value,function_class);if(f){JS_FreeValueRT(rt,f->owner);js_free_rt(rt,f);}}
static void function_mark(JSRuntime *rt,JSValue value,JS_MarkFunc *mark){Function *f=JS_GetOpaque(value,function_class);if(f)JS_MarkValue(rt,f->owner,mark);}
static JSValue load_module(JSContext *ctx,const uint8_t *bytes,size_t size){
 if(size>UINT32_MAX)return wasm_error(ctx,0,"WebAssembly module exceeds the engine's 32-bit input limit");
 JSValue object=JS_NewObjectClass(ctx,module_class);if(JS_IsException(object))return object;
 Module *m=js_mallocz(ctx,sizeof *m);if(!m){JS_FreeValue(ctx,object);return JS_EXCEPTION;}JS_SetOpaque(object,m);
 m->bytes=js_malloc(ctx,size?size:1);m->loaded=js_malloc(ctx,size?size:1);if(!m->bytes||!m->loaded){JS_FreeValue(ctx,object);return JS_EXCEPTION;}if(size){memcpy(m->bytes,bytes,size);memcpy(m->loaded,bytes,size);}m->size=size;
 /* WAMR rewrites its load buffer; future instances need the original bytes. */
 char error[256];LoadArgs options={0};options.no_resolve=true;m->module=wasm_runtime_load_ex(m->loaded,(uint32_t)size,&options,error,sizeof error);
 if(!m->module){JS_FreeValue(ctx,object);return wasm_error(ctx,0,error);}return object;
}
static JSValue new_module(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;size_t size;uint8_t *bytes=JS_GetUint8Array(ctx,&size,argv[0]);if(!bytes&&JS_HasException(ctx))return JS_EXCEPTION;return load_module(ctx,bytes,size);
}
static const char *kind_name(wasm_import_export_kind_t kind){switch(kind){case WASM_IMPORT_EXPORT_KIND_FUNC:return "function";case WASM_IMPORT_EXPORT_KIND_TABLE:return "table";case WASM_IMPORT_EXPORT_KIND_MEMORY:return "memory";case WASM_IMPORT_EXPORT_KIND_GLOBAL:return "global";default:return "unknown";}}
static JSValue module_info(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;Module *m=JS_GetOpaque2(ctx,argv[0],module_class);if(!m)return JS_EXCEPTION;bool imports=JS_ToBool(ctx,argv[1]);int32_t count=imports?wasm_runtime_get_import_count(m->module):wasm_runtime_get_export_count(m->module);JSValue array=JS_NewArray(ctx);if(JS_IsException(array))return array;
 for(int32_t n=0;n<count;n++){
  JSValue item=JS_NewObject(ctx);if(JS_IsException(item)){JS_FreeValue(ctx,array);return item;}const char *name;wasm_import_export_kind_t kind;
  if(imports){wasm_import_t value;wasm_runtime_get_import_type(m->module,n,&value);name=value.name;kind=value.kind;if(JS_SetPropertyStr(ctx,item,"module",JS_NewString(ctx,value.module_name))<0)goto fail;}
  else{wasm_export_t value;wasm_runtime_get_export_type(m->module,n,&value);name=value.name;kind=value.kind;}
  if(JS_SetPropertyStr(ctx,item,"name",JS_NewString(ctx,name))<0||JS_SetPropertyStr(ctx,item,"kind",JS_NewString(ctx,kind_name(kind)))<0)goto fail;
  if(JS_SetPropertyUint32(ctx,array,(uint32_t)n,item)<0){JS_FreeValue(ctx,array);return JS_EXCEPTION;}continue;
 fail:JS_FreeValue(ctx,item);JS_FreeValue(ctx,array);return JS_EXCEPTION;
 }return array;
}
static void drop_buffer(Instance *i){if(!JS_IsUndefined(i->buffer)){JS_DetachArrayBuffer(i->ctx,i->buffer);JS_FreeValue(i->ctx,i->buffer);i->buffer=JS_UNDEFINED;}}
void dsh_wasm_memory_changed(void *module,void *memory,int success){
 (void)memory;(void)success;for(Instance *i=instances;i;i=i->next)if(i->instance==module)drop_buffer(i);
}
static void save_exception(Instance *i,wasm_exec_env_t env){
 if(i->has_exception)JS_FreeValue(i->ctx,i->exception);i->exception=JS_GetException(i->ctx);i->has_exception=true;
 wasm_runtime_set_exception(wasm_runtime_get_module_inst(env),"JavaScript WebAssembly import threw");
}
static void import_call(wasm_exec_env_t env,uint64_t *raw){
 Import *item=wasm_runtime_get_function_attachment(env);Instance *i=item->owner;JSContext *ctx=i->ctx;
 uint32_t count=wasm_func_type_get_param_count(item->type),results=wasm_func_type_get_result_count(item->type);
 JSValue *args=js_malloc(ctx,(count?count:1)*sizeof *args);if(!args){save_exception(i,env);return;}
 uint32_t built=0;for(;built<count;built++){
  wasm_val_t value={.kind=wasm_func_type_get_param_valkind(item->type,built)};
  switch(value.kind){case WASM_I32:value.of.i32=(int32_t)raw[built];break;case WASM_I64:value.of.i64=(int64_t)raw[built];break;case WASM_F32:{uint32_t bits=(uint32_t)raw[built];memcpy(&value.of.f32,&bits,4);break;}case WASM_F64:memcpy(&value.of.f64,&raw[built],8);break;default:unsupported(ctx,"WebAssembly reference imports are not implemented");goto failed;}
  args[built]=from_wasm(ctx,&value);if(JS_IsException(args[built]))goto failed;
 }
 JSValue result=JS_Call(ctx,item->callback,JS_UNDEFINED,(int)count,args);for(uint32_t n=0;n<built;n++)JS_FreeValue(ctx,args[n]);js_free(ctx,args);
 if(JS_IsException(result)){save_exception(i,env);return;}
 if(results){wasm_val_t value;if(!to_wasm(ctx,result,wasm_func_type_get_result_valkind(item->type,0),&value)){JS_FreeValue(ctx,result);save_exception(i,env);return;}
  switch(value.kind){case WASM_I32:raw[0]=(uint32_t)value.of.i32;break;case WASM_I64:raw[0]=(uint64_t)value.of.i64;break;case WASM_F32:{uint32_t bits;memcpy(&bits,&value.of.f32,4);raw[0]=bits;break;}case WASM_F64:memcpy(raw,&value.of.f64,8);break;default:break;}
 }JS_FreeValue(ctx,result);return;
 failed:for(uint32_t n=0;n<built;n++)JS_FreeValue(ctx,args[n]);js_free(ctx,args);save_exception(i,env);
}
static JSValue take_exception(Instance *i){JSValue error=i->exception;i->exception=JS_UNDEFINED;i->has_exception=false;if(i->instance)wasm_runtime_clear_exception(i->instance);return JS_Throw(i->ctx,error);}
static JSValue instantiate(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;Module *original=JS_GetOpaque2(ctx,argv[0],module_class);if(!original)return JS_EXCEPTION;
 JSValue module=load_module(ctx,original->bytes,original->size);if(JS_IsException(module))return module;
 JSValue object=JS_NewObjectClass(ctx,instance_class);if(JS_IsException(object)){JS_FreeValue(ctx,module);return object;}
 Instance *i=js_mallocz(ctx,sizeof *i);if(!i){JS_FreeValue(ctx,module);JS_FreeValue(ctx,object);return JS_EXCEPTION;}
 i->ctx=ctx;i->module=module;i->buffer=i->exception=JS_UNDEFINED;i->next=instances;instances=i;JS_SetOpaque(object,i);Module *m=JS_GetOpaque(module,module_class);
 int32_t count=wasm_runtime_get_import_count(m->module);
 for(int32_t n=0;n<count;n++){
  wasm_import_t value;wasm_runtime_get_import_type(m->module,n,&value);
  if(value.kind!=WASM_IMPORT_EXPORT_KIND_FUNC){unsupported(ctx,"WebAssembly non-function imports are not implemented");goto fail;}
  uint32_t params=wasm_func_type_get_param_count(value.u.func_type),results=wasm_func_type_get_result_count(value.u.func_type);
  if(results>1){unsupported(ctx,"WebAssembly multi-result JavaScript imports are not implemented");goto fail;}
  Import *item=js_mallocz(ctx,sizeof *item);if(!item)goto fail;item->callback=JS_UNDEFINED;item->owner=i;item->type=value.u.func_type;item->next=i->imports;i->imports=item;
  for(uint32_t p=0;p<params+results;p++){wasm_valkind_t kind=p<params?wasm_func_type_get_param_valkind(item->type,p):wasm_func_type_get_result_valkind(item->type,0);if(!numeric(kind)){unsupported(ctx,"WebAssembly reference and vector imports are not implemented");goto fail;}}
  JSValue ns=JS_GetPropertyStr(ctx,argv[1],value.module_name);if(JS_IsException(ns))goto fail;
  if(!JS_IsObject(ns)){JS_FreeValue(ctx,ns);JS_ThrowTypeError(ctx,"WebAssembly import module must be an object");goto fail;}
  item->callback=JS_GetPropertyStr(ctx,ns,value.name);JS_FreeValue(ctx,ns);if(JS_IsException(item->callback)){item->callback=JS_UNDEFINED;goto fail;}
  if(!JS_IsFunction(ctx,item->callback)){wasm_error(ctx,1,"WebAssembly function import must be callable");goto fail;}
  if(!dsh_wamr_bind_function(m->module,(uint32_t)n,import_call,item)){wasm_error(ctx,1,"Could not bind WebAssembly import");goto fail;}
 }
 char error[256];i->instance=wasm_runtime_instantiate(m->module,1024*1024,0,error,sizeof error);
 if(!i->instance){if(i->has_exception)take_exception(i);else wasm_error(ctx,1,error);goto fail;}
 i->env=wasm_runtime_create_exec_env(i->instance,1024*1024);if(!i->env){JS_ThrowOutOfMemory(ctx);goto fail;}return object;
 fail:JS_FreeValue(ctx,object);return JS_EXCEPTION;
}
static JSValue call_function(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv,int magic,JSValue *data){
 (void)self;(void)magic;Function *binding=JS_GetOpaque2(ctx,data[0],function_class);if(!binding)return JS_EXCEPTION;Instance *i=JS_GetOpaque(binding->owner,instance_class);
 uint32_t pc=wasm_func_get_param_count(binding->function,i->instance),rc=wasm_func_get_result_count(binding->function,i->instance);size_t count=(size_t)pc+rc;
 wasm_val_t *values=js_mallocz(ctx,(count?count:1)*sizeof *values);wasm_valkind_t *kinds=js_malloc(ctx,(count?count:1)*sizeof *kinds);if(!values||!kinds){js_free(ctx,values);js_free(ctx,kinds);return JS_EXCEPTION;}
 if(pc)wasm_func_get_param_types(binding->function,i->instance,kinds);if(rc)wasm_func_get_result_types(binding->function,i->instance,kinds+pc);
 for(uint32_t n=0;n<pc;n++)if(!to_wasm(ctx,n<(uint32_t)argc?argv[n]:JS_UNDEFINED,kinds[n],&values[n]))goto fail;
 for(uint32_t n=0;n<rc;n++){if(!numeric(kinds[pc+n])){unsupported(ctx,"WebAssembly reference and vector results are not implemented");goto fail;}values[pc+n].kind=kinds[pc+n];}
 bool ok=wasm_runtime_call_wasm_a(i->env,binding->function,rc,values+pc,pc,values);
 if(!ok){if(i->has_exception)take_exception(i);else{const char *message=wasm_runtime_get_exception(i->instance);wasm_error(ctx,2,message?message:"WebAssembly execution failed");wasm_runtime_clear_exception(i->instance);}goto fail;}
 JSValue result=JS_UNDEFINED;if(rc==1)result=from_wasm(ctx,&values[pc]);else if(rc>1){result=JS_NewArray(ctx);if(JS_IsException(result))goto fail;for(uint32_t n=0;n<rc;n++)if(JS_SetPropertyUint32(ctx,result,n,from_wasm(ctx,&values[pc+n]))<0){JS_FreeValue(ctx,result);goto fail;}}
 js_free(ctx,values);js_free(ctx,kinds);return result;
 fail:js_free(ctx,values);js_free(ctx,kinds);return JS_EXCEPTION;
}
static JSValue function_wrapper(JSContext *ctx,JSValueConst owner,wasm_function_inst_t function){
 Instance *i=JS_GetOpaque(owner,instance_class);for(CachedFunction *item=i->functions;item;item=item->next)if(item->function==function)return JS_DupValue(ctx,item->wrapper);
 JSValue resource=JS_NewObjectClass(ctx,function_class);if(JS_IsException(resource))return resource;Function *binding=js_mallocz(ctx,sizeof *binding);if(!binding){JS_FreeValue(ctx,resource);return JS_EXCEPTION;}binding->owner=JS_DupValue(ctx,owner);binding->function=function;JS_SetOpaque(resource,binding);
 JSValue wrapper=JS_NewCFunctionData(ctx,call_function,(int)wasm_func_get_param_count(function,i->instance),0,1,&resource);JS_FreeValue(ctx,resource);if(JS_IsException(wrapper))return wrapper;
 CachedFunction *item=js_malloc(ctx,sizeof *item);if(!item){JS_FreeValue(ctx,wrapper);return JS_EXCEPTION;}*item=(CachedFunction){function,JS_DupValue(ctx,wrapper),i->functions};i->functions=item;return wrapper;
}
static JSValue export_function(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;Instance *i=JS_GetOpaque2(ctx,argv[0],instance_class);if(!i)return JS_EXCEPTION;const char *name=JS_ToCString(ctx,argv[1]);if(!name)return JS_EXCEPTION;wasm_function_inst_t function=wasm_runtime_lookup_function(i->instance,name);JS_FreeCString(ctx,name);if(!function)return wasm_error(ctx,2,"WebAssembly function export not found");return function_wrapper(ctx,argv[0],function);
}
static JSValue memory_buffer(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;Instance *i=JS_GetOpaque2(ctx,argv[0],instance_class);if(!i)return JS_EXCEPTION;
 if(!JS_IsUndefined(i->buffer))return JS_DupValue(ctx,i->buffer);wasm_memory_inst_t memory=wasm_runtime_get_default_memory(i->instance);if(!memory)return wasm_error(ctx,2,"WebAssembly memory not found");
 uint64_t length=wasm_memory_get_cur_page_count(memory)*wasm_memory_get_bytes_per_page(memory);if(length>SIZE_MAX)return JS_ThrowRangeError(ctx,"WebAssembly memory exceeds the address space");
 JSValue buffer=JS_NewArrayBuffer(ctx,wasm_memory_get_base_address(memory),(size_t)length,0,NULL,NULL,false);if(!JS_IsException(buffer)){JS_SetArrayBufferNonTransferable(ctx,buffer);i->buffer=JS_DupValue(ctx,buffer);}return buffer;
}
static JSValue memory_grow(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;(void)argc;Instance *i=JS_GetOpaque2(ctx,argv[0],instance_class);if(!i)return JS_EXCEPTION;uint32_t delta;if(JS_ToUint32(ctx,&delta,argv[1])<0)return JS_EXCEPTION;wasm_memory_inst_t memory=wasm_runtime_get_default_memory(i->instance);if(!memory)return wasm_error(ctx,2,"WebAssembly memory not found");uint64_t old=wasm_memory_get_cur_page_count(memory);if(!wasm_runtime_enlarge_memory(i->instance,delta))return JS_ThrowRangeError(ctx,"WebAssembly memory growth failed");return JS_NewFloat64(ctx,(double)old);
}
static JSValue global_access(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;Instance *i=JS_GetOpaque2(ctx,argv[0],instance_class);if(!i)return JS_EXCEPTION;const char *name=JS_ToCString(ctx,argv[1]);if(!name)return JS_EXCEPTION;wasm_global_inst_t global;bool found=wasm_runtime_get_export_global_inst(i->instance,name,&global);JS_FreeCString(ctx,name);if(!found)return wasm_error(ctx,2,"WebAssembly global not found");
 if(!numeric(global.kind))return unsupported(ctx,"WebAssembly reference globals are not implemented");wasm_val_t value={.kind=global.kind};size_t size=global.kind==WASM_I32||global.kind==WASM_F32?4:8;
 if(argc>2){if(!global.is_mutable)return JS_ThrowTypeError(ctx,"WebAssembly global is immutable");if(!to_wasm(ctx,argv[2],global.kind,&value))return JS_EXCEPTION;memcpy(global.global_data,&value.of,size);return JS_UNDEFINED;}
 memcpy(&value.of,global.global_data,size);return from_wasm(ctx,&value);
}
static JSValue table_access(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
 (void)self;Instance *i=JS_GetOpaque2(ctx,argv[0],instance_class);if(!i)return JS_EXCEPTION;const char *name=JS_ToCString(ctx,argv[1]);if(!name)return JS_EXCEPTION;wasm_table_inst_t table;bool found=wasm_runtime_get_export_table_inst(i->instance,name,&table);JS_FreeCString(ctx,name);if(!found)return wasm_error(ctx,2,"WebAssembly table not found");if(argc<3)return JS_NewUint32(ctx,table.cur_size);
 uint32_t index;if(JS_ToUint32(ctx,&index,argv[2])<0)return JS_EXCEPTION;if(index>=table.cur_size)return JS_ThrowRangeError(ctx,"WebAssembly table index out of bounds");if(table.elem_kind!=WASM_FUNCREF)return unsupported(ctx,"WebAssembly reference tables are not implemented");wasm_function_inst_t function=dsh_wamr_table_function(i->instance,&table,index);return function?function_wrapper(ctx,argv[0],function):JS_NULL;
}
static JSValue init_errors(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){(void)self;(void)argc;for(int n=0;n<3;n++){JS_FreeValue(ctx,errors[n]);errors[n]=JS_DupValue(ctx,argv[n]);}return JS_UNDEFINED;}
void dsh_wasm_prepare_teardown(JSContext *ctx){for(int n=0;n<3;n++){JS_FreeValue(ctx,errors[n]);errors[n]=JS_UNDEFINED;}}
void dsh_wasm_destroy(void){if(initialized){wasm_runtime_destroy_thread_env();wasm_runtime_destroy();initialized=false;}}
int dsh_wasm_install(JSContext *ctx,JSValue host){
 // WAMR owns the process lock/refcount; each native runtime also owns its thread environment.
 if(!wasm_runtime_init()){JS_ThrowInternalError(ctx,"WebAssembly engine initialization failed");return -1;}
 if(!wasm_runtime_init_thread_env()){wasm_runtime_destroy();JS_ThrowInternalError(ctx,"WebAssembly thread initialization failed");return -1;}initialized=true;
 JSRuntime *rt=JS_GetRuntime(ctx);JSClassDef classes[]={{"WebAssembly.Module",.finalizer=module_finalizer},{"WebAssembly.Instance",.finalizer=instance_finalizer,.gc_mark=instance_mark},{"WebAssembly.Function",.finalizer=function_finalizer,.gc_mark=function_mark}};JSClassID *ids[]={&module_class,&instance_class,&function_class};
 for(int n=0;n<3;n++){JS_NewClassID(rt,ids[n]);if(JS_NewClass(rt,*ids[n],&classes[n])<0)return -1;JS_SetClassProto(ctx,*ids[n],JS_NULL);}
 static const JSCFunctionListEntry functions[]={JS_CFUNC_DEF("wasmErrors",3,init_errors),JS_CFUNC_DEF("wasmModule",1,new_module),JS_CFUNC_DEF("wasmModuleInfo",2,module_info),JS_CFUNC_DEF("wasmInstantiate",2,instantiate),JS_CFUNC_DEF("wasmExportFunction",2,export_function),JS_CFUNC_DEF("wasmMemoryBuffer",1,memory_buffer),JS_CFUNC_DEF("wasmMemoryGrow",2,memory_grow),JS_CFUNC_DEF("wasmGlobal",3,global_access),JS_CFUNC_DEF("wasmTable",3,table_access)};
 if(JS_SetPropertyFunctionList(ctx,host,functions,sizeof functions/sizeof *functions)<0)return -1;
 JSValue factory=JS_Eval(ctx,dsh_wasm_script,dsh_wasm_script_end-dsh_wasm_script,"<native-wasm>",JS_EVAL_TYPE_GLOBAL);if(JS_IsException(factory))return -1;return JS_SetPropertyStr(ctx,host,"wasmFactory",factory)<0?-1:0;
}

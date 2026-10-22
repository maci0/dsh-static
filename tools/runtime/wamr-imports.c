/* Compiled with WAMR's own configuration; wasm.h is a pinned internal ABI. */
#include <wasm_export.h>
#include "wasm.h"
#include "wasm_runtime.h"
#include <string.h>

bool dsh_wamr_bind_function(wasm_module_t owner,uint32_t index,
                          void (*callback)(wasm_exec_env_t,uint64_t *),void *attachment){
    WASMModule *module=(WASMModule *)owner;
    if(module->module_type!=Wasm_Module_Bytecode||index>=module->import_function_count)
        return false;
    WASMFunctionImport *function=&module->import_functions[index].u.function;
    function->func_ptr_linked=(void *)callback;
    function->signature=NULL;
    function->attachment=attachment;
    function->call_conv_raw=true;
    function->call_conv_wasm_c_api=false;
    return true;
}

wasm_function_inst_t dsh_wamr_table_function(wasm_module_inst_t owner,
                                           const wasm_table_inst_t *table,uint32_t index){
    const WASMModuleInstance *instance=(const WASMModuleInstance *)owner;
    if(index>=table->cur_size||table->elem_kind!=WASM_FUNCREF)return NULL;
    table_elem_type_t element;
    memcpy(&element,(const uint8_t *)table->elems+index*sizeof element,sizeof element);
    if((uint32_t)element==(uint32_t)NULL_REF||element>=instance->e->function_count)return NULL;
    return instance->e->functions+(uint32_t)element;
}

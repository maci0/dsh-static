import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('./',import.meta.url)),cache=join(root,'.build/wamr')
const {wamr:spec,simde}=JSON.parse(readFileSync(join(root,'vendor/versions.json'),'utf8'))
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const run=(command,args,options={})=>{const result=spawnSync(command,args,{stdio:'inherit',...options});if(result.error)throw result.error;if(result.status!==0)throw Error(`${command} exited ${result.status??result.signal}`);return result.stdout}
const tools=['zig','cmake','ninja'].map(name=>run(name,[name==='zig'?'version':'--version'],{stdio:'pipe',encoding:'utf8'})).join('\n')
const fingerprint=hash(spec.sha256+simde.sha256+tools+readFileSync(fileURLToPath(import.meta.url))+readFileSync(join(root,'wamr-imports.c'))),marker=join(cache,'ready')
if(existsSync(marker)&&readFileSync(marker,'utf8')===fingerprint&&existsSync(join(cache,'libwamr.a'))&&existsSync(join(cache,'include/wasm_export.h')))process.exit(0)
mkdirSync(cache,{recursive:true})
async function source(item){
 const archive=join(cache,`${item.directory}.tgz`),unpacked=join(cache,`source-${item.sha256.slice(0,12)}`),directory=join(unpacked,item.directory)
 if(!existsSync(archive)){const response=await fetch(item.source);if(!response.ok)throw Error(`Source download failed: ${response.status}`);const bytes=Buffer.from(await response.arrayBuffer());if(hash(bytes)!==item.sha256)throw Error('Source checksum mismatch');writeFileSync(archive+'.tmp',bytes);renameSync(archive+'.tmp',archive)}
 if(hash(readFileSync(archive))!==item.sha256)throw Error('Cached source checksum mismatch')
 if(!existsSync(directory)){mkdirSync(unpacked,{recursive:true});run('tar',['-xzf',archive,'-C',unpacked,'--no-same-owner'])}
 return directory
}
const upstream=await source(spec),simdSource=await source(simde)
// The JS API detaches old buffers on every successful growth, including grow(0).
const pristine=relative=>run('tar',['-xOf',join(cache,`${spec.directory}.tgz`),`${spec.directory}/${relative}`],{stdio:'pipe',encoding:'utf8'})
const memory=join(upstream,'core/iwasm/common/wasm_memory.c')
let code=pristine('core/iwasm/common/wasm_memory.c')
const end='    return ret;\n}\n\nbool\nwasm_runtime_enlarge_memory('
if(!code.includes(end))throw Error('WAMR memory growth hook location changed')
code='extern void dsh_wasm_memory_changed(void *, void *, int);\n'+code.replace(end,'    if (ret || (memory && memory->memory_data != memory_data_old))\n        dsh_wasm_memory_changed(module, memory, ret);\n'+end)
const zeroGrowth='    if (inc_page_count <= 0)\n        /* No need to enlarge memory */\n        return true;'
if(!code.includes(zeroGrowth))throw Error('WAMR zero-growth path changed')
code=code.replace(zeroGrowth,'    if (inc_page_count <= 0)\n        goto return_func;')
writeFileSync(memory,code)
const startupPath='core/iwasm/interpreter/wasm_runtime.c'
let startup=pristine(startupPath)
const importedStart='        /* TODO: fix start function can be import function issue */\n        if (module->start_function >= module->import_function_count)\n'
if(!startup.includes(importedStart))throw Error('WAMR start function path changed')
startup=startup.replace(importedStart,'')
for(const name of ['__post_instantiate','__wasm_call_ctors']){
 const lookup=`lookup_post_instantiate_func(module_inst, "${name}");`
 if(!startup.includes(lookup))throw Error('WAMR implicit initialization path changed')
 startup=startup.replace(lookup,'NULL;')
}
writeFileSync(join(upstream,startupPath),startup)
const loaderPath='core/iwasm/interpreter/wasm_loader.c'
let loader=pristine(loaderPath)
const growthAnalysis='    if (!module->possible_memory_grow) {'
if(!loader.includes(growthAnalysis))throw Error('WAMR memory growth analysis changed')
loader=loader.replace(growthAnalysis,'    module->possible_memory_grow = true; /* JavaScript may grow exported memory. */\n'+growthAnalysis)
writeFileSync(join(upstream,loaderPath),loader)
for(const name of ['ar','ranlib'])writeFileSync(join(cache,name),`#!/bin/sh\nexec zig ${name} "$@"\n`,{mode:0o755})
const toolchain=join(cache,'toolchain.cmake')
writeFileSync(toolchain,`set(CMAKE_SYSTEM_NAME Linux)\nset(CMAKE_C_COMPILER ${JSON.stringify(join(root,'../zigcc'))})\nset(CMAKE_C_FLAGS_INIT "-target x86_64-linux-musl -fPIC -fno-strict-aliasing")\nset(CMAKE_AR ${JSON.stringify(join(cache,'ar'))})\nset(CMAKE_RANLIB ${JSON.stringify(join(cache,'ranlib'))})\n`)
let cmake='cmake_minimum_required(VERSION 3.20)\nproject(dsh_wamr C ASM)\n'
for(const [key,value]of Object.entries({WAMR_ROOT_DIR:upstream,WAMR_BUILD_PLATFORM:'linux',WAMR_BUILD_TARGET:'X86_64',WAMR_BUILD_INTERP:1,WAMR_BUILD_FAST_INTERP:1,WAMR_BUILD_AOT:0,WAMR_BUILD_JIT:0,WAMR_BUILD_LIBC_BUILTIN:0,WAMR_BUILD_LIBC_WASI:0,WAMR_BUILD_MULTI_MODULE:0,WAMR_BUILD_SIMD:1,WAMR_BUILD_REF_TYPES:1,WAMR_BUILD_BULK_MEMORY:1,WAMR_BUILD_SHRUNK_MEMORY:0,WAMR_BUILD_LIB_PTHREAD:0,WAMR_BUILD_MINI_LOADER:0,WAMR_DISABLE_HW_BOUND_CHECK:1,WAMR_DISABLE_STACK_HW_BOUND_CHECK:1,FETCHCONTENT_SOURCE_DIR_SIMDE:simdSource,FETCHCONTENT_FULLY_DISCONNECTED:'ON'}))cmake+=`set(${key} ${JSON.stringify(value)})\n`
cmake+='include("${WAMR_ROOT_DIR}/build-scripts/runtime_lib.cmake")\nadd_library(wamr STATIC ${WAMR_RUNTIME_LIB_SOURCE} '+JSON.stringify(join(root,'wamr-imports.c'))+')\n'
writeFileSync(join(cache,'CMakeLists.txt'),cmake)
const build=join(cache,`build-${fingerprint.slice(0,12)}`)
run('cmake',['-S',cache,'-B',build,'-G','Ninja',`-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,'-DCMAKE_BUILD_TYPE=Release'])
run('cmake',['--build',build,'--target','wamr','-j','6'])
mkdirSync(join(cache,'include'),{recursive:true})
copyFileSync(join(upstream,'core/iwasm/include/wasm_export.h'),join(cache,'include/wasm_export.h'))
copyFileSync(join(upstream,'core/iwasm/include/lib_export.h'),join(cache,'include/lib_export.h'))
copyFileSync(join(build,'libwamr.a'),join(cache,'libwamr.a.tmp'));renameSync(join(cache,'libwamr.a.tmp'),join(cache,'libwamr.a'))
writeFileSync(marker+'.tmp',fingerprint);renameSync(marker+'.tmp',marker)
console.log(`Built static WAMR ${spec.version}`)

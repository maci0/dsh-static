import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {copyFileSync,cpSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

const root=fileURLToPath(new URL('./',import.meta.url))
const specs=JSON.parse(readFileSync(join(root,'vendor/versions.json'),'utf8'))
const run=(command,args,options={})=>{
 const result=spawnSync(command,args,{stdio:'inherit',...options})
 if(result.error)throw result.error
 if(result.status!==0)throw new Error(`${command} exited ${result.status??result.signal}`)
 return result.stdout
}
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const versions=['zig','cmake','ninja'].map(command=>run(command,[command==='zig'?'version':'--version'],{encoding:'utf8',stdio:'pipe'})).join('\n')
for(const name of ['zlib','zstd']){
 const spec=specs[name],cache=join(root,'.build',name),marker=join(cache,'ready')
 const fingerprint=hash(spec.sha256+versions+readFileSync(fileURLToPath(import.meta.url)))
 const library=join(cache,`lib${name}.a`)
 if(existsSync(marker)&&readFileSync(marker,'utf8')===fingerprint&&existsSync(library))continue
 mkdirSync(cache,{recursive:true})
 const archive=join(cache,`${name}-${spec.version}.tar.gz`)
 if(!existsSync(archive)){
  const response=await fetch(spec.source);if(!response.ok)throw new Error(`${name} download failed: ${response.status}`)
  const bytes=Buffer.from(await response.arrayBuffer());if(hash(bytes)!==spec.sha256)throw new Error(`${name} source checksum mismatch`)
  writeFileSync(archive+'.tmp',bytes);renameSync(archive+'.tmp',archive)
 }
 if(hash(readFileSync(archive))!==spec.sha256)throw new Error(`Cached ${name} source checksum mismatch`)
 const upstream=join(cache,`source-${spec.sha256.slice(0,12)}`),source=join(upstream,`${name}-${spec.version}`)
 if(!existsSync(join(source,'CMakeLists.txt'))&&!existsSync(join(source,'build/cmake/CMakeLists.txt'))){mkdirSync(upstream,{recursive:true});run('tar',['-xzf',archive,'-C',upstream,'--no-same-owner'])}
 for(const tool of ['ar','ranlib'])writeFileSync(join(cache,tool),`#!/bin/sh\nexec zig ${tool} "$@"\n`,{mode:0o755})
 const toolchain=join(cache,'toolchain.cmake'),cc=JSON.stringify(join(root,'../zigcc'))
 writeFileSync(toolchain,`set(CMAKE_SYSTEM_NAME Linux)\nset(CMAKE_C_COMPILER ${cc})\nset(CMAKE_ASM_COMPILER ${cc})\nset(CMAKE_C_FLAGS_INIT "-target x86_64-linux-musl -fPIC")\nset(CMAKE_ASM_FLAGS_INIT "-target x86_64-linux-musl -fPIC")\nset(CMAKE_AR ${JSON.stringify(join(cache,'ar'))})\nset(CMAKE_RANLIB ${JSON.stringify(join(cache,'ranlib'))})\n`)
 const build=join(cache,`build-${fingerprint.slice(0,12)}`)
 const options=name==='zlib'?['-DZLIB_BUILD_SHARED=OFF','-DZLIB_BUILD_STATIC=ON','-DZLIB_BUILD_TESTING=OFF']:['-DZSTD_BUILD_SHARED=OFF','-DZSTD_BUILD_STATIC=ON','-DZSTD_BUILD_PROGRAMS=OFF','-DZSTD_BUILD_TESTS=OFF','-DZSTD_MULTITHREAD_SUPPORT=ON']
 run('cmake',['-S',name==='zlib'?source:join(source,'build/cmake'),'-B',build,'-G','Ninja',`-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,'-DCMAKE_BUILD_TYPE=Release',...options])
 run('cmake',['--build',build,'--target',name==='zlib'?'zlibstatic':'libzstd_static','-j','8'])
 copyFileSync(join(build,name==='zlib'?'libz.a':'lib/libzstd.a'),library+'.tmp');renameSync(library+'.tmp',library)
 mkdirSync(join(cache,'include'),{recursive:true})
 for(const header of name==='zlib'?['zlib.h','zconf.h']:['zstd.h','zstd_errors.h'])copyFileSync(join(name==='zlib'?source:join(source,'lib'),header),join(cache,'include',header))
 mkdirSync(join(root,'vendor',name),{recursive:true});copyFileSync(join(source,name==='zlib'?'LICENSE':'LICENSE'),join(root,'vendor',name,'LICENSE'))
 writeFileSync(marker+'.tmp',fingerprint);renameSync(marker+'.tmp',marker)
 console.log(`Built static ${name} ${spec.version}`)
}

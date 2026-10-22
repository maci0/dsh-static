import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('./', import.meta.url))
const spec = JSON.parse(readFileSync(join(root, 'vendor/versions.json'), 'utf8')).libuv
const cache = join(root, '.build/libuv')
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio:'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}`)
  return result.stdout
}
const hash = value => createHash('sha256').update(value).digest('hex')
const versions = ['zig','cmake','ninja'].map(command => run(command, [command === 'zig' ? 'version' : '--version'], {encoding:'utf8',stdio:'pipe'})).join('\n')
const fingerprint = hash(spec.sha256 + versions + readFileSync(fileURLToPath(import.meta.url)))
const marker = join(cache,'ready')
if (existsSync(marker) && readFileSync(marker,'utf8') === fingerprint && existsSync(join(cache,'libuv.a')) && existsSync(join(cache,'include/uv.h'))) process.exit(0)
mkdirSync(cache,{recursive:true})
const archive = join(cache,`libuv-${spec.version}.tgz`)
if (!existsSync(archive)) {
  const response = await fetch(spec.source)
  if (!response.ok) throw new Error(`libuv download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (hash(bytes) !== spec.sha256) throw new Error('libuv source checksum mismatch')
  writeFileSync(archive+'.tmp',bytes)
  renameSync(archive+'.tmp',archive)
}
if (hash(readFileSync(archive)) !== spec.sha256) throw new Error('Cached libuv source checksum mismatch')
const upstream = join(cache,`source-${spec.sha256.slice(0,12)}`)
const source = join(upstream,`libuv-v${spec.version}`)
if (!existsSync(join(source,'CMakeLists.txt'))) {
  mkdirSync(upstream,{recursive:true})
  run('tar',['-xzf',archive,'-C',upstream,'--no-same-owner'])
}
for (const name of ['ar','ranlib']) writeFileSync(join(cache,name),`#!/bin/sh\nexec zig ${name} "$@"\n`,{mode:0o755})
const toolchain = join(cache,'toolchain.cmake')
writeFileSync(toolchain,`set(CMAKE_SYSTEM_NAME Linux)\nset(CMAKE_C_COMPILER ${JSON.stringify(join(root,'../zigcc'))})\nset(CMAKE_C_FLAGS_INIT "-target x86_64-linux-musl -fPIC")\nset(CMAKE_AR ${JSON.stringify(join(cache,'ar'))})\nset(CMAKE_RANLIB ${JSON.stringify(join(cache,'ranlib'))})\n`)
const build = join(cache,`build-${fingerprint.slice(0,12)}`)
run('cmake',['-S',source,'-B',build,'-G','Ninja',`-DCMAKE_TOOLCHAIN_FILE=${toolchain}`,'-DCMAKE_BUILD_TYPE=Release','-DLIBUV_BUILD_SHARED=OFF','-DLIBUV_BUILD_TESTS=OFF','-DLIBUV_BUILD_BENCH=OFF'])
run('cmake',['--build',build,'--target','uv_a','-j','8'])
cpSync(join(source,'include'),join(cache,'include'),{recursive:true})
copyFileSync(join(build,'libuv.a'),join(cache,'libuv.a.tmp'))
renameSync(join(cache,'libuv.a.tmp'),join(cache,'libuv.a'))
writeFileSync(marker+'.tmp',fingerprint)
renameSync(marker+'.tmp',marker)
console.log(`Built static libuv ${spec.version}`)

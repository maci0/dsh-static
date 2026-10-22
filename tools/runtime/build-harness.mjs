import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { buildHarnessGraph } from './harness-graph.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const runtime = join(root, 'tools/runtime')
const output = join(runtime, '.build/harness')
const cc = join(root, 'tools/zigcc')
const run = (command, args) => {
  const result = spawnSync(command, args, {
    cwd: root, stdio: 'inherit', env: { ...process.env, SCRIPTC_LINKER: cc, SCRIPTC_TARGET: 'x86_64-linux-musl' },
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}`)
}
mkdirSync(output, { recursive: true })
run('make', ['-C', runtime])
const graph = buildHarnessGraph(join(output, 'modules'))
console.log(`Embedded ${graph.modules.length} modules; ${graph.unresolved.length} unresolved literal requests; ${graph.nativeAddons.length} native addon files require migration.`)
const flags = ['-target', 'x86_64-linux-musl']
const modules = join(output, 'modules.o'), payload = join(output, 'payload.o')
run(cc, [...flags, '-O2', '-DSCR_DYNAMIC', '-Wno-comment', '-I', join(runtime, 'vendor/scriptc/src'), '-c', join(output, 'modules/modules.c'), '-o', modules])
run(cc, [...flags, '-c', join(output, 'modules/payload.S'), '-o', payload])
run(cc, [...flags, '-r', '-nostdlib', join(runtime, '.build/combined.o'), modules, payload, '-o', join(output, 'combined.o')])
run(process.execPath, [join(runtime, 'localize.mjs'), join(output, 'combined.o'), join(output, 'runtime.o')])
const ffi = {
  ffi_format: 1,
  functions: [{ name: 'runEmbeddedRuntime', symbol: 'dsh_runtime_run', params: ['string', 'string'], returns: 'i32' }],
  libraries: ['./runtime.o'], system_libraries: ['c++'],
}
writeFileSync(join(output, 'ffi.json'), JSON.stringify(ffi, null, 2) + '\n')
const bootstrap = `import(${JSON.stringify(join(runtime, 'module-loader.mjs'))}).then(()=>import(${JSON.stringify(join(root, 'deepseek-harness/apps/cli/lib/bin.js'))})).then(module=>module.runCli());`
writeFileSync(join(output, 'host.ts'), `import { prepareNativeEnvironment } from ${JSON.stringify(join(runtime, 'host-environment.ts'))}
declare function runEmbeddedRuntime(source: string, args: string): number
prepareNativeEnvironment()
const status = runEmbeddedRuntime(${JSON.stringify(bootstrap)}, process.argv.slice(1).join('\\0') + '\\0')
if (status !== 0) process.exit(status)
`)
run(process.execPath, [join(root, 'tools/scriptc-node.mjs'), 'build', join(output, 'host.ts'), '--ffi', join(output, 'ffi.json'), '--no-keep-llvm', '-o', join(output, 'dsh')])
console.log('Prototype only: profile integration and relocation remain incomplete.')

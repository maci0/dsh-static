import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildModuleGraph } from './build-graph.mjs'
import { writeModuleGraph } from './embed-graph.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const runtime = join(root, 'tools/runtime')
const compilerVersion = JSON.parse(readFileSync(join(root, 'tools/node_modules/@scriptc/compiler/package.json'), 'utf8')).version
const destination = resolve(process.argv[2] ?? join(runtime, '.build/staged'))
if (!existsSync(join(destination, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))) throw new Error('Stage the runtime closure before compiling its host')
const output = join(runtime, '.build/staged-host')
const cc = process.env.SCRIPTC_LINKER ?? join(root, 'tools/zigcc')
const run = (command, args) => {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', env: { ...process.env, SCRIPTC_LINKER: cc, SCRIPTC_TARGET: 'x86_64-linux-musl' } })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}`)
}
mkdirSync(output, { recursive: true })
run('make', ['-C', runtime])
const key = path => {
  const suffix = relative(root, path)
  if (suffix === '..' || suffix.startsWith('../')) throw new Error(`Runtime bootstrap dependency is outside the workspace: ${path}`)
  return '/__dsh_runtime__/' + suffix
}
const graph = buildModuleGraph([{ from: fileURLToPath(import.meta.url), specifier: './module-loader.mjs' }], key)
if (graph.unresolved.length || graph.nativeAddons.length) throw new Error('Runtime loader bootstrap has unresolved or native dependencies')
writeModuleGraph(graph, join(output, 'modules'))
const flags = ['-target', 'x86_64-linux-musl']
run(cc, [...flags, '-O2', '-DSCR_DYNAMIC', '-Wno-comment', '-I', join(runtime, 'vendor/scriptc/src'), '-c', join(output, 'modules/modules.c'), '-o', join(output, 'modules.o')])
run(cc, [...flags, '-c', join(output, 'modules/payload.S'), '-o', join(output, 'payload.o')])
run(cc, [...flags, '-r', '-nostdlib', join(runtime, '.build/combined.o'), join(output, 'modules.o'), join(output, 'payload.o'), '-o', join(output, 'combined.o')])
run(process.execPath, [join(runtime, 'localize.mjs'), join(output, 'combined.o'), join(output, 'runtime.o')])
writeFileSync(join(output, 'ffi.json'), JSON.stringify({ ffi_format: 1,
  functions: [{ name: 'runEmbeddedRuntime', symbol: 'dsh_runtime_run_limited', params: ['string', 'string', 'i32'], returns: 'i32' }],
  libraries: ['./runtime.o'], system_libraries: ['c++'],
}, null, 2))
writeFileSync(join(output, 'host.ts'), `import { prepareNativeEnvironment } from ${JSON.stringify(join(runtime, 'host-environment.ts'))}
declare function runEmbeddedRuntime(source: string, args: string, heapMb: number): number
const executable = process.execPath
const entry = executable.slice(0, executable.lastIndexOf('/')) + '/node_modules/@deepseek-ai/dsh/lib/bin.js'
let args = process.argv.slice(1)
const argv0 = args[0]
const execArgv: string[] = []
let heapMb = 0
while (args.length > 1 && args[1].startsWith('--max-old-space-size=')) {
  const value = args[1].slice('--max-old-space-size='.length)
  heapMb = Number(value)
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(heapMb) || heapMb > 2147483647) {
    console.error('dsh: invalid --max-old-space-size value')
    process.exit(9)
  }
  execArgv.push(args[1])
  args.splice(1, 1)
}
let source = 'import(${JSON.stringify(key(join(runtime, 'module-loader.mjs')))}).then(()=>import(' + JSON.stringify(entry) + ')).then(module=>module.runCli());'
if (args[1] === '--input-type=module') {
  if ((args[2] !== '--eval' && args[2] !== '-e') || args.length < 4) {
    console.error('dsh: --input-type=module requires --eval <source>')
    process.exit(1)
  }
  const program = args[3]
  execArgv.push(...args.slice(1,4))
  args = args.slice(4)
  if (args[0] === '--') args = args.slice(1)
  args.unshift(executable)
  source = 'import(${JSON.stringify(key(join(runtime, 'module-loader.mjs')))}).then(module=>{const p=__scr_require("node:process");p.argv.shift();p.argv0=' + JSON.stringify(argv0) + ';p.execArgv=' + JSON.stringify(execArgv) + ';return module.evaluateModule(' + JSON.stringify(program) + ');});'
} else if (args.length > 1 && (args[1].startsWith('/') || args[1].startsWith('./') || args[1].startsWith('../') || /\\.[cm]?js$/.test(args[1]))) {
  const filename = args[1]
  args = args.slice(1)
  args.unshift(executable)
  source = 'import(${JSON.stringify(key(join(runtime, 'module-loader.mjs')))}).then(module=>{const p=__scr_require("node:process");p.argv.shift();p.argv0=' + JSON.stringify(argv0) + ';p.execArgv=' + JSON.stringify(execArgv) + ';return module.executeFile(' + JSON.stringify(filename) + ');});'
} else prepareNativeEnvironment()
const status = runEmbeddedRuntime(source, args.join('\\0') + '\\0', heapMb)
if (status !== 0) process.exit(status)
`)
run(process.execPath, [join(root, 'tools/scriptc-node.mjs'), 'build', join(output, 'host.ts'), '--ffi', join(output, 'ffi.json'), '--no-keep-llvm', '-o', join(destination, 'dsh')])
const launcher = join(destination, 'node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run')
if (!existsSync(join(dirname(dirname(launcher)), 'package.json'))) throw new Error('Linux system package is missing from the runtime closure')
mkdirSync(dirname(launcher), { recursive: true })
run(cc, [...flags, '-std=c11', '-Os', '-static', join(root, 'deepseek-harness/native/system/packages/entry/src/main.c'), '-o', launcher])
copyFileSync(launcher, join(destination, 'landlock-run'))
for (const [source, target] of [
  ...['scriptc', 'quickjs', 'icu', 'libuv', 'node', 'ada', 'zlib', 'zstd', 'node-pty', 'web-streams-polyfill', 'wamr', 'simde'].map(name => [join(runtime, 'vendor', name, 'LICENSE'), `licenses/vendor/${name}/LICENSE`]),
  [join(runtime, 'vendor/amaro/LICENSE.md'), 'licenses/vendor/amaro/LICENSE.md'],
  [join(runtime, 'vendor/amaro/dist/LICENSE'), 'licenses/vendor/amaro/dist/LICENSE'],
  [join(runtime, 'vendor/scriptc/vendor/ryu/LICENSE-Boost'), 'licenses/vendor/scriptc/vendor/ryu/LICENSE-Boost'],
  [join(root, 'tools/node_modules/@scriptc/runtime/LICENSE'), `licenses/scriptc-${compilerVersion}/LICENSE`],
  ...['ryu/LICENSE-Boost', 'unicode/LICENSE', 'v8-number-radix/LICENSE', 'zlib/LICENSE'].map(path => [join(root, 'tools/node_modules/@scriptc/runtime/vendor', path), `licenses/scriptc-${compilerVersion}/vendor/${path}`]),
  [join(root, 'tools/node_modules/resolve.exports/license'), 'licenses/resolve.exports/LICENSE'],
  [join(root, 'tools/node_modules/cjs-module-lexer/LICENSE'), 'licenses/cjs-module-lexer/LICENSE'],
  [join(runtime, 'vendor/openssl/LICENSE.txt'), 'licenses/vendor/openssl/LICENSE.txt'],
  [join(runtime, 'vendor/versions.json'), 'licenses/runtime-sources.json'],
  [join(root, 'deepseek-harness/LICENSE'), 'LICENSE'],
  [join(root, 'deepseek-harness/native/system/LICENSE'), 'licenses/landlock-run/LICENSE'],
  [join(runtime, 'STAGED-README.md'), 'README.md'],
]) {
  const path = join(destination, target)
  mkdirSync(dirname(path), { recursive: true })
  copyFileSync(source, path)
}
console.log(`Built static staged host with ${graph.modules.length} embedded loader modules: ${join(destination, 'dsh')}`)

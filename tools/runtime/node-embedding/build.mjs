import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = fileURLToPath(new URL('../../../', import.meta.url))
const here = fileURLToPath(new URL('./', import.meta.url))
export const cache = join(root, '.scratch/node-26.12-embedding')
const version = '26.12.0'
const checksum = 'ce59f9038dda0e637656fb1c36cf52c07c637922fd81d419dbba2ec129afbd35'
const source = join(cache, `node-v${version}`)
const output = join(source, 'out/Release')
const python = join(root, 'tools/.toolchain/python/cpython-3.15.0-linux-x86_64-gnu/bin/python3.15')
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}`)
  return result.stdout
}

export function compileHost(entry, binary) {
  if (!existsSync(join(cache, 'runtime.o'))) throw new Error('Build the embedded Node experiment first')
  const host = binary + '.ts'
  writeFileSync(host, `declare function runNativeNode(entry: string, args: string): number
const status = runNativeNode(${JSON.stringify(resolve(entry))}, process.argv.slice(1).join('\\0') + '\\0')
if (status !== 0) process.exit(status)
`)
  run(process.execPath, [join(root, 'tools/scriptc-node.mjs'), 'build', host, '--ffi', join(cache, 'ffi.json'), '--no-keep-llvm', '-o', binary], {
    env: { ...process.env, SCRIPTC_TARGET: 'x86_64-linux-gnu', SCRIPTC_LINKER: join(here, 'linker') },
  })
}

async function build() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('This experiment currently supports Linux x86_64 GNU only')
  if (!existsSync(python)) throw new Error('Install Python 3.15.0 in tools/.toolchain/python first; see README.md')
  mkdirSync(cache, { recursive: true })
  const archive = join(cache, `node-v${version}.tar.xz`)
  if (!existsSync(archive)) {
    const response = await fetch(`https://nodejs.org/dist/v${version}/node-v${version}.tar.xz`)
    if (!response.ok) throw new Error(`Node source download failed: ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (createHash('sha256').update(bytes).digest('hex') !== checksum) throw new Error('Node source checksum mismatch')
    writeFileSync(archive + '.tmp', bytes)
    renameSync(archive + '.tmp', archive)
  }
  if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== checksum) throw new Error('Cached Node source checksum mismatch')
  if (!existsSync(join(source, 'configure'))) run('tar', ['-xJf', archive, '-C', cache, '--no-same-owner'])
  if (!existsSync(join(source, 'config.gypi'))) run(python, [join(source, 'configure'), '--ninja', '--without-node-snapshot'], {
    cwd: source, env: { ...process.env, PYTHON: python, CC: 'gcc', CXX: 'g++' },
  })
  run('ninja', ['-C', output, '-j', '8', 'node'])
  run('g++', ['-std=gnu++20', '-O2', '-fPIC', ...['src', 'deps/v8/include', 'deps/uv/include'].flatMap(path => ['-I', join(source, path)]), '-c', join(here, 'bridge.cc'), '-o', join(cache, 'bridge.o')])
  const commands = run('ninja', ['-C', output, '-t', 'commands', 'node'], { encoding: 'utf8', stdio: 'pipe', maxBuffer: 32 * 1024 * 1024 })
  const archives = [...new Set(commands.trim().split('\n').at(-1).split(/\s+/).filter(token => token.endsWith('.a')))].map(path => resolve(output, path))
  if (archives.length === 0 || archives.some(path => !existsSync(path))) throw new Error('Node build did not produce its dependency archives')
  run('g++', ['-r', '-nostdlib', join(cache, 'bridge.o'), '-Wl,--whole-archive', ...archives, '-Wl,--no-whole-archive', '-o', join(cache, 'runtime.o')])
  writeFileSync(join(cache, 'ffi.json'), JSON.stringify({
    ffi_format: 1, functions: [{ name: 'runNativeNode', symbol: 'dsh_node_run', params: ['string', 'string'], returns: 'i32' }],
    libraries: ['./runtime.o'], system_libraries: ['dl', 'm'],
  }, null, 2) + '\n')
  copyFileSync(join(source, 'LICENSE'), join(cache, 'NODE-LICENSE'))
  compileHost(join(root, 'deepseek-harness/apps/cli/lib/bin.js'), join(cache, 'dsh'))
  console.log('Embedded Node experiment built. System glibc and checkout paths are still required; dist/ is unchanged.')
}

if (import.meta.main) await build()

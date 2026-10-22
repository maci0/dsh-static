import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('./', import.meta.url))
const spec = JSON.parse(readFileSync(join(root, 'vendor/versions.json'), 'utf8')).icu
const cache = join(root, '.build/icu')
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}`)
}
const zig = spawnSync('zig', ['version'], { encoding: 'utf8' })
if (zig.status !== 0) throw new Error('Zig is required to build static ICU', { cause: zig.error })
const hash = value => createHash('sha256').update(value).digest('hex')
const fingerprint = hash(spec.sha256 + zig.stdout.trim() + readFileSync(fileURLToPath(import.meta.url), 'utf8'))
const libraries = ['libicui18n.a', 'libicuuc.a', 'libicudata.a']
const marker = join(cache, 'ready')
if (existsSync(marker) && readFileSync(marker, 'utf8') === fingerprint && libraries.every(name => existsSync(join(cache, name)))) process.exit(0)
mkdirSync(cache, { recursive: true })
const archive = join(cache, `icu-${spec.version}.tgz`)
if (!existsSync(archive)) {
  console.log(`Download ICU ${spec.version}`)
  const response = await fetch(spec.source)
  if (!response.ok) throw new Error(`ICU download failed: ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (hash(bytes) !== spec.sha256) throw new Error('ICU source checksum mismatch')
  writeFileSync(archive + '.tmp', bytes)
  renameSync(archive + '.tmp', archive)
}
if (hash(readFileSync(archive)) !== spec.sha256) throw new Error('Cached ICU source checksum mismatch')
const upstream = join(cache, `source-${spec.sha256.slice(0, 12)}`)
if (!existsSync(join(upstream, 'icu/source/configure'))) {
  mkdirSync(upstream, { recursive: true })
  run('tar', ['-xzf', archive, '-C', upstream, '--no-same-owner'])
}
const source = join(upstream, 'icu/source')
const build = join(cache, `build-${fingerprint.slice(0, 12)}`)
mkdirSync(build, { recursive: true })
const env = {
  ...process.env,
  CC: `${join(root, '../zigcc')} -target x86_64-linux-musl`,
  CXX: 'zig c++ -target x86_64-linux-musl',
  AR: 'zig ar', RANLIB: 'zig ranlib',
  CFLAGS: '-O2 -fPIC', CXXFLAGS: '-O2 -fPIC -std=c++17',
}
if (!existsSync(join(build, 'Makefile'))) run(join(source, 'configure'), [
  '--enable-static', '--disable-shared', '--disable-tests', '--disable-samples', '--disable-extras',
  '--disable-icuio', '--with-data-packaging=static',
], { cwd: build, env })
run('make', ['-j8'], { cwd: build, env })
mkdirSync(join(cache, 'include'), { recursive: true })
cpSync(join(source, 'common/unicode'), join(cache, 'include/unicode'), { recursive: true })
cpSync(join(source, 'i18n/unicode'), join(cache, 'include/unicode'), { recursive: true })
for (const name of libraries) {
  copyFileSync(join(build, 'lib', name), join(cache, name + '.tmp'))
  renameSync(join(cache, name + '.tmp'), join(cache, name))
}
writeFileSync(marker + '.tmp', fingerprint)
renameSync(marker + '.tmp', marker)
console.log(`Built static ICU ${spec.version} with Zig ${zig.stdout.trim()}`)

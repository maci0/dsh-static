import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const driver = new URL('./scriptc-node.mjs', import.meta.url).pathname
const invoke = (...args) => spawnSync(process.execPath, [driver, ...args], {
  encoding: 'utf8', timeout: 120_000,
})

test('SDK driver builds static code and exposes code-generation restrictions and unsupported Node APIs', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-scriptc-sdk-'))
  t.after(() => { rmSync(directory, { recursive: true, force: true }) })
  const version = invoke('--version')
  assert.equal(version.status, 0, version.stderr)
  const installed = JSON.parse(readFileSync(new URL('./node_modules/@scriptc/compiler/package.json', import.meta.url), 'utf8')).version
  assert.equal(version.stdout.trim(), installed)
  const source = join(directory, 'hello.ts')
  const binary = join(directory, 'hello')
  writeFileSync(source, 'console.log("native SDK control")\n')
  const built = invoke('build', source, '--no-keep-llvm', '-o', binary)
  assert.equal(built.status, 0, built.stderr || built.stdout)
  assert.equal(readFileSync(binary).subarray(0, 4).toString(), '\x7fELF')
  const executed = spawnSync(binary, [], { encoding: 'utf8' })
  assert.equal(executed.status, 0, executed.stderr)
  assert.equal(executed.stdout.trim(), 'native SDK control')
  const headers = spawnSync('readelf', ['-l', binary], { encoding: 'utf8' })
  assert.equal(headers.status, 0, headers.stderr)
  assert.doesNotMatch(headers.stdout, /INTERP/)
  writeFileSync(source, 'try { console.log(eval("40 + 2")) } catch (error) { if (error instanceof Error) console.log(error.name); else throw error }\n')
  const restricted = invoke('build', source, '--no-keep-llvm', '-o', binary)
  assert.equal(restricted.status, 0, restricted.stderr || restricted.stdout)
  const observed = spawnSync(binary, [], { encoding:'utf8' })
  const reference = spawnSync(process.execPath, ['--disallow-code-generation-from-strings', source], { encoding:'utf8' })
  assert.equal(reference.status, 0, reference.stderr)
  assert.equal(observed.status, reference.status, observed.stderr)
  assert.equal(observed.stdout, reference.stdout)
  assert.equal(observed.stdout.trim(), 'EvalError')
  writeFileSync(source, 'import { Script } from "node:vm"; console.log(new Script("40 + 2").runInNewContext())\n')
  const refused = invoke('coverage', source, '--fail-on', 'blockers')
  assert.equal(refused.error, undefined)
  assert.equal(refused.status, 1, refused.stderr || refused.stdout)
  assert.match(refused.stdout + refused.stderr, /node:vm|Script|runInNewContext/)
})

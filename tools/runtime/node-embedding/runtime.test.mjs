import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { cache, compileHost } from './build.mjs'
import lifecycleCases from './fixtures/lifecycle-cases.mjs'

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
const capabilities = join(cache, 'capabilities-native')
const ptc = join(cache, 'ptc-native')
const lifecycle = join(cache, 'lifecycle-native')
const lifecycleEntry = join(cache, 'lifecycle-entry.mjs')
compileHost(join(fixtures, 'control.mjs'), capabilities)
compileHost(join(fixtures, 'ptc-control.mjs'), ptc)
compileHost(lifecycleEntry, lifecycle)

test('embedded Node executes actual workers, Wasm, SQLite, child IPC, HTTP, TLS, harness Web provider and Koffi', () => {
  const options = { encoding: 'utf8', timeout: 30_000 }
  const native = JSON.parse(execFileSync(capabilities, [], options).trim())
  const reference = JSON.parse(execFileSync(process.execPath, [join(fixtures, 'control.mjs')], options).trim())
  assert.equal(native.execPath, capabilities)
  assert.equal(native.node, reference.node)
  assert.equal(native.checks.length, 9)
  assert.deepEqual(native.checks, reference.checks)
})

test('actual harness PTC runs TypeScript, binding responses and typed failures under read-only confinement', () => {
  const output = execFileSync(ptc, [], { encoding: 'utf8', timeout: 30_000 })
  const result = JSON.parse(output.trim().split('\n').at(-1))
  assert.equal(result.error, undefined)
  assert.deepEqual(result.sandbox, { mode: 'read-only', denied: false, enforcement: 'full' })
})

for (const [name, source] of Object.entries(lifecycleCases)) {
  test(`embedded Node lifecycle: ${name}`, () => {
    writeFileSync(lifecycleEntry, source)
    const options = { encoding: 'utf8', timeout: 5_000 }
    const reference = spawnSync(process.execPath, ['--expose-internals', lifecycleEntry], options)
    const native = spawnSync(lifecycle, [], options)
    assert.ifError(reference.error)
    assert.ifError(native.error)
    assert.equal(native.signal, reference.signal)
    assert.equal(native.status, reference.status)
    assert.equal(native.stdout, reference.stdout)
    // Snapshot builds can omit inferred internal function names; retain source locations and user frames.
    const normalize = text => text.replace(/at [^\n]+ \((node:[^\n]+)\)/g, 'at $1')
    assert.equal(normalize(native.stderr), normalize(reference.stderr))
  })
}

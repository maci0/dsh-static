import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const distribution = process.env.DSH_STAGED_DIST ?? join(root, 'dist')

for (const [mode, name] of [['per-call', 'ptc-control.mjs'], ['persistent-in-memory', 'ptc-persistent-control.mjs']]) {
test(`relocated current ${mode} PTC executes typed bindings with real confinement, cancellation and deadlines without external Node`, { timeout: 60000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh PTC 雪-')), home = join(directory, 'home'), install = join(directory, 'installed runtime 雪')
  try {
    mkdirSync(home); cpSync(distribution, install, { recursive: true })
    const fixture = join(home, 'control.mjs')
    cpSync(join(root, 'tools/runtime/fixtures', name), fixture)
    const args = [fixture, join(install, 'node_modules/@deepseek-ai/dsh-ptc-runtime-node/package.json')]
    const env = { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: '/__dsh_no_external_runtime__', LANG: 'C.UTF-8', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*', DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true' }
    const options = { cwd: home, env, encoding: 'utf8', timeout: 25000 }
    const expected = spawnSync(process.execPath, args, options)
    assert.ifError(expected.error); assert.equal(expected.status, 0, expected.stdout + expected.stderr)
    const actual = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', root,
      ...existsSync('/usr/bin/node') ? ['--ro-bind', '/dev/null', '/usr/bin/node'] : [],
      '--bind', home, home, '--chdir', home, join(install, 'dsh'), ...args], options)
    assert.ifError(actual.error); assert.equal(actual.status, 0, actual.stdout + actual.stderr)
    assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout))
    assert.equal(existsSync(join(home, '.dsh-native')), false)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
}

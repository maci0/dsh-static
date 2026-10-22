import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const distribution = process.env.DSH_STAGED_DIST ?? join(root, 'dist')

for (const [name, fixtureName, packageName] of [
  ['Cordis runner', 'cordis-vm-control.mjs', 'dsh-cordis-host-runner'],
  ['workflow engine through confined PTC', 'workflow-vm-control.mjs', 'dsh-workflow-ptc'],
]) {
  test(`relocated current ${name} executes and disposes real VM programs with diagnostics and deadlines`, { timeout: 60000 }, () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh VM 雪-')), home = join(directory, 'home'), install = join(directory, 'installed runtime 雪')
    try {
      mkdirSync(home); cpSync(distribution, install, { recursive: true })
      const fixture = join(home, 'control.mjs')
      cpSync(join(root, 'tools/runtime/fixtures', fixtureName), fixture)
      const args = [fixture, join(install, `node_modules/@deepseek-ai/${packageName}/package.json`)]
      const env = { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: '/__dsh_no_external_runtime__', LANG: 'C.UTF-8', HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*', DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true' }
      const options = { cwd: home, env, encoding: 'utf8', timeout: 25000 }
      const expected = spawnSync(process.execPath, args, options)
      assert.ifError(expected.error); assert.equal(expected.status, 0, expected.stdout + expected.stderr)
      const actual = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', root,
        ...['/usr/bin/node', '/usr/bin/nodejs'].filter(existsSync).flatMap(path => ['--ro-bind', '/dev/null', path]),
        '--bind', home, home, '--chdir', home, join(install, 'dsh'), ...args], options)
      assert.ifError(actual.error); assert.equal(actual.status, 0, actual.stdout + actual.stderr)
      assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout))
      assert.equal(existsSync(join(home, '.dsh-native')), false)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
}

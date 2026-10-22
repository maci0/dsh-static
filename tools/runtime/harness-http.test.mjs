import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))

async function boot(t, command, args, hideWorkspace) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-runtime-http-'))
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, DSH_HOME: home, DO_NOT_TRACK: '1', OTEL_SDK_DISABLED: 'true' }
  delete env.DSH_INSTALL
  delete env.DEEPSEEK_API_KEY
  const appArgs = [...args, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0']
  const child = spawn(hideWorkspace ? 'bwrap' : command, hideWorkspace ? [
    '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', root,
    '--setenv', 'PATH', '/__dsh_no_external_runtime__',
    ...existsSync('/usr/bin/node') ? ['--ro-bind', '/dev/null', '/usr/bin/node'] : [],
    '--bind', home, home, '--chdir', home, command, ...appArgs,
  ] : appArgs, {
    cwd: home, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const exited = new Promise(resolve => child.once('exit', resolve))
  t.after(async () => {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, 'SIGTERM')
      let timeout
      await Promise.race([exited, new Promise(resolve => { timeout = setTimeout(resolve, 2_000) })])
      clearTimeout(timeout)
      if (child.exitCode === null && child.signalCode === null) { process.kill(-child.pid, 'SIGKILL'); await exited }
    }
    rmSync(home, { recursive: true, force: true })
  })
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Web startup timed out: ${stderr}`)), 10_000)
    const fail = error => { clearTimeout(timer); reject(error) }
    child.once('error', fail)
    child.once('exit', code => fail(new Error(`Web exited ${code}: ${stderr}`)))
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk
      const match = stdout.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)
      if (match) { clearTimeout(timer); resolve(match[0]) }
    })
  })
  return { child, url, stderr: () => stderr }
}

for (const [name, command, args, hideWorkspace] of [
  ['Node reference', process.execPath, [join(root, 'deepseek-harness/apps/cli/lib/bin.js')]],
  ['scriptc prototype', process.env.DSH_NATIVE_BINARY ?? join(root, 'tools/runtime/.build/harness/dsh'), [], process.env.DSH_NATIVE_HIDE_WORKSPACE === '1'],
]) {
  test(`${name}: real UI assets, authenticated Session RPC, and trust rejection`, { timeout: 30_000 }, async t => {
    const app = await boot(t, command, args, hideWorkspace)
    const origin = new URL(app.url).origin
    const request = (path, options = {}) => fetch(origin + path, { ...options, signal: AbortSignal.timeout(5_000) })
    const bootstrap = await fetch(app.url, { redirect: 'manual', signal: AbortSignal.timeout(5_000) })
    assert.ok(bootstrap.status === 302 || bootstrap.status === 303, `bootstrap status ${bootstrap.status}`)
    const cookie = bootstrap.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ')
    assert.ok(cookie)
    await bootstrap.arrayBuffer()
    const page = await request('/', { headers: { cookie } })
    assert.equal(page.status, 200, app.stderr())
    const html = await page.text()
    assert.match(html, /<html/i)
    const asset = html.match(/(?:src|href)="([^"]+\.js(?:\?[^" ]*)?)"/)
    assert.ok(asset, 'HTML must refer to a real application script')
    const script = await fetch(new URL(asset[1], origin), { signal: AbortSignal.timeout(5_000) })
    assert.equal(script.status, 200)
    assert.ok((await script.arrayBuffer()).byteLength > 1_000)
    const unauthorized = await request('/api/session/list')
    assert.equal(unauthorized.status, 401)
    await unauthorized.arrayBuffer()
    const forbidden = await new Promise((resolve, reject) => {
      // fetch rewrites Host; use a raw request to exercise the authority fence.
      const req = httpRequest(origin + '/api/session/list', { headers: { cookie, host: 'rebinding.invalid' } }, res => {
        res.resume()
        res.once('end', () => resolve(res.statusCode))
      })
      req.once('error', reject)
      req.setTimeout(5_000, () => req.destroy(new Error('authority check timed out')))
      req.end()
    })
    assert.equal(forbidden, 403)
    const rpc = body => request('/api/session/list', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const invalid = await rpc({})
    assert.equal(invalid.status, 200)
    assert.equal((await invalid.json()).result.error.code, 'gateway/bad-request')
    const response = await rpc({
      type: 'client-request', rpcId: 'native-session-control', method: 'session/list', payload: { args: { _request: {} } },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      type: 'server-response', rpcId: 'native-session-control', result: { ok: true, value: { items: [] } },
    })
    assert.equal(app.child.exitCode, null, app.stderr())
  })
}

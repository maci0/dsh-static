import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(process.argv[2]), load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const ctx = new Context(), agent = { id: 'vm-control-session', steer() {}, inject() {} }
try {
  for (const name of ['@deepseek-ai/cordis-plugin-timer', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools']) {
    await ctx.plugin((await load(name)).default)
  }
  await ctx.plugin((await load('@deepseek-ai/dsh-cordis-host-runner')).default, { vmTimeoutMs: 25 })
  const runner = ctx.dynamicCordisRunner
  const define = code => runner.define({ sessionId: agent.id, plugin: { kind: 'new', idPrefix: 'probe' }, name: 'VM control', purpose: 'runtime compatibility', code: { host: code } })
  assert.throws(() => define('return { type: "text" as const };'), error => {
    assert.match(error.message, /plain JavaScript, not TypeScript/)
    assert.match(error.message, /cordis-dyn-code.host.js:2\nreturn \{ type: "text" as const \};\n/)
    assert.match(error.message, /\^/)
    return true
  })
  const defined = define(`
    let count = 0;
    globalThis.__cordisVmPrivate = 9;
    harness.handle('double', async args => {
      await Promise.resolve();
      return { value: args.values[0] * 2, array: args.values instanceof Array,
        object: args instanceof Object, count: ++count, process: typeof process, buffer: typeof Buffer };
    });
    return { name: 'vm-control', apply(ctx) {
      ctx.provide('vmControl', { check(error) { return error instanceof Error } });
    } };
  `)
  const started = await runner.run(agent, defined.pluginId, defined.packageId, 'run')
  assert.equal(started.ok, true, JSON.stringify(started))
  const invocation = await runner.invoke(defined.pluginId, started.pluginRunId, 'double', { values: [21] })
  assert.deepEqual(invocation, { ok: true, value: { value: 42, array: true, object: true, count: 1, process: 'undefined', buffer: 'undefined' } })
  assert.equal(ctx.vmControl.check(Error('host error')), true)
  assert.equal(globalThis.__cordisVmPrivate, undefined)
  assert.equal((await runner.stop(agent, defined.pluginId)).ok, true)
  assert.equal(ctx.get('vmControl'), undefined)
  assert.equal((await runner.invoke(defined.pluginId, started.pluginRunId, 'double', { values: [21] })).code, 'plugin-not-running')
  const loop = define('for (;;) {}')
  const timedOut = await runner.run(agent, loop.pluginId, loop.packageId, 'run')
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.message, /Script execution timed out after 25ms/)
  const imported = define('await import("node:fs");return {apply(){}}')
  const denied = await runner.run(agent, imported.pluginId, imported.packageId, 'run')
  assert.equal(denied.ok, false)
  assert.match(denied.message, /A dynamic import callback was not specified/)
  const recovered = define('return { name:"vm-recovered", apply(ctx){ctx.provide("vmRecovered", 42)} }')
  assert.equal((await runner.run(agent, recovered.pluginId, recovered.packageId, 'run')).ok, true)
  assert.equal(ctx.vmRecovered, 42)
  await runner.stop(agent, recovered.pluginId)
  console.log(JSON.stringify({ invocation: invocation.value, diagnostics: true, disposal: true, timeout: true, imports: 'denied', recovery: 42 }))
} finally { await ctx.fiber.dispose() }

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(process.argv[2])
const load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis')
const { NodePtcRuntime } = await load('@deepseek-ai/dsh-ptc-runtime-node')
const ctx = new Context()
const outside = join(process.cwd(), 'unchanged.txt')
writeFileSync(outside, 'unchanged')
try {
  for (const name of ['session-projection', 'fs-local', 'subprocess-local', 'sandbox-local']) {
    await ctx.plugin((await load('@deepseek-ai/dsh-' + name)).default, {})
  }
  await ctx.plugin((await load('@deepseek-ai/dsh-sandbox-policy')).default, { mode: 'read-only' })
  await ctx.plugin(NodePtcRuntime, { maxOutputBytes: 4096, graceMs: 50 })
  const run = request => ctx.ptcRuntime.run(ctx.ptcRuntime.resolve({ bindings: [], ...request }))
  const result = await run({
    program: `const {writeFileSync}=await import('node:fs');let denied=false;try{writeFileSync(${JSON.stringify(outside)},'changed')}catch(error){denied=['EACCES','EPERM','EROFS'].includes(error.code)}if(!denied)throw Error('read-only write was not denied');console.log('write-denied');const doubled:number=await tools.double({n:21});console.log('halfway',doubled);let failure;try{await tools.fail({})}catch(error){failure={typed:error instanceof ToolCallError,name:error.name,toolName:error.toolName,message:error.message}}return {doubled,failure,environment:Object.keys(process.env)};`,
    bindings: [{ global: 'tools', functions: { double: async args => args.n * 2, fail: async () => { throw Error('denied') } }, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }],
  })
  assert.equal(result.error, undefined)
  assert.deepEqual(result.value, { doubled: 42, failure: { typed: true, name: 'ToolCallError', toolName: 'fail', message: 'denied' }, environment: [] })
  assert.deepEqual(result.logs, ['write-denied', 'halfway 42'])
  assert.equal(result.sandbox.enforcement, 'full')
  assert.equal(readFileSync(outside, 'utf8'), 'unchanged')
  const thrown = await run({ program: "throw Error('program failure')" })
  assert.equal(thrown.error.kind, 'exception'); assert.match(thrown.error.message, /program failure/)
  const overflow = await run({ program: "console.log('x'.repeat(8192));return 1;" })
  assert.equal(overflow.error.kind, 'output-limit')
  const timeout = await run({ program: "console.log('before hot loop');for(;;){}", timeoutMs: 1500 })
  assert.equal(timeout.error.kind, 'timeout'); assert.deepEqual(timeout.logs, ['before hot loop'])
  const entered = Promise.withResolvers(), controller = new AbortController()
  const active = run({ program: 'void tools.enter({});for(;;){}', timeoutMs: 5000, signal: controller.signal,
    bindings: [{ global: 'tools', functions: { enter: async () => { entered.resolve(); return null } } }] })
  await entered.promise
  controller.abort('stop control')
  assert.deepEqual((await active).error, { kind: 'abort', message: 'stop control' })
  assert.equal((await run({ program: 'return 43;' })).value, 43)
  console.log(JSON.stringify({ value: result.value, logs: result.logs, sandbox: result.sandbox, exception: thrown.error.kind, overflow: overflow.error.kind, timeout: timeout.error.kind, cancellation: 'abort', recovery: 43 }))
} finally { await ctx.fiber.dispose() }

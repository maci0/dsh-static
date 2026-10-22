import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire(process.argv[2]), load = name => import(pathToFileURL(require.resolve(name)).href)
const { Context } = await load('@deepseek-ai/cordis'), { NodePtcRuntime } = await load('@deepseek-ai/dsh-ptc-runtime-node')
const ctx = new Context(), stateOwner = {}, otherOwner = {}
const outside = join(process.cwd(), 'persistent-unchanged.txt'), working = join(process.cwd(), 'working 雪')
writeFileSync(outside, 'unchanged'); mkdirSync(working, { recursive: true }); writeFileSync(join(working, 'value.mjs'), 'export default 44;')
try {
  for (const name of ['session-projection', 'fs-local', 'subprocess-local', 'sandbox-local']) await ctx.plugin((await load('@deepseek-ai/dsh-' + name)).default, {})
  await ctx.plugin((await load('@deepseek-ai/dsh-sandbox-policy')).default, { mode: 'read-only' })
  await ctx.plugin(NodePtcRuntime, { executionMode: 'persistent-in-memory', maxOutputBytes: 4096, graceMs: 50 })
  const run = (program, options = {}) => ctx.ptcRuntime.run(ctx.ptcRuntime.resolve({ program, bindings: [], stateOwner, ...options }))
  assert.equal((await run('let retained: number = 21;')).error, undefined)
  assert.equal((await run('retained * 2')).value, 42)
  assert.equal((await run('typeof retained', { stateOwner: otherOwner })).value, 'undefined')
  const bound = await run('const doubled:number=await tools.double({n:retained});console.log("persistent",doubled);let failure;try{await tools.fail({})}catch(error){failure={typed:error instanceof ToolCallError,name:error.name,toolName:error.toolName,message:error.message}}({doubled,failure,environment:Object.keys(process.env)})', {
    bindings: [{ global: 'tools', functions: { double: async args => args.n * 2, fail: async () => { throw Error('denied') } }, errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' } }],
  })
  assert.equal(bound.error, undefined)
  assert.deepEqual(bound.value, { doubled: 42, failure: { typed: true, name: 'ToolCallError', toolName: 'fail', message: 'denied' }, environment: [] })
  assert.deepEqual(bound.logs, ['persistent 42'])
  assert.equal(bound.sandbox.enforcement, 'full')
  const denied = await run(`const fs=await import('node:fs');let denied=false;try{fs.writeFileSync(${JSON.stringify(outside)},'changed')}catch(error){denied=['EACCES','EPERM','EROFS'].includes(error.code)}denied`)
  assert.equal(denied.value, true); assert.equal(readFileSync(outside, 'utf8'), 'unchanged')
  const imported = await run('const imported=(await import("./value.mjs")).default;({imported,cwd:process.cwd()})', { cwd: working })
  assert.deepEqual(imported.value, { imported: 44, cwd: working })
  const redeclared = await run('let retained=9;')
  assert.equal(redeclared.error.kind, 'exception'); assert.equal((await run('retained')).value, 21)
  const thrown = await run('throw Error("persistent failure")')
  assert.equal(thrown.error.kind, 'exception'); assert.match(thrown.error.message, /persistent failure/)
  assert.equal((await run('retained')).value, 21)
  await ctx.ptcRuntime.release(stateOwner)
  assert.equal((await run('typeof retained')).value, 'undefined')
  const timeout = await run('console.log("before persistent loop");for(;;){}', { timeoutMs: 1500 })
  assert.equal(timeout.error.kind, 'timeout'); assert.deepEqual(timeout.logs, ['before persistent loop'])
  assert.equal((await run('typeof retained')).value, 'undefined')
  const entered = Promise.withResolvers(), controller = new AbortController()
  const active = run('void tools.enter({});for(;;){}', { timeoutMs: 5000, signal: controller.signal,
    bindings: [{ global: 'tools', functions: { enter: async () => { entered.resolve(); return null } } }] })
  await Promise.race([entered.promise, active.then(result => { throw Error('program exited before binding: ' + JSON.stringify(result.error)) })])
  controller.abort('stop persistent control')
  assert.deepEqual((await active).error, { kind: 'abort', message: 'execution canceled; retained variables were cleared' })
  const overflow = await run('console.log("x".repeat(8192))')
  assert.equal(overflow.error.kind, 'output-limit')
  const recovered = await run('let recovered:number=45;recovered')
  assert.equal(recovered.value, 45)
  console.log(JSON.stringify({ retained: 42, isolated: true, bound: bound.value, readOnly: denied.value, imported: imported.value, redeclaration: redeclared.error.kind, exception: thrown.error.kind, timeout: timeout.error.kind, cancellation: 'abort', overflow: overflow.error.kind, recovery: recovered.value }))
} finally { await ctx.fiber.dispose() }

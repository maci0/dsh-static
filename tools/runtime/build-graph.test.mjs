import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import test from 'node:test'
import { buildModuleGraph } from './build-graph.mjs'

test('literal data URL dependencies retain their URL identities when embedded file keys move', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-data-graph-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entry = join(root, 'entry.mjs'), json = 'data:application/json,' + encodeURIComponent('{"answer":42}')
  const code = `import { basename } from 'node:path';import value from ${JSON.stringify(json)} with {type:'json'};export default {answer:value.answer,name:basename('/a/b')};`
  const data = 'data:text/javascript,' + encodeURIComponent(code)
  writeFileSync(entry, `import value from ${JSON.stringify(data)};export default value;`)
  const graph = buildModuleGraph([{ from: entry, specifier: './entry.mjs' }], key => '/embedded/' + relative(root, key))
  assert.equal(graph.unresolved.length, 0)
  assert.deepEqual(graph.modules.map(module => module.key), ['/embedded/entry.mjs', data, json])
  assert.ok(graph.edges.some(edge => edge.from === data && edge.to === json))
  assert.ok(graph.edges.some(edge => edge.from === data && edge.to === 'node:path'))
  const jsonModule = graph.modules.find(module => module.key === json)
  assert.equal(jsonModule.format, 'esm')
  const namespace = await import('data:text/javascript;base64,' + Buffer.from(jsonModule.source).toString('base64'))
  assert.deepEqual(namespace.default, { answer: 42 })
})

test('the current SDK syntax server builds real import and require graphs and CommonJS facades', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-current-graph-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, text) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text) }
  write('package.json', '{"type":"module"}')
  write('entry.mjs', `import 'dual'; import { answer } from './common.cjs'; import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); require('dual'); import('missing-optional'); const ignored = 'require("not-a-dependency")';`)
  write('common.cjs', 'exports.answer=42; module.exports.extra=7;')
  write('node_modules/dual/package.json', '{"name":"dual","exports":{"import":"./import.mjs","require":"./require.cjs"}}')
  write('node_modules/dual/import.mjs', 'export default 1;')
  write('node_modules/dual/require.cjs', 'module.exports = 2;')
  const entry = join(root, 'entry.mjs')
  const graph = buildModuleGraph([{ from: entry, specifier: './entry.mjs' }])
  assert.equal(graph.errors.length, 0)
  assert.equal(graph.modules.length, 4)
  assert.deepEqual(graph.edges.filter(edge => edge.specifier === 'dual').map(edge => [edge.kind, edge.to]), [
    ['import', join(root, 'node_modules/dual/import.mjs')], ['require', join(root, 'node_modules/dual/require.cjs')],
  ])
  assert.deepEqual(graph.unresolved.map(item => [item.specifier, item.code]), [['missing-optional', 'ERR_MODULE_NOT_FOUND']])
  const common = graph.modules.find(module => module.key === join(root, 'common.cjs'))
  const original = globalThis.__scr_require
  globalThis.__scr_require = createRequire(entry)
  t.after(() => { if (original === undefined) delete globalThis.__scr_require; else globalThis.__scr_require = original })
  const namespace = await import('data:text/javascript;base64,' + Buffer.from(common.esm).toString('base64'))
  assert.equal(namespace.answer, 42)
  assert.equal(namespace.extra, 7)
  assert.equal(namespace['module.exports'], namespace.default)
  const mapped = buildModuleGraph([{ from: entry, specifier: './entry.mjs' }], key => '/embedded/' + relative(root, key))
  assert.equal(mapped.modules[0].key, '/embedded/entry.mjs')
  assert.ok(mapped.edges.every(edge => edge.from.startsWith('/embedded/') && (edge.to.startsWith('/embedded/') || edge.to.startsWith('node:'))))
  globalThis.__scr_require = key => createRequire(entry)(join(root, key.slice('/embedded/'.length)))
  const moved = await import('data:text/javascript;base64,' + Buffer.from(mapped.modules.find(module => module.key === '/embedded/common.cjs').esm).toString('base64'))
  assert.equal(moved.answer, 42)
  assert.equal(moved.extra, 7)
  assert.throws(() => buildModuleGraph([{ from: entry, specifier: 'missing-entry' }]), { code: 'ERR_MODULE_NOT_FOUND' })
})

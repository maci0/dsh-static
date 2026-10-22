import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { writeModuleGraph } from './embed-graph.mjs'

test('cached native builds embed changed same-size source payloads', t => {
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-payload-rebuild-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const runtime = fileURLToPath(new URL('./', import.meta.url))
  const entry = join(temporary, 'entry.c'), binary = join(temporary, 'payload-control')
  writeFileSync(entry, `#include <stdio.h>
#include "modules.c"
void scr_island_modules(const ScrIslandModule *m,size_t nm,const ScrIslandEdge *e,size_t ne) {(void)m;(void)nm;(void)e;(void)ne;}
int main(void) {return fputs(modules[0].src,stdout)<0;}
`)
  for (const value of [41, 42]) {
    const source = `export const value=${value};`
    writeModuleGraph({ modules: [{ key: '/control.mjs', source, format: 'esm' }], edges: [] }, temporary)
    const compiled = spawnSync(join(runtime, '../zigcc'), ['-target', 'x86_64-linux-musl', '-DSCR_DYNAMIC', '-Wno-comment',
      '-I', join(runtime, 'vendor/scriptc/src'), entry, join(temporary, 'payload.S'), '-o', binary], { encoding: 'utf8', timeout: 20_000 })
    assert.ifError(compiled.error)
    assert.equal(compiled.status, 0, compiled.stderr)
    const executed = spawnSync(binary, [], { encoding: 'utf8' })
    assert.equal(executed.status, 0, executed.stderr)
    assert.equal(executed.stdout, source)
  }
})

test('graph payload preserves UTF-8 source bytes independently of C quoting', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-module-graph-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const key = '/fixture/雪".mjs'
  const source = 'export const text = "雪\\n";\n'
  writeModuleGraph({ modules: [{ key, source, format: 'esm' }], edges: [] }, root)
  assert.deepEqual(readFileSync(join(root, 'payload.bin')), Buffer.from(`${key}\0${source}\0`))
  assert.ok(readFileSync(join(root, 'modules.c'), 'utf8').includes(`TEXT(${Buffer.byteLength(key) + 1})`))
  assert.ok(readFileSync(join(root, 'modules.c'), 'utf8').includes(`, ${Buffer.byteLength(source)}, 0, 0,`))
})

test('invalid graph records cannot replace an existing payload', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-module-graph-'))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  const valid = { modules: [{ key: '/a.js', source: 'export {}', format: 'esm' }], edges: [] }
  writeModuleGraph(valid, root)
  const before = readFileSync(join(root, 'payload.bin'))
  for (const graph of [
    { modules: [], edges: [], errors: [{ message: 'unresolved entry' }] },
    { modules: [{ key: '/a.js', source: '', format: 'unknown' }], edges: [] },
    { modules: [{ key: '/a\0.js', source: '', format: 'esm' }], edges: [] },
    { modules: [], edges: [{ from: '/a', specifier: './b', to: '/b', kind: 'unknown' }] },
    { modules: [], edges: [{ from: '/a', specifier: './b', to: null, kind: 'import' }] },
  ]) {
    assert.throws(() => writeModuleGraph(graph, root))
    assert.deepEqual(readFileSync(join(root, 'payload.bin')), before)
  }
  const absent = join(root, 'invalid')
  assert.throws(() => writeModuleGraph({}, absent))
  assert.equal(existsSync(absent), false)
})

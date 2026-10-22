import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

export function payloadAssembly(payload, bytes, symbol) {
  return `.section .rodata.${symbol},"a",@progbits
# Payload SHA256: ${createHash('sha256').update(bytes).digest('hex')}
.global ${symbol}
.global ${symbol}_end
.type ${symbol},@object
${symbol}:
.incbin ${JSON.stringify(payload)}
${symbol}_end:
.byte 0
.size ${symbol}, ${symbol}_end - ${symbol}
.section .note.GNU-stack,"",@progbits
`
}

/** Write native module tables and a binary source payload without C string escaping. */
export function writeModuleGraph(graph, directory) {
  const formats = { esm: 0, cjs: 1, json: 2 }
  const kinds = { any: 0, import: 1, require: 2 }
  if (!Array.isArray(graph.modules) || !Array.isArray(graph.edges)) throw new Error('Expected modules and edges arrays')
  if (graph.errors !== undefined && (!Array.isArray(graph.errors) || graph.errors.length)) throw new Error('Module graph has resolution errors')
  const chunks = [], offsets = new Map()
  let size = 0
  const text = (value, label) => {
    if (typeof value !== 'string') throw new Error(`Expected ${label} string`)
    if (label !== 'module source' && label !== 'CommonJS facade' && value.includes('\0')) throw new Error(`NUL in ${label}`)
    let offset = offsets.get(value)
    if (offset === undefined) {
      const bytes = Buffer.from(value + '\0')
      offset = size
      size += bytes.length
      if (size > 0xffffffff) throw new Error('Embedded module payload exceeds 4 GiB')
      offsets.set(value, offset)
      chunks.push(bytes)
    }
    return `TEXT(${offset})`
  }
  const modules = graph.modules.map((module) => {
    if (!Object.hasOwn(formats, module.format)) throw new Error(`Unknown module format: ${module.format}`)
    const key = text(module.key, 'module key'), source = text(module.source, 'module source')
    const esm = module.esm === undefined ? 'NULL' : text(module.esm, 'CommonJS facade')
    return `  {${key}, ${source}, ${Buffer.byteLength(module.source)}, 0, ${formats[module.format]}, ${esm}, ${Buffer.byteLength(module.esm ?? '')}, 0},`
  })
  const edges = graph.edges.map((edge) => {
    if (!Object.hasOwn(kinds, edge.kind)) throw new Error(`Unknown module edge kind: ${edge.kind}`)
    return `  {${text(edge.from, 'importer')}, ${text(edge.specifier, 'specifier')}, ${text(edge.to, 'target')}, ${kinds[edge.kind]}},`
  })
  const root = resolve(directory)
  const payload = join(root, 'payload.bin')
  const c = `#include "scr_runtime.h"
extern const unsigned char dsh_module_payload[];
#define TEXT(offset) ((const char *)dsh_module_payload + (offset))
static const ScrIslandModule modules[] = {
${modules.length ? modules.join('\n') : '  {0},'}
};
static const ScrIslandEdge edges[] = {
${edges.length ? edges.join('\n') : '  {0},'}
};
void dsh_install_app_modules(void) { scr_island_modules(modules, ${modules.length}, edges, ${edges.length}); }
`
  const bytes = Buffer.concat(chunks)
  const assembly = payloadAssembly(payload, bytes, 'dsh_module_payload')
  mkdirSync(root, { recursive: true })
  writeFileSync(payload, bytes)
  writeFileSync(join(root, 'modules.c'), c)
  writeFileSync(join(root, 'payload.S'), assembly)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  writeModuleGraph(JSON.parse(readFileSync(process.argv[2], 'utf8')), process.argv[3])
}

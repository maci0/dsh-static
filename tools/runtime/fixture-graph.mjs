import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { writeModuleGraph } from './embed-graph.mjs'

const graph = JSON.parse(readFileSync(new URL('./fixture-graph.json', import.meta.url), 'utf8'))
const key = '/__dsh_runtime__/module-loader.mjs'
const lexerKey = '/__dsh_runtime__/cjs-lexer.mjs'
const lexerSourceKey = '/__dsh_runtime__/cjs-module-lexer.cjs'
const require = createRequire(import.meta.url)
const exportsKey = '/__dsh_runtime__/resolve.exports.mjs'
const typescriptKey = '/__dsh_runtime__/typescript.mjs'
const amaroKey = '/__dsh_runtime__/amaro/index.cjs'
const amaroInternalKey = '/__dsh_runtime__/amaro/internal.cjs'
graph.modules.push(
  { key: typescriptKey, source: readFileSync(new URL('./typescript.mjs', import.meta.url), 'utf8'), format: 'esm' },
  { key: amaroKey, source: readFileSync(new URL('./vendor/amaro/dist/index.js', import.meta.url), 'utf8'), format: 'cjs' },
  { key: amaroInternalKey, source: readFileSync(new URL('./vendor/amaro/dist/internal.js', import.meta.url), 'utf8'), format: 'cjs' },
  { key: lexerKey, source: readFileSync(new URL('./cjs-lexer.mjs', import.meta.url), 'utf8'), format: 'esm' },
  { key: lexerSourceKey, source: readFileSync(require.resolve('cjs-module-lexer'), 'utf8'), format: 'cjs' },
  { key, source: readFileSync(new URL('./module-loader.mjs', import.meta.url), 'utf8'), format: 'esm' },
  { key: exportsKey, source: readFileSync(new URL('../node_modules/resolve.exports/dist/index.mjs', import.meta.url), 'utf8'), format: 'esm' },
)
graph.edges.push(
  { from: key, specifier: './typescript.mjs', to: typescriptKey, kind: 'import' },
  { from: typescriptKey, specifier: './vendor/amaro/dist/index.js', to: amaroKey, kind: 'require' },
  { from: amaroKey, specifier: './internal.js', to: amaroInternalKey, kind: 'require' },
  { from: key, specifier: './cjs-lexer.mjs', to: lexerKey, kind: 'import' },
  { from: lexerKey, specifier: 'cjs-module-lexer', to: lexerSourceKey, kind: 'require' },
  { from: key, specifier: 'resolve.exports', to: exportsKey, kind: 'import' })
writeModuleGraph(graph, process.argv[2])

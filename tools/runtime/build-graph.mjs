import { readFileSync, realpathSync } from 'node:fs'
import { extname } from 'node:path'
import { isBuiltin } from 'node:module'
import { commonJsFacade, createResolver, createSourceLoader, moduleFormat } from './module-loader.mjs'
// These syntax and lexer interfaces are pinned with the compiler SDK.
import { parseSourceFile, closeSourceParser } from '../node_modules/@scriptc/compiler/dist/frontend/ts7/source-parser-node.js'
import * as syntax from '../node_modules/@scriptc/compiler/dist/frontend/ts7/syntax.js'
import { cjsLexerVisibleNames } from '../node_modules/@scriptc/compiler/dist/frontend/cjs-lexer.js'

function specifiers(source, key) {
  const result = new Map()
  const add = (specifier, kind) => result.set(`${kind}:${specifier}`, { specifier, kind })
  const file = parseSourceFile(key, source, 'js')
  syntax.walkPreorder(file, node => {
    if ((syntax.isImportDeclaration(node) || syntax.isExportDeclaration(node)) && syntax.isStringLiteralLike(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, 'import')
    } else if (syntax.isCallExpression(node) && syntax.isStringLiteralLike(node.arguments.nodes[0])) {
      if (node.expression.kind === syntax.SyntaxKind.ImportKeyword) add(node.arguments.nodes[0].text, 'import')
      else if (syntax.isIdentifier(node.expression) && (node.expression.text === 'require' || node.expression.text === '__require')) add(node.arguments.nodes[0].text, 'require')
    }
  })
  return [...result.values()]
}

/** Collect literal runtime dependencies; unresolved optional imports remain real runtime failures. */
export function buildModuleGraph(entries, mapKey = key => key) {
  const resolver = createResolver()
  const loadSource = createSourceLoader(resolver)
  const mappedKey = key => key.startsWith('data:') ? key : mapKey(key)
  const modules = new Map(), edges = [], unresolved = [], nativeAddons = new Set()
  const seenEdges = new Set()
  const resolveUse = (from, specifier, kind, required = false) => {
    let key
    try { key = resolver.resolve(from, specifier, kind) } catch (error) {
      if (required) throw error
      unresolved.push({ from, specifier, kind, code: error.code, message: error.message })
      return
    }
    const edge = { from, specifier, to: key, kind }
    const identity = JSON.stringify(edge)
    if (!seenEdges.has(identity)) { seenEdges.add(identity); edges.push(edge) }
    if (isBuiltin(key)) return key
    if (key.endsWith('.node')) { nativeAddons.add(key); return key }
    visit(key)
    return key
  }
  const visit = key => {
    if (modules.has(key)) return
    const data = key.startsWith('data:')
    if (!data && !['.js','.mjs','.cjs','.json',''].includes(extname(key))) throw new Error(`Unsupported runtime source: ${key}`)
    const format = moduleFormat(key)
    const source = data ? loadSource(key, 'import', format === 'json' ? { type: 'json' } : undefined)[0] : readFileSync(key, 'utf8').replace(/^#![^\n]*/, '')
    const module = { key, source, format: data ? 'esm' : format }
    modules.set(key, module)
    if (module.format === 'json') { JSON.parse(module.source); return }
    for (const use of specifiers(module.source, key)) resolveUse(key, use.specifier, use.kind)
  }
  try {
    for (const entry of entries) resolveUse(realpathSync(entry.from), entry.specifier, entry.kind ?? 'import', true)
    const targets = new Map(edges.map(edge => [`${edge.from}\0${edge.specifier}\0${edge.kind}`, edge.to]))
    const memo = new Map()
    for (const module of modules.values()) {
      if (module.format !== 'cjs') continue
      const names = cjsLexerVisibleNames(module, item => item.source, (from, specifier) => {
        const target = modules.get(targets.get(`${from.key}\0${specifier}\0require`))
        return target?.format === 'cjs' ? target : null
      }, memo)
      module.esm = commonJsFacade(mappedKey(module.key), names)
    }
    return {
      modules: [...modules.values()].map(module => ({ ...module, key: mappedKey(module.key) })),
      edges: edges.map(edge => ({ ...edge, from: mappedKey(edge.from), to: isBuiltin(edge.to) ? edge.to : mappedKey(edge.to) })),
      unresolved, nativeAddons: [...nativeAddons].sort(), errors: [],
    }
  } finally {
    closeSourceParser()
  }
}

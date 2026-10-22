import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isBuiltin } from 'node:module'
import { URL, fileURLToPath, pathToFileURL } from 'node:url'
import { Buffer } from 'node:buffer'
import { exports as packageExports, imports as packageImports } from 'resolve.exports'
import { parse as parseCommonJs } from './cjs-lexer.mjs'
import { stripTypeScriptTypes } from './typescript.mjs'

const fail = (code, message, Constructor = Error) => Object.assign(new Constructor(message), { code })
const isUrl = key => /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(key)
const moduleUrl = key => isUrl(key) ? key : pathToFileURL(key).href

function dataFormat(url) {
  const mime = /^([^/]+\/[^;,]+)(?:;[^,]*)?,/.exec(url.pathname)?.[1]
  const format = /^\s*(text|application)\/javascript\s*(;\s*charset=utf-?8\s*)?$/i.test(mime) ? 'esm' : mime === 'application/json' ? 'json' : mime === 'application/wasm' ? 'wasm' : undefined
  if (!format) throw fail('ERR_UNKNOWN_MODULE_FORMAT', `Unknown module format: ${mime ?? 'null'} for URL ${url.href}`, RangeError)
  return format
}

// Node's data URL loader uses byte percent-decoding and forgiving base64, not decodeURIComponent.
function dataModule(key, mode, attributes = {}) {
  const url = new URL(key), input = url.href.split('#')[0].slice(5), comma = input.indexOf(',')
  const invalid = () => { throw fail('ERR_INVALID_URL', 'Invalid URL', TypeError) }
  if (comma === -1) invalid()
  const format = dataFormat(url)
  for (const name of Object.keys(attributes ?? {})) {
    if (name !== 'type' || attributes[name] !== 'json') throw fail('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', `Import attribute "${name}" with value "${attributes[name]}" is not supported in ${key}`, TypeError)
  }
  if (attributes?.type === 'json' && format !== 'json') throw fail('ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', `Module "${key}" is not of type "json"`, TypeError)
  if (format === 'json' && attributes?.type !== 'json') throw fail('ERR_IMPORT_ATTRIBUTE_MISSING', `Module "${key}" needs an import attribute of "type: json"`, TypeError)
  if (format === 'wasm') throw fail('ERR_NOT_IMPLEMENTED', 'WebAssembly ESM module imports are not implemented')
  if (mode === 'validate') return ['', 0]
  const encoded = Buffer.from(input.slice(comma + 1)), bytes = Buffer.alloc(encoded.length)
  let length = 0
  for (let index = 0; index < encoded.length; index++) {
    if (encoded[index] === 37 && /^[\da-f]{2}$/i.test(encoded.subarray(index + 1, index + 3).toString())) {
      bytes[length++] = parseInt(encoded.subarray(index + 1, index + 3).toString(), 16); index += 2
    } else bytes[length++] = encoded[index]
  }
  let body = bytes.subarray(0, length)
  if (/; *base64$/i.test(input.slice(0, comma).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ''))) {
    const base64 = body.toString('latin1').replace(/[\t\n\f\r ]/g, '')
    const unpadded = base64.length % 4 === 0 ? base64.replace(/={1,2}$/, '') : base64
    if (unpadded.length % 4 === 1 || /[^+/\da-z]/i.test(unpadded)) invalid()
    body = Buffer.from(base64, 'base64')
  }
  const source = body.toString('utf8').replace(/^\uFEFF/, '')
  if (format === 'json') {
    JSON.parse(source)
    return [`export default JSON.parse(${JSON.stringify(source)});`, 0]
  }
  return [source, 0]
}
const missing = (request, parent, mode) => fail(mode === 'require' ? 'MODULE_NOT_FOUND' : 'ERR_MODULE_NOT_FOUND',
  `Cannot find ${mode === 'require' ? 'module' : 'package'} '${request}' from ${parent}`)
const stat = path => {
  try { return statSync(path) } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
  }
}
const manifest = directory => {
  const path = join(directory, 'package.json')
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return
    if (error instanceof SyntaxError) throw fail('ERR_INVALID_PACKAGE_CONFIG', `Invalid package config ${path}: ${error.message}`)
    throw error
  }
}
const ancestors = function* (directory) {
  for (;;) {
    yield directory
    const parent = dirname(directory)
    if (parent === directory) return
    directory = parent
  }
}
const packageName = request => request.startsWith('@') ? request.split('/').slice(0, 2).join('/') : request.split('/')[0]

// The musl host links this binding into its executable instead of dlopen'ing Node-API.
const hasStaticFlock = path => {
  if (!path.endsWith('/bin/musl/system.node')) return false
  const directory = dirname(dirname(dirname(path)))
  const data = manifest(directory)
  return data?.name === '@deepseek-ai/node-addon-system-linux-x64' && data.version === '0.1.2'
}

// The supported package's Linux binding is compiled into the musl host.
const hasStaticPty = path => {
  if (!path.endsWith('/build/Release/pty.node')) return false
  const data = manifest(dirname(dirname(dirname(path))))
  return data?.name === 'node-pty' && data.version === '1.2.0-beta.15'
}

/** Match Node's extension and nearest package-scope module classification. */
export function moduleFormat(path) {
  if (path.startsWith('data:')) return dataFormat(new URL(path))
  if (path.endsWith('.json')) return 'json'
  if (path.endsWith('.mjs')) return 'esm'
  if (path.endsWith('.cjs')) return 'cjs'
  for (const directory of ancestors(dirname(path))) {
    if (directory.endsWith(sep + 'node_modules')) break
    const data = manifest(directory)
    if (data !== undefined) return data.type === 'module' ? 'esm' : 'cjs'
  }
  return 'cjs'
}

export function commonJsFacade(key, names) {
  const lines = [`const m=globalThis.__scr_require(${JSON.stringify(key)});`, 'export default m;']
  let index = 0
  for (const name of [...names].sort()) {
    if (name === 'default' || name === 'module.exports') continue
    const local = `e${index++}`
    lines.push(`const ${local}=Object.prototype.hasOwnProperty.call(m,${JSON.stringify(name)})?m[${JSON.stringify(name)}]:undefined;export{${local} as ${JSON.stringify(name)}};`)
  }
  lines.push('export{m as "module.exports"};')
  return lines.join('\n')
}

/** Read live files and detect CommonJS names before evaluating dependency code. */
export function createSourceLoader(resolver) {
  const namesOf = (key, source, seen = new Set()) => {
    if (seen.has(key)) return []
    seen.add(key)
    const { exports: names, reexports } = parseCommonJs(source, key)
    const result = new Set(names)
    for (const request of reexports) {
      let target
      try { target = resolver.resolve(key, request, 'require') } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND') continue
        throw error
      }
      if (target.startsWith('node:') || moduleFormat(target) !== 'cjs') continue
      for (const name of namesOf(target, readFileSync(target, 'utf8'), seen)) result.add(name)
    }
    return result
  }
  return (key, mode, attributes) => {
    if (key.startsWith('data:')) return dataModule(key, mode, attributes)
    if (isUrl(key)) throw fail('ERR_UNSUPPORTED_ESM_URL_SCHEME', `Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol '${new URL(key).protocol}'`, Error)
    if (key.endsWith('.node')) {
      // Arbitrary Node-API addons remain unsupported.
      if (hasStaticFlock(key)) {
        const source = "module.exports={tryLock:globalThis[Symbol.for('dsh.module-host')].tryLock};"
        return mode === 'import' ? [commonJsFacade(key,['tryLock']),0] : [source,1]
      }
      if (hasStaticPty(key)) {
        const source = "module.exports=globalThis[Symbol.for('dsh.module-host')].ptyBinding;"
        return mode === 'import' ? [commonJsFacade(key,['fork','open','resize','process']),0] : [source,1]
      }
      throw fail('ERR_DLOPEN_FAILED' , `Native addon requires an embedded runtime port: ${key}`)
    }
    const source = readFileSync(key, 'utf8').replace(/^#![^\n]*/, '')
    const format = moduleFormat(key)
    if (mode !== 'import' || format === 'esm') return [source, {esm:0,cjs:1,json:2}[format]]
    if (format === 'json') return [`export default globalThis.__scr_require(${JSON.stringify(key)});`, 0]
    return [commonJsFacade(key, namesOf(key, source)), 0]
  }
}

/** Resolve live packages without borrowing another importer's embedded dependency edges. */
export function createResolver({ embeddedResolve = () => undefined, hasEmbedded = () => false } = {}) {
  const file = path => hasEmbedded(path) || hasStaticFlock(path) || hasStaticPty(path) || stat(path)?.isFile() === true
  const canonical = path => hasEmbedded(path) || hasStaticFlock(path) || hasStaticPty(path) ? path : realpathSync(path)
  const scope = parent => {
    for (const directory of ancestors(dirname(parent))) {
      if (directory.endsWith(sep + 'node_modules')) return
      const data = manifest(directory)
      if (data !== undefined) return { directory, data }
    }
  }
  const legacyFile = (path, seen = new Set()) => {
    if (file(path)) return canonical(path)
    for (const extension of ['.js', '.json', '.node']) if (file(path + extension)) return canonical(path + extension)
    if (!stat(path)?.isDirectory() || seen.has(path)) return
    seen.add(path)
    const main = manifest(path)?.main
    if (typeof main === 'string' && main) {
      const target = legacyFile(resolve(path, main), seen)
      if (target !== undefined) return target
    }
    for (const extension of ['.js', '.json', '.node']) if (file(join(path, 'index' + extension))) return canonical(join(path, 'index' + extension))
  }
  const exactFile = (path, request, parent, mode) => {
    if (file(path)) return canonical(path)
    if (stat(path)?.isDirectory()) throw fail('ERR_UNSUPPORTED_DIR_IMPORT', `Directory import '${path}' is not supported from ${parent}`)
    throw missing(request, parent, mode)
  }
  const mapped = (data, directory, request, parent, mode, conditions, imports) => {
    let targets
    try {
      targets = (imports ? packageImports : packageExports)(data, request, {
        require: mode === 'require', ...(conditions === undefined ? {} : { unsafe: true, conditions: [...conditions] }),
      })
    } catch {
      throw fail(imports ? 'ERR_PACKAGE_IMPORT_NOT_DEFINED' : 'ERR_PACKAGE_PATH_NOT_EXPORTED',
        `Package ${imports ? 'import' : 'subpath'} '${request}' is not defined in ${join(directory, 'package.json')}`)
    }
    const target = targets?.[0]
    if (typeof target !== 'string') throw fail(imports ? 'ERR_PACKAGE_IMPORT_NOT_DEFINED' : 'ERR_PACKAGE_PATH_NOT_EXPORTED', `Package '${request}' has no target`)
    if (imports && !target.startsWith('.') && !target.startsWith('/') && !target.startsWith('#')) {
      return resolveRequest(join(directory, 'package.json'), target, mode, { conditions })
    }
    const segments = target.slice(2).split(/[\\/]/).map(part => decodeURIComponent(part))
    if (!target.startsWith('./') || segments.some(part => part === '..' || part === '.' || part.toLowerCase() === 'node_modules')) {
      throw fail('ERR_INVALID_PACKAGE_TARGET', `Invalid package target '${target}' for '${request}'`)
    }
    const path = resolve(directory, target)
    if (relative(directory, path).startsWith('..' + sep)) throw fail('ERR_INVALID_PACKAGE_TARGET', `Package target escapes ${directory}`)
    return exactFile(path, request, parent, mode)
  }
  const resolveRequest = (parent, request, mode = 'import', options = {}) => {
    if (typeof parent !== 'string' || typeof request !== 'string') throw new TypeError('Expected module parent and request strings')
    if (parent.startsWith('file:')) parent = fileURLToPath(parent)
    if (isBuiltin(request)) return request.startsWith('node:') ? request : 'node:' + request
    if (mode === 'import' && isUrl(request) && !request.startsWith('file:')) return new URL(request).href
    if (mode === 'import' && parent.startsWith('data:') && !request.startsWith('file:')) {
      throw fail('ERR_UNSUPPORTED_RESOLVE_REQUEST', `Failed to resolve module specifier "${request}" from "${parent}": Invalid relative URL or base scheme is not hierarchical.`, TypeError)
    }
    const embedded = embeddedResolve(parent, request, mode)
    if (embedded !== undefined) return embedded
    if (request.startsWith('file:')) request = fileURLToPath(request)
    if (isAbsolute(request) || request.startsWith('./') || request.startsWith('../')) {
      const path = resolve(dirname(parent), request)
      if (mode !== 'require') return exactFile(path, request, parent, mode)
      const target = legacyFile(path)
      if (target !== undefined) return target
      throw missing(request, parent, mode)
    }
    const own = scope(parent)
    if (request.startsWith('#')) {
      if (request === '#' || request.startsWith('#/') || own === undefined) throw fail('ERR_PACKAGE_IMPORT_NOT_DEFINED', `Package import '${request}' is not defined from ${parent}`)
      return mapped(own.data, own.directory, request, parent, mode, options.conditions, true)
    }
    const name = packageName(request)
    if (!name || name.startsWith('.') || name.includes('%') || name.includes('\\') || (name.startsWith('@') && !name.includes('/'))) throw fail('ERR_INVALID_MODULE_SPECIFIER', `Invalid package specifier '${request}'`)
    const subpath = request === name ? '.' : './' + request.slice(name.length + 1)
    if (own?.data.name === name && own.data.exports !== undefined) return mapped(own.data, own.directory, subpath, parent, mode, options.conditions, false)
    const paths = options.paths ?? [...ancestors(dirname(parent))].filter(path => !path.endsWith(sep + 'node_modules')).map(path => join(path, 'node_modules'))
    for (const path of paths) {
      const directory = join(path, name)
      if (!stat(directory)?.isDirectory()) continue
      const data = manifest(directory) ?? {}
      if (data.exports !== undefined) return mapped(data, directory, subpath, parent, mode, options.conditions, false)
      const target = subpath === '.' ? legacyFile(directory) : mode === 'require' ? legacyFile(join(directory, subpath)) : undefined
      if (target !== undefined) return target
      return exactFile(join(directory, subpath), request, parent, mode)
    }
    throw missing(request, parent, mode)
  }
  return { resolve: resolveRequest, nodeModulePaths: directory => [...ancestors(directory)].filter(path => !path.endsWith(sep + 'node_modules')).map(path => join(path, 'node_modules')) }
}

const evaluationModules = new Map()

/** Evaluate this process's CLI module with real ESM imports and top-level await. */
export function evaluateModule(source) {
  const key = join(process.cwd(), '[eval1]')
  if (evaluationModules.size) throw fail('ERR_EVAL_ALREADY_USED', 'Only one CLI module evaluation is supported per process')
  evaluationModules.set(key, source)
  return evaluateEntry(key)
}

/** Run a built subprocess bootstrap without application-profile initialization. */
export function executeFile(filename) {
  process.argv[1] = resolve(filename)
  const key = realpathSync(process.argv[1])
  if (moduleFormat(key) === 'cjs') return host.runMain(key)
  return evaluateEntry(key)
}

function evaluateEntry(key) {
  let pending = true, explicitExit = false
  const originalExit = process.exit
  const exit = code => { explicitExit = true; return originalExit(code) }
  const onExit = () => { if (pending && !explicitExit && process.exitCode === undefined) process.exitCode = 13 }
  process.exit = exit
  process.on('exit', onExit)
  return import(pathToFileURL(key).href).finally(() => {
    pending = false
    process.off('exit', onExit)
    if (process.exit === exit) process.exit = originalExit
  })
}

const host = globalThis[Symbol.for('dsh.module-host')]
if (host !== undefined) {
  host.stripTypeScriptTypes = stripTypeScriptTypes
  const resolver = createResolver({ embeddedResolve: host.resolve, hasEmbedded: key => evaluationModules.has(key) || host.hasEmbedded(key) })
  class CommonJsModule {
    constructor(id = '', parent) {
      this.id = id
      this.filename = id
      this.parent = parent
      this.exports = {}
      this.loaded = false
      this.children = []
      this.paths = resolver.nodeModulePaths(dirname(id))
    }
    static _nodeModulePaths(directory) { return resolver.nodeModulePaths(directory) }
    static _resolveFilename(request, parent, _main, options) {
      return resolver.resolve(parent?.filename ?? join(process.cwd(), '__entry__.cjs'), request, 'require', {
        paths: options?.paths ?? parent?.paths,
        conditions: options?.conditions,
      })
    }
  }
  const esmConditions = ['node', 'import', 'module-sync']
  const cjsConditions = new Set(['node', 'require', 'module-sync'])
  const defaultEsm = (request, context = {}) => {
    const key = resolver.resolve(context.parentURL ?? pathToFileURL(join(process.cwd(), '__entry__.mjs')).href, request, 'import', { conditions: context.conditions })
    return { url: moduleUrl(key) }
  }
  let resolveEsm = (request, parent) => defaultEsm(request, { parentURL: parent, conditions: esmConditions })
  globalThis[Symbol.for('dsh.module-resolution')] = {
    cjs: CommonJsModule, cjsConditions, esmConditions, esmDefaultResolve: defaultEsm,
    importModule(request, parent) {
      const result = resolveEsm(request, parent, {})
      return import(result.url)
    },
    interceptEsm(adapt) {
      const original = resolveEsm
      const wrapped = adapt(original)
      resolveEsm = wrapped
      return () => { if (resolveEsm === wrapped) resolveEsm = original }
    },
  }
  const loadSource = createSourceLoader(resolver)
  // Node appends its synthetic eval label after encoding the working-directory URL.
  host.setSourceLoader((key, mode, attributes) => evaluationModules.has(key) ? [evaluationModules.get(key), 0, pathToFileURL(dirname(key) + sep).href + '[eval1]'] : loadSource(key, mode, attributes))
  host.setResolver((parent, request, mode) => {
    if (mode === 'require') return CommonJsModule._resolveFilename(request, new CommonJsModule(parent), false)
    const result = resolveEsm(request, moduleUrl(parent), {})
    return result.url.startsWith('file:') ? fileURLToPath(result.url) : result.url
  })
}

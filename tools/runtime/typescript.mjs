import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
let parse, warned = false
const argument = name => Object.assign(new TypeError(`Invalid ${name}`), { code: 'ERR_INVALID_ARG_TYPE' })
const option = name => Object.assign(new TypeError(`Invalid ${name}`), { code: 'ERR_INVALID_ARG_VALUE' })

/** Strip types with maintained Amaro; preserve source positions and Node's public errors. */
export function stripTypeScriptTypes(code, options = {}) {
  if (!warned) {
    warned = true
    process.emitWarning('stripTypeScriptTypes is an experimental feature and might change at any time', 'ExperimentalWarning')
  }
  if (typeof code !== 'string') throw argument('code')
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw argument('options')
  const { sourceMap = false, sourceUrl = '', mode = 'strip' } = options
  if (mode !== 'strip') throw option('options.mode')
  if (typeof sourceUrl !== 'string') throw argument('options.sourceUrl')
  if (sourceMap !== false) throw option('options.sourceMap')
  parse ??= require('./vendor/amaro/dist/index.js').transformSync
  let transformed
  try {
    transformed = parse(code, { mode: 'strip-only', filename: sourceUrl }).code
  } catch (error) {
    const code = { UnsupportedSyntax: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX', InvalidSyntax: 'ERR_INVALID_TYPESCRIPT_SYNTAX' }[error?.code]
    if (!code) throw error
    const failure = Object.assign(new SyntaxError(error.message), { code })
    failure.stack = `${error.filename}:${error.startLine}\n${error.snippet}\n${failure.stack}`
    throw failure
  }
  return sourceUrl ? `${transformed}\n\n//# sourceURL=${sourceUrl}` : transformed
}

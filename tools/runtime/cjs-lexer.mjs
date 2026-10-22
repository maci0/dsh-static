import { createRequire } from 'node:module'

// The package's CommonJS entry is JavaScript; its ESM entry requires Wasm.
const require = createRequire(import.meta.url)
const { parse } = require('cjs-module-lexer')
export { parse }

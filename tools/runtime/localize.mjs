import { readFileSync, writeFileSync } from 'node:fs'
// Pinned SDK implementation also isolates scriptc's own multi-instance runtime libraries.
import { localizeElfObject } from '../node_modules/@scriptc/compiler/dist/backend/object-localize.js'

writeFileSync(process.argv[3], localizeElfObject(readFileSync(process.argv[2]), new Set(['dsh_runtime_run', 'dsh_runtime_run_limited'])))

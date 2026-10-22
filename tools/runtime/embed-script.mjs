import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Script } from 'node:vm'
import { payloadAssembly } from './embed-graph.mjs'

const input = resolve(process.argv[2])
const bytes = readFileSync(input)
new Script(bytes.toString('utf8'), {filename:input})
writeFileSync(process.argv[3], payloadAssembly(input, bytes, process.argv[4] ?? 'dsh_child_script'))

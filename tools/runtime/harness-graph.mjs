import { writeFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { buildModuleGraph } from './build-graph.mjs'
import { writeModuleGraph } from './embed-graph.mjs'
import { listApplyPluginNames } from '../../deepseek-harness/packages/test-support/native-embed/src/list-plugins.mjs'

const harness = fileURLToPath(new URL('../../deepseek-harness/', import.meta.url))
const from = resolve(harness, 'packages/test-support/native-embed/src/bin.ts')
const entries = [
  { from, specifier: resolve(harness, 'apps/cli/lib/bin.js') },
  { from: fileURLToPath(import.meta.url), specifier: './module-loader.mjs' },
  ...listApplyPluginNames(harness).map(specifier => ({ from, specifier })),
]
export function buildHarnessGraph(output) {
  const graph = buildModuleGraph(entries)
  writeModuleGraph(graph, output)
  writeFileSync(resolve(output, 'graph.json'), JSON.stringify(graph))
  return graph
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const graph = buildHarnessGraph(resolve(process.argv[2]))
  console.log(JSON.stringify({ modules: graph.modules.length, edges: graph.edges.length, nativeAddons: graph.nativeAddons, unresolved: graph.unresolved }, null, 2))
}

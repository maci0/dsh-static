import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const workspace = join(root, 'deepseek-harness')
const destination = resolve(process.argv[2] ?? join(root, 'tools/runtime/.build/staged'))
if (existsSync(destination)) throw new Error(`Staging requires a new destination: ${destination}`)
const { restoreLegacyHoists } = await import(pathToFileURL(join(workspace, 'scripts/executable-packaging.ts')))
const { materializeStagedLinks, deduplicateStagedWorkspacePackages } = await import(pathToFileURL(join(workspace, 'scripts/build-exe-for-python-sdk-staging.ts')))
const run = args => {
  const result = spawnSync('pnpm', ['--dir', workspace, ...args], { cwd: workspace, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`pnpm exited ${result.status ?? result.signal}`)
}
try {
  run(['--filter', 'dsh-python-runtime-closure', 'deploy', '--legacy', '--prod', '--offline', '--ignore-scripts',
    '--config.allow-unused-patches=true', '--config.node-linker=hoisted', '--config.auto-install-peers=false',
    '--config.link-workspace-packages=true', '--config.hoist-workspace-packages=false', destination])
} finally {
  // Legacy deploy changes workspace installation state; restore development dependencies even on failure.
  run(['install', '--offline', '--frozen-lockfile', '--prod=false', '--ignore-scripts'])
}
await restoreLegacyHoists(destination, join(workspace, 'python/sdk-runtime/node_modules'))
await materializeStagedLinks(destination)
await deduplicateStagedWorkspacePackages(destination, workspace)
for (const name of readdirSync(destination)) {
  if (name !== 'node_modules' && name !== 'package.json') rmSync(join(destination, name), { recursive: true, force: true })
}
console.log(`Staged runtime closure: ${destination}`)

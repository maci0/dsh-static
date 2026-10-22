import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const marker = '.dsh-build.json'

export function publishDistribution(candidate, destination, previous) {
  const replacing = existsSync(destination)
  if (replacing) renameSync(destination, previous)
  try {
    renameSync(candidate, destination)
  } catch (error) {
    if (replacing) {
      try { renameSync(previous, destination) } catch (restore) {
        throw new AggregateError([error, restore], `Publication failed; previous installation preserved at ${previous}`)
      }
    }
    throw error
  }
}

function destinationKind(destination) {
  let metadata
  try { metadata = lstatSync(destination) } catch (error) {
    if (error.code === 'ENOENT') return 'new'
    throw error
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error(`Distribution destination must be a real directory: ${destination}`)
  try {
    const owned = JSON.parse(readFileSync(join(destination, marker), 'utf8'))
    if (owned.format === 1 && owned.generator === 'dsh-static') return 'managed'
  } catch {}
  if (destination === join(root, 'dist')) {
    try {
      if (JSON.parse(readFileSync(join(destination, 'package.json'), 'utf8')).name === '@deepseek-ai/dsh'
          && lstatSync(join(destination, 'dsh')).isFile()) return 'legacy'
    } catch {}
  }
  throw new Error(`Refusing to replace an unrecognized directory: ${destination}`)
}

function preflight() {
  const workspace = join(root, 'deepseek-harness')
  readFileSync(join(workspace, 'apps/cli/lib/bin.js'))
  readFileSync(join(workspace, 'apps/web/dist/index.html'))
  for (const entry of readdirSync(join(workspace, 'packages/bundle'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const directory = join(workspace, 'packages/bundle', entry.name)
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
    for (const patch of [manifest.dsh?.bundle?.patch].flat()) {
      if (typeof patch !== 'string') throw new Error(`Bundle must declare patch files: ${directory}`)
      const file = resolve(directory, patch), local = relative(directory, file)
      if (local === '..' || local.startsWith('../') || isAbsolute(local)) throw new Error(`Bundle patch escapes its package: ${file}`)
      readFileSync(file)
    }
  }
  const version = JSON.parse(readFileSync(join(workspace, 'apps/cli/package.json'), 'utf8')).version
  if (typeof version !== 'string' || !version) throw new Error('CLI package must declare its version')
  return version
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`${command} exited ${result.status ?? result.signal}${result.stderr ? '\n' + result.stderr : ''}`)
  return result.stdout
}

function buildDistribution(output) {
  if (process.env.SCRIPTC_TARGET && process.env.SCRIPTC_TARGET !== 'x86_64-linux-musl') throw new Error('The distribution target must be x86_64-linux-musl')
  const destination = dirname(output)
  destinationKind(destination)
  const version = preflight()
  mkdirSync(dirname(destination), { recursive: true })
  const temporary = mkdtempSync(join(dirname(destination), '.dsh-build-'))
  const candidate = join(temporary, 'distribution')
  let previous, published = false
  try {
    run(process.execPath, [join(root, 'tools/runtime/stage-harness.mjs'), candidate])
    run(process.execPath, [join(root, 'tools/runtime/build-staged.mjs'), candidate])
    const binary = join(candidate, 'dsh')
    const bytes = readFileSync(binary)
    if (!bytes.subarray(0, 4).equals(Buffer.from('\x7fELF'))) throw new Error('Build did not produce an ELF executable')
    for (const flag of ['-l', '-d']) {
      const headers = run('readelf', [flag, binary], { encoding: 'utf8', stdio: 'pipe' })
      if (/INTERP|NEEDED/.test(headers)) throw new Error('Distribution executable is not statically linked')
    }
    const env = { ...process.env, DSH_HOME: join(temporary, 'home') }
    delete env.DSH_INSTALL
    const actualVersion = run(binary, ['-V'], { env, encoding: 'utf8', stdio: 'pipe' }).trim()
    if (actualVersion !== version) throw new Error(`Built version ${actualVersion} does not match source ${version}`)
    if (basename(output) !== 'dsh') {
      const alias = join(candidate, basename(output))
      if (existsSync(alias) || basename(output) === marker) throw new Error(`Executable name conflicts with a distribution file: ${basename(output)}`)
      copyFileSync(binary, alias)
    }
    const scriptc = JSON.parse(readFileSync(join(root, 'tools/node_modules/@scriptc/compiler/package.json'), 'utf8')).version
    writeFileSync(join(candidate, marker), JSON.stringify({ format: 1, generator: 'dsh-static', version, scriptc,
      binarySha256: createHash('sha256').update(bytes).digest('hex'), runtimeSources: 'licenses/runtime-sources.json' }, null, 2) + '\n')
    const kind = destinationKind(destination)
    if (kind === 'legacy') {
      const backups = join(root, '.scratch')
      mkdirSync(backups, { recursive: true })
      previous = join(mkdtempSync(join(backups, 'legacy-dist-')), 'dist')
    } else previous = join(temporary, 'previous')
    publishDistribution(candidate, destination, previous)
    published = true
    if (kind === 'legacy') console.log(`Preserved previous distribution: ${previous}`)
    console.log(`Built ${output} (${version}); application functionality still requires verification`)
  } finally {
    // Keep the rollback copy if restoring an interrupted publication also failed.
    if (published || !previous || !existsSync(previous)) rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildDistribution(resolve(process.argv[2] ?? join(root, 'dist/dsh')))
}

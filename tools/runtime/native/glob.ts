import { globSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
interface Options { cwd: string; exclude: string[]; followSymlinks: boolean; withFileTypes: boolean }
export function globJSON(patternJSON: string, optionJSON: string): string {
  try {
    const patterns = JSON.parse(patternJSON) as string[]
    const options = JSON.parse(optionJSON) as Options
    if (options.withFileTypes) {
      // shortcut: use lstat until SDK Dirents expose all special-file predicates; concurrent removal can fail this snapshot.
      const entries = globSync(patterns, { cwd: options.cwd, exclude: options.exclude, followSymlinks: options.followSymlinks, withFileTypes: true })
      return JSON.stringify({ ok: true, entries: entries.map(entry => ({ name: entry.name, parentPath: entry.parentPath,
        mode: lstatSync(join(entry.parentPath, entry.name)).mode })) })
    }
    return JSON.stringify({ ok: true, paths: globSync(patterns, { cwd: options.cwd, exclude: options.exclude, followSymlinks: options.followSymlinks, withFileTypes: false }) })
  } catch (caught) {
    const error = caught as Error & { code?: string }
    return JSON.stringify({ ok: false, name: error.name, message: error.message, code: error.code ?? '' })
  }
}

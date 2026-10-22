#!/usr/bin/env node
// Use scriptc's public compiler SDK for the native FFI host build.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  analyzeCached, compile, compileLibrary, resolveProvenanceSources,
  sourceTargetPlatform, warmNativeCaches,
} from '@scriptc/compiler'
import { runCli } from '@scriptc/compiler/cli/command'

const { version } = JSON.parse(readFileSync(new URL('./node_modules/@scriptc/compiler/package.json', import.meta.url), 'utf8'))
process.exitCode = await runCli(process.argv.slice(2), {
  version: () => version,
  analyze: analyzeCached,
  compile,
  compileLibrary,
  resolveProvenanceSources,
  sourceTargetPlatform,
  warmNativeCaches,
  run: async (binary) => {
    const result = spawnSync(binary, [], { stdio: 'inherit' })
    if (result.error) throw result.error
    return result.status ?? 1
  },
})

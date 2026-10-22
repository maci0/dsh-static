Native Linux x64 `dsh`, compiled with scriptc against upstream `dsh-v0.1.1-rc.2`.

## Run

```
tar -xzf dsh-native-0.1.1-rc.4-linux-x64.tar.gz
cd dsh-native-0.1.1-rc.4-linux-x64
chmod +x dsh
./dsh --profile web
```

No `DSH_INSTALL`. Default home is `~/.dsh-native` unless `DSH_HOME` is set. Web binds a free port when `--port` is omitted. Put `DEEPSEEK_API_KEY` in the environment or in `$DSH_HOME/.env`.

Keep `dsh` next to `package.json`, `landlock-run`, `dsh-code-runtime-worker.cjs`, and `dsh-workflow-worker.cjs`. The tarball README covers layout and limits. Plugin table: `NATIVE-PLUGIN-STATUS.md`.

## What is new in rc.4

- Binary reports `0.1.1-rc.4+scriptc.33`
- Worker-thread engines actually run: `dsh-code-runtime-worker-thread` and `dsh-workflow-worker-thread` load worker entries next to the ELF
- Island `Worker` has stdout/stderr, so code-runtime `execute()` no longer TypeErrors
- Generated plugin status: `embedded-degraded: 0`, `not-embedded: 0`, `npm-static island fallback: 0`
- Native tests: 29 pass, including real `codeRuntime.run` and `workflowEngine.start` on `dist/dsh`

rc.3 already shipped island sqlite, spawn/execFile/PTY, sharp admission, landlock-run, fs.watch/HMR, and mux SSE.

## Assets

- `dsh-native-0.1.1-rc.4-linux-x64.tar.gz`: full dist tree (binary, landlock-run, worker entries, README, presets, bundle patches, web UI, plugin status)
- `dsh-linux-x64`: the binary alone (still wants the dist files beside it for profile boot)
- `HOW-TO-SCRIPTC.md`, `NATIVE-PLUGINS.md`, `NATIVE-PLUGIN-STATUS.md`: same docs as inside the tarball

Binary: ELF x86-64 musl-static, 25.23 MB. SHA-256 of the tarball: `9d7c3b3dcda14adacb9a8f0d287696badb8ecd1a4b7caab137013b174ae851cd`. Native tests: 29 pass.

## Source

Integration branch `native/all` (`22ce7d94ef`). PRs on this fork:

- https://github.com/maci0/deepseek-harness/pull/1 CLI / scriptc shims
- https://github.com/maci0/deepseek-harness/pull/2 JSONL persistence
- https://github.com/maci0/deepseek-harness/pull/3 host web API
- https://github.com/maci0/deepseek-harness/pull/4 native-embed plugins

## Limits

- Linux x86_64 only
- `koffi` stays a no-op (no `process.dlopen`)
- `dsh plugin` is stubbed
- You cannot add new npm plugins after compile
- Dynamic package host halves evaluate with `Function`, not `node:vm`. Tight loops are not interrupted

Native Linux x64 `dsh`, compiled with scriptc against upstream `dsh-v0.1.1-rc.2`.

## Run

```
tar -xzf dsh-native-0.1.1-rc.3-linux-x64.tar.gz
cd dsh-native-0.1.1-rc.3-linux-x64
chmod +x dsh
./dsh --profile web
```

No `DSH_INSTALL`. Default home is `~/.dsh-native` unless `DSH_HOME` is set. Web binds a free port when `--port` is omitted. Put `DEEPSEEK_API_KEY` in the environment or in `$DSH_HOME/.env`.

Keep `dsh` next to `package.json` and `landlock-run`. The tarball README covers layout and limits. Plugin table: `NATIVE-PLUGIN-STATUS.md`.

## What is new in rc.3

- Rebased onto upstream `dsh-v0.1.1-rc.2`
- Binary reports `0.1.1-rc.3+scriptc.33`
- `GET /api/events.mux` is SSE on the native island (no WebSocket upgrade there)
- `NATIVE-PLUGIN-STATUS.md`: every plugin's directory, embed, npm-static line, and whether it was tested
- GitHub README is this native fork, not the Node `npx` product
- Island primitives that the previously degraded plugins need: `node:sqlite` DatabaseSync, piped `spawn`/`execFile`, forkpty, `fs.watch`, in-process `Worker`, sharp PNG/JPEG admission, and `landlock-run` as a musl ELF beside `dsh`
- Generated plugin status: `embedded-degraded: 0`, `not-embedded: 0`, `npm-static island fallback: 0`

182 inventoried plugins: all `static` under `scriptc coverage --npm-static`, 0 island fallback, 0 not-embedded.

## Assets

- `dsh-native-0.1.1-rc.3-linux-x64.tar.gz`: full dist tree (binary, landlock-run, README, presets, bundle patches, web UI, plugin status)
- `dsh-linux-x64`: the binary alone (still wants the dist files beside it for profile boot)
- `HOW-TO-SCRIPTC.md`, `NATIVE-PLUGINS.md`, `NATIVE-PLUGIN-STATUS.md`: same docs as inside the tarball

Binary: ELF x86-64 musl-static, 25.23 MB. SHA-256 of the tarball: `29dc9d859cc84631bdbfa296a77a94a78877a24b453ec807b47e5f160aceac0b`. Native tests: 29 pass.

## Source

Integration branch `native/all` (`8c60e170a5`). PRs on this fork:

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

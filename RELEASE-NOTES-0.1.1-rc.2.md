Native Linux x64 `dsh`, compiled with scriptc against `dsh-v0.1.1-rc.1`.

## Run

```
tar -xzf dsh-native-0.1.1-rc.2-linux-x64.tar.gz
cd dsh-native-0.1.1-rc.2-linux-x64
chmod +x dsh
./dsh --profile web
```

No `DSH_INSTALL`. Default home is `~/.dsh-native` unless `DSH_HOME` is set. Web binds a free port when `--port` is omitted. Put `DEEPSEEK_API_KEY` in the environment or in `$DSH_HOME/.env`.

The tarball includes `README.md` (run + limits), `HOW-TO-SCRIPTC.md` (rebuild), and `NATIVE-PLUGINS.md` (plugin inventory). Keep `dsh` next to `package.json`.

## What is new in rc.2

- Every inventoried Cordis plugin (182 names) reports `static` under `scriptc coverage --npm-static`. Product `dist/dsh` is built with that same list.
- Shared plugin scanner: `packages/test-support/native-embed/src/list-plugins.mjs`
- Host-runner sandbox no longer uses `node:vm` (`Function` eval). Tight loops are not interrupted.
- MCP client imports resolve through SDK package export keys.

## Assets

- `dsh-native-0.1.1-rc.2-linux-x64.tar.gz`: full dist tree (binary, README, presets, bundle patches, web UI)
- `dsh-linux-x64`: the binary alone (still wants the dist files beside it for profile boot)
- `HOW-TO-SCRIPTC.md`, `NATIVE-PLUGINS.md`: same docs as inside the tarball

Binary: ELF x86-64 musl-static, 20.99 MB. SHA-256 of the tarball: `c0e31a627a8da71d8d656f93620b3b468f5421e1a05ddc025c2b7b51476a3c13`. Native tests: 24 pass.

## Source

Integration branch `native/all` (`d5713d5355`). PRs on this fork:

- https://github.com/maci0/deepseek-harness/pull/1 CLI / scriptc shims
- https://github.com/maci0/deepseek-harness/pull/2 JSONL persistence
- https://github.com/maci0/deepseek-harness/pull/3 host web API
- https://github.com/maci0/deepseek-harness/pull/4 native-embed plugins

## Limits

- Linux x86_64 only
- `sharp` / `node-pty` / `koffi` / landlock stubbed
- `node:sqlite` throws on first real use (default persistence is JSONL)
- `dsh plugin` is stubbed
- You cannot add new npm plugins after compile

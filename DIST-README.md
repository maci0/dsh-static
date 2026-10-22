# Native dsh (Linux x86_64)

> Historical instructions for the previous native release. Current builds ship [tools/runtime/STAGED-README.md](tools/runtime/STAGED-README.md); see [README.md](README.md) for migration status.

Self-contained DeepSeek Harness CLI. No Node, no npm install, no glibc.

Version: `0.1.1-rc.5+scriptc.33`. Source branch `native/all` tracks upstream `dsh-v0.1.1-rc.2`.

## Run

Keep this directory together. `package.json` next to `dsh` is the install anchor.

```
chmod +x dsh
./dsh --profile web
```

That serves the browser UI and prints `dsh web: http://127.0.0.1:<port>`. With no `--port`, the binary binds a free port so it does not collide with a Node dsh on 3080.

```
./dsh -V
./dsh --profile web --help
./dsh --profile headless --help
./dsh --profile web --dump-config
./dsh --profile web --no-open --port 0
```

Session data is `$HOME/.dsh-native` unless `DSH_HOME` is set. `DSH_INSTALL` is not required.

Need an API key: put `DEEPSEEK_API_KEY` in the environment, or in `$DSH_HOME/.env`.

## Layout

| Path | Why it is here |
| --- | --- |
| `dsh` | musl-static ELF. Plugins live inside this file. |
| `landlock-run` | musl-static landlock launcher used by sandbox-local. |
| `dsh-code-runtime-worker.cjs` | Worker entry for the code-runtime worker-thread engine. |
| `dsh-workflow-worker.cjs` | Worker entry for the workflow worker-thread engine. |
| `package.json` | Install identity. Boot searches for `@deepseek-ai/dsh` here. |
| `config/agent-presets/` | Shipped presets (`standard`, `code`, `cordis`, `minimal`). |
| `node_modules/@deepseek-ai/dsh-{base,web-app,headless}/` | Profile YAML patches only. Not a Node install. |
| `ui/` | Vite frontend. Native web serves this tree. |
| `NATIVE-PLUGIN-STATUS.md` | Every plugin: directory, embed, npm-static, tested. |

## What works

- Web UI and headless profiles
- `--dump-config` (byte-identical to Node on the same source)
- JSONL session persistence
- Every inventoried Cordis plugin name resolves (`--patch` of the full set does not `cannot resolve module`)

## Limits

- Linux x86_64 only
- `koffi` is still a no-op stub (no `process.dlopen`). sharp admission, node-pty, and landlock use island substitutes (`landlock-run` sits next to `dsh`)
- Default persistence is still JSONL; `node:sqlite` is available when a sqlite plugin is mounted
- `dsh plugin ...` is stubbed
- You cannot add new npm plugins after compile. The binary embeds its module table at build time
- Dynamic package host halves evaluate with `Function`, not `node:vm`. Tight loops are not interrupted

## Source and rebuild

GitHub: https://github.com/maci0/deepseek-harness (branch `native/all`)

Rebuild docs live next to this tree as `HOW-TO-SCRIPTC.md` if you have the compiler workspace, and on the release page.

## License

Same as DeepSeek Harness (MIT).

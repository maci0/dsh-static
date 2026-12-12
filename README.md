# Native DeepSeek Harness

A port of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) to [scriptc](https://scriptc.dev/), targeting a musl-static Linux x86_64 executable with packaged profiles and browser UI. The latest-version migration is in progress; the upgraded native distribution is not ready for release.

The build tools and native runtime live in this repository. [maci0/deepseek-harness](https://github.com/maci0/deepseek-harness) is pinned as a Git submodule at `deepseek-harness/`, on the `native/port-0.2.1-rc.2` migration branch. Its `native/all` branch preserves the previous port.

## Port status

The submodule merges upstream [`dsh-v0.2.1-rc.2`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.1-rc.2), commit `687f282e8625c6b8d11ff58211a90524be2e4317`. `make` builds that version into `dist/dsh` with the current compiler and a complete production dependency tree. Generated installations are replaced only after the candidate builds successfully.

**The upgrade is in progress.** Version/profile help, relocated Web assets, authenticated Session-list RPC and real Landlock confinement pass. The broader native workflow suite still fails; some fixtures use the previous release's contracts, and runtime features remain missing. A version string or plugin inventory does not establish that the complete application works.

## Requirements

| Audience | Requirements |
| --- | --- |
| End user | Linux x86_64; the complete extracted distribution |
| Model access | A configured model provider and credentials; DeepSeek accepts `DEEPSEEK_API_KEY` |
| Contributor | Node.js `26.12.1`, pnpm `12.14.0`, npm `12.2.0` (workspace dependency), Bun `1.4.3`, Zig `0.17.1`, Make, Bash |

The native library builds also use CMake `4.4.4`, Ninja `1.13.2`, Python `3.15.1`, Perl and tar. Install these tools on `PATH`; an optional local Node installation at `tools/.toolchain/node/` takes precedence. Downloaded toolchains, dependencies, build output and private diagnostic logs are excluded from Git.

Check that `zig version` reports `0.17.1` before building. The native build uses Zig's C/C++ driver and archive tools through Make, CMake and the dependency build scripts. The runtime rebuilds its native objects when the Zig version changes.

The distribution keeps profile files, presets, UI assets, and worker entries alongside the executable in `dist/`. Keep that directory together when installing or moving the application.

Native data defaults to `~/.dsh-native`, preserving the previous port's location. Set `DSH_HOME` to choose another directory.

Versions checked on 2026-10-22 were scriptc `0.4.1`, Node `26.12.1`, Bun `1.4.3`, Zig `0.17.0`, pnpm `12.14.0`, TypeScript `7.0.2`, tsdown `0.23.1`, tsx `4.23.15`, Vite `8.3.5`, Vitest `5.0.5`, Oxlint `1.89.0`, Lefthook `2.2.2`, CMake `4.4.4`, and Ninja `1.13.2`. TypeScript 7 drives compilation; synchronous source analyzers still require the explicit TypeScript 6.0.3 API alias. That API migration remains incomplete.

## How it runs

The public scriptc `0.4.1` SDK compiles a native host that embeds QuickJS-ng `0.17.0` through FFI. Node runs the compiler during the build; the generated distribution does not launch Node. Plugins and configuration execute as JavaScript inside the embedded engine. The executable, engine and linked libraries are native code; the application is not whole-program AOT compiled.

The engine loads the production dependency tree from the extracted installation. Profiles, presets, browser UI and worker entry files stay beside the executable. The build publishes the complete tree transactionally, preserving the existing installation if staging or compilation fails. `.dsh-build.json` records the harness version, compiler and binary digest.

Static runtime libraries include SQLite, ICU, libuv, Ada, zlib, Zstandard, OpenSSL and WAMR. TypeScript stripping uses the unchanged Amaro WebAssembly parser. See [runtime implementation and tests](tools/runtime/README.md) and [pinned source versions](tools/runtime/vendor/versions.json) for details and remaining API limits.

An isolated [embedded Node experiment](tools/runtime/node-embedding/README.md) uses the older toolchain and system glibc. It is not the default runtime or the released static target.

## Previous distribution

These commands describe the previous native release. They do not install or validate the migration target.

Download and extract a [native release](https://github.com/maci0/deepseek-harness/releases). From its directory:

```sh
./dsh -V
./dsh --profile web --no-open --port 0
./dsh --profile headless "Describe this project"
```

The Web profile prints its listening URL. Session data defaults to `~/.dsh-native`; set `DSH_HOME` to use another directory. Configure credentials in the environment or `$DSH_HOME/.env`. The keyless replay tests use recorded responses to exercise the application without a live provider.

## Build from source

The source checkout must include the native port changes. The historical patch alone does not reproduce the full port; [HOW-TO-SCRIPTC.md](HOW-TO-SCRIPTC.md) describes the compiler and runtime modifications.

```sh
git clone --recurse-submodules https://github.com/maci0/dsh-static.git
cd dsh-static
(cd tools && bun install --frozen-lockfile)
pnpm --dir deepseek-harness install --frozen-lockfile
pnpm --dir deepseek-harness run build:artifacts
pnpm --dir deepseek-harness run build:check
make
make smoke
```

For an existing clone, run `git submodule update --init --recursive` before building.

`make` and `make rebuild` stage the complete current install; `rebuild` disables the compiler artifact cache. `OUT=/new/directory/dsh` chooses another installation directory. Existing custom directories require the generated build marker; unrelated files and symlinks are refused. Build source artifacts again after changing package source. The previous `tools/stage-dist.sh` is retained for historical distributions and refuses current generated installs.

`make test-compiler` checks native SDK compilation; `make hello` builds a small compiler control. `make coverage` retains direct whole-application AOT diagnostics. The active FFI build compiles the host/engine and loads application JavaScript; host compilation is not whole-application AOT coverage.

## Run the built distribution

From the workspace root, after building:

```sh
./dist/dsh -V
./dist/dsh --profile web --help
./dist/dsh --profile web
```

The Web profile prints its listening URL. Configure a model provider before sending a real prompt. Keep the entire `dist/` directory when moving the installation; set `DSH_HOME` to choose where sessions and settings are stored.

## Verification

| Command | Checks |
| --- | --- |
| `make test-tools` | Publication rollback, failure preservation, source/ELF validation, build targets and coverage parsing |
| `make test-compiler` | SDK compilation, standalone ELF execution, and unsupported-evaluation rejection |
| `make test-runtime` | Embedded engine through native FFI, persistence, timers, arguments, and exit/error behavior |
| `make coverage` | Direct whole-application AOT diagnostics |
| `make smoke` | Native version and both profile help commands; stops at the first failure |
| `make test` | Runtime controls, relocated install, confinement and the native workflow suite; currently fails |
| `make dist-tarball` | Packages the generated distribution for local review |

Compilation and plugin discovery are prerequisites to application testing. Release verification also needs a relocated distribution, working Web assets, WebSocket/event transport, worker execution, subprocesses, persistence, and live-provider checks. Networking and local sockets must be available for the relevant checks.

Staging copies every profile bundle under `packages/bundle/`, including package-owned presets and locale files. Missing declared patch layers fail staging, and the Web frontend must be built; staging never substitutes a placeholder page for it.

## Compatibility

The runtime suite passes **398 checks** and the relocated distribution passes **23 controls**. The latest completed full application suite passes **48 of 54**; six failures remain. Some retained fixtures use retired upstream packages or flags, and genuine runtime gaps remain. This is not a release-ready distribution.

| Area | Verified behavior | Still incomplete or unverified |
| --- | --- | --- |
| Web and sessions | Real UI assets, authenticated RPC, HTTP/HTTPS, WebSocket events, persistence and ZIP export after relocation | Complete browser and live-provider workflows |
| Tools and replay | Bash, write/read/edit/search, delegation, goals, questions and concurrent sessions with recorded model replies | Full provider and tool coverage |
| SDK and ACP | Handshakes, invalid requests, sessions, recorded turns and persisted shutdown state | Complete tool/cancel/resume and live-model workflows |
| PTC and workflows | Per-call and persistent typed bindings, confinement, retained state, cancellation and deadlines; current keyless workflow runs parallel child-provider calls and disposes them | Broader workflow cancellation/concurrency and live-model coverage |
| VM and modules | Real contexts, lexical state, compiled scripts, synchronous deadlines, diagnostics and JavaScript/JSON data URLs | Advanced VM settings, complete import attributes and Wasm ESM imports |
| Files and processes | Real descriptors, atomic writes, compression, libuv subprocesses and Linux PTYs | Fork/IPC and complete terminal/process APIs |
| Networking | Native TCP/Unix sockets, OpenSSL TLS/HTTPS, encrypted WebSockets and controlled Web fetch | HTTP2, complete Agent/socket APIs and telemetry integrations |
| Native integrations | Static Landlock launcher, system-package flock and PTY bindings | General native addons, Sharp, Koffi and actual document conversion |
| Workers and HMR | Native MessageChannels, transferable ports, synchronous receive and actual Stagehand RPC controls; Worker construction refuses explicitly | Genuine worker threads and complete HMR |

Relocation controls hide the checkout and block external Node. Model responses are recorded; passing those controls does not establish live-provider compatibility.

## Benchmarks

The [benchmark suite](benchmarks/README.md) compares the ordinary built Node harness and dsh-static across six CLI commands and six bounded runtime workloads. It uses retired userspace instructions as its primary measure of CPU work, plus process CPU time and peak memory. Every sample verifies matching output. Run `make benchmark` after building the distribution; the runner saves raw samples, medians, quartiles and input hashes.

These measurements include process startup and warm filesystem caches. They measure local CPU work rather than model response latency, and do not establish compatibility for unfinished features.

The [2026-10-22 results](benchmarks/README.md#results-2026-10-22) show dsh-static using **1.3–6.7× the CPU time**, **1.9–14.6× the retired instructions**, and approximately **10–70% less peak memory** across these 12 cases. The report includes all nine measured samples per runtime, rather than selecting the fastest run.

[NATIVE-PLUGINS.md](NATIVE-PLUGINS.md) and [NATIVE-PLUGIN-STATUS.md](NATIVE-PLUGIN-STATUS.md) describe an earlier artifact. Use the current [runtime documentation](tools/runtime/README.md) for migration details.

## Workspace map

| Path | Purpose |
| --- | --- |
| `deepseek-harness/` | Harness source and native application tests |
| `tools/` | Compiler dependency, build, staging, and build-target checks |
| `dist/` | Staged executable and its runtime files |
| `patches/` | Historical CLI patch and runtime patch notes |
| [HOW-TO-SCRIPTC.md](HOW-TO-SCRIPTC.md) | Compiler implementation and rebuild details |
| [DIST-README.md](DIST-README.md) | README included in distribution archives |

## References and license

[evinelias/dsh-bun](https://github.com/evinelias/dsh-bun) is a useful reference for standalone packaging, generated plugin registries, and clear runtime/build documentation. Its Bun, Elysia, and Tauri implementation is a separate port; compatibility and performance claims require verification for this runtime.

Harness code is MIT licensed; see [the source license](deepseek-harness/LICENSE). Compiler and bundled dependency licenses also apply to their respective components.

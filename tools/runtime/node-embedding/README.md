# Embedded Node experiment

scriptc 0.3.6 compiles a small native host that calls Node 26.12.0's `node::Start` API. Node, V8, SQLite, OpenSSL and their dependency archives are linked into the executable. It runs application JavaScript inside V8 and does not launch an external Node installation.

This is an alternative runtime experiment. The default QuickJS prototype and the primary `dist/` build are unchanged. The current artifact is **not fully static**: it needs the system GNU loader, libc and libm. Its ELF references GLIBC_2.44. It also loads application files from this checkout. Relocation, portable packaging, plugin installation, complete PTC workflows and live model requests remain unfinished.

From the workspace root, with the harness artifacts already built:

```sh
PATH="$PWD/tools/.toolchain/node/bin:$PATH" node tools/runtime/node-embedding/build.mjs
PATH="$PWD/tools/.toolchain/node/bin:$PATH" node --test tools/runtime/node-embedding/runtime.test.mjs
DSH_NATIVE_BINARY="$PWD/.scratch/node-26.12-embedding/dsh" \
  PATH="$PWD/tools/.toolchain/node/bin:$PATH" node --test tools/runtime/harness-http.test.mjs
```

The build requires GCC/G++ 16.2, Ninja 1.13.2, Rust/Cargo 1.99.1, the current scriptc GNU runtime pack in `tools/package.json`, and Python 3.15.0 at `tools/.toolchain/python/cpython-3.15.0-linux-x86_64-gnu/bin/python3.15`. The workspace Python installation was made with uv 0.13.4:

```sh
tools/.toolchain/uv/uv python install 3.15.0 \
  --install-dir "$PWD/tools/.toolchain/python" --no-bin --no-config
```

The build downloads the official Node source archive, verifies SHA256 `ce59f9038dda0e637656fb1c36cf52c07c637922fd81d419dbba2ec129afbd35` against the pinned value checked in Node's release checksum file, and builds its libraries. The first build is substantial. Sources, intermediate files, the executable and the full Node dependency license are retained under `.scratch/node-26.12-embedding/`. Node snapshots are disabled in this experiment; other runtime facilities remain enabled.

The 16 runtime tests cover nine actual runtime capabilities, a harness PTC invocation and fourteen lifecycle comparisons with the current Node executable. The capabilities include real worker threads and shared memory, WebAssembly, SQLite FTS5, child stdin/stdout/stderr and fork IPC, streamed HTTP fetching, successful retrieval through the actual harness Web fetch provider, trusted TLS and hostname rejection, and actual Koffi addon loading. The harness subprocess test allocates a real PTY through node-pty, resizes it and exchanges Unicode input/output. The PTC test exercises TypeScript stripping, child execution, binding replies and typed binding errors under read-only confinement; it attempts a direct filesystem write and independently verifies that the file remains unchanged. The separate HTTP suite checks real frontend assets, authenticated Session RPC and authority/authentication rejection. These are targeted controls, not full application certification.

Child dispatch currently handles IPC forks, the harness subprocess runner, absolute JavaScript entries and PTC's heap-prefixed bootstrap. Other Node command-line invocation forms need validation before packaging. Node's startup owns the event loop and error handling; the bridge supplies contiguous argument memory so `process.title` writes cannot corrupt independently allocated strings.

Node source and API reference: [v26.12.0 release files](https://nodejs.org/dist/v26.12.0/), [Node embedding API](https://nodejs.org/api/embedding.html). Build provenance is pinned in `build.mjs`; the engine is not application-wide ahead-of-time compilation.

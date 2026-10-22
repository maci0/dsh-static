# Node harness versus dsh-static

These Linux benchmarks compare the ordinary built Node CLI with the static executable, using the same installed production dependencies and isolated home. Six CLI cases cover version, help, Web/headless help and Web/headless configuration dumps. Six runtime cases cover JSON, gzip, SQLite transactions, transferable MessagePorts, ICU date formatting and TypeScript stripping.

```sh
make benchmark
# or choose the sample count and report path:
python3 tools/benchmark.py --runs 9 --warmups 2 --output benchmarks/results/local.json
python3 tools/benchmark.test.py
```

Build `dist/` first. Linux `perf` must be on `PATH`, with permission to run `perf stat -e instructions:u -- true`. The runner uses the optional local Node toolchain when present and otherwise the Node executable on `PATH`.

The primary metric is retired userspace instructions, measured across the process and its threads/children. Time waiting for CPU scheduling does not add instructions. Each workload performs bounded work, without model calls, timer-based throughput loops or network services. CPU time and peak RSS come from separate unprofiled processes using `wait4` in a small C launcher built with the project's Zig toolchain. This excludes perf's memory and avoids inheriting the Python launcher's memory peak. A regression test holds 150 MiB in the Python parent and verifies that a tiny child is measured below 50 MiB.

Every sample starts a fresh process. Runtime order is randomized and interleaved, two warmups are discarded, and the default is nine samples per implementation. Stdout must match exactly, including during profiling. Reports include all samples, medians, quartiles, binary/source hashes, the harness commit, and a fingerprint checked against the entire distribution before and after measurement. Filesystem caches are warm; these are end-to-end process measurements, including startup.

Instruction counts measure work rather than latency. JIT and GC activity can change that work between runs. CPU time still depends on frequency/cache effects, while memory pressure and kernel behavior can affect measurements. These local cases do not establish live-provider throughput or compatibility for unimplemented features. Runtime cases measure the engines, separately from the six harness CLI cases.

## Results: 2026-10-22

Node `26.12.1` and dsh-static (scriptc `0.4.1` host with QuickJS-ng `0.17.0`) ran on an AMD Ryzen 9 9950X, Linux x86_64. The harness is `0.2.1-rc.2`, commit `86d1d836bc2f54f2cbbe5387437371f7d4bef5cb`. Each cell below is a median of nine samples after two warmups; a ratio above 1 means more work or CPU time for dsh-static.

### Harness CLI

| Workload | Node CPU ms | Static CPU ms | CPU ratio | Instruction ratio | Node RSS MiB | Static RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| cli-version | 40.68 | 138.57 | 3.41× | 9.17× | 63.2 | 26.6 |
| cli-help | 44.23 | 138.61 | 3.13× | 8.92× | 62.8 | 24.2 |
| web-help | 731.95 | 4054.00 | 5.54× | 14.57× | 219.8 | 190.5 |
| headless-help | 479.22 | 2567.60 | 5.36× | 13.21× | 188.8 | 125.2 |
| web-config | 79.91 | 222.12 | 2.78× | 7.38× | 72.5 | 27.9 |
| headless-config | 68.77 | 180.46 | 2.62× | 7.67× | 64.2 | 26.7 |

### Runtime workloads

| Workload | Node CPU ms | Static CPU ms | CPU ratio | Instruction ratio | Node RSS MiB | Static RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| json | 32.83 | 80.70 | 2.46× | 4.74× | 61.1 | 22.5 |
| gzip | 42.50 | 202.95 | 4.77× | 11.86× | 66.8 | 20.0 |
| sqlite | 21.23 | 27.32 | 1.29× | 2.58× | 52.8 | 18.2 |
| message-ports | 28.43 | 75.35 | 2.65× | 5.81× | 53.7 | 18.8 |
| intl | 30.34 | 41.35 | 1.36× | 1.87× | 66.7 | 25.4 |
| typescript | 96.03 | 642.43 | 6.69× | 11.71× | 88.7 | 80.0 |

The current port uses more CPU work and CPU time in every measured case, while reducing peak RSS by approximately 10–70%. The measured executable runs application JavaScript in QuickJS-ng. These results describe this implementation and the listed workloads.

[Raw samples, quartiles and input hashes](results/2026-10-22.json) include the complete distribution fingerprint and measurement-helper hashes. The earlier RSS collection attempt was rejected before publication because it inherited the Python launcher's memory footprint; all published samples use the independently tested C launcher.

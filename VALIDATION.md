# Validation snapshot

The static runtime remains a work in progress. The last complete native snapshot, built on 2026-10-22 with scriptc 0.4.1, is `ae2cf790891a0af6435b611abba2fd1dfbe909686f90de5eb49e7c4ca82a46cc` (115,091,928 bytes, Linux x86_64 musl-static ELF).

| Check | Result |
| --- | --- |
| Complete embedded runtime suite | 398 passed; none skipped or cancelled |
| Relocated distribution controls | 23 passed; none skipped or cancelled |
| Complete native application suite | 48 passed, 6 failed; none skipped or cancelled |
| Packaged licenses, source metadata and distribution README | Verified against source |
| Benchmark runner checks | 4 passed: counter validation, input fingerprinting, actual CPU/RSS accounting, parent-memory isolation and timeout reaping |

The six application failures concern the complete plugin inventory, two retained patch compositions, Web-profile activation of all inventoried plugins, Sharp/Landlock integration, and the combined Worker/HMR/runner/directory-picker scenario. Some retained fixtures target retired upstream names; real native runtime gaps remain. Public Worker construction remains disabled, and Worker-local exit/microtask failure containment, native addons and live-provider workflows are unfinished.

Before publishing, the harness artifact build stages passed. The initial `pnpm run build` failed its Host aggregate check because two Vitest installations exposed incompatible full test-context types. The Web process helper now accepts only the owner fields it uses. `pnpm run build:check` then passed both aggregates, and the ordinary pre-push `pnpm run typecheck` passed all five stages.

`pnpm run doc-sync` passed 41 gates and timed out in two: CLI help generation and the documentation-site test hook. Both failing commands passed when rerun separately, without changing their timeouts. The focused CLI check verified seven help pages; the documentation-site rerun passed all seven files. This is separate-run evidence, not a claim that the original doc-sync invocation passed.

The static snapshot tests above preceded repository housekeeping and the additional test-helper type correction. Benchmark results identify the exact executable and installed dependency tree measured. Full application compatibility and live-provider testing remain incomplete.

`make test-tools test-compiler` passes after updating the build-target fixture to include the five newer relocation test files. Its shell controls exercise failure propagation and home cleanup; the Node controls cover distribution publication, coverage parsing and the current compiler SDK.

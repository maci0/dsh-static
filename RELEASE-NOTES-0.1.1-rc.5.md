# Release notes — dsh native 0.1.1-rc.5

Native `dsh` (`native-v0.1.1-rc.5`), a musl-static Linux x86_64 ELF built with
scriptc. No Node, no glibc.

## Since rc.4

### Native island fixes (scriptc runtime under `tools/node_modules/@scriptc/runtime`)

- `child_process.spawn` child streams now carry a Node-shaped `destroy()`; the
  subprocess service's settlement path called `child.stdout?.destroy()` and the
  bare EventEmitter crashed the whole process with `Uncaught TypeError: not a
  function` on the first real spawn inside a session turn (reproduced via
  `dsh-tmux-context`).
- `process.kill` implemented (pid and negative-pid process groups, Node's
  `ESRCH`/`EPERM` error codes), so group-liveness probes and teardown signals
  work instead of failing contained.
- `Intl.DateTimeFormat` provided (the island had no `Intl` at all); local zone
  and `UTC` are correct, unknown zones fail loudly.
- `WritableStream` global plus `Readable.toWeb` / `Writable.toWeb` on the stream
  shim — the ACP plugin and the ACP SDK's `ndJsonStream` now boot and run.
- `node:http2` stub in the builtin table (Anthropic's agent SDK imports it at
  module level); `dsh-subagent-claude-code` loads.
- SQLite built with `SQLITE_ENABLE_FTS3/4/5`; session-query search and ACP demo
  checkpointing work instead of `no such module: fts5`.
- `Stats` honors `{ bigint: true }` (BigInt fields, truncated like Node), and
  `Stats.mode` now carries the full `st_mode` (type + permission bits). The
  fs backend's `mode & 0o777n` previously read 0, so the `edit` tool's
  mode-preserving atomic write created mode-000 files that became unreadable.
- `Error.stackTraceLimit = 0`: quickjs-ng's backtrace builder crashed
  (`strnlen` past a bad frame-name pointer → intermittent SIGSEGV under load);
  the island documents no stack traces, so the walk is disabled.

### Product fixes

- `agent-loop` passes the agent explicitly into tool execution
  (`executeToolCalls(agent, …)` / `runGroup(agent, …)`) instead of re-deriving
  it via AsyncLocalStorage, which the island's async_hooks shim does not
  propagate across awaits — the model→tool→result loop now runs natively.
- `tool-goal`'s authority check treats an unavailable initiator (the island
  case) as satisfied when the execution's authenticated live running agent is
  present, so `create_goal` works.

### Test coverage — 53 tests, all passing

- Per-plugin boot test: every one of the 182 inventoried plugins applies and
  activates in its own working composition (recipes for configs, disabled
  conflicts, dependency rows, preset sessions, custom base profiles). The
  status report credits every plugin with `boot` evidence.
- Offline end-to-end agent-loop tests via `llm-replay` (no network, no keys):
  headless task completion, web session turns, multi-turn context, concurrent
  sessions, and tool execution for `bash`, `write`, `read`, `edit`, `grep`,
  `todo_write`, `create_goal`, `ask_user_question`, and `subagent` delegation
  (child session with its own replayed model call) — plus model-error
  containment and `session.export` ZIP content.
- Static-ELF assertion, headless profile boot/dump-config, session persistence
  across restarts, `npm-static` coverage (182 static / 0 fallback, two passes),
  and the native probes (sqlite + FTS5, spawn/execFile/PTY, sharp, landlock,
  Worker, fs.watch, cordis runners).

### Status

- 182/182 plugins embedded, `--npm-static`, and boot-tested; 0 degraded, 0
  missing, 0 `island fallback`, 0 `scr:import-trap`.
- `dist/dsh` — 26.5 MB musl-static ELF.

## Install

```sh
tar -xzf dsh-native-0.1.1-rc.5-linux-x64.tar.gz
cd dsh-native-0.1.1-rc.5-linux-x64
./dsh --profile web
```

Source branch `native/all` tracks upstream `deepseek-ai/deepseek-harness`
(`dsh-v0.1.1-rc.2`).

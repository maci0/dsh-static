# Native plugin compilation status

This is the inventory of DeepSeek Harness Cordis plugins versus the scriptc `--dynamic` island that ships in `dist/dsh` (`0.1.1-rc.5+scriptc.33`).

The per-plugin directory, embed, npm-static line, and native test evidence is generated into [NATIVE-PLUGIN-STATUS.md](NATIVE-PLUGIN-STATUS.md). Regenerate with `make plugin-status` after a rebuild.

`--dynamic` copies plugin JavaScript into an embedded quickjs-ng island. Cordis `import(name)` at boot only resolves names listed as `void import(...)` in `deepseek-harness/packages/test-support/native-embed/src/bin.ts` at compile time. A plugin that exists in the clone but is missing from that table cannot be loaded later, even if its files sit next to the binary.

`--npm-static` is a separate compile report: `scriptc coverage` of the embed entry with `--npm-static` for every inventoried name. That scan lists 182 plugins as `static` and 0 as `island fallback`. Runtime for those plugins is still the island table (`void import()`), so Cordis can resolve them without evaluating every module at process start. Packages the CLI static-imports (`dsh-home-paths`, `dsh-brand`) compile as machine code.

Last verified against `dist/dsh` (26.5 MB musl-static ELF). Every Cordis `apply()` package, YAML `name:` plugin row (except yaml-bundle `dsh-base`), and default-export concrete Service plugin has a `void import()` in `native-embed/src/bin.ts` (182 plugin names, 193 island literals including `./typert` faces). The binary contains 0 `scr:import-trap` strings. Default web `--dump-config` still lists 134 unique `@deepseek-ai/*` rows; extras resolve when a `--patch` YAML names them. A name absent from the island fails web `--patch` with `cannot resolve module` / `scriptc embeds npm code at build time`. `native-binary.test.mjs` runs a per-plugin boot test: every plugin outside the default web profile (50) is inserted into a working composition (recipe configs, disabled conflicts, dependency rows, preset sessions, custom base profiles) and must apply and activate — the status report credits every inventoried plugin with `boot` evidence, not just resolve. `npm-static.test.mjs` runs real `scriptc coverage` twice and requires every inventoried name to print `static`. Native probes on `dist/dsh` cover sqlite (+ FTS5), spawn/execFile/PTY, sharp, landlock, Worker, fs.watch, and both cordis runners.

## Status

| Status | Meaning |
| --- | --- |
| embedded | In the island module table. `import(name)` works. |
| embedded-degraded | In the table, but a native/island stub blocks the feature if you exercise it. |
| not-embedded | Has `apply()` (or a YAML plugin row) but is not in the island table. Loading it requires adding the import and rebuilding. |
| yaml-bundle | Composition patch (`cordis.yml`), not a JS plugin module. |
| cli-blocked | CLI surface, not a boot plugin. Native `dsh plugin` is stubbed. |

## Island-wide blockers

These apply to every plugin, not just one package:

| Blocker | Effect |
| --- | --- |
| AsyncLocalStorage is sync-only | The island's `async_hooks` shim scopes the store for the synchronous call and does not survive engine awaits, so `requireInitiator()` deep in a promise chain loses the agent context. `agent-loop` now passes the agent explicitly into tool execution (`executeToolCalls(agent, ...)` / `runGroup(agent, ...)`) instead of re-deriving it, and `tool-goal`'s authority check treats an unavailable initiator (undefined, the island case) as satisfied when the execution's authenticated live running agent is present — so the model→tool→result loop and goal tools run natively; new AsyncLocalStorage consumers must capture context at their orchestration entry rather than across awaits. |
| no `process.dlopen` | `.node` addons still do not load. Island substitutes cover sharp (PNG/JPEG headers), node-pty (forkpty), and landlock (`landlock-run` ELF next to `dsh`). `koffi` stays a no-op stub. |
| no runtime `import()` of new packages | User plugins / `dsh plugin add` cannot introduce modules after compile. HMR watches already-embedded config files. |
| SC9001 | `dsh plugin ...` CLI ICE on `Object.keys` of island records. |

## Counts

- Plugins inventoried: 182 (apply() + YAML `name:` + default-export Service)
- coverage `--npm-static`: 182 `static`, 0 `island fallback`
- not-embedded: 0
- yaml-bundle: 1 (`dsh-base`)
- cli-blocked: 1 (`@deepseek-ai/dsh` / `dsh plugin`)
- `void import` literals in native-embed (includes `./typert` faces): 193

## Complete inventory

| Package | Status | Used in | Path | Blocker / note |
| --- | --- | --- | --- | --- |
| `@deepseek-ai/cordis-plugin-group` | embedded | CLI graph | `vendor/group` | static import from `dsh-app-boot`; in the island as a compile-graph dependency |
| `@deepseek-ai/cordis-plugin-hmr` | embedded | web-profile | `vendor/hmr` | config-file watch via island inotify; no Node `--expose-internals` |
| `@deepseek-ai/cordis-plugin-include` | embedded | CLI graph | `vendor/include` | in native-embed table; also a static import from `dsh-app-boot` |
| `@deepseek-ai/cordis-plugin-loader` | embedded | CLI graph | `vendor/loader` | static import from `dsh-app-boot`; in the island as a compile-graph dependency |
| `@deepseek-ai/cordis-plugin-logger-console` | embedded | CLI graph | `vendor/logger-console` | in native-embed table; also pulled by Loader boot |
| `@deepseek-ai/cordis-plugin-timer` | embedded | web-profile | `vendor/timer` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh` | cli-blocked | CLI | `apps/cli` | `dsh plugin ...` ICE SC9001 on `Object.keys` of island records |
| `@deepseek-ai/dsh-acp` | embedded | apply-only | `packages/acp/acp` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-acp-demo` | embedded | apply-only | `packages/examples/acp-demo` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent` | embedded | web-profile | `packages/core/agent` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-default-model` | embedded | web-profile | `packages/core/agent-default-model` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-instructions` | embedded | web-profile,preset:code,cordis,standard | `packages/context/agent-instructions` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-loop` | embedded | web-profile | `packages/core/agent-loop` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-presets` | embedded | web-profile | `packages/preset/agent-presets` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-spine-demo` | embedded | apply-only | `packages/examples/agent-spine-demo` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-agent-tool-presentation` | embedded | preset:code | `packages/core/agent-tool-presentation` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-api-gateway` | embedded | web-profile,dsh-field | `packages/api/gateway` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-api-remotes` | embedded | web-profile,dsh-field | `packages/api/remotes` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-attachment-local` | embedded | web-profile | `packages/attachment/attachment-local` | validateImageFile succeeds on PNG/JPEG via island image headers |
| `@deepseek-ai/dsh-authorization` | embedded | apply-only | `packages/credentials/authorization` | default-export Service (`ctx.authorization`); not in default YAML; `--patch` resolves |
| `@deepseek-ai/dsh-base` | yaml-bundle | dsh-field | `packages/bundle/base` | Profile patch YAML only; not a JS import |
| `@deepseek-ai/dsh-bash-local` | embedded | yaml-plugin | `packages/shell/bash-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-bash-sandbox` | embedded | web-profile | `packages/shell/bash-sandbox` | landlock-run ELF next to `dsh` |
| `@deepseek-ai/dsh-client-connection` | embedded | web-profile,dsh-field | `packages/client/connection` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-hmr` | embedded | web-profile,dsh-field | `packages/client/hmr` | native boot mounts config HMR; fs.watch is real |
| `@deepseek-ai/dsh-client-locale` | embedded | web-profile,dsh-field | `packages/client/locale` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-modules` | embedded | web-profile,dsh-field | `packages/client/modules` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-runtime` | embedded | web-profile,dsh-field | `packages/client/runtime` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-agent-preset` | embedded | web-profile,dsh-field | `packages/client/ui-agent-preset` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-attachment` | embedded | web-profile,dsh-field | `packages/client/ui-attachment` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-brand-official` | embedded | web-profile,dsh-field | `packages/client/ui-brand-official` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-commands` | embedded | web-profile,dsh-field | `packages/client/ui-commands` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-conversation` | embedded | web-profile,dsh-field | `packages/client/ui-conversation` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-cordis` | embedded | web-profile,dsh-field | `packages/extensions/ui-cordis` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-deliverables` | embedded | web-profile,dsh-field | `packages/client/ui-deliverables` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-directory-picker-browse` | embedded | dsh-field | `packages/client/ui-directory-picker-browse` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-directory-picker-native` | embedded | dsh-field | `packages/client/ui-directory-picker-native` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-goal` | embedded | web-profile,dsh-field | `packages/client/ui-goal` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-input-trigger` | embedded | web-profile,dsh-field | `packages/client/ui-input-trigger` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-jobs` | embedded | web-profile,dsh-field | `packages/client/ui-jobs` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-layout` | embedded | web-profile,dsh-field | `packages/client/ui-layout` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-message-feedback` | embedded | web-profile,dsh-field | `packages/client/ui-message-feedback` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-model-selection` | embedded | web-profile,dsh-field | `packages/client/ui-model-selection` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-permission-presets` | embedded | web-profile,dsh-field | `packages/client/ui-permission-presets` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-plan` | embedded | web-profile,dsh-field | `packages/client/ui-plan` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-reference` | embedded | web-profile,dsh-field | `packages/client/ui-reference` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-renderer` | embedded | web-profile,dsh-field | `packages/client/ui-renderer` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-settings` | embedded | web-profile,dsh-field | `packages/client/ui-settings` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-settings-general` | embedded | web-profile,dsh-field | `packages/client/ui-settings-general` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-settings-models` | embedded | web-profile,dsh-field | `packages/client/ui-settings-models` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-settings-plugin-inventory` | embedded | web-profile,dsh-field | `packages/client/ui-settings-plugin-inventory` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-settings-plugins` | embedded | web-profile,dsh-field | `packages/client/ui-settings-plugins` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-sidebar` | embedded | web-profile,dsh-field | `packages/client/ui-sidebar` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-skill` | embedded | web-profile,dsh-field | `packages/client/ui-skill` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-subagent` | embedded | web-profile,dsh-field | `packages/client/ui-subagent` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-theme` | embedded | web-profile,dsh-field | `packages/client/ui-theme` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-tool` | embedded | web-profile,dsh-field | `packages/client/ui-tool` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-trajectory` | embedded | web-profile,dsh-field | `packages/client/ui-trajectory` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-user-questions` | embedded | web-profile,dsh-field | `packages/client/ui-user-questions` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-workflow-run` | embedded | web-profile,dsh-field | `packages/client/ui-workflow-run` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-client-ui-workspace` | embedded | web-profile,dsh-field | `packages/client/ui-workspace` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-code-runtime-worker-thread` | embedded | web-profile | `packages/code-runtime/code-runtime-worker-thread` | in-process Worker via MessageChannel |
| `@deepseek-ai/dsh-command-compact` | embedded | web-profile,preset:code,cordis,standard | `packages/compaction/command-compact` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-command-feedback` | embedded | web-profile | `packages/feedback/command-feedback` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-command-goal` | embedded | web-profile | `packages/goal/command-goal` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-commands` | embedded | web-profile | `packages/interaction/commands` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-compaction-basic` | embedded | web-profile,preset:code,cordis,standard | `packages/compaction/compaction-basic` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-compaction-tool-result-pruner` | embedded | web-profile,preset:code,cordis,standard | `packages/compaction/compaction-tool-result-pruner` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-cordis-client-runner` | embedded | web-profile,dsh-field | `packages/extensions/cordis-client-runner` | host apply loads; new client packages still need a rebuild |
| `@deepseek-ai/dsh-cordis-host-runner` | embedded | web-profile | `packages/extensions/cordis-host-runner` | host-half eval via Function; already-embedded packages only |
| `@deepseek-ai/dsh-credentials-local` | embedded | web-profile | `packages/credentials/credentials-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-invariants` | embedded | apply-only | `packages/runtime-diagnostics/invariants` | default-export Service (`ctx.invariants`); `--patch` resolves |
| `@deepseek-ai/dsh-e2b` | embedded | yaml-plugin | `packages/e2b/e2b` | real `E2BRuntime` module in the island; apply still needs `E2B_API_KEY` / `apiKey` |
| `@deepseek-ai/dsh-experimental-agent-team` | embedded | yaml-plugin | `packages/experimental/agent-team` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-experimental-tool-agent-team` | embedded | apply-only | `packages/experimental/tool-agent-team` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-fs-e2b` | embedded | yaml-plugin | `packages/e2b/fs-e2b` | real `E2BFileSystem` module in the island; needs the e2b runtime service |
| `@deepseek-ai/dsh-file-reference-local` | embedded | web-profile | `packages/context/file-reference-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-fs-local` | embedded | preset:minimal | `packages/fs/fs-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-fs-observation-policy` | embedded | web-profile | `packages/fs/fs-observation-policy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-fs-sandbox` | embedded | web-profile | `packages/fs/fs-sandbox` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-goal` | embedded | web-profile | `packages/goal/goal` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-goal-round-driver` | embedded | web-profile | `packages/goal/goal-round-driver` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-headless` | embedded | dsh-field | `packages/bundle/headless` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-hooks-claude-code` | embedded | apply-only | `packages/hooks/hooks-claude-code` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-hooks-codex` | embedded | apply-only | `packages/hooks/hooks-codex` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-host-apiproxy` | embedded | web-profile | `packages/host/apiproxy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-host-directory-picker-auto` | embedded | web-profile | `packages/host/directory-picker-auto` | native zenity/kdialog path via spawnSync |
| `@deepseek-ai/dsh-host-directory-picker-browse` | embedded |  | `packages/host/directory-picker-browse` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-host-directory-picker-native` | embedded |  | `packages/host/directory-picker-native` | execFile/spawnSync run zenity/kdialog |
| `@deepseek-ai/dsh-host-frontend-static` | embedded | web-app graph | `packages/host/frontend-static` | in native-embed table; also a static import from `dsh-web-app`; serves `dist/ui` |
| `@deepseek-ai/dsh-host-plugin-inventory` | embedded | web-profile | `packages/host/plugin-inventory` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-host-webserver` | embedded | web-profile | `packages/host/webserver` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-jobs-local` | embedded | web-profile | `packages/jobs/jobs-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-llm` | embedded | web-profile | `packages/llm/llm` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-llm-deepseek` | embedded | web-profile | `packages/llm/llm-deepseek` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-llm-pi-ai` | embedded | web-profile | `packages/llm/llm-pi-ai` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-llm-replay` | embedded | apply-only | `packages/test-support/llm-replay` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-llm-retry` | embedded | web-profile | `packages/llm/llm-retry` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-lsp` | embedded | yaml-plugin | `packages/lsp/lsp` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-lsp-stdio` | embedded | apply-only | `packages/lsp/lsp-stdio` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-mcp-client` | embedded | apply-only | `packages/mcp/mcp-client` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-message-feedback` | embedded | web-profile | `packages/feedback/message-feedback` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-permission-presets` | embedded | web-profile | `packages/interaction/permission-presets` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-persona` | embedded | preset:code,cordis,minimal,standard | `packages/preset/persona` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-plan-mode` | embedded | web-profile,preset:code,cordis,standard | `packages/plan/plan-mode` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-pwsh-local` | embedded | yaml-plugin | `packages/shell/pwsh-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-pwsh-sandbox` | embedded | web-profile | `packages/shell/pwsh-sandbox` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-repeat-tool-reminder` | embedded | web-profile | `packages/guard/repeat-tool-reminder` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-sandbox-local` | embedded | web-profile | `packages/sandbox/sandbox-local` | landlock-run musl ELF beside `dsh` |
| `@deepseek-ai/dsh-sandbox-policy` | embedded | web-profile | `packages/sandbox/sandbox-policy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-schedule` | embedded | apply-only | `packages/schedule/schedule` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-sdk-jsonrpc-server` | embedded | apply-only | `packages/sdk/server` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session` | embedded | web-profile | `packages/core/session` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-checkpoint-policy` | embedded | web-profile | `packages/session/session-checkpoint-policy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-log-export` | embedded | web-profile,dsh-field | `packages/session-query/session-log-export` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-persistence-jsonl` | embedded | web-profile | `packages/session/session-persistence-jsonl` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-projection` | embedded | web-profile | `packages/session/session-projection` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-projection-cache` | embedded | web-profile | `packages/session/session-projection-cache` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-query-sqlite` | embedded | web-profile | `packages/session-query/session-query-sqlite` | node:sqlite DatabaseSync persist/reopen |
| `@deepseek-ai/dsh-session-reference` | embedded | web-profile | `packages/context/session-reference` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-stats` | embedded | web-profile | `packages/session/session-stats` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-telemetry-otel` | embedded | web-profile | `packages/session/session-telemetry-otel` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-title` | embedded | web-profile | `packages/session/session-title` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-title-all-prompts-llm` | embedded | apply-only | `packages/session/session-title-all-prompts-llm` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-session-title-first-prompt-llm` | embedded | web-profile | `packages/session/session-title-first-prompt-llm` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-settings-file` | embedded | web-profile | `packages/settings/settings-file` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-shell-env` | embedded | web-profile | `packages/shell/shell-env` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-skill` | embedded | web-profile | `packages/skill/skill` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-skill-badge` | embedded | web-profile | `packages/skill/skill-badge` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-skill-filesystem` | embedded | web-profile,preset:code,cordis,standard | `packages/skill/skill-filesystem` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-spill-local` | embedded | web-profile | `packages/spill/spill-local` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-spill-policy` | embedded | web-profile | `packages/spill/spill-policy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-storage` | embedded | web-profile | `packages/storage/storage` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-storage-domain` | embedded | web-profile | `packages/storage/storage-domain` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-storage-json` | embedded | web-profile | `packages/storage/storage-json` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-storage-sqlite` | embedded | apply-only | `packages/storage/storage-sqlite` | node:sqlite DatabaseSync persist/reopen |
| `@deepseek-ai/dsh-subagent` | embedded | web-profile | `packages/subagent/subagent` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-acp` | embedded | apply-only | `packages/subagent/subagent-acp` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-claude-code` | embedded | dsh-field | `packages/subagent/subagent-claude-code` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-codex` | embedded | dsh-field | `packages/subagent/subagent-codex` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-dsh-sdk` | embedded | apply-only | `packages/subagent/subagent-dsh-sdk` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-fork-in-process` | embedded | web-profile | `packages/subagent/subagent-fork-in-process` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subagent-spawn-in-process` | embedded | web-profile | `packages/subagent/subagent-spawn-in-process` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-subprocess-e2b` | embedded | yaml-plugin | `packages/e2b/subprocess-e2b` | real `E2BSubprocessRuntime` module in the island; needs the e2b runtime service |
| `@deepseek-ai/dsh-subprocess-local` | embedded | web-profile | `packages/subprocess/subprocess-local` | piped spawn plus forkpty; koffi still a no-op on Windows inspector |
| `@deepseek-ai/dsh-system-prompt` | embedded | web-profile | `packages/core/system-prompt` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-terminal` | embedded | preset:minimal | `packages/terminal/terminal` | PTY via island forkpty |
| `@deepseek-ai/dsh-terminal-bash` | embedded | preset:minimal | `packages/terminal/terminal-bash` | PTY via island forkpty |
| `@deepseek-ai/dsh-time-context` | embedded | apply-only | `packages/context/time-context` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tmux-context` | embedded | apply-only | `packages/context/tmux-context` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-token-meter` | embedded | web-profile | `packages/llm/token-meter` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-ask-user` | embedded | preset:code,cordis,standard | `packages/interaction/tool-ask-user` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-bash` | embedded | web-profile,preset:code,cordis,standard | `packages/shell/tool-bash` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-bash-persistent` | embedded | preset:minimal | `packages/shell/tool-bash-persistent` | PTY via island forkpty |
| `@deepseek-ai/dsh-tool-call-timeout-policy` | embedded | web-profile | `packages/guard/timeout-policy` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-cordis` | embedded | preset:cordis | `packages/extensions/tool-cordis` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-fs` | embedded | web-profile,preset:code,cordis,standard | `packages/fs/tool-fs` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-fs-search` | embedded | web-profile,preset:code,cordis,standard | `packages/fs/tool-fs-search` | spawn of packaged rg |
| `@deepseek-ai/dsh-tool-goal` | embedded | web-profile,preset:code,cordis,standard | `packages/goal/tool-goal` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-jobs` | embedded | web-profile,preset:code,cordis,standard | `packages/jobs/tool-jobs` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-lsp` | embedded | apply-only | `packages/lsp/tool-lsp` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-pwsh` | embedded | web-profile,preset:code,cordis,standard | `packages/shell/tool-pwsh` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-pwsh-persistent` | embedded | preset:minimal | `packages/shell/tool-pwsh-persistent` | PTY via island forkpty |
| `@deepseek-ai/dsh-tool-ralph` | embedded | web-profile,preset:code,cordis,standard | `packages/workflow/tool-ralph` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-session-query` | embedded | apply-only | `packages/session-query/tool-session-query` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-skill` | embedded | web-profile,preset:code,cordis,standard | `packages/skill/tool-skill` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-str-replace-editor` | embedded | web-profile,preset:minimal | `packages/fs/tool-str-replace-editor` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-subagent` | embedded | web-profile,preset:code,cordis,standard | `packages/subagent/tool-subagent` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-subagent-control` | embedded | web-profile,preset:code,cordis,standard | `packages/subagent/tool-subagent-control` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-subagent-control/list-agents` | embedded | web-profile,preset:code,cordis,standard | `packages/subagent/tool-subagent-control` | subpath of `dsh-tool-subagent-control` |
| `@deepseek-ai/dsh-tool-subagent-report` | embedded | web-profile | `packages/subagent/tool-subagent-report` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-terminal` | embedded | apply-only | `packages/terminal/tool-terminal` | PTY via island forkpty |
| `@deepseek-ai/dsh-tool-todo` | embedded | web-profile,preset:code,cordis,standard | `packages/todo/tool-todo` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-web` | embedded | web-profile,preset:code,cordis,standard | `packages/web/tool-web` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tool-workflow` | embedded | web-profile,preset:code,cordis,standard | `packages/workflow/tool-workflow` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-tools` | embedded | web-profile | `packages/core/tools` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-typert-loader` | embedded | web-profile | `packages/typert/loader` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-typert-registry` | embedded | web-profile,dsh-field | `packages/typert/registry` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-user-approval` | embedded | web-profile | `packages/interaction/user-approval` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-user-questions` | embedded | web-profile | `packages/interaction/user-questions` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web` | embedded | web-profile | `packages/web/web` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web-app` | embedded | web-profile,dsh-field | `packages/bundle/web-app` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web-app/startup` | embedded | web-profile | `packages/bundle/web-app` | `./startup` subpath of `dsh-web-app` |
| `@deepseek-ai/dsh-web-fetch-http` | embedded | apply-only | `packages/web/web-fetch-http` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web-search-deepseek` | embedded | web-profile | `packages/web/web-search-deepseek` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web-search-exa` | embedded | apply-only | `packages/web/web-search-exa` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-web-search-perplexity` | embedded | apply-only | `packages/web/web-search-perplexity` | in native-embed table; Cordis import(name) resolves |
| `@deepseek-ai/dsh-workflow-worker-thread` | embedded | web-profile,preset:code,cordis,standard | `packages/workflow/workflow-worker-thread` | in-process Worker via MessageChannel |
| `@deepseek-ai/dsh-workspace` | embedded | web-profile | `packages/workspace/workspace` | in native-embed table; Cordis import(name) resolves |

## Typert faces embedded with the table

These are not extra plugins. They are `./typert` subpath imports so native boot can register host faces:

- `@deepseek-ai/dsh-commands/typert`
- `@deepseek-ai/dsh-cordis-host-runner/typert`
- `@deepseek-ai/dsh-file-reference/typert`
- `@deepseek-ai/dsh-goal/typert`
- `@deepseek-ai/dsh-headless/startup`
- `@deepseek-ai/dsh-host-plugin-inventory/typert`
- `@deepseek-ai/dsh-message-feedback/typert`
- `@deepseek-ai/dsh-session-reference/typert`
- `@deepseek-ai/dsh-tool-subagent-control/list-agents`
- `@deepseek-ai/dsh-web-app/startup`

## Collection leftover (compile vs runtime)

Every previously not-embedded Cordis `apply()` plugin compiled with scriptc `--dynamic`. None were dropped for an `SC*` ICE or missing types. Example apps (`dsh-acp-demo`, `dsh-agent-spine-demo`, `dsh-llm-replay`) compiled and were collected. Default web/headless YAML was not changed; extras are not mounted on boot unless a `--patch` overlay names them.

Collected (25), now resolvable on native `import(name)`:

- `@deepseek-ai/dsh-acp`
- `@deepseek-ai/dsh-acp-demo`
- `@deepseek-ai/dsh-agent-spine-demo`
- `@deepseek-ai/dsh-experimental-tool-agent-team`
- `@deepseek-ai/dsh-hooks-claude-code`
- `@deepseek-ai/dsh-hooks-codex`
- `@deepseek-ai/dsh-llm-replay`
- `@deepseek-ai/dsh-lsp-stdio`
- `@deepseek-ai/dsh-mcp-client`
- `@deepseek-ai/dsh-schedule`
- `@deepseek-ai/dsh-sdk-jsonrpc-server`
- `@deepseek-ai/dsh-session-title-all-prompts-llm`
- `@deepseek-ai/dsh-storage-sqlite`
- `@deepseek-ai/dsh-subagent-acp`
- `@deepseek-ai/dsh-subagent-claude-code`
- `@deepseek-ai/dsh-subagent-codex`
- `@deepseek-ai/dsh-subagent-dsh-sdk`
- `@deepseek-ai/dsh-time-context`
- `@deepseek-ai/dsh-tmux-context`
- `@deepseek-ai/dsh-tool-lsp`
- `@deepseek-ai/dsh-tool-session-query`
- `@deepseek-ai/dsh-tool-terminal`
- `@deepseek-ai/dsh-web-fetch-http`
- `@deepseek-ai/dsh-web-search-exa`
- `@deepseek-ai/dsh-web-search-perplexity`

Compile exclusions: none.

Runtime leftovers (island-wide, not compile drops): no `process.dlopen` (`koffi` stays a no-op), no runtime `import()` of new packages, SC9001 on `dsh plugin`. sqlite, spawn/execFile, PTY, sharp admission, landlock-run, Worker, and fs.watch are implemented in the island. `embedded-degraded` is 0. One `cli-blocked` row remains (`dsh plugin`).

## What a rebuild must list

To make a new plugin loadable on native:

1. Add `void import('@deepseek-ai/...')` to `packages/test-support/native-embed/src/bin.ts`.
2. Add the workspace dependency to `packages/test-support/native-embed/package.json`.
3. `pnpm install` in the clone, then `make rebuild` (or `make dist`).
4. If the plugin needs `koffi` or another `.node` addon, it still will not `dlopen`. sqlite, PTY, spawn, sharp admission, Worker, fs.watch, and landlock-run are already in the island.

Default agent presets (`standard`, `code`, `minimal`, `cordis`) are already in the table (`dsh-persona`, `dsh-tool-ask-user`, and the extra preset packages). Optional preset rows `dsh-subagent-codex` and `dsh-subagent-claude-code` are now in the island table but stay disabled in the default YAML.

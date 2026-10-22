#!/usr/bin/env bash
# Legacy 0.1.1 staging only; current distributions are built by build-dsh.sh.
# Stage a self-contained dist tree: native dsh plus the on-disk install
# files boot still reads (CLI package.json, agent-presets, bundle patches).
# Plugins themselves live in the binary; these files are the composition
# anchor `healProfilesModuleFallback` / `loadProfile` resolve against.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DSH="$ROOT/deepseek-harness"
DIST="${1:-$ROOT/dist}"
BIN="${2:-$DIST/dsh}"

if [[ -e "$DIST/.dsh-build.json" ]]; then
  echo 'current runtime distributions are staged by tools/build-dsh.sh' >&2
  exit 1
fi

if [[ ! -f "$DSH/apps/cli/package.json" ]]; then
  echo "clone missing: $DSH" >&2
  exit 1
fi
if [[ ! -x "$BIN" && ! -f "$BIN" ]]; then
  echo "native binary missing: $BIN" >&2
  exit 1
fi
ui_src="$DSH/apps/web/dist"
if [[ ! -f "$ui_src/index.html" ]]; then
  echo "web frontend missing: in $DSH run: pnpm run build:web" >&2
  exit 1
fi

mkdir -p "$DIST/config" "$DIST/node_modules/@deepseek-ai"
cp "$DSH/apps/cli/package.json" "$DIST/package.json"
rm -rf "$DIST/config/agent-presets"
if [[ -d "$DSH/apps/cli/config/agent-presets" ]]; then
  cp -a "$DSH/apps/cli/config/agent-presets" "$DIST/config/agent-presets"
fi

stage_bundle() {
  local pkg="$1"
  local src="$2"
  local dest="$DIST/node_modules/@deepseek-ai/$pkg"
  # A bundle can declare multiple patch layers, including its shipped presets.
  node --input-type=module - "$src" <<'JS'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
const src = process.argv[2]
const manifest = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
for (const patch of [manifest.dsh.bundle.patch].flat()) readFileSync(join(src, patch))
JS
  rm -rf "$dest"
  mkdir -p "$dest"
  cp "$src/package.json" "$dest/package.json"
  cp "$src/cordis.patch.yml" "$dest/cordis.patch.yml"
  for resource in presets locale; do
    if [[ -d "$src/$resource" ]]; then
      cp -a "$src/$resource" "$dest/$resource"
    fi
  done
}

for src in "$DSH"/packages/bundle/*/; do
  stage_bundle "dsh-$(basename "$src")" "$src"
done

dest="$DIST/dsh"
if [[ ! -e "$dest" ]] || [[ "$(realpath "$BIN")" != "$(realpath "$dest")" ]]; then
  cp "$BIN" "$dest"
fi
chmod +x "$dest"
lr="$(dirname "$BIN")/landlock-run"
if [[ -x "$lr" ]]; then
  destlr="$DIST/landlock-run"
  if [[ ! -e "$destlr" ]] || [[ "$(realpath "$lr")" != "$(realpath "$destlr")" ]]; then
    cp "$lr" "$destlr"
  fi
  chmod +x "$destlr"
fi

stage_worker_cjs() {
  local src="$1"
  local dest="$DIST/$2"
  if [[ -f "$src" ]]; then
    cp "$src" "$dest"
  fi
}
stage_worker_cjs "$DSH/packages/code-runtime/code-runtime-worker-thread/lib/worker.cjs" dsh-code-runtime-worker.cjs
stage_worker_cjs "$DSH/packages/workflow/workflow-worker-thread/lib/worker.cjs" dsh-workflow-worker.cjs

rm -rf "$DIST/ui"
cp -a "$ui_src" "$DIST/ui"

if [[ -f "$ROOT/DIST-README.md" ]]; then
  cp "$ROOT/DIST-README.md" "$DIST/README.md"
fi
if [[ -f "$ROOT/HOW-TO-SCRIPTC.md" ]]; then
  cp "$ROOT/HOW-TO-SCRIPTC.md" "$DIST/HOW-TO-SCRIPTC.md"
fi
if [[ -f "$ROOT/NATIVE-PLUGINS.md" ]]; then
  cp "$ROOT/NATIVE-PLUGINS.md" "$DIST/NATIVE-PLUGINS.md"
fi
if [[ -f "$ROOT/NATIVE-PLUGIN-STATUS.md" ]]; then
  cp "$ROOT/NATIVE-PLUGIN-STATUS.md" "$DIST/NATIVE-PLUGIN-STATUS.md"
fi
if [[ -f "$ROOT/NATIVE-PLUGIN-STATUS.json" ]]; then
  cp "$ROOT/NATIVE-PLUGIN-STATUS.json" "$DIST/NATIVE-PLUGIN-STATUS.json"
fi

echo "staged $DIST"
ls -la "$DIST/dsh" "$DIST/package.json"

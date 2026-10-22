#!/usr/bin/env bash
# Check released bundle layouts using the real staging script in a tiny checkout.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
mkdir -p "$dir/tools" "$dir/deepseek-harness/apps/cli" "$dir/input"
cp "$ROOT/tools/stage-dist.sh" "$dir/tools/"
DSH="$dir/deepseek-harness"
printf '{"name":"@deepseek-ai/dsh"}\n' > "$DSH/apps/cli/package.json"
printf '#!/bin/sh\nexit 0\n' > "$dir/input/dsh"
chmod +x "$dir/input/dsh"

for bundle in base web-app headless; do
  src="$DSH/packages/bundle/$bundle"
  mkdir -p "$src"
  printf '{"name":"@deepseek-ai/dsh-%s","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}\n' "$bundle" > "$src/package.json"
  printf -- '- id: %s\n' "$bundle" > "$src/cordis.patch.yml"
done
mkdir -p "$DSH/apps/cli/config/agent-presets/standard" "$DSH/apps/web/dist/assets"
printf 'legacy preset\n' > "$DSH/apps/cli/config/agent-presets/standard/cordis.yml"
printf '<html>real frontend</html>\n' > "$DSH/apps/web/dist/index.html"
printf 'frontend script\n' > "$DSH/apps/web/dist/assets/app.js"
bash "$dir/tools/stage-dist.sh" "$dir/dist" "$dir/input/dsh" > "$dir/output" 2>&1
cmp "$DSH/apps/cli/config/agent-presets/standard/cordis.yml" "$dir/dist/config/agent-presets/standard/cordis.yml"
cmp "$DSH/apps/web/dist/assets/app.js" "$dir/dist/ui/assets/app.js"

# The current release ships presets as bundle layers and has three more bundles.
rm -rf "$DSH/apps/cli/config"
for bundle in acp-app sdk-app sdk-minimal; do
  src="$DSH/packages/bundle/$bundle"
  mkdir -p "$src"
  printf '{"name":"@deepseek-ai/dsh-%s","dsh":{"bundle":{"patch":"./cordis.patch.yml"}}}\n' "$bundle" > "$src/package.json"
  printf -- '- id: %s\n' "$bundle" > "$src/cordis.patch.yml"
done
web="$DSH/packages/bundle/web-app"
mkdir -p "$web/presets" "$web/locale/startup"
printf '{"dsh":{"bundle":{"patch":["./cordis.patch.yml","./presets/standard.patch.yml"]}}}\n' > "$web/package.json"
printf 'bundled preset\n' > "$web/presets/standard.patch.yml"
printf '{"title":"Web"}\n' > "$web/locale/startup/en.json"
bash "$dir/tools/stage-dist.sh" "$dir/dist" "$dir/input/dsh" > "$dir/output" 2>&1
[[ ! -e "$dir/dist/config/agent-presets" ]]
cmp "$web/presets/standard.patch.yml" "$dir/dist/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml"
cmp "$web/locale/startup/en.json" "$dir/dist/node_modules/@deepseek-ai/dsh-web-app/locale/startup/en.json"
for bundle in base web-app headless acp-app sdk-app sdk-minimal; do
  cmp "$DSH/packages/bundle/$bundle/cordis.patch.yml" "$dir/dist/node_modules/@deepseek-ai/dsh-$bundle/cordis.patch.yml"
done

rm "$web/presets/standard.patch.yml"
if bash "$dir/tools/stage-dist.sh" "$dir/dist" "$dir/input/dsh" > "$dir/output" 2>&1; then
  echo 'staging accepted a missing declared preset' >&2
  exit 1
fi
cmp "$dir/dist/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml" <(printf 'bundled preset\n')

rm "$DSH/apps/web/dist/index.html"
if bash "$dir/tools/stage-dist.sh" "$dir/dist" "$dir/input/dsh" > "$dir/output" 2>&1; then
  echo 'staging accepted a missing Web build' >&2
  exit 1
fi
grep -q 'web frontend missing' "$dir/output"
cmp "$dir/dist/ui/index.html" <(printf '<html>real frontend</html>\n')
echo 'distribution staging checks passed'

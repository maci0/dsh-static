#!/usr/bin/env bash
# Build and publish the complete current static install tree.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$ROOT/tools/.toolchain/node/bin:$PATH"
exec node "$ROOT/tools/build-dist.mjs" "${1:-$ROOT/dist/dsh}"

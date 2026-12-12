#!/usr/bin/env bash
# Exercise Make targets with fake tools so failures cannot be reported as success.
set -euo pipefail
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export HOME_LOG="$dir/home" BUILD_LOG="$dir/build-log"

cat > "$dir/zig" <<'SH'
#!/bin/sh
test "$1" = version && printf '%s\n' "$TEST_ZIG_VERSION"
SH
chmod +x "$dir/zig"
zig_stamp="$dir/runtime/zig-version"
check_zig_stamp() {
  TEST_ZIG_VERSION="$1" make --no-print-directory -C tools/runtime \
    PATH="$dir:$PATH" BUILD="$dir/runtime" SCRIPTC_VERSION= SCRIPTC_RUNTIME_VERSION= "$zig_stamp"
}
check_zig_stamp 0.17.0
touch -t 200001010000 "$zig_stamp" "$dir/before"
check_zig_stamp 0.17.0
[[ ! "$zig_stamp" -nt "$dir/before" && $(cat "$zig_stamp") == 0.17.0 ]]
check_zig_stamp 0.17.1
[[ "$zig_stamp" -nt "$dir/before" && $(cat "$zig_stamp") == 0.17.1 ]]

cat > "$dir/dsh" <<'SH'
#!/bin/sh
printf '%s' "$DSH_HOME" > "$HOME_LOG"
case "$*" in
  -V) step=version ;;
  '--profile web --help') step=web ;;
  '--profile headless --help') step=headless ;;
  *) exit 99 ;;
esac
if [ "$step" = "$FAIL_STEP" ]; then exit 42; fi
SH
chmod +x "$dir/dsh"

for step in version web headless none; do
  status=0
  FAIL_STEP="$step" make --no-print-directory -o dist OUT="$dir/dsh" smoke > "$dir/output" 2>&1 || status=$?
  if [[ "$step" == none ]]; then
    [[ "$status" == 0 ]]
    grep -q 'smoke ok' "$dir/output"
  else
    [[ "$status" != 0 ]]
    if grep -q 'smoke ok' "$dir/output"; then
      cat "$dir/output" >&2
      exit 1
    fi
  fi
  [[ ! -e "$(cat "$HOME_LOG")" ]]
done

cat > "$dir/build" <<'SH'
#!/bin/sh
printf 'build:%s\n' "$SCRIPTC_NO_CACHE" >> "$BUILD_LOG"
SH
chmod +x "$dir/build"
for pass in 1 2; do
  make --no-print-directory SCRIPTC=/bin/true HOST_LIB=/dev/null \
    BUILD="$dir/build" OUT="$dir/dsh" rebuild > "$dir/output" 2>&1
done
printf 'build:1\nbuild:1\n' > "$dir/expected"
cmp "$BUILD_LOG" "$dir/expected"

mkdir -p "$dir/fixture-tools/runtime" "$dir/workspace"
for name in staged harness-landlock harness-tls harness-stdio harness-web-fetch harness-ptc harness-vm; do
  printf 'process.exit(0)\n' > "$dir/fixture-tools/runtime/$name.test.mjs"
done
cat > "$dir/skip-runtime" <<'SH'
#!/bin/sh
test "$1" = test-runtime
SH
chmod +x "$dir/skip-runtime"
cat > "$dir/workspace/workflows.mjs" <<'JS'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
assert.notEqual(process.env.HOME,process.env.ORIGINAL_USER_HOME)
assert.equal(process.env.DSH_HOME,undefined)
assert.equal(process.env.DSH_INSTALL,undefined)
assert.equal(process.env.DEEPSEEK_API_KEY,undefined)
writeFileSync(process.env.TEST_WORKFLOW_HOME_LOG,process.env.HOME)
if(process.env.FAIL_WORKFLOW==='1')throw Error('workflow failure control')
JS
for fail in 0 1; do
  status=0
  env DSH_HOME="$dir/unrelated-home" DSH_INSTALL=unrelated-install DEEPSEEK_API_KEY=test-only-sentinel \
    ORIGINAL_USER_HOME="$HOME" TEST_WORKFLOW_HOME_LOG="$dir/workflow-home" FAIL_WORKFLOW="$fail" \
    make --no-print-directory -o dist MAKE="$dir/skip-runtime" TOOLS="$dir/fixture-tools" \
    DSH="$dir/workspace" NATIVE_TEST="$dir/workspace/workflows.mjs" OUT="$dir/dsh" SCRATCH="$dir/scratch" test > "$dir/output" 2>&1 || status=$?
  if [[ "$fail" == 0 ]]; then [[ "$status" == 0 ]]; else [[ "$status" != 0 ]]; fi
  [[ ! -e "$(cat "$dir/workflow-home")" ]]
done
echo 'build target checks passed'

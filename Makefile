# Native DeepSeek Harness CLI via scriptc. See HOW-TO-SCRIPTC.md.
#
#   make              build dist/dsh and stage the install tree
#   make coverage     direct whole-application AOT diagnostics (not the FFI build)
#   make test         runtime, relocated distribution and native application checks
#   make smoke        --version and profile --help with no DSH_INSTALL
#   make rebuild      bust the C object cache, then build
#   make hello        tiny native hello
#   make lib          pnpm run build:lib:host in the clone
#   make web          pnpm run build:web in the clone (Vite SPA into apps/web/dist)
#   make clean        remove dist/ and tools/hello

ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
DSH := $(ROOT)/deepseek-harness
TOOLS := $(ROOT)/tools
SCRIPTC := $(TOOLS)/scriptc-node.mjs
COMPILER_SDK := $(TOOLS)/node_modules/@scriptc/compiler/dist/index.js
BUILD := $(TOOLS)/build-dsh.sh
ENTRY := $(DSH)/packages/test-support/native-embed/src/bin.ts
HOST_LIB := $(DSH)/packages/boot/app-boot/lib/types/index.d.ts
NATIVE_TEST := $(DSH)/packages/test-support/native-embed/tests/native-binary.test.mjs
LIST_PLUGINS := $(DSH)/packages/test-support/native-embed/src/list-plugins.mjs
NPM_STATIC_FLAGS = $(shell node $(LIST_PLUGINS) $(DSH) | sed 's/^/--npm-static /')
SCRATCH ?= $(ROOT)/.scratch
DIST ?= $(ROOT)/dist
OUT ?= $(DIST)/dsh
HELLO ?= $(TOOLS)/hello
HELLO_SRC := $(TOOLS)/hello.ts
SCRIPTC_NO_CACHE ?=
# The musl runtime pack and Zig linker produce the standalone Linux artifact.
SCRIPTC_LINKER ?= $(TOOLS)/zigcc
SCRIPTC_TARGET ?= x86_64-linux-musl
PYTHON ?= python3

export SCRIPTC_NO_CACHE
export SCRIPTC_LINKER
export SCRIPTC_TARGET
export PATH := $(TOOLS)/.toolchain/node/bin:$(HOME)/.local/bin:$(PATH)

.DEFAULT_GOAL := all
.DELETE_ON_ERROR:
.PHONY: all dsh dist dist-tarball coverage test test-tools test-compiler test-runtime smoke rebuild lib web hello clean help plugin-status benchmark

all: dist

help:
	@echo "targets:"
	@echo "  make            stage $(DIST) (native dsh + install files)"
	@echo "  make dist-tarball  tar.gz of dist/ for a GitHub release"
	@echo "  make coverage   direct whole-application AOT diagnostics"
	@echo "  make test       runtime, relocation and native application checks"
	@echo "  make test-tools verify build/staging failures and coverage reports"
	@echo "  make test-compiler verify static SDK compilation and rejection"
	@echo "  make test-runtime verify the embedded runtime FFI migration"
	@echo "  make smoke      dist/dsh -V and profile --help (no DSH_INSTALL)"
	@echo "  make benchmark  compare Node/static CPU work, CPU time and memory (Linux perf)"
	@echo "  make rebuild    SCRIPTC_NO_CACHE=1 build"
	@echo "  make lib        pnpm run build:lib:host"
	@echo "  make web        pnpm run build:web (Vite SPA)"
	@echo "  make hello      compile tools/hello.ts"
	@echo "  make clean      remove dist/ and tools/hello"
	@echo "vars: DIST=$(DIST)  OUT=$(OUT)  SCRIPTC_NO_CACHE=$(SCRIPTC_NO_CACHE)"
	@echo "      SCRIPTC_LINKER=$(SCRIPTC_LINKER)  SCRIPTC_TARGET=$(SCRIPTC_TARGET)"

dsh: dist

dist: $(COMPILER_SDK) $(HOST_LIB)
	$(BUILD) "$(OUT)"

$(COMPILER_SDK):
	cd $(TOOLS) && bun install --frozen-lockfile --ignore-scripts

$(HOST_LIB):
	@echo "host lib missing: in $(DSH) run: pnpm install && pnpm run build:lib:host" >&2
	@false

rebuild: $(SCRIPTC) $(COMPILER_SDK) $(HOST_LIB)
	SCRIPTC_NO_CACHE=1 $(BUILD) "$(OUT)"

coverage: $(SCRIPTC) $(COMPILER_SDK) $(HOST_LIB) $(ENTRY)
	@$(SCRIPTC) coverage $(ENTRY) --fail-on divergences $(NPM_STATIC_FLAGS) --npm-static @deepseek-ai/dsh-native-probe

lib:
	cd $(DSH) && pnpm run build:lib:host

web:
	cd $(DSH) && pnpm run build:web

hello: $(HELLO)

$(HELLO): $(SCRIPTC) $(COMPILER_SDK) $(HELLO_SRC)
	$(SCRIPTC) build $(HELLO_SRC) -o $(HELLO)

PLUGIN_STATUS := $(ROOT)/NATIVE-PLUGIN-STATUS.md
GEN_STATUS := $(DSH)/packages/test-support/native-embed/src/gen-plugin-status.mjs

test: dist
	$(MAKE) test-runtime
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/staged.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-landlock.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-tls.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-stdio.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-web-fetch.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-ptc.test.mjs
	DSH_STAGED_DIST="$(dir $(OUT))" node --test $(TOOLS)/runtime/harness-vm.test.mjs
	mkdir -p $(SCRATCH)
	@set -eu; test_home=$$(mktemp -d); \
	trap 'rm -rf "$$test_home"' 0; \
	cd "$(DSH)"; \
	env -u DSH_INSTALL -u DSH_HOME -u DEEPSEEK_API_KEY HOME="$$test_home" USERPROFILE="$$test_home" \
	DSH_NATIVE_BIN="$(OUT)" SCRATCH="$(SCRATCH)" node --test --test-timeout=360000 --test-isolation=none "$(NATIVE_TEST)"

test-tools:
	bash $(TOOLS)/test-build.sh
	bash $(TOOLS)/test-stage-dist.sh
	node --test $(TOOLS)/build-dist.test.mjs
	node --test $(DSH)/packages/test-support/native-embed/tests/coverage.test.mjs

test-compiler: $(COMPILER_SDK)
	node --test $(TOOLS)/scriptc-node.test.mjs

test-runtime: $(COMPILER_SDK)
	$(MAKE) -C $(TOOLS)/runtime test

benchmark:
	$(PYTHON) $(TOOLS)/benchmark.py

plugin-status: dist
	mkdir -p $(SCRATCH)
	node $(GEN_STATUS) $(DSH) --bin $(OUT) --coverage $(SCRATCH)/npm-static-plugins.txt --out $(PLUGIN_STATUS)
	cp -f $(PLUGIN_STATUS) $(DSH)/packages/test-support/native-embed/NATIVE-PLUGIN-STATUS.md
	cp -f $(ROOT)/NATIVE-PLUGIN-STATUS.json $(DSH)/packages/test-support/native-embed/NATIVE-PLUGIN-STATUS.json

DIST_VERSION ?= 0.2.1-rc.2
DIST_TARBALL ?= $(ROOT)/dsh-native-$(DIST_VERSION)-linux-x64.tar.gz
DIST_DIRNAME ?= dsh-native-$(DIST_VERSION)-linux-x64

dist-tarball: dist
	tar -C $(DIST) --transform 's,^,$(DIST_DIRNAME)/,' --owner=0 --group=0 --numeric-owner -czf $(DIST_TARBALL) .
	@echo "wrote $(DIST_TARBALL)"

smoke: dist
	@set -eu; tmp=$$(mktemp -d); \
	trap 'rm -rf "$$tmp"' 0; \
	env -u DSH_INSTALL DSH_HOME=$$tmp $(OUT) -V; \
	env -u DSH_INSTALL DSH_HOME=$$tmp $(OUT) --profile web --help >/dev/null; \
	env -u DSH_INSTALL DSH_HOME=$$tmp $(OUT) --profile headless --help >/dev/null; \
	echo "smoke ok (no DSH_INSTALL)"

clean:
	rm -rf $(DIST)
	rm -f $(HELLO)

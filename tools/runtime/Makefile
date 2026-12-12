ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
BUILD := $(ROOT)/.build
CC := $(ROOT)/../zigcc
SCRIPTC := $(ROOT)/../scriptc-node.mjs
SCRIPTC_MANIFEST := $(ROOT)/../node_modules/@scriptc/compiler/package.json
SCRIPTC_RUNTIME_MANIFEST := $(ROOT)/../node_modules/@scriptc/runtime-linux-x64-musl/package.json
SCRIPTC_VERSION := $(shell node -p "require('$(SCRIPTC_MANIFEST)').version")
SCRIPTC_RUNTIME_VERSION := $(shell node -p "require('$(SCRIPTC_RUNTIME_MANIFEST)').version")
LEGACY := $(wildcard $(ROOT)/vendor/scriptc/src/*.c)
QUICKJS := $(addprefix $(ROOT)/vendor/quickjs/,dtoa.c libregexp.c libunicode.c quickjs.c)
SOURCES := $(ROOT)/bridge.c $(ROOT)/runtime-cleanup.c $(ROOT)/clone-data.c $(ROOT)/message-port.c $(ROOT)/message-ports.c $(ROOT)/signals.c $(ROOT)/wasm.c $(ROOT)/performance.c $(ROOT)/icu.c $(ROOT)/dns.c $(ROOT)/sockets.c $(ROOT)/tls.c $(ROOT)/pty.c $(ROOT)/child.c $(ROOT)/glob.c $(ROOT)/glob-library.c $(ROOT)/url.c $(ROOT)/flock.c $(ROOT)/files.c $(ROOT)/codecs.c $(ROOT)/async-context.c $(ROOT)/realms.c $(ROOT)/vm.c $(LEGACY) $(QUICKJS)
OBJECTS := $(patsubst $(ROOT)/%.c,$(BUILD)/%.o,$(SOURCES)) $(BUILD)/vendor/ada/ada.o $(BUILD)/intl.o
CHILD_SCRIPT := $(BUILD)/child-script.o
TLS_TRANSPORT_SCRIPT := $(BUILD)/tls-transport-script.o
TLS_SCRIPT := $(BUILD)/tls-script.o
INTL_SCRIPT := $(BUILD)/intl-script.o
DATE_TIME_SCRIPT := $(BUILD)/date-time-script.o
FILES_SCRIPT := $(BUILD)/files-script.o
CODECS_SCRIPT := $(BUILD)/codecs-script.o
ASYNC_CONTEXT_SCRIPT := $(BUILD)/async-context-script.o
SOCKET_SCRIPT := $(BUILD)/socket-script.o
WEB_STREAMS_SCRIPT := $(BUILD)/web-streams-script.o
PERFORMANCE_SCRIPT := $(BUILD)/performance-script.o
WASM_SCRIPT := $(BUILD)/wasm-script.o
WASM_LIBRARY := $(BUILD)/wamr/libwamr.a
UPGRADE_SOCKET_SCRIPT := $(BUILD)/upgrade-socket-script.o
REPL_SCRIPT := $(BUILD)/repl-script.o
VM_SCRIPT := $(BUILD)/vm-script.o
MESSAGE_PORTS_SCRIPT := $(BUILD)/message-ports-script.o
EMBEDDED_SCRIPTS := $(CHILD_SCRIPT) $(TLS_SCRIPT) $(TLS_TRANSPORT_SCRIPT) $(INTL_SCRIPT) $(DATE_TIME_SCRIPT) \
  $(FILES_SCRIPT) $(CODECS_SCRIPT) $(ASYNC_CONTEXT_SCRIPT) $(UPGRADE_SOCKET_SCRIPT) $(SOCKET_SCRIPT) \
  $(WEB_STREAMS_SCRIPT) $(PERFORMANCE_SCRIPT) $(WASM_SCRIPT) $(REPL_SCRIPT) $(VM_SCRIPT) $(MESSAGE_PORTS_SCRIPT)
CODECS_LIBRARIES := $(BUILD)/zlib/libzlib.a $(BUILD)/zstd/libzstd.a
GLOB_LIBRARY := $(BUILD)/glob.a
GLOB_COMPILER_STAMP := $(BUILD)/glob-scriptc-$(SCRIPTC_VERSION)-runtime-$(SCRIPTC_RUNTIME_VERSION)
TLS_LIBRARIES := $(BUILD)/openssl/libssl.a $(BUILD)/openssl/libcrypto.a
UV_LIBRARY := $(BUILD)/libuv/libuv.a
ICU_LIBRARIES := $(BUILD)/icu/libicui18n.a $(BUILD)/icu/libicuuc.a $(BUILD)/icu/libicudata.a
ZIG_STAMP := $(BUILD)/zig-version
CFLAGS := -target x86_64-linux-musl -std=c11 -O2 -fno-math-errno -fno-strict-aliasing -pthread \
  -DSCR_DYNAMIC -DSCR_MUSL -DSCR_EMBEDDED_RUNTIME -D_GNU_SOURCE -Wno-deprecated-declarations -Wno-comment -Wno-macro-redefined \
  -I$(ROOT)/vendor/scriptc/src -I$(ROOT)/vendor/quickjs -I$(ROOT)/vendor/sqlite -I$(ROOT)/vendor/ada -I$(BUILD)/icu/include -I$(BUILD)/libuv/include -I$(BUILD)/zlib/include -I$(BUILD)/zstd/include -I$(BUILD)/openssl/include -I$(BUILD)/wamr/include -MMD -MP
export PATH := $(ROOT)/../.toolchain/node/bin:$(HOME)/.local/bin:$(PATH)
export SCRIPTC_LINKER := $(CC)
export SCRIPTC_TARGET := x86_64-linux-musl

.DEFAULT_GOAL := $(BUILD)/runtime.o
.DELETE_ON_ERROR:
.PHONY: test icu libuv codecs openssl wamr pty-reference FORCE

icu:
	@node $(ROOT)/build-icu.mjs

$(ICU_LIBRARIES): icu
	@test -f $@

libuv:
	@node $(ROOT)/build-libuv.mjs

$(UV_LIBRARY): libuv
	@test -f $@

codecs:
	@node $(ROOT)/build-codecs.mjs

$(CODECS_LIBRARIES): codecs
	@test -f $@

openssl:
	@node $(ROOT)/build-openssl.mjs

$(TLS_LIBRARIES): openssl
	@test -f $@

wamr:
	@node $(ROOT)/build-wamr.mjs

$(WASM_LIBRARY): wamr
	@test -f $@

$(OBJECTS): | icu libuv codecs openssl wamr

$(OBJECTS): $(ROOT)/Makefile $(CC)

$(BUILD)/%.o: $(ROOT)/%.c
	@mkdir -p $(dir $@)
	@echo "compile $(notdir $<)"
	@$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/vendor/ada/ada.o: $(ROOT)/vendor/ada/ada.cpp $(ROOT)/vendor/ada/ada.h $(ROOT)/vendor/ada/ada_c.h
	@mkdir -p $(dir $@)
	@echo "compile ada.cpp"
	@zig c++ $(filter-out -std=c11,$(CFLAGS)) -std=c++20 -fno-exceptions -fno-rtti -c $< -o $@

$(BUILD)/intl.o: $(ROOT)/intl.cc
	@mkdir -p $(dir $@)
	@echo "compile intl.cc"
	@zig c++ $(filter-out -std=c11,$(CFLAGS)) -std=c++20 -fno-exceptions -fno-rtti -c $< -o $@

$(CHILD_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/child-process.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/child-process.js $(BUILD)/child-script.S
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/child-script.S -o $@

$(GLOB_COMPILER_STAMP):
	# Invalidate archives across SDK upgrades even when package mtimes are preserved.
	@mkdir -p $(dir $@)
	@touch $@

$(GLOB_LIBRARY): $(ROOT)/native/glob.ts $(ROOT)/native/glob.json $(SCRIPTC) $(SCRIPTC_MANIFEST) $(SCRIPTC_RUNTIME_MANIFEST) $(GLOB_COMPILER_STAMP)
	@mkdir -p $(dir $@)
	@$(SCRIPTC) build --lib --profile $(ROOT)/native/glob.json -o $@

$(TLS_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/tls-identity.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/tls-identity.js $(BUILD)/tls-script.S dsh_tls_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/tls-script.S -o $@

$(TLS_TRANSPORT_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/tls.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/tls.js $(BUILD)/tls-transport-script.S dsh_tls_transport_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/tls-transport-script.S -o $@

$(INTL_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/intl-list-format.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/intl-list-format.js $(BUILD)/intl-script.S dsh_intl_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/intl-script.S -o $@

$(FILES_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/files.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/files.js $(BUILD)/files-script.S dsh_files_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/files-script.S -o $@

$(DATE_TIME_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/intl-date-time-format.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/intl-date-time-format.js $(BUILD)/date-time-script.S dsh_date_time_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/date-time-script.S -o $@

$(CODECS_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/codecs.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/codecs.js $(BUILD)/codecs-script.S dsh_codecs_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/codecs-script.S -o $@

$(ASYNC_CONTEXT_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/async-local-storage.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/async-local-storage.js $(BUILD)/async-context-script.S dsh_async_context_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/async-context-script.S -o $@

$(UPGRADE_SOCKET_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/upgrade-socket.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/upgrade-socket.js $(BUILD)/upgrade-socket-script.S dsh_upgrade_socket_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/upgrade-socket-script.S -o $@

$(SOCKET_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/sockets.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/sockets.js $(BUILD)/socket-script.S dsh_socket_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/socket-script.S -o $@

$(WEB_STREAMS_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/vendor/web-streams-polyfill/polyfill.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/vendor/web-streams-polyfill/polyfill.js $(BUILD)/web-streams-script.S dsh_web_streams_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/web-streams-script.S -o $@

$(PERFORMANCE_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/performance.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/performance.js $(BUILD)/performance-script.S dsh_performance_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/performance-script.S -o $@

$(WASM_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/embed-graph.mjs $(ROOT)/wasm.js
	@mkdir -p $(dir $@)
	@node $(ROOT)/embed-script.mjs $(ROOT)/wasm.js $(BUILD)/wasm-script.S dsh_wasm_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/wasm-script.S -o $@

$(REPL_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/repl.js
	@node $(ROOT)/embed-script.mjs $(ROOT)/repl.js $(BUILD)/repl-script.S dsh_repl_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/repl-script.S -o $@

$(VM_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/vm.js
	@node $(ROOT)/embed-script.mjs $(ROOT)/vm.js $(BUILD)/vm-script.S dsh_vm_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/vm-script.S -o $@

$(MESSAGE_PORTS_SCRIPT): $(ROOT)/embed-script.mjs $(ROOT)/message-ports.js
	@node $(ROOT)/embed-script.mjs $(ROOT)/message-ports.js $(BUILD)/message-ports-script.S dsh_message_ports_script
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/message-ports-script.S -o $@

$(BUILD)/combined.o: $(OBJECTS) $(EMBEDDED_SCRIPTS) $(GLOB_LIBRARY) $(ICU_LIBRARIES) $(UV_LIBRARY) $(CODECS_LIBRARIES) $(TLS_LIBRARIES) $(WASM_LIBRARY)
	@$(CC) -target x86_64-linux-musl -r -nostdlib $(OBJECTS) $(EMBEDDED_SCRIPTS) -Wl,--start-group $(GLOB_LIBRARY) $(ICU_LIBRARIES) $(UV_LIBRARY) $(CODECS_LIBRARIES) $(TLS_LIBRARIES) $(WASM_LIBRARY) -Wl,--end-group -o $@

$(BUILD)/runtime.o: $(BUILD)/combined.o $(ROOT)/localize.mjs $(ROOT)/../node_modules/@scriptc/compiler/dist/backend/object-localize.js
	@node $(ROOT)/localize.mjs $< $@

$(BUILD)/fixture/ready: $(ROOT)/fixture-graph.json $(ROOT)/fixture-graph.mjs $(ROOT)/embed-graph.mjs $(ROOT)/module-loader.mjs $(ROOT)/typescript.mjs $(ROOT)/vendor/amaro/dist/index.js $(ROOT)/vendor/amaro/dist/internal.js $(ROOT)/cjs-lexer.mjs $(ROOT)/../node_modules/cjs-module-lexer/lexer.js $(ROOT)/../node_modules/resolve.exports/dist/index.mjs
	@node $(ROOT)/fixture-graph.mjs $(BUILD)/fixture
	@touch $@

$(BUILD)/fixture-modules.o: $(BUILD)/fixture/ready $(ROOT)/Makefile
	@$(CC) $(CFLAGS) -c $(BUILD)/fixture/modules.c -o $@

$(BUILD)/fixture-payload.o: $(BUILD)/fixture/ready $(ROOT)/Makefile
	@$(CC) -target x86_64-linux-musl -c $(BUILD)/fixture/payload.S -o $@

$(BUILD)/fixture-dns-resolver.o: $(ROOT)/fixtures/dns-resolver.c $(ROOT)/Makefile
	@$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/fixture-tls-certificates: $(ROOT)/fixtures/tls-certificates.c $(TLS_LIBRARIES)
	@$(CC) -target x86_64-linux-musl -std=c11 -D_GNU_SOURCE -O2 -I$(BUILD)/openssl/include $< -Wl,--start-group $(TLS_LIBRARIES) -Wl,--end-group -pthread -o $@

$(BUILD)/fixture-gc.o: $(ROOT)/fixtures/gc.c $(ROOT)/Makefile
	@$(CC) $(CFLAGS) -c $< -o $@

$(BUILD)/fixture-runtime.o: $(BUILD)/fixture-dns-resolver.o $(BUILD)/fixture-gc.o $(BUILD)/combined.o $(BUILD)/fixture-modules.o $(BUILD)/fixture-payload.o $(ROOT)/localize.mjs $(ROOT)/../node_modules/@scriptc/compiler/dist/backend/object-localize.js
	@$(CC) -target x86_64-linux-musl -r -nostdlib -Wl,--wrap=getaddrinfo $(filter %.o,$^) -o $(BUILD)/fixture-combined.o
	@node $(ROOT)/localize.mjs $(BUILD)/fixture-combined.o $@

$(BUILD)/probe: $(BUILD)/fixture-runtime.o $(ROOT)/probe.ts $(ROOT)/ffi.json $(SCRIPTC)
	@$(SCRIPTC) build $(ROOT)/probe.ts --ffi $(ROOT)/ffi.json --no-keep-llvm -o $@

pty-reference:
	@node $(ROOT)/build-node-pty-reference.mjs

$(BUILD)/fixture-glob-threads: $(ROOT)/fixtures/glob-threads.c $(ROOT)/glob-library.c $(ROOT)/glob-library.h $(GLOB_LIBRARY)
	@$(CC) $(CFLAGS) -I$(ROOT) $(ROOT)/fixtures/glob-threads.c $(ROOT)/glob-library.c $(GLOB_LIBRARY) -o $@

$(BUILD)/fixture-files-lifecycle: $(ROOT)/fixtures/files-lifecycle.c $(BUILD)/files.o $(BUILD)/async-context.o $(FILES_SCRIPT) $(ASYNC_CONTEXT_SCRIPT) $(patsubst $(ROOT)/%.c,$(BUILD)/%.o,$(QUICKJS)) $(UV_LIBRARY)
	@$(CC) $(CFLAGS) -Wl,--wrap=read $^ -lm -o $@

$(BUILD)/fixture-scheduler-threads: $(ROOT)/fixtures/scheduler-threads.c $(BUILD)/combined.o
	@$(CC) $(CFLAGS) -I$(ROOT) $^ -lc++ -lm -o $@

$(BUILD)/fixture-runtime-threads: $(ROOT)/fixtures/runtime-threads.c $(ROOT)/bridge.h $(BUILD)/combined.o $(BUILD)/fixture-modules.o $(BUILD)/fixture-payload.o
	@$(CC) $(CFLAGS) -I$(ROOT) $(filter %.c %.o,$^) -lc++ -lm -o $@

$(BUILD)/fixture-clone-data.o: $(ROOT)/clone-data.c $(ROOT)/clone-data.h $(ROOT)/Makefile
	@$(CC) $(CFLAGS) -Dmalloc=dsh_clone_test_malloc -Dcalloc=dsh_clone_test_calloc -Dfree=dsh_clone_test_free -c $< -o $@

$(BUILD)/fixture-clone-threads: $(ROOT)/fixtures/clone-threads.c $(ROOT)/clone-data.h $(BUILD)/fixture-clone-data.o $(patsubst $(ROOT)/%.c,$(BUILD)/%.o,$(QUICKJS))
	@$(CC) $(CFLAGS) -I$(ROOT) $(filter %.c %.o,$^) -lm -o $@

$(BUILD)/fixture-message-port.o: $(ROOT)/message-port.c $(ROOT)/message-port.h $(ROOT)/clone-data.h $(ROOT)/Makefile | libuv
	@$(CC) $(CFLAGS) -Dmalloc=dsh_message_test_malloc -Dcalloc=dsh_message_test_calloc -Dfree=dsh_message_test_free -c $< -o $@

$(BUILD)/fixture-message-clone.o: $(ROOT)/clone-data.c $(ROOT)/clone-data.h $(ROOT)/Makefile
	@$(CC) $(CFLAGS) -Dmalloc=dsh_message_test_malloc -Dcalloc=dsh_message_test_calloc -Dfree=dsh_message_test_free -c $< -o $@

$(BUILD)/fixture-message-port-threads: $(ROOT)/fixtures/message-port-threads.c $(ROOT)/message-port.h $(BUILD)/fixture-message-port.o $(BUILD)/fixture-message-clone.o $(patsubst $(ROOT)/%.c,$(BUILD)/%.o,$(QUICKJS)) $(UV_LIBRARY)
	@$(CC) $(CFLAGS) -I$(ROOT) $(filter %.c %.o %.a,$^) -lm -o $@

$(BUILD)/fixture-message-port-runtimes: $(ROOT)/fixtures/message-port-runtimes.c $(ROOT)/message-port.h $(ROOT)/clone-data.h $(ROOT)/bridge.h $(ROOT)/runtime-cleanup.h $(BUILD)/combined.o $(BUILD)/fixture-modules.o $(BUILD)/fixture-payload.o
	@$(CC) $(CFLAGS) -I$(ROOT) $(filter %.c %.o,$^) -lc++ -lm -o $@

$(BUILD)/fixture-signal-threads: $(ROOT)/fixtures/signal-threads.c $(ROOT)/bridge.h $(ROOT)/runtime-cleanup.h $(BUILD)/combined.o $(BUILD)/fixture-modules.o $(BUILD)/fixture-payload.o
	@$(CC) $(CFLAGS) -I$(ROOT) $(filter %.c %.o,$^) -lc++ -lm -o $@

test: $(BUILD)/probe $(BUILD)/fixture-tls-certificates $(BUILD)/fixture-glob-threads $(BUILD)/fixture-files-lifecycle $(BUILD)/fixture-scheduler-threads $(BUILD)/fixture-runtime-threads $(BUILD)/fixture-clone-threads $(BUILD)/fixture-message-port-threads $(BUILD)/fixture-message-port-runtimes $(BUILD)/fixture-signal-threads pty-reference
	@node --test $(ROOT)/performance.test.mjs $(ROOT)/http-headers.test.mjs $(ROOT)/wasm.test.mjs $(ROOT)/weak-ref.test.mjs $(ROOT)/typescript.test.mjs
	@node --test $(ROOT)/vm.test.mjs $(ROOT)/repl.test.mjs $(ROOT)/runtime.test.mjs $(ROOT)/message-ports.test.mjs $(ROOT)/signals.test.mjs $(ROOT)/embed-graph.test.mjs $(ROOT)/module-loader.test.mjs $(ROOT)/build-graph.test.mjs $(ROOT)/text-decoder.test.mjs $(ROOT)/dns.test.mjs $(ROOT)/child-process.test.mjs $(ROOT)/child-sync.test.mjs $(ROOT)/glob.test.mjs $(ROOT)/tls-identity.test.mjs $(ROOT)/intl.test.mjs $(ROOT)/date-time-format.test.mjs $(ROOT)/flock.test.mjs $(ROOT)/files.test.mjs $(ROOT)/codecs.test.mjs $(ROOT)/web-streams.test.mjs $(ROOT)/async-context.test.mjs $(ROOT)/websocket.test.mjs $(ROOT)/sockets.test.mjs $(ROOT)/tls.test.mjs $(ROOT)/https.test.mjs $(ROOT)/pty.test.mjs $(ROOT)/stdio.test.mjs

-include $(OBJECTS:.o=.d)
-include $(BUILD)/fixture-clone-data.d
-include $(BUILD)/fixture-message-port.d $(BUILD)/fixture-message-clone.d

# Keep native objects in step with the dependency archives' Zig fingerprints.
$(OBJECTS) $(EMBEDDED_SCRIPTS) $(GLOB_LIBRARY): $(ZIG_STAMP)
$(addprefix $(BUILD)/,fixture-modules.o fixture-payload.o fixture-dns-resolver.o fixture-gc.o \
  fixture-clone-data.o fixture-message-port.o fixture-message-clone.o fixture-tls-certificates): $(ZIG_STAMP)

FORCE:

$(ZIG_STAMP): FORCE
	@set -eu; version=$$(zig version); mkdir -p $(dir $@); \
	tmp=$$(mktemp "$@.XXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
	printf '%s\n' "$$version" > "$$tmp"; \
	if ! cmp -s "$$tmp" "$@"; then mv -f "$$tmp" "$@"; fi

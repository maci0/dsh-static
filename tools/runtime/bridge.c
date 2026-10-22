#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "scr_runtime.h"
#include "runtime-cleanup.h"
#include "bridge.h"

static DshRuntimeInvocation invocation;
static _Thread_local int thread_id;
int dsh_runtime_thread_id(void) { return thread_id; }
extern void dsh_install_app_modules(void) __attribute__((weak));

static void release_arguments(void) {
  free(invocation.argv);
  free(invocation.args);
  invocation.argv = NULL;
  invocation.args = NULL;
}

void *dsh_runtime_execute(void *data) {
  DshRuntimeInvocation *invocation = data;
  if(invocation->thread_id<0){invocation->status=1;return NULL;}
  thread_id=invocation->thread_id;
  scr_init();
  scr_lib_init(invocation->argc, invocation->argv);
  scr_island_set_memory_limit(invocation->heap_limit);
  scr_net_island_install();
  static const ScrIslandModule modules[] = {{"<dsh-runtime>", "", 0, 0, 0, NULL, 0, 0}};
  if (dsh_install_app_modules) dsh_install_app_modules();
  else scr_island_modules(modules, 1, NULL, 0);
  ScrStr *source = scr_str_new((const char *)invocation->source, invocation->source_len);
  ScrStr *result = scr_island_eval(source);
  scr_str_release(source);
  scr_str_release(result);
  if (scr_exc_pending()) {
    scr_exc_print_uncaught();
    invocation->status = 1;
  } else {
    invocation->status = scr_loop_run(NULL) ? 1 : scr_island_exit_code();
    if (scr_exc_pending()) {
      scr_exc_print_uncaught();
      invocation->status = 1;
    }
  }
  size_t exit_version = scr_island_exit_code_version();
  scr_island_process_event("exit", invocation->status);
  if (scr_exc_pending()) {
    scr_exc_print_uncaught();
    invocation->status = 1;
  } else if (scr_island_exit_code_version() != exit_version) {
    invocation->status = scr_island_exit_code();
  }
  dsh_runtime_cleanup();
  thread_id=0;
  return NULL;
}

/* One application invocation per process; argv is a NUL-separated UTF-8 span. */
int32_t dsh_runtime_run_limited(const uint8_t *source, size_t source_len,
                        const uint8_t *args, size_t args_len, int32_t heap_mb) {
  static bool started = false;
  if (started || heap_mb < 0 || args_len == 0 || args == NULL || args[args_len - 1] != 0) {
    fputs("dsh: invalid or repeated embedded runtime invocation\n", stderr);
    return 1;
  }
  started = true;
  size_t count = 0;
  for (size_t index = 0; index < args_len; index++) if (args[index] == 0) count++;
  if (count > INT_MAX) return 1;
  invocation = (DshRuntimeInvocation){ .source = source, .source_len = source_len, .argc = (int)count, .status = 1,
    .heap_limit = (size_t)heap_mb * 1024 * 1024 };
  invocation.args = malloc(args_len);
  invocation.argv = calloc(count + 1, sizeof(char *));
  if (!invocation.args || !invocation.argv) {
    release_arguments();
    fputs("dsh: cannot allocate runtime arguments\n", stderr);
    return 1;
  }
  memcpy(invocation.args, args, args_len);
  size_t at = 0;
  for (int index = 0; index < invocation.argc; index++) {
    invocation.argv[index] = invocation.args + at;
    at += strlen(invocation.argv[index]) + 1;
  }
  // The adapter retains argv through its exit handlers; release it after those handlers.
  if (atexit(release_arguments) != 0) {
    release_arguments();
    fputs("dsh: cannot register runtime argument cleanup\n", stderr);
    return 1;
  }
  pthread_attr_t attributes;
  int error = pthread_attr_init(&attributes);
  if (error == 0) {
    // The engine reserves 4 MiB of stack; keep it inside an independent 8 MiB thread.
    error = pthread_attr_setstacksize(&attributes, 8 * 1024 * 1024);
    if (error == 0) {
      pthread_t thread;
      error = pthread_create(&thread, &attributes, dsh_runtime_execute, &invocation);
      if (error == 0 && pthread_join(thread, NULL) != 0) {
        fputs("dsh: cannot join runtime thread\n", stderr);
        abort();
      }
    }
    pthread_attr_destroy(&attributes);
  }
  if (error != 0) {
    release_arguments();
    fprintf(stderr, "dsh: runtime thread failed: %s\n", strerror(error));
    return 1;
  }
  return invocation.status;
}

int32_t dsh_runtime_run(const uint8_t *source, size_t source_len,
                        const uint8_t *args, size_t args_len) {
  return dsh_runtime_run_limited(source, source_len, args, args_len, 0);
}

#ifndef DSH_RUNTIME_BRIDGE_H
#define DSH_RUNTIME_BRIDGE_H
#include <stddef.h>
#include <stdint.h>

typedef struct {
  const uint8_t *source;
  size_t source_len;
  char *args;
  char **argv;
  int argc;
  int status;
  size_t heap_limit;
  int thread_id; /* zero for the application main runtime, positive for Workers */
} DshRuntimeInvocation;

/* Internal entry: one runtime per owning OS thread with an 8 MiB stack.
 * The caller owns source and argv until this function returns. */
void *dsh_runtime_execute(void *invocation);
int dsh_runtime_thread_id(void);
#endif

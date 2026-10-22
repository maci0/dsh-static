#include "runtime-cleanup.h"
#include <stdint.h>
#include <stdlib.h>

static _Thread_local void (**callbacks)(void);
static _Thread_local size_t count, capacity;

int dsh_runtime_atexit(void (*callback)(void)) {
  if (!callback) return -1;
  if (count == capacity) {
    size_t next = capacity ? capacity * 2 : 16;
    if (next < capacity || next > SIZE_MAX / sizeof *callbacks) return -1;
    void (**grown)(void) = realloc(callbacks, next * sizeof *callbacks);
    if (!grown) return -1;
    callbacks = grown; capacity = next;
  }
  callbacks[count++] = callback;
  return 0;
}

void dsh_runtime_cleanup(void) {
  while (count) callbacks[--count]();
  free(callbacks);
  callbacks = NULL; capacity = 0;
}

#ifndef DSH_RUNTIME_CLEANUP_H
#define DSH_RUNTIME_CLEANUP_H
/* Register/drain on the runtime's owning thread; callbacks run in LIFO order. */
int dsh_runtime_atexit(void (*callback)(void));
void dsh_runtime_cleanup(void);
#endif

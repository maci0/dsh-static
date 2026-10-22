#include "glob-library.h"
#include <errno.h>
#include <dirent.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static atomic_bool start, release, failed_query;
static atomic_int ready;
static const char *options;
static int thread_count(void) {
  DIR *directory = opendir("/proc/self/task");
  if (!directory) return -1;
  int count = 0; struct dirent *entry;
  while ((entry = readdir(directory))) if (entry->d_name[0] != '.') count++;
  closedir(directory); return count;
}
static void *query(void *opaque) {
  size_t index = (size_t)opaque;
  while (!atomic_load(&start)) sched_yield();
  const char *patterns = index % 2 ? "[\"top.js\"]" : "[\"top.txt\"]";
  const char *expected = index % 2 ? "{\"ok\":true,\"paths\":[\"top.js\"]}" : "{\"ok\":true,\"paths\":[\"top.txt\"]}";
  for (int call = 0; call < 32; call++) {
    uint8_t *result; size_t size;
    int error = dsh_glob_library((const uint8_t *)patterns, strlen(patterns),
      (const uint8_t *)options, strlen(options), &result, &size);
    if (error || size != strlen(expected) || memcmp(result, expected, size)) {
      atomic_store(&failed_query, true); free(result); return (void *)1;
    }
    free(result);
    if (!call) {
      atomic_fetch_add(&ready, 1);
      while (!atomic_load(&release)) sched_yield();
    }
  }
  return NULL;
}

int main(int argc, char **argv) {
  if (argc != 2) return 2;
  options = argv[1];
  int baseline = thread_count();
  if (baseline < 1) return 4;
  if (dsh_glob_library(NULL, 0, NULL, 0, NULL, NULL) != EINVAL) return 3;
  pthread_t threads[8]; size_t created = 0;
  int failed = 0;
  for (; created < 8; created++) {
    if (pthread_create(&threads[created], NULL, query, (void *)created)) { failed = 1; break; }
  }
  atomic_store(&start, true);
  while (atomic_load(&ready) < created && !atomic_load(&failed_query)) sched_yield();
  if (thread_count() < baseline + (int)created + 1) failed = 1;
  atomic_store(&release, true);
  for (size_t index = 0; index < created; index++) {
    void *result;
    if (pthread_join(threads[index], &result) || result) failed = 1;
  }
  if (!failed) puts("256 native glob calls completed from eight concurrent threads");
  return failed;
}

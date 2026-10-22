#include "glob-library.h"
#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

extern void dsh_glob_init(void);
extern void dsh_glob_json(const uint8_t *, size_t, const uint8_t *, size_t, const uint8_t **, size_t *);

typedef struct Request {
  const uint8_t *patterns, *options;
  size_t patterns_size, options_size, result_size;
  uint8_t *result;
  int error;
  bool done;
  pthread_cond_t completed;
  struct Request *next;
} Request;

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t available = PTHREAD_COND_INITIALIZER;
static pthread_t thread;
static Request *head, **tail = &head;
static bool started, registered, stopping;

static void *serve(void *unused) {
  (void)unused;
  dsh_glob_init();
  pthread_mutex_lock(&mutex);
  for (;;) {
    while (!head && !stopping) pthread_cond_wait(&available, &mutex);
    if (!head) break;
    Request *request = head;
    head = head->next;
    if (!head) tail = &head;
    pthread_mutex_unlock(&mutex);

    const uint8_t *borrowed = NULL;
    size_t size = 0;
    dsh_glob_json(request->patterns, request->patterns_size, request->options,
                   request->options_size, &borrowed, &size);
    if (!borrowed || size == SIZE_MAX) request->error = EIO;
    else {
      request->result = malloc(size + 1);
      if (!request->result) request->error = ENOMEM;
      else {
        memcpy(request->result, borrowed, size);
        request->result[size] = 0;
        request->result_size = size;
      }
    }
    /* SDK result spans expire at the next entry; copy before accepting another request. */
    pthread_mutex_lock(&mutex);
    request->done = true;
    pthread_cond_signal(&request->completed);
  }
  pthread_mutex_unlock(&mutex);
  return NULL;
}

static void shutdown_library(void) {
  pthread_mutex_lock(&mutex);
  stopping = true;
  bool join = started;
  pthread_cond_signal(&available);
  pthread_mutex_unlock(&mutex);
  if (join) pthread_join(thread, NULL);
}

int dsh_glob_library(const uint8_t *patterns, size_t patterns_size,
                     const uint8_t *options, size_t options_size,
                     uint8_t **result, size_t *result_size) {
  if (!patterns || !options || !result || !result_size) return EINVAL;
  *result = NULL; *result_size = 0;
  Request request = { .patterns = patterns, .patterns_size = patterns_size,
    .options = options, .options_size = options_size };
  int error = pthread_cond_init(&request.completed, NULL);
  if (error) return error;
  pthread_mutex_lock(&mutex);
  if (stopping) error = EPIPE;
  else if (!registered && atexit(shutdown_library) != 0) error = ENOMEM;
  else {
    registered = true;
    if (!started) {
      pthread_attr_t attributes;
      error = pthread_attr_init(&attributes);
      if (!error) {
        error = pthread_attr_setstacksize(&attributes, 8 * 1024 * 1024);
        if (!error) error = pthread_create(&thread, &attributes, serve, NULL);
        pthread_attr_destroy(&attributes);
      }
      if (!error) started = true;
    }
    if (!error) {
      *tail = &request; tail = &request.next;
      pthread_cond_signal(&available);
      while (!request.done) pthread_cond_wait(&request.completed, &mutex);
      error = request.error;
    }
  }
  pthread_mutex_unlock(&mutex);
  pthread_cond_destroy(&request.completed);
  *result = request.result; *result_size = request.result_size;
  return error;
}

#ifndef DSH_GLOB_LIBRARY_H
#define DSH_GLOB_LIBRARY_H
#include <stddef.h>
#include <stdint.h>

/* Returns an errno or owned, NUL-terminated JSON bytes; the caller frees them. */
int dsh_glob_library(const uint8_t *patterns, size_t patterns_size,
                     const uint8_t *options, size_t options_size,
                     uint8_t **result, size_t *result_size);
#endif

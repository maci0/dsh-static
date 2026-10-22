#if defined(__clang__)
#pragma clang diagnostic ignored "-Weverything"
#elif defined(__GNUC__)
#pragma GCC diagnostic ignored "-Wall"
#pragma GCC diagnostic ignored "-Wextra"
#endif
#define SQLITE_OMIT_LOAD_EXTENSION 1
#define SQLITE_THREADSAFE 1
#define SQLITE_DQS 0
#define SQLITE_ENABLE_FTS5 1
#define SQLITE_ENABLE_FTS4 1
#define SQLITE_ENABLE_FTS3 1
#include "sqlite3.c"

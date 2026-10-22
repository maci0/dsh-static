/* Legacy sqlite, PTY, image headers and inotify; asynchronous children use child.c. */
#define _GNU_SOURCE
#include "scr_runtime.h"
#include "quickjs.h"
#include <errno.h>
#include <limits.h>
#include <math.h>
#include <uv.h>
#include <stdbool.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <pty.h>
#include "sqlite3.h"

extern char **environ;

JSContext *scr_island_ctx(void);

#define POS_MAX 64

typedef struct {
  int used;
  sqlite3 *db;
} PosDb;

typedef struct {
  int used;
  sqlite3_stmt *st;
} PosStmt;

typedef struct {
  int used, master, pid, dead, status;
  char *acc;
  size_t acc_len;
} PosPty;

#define WATCH_Q 32
typedef struct {
  int used, wd;
  char path[512];
  uint8_t q[WATCH_Q]; /* 1 = change, 2 = rename */
  int qn;
} PosWatch;

static SCR_TL PosDb dbs[POS_MAX];
static SCR_TL PosStmt stmts[POS_MAX];
static SCR_TL PosPty ptys[POS_MAX];
static SCR_TL PosWatch watches[POS_MAX];
static SCR_TL int inotify_fd = -1;
static SCR_TL int posix_ep = -1;
static SCR_TL int posix_armed = 0;

void scr_island_posix_teardown(void) {
  for (int i=0;i<POS_MAX;i++) {
    if (stmts[i].used) { sqlite3_finalize(stmts[i].st); stmts[i]=(PosStmt){0}; }
  }
  for (int i=0;i<POS_MAX;i++) {
    if (dbs[i].used) { sqlite3_close_v2(dbs[i].db); dbs[i]=(PosDb){0}; }
    PosPty *pty=&ptys[i];
    if (pty->used) {
      if (pty->pid>0 && !pty->dead) {
        pid_t status;
        do status=waitpid(pty->pid,NULL,WNOHANG); while (status<0 && errno==EINTR);
        if (!status) {
          kill(pty->pid,SIGKILL);
          while (waitpid(pty->pid,NULL,0)<0 && errno==EINTR) {}
        }
      }
      if (pty->master>=0) close(pty->master);
      free(pty->acc); *pty=(PosPty){0};
    }
  }
  memset(watches,0,sizeof watches);
  if (inotify_fd>=0) { close(inotify_fd); inotify_fd=-1; }
  if (posix_ep>=0) { close(posix_ep); posix_ep=-1; }
  posix_armed=0;
}

static void posix_ep_ensure(void) {
  if (posix_ep < 0) posix_ep = epoll_create1(EPOLL_CLOEXEC);
}

static void posix_ep_add(int fd) {
  if (fd < 0) return;
  posix_ep_ensure();
  if (posix_ep < 0) return;
  struct epoll_event ev = {.events = EPOLLIN, .data = {.fd = fd}};
  if (epoll_ctl(posix_ep, EPOLL_CTL_ADD, fd, &ev) == 0) posix_armed++;
  else if (errno == EEXIST) (void)epoll_ctl(posix_ep, EPOLL_CTL_MOD, fd, &ev);
}

static void posix_ep_del(int fd) {
  if (posix_ep < 0 || fd < 0) return;
  if (epoll_ctl(posix_ep, EPOLL_CTL_DEL, fd, NULL) == 0 && posix_armed > 0) posix_armed--;
}

static int take_db(void) {
  for (int i = 0; i < POS_MAX; i++) if (!dbs[i].used) { dbs[i].used = 1; dbs[i].db = NULL; return i; }
  return -1;
}
static int take_stmt(void) {
  for (int i = 0; i < POS_MAX; i++) if (!stmts[i].used) { stmts[i].used = 1; stmts[i].st = NULL; return i; }
  return -1;
}

static int take_pty(void) {
  for (int i = 0; i < POS_MAX; i++) if (!ptys[i].used) {
    memset(&ptys[i], 0, sizeof ptys[i]);
    ptys[i].used = 1;
    ptys[i].master = -1;
    return i;
  }
  return -1;
}

static char **js_string_array(JSContext *ctx, JSValueConst arr, uint32_t *n_out) {
  uint32_t n = 0;
  if (JS_IsArray(arr)) {
    JSValue lv = JS_GetPropertyStr(ctx, arr, "length");
    JS_ToUint32(ctx, &n, lv);
    JS_FreeValue(ctx, lv);
  }
  char **v = calloc((size_t)n + 1, sizeof(char *));
  if (v == NULL) return NULL;
  for (uint32_t i = 0; i < n; i++) {
    JSValue el = JS_GetPropertyUint32(ctx, arr, i);
    const char *s = JS_ToCString(ctx, el);
    JS_FreeValue(ctx, el);
    v[i] = s ? strdup(s) : strdup("");
    if (s) JS_FreeCString(ctx, s);
  }
  *n_out = n;
  return v;
}

static void free_strv(char **v, uint32_t n) {
  if (v == NULL) return;
  for (uint32_t i = 0; i < n; i++) free(v[i]);
  free(v);
}

static char **js_envp(JSContext *ctx, JSValueConst obj) {
  if (!JS_IsObject(obj) || JS_IsNull(obj)) return NULL;
  JSPropertyEnum *tab = NULL;
  uint32_t n = 0;
  if (JS_GetOwnPropertyNames(ctx, &tab, &n, obj, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY)) return NULL;
  char **envp = calloc((size_t)n + 1, sizeof(char *));
  if (envp == NULL) { JS_FreePropertyEnum(ctx, tab, n); return NULL; }
  for (uint32_t i = 0; i < n; i++) {
    JSValue key = JS_AtomToString(ctx, tab[i].atom);
    JSValue val = JS_GetProperty(ctx, obj, tab[i].atom);
    const char *ks = JS_ToCString(ctx, key);
    const char *vs = JS_ToCString(ctx, val);
    JS_FreeValue(ctx, key);
    JS_FreeValue(ctx, val);
    size_t kn = ks ? strlen(ks) : 0;
    size_t vn = vs ? strlen(vs) : 0;
    char *kv = malloc(kn + vn + 2);
    if (kv) {
      memcpy(kv, ks ? ks : "", kn);
      kv[kn] = '=';
      memcpy(kv + kn + 1, vs ? vs : "", vn + 1);
    }
    envp[i] = kv ? kv : strdup("x=");
    if (ks) JS_FreeCString(ctx, ks);
    if (vs) JS_FreeCString(ctx, vs);
  }
  JS_FreePropertyEnum(ctx, tab, n);
  return envp;
}

static void set_nonblock(int fd) {
  int fl = fcntl(fd, F_GETFL, 0);
  if (fl >= 0) fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

static void acc_append(char **acc, size_t *len, const char *buf, ssize_t n) {
  if (n <= 0) return;
  char *p = realloc(*acc, *len + (size_t)n + 1);
  if (p == NULL) return;
  memcpy(p + *len, buf, (size_t)n);
  *len += (size_t)n;
  p[*len] = 0;
  *acc = p;
}

static void drain_fd(int fd, char **acc, size_t *len) {
  char buf[4096];
  for (;;) {
    ssize_t n = read(fd, buf, sizeof buf);
    if (n > 0) acc_append(acc, len, buf, n);
    else {
      /* Level-triggered epoll stays readable on EOF (read returns 0).
       * Drop the fd so the idle poll(2) can sleep until close. */
      if (n == 0) posix_ep_del(fd);
      break;
    }
  }
}

static void watch_push(PosWatch *w, uint8_t kind) {
  if (w->qn < WATCH_Q) w->q[w->qn++] = kind;
}

static void drain_inotify(void) {
  if (inotify_fd < 0) return;
  char buf[4096];
  for (;;) {
    ssize_t n = read(inotify_fd, buf, sizeof buf);
    if (n <= 0) break;
    size_t off = 0;
    while (off + sizeof(struct inotify_event) <= (size_t)n) {
      struct inotify_event *ev = (struct inotify_event *)(buf + off);
      uint8_t kind = (ev->mask & (IN_MODIFY | IN_ATTRIB)) ? 1 : 2;
      for (int i = 0; i < POS_MAX; i++) {
        if (watches[i].used && watches[i].wd == ev->wd) watch_push(&watches[i], kind);
      }
      off += sizeof(struct inotify_event) + ev->len;
    }
  }
}

static JSValue throw_errno(JSContext *ctx, const char *what) {
  char msg[256];
  snprintf(msg, sizeof msg, "%s: %s", what, strerror(errno));
  JSValue e = JS_NewError(ctx);
  JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, msg));
  JS_SetPropertyStr(ctx, e, "code", JS_NewString(ctx, errno == ENOENT ? "ENOENT" : "ERR"));
  return JS_Throw(ctx, e);
}

static JSValue posix_exe(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  char buf[4096];
  ssize_t n = readlink("/proc/self/exe", buf, sizeof buf - 1);
  if (n < 0) return JS_NewString(ctx, "scriptc");
  buf[n] = 0;
  return JS_NewString(ctx, buf);
}

static JSValue posix_sqlite_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (argc < 1) return JS_ThrowTypeError(ctx, "sqliteOpen path");
  const char *path = JS_ToCString(ctx, argv[0]);
  if (path == NULL) return JS_EXCEPTION;
  int id = take_db();
  if (id < 0) { JS_FreeCString(ctx, path); return JS_ThrowInternalError(ctx, "sqlite table full"); }
  int rc = sqlite3_open_v2(path, &dbs[id].db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, NULL);
  JS_FreeCString(ctx, path);
  if (rc != SQLITE_OK) {
    const char *err = dbs[id].db ? sqlite3_errmsg(dbs[id].db) : sqlite3_errstr(rc);
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, err ? err : "sqlite open failed"));
    if (dbs[id].db) sqlite3_close(dbs[id].db);
    dbs[id].used = 0;
    return JS_Throw(ctx, e);
  }
  return JS_NewInt32(ctx, id);
}

static JSValue posix_sqlite_exec(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id < 0 || id >= POS_MAX || !dbs[id].used) return JS_ThrowTypeError(ctx, "bad db");
  const char *sql = JS_ToCString(ctx, argv[1]);
  if (sql == NULL) return JS_EXCEPTION;
  char *errmsg = NULL;
  int rc = sqlite3_exec(dbs[id].db, sql, NULL, NULL, &errmsg);
  JS_FreeCString(ctx, sql);
  if (rc != SQLITE_OK) {
    JSValue e = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, e, "message", JS_NewString(ctx, errmsg ? errmsg : sqlite3_errmsg(dbs[id].db)));
    sqlite3_free(errmsg);
    return JS_Throw(ctx, e);
  }
  return JS_UNDEFINED;
}

static JSValue posix_sqlite_prepare(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id < 0 || id >= POS_MAX || !dbs[id].used) return JS_ThrowTypeError(ctx, "bad db");
  const char *sql = JS_ToCString(ctx, argv[1]);
  if (sql == NULL) return JS_EXCEPTION;
  int sid = take_stmt();
  if (sid < 0) { JS_FreeCString(ctx, sql); return JS_ThrowInternalError(ctx, "stmt table full"); }
  int rc = sqlite3_prepare_v2(dbs[id].db, sql, -1, &stmts[sid].st, NULL);
  JS_FreeCString(ctx, sql);
  if (rc != SQLITE_OK) {
    stmts[sid].used = 0;
    return JS_ThrowInternalError(ctx, "%s", sqlite3_errmsg(dbs[id].db));
  }
  return JS_NewInt32(ctx, sid);
}

static void bind_params(JSContext *ctx, sqlite3_stmt *st, JSValueConst arr) {
  sqlite3_reset(st);
  sqlite3_clear_bindings(st);
  if (!JS_IsArray(arr)) return;
  uint32_t n = 0;
  JSValue lv = JS_GetPropertyStr(ctx, arr, "length");
  JS_ToUint32(ctx, &n, lv);
  JS_FreeValue(ctx, lv);
  for (uint32_t i = 0; i < n; i++) {
    JSValue el = JS_GetPropertyUint32(ctx, arr, i);
    int idx = (int)i + 1;
    if (JS_IsNull(el) || JS_IsUndefined(el)) sqlite3_bind_null(st, idx);
    else if (JS_IsBool(el) || JS_IsNumber(el)) {
      double d;
      JS_ToFloat64(ctx, &d, el);
      if (d == (double)(int64_t)d) sqlite3_bind_int64(st, idx, (int64_t)d);
      else sqlite3_bind_double(st, idx, d);
    } else {
      const char *s = JS_ToCString(ctx, el);
      sqlite3_bind_text(st, idx, s ? s : "", -1, SQLITE_TRANSIENT);
      if (s) JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, el);
  }
}

static JSValue row_from_stmt(JSContext *ctx, sqlite3_stmt *st) {
  JSValue row = JS_NewObject(ctx);
  int cols = sqlite3_column_count(st);
  for (int i = 0; i < cols; i++) {
    const char *name = sqlite3_column_name(st, i);
    int t = sqlite3_column_type(st, i);
    JSValue v = JS_NULL;
    if (t == SQLITE_INTEGER) v = JS_NewInt64(ctx, sqlite3_column_int64(st, i));
    else if (t == SQLITE_FLOAT) v = JS_NewFloat64(ctx, sqlite3_column_double(st, i));
    else if (t == SQLITE_TEXT) v = JS_NewString(ctx, (const char *)sqlite3_column_text(st, i));
    else if (t == SQLITE_BLOB) {
      const void *p = sqlite3_column_blob(st, i);
      int n = sqlite3_column_bytes(st, i);
      v = JS_NewArrayBufferCopy(ctx, p, (size_t)n);
    }
    JS_SetPropertyStr(ctx, row, name ? name : "c", v);
  }
  return row;
}

static JSValue posix_sqlite_run(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t sid = 0;
  JS_ToInt32(ctx, &sid, argv[0]);
  if (sid < 0 || sid >= POS_MAX || !stmts[sid].used) return JS_ThrowTypeError(ctx, "bad stmt");
  sqlite3_stmt *st = stmts[sid].st;
  bind_params(ctx, st, argv[1]);
  int rc = sqlite3_step(st);
  if (rc != SQLITE_DONE && rc != SQLITE_ROW) {
    return JS_ThrowInternalError(ctx, "%s", sqlite3_errmsg(sqlite3_db_handle(st)));
  }
  sqlite3 *db = sqlite3_db_handle(st);
  JSValue out = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, out, "changes", JS_NewInt32(ctx, sqlite3_changes(db)));
  JS_SetPropertyStr(ctx, out, "lastInsertRowid", JS_NewInt64(ctx, sqlite3_last_insert_rowid(db)));
  sqlite3_reset(st);
  return out;
}

static JSValue posix_sqlite_get(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t sid = 0;
  JS_ToInt32(ctx, &sid, argv[0]);
  if (sid < 0 || sid >= POS_MAX || !stmts[sid].used) return JS_ThrowTypeError(ctx, "bad stmt");
  sqlite3_stmt *st = stmts[sid].st;
  bind_params(ctx, st, argv[1]);
  int rc = sqlite3_step(st);
  JSValue out = JS_UNDEFINED;
  if (rc == SQLITE_ROW) out = row_from_stmt(ctx, st);
  sqlite3_reset(st);
  return out;
}

static JSValue posix_sqlite_all(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t sid = 0;
  JS_ToInt32(ctx, &sid, argv[0]);
  if (sid < 0 || sid >= POS_MAX || !stmts[sid].used) return JS_ThrowTypeError(ctx, "bad stmt");
  sqlite3_stmt *st = stmts[sid].st;
  bind_params(ctx, st, argv[1]);
  JSValue arr = JS_NewArray(ctx);
  uint32_t i = 0;
  int rc;
  while ((rc = sqlite3_step(st)) == SQLITE_ROW) {
    JS_SetPropertyUint32(ctx, arr, i++, row_from_stmt(ctx, st));
  }
  sqlite3_reset(st);
  return arr;
}

static JSValue posix_sqlite_finalize(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)ctx;
  int32_t sid = 0;
  JS_ToInt32(ctx, &sid, argv[0]);
  if (sid >= 0 && sid < POS_MAX && stmts[sid].used) {
    sqlite3_finalize(stmts[sid].st);
    stmts[sid].used = 0;
  }
  return JS_UNDEFINED;
}

static JSValue posix_sqlite_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)ctx;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id >= 0 && id < POS_MAX && dbs[id].used) {
    sqlite3_close(dbs[id].db);
    dbs[id].used = 0;
  }
  return JS_UNDEFINED;
}

static JSValue spawn_sync_js(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (argc < 1) return JS_ThrowTypeError(ctx, "spawnSync command");
  const char *cmd = JS_ToCString(ctx, argv[0]);
  if (cmd == NULL) return JS_EXCEPTION;
  uint32_t nargs = 0;
  char **rest = (argc > 1) ? js_string_array(ctx, argv[1], &nargs) : calloc(1, sizeof(char *));
  char **cargv = calloc((size_t)nargs + 2, sizeof(char *));
  cargv[0] = (char *)cmd;
  for (uint32_t i = 0; i < nargs; i++) cargv[i + 1] = rest[i];
  char **envp = (argc > 2) ? js_envp(ctx, argv[2]) : NULL;

  int outp[2], errp[2];
  if (pipe(outp) || pipe(errp)) {
    JS_FreeCString(ctx, cmd);
    free_strv(rest, nargs);
    free(cargv);
    return throw_errno(ctx, "pipe");
  }
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, outp[1], 1);
  posix_spawn_file_actions_adddup2(&fa, errp[1], 2);
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_addclose(&fa, outp[0]);
  posix_spawn_file_actions_addclose(&fa, errp[0]);
  posix_spawn_file_actions_addclose(&fa, outp[1]);
  posix_spawn_file_actions_addclose(&fa, errp[1]);

  pid_t pid = -1;
  int spawn_err = posix_spawnp(&pid, cmd, &fa, NULL, cargv, envp ? envp : environ);
  posix_spawn_file_actions_destroy(&fa);
  close(outp[1]);
  close(errp[1]);

  JSValue out = JS_NewObject(ctx);
  if (spawn_err != 0) {
    close(outp[0]); close(errp[0]);
    JS_SetPropertyStr(ctx, out, "error", JS_NewString(ctx, strerror(spawn_err)));
    JS_SetPropertyStr(ctx, out, "code", JS_NewString(ctx, spawn_err == ENOENT ? "ENOENT" : "ERR"));
    JS_SetPropertyStr(ctx, out, "status", JS_NULL);
    JS_SetPropertyStr(ctx, out, "pid", JS_NewInt32(ctx, 0));
    JS_SetPropertyStr(ctx, out, "stdout", JS_NewString(ctx, ""));
    JS_SetPropertyStr(ctx, out, "stderr", JS_NewString(ctx, ""));
  } else {
    char *ob = NULL, *eb = NULL;
    size_t ol = 0, el = 0;
    drain_fd(outp[0], &ob, &ol);
    drain_fd(errp[0], &eb, &el);
    int st = 0;
    (void)waitpid(pid, &st, 0);
    drain_fd(outp[0], &ob, &ol);
    drain_fd(errp[0], &eb, &el);
    close(outp[0]); close(errp[0]);
    int status = WIFEXITED(st) ? WEXITSTATUS(st) : 1;
    JS_SetPropertyStr(ctx, out, "status", JS_NewInt32(ctx, status));
    JS_SetPropertyStr(ctx, out, "pid", JS_NewInt32(ctx, (int)pid));
    JS_SetPropertyStr(ctx, out, "stdout", JS_NewString(ctx, ob ? ob : ""));
    JS_SetPropertyStr(ctx, out, "stderr", JS_NewString(ctx, eb ? eb : ""));
    free(ob); free(eb);
  }
  JS_FreeCString(ctx, cmd);
  free_strv(rest, nargs);
  free(cargv);
  if (envp) {
    for (char **p = envp; *p; p++) free(*p);
    free(envp);
  }
  return out;
}

/* process.kill returns true only after actual OS signal delivery or existence probing succeeds. */
static JSValue posix_kill(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv) {
  (void)self;
  if(argc<2)return JS_ThrowTypeError(ctx,"Missing kill arguments");
  double number;int32_t signal;
  if(JS_ToFloat64(ctx,&number,argv[0])<0||JS_ToInt32(ctx,&signal,argv[1])<0)return JS_EXCEPTION;
  if(!isfinite(number)||trunc(number)!=number||number<INT32_MIN||number>INT32_MAX)return JS_ThrowTypeError(ctx,"Invalid pid");
  int status=uv_kill((int)number,signal);
  if(status<0){
    JSValue error=JS_NewError(ctx);if(JS_IsException(error))return error;
    char message[64];snprintf(message,sizeof message,"kill %s",uv_err_name(status));
    JS_SetPropertyStr(ctx,error,"message",JS_NewString(ctx,message));
    JS_SetPropertyStr(ctx,error,"code",JS_NewString(ctx,uv_err_name(status)));
    JS_SetPropertyStr(ctx,error,"errno",JS_NewInt32(ctx,status));
    JS_SetPropertyStr(ctx,error,"syscall",JS_NewString(ctx,"kill"));
    if(JS_HasException(ctx)){JS_FreeValue(ctx,error);return JS_EXCEPTION;}
    return JS_Throw(ctx,error);
  }
  return JS_TRUE;
}

static JSValue posix_pty_spawn(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  const char *file = JS_ToCString(ctx, argv[0]);
  if (file == NULL) return JS_EXCEPTION;
  uint32_t nargs = 0;
  char **rest = js_string_array(ctx, argv[1], &nargs);
  char **cargv = calloc((size_t)nargs + 2, sizeof(char *));
  cargv[0] = (char *)file;
  for (uint32_t i = 0; i < nargs; i++) cargv[i + 1] = rest[i];
  int master = -1;
  pid_t pid = forkpty(&master, NULL, NULL, NULL);
  if (pid < 0) {
    JS_FreeCString(ctx, file);
    free_strv(rest, nargs);
    free(cargv);
    return throw_errno(ctx, "forkpty");
  }
  if (pid == 0) {
    execvp(file, cargv);
    _exit(127);
  }
  int id = take_pty();
  if (id < 0) {
    kill(pid, SIGKILL);
    close(master);
    JS_FreeCString(ctx, file);
    free_strv(rest, nargs);
    free(cargv);
    return JS_ThrowInternalError(ctx, "pty table full");
  }
  set_nonblock(master);
  posix_ep_add(master);
  ptys[id].master = master;
  ptys[id].pid = (int)pid;
  JS_FreeCString(ctx, file);
  free_strv(rest, nargs);
  free(cargv);
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "id", JS_NewInt32(ctx, id));
  JS_SetPropertyStr(ctx, o, "pid", JS_NewInt32(ctx, (int)pid));
  return o;
}

static JSValue posix_pty_poll(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  JSValue o = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, o, "dead", JS_NewBool(ctx, 0));
  if (id < 0 || id >= POS_MAX || !ptys[id].used) {
    JS_SetPropertyStr(ctx, o, "dead", JS_NewBool(ctx, 1));
    return o;
  }
  PosPty *p = &ptys[id];
  drain_fd(p->master, &p->acc, &p->acc_len);
  if (p->acc && p->acc_len) {
    JS_SetPropertyStr(ctx, o, "data", JS_NewStringLen(ctx, p->acc, p->acc_len));
    free(p->acc); p->acc = NULL; p->acc_len = 0;
  }
  if (!p->dead) {
    int st = 0;
    pid_t r = waitpid(p->pid, &st, WNOHANG);
    if (r == p->pid) {
      p->dead = 1;
      p->status = WIFEXITED(st) ? WEXITSTATUS(st) : 1;
    }
  }
  if (p->dead) {
    drain_fd(p->master, &p->acc, &p->acc_len);
    if (p->acc && p->acc_len) {
      JS_SetPropertyStr(ctx, o, "data", JS_NewStringLen(ctx, p->acc, p->acc_len));
      free(p->acc); p->acc = NULL; p->acc_len = 0;
    }
    JS_SetPropertyStr(ctx, o, "dead", JS_NewBool(ctx, 1));
    JS_SetPropertyStr(ctx, o, "status", JS_NewInt32(ctx, p->status));
    posix_ep_del(p->master);
    close(p->master);
    p->used = 0;
  }
  return o;
}

static JSValue posix_pty_write(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id < 0 || id >= POS_MAX || !ptys[id].used) return JS_UNDEFINED;
  size_t len = 0;
  const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
  if (s) {
    (void)write(ptys[id].master, s, len);
    JS_FreeCString(ctx, s);
  }
  return JS_UNDEFINED;
}

static JSValue posix_pty_kill(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)ctx;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id >= 0 && id < POS_MAX && ptys[id].used && !ptys[id].dead) kill(ptys[id].pid, SIGTERM);
  return JS_UNDEFINED;
}

static JSValue posix_image_meta(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  size_t len = 0;
  uint8_t *buf = JS_GetArrayBuffer(ctx, &len, argv[0]);
  if (buf == NULL) {
    if (JS_IsString(argv[0])) {
      const char *s = JS_ToCString(ctx, argv[0]);
      JS_FreeCString(ctx, s);
    }
    JSValue ab = JS_GetPropertyStr(ctx, argv[0], "buffer");
    if (!JS_IsUndefined(ab)) {
      buf = JS_GetArrayBuffer(ctx, &len, ab);
      JS_FreeValue(ctx, ab);
    }
  }
  /* Also accept Uint8Array via byteOffset. */
  if (buf == NULL) {
    JSValue bufv = argv[0];
    size_t bplen = 0, offset = 0;
    JSValue raw = JS_GetTypedArrayBuffer(ctx, bufv, &offset, &bplen, NULL);
    if (!JS_IsException(raw)) {
      size_t alen = 0;
      uint8_t *ab = JS_GetArrayBuffer(ctx, &alen, raw);
      if (ab && offset + bplen <= alen) {
        buf = ab + offset;
        len = bplen;
      }
      JS_FreeValue(ctx, raw);
    } else {
      JS_FreeValue(ctx, JS_GetException(ctx));
    }
  }
  JSValue o = JS_NewObject(ctx);
  const char *fmt = NULL;
  int w = 0, h = 0, alpha = 0;
  if (buf && len >= 24 && buf[0] == 0x89 && buf[1] == 'P' && buf[2] == 'N' && buf[3] == 'G') {
    fmt = "png";
    w = (buf[16] << 24) | (buf[17] << 16) | (buf[18] << 8) | buf[19];
    h = (buf[20] << 24) | (buf[21] << 16) | (buf[22] << 8) | buf[23];
    if (len > 25) {
      int color = buf[25];
      alpha = (color == 4 || color == 6);
    }
  } else if (buf && len >= 4 && buf[0] == 0xff && buf[1] == 0xd8) {
    fmt = "jpeg";
    size_t i = 2;
    while (i + 9 < len) {
      if (buf[i] != 0xff) break;
      uint8_t marker = buf[i + 1];
      uint16_t seglen = (uint16_t)((buf[i + 2] << 8) | buf[i + 3]);
      if (marker == 0xc0 || marker == 0xc1 || marker == 0xc2) {
        h = (buf[i + 5] << 8) | buf[i + 6];
        w = (buf[i + 7] << 8) | buf[i + 8];
        break;
      }
      i += 2 + seglen;
    }
  }
  if (fmt == NULL) {
    JS_SetPropertyStr(ctx, o, "format", JS_UNDEFINED);
    return o;
  }
  JS_SetPropertyStr(ctx, o, "format", JS_NewString(ctx, fmt));
  JS_SetPropertyStr(ctx, o, "width", JS_NewInt32(ctx, w));
  JS_SetPropertyStr(ctx, o, "height", JS_NewInt32(ctx, h));
  JS_SetPropertyStr(ctx, o, "hasAlpha", JS_NewBool(ctx, alpha));
  JS_SetPropertyStr(ctx, o, "space", JS_NewString(ctx, "srgb"));
  JS_SetPropertyStr(ctx, o, "depth", JS_NewString(ctx, "uchar"));
  JS_SetPropertyStr(ctx, o, "hasProfile", JS_NewBool(ctx, 0));
  return o;
}

static JSValue posix_watch_start(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  const char *path = JS_ToCString(ctx, argv[0]);
  if (path == NULL) return JS_EXCEPTION;
  if (inotify_fd < 0) {
    inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
    if (inotify_fd < 0) {
      JS_FreeCString(ctx, path);
      return throw_errno(ctx, "inotify_init");
    }
  }
  posix_ep_add(inotify_fd);
  int wd = inotify_add_watch(inotify_fd, path, IN_MODIFY | IN_ATTRIB | IN_CREATE | IN_DELETE | IN_MOVE | IN_DELETE_SELF | IN_CLOSE_WRITE | IN_MOVED_TO | IN_MOVED_FROM);
  if (wd < 0) {
    JSValue e = throw_errno(ctx, "watch");
    JS_FreeCString(ctx, path);
    return e;
  }
  int id = -1;
  for (int i = 0; i < POS_MAX; i++) if (!watches[i].used) { id = i; break; }
  if (id < 0) { JS_FreeCString(ctx, path); return JS_ThrowInternalError(ctx, "watch table full"); }
  watches[id].used = 1;
  watches[id].wd = wd;
  watches[id].qn = 0;
  snprintf(watches[id].path, sizeof watches[id].path, "%s", path);
  JS_FreeCString(ctx, path);
  return JS_NewInt32(ctx, id);
}

static JSValue posix_watch_poll(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  JSValue arr = JS_NewArray(ctx);
  if (id < 0 || id >= POS_MAX || !watches[id].used) return arr;
  drain_inotify();
  uint32_t k = 0;
  PosWatch *w = &watches[id];
  for (int i = 0; i < w->qn; i++) {
    JS_SetPropertyUint32(ctx, arr, k++, JS_NewString(ctx, w->q[i] == 1 ? "change" : "rename"));
  }
  w->qn = 0;
  return arr;
}

static JSValue posix_watch_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)ctx;
  int32_t id = 0;
  JS_ToInt32(ctx, &id, argv[0]);
  if (id >= 0 && id < POS_MAX && watches[id].used && inotify_fd >= 0) {
    inotify_rm_watch(inotify_fd, watches[id].wd);
    watches[id].used = 0;
    watches[id].qn = 0;
    int live = 0;
    for (int i = 0; i < POS_MAX; i++) if (watches[i].used) live++;
    if (live == 0) posix_ep_del(inotify_fd);
  }
  return JS_UNDEFINED;
}

extern bool dsh_uv_pending(void);
extern void dsh_uv_poll(void);
extern int dsh_uv_pollfd(void);
extern int dsh_uv_timeout(void);
extern void scr_loop_set_posix_timeout(int (*timeout)(void));
extern int dsh_uv_install(JSContext *ctx, JSValue host);
extern int dsh_glob_install(JSContext *ctx, JSValue host);
extern int dsh_url_install(JSContext *ctx, JSValue host);

bool scr_island_posix_pending(void) {
  if (dsh_uv_pending()) return true;
  for (int i = 0; i < POS_MAX; i++) {
    if (ptys[i].used && !ptys[i].dead) return true;
    if (watches[i].used) return true;
  }
  return false;
}

int scr_island_posix_pollfd(void) {
  return posix_armed > 0 ? posix_ep : -1;
}

void scr_island_posix_poll(void) {
  dsh_uv_poll();
  drain_inotify();
  for (int i = 0; i < POS_MAX; i++) {
    if (ptys[i].used && ptys[i].master >= 0) drain_fd(ptys[i].master, &ptys[i].acc, &ptys[i].acc_len);
  }
}

void scr_island_posix_install(JSContext *ctx, JSValue host) {
  if (dsh_uv_install(ctx, host) < 0) abort();
  if (dsh_glob_install(ctx, host) < 0) abort();
  if (dsh_url_install(ctx, host) < 0) abort();
  posix_ep_add(dsh_uv_pollfd());
  scr_loop_set_posix_timeout(dsh_uv_timeout);
  JS_SetPropertyStr(ctx, host, "exe", JS_NewCFunction(ctx, posix_exe, "exe", 0));
  JS_SetPropertyStr(ctx, host, "spawnSync", JS_NewCFunction(ctx, spawn_sync_js, "spawnSync", 4));
  JS_SetPropertyStr(ctx, host, "kill", JS_NewCFunction(ctx, posix_kill, "kill", 2));
  JS_SetPropertyStr(ctx, host, "ptySpawn", JS_NewCFunction(ctx, posix_pty_spawn, "ptySpawn", 2));
  JS_SetPropertyStr(ctx, host, "ptyPoll", JS_NewCFunction(ctx, posix_pty_poll, "ptyPoll", 1));
  JS_SetPropertyStr(ctx, host, "ptyWrite", JS_NewCFunction(ctx, posix_pty_write, "ptyWrite", 2));
  JS_SetPropertyStr(ctx, host, "ptyKill", JS_NewCFunction(ctx, posix_pty_kill, "ptyKill", 1));
  JS_SetPropertyStr(ctx, host, "sqliteOpen", JS_NewCFunction(ctx, posix_sqlite_open, "sqliteOpen", 1));
  JS_SetPropertyStr(ctx, host, "sqliteExec", JS_NewCFunction(ctx, posix_sqlite_exec, "sqliteExec", 2));
  JS_SetPropertyStr(ctx, host, "sqlitePrepare", JS_NewCFunction(ctx, posix_sqlite_prepare, "sqlitePrepare", 2));
  JS_SetPropertyStr(ctx, host, "sqliteRun", JS_NewCFunction(ctx, posix_sqlite_run, "sqliteRun", 2));
  JS_SetPropertyStr(ctx, host, "sqliteGet", JS_NewCFunction(ctx, posix_sqlite_get, "sqliteGet", 2));
  JS_SetPropertyStr(ctx, host, "sqliteAll", JS_NewCFunction(ctx, posix_sqlite_all, "sqliteAll", 2));
  JS_SetPropertyStr(ctx, host, "sqliteFinalize", JS_NewCFunction(ctx, posix_sqlite_finalize, "sqliteFinalize", 1));
  JS_SetPropertyStr(ctx, host, "sqliteClose", JS_NewCFunction(ctx, posix_sqlite_close, "sqliteClose", 1));
  JS_SetPropertyStr(ctx, host, "imageMeta", JS_NewCFunction(ctx, posix_image_meta, "imageMeta", 1));
  JS_SetPropertyStr(ctx, host, "watchStart", JS_NewCFunction(ctx, posix_watch_start, "watchStart", 1));
  JS_SetPropertyStr(ctx, host, "watchPoll", JS_NewCFunction(ctx, posix_watch_poll, "watchPoll", 1));
  JS_SetPropertyStr(ctx, host, "watchClose", JS_NewCFunction(ctx, posix_watch_close, "watchClose", 1));
}

#include "scr_runtime.h"
#include "runtime-cleanup.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define CHECK(value) do { if (!(value)) { fprintf(stderr,"scheduler assertion at %d\n",__LINE__); abort(); } } while (0)
enum { THREADS=8, FIBERS=8, TURNS=32, RENAMES=16 };
static char rename_root[PATH_MAX];
typedef struct {
  pthread_t owner;
  double store, identity;
  unsigned completed;
  unsigned renamed;
  unsigned released;
  bool rename_seen[RENAMES+1];
  char directory[PATH_MAX];
} Owner;
typedef struct { Owner *owner; unsigned index; } Work;
static _Thread_local Owner *current;
static pthread_barrier_t exception_barrier, loop_barrier, first_cleaned;
static void synchronize(pthread_barrier_t *barrier) {
  int status=pthread_barrier_wait(barrier);
  CHECK(!status || status==PTHREAD_BARRIER_SERIAL_THREAD);
}
static void check_store(Owner *owner, double expected) {
  CHECK(current==owner && pthread_equal(owner->owner,pthread_self()));
  ScrDyn *value=scr_als_get(owner->store);
  CHECK(value->kind==SCR_DYN_NUM && value->v.num==expected);
  scr_dyn_release(value);
}
static void rename_path(char out[PATH_MAX],const Owner *owner,const char *kind,unsigned index) {
  CHECK(snprintf(out,PATH_MAX,"%s/%s-%u",owner->directory,kind,index)<PATH_MAX);
}
static void renamed(ScrClosure *callback,ScrError *error) {
  CHECK(current&&pthread_equal(current->owner,pthread_self()));
  CHECK(scr_box_get_f64(callback->caps[0])==current->identity);
  unsigned index=(unsigned)scr_box_get_f64(callback->caps[1]);CHECK(index<=RENAMES&&!current->rename_seen[index]);
  if(index==RENAMES){CHECK(error&&error->code&&!strcmp(error->code->data,"ENOENT"));}
  else {
    CHECK(!error);char oldpath[PATH_MAX],newpath[PATH_MAX];rename_path(oldpath,current,"old",index);rename_path(newpath,current,"new",index);
    CHECK(access(oldpath,F_OK)==-1&&errno==ENOENT);int fd=open(newpath,O_RDONLY|O_CLOEXEC);CHECK(fd>=0);unsigned char byte;
    CHECK(read(fd,&byte,1)==1&&byte==(unsigned)current->identity);CHECK(!close(fd));
  }
  current->rename_seen[index]=true;current->renamed++;
}
static void submit_renames(Owner *owner) {
  CHECK(snprintf(owner->directory,sizeof owner->directory,"%s/owner-%.0f",rename_root,owner->identity)<sizeof owner->directory);CHECK(!mkdir(owner->directory,0700));
  for(unsigned i=0;i<=RENAMES;i++) {
    char oldpath[PATH_MAX],newpath[PATH_MAX];rename_path(oldpath,owner,"old",i);rename_path(newpath,owner,"new",i);
    if(i<RENAMES){int fd=open(oldpath,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);CHECK(fd>=0);unsigned char byte=(unsigned)owner->identity;CHECK(write(fd,&byte,1)==1);CHECK(!close(fd));}
    ScrStr *from=scr_str_new(oldpath,strlen(oldpath)),*to=scr_str_new(newpath,strlen(newpath));ScrClosure *callback=scr_closure_new((void *)renamed,2);
    callback->caps[0]=scr_box_new(SCR_BOX_F64);scr_box_set_f64(callback->caps[0],owner->identity);
    callback->caps[1]=scr_box_new(SCR_BOX_F64);scr_box_set_f64(callback->caps[1],i);
    scr_fs_rename_async(from,to,callback,renamed);scr_str_release(from);scr_str_release(to);
  }
}
typedef struct { pthread_t owner;unsigned *released;size_t references; } Capture;
static void *retain_capture(void *opaque) {
  Capture *capture=opaque;CHECK(pthread_equal(capture->owner,pthread_self()));capture->references++;return capture;
}
static void release_capture(void *opaque) {
  Capture *capture=opaque;CHECK(pthread_equal(capture->owner,pthread_self()));
  if(!--capture->references){(*capture->released)++;free(capture);}
}
static void must_not_dispatch(ScrClosure *callback,ScrError *error) { (void)callback;(void)error;CHECK(false); }
static void abandon_renames(Owner *owner) {
  for(unsigned i=0;i<RENAMES;i++) {
    char oldpath[PATH_MAX],newpath[PATH_MAX];rename_path(oldpath,owner,"new",i);rename_path(newpath,owner,"drop",i);
    ScrStr *from=scr_str_new(oldpath,strlen(oldpath)),*to=scr_str_new(newpath,strlen(newpath));
    Capture *capture=malloc(sizeof *capture);CHECK(capture);*capture=(Capture){owner->owner,&owner->released,1};
    ScrClosure *callback=scr_closure_new((void *)must_not_dispatch,1);callback->caps[0]=scr_box_new_obj(retain_capture,release_capture,NULL);scr_box_set_ref(callback->caps[0],capture);
    scr_fs_rename_async(from,to,callback,must_not_dispatch);scr_str_release(from);scr_str_release(to);
  }
}
static void run_fiber(ScrFiber *self,void *opaque) {
  Work *work=opaque; Owner *owner=work->owner;
  check_store(owner,owner->identity);
  double identity=owner->identity*100+work->index;
  ScrDyn *value=scr_dyn_new_num(identity);
  ScrAlsCtx *previous=scr_als_enter(owner->store,value); scr_dyn_release(value);
  for (unsigned turn=0;turn<TURNS;turn++) {
    CHECK(scr_on_fiber() && scr_fiber_self()==self && !scr_exc_pending());
    check_store(owner,identity);
    ScrPromise *wait=scr_promise_new();
    ScrClosure *resolve=scr_make_resolve(wait,3);
    double handle=scr_set_timeout_handle(resolve,1+work->index%3);
    if (!work->index && !turn) CHECK(handle==1);
    scr_await_void(wait); scr_promise_release(wait);
    CHECK(scr_on_fiber() && scr_fiber_self()==self && !scr_exc_pending());
    check_store(owner,identity); owner->completed++;
  }
  scr_als_restore(previous);
  scr_promise_fulfill_f64(scr_fiber_promise(self),identity);
}
static void *run_owner(void *opaque) {
  Owner owner={.owner=pthread_self(),.identity=(double)(size_t)opaque+1}; current=&owner;
  scr_init();
  char identity[32]; snprintf(identity,sizeof identity,"owner-%.0f",owner.identity);
  char *argv[]={"scheduler-fixture",identity,NULL}; scr_lib_init(2,argv);
  scr_throw_f64(owner.identity); synchronize(&exception_barrier);
  CHECK(scr_exc_pending() && scr_exc_current_cell()->f64==owner.identity);
  scr_exc_clear(); synchronize(&exception_barrier);
  CHECK(!scr_exc_pending() && !scr_on_fiber());
  ScrArr *args=scr_process_argv();
  ScrStr *last=scr_arr_get_ref(args,scr_arr_len(args)-1);
  CHECK(!strcmp(last->data,identity)); scr_str_release(last); scr_arr_release(args);
  submit_renames(&owner);
  owner.store=scr_als_new(); CHECK(owner.store==1 && !*scr_als_slot());
  ScrDyn *value=scr_dyn_new_num(owner.identity); scr_als_enter_with(owner.store,value); scr_dyn_release(value);
  Work work[FIBERS]; ScrPromise *results[FIBERS];
  for (unsigned i=0;i<FIBERS;i++) { work[i]=(Work){.owner=&owner,.index=i}; results[i]=scr_async_spawn(run_fiber,&work[i]); }
  check_store(&owner,owner.identity); synchronize(&loop_barrier);
  // Owner one finishes and destroys its pool before the other owners dispatch.
  if(owner.identity!=1)synchronize(&first_cleaned);
  CHECK(!scr_loop_run(NULL) && !scr_exc_pending() && !scr_on_fiber());
  CHECK(owner.renamed==RENAMES+1);
  CHECK(owner.completed==FIBERS*TURNS);
  for (unsigned i=0;i<FIBERS;i++) { CHECK(scr_promise_payload_f64(results[i])==owner.identity*100+i); scr_promise_release(results[i]); }
  check_store(&owner,owner.identity);
  abandon_renames(&owner);
  dsh_runtime_cleanup();
  CHECK(!*scr_als_slot() && !scr_exc_pending()&&owner.released==RENAMES); current=NULL;
  if(owner.identity==1)synchronize(&first_cleaned);
  for(unsigned i=0;i<RENAMES;i++) {
    char original[PATH_MAX],renamed[PATH_MAX];rename_path(original,&owner,"new",i);rename_path(renamed,&owner,"drop",i);
    if(unlink(original)){CHECK(errno==ENOENT);CHECK(!unlink(renamed));}
    else CHECK(access(renamed,F_OK)==-1&&errno==ENOENT);
  }
  CHECK(!rmdir(owner.directory));
  return NULL;
}
static int entries(const char *path) {
  DIR *directory=opendir(path);CHECK(directory);int count=0;struct dirent *entry;
  while((entry=readdir(directory)))if(entry->d_name[0]!='.')count++;
  CHECK(!closedir(directory));return count;
}
int main(void) {
  int descriptors=entries("/proc/self/fd"),threads_before=entries("/proc/self/task");
  const char *temporary=getenv("TMPDIR");if(!temporary)temporary="/tmp";
  CHECK(snprintf(rename_root,sizeof rename_root,"%s/dsh-native-rename-XXXXXX",temporary)<sizeof rename_root);CHECK(mkdtemp(rename_root));
  CHECK(!pthread_barrier_init(&exception_barrier,NULL,THREADS));
  CHECK(!pthread_barrier_init(&loop_barrier,NULL,THREADS)); pthread_t threads[THREADS];
  CHECK(!pthread_barrier_init(&first_cleaned,NULL,THREADS));
  for (size_t i=0;i<THREADS;i++) CHECK(!pthread_create(&threads[i],NULL,run_owner,(void *)i));
  for (size_t i=0;i<THREADS;i++) CHECK(!pthread_join(threads[i],NULL));
  CHECK(!pthread_barrier_destroy(&exception_barrier)); CHECK(!pthread_barrier_destroy(&loop_barrier));
  CHECK(!pthread_barrier_destroy(&first_cleaned));CHECK(!rmdir(rename_root));
  for(int i=0;i<100&&entries("/proc/self/task")!=threads_before;i++)CHECK(!usleep(1000));
  CHECK(entries("/proc/self/fd")==descriptors&&entries("/proc/self/task")==threads_before);
  puts("2048 real timer waits across 64 fibers on eight native threads preserved argv, exception cells and async-local stores through owner cleanup");
  puts("136 real callback renames preserved their owners; 128 abandoned captures released on their runtime threads, native threads and descriptors returned to baseline");
  return 0;
}

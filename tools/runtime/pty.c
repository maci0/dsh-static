/* Linux PTY binding; termios defaults follow node-pty 1.2.0-beta.15 (vendor/node-pty/LICENSE). */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <pty.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <uv.h>
#include "quickjs.h"
extern uv_loop_t *dsh_uv_loop(void);
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
extern void scr_island_host_enter(void),scr_island_bridge_exception(void);
extern bool scr_exc_pending(void);
typedef struct PtyChild {uv_poll_t watcher;pid_t pid;int pidfd;JSValue callback;struct PtyChild *next;} PtyChild;
static _Thread_local PtyChild *children;
static _Thread_local JSContext *context;
static _Thread_local bool stopping;
static JSValue pty_error(JSContext *ctx,int error,const char *operation){
  JSValue value=JS_NewError(ctx);if(JS_IsException(value))return value;char message[192];snprintf(message,sizeof message,"%s %s",operation,strerror(error));
  JS_SetPropertyStr(ctx,value,"message",JS_NewString(ctx,message));JS_SetPropertyStr(ctx,value,"code",JS_NewString(ctx,uv_err_name(uv_translate_sys_error(error))));JS_SetPropertyStr(ctx,value,"errno",JS_NewInt32(ctx,-error));return value;
}
static JSValue failure(JSContext *ctx,int error,const char *operation){JSValue value=pty_error(ctx,error,operation);if(JS_HasException(ctx)){JS_FreeValue(ctx,value);return JS_EXCEPTION;}return JS_Throw(ctx,value);}
static bool number(JSContext *ctx,JSValueConst value,int min,int max,int *out){if(!JS_IsNumber(value)){JS_ThrowTypeError(ctx,"PTY integer must be a number");return false;}double n;if(JS_ToFloat64(ctx,&n,value)<0)return false;if(!isfinite(n)||trunc(n)!=n||n<min||n>max){JS_ThrowRangeError(ctx,"PTY integer is outside its supported range");return false;}*out=(int)n;return true;}
static char *string(JSContext *ctx,JSValueConst value){
  if(!JS_IsString(value)){JS_ThrowTypeError(ctx,"PTY argument must be a string");return NULL;}size_t length;const char *text=JS_ToCStringLen(ctx,&length,value);if(!text)return NULL;
  char *copy=NULL;if(memchr(text,0,length))JS_ThrowTypeError(ctx,"NUL in PTY argument");else{copy=strdup(text);if(!copy)JS_ThrowOutOfMemory(ctx);}JS_FreeCString(ctx,text);return copy;
}
static void free_strings(char **values){if(values){for(char **p=values;*p;p++)free(*p);free(values);}}
static char **strings(JSContext *ctx,JSValueConst value,const char *prefix){
  if(!JS_IsArray(value)){JS_ThrowTypeError(ctx,"PTY arguments and environment must be arrays");return NULL;}
  JSValue length=JS_GetPropertyStr(ctx,value,"length");uint32_t count;int status=JS_ToUint32(ctx,&count,length);JS_FreeValue(ctx,length);if(status<0)return NULL;
  char **values=calloc((size_t)count+2,sizeof *values);if(!values){JS_ThrowOutOfMemory(ctx);return NULL;}size_t at=0;
  if(prefix){values[at++]=strdup(prefix);if(!values[0]){free(values);JS_ThrowOutOfMemory(ctx);return NULL;}}
  for(uint32_t i=0;i<count;i++){JSValue item=JS_GetPropertyUint32(ctx,value,i);values[at]=string(ctx,item);JS_FreeValue(ctx,item);if(!values[at]){free_strings(values);return NULL;}at++;}return values;
}
static void terminal_options(struct termios *t,bool utf8){
  memset(t,0,sizeof *t);t->c_iflag=ICRNL|IXON|IXANY|IMAXBEL|BRKINT|(utf8?IUTF8:0);t->c_oflag=OPOST|ONLCR;t->c_cflag=CREAD|CS8|HUPCL;t->c_lflag=ICANON|ISIG|IEXTEN|ECHO|ECHOE|ECHOK|ECHOKE|ECHOCTL;
  t->c_cc[VEOF]=4;t->c_cc[VEOL]=t->c_cc[VEOL2]=(cc_t)-1;t->c_cc[VERASE]=127;t->c_cc[VWERASE]=23;t->c_cc[VKILL]=21;t->c_cc[VREPRINT]=18;t->c_cc[VINTR]=3;t->c_cc[VQUIT]=28;t->c_cc[VSUSP]=26;t->c_cc[VSTART]=17;t->c_cc[VSTOP]=19;t->c_cc[VLNEXT]=22;t->c_cc[VDISCARD]=15;t->c_cc[VMIN]=1;t->c_cc[VTIME]=0;cfsetispeed(t,B38400);cfsetospeed(t,B38400);
}
static int descriptor(int fd){if(fd>=3){if(fcntl(fd,F_SETFD,FD_CLOEXEC)==0)return fd;int error=errno;close(fd);errno=error;return -1;}int copy=fcntl(fd,F_DUPFD_CLOEXEC,3),error=errno;close(fd);errno=error;return copy;}
static void child_fail(const char *operation,int error){
  const char *reason=error==ENOENT?"No such file or directory":error==EACCES?"Permission denied":error==ENOTDIR?"Not a directory":error==ENOEXEC?"Exec format error":error==E2BIG?"Argument list too long":"PTY child setup failed";
  (void)write(2,operation,strlen(operation));(void)write(2,": ",2);(void)write(2,reason,strlen(reason));(void)write(2,"\n",1);_exit(1);
}
static void process_closed(uv_handle_t *handle){PtyChild *child=handle->data;PtyChild **at=&children;while(*at&&*at!=child)at=&(*at)->next;if(*at)*at=child->next;close(child->pidfd);free(child);}
static void reap(uv_poll_t *watcher,int poll_status,int events){
  (void)events;PtyChild *child=watcher->data;if(poll_status<0){scr_island_host_enter();failure(context,-poll_status,"pidfd poll");scr_island_bridge_exception();return;}int status;pid_t result;do result=waitpid(child->pid,&status,WNOHANG);while(result<0&&errno==EINTR);if(!result)return;
  if(result<0){if(!stopping){scr_island_host_enter();failure(context,errno,"waitpid");scr_island_bridge_exception();}}
  else if(!stopping&&!scr_exc_pending()){
    scr_island_host_enter();JSValue args[]={JS_NewInt32(context,WIFEXITED(status)?WEXITSTATUS(status):0),JS_NewInt32(context,WIFSIGNALED(status)?WTERMSIG(status):0)};
    JSValue value=JS_Call(context,child->callback,JS_UNDEFINED,2,args);if(JS_IsException(value))scr_island_bridge_exception();JS_FreeValue(context,value);JS_FreeValue(context,args[0]);JS_FreeValue(context,args[1]);
  }
  child->pid=0;JS_FreeValue(context,child->callback);child->callback=JS_UNDEFINED;uv_close((uv_handle_t *)watcher,process_closed);
}
static JSValue fork_pty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc!=11||!JS_IsFunction(ctx,argv[10]))return JS_ThrowTypeError(ctx,"PTY fork requires eleven arguments");
  int cols,rows,uid,gid;if(!number(ctx,argv[4],1,USHRT_MAX,&cols)||!number(ctx,argv[5],1,USHRT_MAX,&rows)||!number(ctx,argv[6],-1,INT_MAX,&uid)||!number(ctx,argv[7],-1,INT_MAX,&gid))return JS_EXCEPTION;
  char *file=string(ctx,argv[0]),*cwd=NULL,**args=NULL,**env=NULL,**paths=NULL,**shell=NULL;JSValue result=JS_EXCEPTION,object=JS_UNDEFINED;PtyChild *child=NULL;int master=-1,slave=-1;
  if(!file)goto done;cwd=string(ctx,argv[3]);if(!cwd)goto done;args=strings(ctx,argv[1],file);if(!args)goto done;env=strings(ctx,argv[2],NULL);if(!env)goto done;
  size_t count=0;while(args[count])count++;shell=calloc(count+2,sizeof *shell);if(!shell){JS_ThrowOutOfMemory(ctx);goto done;}shell[0]="/bin/sh";for(size_t i=1;i<count;i++)shell[i+1]=args[i];
  const char *search="/bin:/usr/bin";for(char **p=env;*p;p++)if(!strncmp(*p,"PATH=",5))search=*p+5;
  if(strchr(file,'/')){paths=calloc(2,sizeof *paths);if(paths)paths[0]=strdup(file);}
  else{size_t n=1;for(const char *p=search;*p;p++)if(*p==':')n++;paths=calloc(n+1,sizeof *paths);const char *start=search;for(size_t i=0;paths&&i<n;i++){const char *end=strchr(start,':');size_t length=end?(size_t)(end-start):strlen(start);paths[i]=malloc(length+strlen(file)+2);if(!paths[i]){JS_ThrowOutOfMemory(ctx);break;}if(length){memcpy(paths[i],start,length);paths[i][length]='/';strcpy(paths[i]+length+1,file);}else strcpy(paths[i],file);start=end?end+1:start+length;}}
  if(JS_HasException(ctx))goto done;
  if(!paths||!paths[0]){JS_ThrowOutOfMemory(ctx);goto done;}
  child=calloc(1,sizeof *child);if(!child){JS_ThrowOutOfMemory(ctx);goto done;}child->callback=dsh_async_context_bind(ctx,argv[10]);if(JS_IsException(child->callback)){free(child);child=NULL;goto done;}
  struct termios term;terminal_options(&term,JS_ToBool(ctx,argv[8]));struct winsize size={.ws_col=(unsigned short)cols,.ws_row=(unsigned short)rows};
  if(openpty(&master,&slave,NULL,&term,&size)<0){failure(ctx,errno,"openpty");goto done;}
  master=descriptor(master);slave=descriptor(slave);if(master<0||slave<0){failure(ctx,errno,"fcntl");goto done;}
  int flags=fcntl(master,F_GETFL);if(flags<0||fcntl(master,F_SETFL,flags|O_NONBLOCK)<0){failure(ctx,errno,"fcntl");goto done;}
  char name[128];int named=ptsname_r(master,name,sizeof name);if(named){failure(ctx,named,"ptsname_r");goto done;}
  object=JS_NewObject(ctx);if(JS_IsException(object))goto done;
  if(JS_SetPropertyStr(ctx,object,"fd",JS_NewInt32(ctx,master))<0||JS_SetPropertyStr(ctx,object,"pid",JS_NewInt32(ctx,0))<0||JS_SetPropertyStr(ctx,object,"pty",JS_NewString(ctx,name))<0||JS_HasException(ctx))goto done;
  sigset_t blocked,previous;sigfillset(&blocked);int error=pthread_sigmask(SIG_SETMASK,&blocked,&previous);if(error){failure(ctx,error,"pthread_sigmask");goto done;}
  struct rlimit limit;if(getrlimit(RLIMIT_NOFILE,&limit)<0)limit.rlim_cur=65536;
  pid_t pid=fork();error=errno;
  if(!pid){
    struct sigaction reset={.sa_handler=SIG_DFL};sigemptyset(&reset.sa_mask);for(int signal=1;signal<NSIG;signal++)sigaction(signal,&reset,NULL);sigprocmask(SIG_SETMASK,&previous,NULL);
    if(setsid()<0||ioctl(slave,TIOCSCTTY,0)<0)child_fail("controlling terminal",errno);
    if(dup2(slave,0)<0||dup2(slave,1)<0||dup2(slave,2)<0)child_fail("dup2",errno);
    if(*cwd&&chdir(cwd)<0)child_fail("chdir",errno);if(gid!=-1&&setgid((gid_t)gid)<0)child_fail("setgid",errno);if(uid!=-1&&setuid((uid_t)uid)<0)child_fail("setuid",errno);
    if(syscall(SYS_close_range,3,~0U,0)<0)for(rlim_t fd=3;fd<limit.rlim_cur&&fd<=INT_MAX;fd++)close((int)fd);
    int denied=0;for(char **path=paths;*path;path++){execve(*path,args,env);int failure=errno;if(failure==ENOEXEC){shell[1]=*path;execve("/bin/sh",shell,env);child_fail("exec",errno);}if(failure==EACCES)denied=EACCES;else if(failure!=ENOENT&&failure!=ENOTDIR)child_fail("exec",failure);}child_fail("exec",denied?denied:ENOENT);
  }
  pthread_sigmask(SIG_SETMASK,&previous,NULL);close(slave);slave=-1;
  if(pid<0){failure(ctx,error,"fork");goto done;}
  if(JS_SetPropertyStr(ctx,object,"pid",JS_NewInt32(ctx,pid))<0){kill(pid,SIGKILL);while(waitpid(pid,NULL,0)<0&&errno==EINTR){}goto done;}
  child->pid=pid;child->pidfd=(int)syscall(SYS_pidfd_open,pid,0);error=child->pidfd<0?uv_translate_sys_error(errno):uv_poll_init(dsh_uv_loop(),&child->watcher,child->pidfd);
  if(error){if(child->pidfd>=0)close(child->pidfd);kill(pid,SIGKILL);while(waitpid(pid,NULL,0)<0&&errno==EINTR){}failure(ctx,-error,"pidfd_open/uv_poll_init");goto done;}
  child->watcher.data=child;child->next=children;children=child;error=uv_poll_start(&child->watcher,UV_READABLE,reap);if(error){kill(pid,SIGKILL);while(waitpid(pid,NULL,0)<0&&errno==EINTR){}child->pid=0;JS_FreeValue(ctx,child->callback);child->callback=JS_UNDEFINED;uv_close((uv_handle_t *)&child->watcher,process_closed);child=NULL;failure(ctx,-error,"pidfd poll");goto done;}
  result=object;object=JS_UNDEFINED;child=NULL;master=-1;
done:
  JS_FreeValue(ctx,object);if(slave>=0)close(slave);if(master>=0)close(master);if(child){JS_FreeValue(ctx,child->callback);free(child);}free(file);free(cwd);free_strings(args);free_strings(env);free_strings(paths);free(shell);return result;
}
static JSValue open_pty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc!=2)return JS_ThrowTypeError(ctx,"PTY open requires columns and rows");int cols,rows;if(!number(ctx,argv[0],1,USHRT_MAX,&cols)||!number(ctx,argv[1],1,USHRT_MAX,&rows))return JS_EXCEPTION;
  int master,slave;struct winsize size={.ws_col=cols,.ws_row=rows};if(openpty(&master,&slave,NULL,NULL,&size)<0)return failure(ctx,errno,"openpty");
  master=descriptor(master);slave=descriptor(slave);int error=errno;if(master>=0&&slave>=0){int a=fcntl(master,F_GETFL),b=fcntl(slave,F_GETFL);if(a>=0&&b>=0&&fcntl(master,F_SETFL,a|O_NONBLOCK)==0&&fcntl(slave,F_SETFL,b|O_NONBLOCK)==0){char name[128];int named=ptsname_r(master,name,sizeof name);if(named){close(master);close(slave);return failure(ctx,named,"ptsname_r");}JSValue value=JS_NewObject(ctx);if(JS_IsException(value)){close(master);close(slave);return value;}if(JS_SetPropertyStr(ctx,value,"master",JS_NewInt32(ctx,master))<0||JS_SetPropertyStr(ctx,value,"slave",JS_NewInt32(ctx,slave))<0||JS_SetPropertyStr(ctx,value,"pty",JS_NewString(ctx,name))<0||JS_HasException(ctx)){JS_FreeValue(ctx,value);close(master);close(slave);return JS_EXCEPTION;}return value;}error=errno;}
  if(master>=0)close(master);if(slave>=0)close(slave);return failure(ctx,error,"openpty descriptor");
}
static JSValue resize_pty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc!=5)return JS_ThrowTypeError(ctx,"PTY resize requires descriptor, columns, rows and pixel dimensions");int fd,cols,rows,width=0,height=0;if(!number(ctx,argv[0],0,INT_MAX,&fd)||!number(ctx,argv[1],1,USHRT_MAX,&cols)||!number(ctx,argv[2],1,USHRT_MAX,&rows))return JS_EXCEPTION;
  if((argc>3&&!number(ctx,argv[3],0,USHRT_MAX,&width))||(argc>4&&!number(ctx,argv[4],0,USHRT_MAX,&height)))return JS_EXCEPTION;struct winsize size={.ws_col=cols,.ws_row=rows,.ws_xpixel=width,.ws_ypixel=height};return ioctl(fd,TIOCSWINSZ,&size)<0?failure(ctx,errno,"TIOCSWINSZ"):JS_UNDEFINED;
}
static JSValue process_pty(JSContext *ctx,JSValueConst self,int argc,JSValueConst *argv){
  (void)self;if(argc!=2||!JS_IsString(argv[1]))return JS_ThrowTypeError(ctx,"PTY process requires descriptor and terminal name");int fd;if(!number(ctx,argv[0],0,INT_MAX,&fd))return JS_EXCEPTION;pid_t pid=tcgetpgrp(fd);if(pid<0)return JS_UNDEFINED;char path[64];snprintf(path,sizeof path,"/proc/%d/cmdline",pid);FILE *file=fopen(path,"r");if(!file)return JS_UNDEFINED;char *name=NULL;size_t capacity=0;ssize_t length=getdelim(&name,&capacity,0,file);fclose(file);JSValue value=length>0?JS_NewStringLen(ctx,name,(size_t)length-(name[length-1]==0)):JS_UNDEFINED;free(name);return value;
}
/* Immediate process exit must reap owned PTYs without freeing live JS frames. */
void dsh_pty_exit(void){
  for(PtyChild *child=children;child;child=child->next)if(child->pid>0){pid_t result;do result=waitpid(child->pid,NULL,WNOHANG);while(result<0&&errno==EINTR);if(result==0){if(getsid(child->pid)==child->pid)kill(-child->pid,SIGKILL);kill(child->pid,SIGKILL);while(waitpid(child->pid,NULL,0)<0&&errno==EINTR){}}child->pid=0;}
}
void dsh_pty_teardown(JSContext *ctx){
  stopping=true;dsh_pty_exit();for(PtyChild *child=children;child;child=child->next){JS_FreeValue(ctx,child->callback);child->callback=JS_UNDEFINED;if(!uv_is_closing((uv_handle_t *)&child->watcher))uv_close((uv_handle_t *)&child->watcher,process_closed);}
}
int dsh_pty_install(JSContext *ctx,JSValue host){
  context=ctx;JSValue binding=JS_NewObject(ctx);JS_SetPropertyStr(ctx,binding,"open",JS_NewCFunction(ctx,open_pty,"open",2));JS_SetPropertyStr(ctx,binding,"fork",JS_NewCFunction(ctx,fork_pty,"fork",11));JS_SetPropertyStr(ctx,binding,"resize",JS_NewCFunction(ctx,resize_pty,"resize",5));JS_SetPropertyStr(ctx,binding,"process",JS_NewCFunction(ctx,process_pty,"process",2));return JS_SetPropertyStr(ctx,host,"ptyBinding",binding);
}

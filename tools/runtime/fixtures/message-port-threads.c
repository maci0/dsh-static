#include "message-port.h"
#include <dirent.h>
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(value) do { if(!(value)) { fprintf(stderr,"native message port assertion at %d\n",__LINE__); abort(); } } while(0)
enum { READERS=4, QUEUED=16, RACING=4096 };
static atomic_size_t native_allocations;
static atomic_bool fail_allocation;
static DshMessagePort *channels[READERS][2];
static DshCloneData *shared_result;
static pthread_barrier_t readers_ready, old_attached, owner_checked, detached, reattached;
static DshMessagePort *moving[2];
static atomic_int moves;
static atomic_int close_callbacks;
static void closed_on_owner(void *opaque) {
  CHECK(pthread_equal(*(pthread_t *)opaque,pthread_self()));atomic_fetch_add(&close_callbacks,1);
}

/* These names replace allocators only in the fixture's two native objects. */
void *dsh_message_test_malloc(size_t size) {
  if(atomic_exchange(&fail_allocation,false)) return NULL;
  void *pointer=malloc(size); if(pointer) atomic_fetch_add(&native_allocations,1); return pointer;
}
void *dsh_message_test_calloc(size_t count,size_t size) {
  if(atomic_exchange(&fail_allocation,false)) return NULL;
  void *pointer=calloc(count,size); if(pointer) atomic_fetch_add(&native_allocations,1); return pointer;
}
void dsh_message_test_free(void *pointer) {
  if(pointer) { CHECK(atomic_fetch_sub(&native_allocations,1)>0); free(pointer); }
}
static void wait_for(pthread_barrier_t *barrier) {
  int error=pthread_barrier_wait(barrier); CHECK(!error||error==PTHREAD_BARRIER_SERIAL_THREAD);
}
static JSContext *context(JSRuntime **runtime) {
  *runtime=JS_NewRuntime(); CHECK(*runtime); dsh_clone_runtime_init(*runtime);
  JSContext *ctx=JS_NewContext(*runtime); CHECK(ctx); return ctx;
}
static JSValue evaluate(JSContext *ctx,const char *source) {
  JSValue result=JS_Eval(ctx,source,strlen(source),"native-port-control.js",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(result)) {
    JSValue error=JS_GetException(ctx); const char *text=JS_ToCString(ctx,error);
    fprintf(stderr,"native message port JavaScript: %s\n",text?text:"exception"); abort();
  }
  return result;
}
static DshCloneData *number(JSContext *ctx,int n) {
  DshCloneData *data=dsh_clone_write(ctx,JS_NewInt32(ctx,n)); CHECK(data); return data;
}
typedef struct {
  uv_loop_t loop;
  JSRuntime *runtime;
  JSContext *ctx;
  pthread_t owner;
  int count,index;
  bool finished;
} Reader;
static void queued_ready(DshMessagePort *port,void *opaque) {
  Reader *reader=opaque; CHECK(pthread_equal(reader->owner,pthread_self()));
  DshCloneData *data;
  while((data=dsh_message_receive(port))) {
    JSValue value=dsh_clone_read(reader->ctx,data); CHECK(!JS_IsException(value)); dsh_clone_free(data);
    JSValue sequence=JS_GetPropertyStr(reader->ctx,value,"sequence"); int32_t n;
    CHECK(!JS_ToInt32(reader->ctx,&n,sequence)); JS_FreeValue(reader->ctx,sequence); CHECK(n==reader->count++);
    JSValue global=JS_GetGlobalObject(reader->ctx); CHECK(JS_SetPropertyStr(reader->ctx,global,"message",value)>=0); JS_FreeValue(reader->ctx,global);
    JSValue checked=evaluate(reader->ctx,
      "(()=>{const m=message;if(m.self!==m||m.view.buffer!==m.shared||m.map.get(m)!==m.view)throw Error('graph identity');"
      "for(let i=0;i<1000;i++)Atomics.add(m.view,0,1);})()"); JS_FreeValue(reader->ctx,checked);
  }
  if(dsh_message_closed(port)) {
    CHECK(reader->count==QUEUED && !reader->finished);
    if(!reader->index) {
      JSValue global=JS_GetGlobalObject(reader->ctx),value=JS_GetPropertyStr(reader->ctx,global,"message");
      shared_result=dsh_clone_write(reader->ctx,value); CHECK(shared_result); JS_FreeValue(reader->ctx,value); JS_FreeValue(reader->ctx,global);
    }
    reader->finished=true; CHECK(!dsh_message_release(port));
  }
}
static void *queued_sender(void *opaque) {
  (void)opaque; JSRuntime *runtime; JSContext *ctx=context(&runtime);
  JSValue graph=evaluate(ctx,"const shared=new SharedArrayBuffer(4);const value={shared,view:new Int32Array(shared)};value.self=value;value.map=new Map([[value,value.view]]);value");
  for(int i=0;i<READERS;i++) {
    for(int n=0;n<QUEUED;n++) {
      CHECK(JS_SetPropertyStr(ctx,graph,"sequence",JS_NewInt32(ctx,n))>=0);
      DshCloneData *data=dsh_clone_write(ctx,graph); CHECK(data); CHECK(!dsh_message_post(channels[i][0],data));
    }
    CHECK(!dsh_message_release(channels[i][0])); channels[i][0]=NULL;
  }
  JS_FreeValue(ctx,graph); JS_FreeContext(ctx); JS_FreeRuntime(runtime); return NULL;
}
static void *queued_receiver(void *opaque) {
  int index=(int)(size_t)opaque; Reader reader={.index=index,.owner=pthread_self()};
  CHECK(!uv_loop_init(&reader.loop)); reader.ctx=context(&reader.runtime); wait_for(&readers_ready);
  CHECK(!dsh_message_attach(channels[index][1],&reader.loop,queued_ready,&reader));
  CHECK(dsh_message_count(channels[index][1])==QUEUED);
  CHECK(dsh_message_has_ref(channels[index][1])); CHECK(!dsh_message_ref(channels[index][1],false));
  CHECK(!dsh_message_has_ref(channels[index][1])); CHECK(!dsh_message_ref(channels[index][1],true));
  CHECK(dsh_message_attach(channels[index][1],&reader.loop,queued_ready,&reader)==EBUSY);
  CHECK(!uv_run(&reader.loop,UV_RUN_DEFAULT)); CHECK(reader.finished); CHECK(!uv_loop_close(&reader.loop));
  channels[index][1]=NULL; JS_FreeContext(reader.ctx); JS_FreeRuntime(reader.runtime); return NULL;
}
static void unexpected_ready(DshMessagePort *port,void *opaque) { (void)port; (void)opaque; CHECK(false); }
static void *original_owner(void *opaque) {
  (void)opaque; uv_loop_t loop; CHECK(!uv_loop_init(&loop));
  CHECK(!dsh_message_attach(moving[1],&loop,unexpected_ready,NULL)); wait_for(&old_attached); wait_for(&owner_checked);
  CHECK(!dsh_message_detach(moving[1])); wait_for(&detached); wait_for(&reattached);
  // The receiving thread has already attached before this old loop drains its close callback.
  CHECK(!uv_run(&loop,UV_RUN_DEFAULT)); CHECK(!uv_loop_close(&loop)); return NULL;
}
static void racing_ready(DshMessagePort *port,void *opaque) {
  Reader *reader=opaque; CHECK(pthread_equal(reader->owner,pthread_self())); DshCloneData *data;
  int turn=0;
  while(turn++<8 && (data=dsh_message_receive(port))) {
    JSValue value=dsh_clone_read(reader->ctx,data); CHECK(!JS_IsException(value)); dsh_clone_free(data);
    int32_t n; CHECK(!JS_ToInt32(reader->ctx,&n,value)); JS_FreeValue(reader->ctx,value); CHECK(n==reader->count++);
  }
  if(reader->count==RACING && dsh_message_closed(port)) {
    reader->finished=true; CHECK(!dsh_message_release(port)); return;
  }
  CHECK(!dsh_message_detach(port));
  atomic_fetch_add(&moves,1);
  CHECK(!dsh_message_attach(port,&reader->loop,racing_ready,reader));
}
static void *receiving_owner(void *opaque) {
  (void)opaque; Reader reader={.owner=pthread_self()}; CHECK(!uv_loop_init(&reader.loop)); reader.ctx=context(&reader.runtime);
  wait_for(&detached); CHECK(!dsh_message_attach(moving[1],&reader.loop,racing_ready,&reader)); wait_for(&reattached);
  CHECK(!uv_run(&reader.loop,UV_RUN_DEFAULT)); CHECK(reader.finished); CHECK(reader.count==RACING); CHECK(!uv_loop_close(&reader.loop));
  JS_FreeContext(reader.ctx); JS_FreeRuntime(reader.runtime); return NULL;
}
static int descriptors(void) {
  DIR *directory=opendir("/proc/self/fd"); CHECK(directory); int count=0; struct dirent *entry;
  while((entry=readdir(directory))) if(entry->d_name[0]!='.') count++;
  CHECK(!closedir(directory)); return count;
}
static void warm(void) {
  uv_loop_t loop; DshMessagePort *ports[2]; CHECK(!uv_loop_init(&loop)); CHECK(!dsh_message_channel(ports));
  CHECK(!dsh_message_attach(ports[0],&loop,unexpected_ready,NULL));
  pthread_t owner=pthread_self();CHECK(dsh_message_on_close(ports[0],NULL,NULL)==EINVAL);
  CHECK(!dsh_message_on_close(ports[0],closed_on_owner,&owner));
  CHECK(dsh_message_on_close(ports[0],closed_on_owner,&owner)==EALREADY);
  CHECK(!dsh_message_release(ports[0])); CHECK(!dsh_message_release(ports[1]));
  CHECK(!uv_run(&loop,UV_RUN_DEFAULT)); CHECK(!uv_loop_close(&loop)); CHECK(!atomic_load(&native_allocations));CHECK(atomic_load(&close_callbacks)==1);
}
typedef struct {
  uv_loop_t loop;
  JSRuntime *runtime;
  JSContext *ctx;
  DshMessagePort *carrier;
  int received;
} TransferReader;
static void transferred_ready(DshMessagePort *port,void *opaque) {
  TransferReader *reader=opaque;DshCloneData *data=dsh_message_receive(port);
  CHECK(data);JSValue value=dsh_clone_read(reader->ctx,data);dsh_clone_free(data);CHECK(!JS_IsException(value));
  JSValue global=JS_GetGlobalObject(reader->ctx);CHECK(JS_SetPropertyStr(reader->ctx,global,"queued",value)>=0);JS_FreeValue(reader->ctx,global);
  value=evaluate(reader->ctx,"(()=>{if(queued.self!==queued||queued.view.buffer!==queued.shared||queued.view[0]!==33||carrier.view[0]!==33)throw Error('transferred queue lost shared storage');queued.view[0]=42;})()");
  JS_FreeValue(reader->ctx,value);CHECK(dsh_message_closed(port));reader->received++;CHECK(!dsh_message_release(port));
}
static void *transfer_receiver(void *opaque) {
  TransferReader *reader=opaque;reader->ctx=context(&reader->runtime);CHECK(!uv_loop_init(&reader->loop));
  DshMessagePacket *packet=dsh_message_receive_packet(reader->carrier);CHECK(packet);CHECK(dsh_message_packet_count(packet)==2);
  DshCloneData *data=dsh_message_packet_data(packet);JSValue value=dsh_clone_read(reader->ctx,data);dsh_clone_free(data);CHECK(!JS_IsException(value));
  JSValue global=JS_GetGlobalObject(reader->ctx);CHECK(JS_SetPropertyStr(reader->ctx,global,"carrier",value)>=0);JS_FreeValue(reader->ctx,global);
  value=evaluate(reader->ctx,"carrier.view[0]=33");JS_FreeValue(reader->ctx,value);
  DshMessagePort *port=dsh_message_packet_port(packet,0);CHECK(port);CHECK(!dsh_message_packet_port(packet,0));CHECK(!dsh_message_packet_port(packet,2));
  // The packet, then the new owner, pins this queue while unrelated endpoints close.
  CHECK(!dsh_message_release(reader->carrier));CHECK(!dsh_message_attach(port,&reader->loop,transferred_ready,reader));
  dsh_message_discard(packet); // An unclaimed second transfer is closed here.
  CHECK(!uv_run(&reader->loop,UV_RUN_DEFAULT));CHECK(reader->received==1);CHECK(!uv_loop_close(&reader->loop));
  value=evaluate(reader->ctx,"carrier.view[0]");int32_t result;CHECK(!JS_ToInt32(reader->ctx,&result,value));CHECK(result==42);JS_FreeValue(reader->ctx,value);
  JS_FreeContext(reader->ctx);JS_FreeRuntime(reader->runtime);return NULL;
}
static void transferred_endpoints(void) {
  JSRuntime *runtime;JSContext *ctx=context(&runtime);DshMessagePort *carrier[2],*payload[2],*unused[2];
  CHECK(!dsh_message_channel(carrier));CHECK(!dsh_message_channel(payload));CHECK(!dsh_message_channel(unused));
  JSValue graph=evaluate(ctx,"const shared=new SharedArrayBuffer(4);const graph={shared,view:new Int32Array(shared)};graph.view[0]=17;graph.self=graph;graph");
  CHECK(!dsh_message_post(payload[0],dsh_clone_write(ctx,graph)));
  DshCloneData *data=dsh_clone_write(ctx,graph);CHECK(data);atomic_store(&fail_allocation,true);
  CHECK(!dsh_message_prepare_ports(data,2));CHECK(!dsh_message_prepare_ports(data,SIZE_MAX));
  DshMessagePacket *packet=dsh_message_prepare_ports(data,2);CHECK(packet);
  uv_loop_t old_loop;CHECK(!uv_loop_init(&old_loop));CHECK(!dsh_message_attach(payload[1],&old_loop,unexpected_ready,NULL));
  pthread_t owner=pthread_self();CHECK(!dsh_message_on_close(payload[1],closed_on_owner,&owner));
  CHECK(dsh_message_transfer(packet,0,payload[1])==EBUSY);CHECK(!dsh_message_detach(payload[1]));
  CHECK(!dsh_message_transfer(packet,0,payload[1]));CHECK(dsh_message_transfer(packet,1,payload[1])==EINVAL);
  CHECK(dsh_message_transfer(packet,0,unused[1])==EINVAL);CHECK(dsh_message_transfer(packet,2,unused[1])==EINVAL);
  CHECK(!dsh_message_transfer(packet,1,unused[1]));dsh_message_commit(carrier[0],packet);
  CHECK(!dsh_message_release(carrier[0]));CHECK(!dsh_message_release(payload[0]));
  JS_FreeValue(ctx,graph);JS_FreeContext(ctx);JS_FreeRuntime(runtime);
  TransferReader reader={.carrier=carrier[1]};pthread_t receiver;CHECK(!pthread_create(&receiver,NULL,transfer_receiver,&reader));CHECK(!pthread_join(receiver,NULL));
  CHECK(dsh_message_closed(unused[0]));CHECK(!dsh_message_release(unused[0]));
  // The old owner's close callback runs after the receiving runtime has exited.
  CHECK(!uv_run(&old_loop,UV_RUN_DEFAULT));CHECK(!uv_loop_close(&old_loop));CHECK(atomic_load(&close_callbacks)==2);
  CHECK(!atomic_load(&native_allocations));
}
enum { TRANSFER_BURST=2048 };
typedef struct {
  uv_loop_t loop;
  JSRuntime *runtime;
  JSContext *ctx;
  DshMessagePort *carrier;
  pthread_barrier_t first;
  int received;
} TransferBurst;
static void transfer_burst_ready(DshMessagePort *port,void *opaque) {
  TransferBurst *reader=opaque;DshMessagePacket *packet;
  while((packet=dsh_message_receive_packet(port))) {
    DshMessagePort *child=dsh_message_packet_port(packet,0);CHECK(child);CHECK(dsh_message_closed(child));
    DshCloneData *data=dsh_message_packet_data(packet),*queued=dsh_message_receive(child);CHECK(queued);
    JSValue a=dsh_clone_read(reader->ctx,data),b=dsh_clone_read(reader->ctx,queued);int32_t first,second;
    CHECK(!JS_ToInt32(reader->ctx,&first,a));CHECK(!JS_ToInt32(reader->ctx,&second,b));CHECK(first==reader->received&&second==first);
    JS_FreeValue(reader->ctx,a);JS_FreeValue(reader->ctx,b);dsh_clone_free(data);dsh_clone_free(queued);
    CHECK(!dsh_message_release(child));dsh_message_discard(packet);
    if(++reader->received==1)wait_for(&reader->first);
  }
  if(dsh_message_closed(port)){CHECK(reader->received==TRANSFER_BURST);CHECK(!dsh_message_release(port));}
}
static void *transfer_burst_receiver(void *opaque) {
  TransferBurst *reader=opaque;reader->ctx=context(&reader->runtime);CHECK(!uv_loop_init(&reader->loop));
  CHECK(!dsh_message_attach(reader->carrier,&reader->loop,transfer_burst_ready,reader));
  CHECK(!uv_run(&reader->loop,UV_RUN_DEFAULT));CHECK(reader->received==TRANSFER_BURST);CHECK(!uv_loop_close(&reader->loop));
  JS_FreeContext(reader->ctx);JS_FreeRuntime(reader->runtime);return NULL;
}
static void transfer_burst(JSContext *ctx) {
  DshMessagePort *carrier[2];CHECK(!dsh_message_channel(carrier));TransferBurst reader={.carrier=carrier[1]};
  CHECK(!pthread_barrier_init(&reader.first,NULL,2));pthread_t receiver;CHECK(!pthread_create(&receiver,NULL,transfer_burst_receiver,&reader));
  for(int i=0;i<TRANSFER_BURST;i++) {
    DshMessagePort *child[2];CHECK(!dsh_message_channel(child));CHECK(!dsh_message_post(child[0],number(ctx,i)));CHECK(!dsh_message_release(child[0]));
    DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,i),1);CHECK(packet);CHECK(!dsh_message_transfer(packet,0,child[1]));
    dsh_message_commit(carrier[0],packet);if(!i)wait_for(&reader.first);
  }
  CHECK(!dsh_message_release(carrier[0]));CHECK(!pthread_join(receiver,NULL));CHECK(!pthread_barrier_destroy(&reader.first));
  CHECK(!atomic_load(&native_allocations));
}
static void transferred_graphs(JSContext *ctx) {
  enum { DEPTH=2048 };DshMessagePort *links[DEPTH][2];
  for(int i=0;i<DEPTH;i++)CHECK(!dsh_message_channel(links[i]));
  // A rooted queue chain remains usable even when its peer owners all close.
  for(int i=1;i<DEPTH;i++) {
    DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,i),1);CHECK(packet);
    CHECK(!dsh_message_transfer(packet,0,links[i][1]));dsh_message_commit(links[i-1][0],packet);
  }
  for(int i=0;i<DEPTH;i++)CHECK(!dsh_message_release(links[i][0]));
  DshMessagePort *current=links[0][1];
  for(int i=1;i<DEPTH;i++) {
    DshMessagePacket *packet=dsh_message_receive_packet(current);CHECK(packet);CHECK(!dsh_message_release(current));
    DshCloneData *data=dsh_message_packet_data(packet);JSValue value=dsh_clone_read(ctx,data);dsh_clone_free(data);int32_t n;
    CHECK(!JS_ToInt32(ctx,&n,value));CHECK(n==i);JS_FreeValue(ctx,value);
    current=dsh_message_packet_port(packet,0);CHECK(current);dsh_message_discard(packet);
  }
  CHECK(!dsh_message_release(current));CHECK(!atomic_load(&native_allocations));
  // Closing the last external root collects an entire unread chain iteratively.
  for(int i=0;i<DEPTH;i++)CHECK(!dsh_message_channel(links[i]));
  for(int i=1;i<DEPTH;i++) {
    DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,i),1);CHECK(packet);
    CHECK(!dsh_message_transfer(packet,0,links[i][1]));dsh_message_commit(links[i-1][0],packet);
  }
  CHECK(!dsh_message_release(links[0][1]));
  for(int i=0;i<DEPTH;i++){CHECK(dsh_message_closed(links[i][0]));CHECK(!dsh_message_release(links[i][0]));}
  CHECK(!atomic_load(&native_allocations));
  // No external receiving endpoint can reach this ring once its last end moves.
  for(int i=0;i<DEPTH;i++)CHECK(!dsh_message_channel(links[i]));
  for(int i=0;i<DEPTH;i++) {
    DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,i),1);CHECK(packet);
    CHECK(!dsh_message_transfer(packet,0,links[i][1]));dsh_message_commit(links[(i+1)%DEPTH][0],packet);
  }
  for(int i=0;i<DEPTH;i++){CHECK(dsh_message_closed(links[i][0]));CHECK(!dsh_message_release(links[i][0]));}
  CHECK(!atomic_load(&native_allocations));
  // Dropped or abandoned packets close their transfers and any nested queues.
  for(int mode=0;mode<3;mode++) {
    DshMessagePort *target[2],*sent[2];CHECK(!dsh_message_channel(target));CHECK(!dsh_message_channel(sent));
    DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,42),1);CHECK(packet);CHECK(!dsh_message_transfer(packet,0,sent[1]));
    if(mode==0)dsh_message_discard(packet);
    else if(mode==1){dsh_message_shutdown(target[1]);dsh_message_commit(target[0],packet);}
    else {dsh_message_commit(target[0],packet);DshCloneData *data=dsh_message_receive(target[1]);CHECK(data);dsh_clone_free(data);}
    CHECK(dsh_message_closed(sent[0]));CHECK(!dsh_message_release(sent[0]));CHECK(!dsh_message_release(target[0]));CHECK(!dsh_message_release(target[1]));
  }
  DshMessagePort *self[2];CHECK(!dsh_message_channel(self));
  DshMessagePacket *packet=dsh_message_prepare_ports(number(ctx,42),1);CHECK(packet);CHECK(!dsh_message_transfer(packet,0,self[1]));
  dsh_message_commit(self[0],packet);CHECK(dsh_message_closed(self[0]));CHECK(!dsh_message_release(self[0]));
  CHECK(!atomic_load(&native_allocations));
}
int main(void) {
  warm(); int before=descriptors();transferred_endpoints();CHECK(descriptors()==before);CHECK(!pthread_barrier_init(&readers_ready,NULL,READERS));
  for(int i=0;i<READERS;i++) CHECK(!dsh_message_channel(channels[i]));
  pthread_t sender,readers[READERS]; CHECK(!pthread_create(&sender,NULL,queued_sender,NULL)); CHECK(!pthread_join(sender,NULL));
  for(size_t i=0;i<READERS;i++) CHECK(!pthread_create(&readers[i],NULL,queued_receiver,(void *)i));
  for(int i=0;i<READERS;i++) CHECK(!pthread_join(readers[i],NULL)); CHECK(!pthread_barrier_destroy(&readers_ready));
  JSRuntime *runtime; JSContext *ctx=context(&runtime); JSValue result=dsh_clone_read(ctx,shared_result); CHECK(!JS_IsException(result)); dsh_clone_free(shared_result);
  JSValue global=JS_GetGlobalObject(ctx); CHECK(JS_SetPropertyStr(ctx,global,"result",result)>=0); JS_FreeValue(ctx,global);
  JSValue checked=evaluate(ctx,"Atomics.load(result.view,0)"); int32_t total; CHECK(!JS_ToInt32(ctx,&total,checked)); CHECK(total==READERS*QUEUED*1000); JS_FreeValue(ctx,checked);
  CHECK(!dsh_message_channel(moving));
  // Allocation failures leave both the packet and endpoint owned by their caller.
  DshCloneData *preserved=number(ctx,42); atomic_store(&fail_allocation,true);
  CHECK(dsh_message_post(moving[0],preserved)==ENOMEM);
  checked=dsh_clone_read(ctx,preserved); CHECK(!JS_IsException(checked));
  int32_t kept; CHECK(!JS_ToInt32(ctx,&kept,checked)); CHECK(kept==42); JS_FreeValue(ctx,checked); dsh_clone_free(preserved);
  CHECK(dsh_message_post(moving[0],NULL)==EINVAL);
  uv_loop_t failed_loop; CHECK(!uv_loop_init(&failed_loop)); atomic_store(&fail_allocation,true);
  CHECK(dsh_message_attach(moving[1],&failed_loop,unexpected_ready,NULL)==ENOMEM);
  CHECK(!uv_loop_close(&failed_loop));
  DshMessagePort *missing[2]={0}; atomic_store(&fail_allocation,true);
  CHECK(dsh_message_channel(missing)==ENOMEM); CHECK(!missing[0]&&!missing[1]);
  CHECK(!pthread_barrier_init(&old_attached,NULL,2)); CHECK(!pthread_barrier_init(&owner_checked,NULL,2));
  CHECK(!pthread_barrier_init(&detached,NULL,2)); CHECK(!pthread_barrier_init(&reattached,NULL,2));
  pthread_t first,second; CHECK(!pthread_create(&first,NULL,original_owner,NULL)); CHECK(!pthread_create(&second,NULL,receiving_owner,NULL));
  wait_for(&old_attached); CHECK(dsh_message_detach(moving[1])==EPERM); CHECK(dsh_message_ref(moving[1],false)==EPERM); CHECK(dsh_message_release(moving[1])==EPERM);CHECK(dsh_message_on_close(moving[1],closed_on_owner,NULL)==EPERM); wait_for(&owner_checked);
  for(int n=0;n<RACING;n++) CHECK(!dsh_message_post(moving[0],number(ctx,n)));
  dsh_message_shutdown(moving[0]); CHECK(!dsh_message_post(moving[0],number(ctx,-1))); CHECK(!dsh_message_release(moving[0]));
  CHECK(!pthread_join(first,NULL)); CHECK(!pthread_join(second,NULL)); CHECK(atomic_load(&moves)>0);
  CHECK(!pthread_barrier_destroy(&old_attached)); CHECK(!pthread_barrier_destroy(&owner_checked)); CHECK(!pthread_barrier_destroy(&detached)); CHECK(!pthread_barrier_destroy(&reattached));
  // Unread packets are disposed with their endpoint, including shared storage retained past engine shutdown.
  DshMessagePort *unread[2]; CHECK(!dsh_message_channel(unread));
  global=JS_GetGlobalObject(ctx); JSValue retained=JS_GetPropertyStr(ctx,global,"result"); JS_FreeValue(ctx,global);
  for(int i=0;i<64;i++) { DshCloneData *data=dsh_clone_write(ctx,retained); CHECK(data); CHECK(!dsh_message_post(unread[0],data)); }
  JS_FreeValue(ctx,retained);
  JS_FreeContext(ctx); JS_FreeRuntime(runtime); CHECK(!dsh_message_release(unread[0])); CHECK(!dsh_message_release(unread[1]));
  ctx=context(&runtime);transfer_burst(ctx);transferred_graphs(ctx);JS_FreeContext(ctx);JS_FreeRuntime(runtime);
  CHECK(!atomic_load(&native_allocations)); CHECK(descriptors()==before);
  printf("4160 FIFO messages crossed native runtime owners; 64000 shared increments, 2048 concurrent endpoint transfers, transferred endpoint queues, 2048-port chains/rings, close races and native allocation/descriptor cleanup passed\n");
  return 0;
}

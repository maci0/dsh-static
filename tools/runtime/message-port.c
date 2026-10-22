#include "message-port.h"
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct Channel Channel;
typedef struct Watcher Watcher;
typedef struct DshMessagePacket Packet;
typedef enum { EXTERNAL, PREPARED, QUEUED, DEAD } Ownership;
struct DshMessagePacket {
  DshCloneData *data;
  Packet *next;
  size_t count;
  DshMessagePort *ports[];
};
struct DshMessagePort {
  Channel *channel;
  DshMessagePort *peer, *mark_next;
  Packet *head, *tail;
  size_t count;
  Watcher *watcher;
  Ownership ownership;
  bool closed, peer_closed, marked;
};
struct Channel {
  Channel *next, *previous;
  unsigned references;
  DshMessagePort ends[2];
};
struct Watcher {
  uv_async_t async;
  pthread_t owner;
  DshMessagePort *port;
  DshMessageReady *ready;
  void *opaque;
  DshMessageClosed *closed;
  void *closed_opaque;
};

/* One native graph lock also orders transfers across otherwise unrelated
 * channels. The registry contains no JS values and never calls the engine. */
static pthread_mutex_t mutex=PTHREAD_MUTEX_INITIALIZER;
static Channel *channels;
static size_t queued_endpoints;
static void lock(void) { if(pthread_mutex_lock(&mutex)) abort(); }
static void unlock(void) { if(pthread_mutex_unlock(&mutex)) abort(); }
static void release(Channel *channel,unsigned count) {
  if(channel->references<count)abort();
  if((channel->references-=count)==0) {
    if(channel->previous)channel->previous->next=channel->next;else channels=channel->next;
    if(channel->next)channel->next->previous=channel->previous;
    free(channel);
  }
}
static void free_packets(Packet *packet) {
  while(packet) { Packet *next=packet->next; dsh_clone_free(packet->data); free(packet); packet=next; }
}
/* The lock protects the notifier until uv_async_send returns; detach removes
 * it under the same lock before its owning loop closes the native handle. */
static void notify(DshMessagePort *port) {
  if(port->watcher && uv_async_send(&port->watcher->async)) abort();
}
static void shutdown_port(DshMessagePort *port,Packet **garbage) {
  if(port->tail) { port->tail->next=*garbage;*garbage=port->head; }
  port->head=port->tail=NULL;port->count=0;
  if(!port->closed) {
    port->closed=true;port->peer->peer_closed=true;
    notify(port);notify(port->peer);
  }
}
/* Watchers retain physical storage, not endpoint ownership. Only externally
 * held or prepared endpoints root queued transfers. This also collects rings
 * of ports posted into each other's queues without recursive destruction. */
static void collect(Packet **garbage) {
  if(!queued_endpoints)return;
  DshMessagePort *work=NULL;
  for(Channel *channel=channels;channel;channel=channel->next)for(int i=0;i<2;i++) {
    DshMessagePort *port=&channel->ends[i];
    port->marked=port->ownership==EXTERNAL||port->ownership==PREPARED;
    if(port->marked){port->mark_next=work;work=port;}
  }
  while(work) {
    DshMessagePort *port=work;work=port->mark_next;
    for(Packet *packet=port->head;packet;packet=packet->next)for(size_t i=0;i<packet->count;i++) {
      DshMessagePort *child=packet->ports[i];
      if(child&&!child->marked){child->marked=true;child->mark_next=work;work=child;}
    }
  }
  for(Channel *channel=channels,*next;channel;channel=next) {
    next=channel->next;unsigned removed=0;
    for(int i=0;i<2;i++) {
      DshMessagePort *port=&channel->ends[i];
      if(port->ownership==QUEUED&&!port->marked) {
        port->ownership=DEAD;queued_endpoints--;removed++;
        shutdown_port(port,garbage);
      }
    }
    if(removed)release(channel,removed);
  }
}
static void unroot_packet(Packet *packet) {
  for(size_t i=0;i<packet->count;i++)if(packet->ports[i]) {
    DshMessagePort *port=packet->ports[i];
    if(port->ownership!=PREPARED)abort();
    port->ownership=QUEUED;queued_endpoints++;
  }
}
static void watcher_closed(uv_handle_t *handle) {
  Watcher *watcher=handle->data;
  DshMessageClosed *closed=watcher->closed;void *opaque=watcher->closed_opaque;
  lock();release(watcher->port->channel,1);unlock();free(watcher);
  if(closed)closed(opaque);
}
static void ready(uv_async_t *handle) {
  Watcher *watcher=handle->data;
  if(!pthread_equal(watcher->owner,pthread_self())) abort();
  watcher->ready(watcher->port,watcher->opaque);
}
int dsh_message_channel(DshMessagePort *ports[2]) {
  Channel *channel=calloc(1,sizeof *channel);
  if(!channel)return ENOMEM;
  channel->references=2;
  for(int i=0;i<2;i++) {
    channel->ends[i].channel=channel;
    channel->ends[i].peer=&channel->ends[1-i];
    ports[i]=&channel->ends[i];
  }
  lock();channel->next=channels;if(channels)channels->previous=channel;channels=channel;unlock();
  return 0;
}
int dsh_message_attach(DshMessagePort *port,uv_loop_t *loop,DshMessageReady *callback,void *opaque) {
  if(!callback)return EINVAL;
  Watcher *watcher=calloc(1,sizeof *watcher);
  if(!watcher)return ENOMEM;
  watcher->owner=pthread_self();watcher->port=port;watcher->ready=callback;watcher->opaque=opaque;
  lock();port->channel->references++;unlock();
  int error=uv_async_init(loop,&watcher->async,ready);
  if(error) {lock();release(port->channel,1);unlock();free(watcher);return -error;}
  watcher->async.data=watcher;
  lock();
  if(port->watcher||port->ownership!=EXTERNAL) {
    unlock();uv_close((uv_handle_t *)&watcher->async,watcher_closed);return EBUSY;
  }
  port->watcher=watcher;
  if(port->head||port->closed||port->peer_closed)notify(port);
  unlock();return 0;
}
int dsh_message_detach(DshMessagePort *port) {
  lock();Watcher *watcher=port->watcher;
  if(watcher&&!pthread_equal(watcher->owner,pthread_self())) {unlock();return EPERM;}
  port->watcher=NULL;unlock();
  if(watcher)uv_close((uv_handle_t *)&watcher->async,watcher_closed);
  return 0;
}
int dsh_message_on_close(DshMessagePort *port,DshMessageClosed *callback,void *opaque) {
  if(!callback)return EINVAL;
  lock();Watcher *watcher=port->watcher;
  int error=!watcher?EINVAL:!pthread_equal(watcher->owner,pthread_self())?EPERM:watcher->closed?EALREADY:0;
  if(!error){watcher->closed=callback;watcher->closed_opaque=opaque;}
  unlock();return error;
}
int dsh_message_ref(DshMessagePort *port,bool referenced) {
  lock();Watcher *watcher=port->watcher;
  if(watcher&&!pthread_equal(watcher->owner,pthread_self())) {unlock();return EPERM;}
  if(watcher) {
    if(referenced)uv_ref((uv_handle_t *)&watcher->async);else uv_unref((uv_handle_t *)&watcher->async);
  }
  unlock();return 0;
}
bool dsh_message_has_ref(DshMessagePort *port) {
  lock();Watcher *watcher=port->watcher;
  bool referenced=watcher&&uv_has_ref((uv_handle_t *)&watcher->async);
  unlock();return referenced;
}
void dsh_message_wake(DshMessagePort *port) {lock();notify(port);unlock();}
int dsh_message_post(DshMessagePort *port,DshCloneData *data) {
  if(!data)return EINVAL;
  Packet *packet=dsh_message_prepare(data);
  if(!packet)return ENOMEM;
  dsh_message_commit(port,packet);return 0;
}
DshMessagePacket *dsh_message_prepare(DshCloneData *data) {return dsh_message_prepare_ports(data,0);}
DshMessagePacket *dsh_message_prepare_ports(DshCloneData *data,size_t count) {
  if(count>(SIZE_MAX-sizeof(Packet))/sizeof(DshMessagePort *))return NULL;
  Packet *packet=calloc(1,sizeof *packet+count*sizeof(DshMessagePort *));
  if(packet){packet->data=data;packet->count=count;}
  return packet;
}
int dsh_message_transfer(DshMessagePacket *packet,size_t index,DshMessagePort *port) {
  if(index>=packet->count||packet->ports[index]||!port)return EINVAL;
  lock();
  int error=port->watcher?EBUSY:port->ownership!=EXTERNAL||port->closed?EINVAL:0;
  if(!error){port->ownership=PREPARED;packet->ports[index]=port;}
  unlock();return error;
}
void dsh_message_discard(DshMessagePacket *packet) {
  if(!packet)return;
  lock();unroot_packet(packet);Packet *garbage=packet;if(packet->count)collect(&garbage);unlock();free_packets(garbage);
}
void dsh_message_commit(DshMessagePort *port,DshMessagePacket *packet) {
  Packet *garbage=NULL;lock();unroot_packet(packet);
  if(!port||port->closed||port->peer_closed||port->peer->closed)garbage=packet;
  else {
    DshMessagePort *peer=port->peer;
    if(peer->tail)peer->tail->next=packet;else peer->head=packet;
    peer->tail=packet;peer->count++;notify(peer);
  }
  if(packet->count)collect(&garbage);unlock();free_packets(garbage);
}
DshMessagePacket *dsh_message_receive_packet(DshMessagePort *port) {
  lock();Packet *packet=port->head;
  if(packet) {
    port->head=packet->next;port->count--;if(!port->head)port->tail=NULL;packet->next=NULL;
    for(size_t i=0;i<packet->count;i++)if(packet->ports[i]) {
      if(packet->ports[i]->ownership!=QUEUED)abort();
      packet->ports[i]->ownership=PREPARED;queued_endpoints--;
    }
  }
  unlock();return packet;
}
size_t dsh_message_packet_count(const DshMessagePacket *packet) {return packet->count;}
DshMessagePort *dsh_message_packet_port(DshMessagePacket *packet,size_t index) {
  if(index>=packet->count)return NULL;
  lock();DshMessagePort *port=packet->ports[index];
  if(port){if(port->ownership!=PREPARED)abort();port->ownership=EXTERNAL;packet->ports[index]=NULL;}
  unlock();return port;
}
DshCloneData *dsh_message_packet_data(DshMessagePacket *packet) {
  DshCloneData *data=packet->data;packet->data=NULL;return data;
}
DshCloneData *dsh_message_receive(DshMessagePort *port) {
  Packet *packet=dsh_message_receive_packet(port);if(!packet)return NULL;
  DshCloneData *data=dsh_message_packet_data(packet);dsh_message_discard(packet);return data;
}
bool dsh_message_closed(DshMessagePort *port) {
  lock();bool closed=port->closed||port->peer_closed;unlock();return closed;
}
bool dsh_message_pending(DshMessagePort *port) {
  lock();bool pending=port->head!=NULL;unlock();return pending;
}
size_t dsh_message_count(DshMessagePort *port) {lock();size_t count=port->count;unlock();return count;}
void dsh_message_shutdown(DshMessagePort *port) {
  Packet *garbage=NULL;lock();shutdown_port(port,&garbage);collect(&garbage);unlock();free_packets(garbage);
}
int dsh_message_release(DshMessagePort *port) {
  int error=dsh_message_detach(port);if(error)return error;
  Packet *garbage=NULL;lock();
  if(port->ownership!=EXTERNAL){unlock();return EINVAL;}
  port->ownership=DEAD;shutdown_port(port,&garbage);release(port->channel,1);collect(&garbage);
  unlock();free_packets(garbage);return 0;
}

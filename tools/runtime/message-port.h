#ifndef DSH_MESSAGE_PORT_H
#define DSH_MESSAGE_PORT_H
#include "clone-data.h"
#include <stdbool.h>
#include <uv.h>

typedef struct DshMessagePort DshMessagePort;
typedef struct DshMessagePacket DshMessagePacket;
typedef void DshMessageReady(DshMessagePort *, void *);
typedef void DshMessageClosed(void *);

/* Internal endpoints, each with one caller-owned reference. An endpoint may
 * move to another owning thread only after detach; queued data moves with it.
 * Callbacks and uv ref/detach operations run on the attached loop's thread.
 * No JavaScript value or callback crosses to another runtime. */
int dsh_message_channel(DshMessagePort *ports[2]);
int dsh_message_attach(DshMessagePort *, uv_loop_t *, DshMessageReady *, void *);
int dsh_message_detach(DshMessagePort *);
/* Register once on the loop owner; opaque remains caller-owned until the
 * actual uv close callback. Detach preserves the endpoint and queued data. */
int dsh_message_on_close(DshMessagePort *, DshMessageClosed *, void *);
int dsh_message_ref(DshMessagePort *, bool referenced);
void dsh_message_wake(DshMessagePort *);
bool dsh_message_has_ref(DshMessagePort *);

/* post takes data ownership on success, including a closed-peer drop.
 * Queue order is FIFO. */
int dsh_message_post(DshMessagePort *, DshCloneData *);
/* Prepare before detaching JS buffers; commit then performs no allocation. */
DshMessagePacket *dsh_message_prepare(DshCloneData *);
/* A prepared packet roots its endpoints until commit. Transfer consumes the
 * caller's detached endpoint on success; failure preserves caller ownership.
 * Queued packets own endpoints, including their incoming queues. */
DshMessagePacket *dsh_message_prepare_ports(DshCloneData *, size_t count);
int dsh_message_transfer(DshMessagePacket *, size_t index, DshMessagePort *);
void dsh_message_commit(DshMessagePort *, DshMessagePacket *);
void dsh_message_discard(DshMessagePacket *);
/* Receive pins transferred endpoints before releasing the queue lock. Taking
 * a slot consumes its packet ownership; discard closes all untaken slots. */
DshMessagePacket *dsh_message_receive_packet(DshMessagePort *);
size_t dsh_message_packet_count(const DshMessagePacket *);
DshMessagePort *dsh_message_packet_port(DshMessagePacket *, size_t index);
DshCloneData *dsh_message_packet_data(DshMessagePacket *); /* consumes packet's data */
/* Convenience receive discards any transferred endpoints. */
DshCloneData *dsh_message_receive(DshMessagePort *);
bool dsh_message_closed(DshMessagePort *);
bool dsh_message_pending(DshMessagePort *);
size_t dsh_message_count(DshMessagePort *);
/* Shutdown discards this endpoint's incoming queue; the peer retains messages
 * already sent and observes closure after draining. Release also detaches and
 * consumes the caller's endpoint reference; never access that endpoint again. */
void dsh_message_shutdown(DshMessagePort *);
int dsh_message_release(DshMessagePort *);
/* Owning-runtime binding entry; consumes an external endpoint and returns its
 * native resource for that runtime's private MessagePort facade. */
JSValue dsh_ports_adopt(JSContext *, DshMessagePort *);
#endif

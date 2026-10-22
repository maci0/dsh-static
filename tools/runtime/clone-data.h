#ifndef DSH_CLONE_DATA_H
#define DSH_CLONE_DATA_H
#include "quickjs.h"

typedef struct DshCloneData DshCloneData;
void dsh_clone_runtime_init(JSRuntime *runtime);
int dsh_clone_install(JSContext *ctx, JSValue host);

/* Internal, trusted serializer output only. Packets own native bytes and SAB
 * references, survive their source runtime, and may be freed on any thread.
 * Serialize/read values only on their respective runtime's owning thread. */
DshCloneData *dsh_clone_write(JSContext *ctx, JSValueConst value);
JSValue dsh_clone_read(JSContext *ctx, const DshCloneData *data);
void dsh_clone_free(DshCloneData *data);
#endif

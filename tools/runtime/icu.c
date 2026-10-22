/* Converter behavior follows Node 26.12.0 node_i18n.cc; see vendor/node/LICENSE. */
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <unicode/ucnv.h>
#include <unicode/ucnv_err.h>
#include <unicode/udata.h>
#include "quickjs.h"

typedef struct {
  UConverter *converter;
  char *encoding;
  bool unicode;
  bool ignore_bom;
  bool bom_seen;
} DshDecoder;

static _Thread_local JSClassID decoder_class;
extern const char U_ICUDATA_ENTRY_POINT[];
static pthread_once_t data_once = PTHREAD_ONCE_INIT;
static UErrorCode data_status = U_ZERO_ERROR;
static void initialize_icu_data(void) {
  udata_setCommonData(U_ICUDATA_ENTRY_POINT, &data_status);
  if (U_SUCCESS(data_status)) udata_setFileAccess(UDATA_NO_FILES, &data_status);
}

static void decoder_free(JSRuntime *runtime, JSValue value) {
  DshDecoder *decoder = JS_GetOpaque(value, decoder_class);
  if (!decoder) return;
  ucnv_close(decoder->converter);
  free(decoder->encoding);
  js_free_rt(runtime, decoder);
}

static JSValue encoding_error(JSContext *ctx, const char *encoding, bool unsupported) {
  if (unsupported) JS_ThrowRangeError(ctx, "The \"%s\" encoding is not supported", encoding);
  else JS_ThrowTypeError(ctx, "The encoded data was not valid for encoding %s", encoding);
  JSValue error = JS_GetException(ctx);
  if (JS_SetPropertyStr(ctx, error, "code", JS_NewString(ctx,
      unsupported ? "ERR_ENCODING_NOT_SUPPORTED" : "ERR_ENCODING_INVALID_ENCODED_DATA")) < 0) {
    JS_FreeValue(ctx, error);
    return JS_EXCEPTION;
  }
  return JS_Throw(ctx, error);
}

static JSValue decoder_create(JSContext *ctx, JSValueConst this_value, int argc, JSValueConst *argv) {
  (void)this_value;
  (void)argc;
  size_t length;
  const char *encoding = JS_ToCStringLen(ctx, &length, argv[0]);
  if (!encoding) return JS_EXCEPTION;
  if (memchr(encoding, 0, length)) {
    JS_FreeCString(ctx, encoding);
    return JS_ThrowTypeError(ctx, "NUL in text encoding");
  }
  UErrorCode status = U_ZERO_ERROR;
  /* WHATWG GBK decoding shares the GB18030 converter. */
  UConverter *converter = ucnv_open(strcmp(encoding, "gbk") == 0 ? "gb18030" : encoding, &status);
  if (U_FAILURE(status)) {
    JSValue error = encoding_error(ctx, encoding, true);
    JS_FreeCString(ctx, encoding);
    return error;
  }
  char replacement[8];
  int8_t replacement_size = ucnv_getMinCharSize(converter);
  if (replacement_size < 1 || replacement_size > (int8_t)sizeof replacement) {
    ucnv_close(converter);
    JS_FreeCString(ctx, encoding);
    return JS_ThrowInternalError(ctx, "Invalid ICU character size");
  }
  memset(replacement, '?', (size_t)replacement_size);
  ucnv_setSubstChars(converter, replacement, replacement_size, &status);
  if (U_FAILURE(status)) {
    ucnv_close(converter);
    JS_FreeCString(ctx, encoding);
    return JS_ThrowInternalError(ctx, "Cannot configure ICU replacement");
  }
  if (JS_ToBool(ctx, argv[1])) {
    status = U_ZERO_ERROR;
    ucnv_setToUCallBack(converter, UCNV_TO_U_CALLBACK_STOP, NULL, NULL, NULL, &status);
    if (U_FAILURE(status)) {
      ucnv_close(converter);
      JS_FreeCString(ctx, encoding);
      return JS_ThrowInternalError(ctx, "Cannot configure ICU decoder");
    }
  }
  DshDecoder *decoder = js_mallocz(ctx, sizeof *decoder);
  if (!decoder) { ucnv_close(converter); JS_FreeCString(ctx, encoding); return JS_EXCEPTION; }
  decoder->converter = converter;
  decoder->encoding = strdup(encoding);
  decoder->unicode = strcmp(encoding, "utf-16le") == 0 || strcmp(encoding, "utf-16be") == 0;
  decoder->ignore_bom = JS_ToBool(ctx, argv[2]) > 0;
  JS_FreeCString(ctx, encoding);
  if (!decoder->encoding) { ucnv_close(converter); js_free(ctx, decoder); return JS_ThrowOutOfMemory(ctx); }
  JSValue object = JS_NewObjectClass(ctx, decoder_class);
  if (JS_IsException(object)) {
    ucnv_close(converter);
    free(decoder->encoding);
    js_free(ctx, decoder);
    return object;
  }
  JS_SetOpaque(object, decoder);
  return object;
}

static JSValue decoder_decode(JSContext *ctx, JSValueConst this_value, int argc, JSValueConst *argv) {
  (void)this_value;
  (void)argc;
  DshDecoder *decoder = JS_GetOpaque2(ctx, argv[0], decoder_class);
  if (!decoder) return JS_EXCEPTION;
  size_t length;
  uint8_t *bytes = JS_GetUint8Array(ctx, &length, argv[1]);
  if (!bytes && JS_HasException(ctx)) return JS_EXCEPTION;
  bool flush = !JS_ToBool(ctx, argv[2]);
  UErrorCode status = U_ZERO_ERROR;
  int32_t pending = flush ? ucnv_toUCountPending(decoder->converter, &status) : 0;
  if (U_FAILURE(status) || pending < 0) return JS_ThrowInternalError(ctx, "Cannot read ICU decoder state");
  size_t count = length > (size_t)pending ? length : (size_t)pending;
  size_t multiplier = 2 * (size_t)ucnv_getMinCharSize(decoder->converter);
  if (count > SIZE_MAX / multiplier / sizeof(UChar)) return JS_ThrowOutOfMemory(ctx);
  size_t capacity = multiplier * count;
  UChar *output = malloc((capacity ? capacity : 1) * sizeof(UChar));
  if (!output) return JS_ThrowOutOfMemory(ctx);
  UChar *target = output;
  const char *input = bytes ? (const char *)bytes : "";
  status = U_ZERO_ERROR;
  ucnv_toUnicode(decoder->converter, &target, output + capacity,
                 &input, input + length, NULL, flush, &status);
  JSValue result;
  if (U_FAILURE(status)) {
    result = encoding_error(ctx, decoder->encoding, false);
  } else {
    size_t used = (size_t)(target - output), skip = 0;
    if (used && decoder->unicode && !decoder->ignore_bom && !decoder->bom_seen) {
      skip = output[0] == 0xfeff ? 1 : 0;
      decoder->bom_seen = true;
    }
    result = JS_NewStringUTF16(ctx, (const uint16_t *)(output + skip), used - skip);
  }
  free(output);
  if (flush) { ucnv_reset(decoder->converter); decoder->bom_seen = false; }
  return result;
}

int dsh_text_decoder_install(JSContext *ctx, JSValue host) {
  int error = pthread_once(&data_once, initialize_icu_data);
  if (error || U_FAILURE(data_status)) {
    JS_ThrowInternalError(ctx, "ICU data initialization failed: %s", error ? "pthread_once" : u_errorName(data_status));
    return -1;
  }
  static const JSClassDef definition = { .class_name = "DshTextDecoder", .finalizer = decoder_free };
  JSRuntime *runtime = JS_GetRuntime(ctx);
  JS_NewClassID(runtime, &decoder_class);
  if (JS_NewClass(runtime, decoder_class, &definition) < 0) return -1;
  if (JS_SetPropertyStr(ctx, host, "createTextDecoder", JS_NewCFunction(ctx, decoder_create, "createTextDecoder", 3)) < 0 ||
      JS_SetPropertyStr(ctx, host, "decodeText", JS_NewCFunction(ctx, decoder_decode, "decodeText", 3)) < 0) return -1;
  return 0;
}

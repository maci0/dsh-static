// Locale negotiation follows Node v26.12.0's V8 intl-objects.cc; see vendor/node/LICENSE.
#include <algorithm>
#include <cstring>
#include <set>
#include <string>
#include <vector>
#include <unicode/listformatter.h>
#include <unicode/localebuilder.h>
#include <unicode/uenum.h>
#include <unicode/uloc.h>
#include <unicode/ures.h>
#include "quickjs.h"

extern "C" const char dsh_intl_script[], dsh_intl_script_end[];
static thread_local JSClassID formatter_class;

static bool js_string(JSContext *ctx, JSValueConst value, std::string &result) {
  if (!JS_IsString(value)) {JS_ThrowTypeError(ctx,"Native locale argument must be a string"); return false;}
  size_t size;
  const char *bytes = JS_ToCStringLen(ctx,&size,value);
  if (!bytes) return false;
  result.assign(bytes,size);
  JS_FreeCString(ctx,bytes);
  return true;
}

static bool js_array(JSContext *ctx, JSValueConst value, uint32_t &size) {
  if (!JS_IsArray(value)) {JS_ThrowTypeError(ctx,"Native list argument must be an array"); return false;}
  JSValue length = JS_GetPropertyStr(ctx,value,"length");
  int result = JS_ToUint32(ctx,&size,length);
  JS_FreeValue(ctx,length);
  if (result < 0) return false;
  if (size > INT32_MAX) {JS_ThrowRangeError(ctx,"List is too long"); return false;}
  return true;
}

static JSValue canonical_locale(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (!argc) return JS_ThrowTypeError(ctx,"Missing locale");
  std::string tag;
  if (!js_string(ctx,argv[0],tag)) return JS_EXCEPTION;
  // V8 preserves canonical two-letter tags before ICU's broader alias expansion.
  static const std::set<std::string> legacy = {"in","iw","ji","jw","mo","sh","tl","no"};
  if ((tag.size()==2 && tag[0]>='a' && tag[0]<='z' && tag[1]>='a' && tag[1]<='z' && !legacy.contains(tag)) || tag=="fil") return JS_NewStringLen(ctx,tag.data(),tag.size());
  std::transform(tag.begin(),tag.end(),tag.begin(),[](unsigned char c) {return c>='A' && c<='Z' ? c+32 : c;});
  UErrorCode error = U_ZERO_ERROR;
  icu::Locale locale = icu::Locale::forLanguageTag(tag,error);
  locale = icu::LocaleBuilder().setLocale(locale).build(error);
  locale.canonicalize(error);
  std::string canonical = locale.toLanguageTag<std::string>(error);
  if (U_FAILURE(error) || locale.isBogus()) return JS_ThrowRangeError(ctx,"Invalid language tag: %s",tag.c_str());
  return JS_NewStringLen(ctx,canonical.data(),canonical.size());
}

static bool has_list_patterns(const icu::Locale &locale) {
  UErrorCode error = U_ZERO_ERROR;
  UResourceBundle *bundle = ures_open(nullptr,locale.getName(),&error);
  UResourceBundle *patterns = nullptr;
  if (bundle && error == U_ZERO_ERROR) patterns = ures_getByKey(bundle,"listPattern",nullptr,&error);
  bool found = patterns && error == U_ZERO_ERROR;
  ures_close(patterns); ures_close(bundle);
  if (found) return true;
  if (*locale.getCountry() && *locale.getScript()) return has_list_patterns(icu::Locale((std::string(locale.getLanguage())+"-"+locale.getScript()).c_str()));
  if (*locale.getCountry() || *locale.getScript()) return has_list_patterns(icu::Locale(locale.getLanguage()));
  return false;
}

struct AvailableLocales {
  std::set<std::string> tags;
  UErrorCode error = U_ZERO_ERROR;
  AvailableLocales() {
    UEnumeration *values = uloc_openAvailableByType(ULOC_AVAILABLE_WITH_LEGACY_ALIASES,&error);
    if (U_FAILURE(error) || !values) {if (U_SUCCESS(error)) error=U_MEMORY_ALLOCATION_ERROR; uenum_close(values); return;}
    while (const char *value = uenum_next(values,nullptr,&error)) {
      icu::Locale locale = icu::Locale::createCanonical(value);
      if (!has_list_patterns(locale) && !(std::strcmp(value,"nb")==0 && has_list_patterns(icu::Locale("no")))) continue;
      std::string tag = value;
      std::replace(tag.begin(),tag.end(),'_','-');
      if (tag == "en-US-POSIX") tag = "en-US-u-va-posix";
      tags.insert(tag);
      if (*locale.getScript()) {
        std::string short_tag = icu::Locale(locale.getLanguage(),locale.getCountry()).getName();
        std::replace(short_tag.begin(),short_tag.end(),'_','-');
        tags.insert(short_tag);
      }
    }
    uenum_close(values);
  }
};

static std::pair<std::string,std::string> split_unicode_extension(const std::string &tag) {
  size_t start = tag.find("-u-"), private_use = tag.find("-x-");
  if (start == std::string::npos || (private_use != std::string::npos && private_use < start)) return {tag,""};
  size_t end = tag.size();
  for (size_t i=start+3; i+2<tag.size(); i++) {
    if (tag[i]=='-' && tag[i+2]=='-') {end=i; break;}
  }
  return {tag.substr(0,start)+tag.substr(end),tag.substr(start,end-start)};
}

static std::string lookup(const std::set<std::string> &available, std::string candidate) {
  while (!candidate.empty()) {
    if (available.contains(candidate)) return candidate;
    size_t end = candidate.rfind('-');
    if (end == std::string::npos) break;
    if (end >= 2 && candidate[end-2]=='-') end -= 2;
    candidate.resize(end);
  }
  return "";
}

static JSValue list_locale(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  uint32_t count;
  if (argc<2) return JS_ThrowTypeError(ctx,"Missing locale resolution arguments");
  if (!js_array(ctx,argv[0],count)) return JS_EXCEPTION;
  static const AvailableLocales available;
  if (U_FAILURE(available.error)) return JS_ThrowInternalError(ctx,"ICU locale enumeration failed: %s",u_errorName(available.error));
  bool supported = JS_ToBool(ctx,argv[1]);
  JSValue result = supported ? JS_NewArray(ctx) : JS_UNDEFINED;
  if (JS_IsException(result)) return result;
  uint32_t index = 0;
  std::string selected;
  for (uint32_t i=0; i<count; i++) {
    JSValue item = JS_GetPropertyUint32(ctx,argv[0],i);
    std::string tag;
    bool valid = !JS_IsException(item) && js_string(ctx,item,tag);
    JS_FreeValue(ctx,item);
    if (!valid) {JS_FreeValue(ctx,result); return JS_EXCEPTION;}
    auto [plain,extension] = split_unicode_extension(tag);
    std::string match = lookup(available.tags,plain);
    if (match.empty()) continue;
    if (supported) {
      if (JS_SetPropertyUint32(ctx,result,index++,JS_NewStringLen(ctx,tag.data(),tag.size())) < 0) {JS_FreeValue(ctx,result); return JS_EXCEPTION;}
    } else {selected = match+extension; break;}
  }
  if (supported) return result;
  UErrorCode error = U_ZERO_ERROR;
  icu::Locale locale;
  if (selected.empty()) {
    if (std::strcmp(locale.getName(),"en_US_POSIX")==0 || std::strcmp(locale.getName(),"c")==0) locale = icu::Locale("en_US");
  } else locale = icu::Locale::forLanguageTag(selected,error);
  locale = icu::LocaleBuilder().setLocale(locale).clearExtensions().build(error);
  std::string tag = locale.toLanguageTag<std::string>(error);
  if (U_FAILURE(error) || locale.isBogus()) return JS_ThrowRangeError(ctx,"ICU locale resolution failed");
  return JS_NewStringLen(ctx,tag.data(),tag.size());
}

static void formatter_free(JSRuntime *runtime, JSValue value) {
  (void)runtime;
  delete static_cast<icu::ListFormatter *>(JS_GetOpaque(value,formatter_class));
}

static JSValue create_formatter(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc<3) return JS_ThrowTypeError(ctx,"Missing formatter arguments");
  std::string tag;
  if (!js_string(ctx,argv[0],tag)) return JS_EXCEPTION;
  int32_t type,width;
  if (JS_ToInt32(ctx,&type,argv[1])<0 || JS_ToInt32(ctx,&width,argv[2])<0) return JS_EXCEPTION;
  if (type<0 || type>2 || width<0 || width>2) return JS_ThrowRangeError(ctx,"Invalid list formatter options");
  UErrorCode error = U_ZERO_ERROR;
  icu::Locale locale = icu::Locale::forLanguageTag(tag,error);
  auto *formatter = icu::ListFormatter::createInstance(locale,static_cast<UListFormatterType>(type),static_cast<UListFormatterWidth>(width),error);
  if (U_FAILURE(error) || !formatter) {delete formatter; return JS_ThrowRangeError(ctx,"ICU list formatter failed: %s",u_errorName(error));}
  JSValue result = JS_NewObjectClass(ctx,formatter_class);
  if (JS_IsException(result)) {delete formatter; return result;}
  JS_SetOpaque(result,formatter);
  return result;
}

static JSValue format_list(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
  (void)self;
  if (argc<3) return JS_ThrowTypeError(ctx,"Missing list format arguments");
  auto *formatter = static_cast<icu::ListFormatter *>(JS_GetOpaque2(ctx,argv[0],formatter_class));
  if (!formatter) return JS_EXCEPTION;
  uint32_t count;
  if (!js_array(ctx,argv[1],count)) return JS_EXCEPTION;
  std::vector<icu::UnicodeString> input;
  input.reserve(count);
  for (uint32_t i=0; i<count; i++) {
    JSValue value = JS_GetPropertyUint32(ctx,argv[1],i);
    if (JS_IsException(value)) return JS_EXCEPTION;
    if (!JS_IsString(value)) {JS_FreeValue(ctx,value); return JS_ThrowTypeError(ctx,"List items must be strings");}
    size_t size;
    const uint16_t *units = JS_ToCStringLenUTF16(ctx,&size,value);
    JS_FreeValue(ctx,value);
    if (!units) return JS_EXCEPTION;
    if (size>INT32_MAX) {JS_FreeCStringUTF16(ctx,units); return JS_ThrowRangeError(ctx,"List item is too long");}
    input.emplace_back(reinterpret_cast<const UChar *>(units),static_cast<int32_t>(size));
    JS_FreeCStringUTF16(ctx,units);
  }
  UErrorCode error = U_ZERO_ERROR;
  auto formatted = formatter->formatStringsToValue(input.data(),static_cast<int32_t>(count),error);
  icu::UnicodeString text = formatted.toString(error);
  if (U_FAILURE(error)) return JS_ThrowTypeError(ctx,"ICU list formatting failed: %s",u_errorName(error));
  if (!JS_ToBool(ctx,argv[2])) return JS_NewStringUTF16(ctx,reinterpret_cast<const uint16_t *>(text.getBuffer()),text.length());
  JSValue result = JS_NewArray(ctx);
  if (JS_IsException(result)) return result;
  icu::ConstrainedFieldPosition position;
  position.constrainCategory(UFIELD_CATEGORY_LIST);
  uint32_t index = 0;
  while (formatted.nextPosition(position,error) && U_SUCCESS(error)) {
    JSValue part = JS_NewObject(ctx);
    if (JS_IsException(part)) {JS_FreeValue(ctx,result); return part;}
    if (JS_SetPropertyStr(ctx,part,"type",JS_NewString(ctx,position.getField()==ULISTFMT_ELEMENT_FIELD ? "element" : "literal"))<0 ||
        JS_SetPropertyStr(ctx,part,"value",JS_NewStringUTF16(ctx,reinterpret_cast<const uint16_t *>(text.getBuffer()+position.getStart()),position.getLimit()-position.getStart()))<0) {
      JS_FreeValue(ctx,part); JS_FreeValue(ctx,result); return JS_EXCEPTION;
    }
    if (JS_SetPropertyUint32(ctx,result,index++,part)<0) {JS_FreeValue(ctx,result); return JS_EXCEPTION;}
  }
  if (U_FAILURE(error)) {JS_FreeValue(ctx,result); return JS_ThrowTypeError(ctx,"ICU list parts failed: %s",u_errorName(error));}
  return result;
}

#include "intl-date-time.inc"

extern "C" int dsh_intl_install(JSContext *ctx, JSValue host) {
  if (date_time_install(ctx,host)<0) return -1;
  JSClassDef definition = {};
  definition.class_name = "DshListFormatter";
  definition.finalizer = formatter_free;
  JSRuntime *runtime = JS_GetRuntime(ctx);
  JS_NewClassID(runtime,&formatter_class);
  if (JS_NewClass(runtime,formatter_class,&definition)<0) return -1;
  JS_SetPropertyStr(ctx,host,"canonicalLocale",JS_NewCFunction(ctx,canonical_locale,"canonicalLocale",1));
  JS_SetPropertyStr(ctx,host,"listLocale",JS_NewCFunction(ctx,list_locale,"listLocale",2));
  JS_SetPropertyStr(ctx,host,"createListFormat",JS_NewCFunction(ctx,create_formatter,"createListFormat",3));
  JS_SetPropertyStr(ctx,host,"formatList",JS_NewCFunction(ctx,format_list,"formatList",3));
  if (JS_HasException(ctx)) return -1;
  JSValue factory = JS_Eval(ctx,dsh_intl_script,dsh_intl_script_end-dsh_intl_script,"<native-intl-list-format>",JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(factory)) return -1;
  return JS_SetPropertyStr(ctx,host,"listFormatFactory",factory)<0 ? -1 : 0;
}

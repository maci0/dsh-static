// ICU construction and field mapping follow Node 26.12.0 js-date-time-format.cc; see vendor/node/LICENSE.
#include <cmath>
#include <cstdlib>
#include <map>
#include <memory>
#include <unicode/calendar.h>
#include <unicode/dtitvfmt.h>
#include <unicode/dtptngen.h>
#include <unicode/fieldpos.h>
#include <unicode/fpositer.h>
#include <unicode/gregocal.h>
#include <unicode/numsys.h>
#include <unicode/smpdtfmt.h>
#include <unicode/strenum.h>
#include <unicode/timezone.h>

extern "C" const char dsh_date_time_script[], dsh_date_time_script_end[];
static thread_local JSClassID date_formatter_class,date_zone_class;
struct DateFormatter {
  std::unique_ptr<icu::SimpleDateFormat> format;
  std::unique_ptr<icu::DateIntervalFormat> interval;
  icu::Locale locale;
};
static void date_formatter_free(JSRuntime *,JSValue value) {delete static_cast<DateFormatter *>(JS_GetOpaque(value,date_formatter_class));}
static void date_zone_free(JSRuntime *,JSValue value) {delete static_cast<icu::TimeZone *>(JS_GetOpaque(value,date_zone_class));}
static bool date_string_option(JSContext *ctx,JSValueConst options,const char *name,std::string &text) {
  JSValue value=JS_GetPropertyStr(ctx,options,name);
  bool valid=!JS_IsException(value)&&(JS_IsUndefined(value)||js_string(ctx,value,text));
  JS_FreeValue(ctx,value);return valid;
}
static bool date_set(JSContext *ctx,JSValueConst object,const char *name,const std::string &text) {
  return JS_SetPropertyStr(ctx,object,name,JS_NewStringLen(ctx,text.data(),text.size()))>=0;
}
static std::string date_lower(std::string text) {
  std::transform(text.begin(),text.end(),text.begin(),[](unsigned char c){return c>='A'&&c<='Z'?c+32:c;});return text;
}
struct DateLocales {
  std::set<std::string> tags;
  DateLocales() {
    int32_t count;const auto *locales=icu::DateFormat::getAvailableLocales(count);
    for(int32_t i=0;i<count;i++){
      UErrorCode error=U_ZERO_ERROR;std::string tag=locales[i].toLanguageTag<std::string>(error);
      if(U_SUCCESS(error))tags.insert(tag);
      if(*locales[i].getScript()){
        icu::Locale plain(locales[i].getLanguage(),locales[i].getCountry());
        tag=plain.toLanguageTag<std::string>(error);if(U_SUCCESS(error))tags.insert(tag);
      }
    }
    if(tags.contains("nb"))tags.insert("no");
  }
};
static bool date_calendar_valid(const icu::Locale &locale,const std::string &value) {
  const char *legacy=uloc_toLegacyType("calendar",value.c_str());
  if(!legacy)return false;
  UErrorCode error=U_ZERO_ERROR;UEnumeration *items=ucal_getKeywordValuesForLocale("calendar",locale.getName(),false,&error);
  bool valid=false;
  while(U_SUCCESS(error)){
    const char *item=uenum_next(items,nullptr,&error);if(!item)break;
    if(std::strcmp(legacy,item)==0){valid=true;break;}
  }
  uenum_close(items);return valid;
}
static bool date_numbering_valid(const std::string &value) {
  if(value=="native"||value=="traditio"||value=="finance")return false;
  UErrorCode error=U_ZERO_ERROR;
  std::unique_ptr<icu::NumberingSystem> system(icu::NumberingSystem::createInstanceByName(value.c_str(),error));
  return U_SUCCESS(error)&&system&&!system->isAlgorithmic();
}
static std::string date_hour_cycle(UDateFormatHourCycle cycle) {
  switch(cycle){case UDAT_HOUR_CYCLE_11:return "h11";case UDAT_HOUR_CYCLE_12:return "h12";case UDAT_HOUR_CYCLE_24:return "h24";default:return "h23";}
}
static std::string date_keyword(const icu::Locale &locale,const char *key,UErrorCode &error) {
  if(locale.getKeywordValue<std::string>(uloc_toLegacyKey(key),error).empty()||U_FAILURE(error))return "";
  return locale.getUnicodeKeywordValue<std::string>(key,error);
}
static JSValue date_locale(JSContext *ctx,JSValueConst,int argc,JSValueConst *argv) {
  if(argc<3||!JS_IsObject(argv[1]))return JS_ThrowTypeError(ctx,"Missing date locale arguments");
  uint32_t count;if(!js_array(ctx,argv[0],count))return JS_EXCEPTION;
  static const DateLocales available;
  bool supported=JS_ToBool(ctx,argv[2]);
  JSValue result=supported?JS_NewArray(ctx):JS_UNDEFINED;
  if(JS_IsException(result))return result;
  std::string selected;uint32_t index=0;
  for(uint32_t i=0;i<count;i++){
    JSValue value=JS_GetPropertyUint32(ctx,argv[0],i);std::string tag;
    bool valid=!JS_IsException(value)&&js_string(ctx,value,tag);JS_FreeValue(ctx,value);
    if(!valid){JS_FreeValue(ctx,result);return JS_EXCEPTION;}
    auto [plain,extension]=split_unicode_extension(tag);std::string match=lookup(available.tags,plain);
    if(match.empty())continue;
    if(supported){if(JS_SetPropertyUint32(ctx,result,index++,JS_NewStringLen(ctx,tag.data(),tag.size()))<0){JS_FreeValue(ctx,result);return JS_EXCEPTION;}}
    else{selected=match+extension;break;}
  }
  if(supported)return result;
  UErrorCode error=U_ZERO_ERROR;
  icu::Locale requested;
  if(selected.empty()){if(std::strcmp(requested.getName(),"en_US_POSIX")==0||std::strcmp(requested.getName(),"c")==0)requested=icu::Locale("en_US");}
  else requested=icu::Locale::forLanguageTag(selected,error);
  icu::Locale resolved=icu::LocaleBuilder().setLocale(requested).clearExtensions().build(error);
  for(const char *key:{"ca","nu","hc"}){
    std::string value=date_keyword(requested,key,error);
    bool valid=std::strcmp(key,"ca")==0?date_calendar_valid(resolved,value):std::strcmp(key,"nu")==0?date_numbering_valid(value):(value=="h11"||value=="h12"||value=="h23"||value=="h24");
    if(valid)resolved.setUnicodeKeywordValue(key,value,error);
  }
  icu::Locale data=resolved;
  for(const char *key:{"calendar","numberingSystem"}){
    std::string value;if(!date_string_option(ctx,argv[1],key,value))return JS_EXCEPTION;
    const char *extension=std::strcmp(key,"calendar")==0?"ca":"nu";
    bool valid=std::strcmp(key,"calendar")==0?date_calendar_valid(data,value):date_numbering_valid(value);
    if(valid){
      if(value!=date_keyword(resolved,extension,error))resolved.setUnicodeKeywordValue(extension,nullptr,error);
      data.setUnicodeKeywordValue(extension,value,error);
    }
  }
  std::unique_ptr<icu::DateTimePatternGenerator> generator(icu::DateTimePatternGenerator::createInstance(data,error));
  if(U_FAILURE(error)||!generator)return JS_ThrowRangeError(ctx,"ICU date locale resolution failed: %s",u_errorName(error));
  std::string default_cycle=date_hour_cycle(generator->getDefaultHourCycle(error));
  std::string cycle=date_keyword(data,"hc",error),override_cycle;
  if(!date_string_option(ctx,argv[1],"hourCycle",override_cycle))return JS_EXCEPTION;
  if(!override_cycle.empty())cycle=override_cycle;
  JSValue hour12=JS_GetPropertyStr(ctx,argv[1],"hour12");
  if(JS_IsException(hour12))return JS_EXCEPTION;
  bool has_hour12=!JS_IsUndefined(hour12);
  if(has_hour12){
    if(JS_ToBool(ctx,hour12))cycle=(default_cycle=="h11"||default_cycle=="h12")?default_cycle:std::strcmp(data.getCountry(),"JP")==0?"h11":"h12";
    else cycle=(default_cycle=="h23"||default_cycle=="h24")?default_cycle:"h23";
  }
  JS_FreeValue(ctx,hour12);
  if(cycle.empty())cycle=default_cycle;
  if((has_hour12||!override_cycle.empty())&&cycle!=date_keyword(resolved,"hc",error))resolved.setUnicodeKeywordValue("hc",nullptr,error);
  std::unique_ptr<icu::NumberingSystem> numbering(icu::NumberingSystem::createInstance(data,error));
  if(U_FAILURE(error)||!numbering)return JS_ThrowRangeError(ctx,"ICU date locale resolution failed: %s",u_errorName(error));
  result=JS_NewObject(ctx);if(JS_IsException(result))return result;
  if(!date_set(ctx,result,"locale",resolved.toLanguageTag<std::string>(error))||!date_set(ctx,result,"dataLocale",data.toLanguageTag<std::string>(error))||!date_set(ctx,result,"numberingSystem",numbering->getName())||!date_set(ctx,result,"hourCycle",cycle)||U_FAILURE(error)){
    JS_FreeValue(ctx,result);if(JS_HasException(ctx))return JS_EXCEPTION;return JS_ThrowRangeError(ctx,"ICU date locale resolution failed");
  }
  return result;
}
struct DateZones {
  std::map<std::string,std::string> names;
  UErrorCode error=U_ZERO_ERROR;
  DateZones(){
    std::unique_ptr<icu::StringEnumeration> zones(icu::TimeZone::createEnumeration());
    if(!zones){error=U_MEMORY_ALLOCATION_ERROR;return;}
    while(const char *id=zones->next(nullptr,error)){
      icu::UnicodeString canonical;icu::TimeZone::getCanonicalID(icu::UnicodeString::fromUTF8(id),canonical,error);
      std::string text;canonical.toUTF8String(text);
      if(U_FAILURE(error))return;
      if(text=="Etc/Unknown")continue;
      if(text=="Etc/UTC"||text=="Etc/GMT")text="UTC";
      names.emplace(date_lower(id),text);
    }
    names["utc"]="UTC";
  }
};
static JSValue date_time_zone(JSContext *ctx,JSValueConst,int argc,JSValueConst *argv){
  if(!argc)return JS_ThrowTypeError(ctx,"Missing time zone argument");
  static const DateZones zones;
  if(U_FAILURE(zones.error))return JS_ThrowInternalError(ctx,"ICU time zone enumeration failed");
  std::string input,name;
  std::unique_ptr<icu::TimeZone> zone;
  bool named=true;
  if(JS_IsUndefined(argv[0])){
    const char *environment=std::getenv("TZ");
    if(environment){input=environment;if(input.starts_with(':'))input.erase(0,1);}
    auto found=zones.names.find(date_lower(input));
    if(environment&&found!=zones.names.end()){name=found->second;zone.reset(icu::TimeZone::createTimeZone(icu::UnicodeString::fromUTF8(name)));}
    else{
      zone.reset(icu::TimeZone::detectHostTimeZone());
      if(!zone)return JS_ThrowOutOfMemory(ctx);
      icu::UnicodeString id,canonical;zone->getID(id);UErrorCode error=U_ZERO_ERROR;
      icu::TimeZone::getCanonicalID(id,canonical,error);named=U_SUCCESS(error);
      if(named){canonical.toUTF8String(name);if(name=="Etc/UTC"||name=="Etc/GMT")name="UTC";else if(name.starts_with("GMT"))name.erase(0,3);}
    }
  }else{
    if(!js_string(ctx,argv[0],input))return JS_EXCEPTION;
    if(input.size()==6&&(input[0]=='+'||input[0]=='-')&&input[3]==':'&&input[1]>='0'&&input[1]<='2'&&input[2]>='0'&&input[2]<='9'&&input[4]>='0'&&input[4]<='5'&&input[5]>='0'&&input[5]<='9'&&(input[1]!='2'||input[2]<'4')){
      name=input;input="GMT"+input;
    }else{
      auto found=zones.names.find(date_lower(input));
      if(found==zones.names.end())return JS_ThrowRangeError(ctx,"Invalid time zone: %s",input.c_str());
      name=found->second;input=name;
    }
    zone.reset(icu::TimeZone::createTimeZone(icu::UnicodeString::fromUTF8(input)));
  }
  if(!zone)return JS_ThrowOutOfMemory(ctx);
  JSValue handle=JS_NewObjectClass(ctx,date_zone_class);if(JS_IsException(handle))return handle;
  JS_SetOpaque(handle,zone.release());JSValue result=JS_NewObject(ctx);
  if(JS_IsException(result)){JS_FreeValue(ctx,handle);return result;}
  JS_SetPropertyStr(ctx,result,"handle",handle);
  JS_SetPropertyStr(ctx,result,"name",named?JS_NewStringLen(ctx,name.data(),name.size()):JS_UNDEFINED);
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static char date_hour_symbol(const std::string &cycle){return cycle=="h11"?'K':cycle=="h12"?'h':cycle=="h24"?'k':'H';}
static icu::UnicodeString date_replace_hour(icu::UnicodeString pattern,char hour){
  bool replace=true;icu::UnicodeString result;char16_t previous=0;
  for(int32_t i=0;i<pattern.length();i++){
    char16_t c=pattern.charAt(i);
    if(c=='\'')replace=!replace;
    if(replace&&(c=='H'||c=='h'||c=='K'||c=='k')){if(previous=='d')result.append(u' ');result.append(static_cast<char16_t>(hour));}else result.append(c);
    previous=c;
  }return result;
}
struct DatePattern {const char *name;std::vector<std::pair<std::string,std::string>> pairs;};
static const std::vector<DatePattern> date_patterns={
  {"weekday",{{"EEEEE","narrow"},{"EEEE","long"},{"EEE","short"},{"ccccc","narrow"},{"cccc","long"},{"ccc","short"}}},
  {"era",{{"GGGGG","narrow"},{"GGGG","long"},{"GGG","short"}}},
  {"year",{{"yy","2-digit"},{"y","numeric"}}},
  {"month",{{"MMMMM","narrow"},{"MMMM","long"},{"MMM","short"},{"MM","2-digit"},{"M","numeric"},{"LLLLL","narrow"},{"LLLL","long"},{"LLL","short"},{"LL","2-digit"},{"L","numeric"}}},
  {"day",{{"dd","2-digit"},{"d","numeric"}}},
  {"dayPeriod",{{"BBBBB","narrow"},{"bbbbb","narrow"},{"BBBB","long"},{"bbbb","long"},{"B","short"},{"b","short"}}},
  {"hour",{{"HH","2-digit"},{"H","numeric"},{"hh","2-digit"},{"h","numeric"},{"kk","2-digit"},{"k","numeric"},{"KK","2-digit"},{"K","numeric"}}},
  {"minute",{{"mm","2-digit"},{"m","numeric"}}},
  {"second",{{"ss","2-digit"},{"s","numeric"}}},
  {"timeZoneName",{{"zzzz","long"},{"z","short"},{"OOOO","longOffset"},{"O","shortOffset"},{"vvvv","longGeneric"},{"v","shortGeneric"}}}
};
static JSValue create_date_format(JSContext *ctx,JSValueConst,int argc,JSValueConst *argv){
  if(argc<6||!JS_IsObject(argv[3]))return JS_ThrowTypeError(ctx,"Missing date format arguments");
  std::string tag,cycle;
  if(!js_string(ctx,argv[0],tag)||!js_string(ctx,argv[2],cycle))return JS_EXCEPTION;
  auto *zone=static_cast<icu::TimeZone *>(JS_GetOpaque2(ctx,argv[1],date_zone_class));if(!zone)return JS_EXCEPTION;
  if(cycle!="h11"&&cycle!="h12"&&cycle!="h23"&&cycle!="h24")return JS_ThrowRangeError(ctx,"Invalid hour cycle");
  UErrorCode error=U_ZERO_ERROR;icu::Locale locale=icu::Locale::forLanguageTag(tag,error);
  std::unique_ptr<icu::DateTimePatternGenerator> generator(icu::DateTimePatternGenerator::createInstance(locale,error));
  if(U_FAILURE(error)||!generator)return JS_ThrowRangeError(ctx,"ICU date pattern generator failed");
  char hour=date_hour_symbol(cycle);std::string skeleton;
  for(const auto &item:date_patterns){
    if(std::strcmp(item.name,"timeZoneName")==0){
      JSValue fraction=JS_GetPropertyStr(ctx,argv[3],"fractionalSecondDigits");
      if(JS_IsException(fraction))return JS_EXCEPTION;
      if(!JS_IsUndefined(fraction)){
        int32_t digits;if(JS_ToInt32(ctx,&digits,fraction)<0){JS_FreeValue(ctx,fraction);return JS_EXCEPTION;}
        JS_FreeValue(ctx,fraction);if(digits<1||digits>3)return JS_ThrowRangeError(ctx,"Invalid fractional digits");skeleton.append(digits,'S');
      }else JS_FreeValue(ctx,fraction);
    }
    std::string value;if(!date_string_option(ctx,argv[3],item.name,value))return JS_EXCEPTION;
    if(value.empty())continue;
    bool found=false;
    for(auto pair:item.pairs)if(pair.second==value){
      if(std::strcmp(item.name,"hour")==0)pair.first.assign(value=="2-digit"?2:1,hour);
      skeleton+=pair.first;found=true;break;
    }
    if(!found)return JS_ThrowRangeError(ctx,"Invalid date format component");
  }
  std::string date_style,time_style;
  if(!JS_IsUndefined(argv[4])&&!js_string(ctx,argv[4],date_style))return JS_EXCEPTION;
  if(!JS_IsUndefined(argv[5])&&!js_string(ctx,argv[5],time_style))return JS_EXCEPTION;
  auto style=[](const std::string &value){return value=="full"?icu::DateFormat::kFull:value=="long"?icu::DateFormat::kLong:value=="medium"?icu::DateFormat::kMedium:value=="short"?icu::DateFormat::kShort:icu::DateFormat::kNone;};
  if((!date_style.empty()&&style(date_style)==icu::DateFormat::kNone)||(!time_style.empty()&&style(time_style)==icu::DateFormat::kNone))return JS_ThrowRangeError(ctx,"Invalid date/time style");
  std::unique_ptr<icu::SimpleDateFormat> format;
  if(!date_style.empty()||!time_style.empty()){
    if(!skeleton.empty())return JS_ThrowTypeError(ctx,"Styles cannot be combined with components");
    format.reset(static_cast<icu::SimpleDateFormat *>(!date_style.empty()&&!time_style.empty()?icu::DateFormat::createDateTimeInstance(style(date_style),style(time_style),locale):!date_style.empty()?icu::DateFormat::createDateInstance(style(date_style),locale):icu::DateFormat::createTimeInstance(style(time_style),locale)));
    if(!format)return JS_ThrowRangeError(ctx,"ICU date style creation failed");
    if(!time_style.empty()){
      icu::UnicodeString pattern;format->toPattern(pattern);
      bool matches=false,quoted=false;
      for(int32_t i=0;i<pattern.length();i++){char16_t c=pattern.charAt(i);if(c=='\'')quoted=!quoted;if(!quoted&&(c=='h'||c=='H'||c=='K'||c=='k')){matches=c==hour;break;}}
      if(!matches){
        auto original=icu::DateTimePatternGenerator::staticGetSkeleton(pattern,error);icu::UnicodeString adjusted;
        for(int32_t i=0;i<original.length();i++){char16_t c=original.charAt(i);if(c=='a'||c=='b'||c=='B')continue;adjusted.append(c=='h'||c=='H'||c=='K'||c=='k'?static_cast<char16_t>(hour):c);}
        auto best=generator->getBestPattern(adjusted,UDATPG_MATCH_HOUR_FIELD_LENGTH,error);
        format.reset(new icu::SimpleDateFormat(date_replace_hour(best,hour),locale,error));
      }
    }
  }else{
    auto pattern=generator->getBestPattern(icu::UnicodeString::fromUTF8(skeleton),UDATPG_MATCH_HOUR_FIELD_LENGTH,error);
    format.reset(new icu::SimpleDateFormat(date_replace_hour(pattern,hour),locale,error));
  }
  std::unique_ptr<icu::Calendar> calendar(icu::Calendar::createInstance(zone->clone(),locale,error));
  if(U_FAILURE(error)||!format||!calendar)return JS_ThrowRangeError(ctx,"ICU date format creation failed: %s",u_errorName(error));
  if(calendar->getDynamicClassID()==icu::GregorianCalendar::getStaticClassID())static_cast<icu::GregorianCalendar *>(calendar.get())->setGregorianChange(-9007199254740992.,error);
  std::string calendar_name=calendar->getType();if(calendar_name=="gregorian")calendar_name="gregory";else if(calendar_name=="ethiopic-amete-alem")calendar_name="ethioaa";
  format->adoptCalendar(calendar.release());
  icu::UnicodeString pattern;format->toPattern(pattern);std::string raw;pattern.toUTF8String(raw);
  JSValue fields=JS_NewObject(ctx);if(JS_IsException(fields))return fields;
  for(const auto &item:date_patterns)for(const auto &pair:item.pairs)if(raw.find(pair.first)!=std::string::npos){if(!date_set(ctx,fields,item.name,pair.second)){JS_FreeValue(ctx,fields);return JS_EXCEPTION;}break;}
  int fractional=std::count(raw.begin(),raw.end(),'S');if(fractional&&JS_SetPropertyStr(ctx,fields,"fractionalSecondDigits",JS_NewInt32(ctx,fractional))<0){JS_FreeValue(ctx,fields);return JS_EXCEPTION;}
  auto *state=new DateFormatter{std::move(format),nullptr,locale};
  JSValue handle=JS_NewObjectClass(ctx,date_formatter_class);
  if(JS_IsException(handle)){delete state;JS_FreeValue(ctx,fields);return handle;}
  JS_SetOpaque(handle,state);
  JSValue result=JS_NewObject(ctx);
  if(JS_IsException(result)){JS_FreeValue(ctx,handle);JS_FreeValue(ctx,fields);return result;}
  JS_SetPropertyStr(ctx,result,"handle",handle);JS_SetPropertyStr(ctx,result,"fields",fields);date_set(ctx,result,"calendar",calendar_name);
  if(JS_HasException(ctx)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static const char *date_field_name(int32_t field){
  switch(field){
    case UDAT_YEAR_FIELD:case UDAT_EXTENDED_YEAR_FIELD:return "year";
    case UDAT_YEAR_NAME_FIELD:return "yearName";
    case UDAT_MONTH_FIELD:case UDAT_STANDALONE_MONTH_FIELD:return "month";
    case UDAT_DATE_FIELD:return "day";
    case UDAT_HOUR_OF_DAY1_FIELD:case UDAT_HOUR_OF_DAY0_FIELD:case UDAT_HOUR1_FIELD:case UDAT_HOUR0_FIELD:return "hour";
    case UDAT_MINUTE_FIELD:return "minute";case UDAT_SECOND_FIELD:return "second";
    case UDAT_DAY_OF_WEEK_FIELD:case UDAT_DOW_LOCAL_FIELD:case UDAT_STANDALONE_DAY_FIELD:return "weekday";
    case UDAT_AM_PM_FIELD:case UDAT_AM_PM_MIDNIGHT_NOON_FIELD:case UDAT_FLEXIBLE_DAY_PERIOD_FIELD:return "dayPeriod";
    case UDAT_TIMEZONE_FIELD:case UDAT_TIMEZONE_RFC_FIELD:case UDAT_TIMEZONE_GENERIC_FIELD:case UDAT_TIMEZONE_SPECIAL_FIELD:case UDAT_TIMEZONE_LOCALIZED_GMT_OFFSET_FIELD:case UDAT_TIMEZONE_ISO_FIELD:case UDAT_TIMEZONE_ISO_LOCAL_FIELD:return "timeZoneName";
    case UDAT_ERA_FIELD:return "era";case UDAT_FRACTIONAL_SECOND_FIELD:return "fractionalSecond";case UDAT_RELATED_YEAR_FIELD:return "relatedYear";
    default:return "literal";
  }
}
struct DateField {int32_t start,end,field;};
static JSValue date_parts(JSContext *ctx,const icu::UnicodeString &text,const std::vector<DateField> &fields,const std::vector<DateField> *spans=nullptr){
  JSValue result=JS_NewArray(ctx);if(JS_IsException(result))return result;
  uint32_t index=0;int32_t previous=0;
  auto append=[&](int32_t start,int32_t end,int32_t field){
    JSValue part=JS_NewObject(ctx);if(JS_IsException(part))return false;
    date_set(ctx,part,"type",date_field_name(field));
    JS_SetPropertyStr(ctx,part,"value",JS_NewStringUTF16(ctx,reinterpret_cast<const uint16_t *>(text.getBuffer()+start),end-start));
    if(spans){const char *source="shared";for(const auto &span:*spans)if(start>=span.start&&end<=span.end){source=span.field==0?"startRange":"endRange";break;}date_set(ctx,part,"source",source);}
    if(JS_HasException(ctx)){JS_FreeValue(ctx,part);return false;}return JS_SetPropertyUint32(ctx,result,index++,part)>=0;
  };
  for(const auto &field:fields){
    if(field.start<previous||field.start<0||field.end<field.start||field.end>text.length()){JS_FreeValue(ctx,result);return JS_ThrowInternalError(ctx,"Invalid ICU date field span");}
    if((field.start>previous&&!append(previous,field.start,-1))||!append(field.start,field.end,field.field)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}previous=field.end;
  }
  if(previous<text.length()&&!append(previous,text.length(),-1)){JS_FreeValue(ctx,result);return JS_EXCEPTION;}return result;
}
static JSValue date_format_value(JSContext *ctx,DateFormatter *state,double value,bool parts,bool shared=false){
  UErrorCode error=U_ZERO_ERROR;icu::UnicodeString text;icu::FieldPositionIterator positions;
  state->format->format(value,text,parts?&positions:nullptr,error);
  if(U_FAILURE(error))return JS_ThrowTypeError(ctx,"ICU date formatting failed: %s",u_errorName(error));
  text.findAndReplace(icu::UnicodeString(static_cast<char16_t>(0x202f)),icu::UnicodeString(u' '));
  if(!parts)return JS_NewStringUTF16(ctx,reinterpret_cast<const uint16_t *>(text.getBuffer()),text.length());
  std::vector<DateField> fields,spans;icu::FieldPosition position;
  while(positions.next(position))fields.push_back({position.getBeginIndex(),position.getEndIndex(),position.getField()});
  return date_parts(ctx,text,fields,shared?&spans:nullptr);
}
static bool date_number(JSContext *ctx,JSValueConst input,double &value){
  if(JS_ToFloat64(ctx,&value,input)<0)return false;
  if(!std::isfinite(value)||std::abs(value)>8640000000000000.){JS_ThrowRangeError(ctx,"Invalid time value");return false;}
  value=std::trunc(value);return true;
}
static JSValue format_date(JSContext *ctx,JSValueConst,int argc,JSValueConst *argv){
  if(argc<3)return JS_ThrowTypeError(ctx,"Missing date format arguments");
  auto *state=static_cast<DateFormatter *>(JS_GetOpaque2(ctx,argv[0],date_formatter_class));if(!state)return JS_EXCEPTION;
  double value;if(!date_number(ctx,argv[1],value))return JS_EXCEPTION;
  return date_format_value(ctx,state,value,JS_ToBool(ctx,argv[2]));
}
static JSValue format_date_range(JSContext *ctx,JSValueConst,int argc,JSValueConst *argv){
  if(argc<4)return JS_ThrowTypeError(ctx,"Missing date range arguments");
  auto *state=static_cast<DateFormatter *>(JS_GetOpaque2(ctx,argv[0],date_formatter_class));if(!state)return JS_EXCEPTION;
  double from,to;if(!date_number(ctx,argv[1],from)||!date_number(ctx,argv[2],to))return JS_EXCEPTION;
  bool parts=JS_ToBool(ctx,argv[3]);UErrorCode error=U_ZERO_ERROR;
  if(!state->interval){
    icu::UnicodeString pattern;state->format->toPattern(pattern);
    auto skeleton=icu::DateTimePatternGenerator::staticGetSkeleton(pattern,error);
    icu::Locale locale=state->locale;
    std::string raw;pattern.toUTF8String(raw);
    for(const auto &[symbol,cycle]:std::vector<std::pair<char,const char *>>{{'K',"h11"},{'h',"h12"},{'H',"h23"},{'k',"h24"}})if(raw.find(symbol)!=std::string::npos){locale.setUnicodeKeywordValue("hc",cycle,error);break;}
    state->interval.reset(icu::DateIntervalFormat::createInstance(skeleton,locale,error));
    if(U_FAILURE(error)||!state->interval)return JS_ThrowTypeError(ctx,"ICU interval creation failed");
    state->interval->setTimeZone(state->format->getTimeZone());
  }
  std::unique_ptr<icu::Calendar> first(state->format->getCalendar()->clone()),last(state->format->getCalendar()->clone());
  first->setTime(from,error);last->setTime(to,error);
  auto formatted=state->interval->formatToValue(*first,*last,error);auto text=formatted.toString(error);
  if(U_FAILURE(error))return JS_ThrowTypeError(ctx,"ICU date range formatting failed: %s",u_errorName(error));
  text.findAndReplace(icu::UnicodeString(static_cast<char16_t>(0x202f)),icu::UnicodeString(u' '));
  std::vector<DateField> fields,spans;icu::ConstrainedFieldPosition position;
  while(formatted.nextPosition(position,error)){
    DateField field={position.getStart(),position.getLimit(),position.getField()};
    if(position.getCategory()==UFIELD_CATEGORY_DATE_INTERVAL_SPAN)spans.push_back(field);
    else if(position.getCategory()==UFIELD_CATEGORY_DATE)fields.push_back(field);
  }
  if(U_FAILURE(error))return JS_ThrowTypeError(ctx,"ICU date range parts failed");
  if(spans.empty())return date_format_value(ctx,state,from,parts,true);
  if(!parts)return JS_NewStringUTF16(ctx,reinterpret_cast<const uint16_t *>(text.getBuffer()),text.length());
  return date_parts(ctx,text,fields,&spans);
}
static int date_time_install(JSContext *ctx,JSValue host){
  JSClassDef definition={};definition.class_name="DshDateTimeFormatter";definition.finalizer=date_formatter_free;
  JSRuntime *runtime=JS_GetRuntime(ctx);JS_NewClassID(runtime,&date_formatter_class);
  if(JS_NewClass(runtime,date_formatter_class,&definition)<0)return -1;
  definition.class_name="DshTimeZone";definition.finalizer=date_zone_free;JS_NewClassID(runtime,&date_zone_class);
  if(JS_NewClass(runtime,date_zone_class,&definition)<0)return -1;
  JS_SetPropertyStr(ctx,host,"dateLocale",JS_NewCFunction(ctx,date_locale,"dateLocale",3));
  JS_SetPropertyStr(ctx,host,"dateTimeZone",JS_NewCFunction(ctx,date_time_zone,"dateTimeZone",1));
  JS_SetPropertyStr(ctx,host,"createDateFormat",JS_NewCFunction(ctx,create_date_format,"createDateFormat",6));
  JS_SetPropertyStr(ctx,host,"formatDate",JS_NewCFunction(ctx,format_date,"formatDate",3));
  JS_SetPropertyStr(ctx,host,"formatDateRange",JS_NewCFunction(ctx,format_date_range,"formatDateRange",4));
  if(JS_HasException(ctx))return -1;
  JSValue factory=JS_Eval(ctx,dsh_date_time_script,dsh_date_time_script_end-dsh_date_time_script,"<native-intl-date-time-format>",JS_EVAL_TYPE_GLOBAL);
  if(JS_IsException(factory))return -1;
  return JS_SetPropertyStr(ctx,host,"dateTimeFormatFactory",factory)<0?-1:0;
}

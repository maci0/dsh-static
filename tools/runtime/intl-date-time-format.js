((host, markUncloneable, helpers) => {
  'use strict';
  const {canonicalLocales,option,string} = helpers;
  const slots = new WeakMap(), legacy = Symbol('IntlLegacyConstructedSymbol');
  const dateNow = Date.now, dateValue = Date.prototype.getTime;
  const names = ['weekday','era','year','month','day','dayPeriod','hour','minute','second','fractionalSecondDigits','timeZoneName'];
  const widths = ['narrow','short','long'], digits = ['numeric','2-digit'];
  const values = [widths,widths,digits,[...digits,...widths],digits,widths,digits,digits,digits,null,['short','long','shortOffset','longOffset','shortGeneric','longGeneric']];
  const styles = ['full','long','medium','short'];
  function receiver(value, unwrap = false) {
    const state = slots.get(value) || (unwrap && value instanceof DateTimeFormat && slots.get(value[legacy]));
    if (!state) throw new TypeError('Intl.DateTimeFormat method called on incompatible receiver');
    return state;
  }
  function number(value) {
    const result = +value;
    if (!Number.isFinite(result) || Math.abs(result) > 8640000000000000) throw new RangeError('Invalid time value');
    return Math.trunc(result);
  }
  function initialize(locales, options, required = 'any', defaults = 'date') {
    const requested = canonicalLocales(locales);
    if (options === null) throw new TypeError('Cannot convert null to object');
    options = options === undefined ? Object.create(null) : Object(options);
    option(options,'localeMatcher',['lookup','best fit'],'best fit');
    const localeOptions = Object.create(null);
    for (const key of ['calendar','numberingSystem']) {
      const value = options[key];
      if (value !== undefined) {
        const text = string(value);
        if (!/^[a-z0-9]{3,8}(?:-[a-z0-9]{3,8})*$/i.test(text)) throw new RangeError('Invalid '+key);
        localeOptions[key] = text;
      }
    }
    const hour12 = options.hour12;
    if (hour12 !== undefined) localeOptions.hour12 = !!hour12;
    localeOptions.hourCycle = option(options,'hourCycle',['h11','h12','h23','h24'],undefined);
    const resolved = host.dateLocale(requested,localeOptions,false);
    const zoneValue = options.timeZone;
    let zone = zoneValue === undefined ? undefined : string(zoneValue);
    if (zone !== undefined && /^[+\-\u2212]/.test(zone)) {
      const match = /^([+\-\u2212])(\d\d)(?::?(\d\d))?$/.exec(zone);
      if (!match || +match[2] > 23 || +(match[3] || 0) > 59) throw new RangeError('Invalid time zone');
      zone = (match[1] === '+' || (+match[2] === 0 && +(match[3] || 0) === 0) ? '+' : '-') + match[2]+':'+(match[3] || '00');
    }
    zone = host.dateTimeZone(zone);
    const fields = Object.create(null);
    for (let index = 0; index < names.length; index++) {
      const key = names[index];
      if (key === 'fractionalSecondDigits') {
        const value = options[key];
        if (value !== undefined) {
          const numeric = +value;
          if (!(numeric >= 1 && numeric <= 3)) throw new RangeError('Invalid fractionalSecondDigits');
          fields[key] = Math.floor(numeric);
        }
      } else fields[key] = option(options,key,values[index],undefined);
    }
    option(options,'formatMatcher',['basic','best fit'],'best fit');
    const dateStyle = option(options,'dateStyle',styles,undefined), timeStyle = option(options,'timeStyle',styles,undefined);
    if (dateStyle !== undefined || timeStyle !== undefined) {
      if (names.some(name => fields[name] !== undefined)) throw new TypeError('Styles cannot be combined with date components');
      if ((required === 'date' && timeStyle !== undefined) || (required === 'time' && dateStyle !== undefined)) throw new TypeError('Invalid date/time style');
    } else {
      const date = ['weekday','year','month','day'], time = ['dayPeriod','hour','minute','second','fractionalSecondDigits'];
      const needed = [...(required !== 'time' ? date : []),...(required !== 'date' ? time : [])];
      if (!needed.some(name => fields[name] !== undefined)) {
        for (const name of [...(defaults !== 'time' ? ['year','month','day'] : []),...(defaults !== 'date' ? ['hour','minute','second'] : [])]) fields[name] = 'numeric';
      }
    }
    const created = host.createDateFormat(resolved.dataLocale,zone.handle,resolved.hourCycle,fields,dateStyle,timeStyle);
    const hasHour = fields.hour !== undefined || timeStyle !== undefined;
    let locale = resolved.locale;
    if (!hasHour && (hour12 !== undefined || localeOptions.hourCycle !== undefined)) locale=locale.replace(/-hc-h(?:11|12|23|24)(?=-|$)/,'').replace(/-u$/,'');
    const optionsOut = {locale,calendar:created.calendar,numberingSystem:resolved.numberingSystem,timeZone:zone.name};
    if (hasHour) {optionsOut.hourCycle=resolved.hourCycle;optionsOut.hour12=['h11','h12'].includes(resolved.hourCycle);}
    if (dateStyle === undefined && timeStyle === undefined) for (const name of names) if (created.fields[name] !== undefined) optionsOut[name] = created.fields[name];
    if (dateStyle !== undefined) optionsOut.dateStyle=dateStyle;
    if (timeStyle !== undefined) optionsOut.timeStyle=timeStyle;
    return {handle:created.handle,options:optionsOut,bound:undefined};
  }
  function DateTimeFormat(locales = undefined, options = undefined) {
    const target = new.target ? this : Object.create(DateTimeFormat.prototype);
    slots.set(target,initialize(locales,options));markUncloneable(target);
    if (!new.target && this instanceof DateTimeFormat) {
      Object.defineProperty(this,legacy,{value:target});return this;
    }
    return target;
  }
  const methods = {
    resolvedOptions(){return {...receiver(this,true).options};},
    get format(){
      const state=receiver(this,true);
      if (!state.bound) {
        state.bound = (function(value){return host.formatDate(state.handle,value === undefined ? dateNow() : number(value),false);}).bind(undefined);
        Object.defineProperty(state.bound,'name',{value:'',configurable:true});
      }
      return state.bound;
    },
    formatToParts(value){return host.formatDate(receiver(this).handle,value === undefined ? dateNow() : number(value),true);},
    formatRange(start,end){
      const state=receiver(this);if(start === undefined || end === undefined)throw new TypeError('Missing range endpoint');
      const x=+start,y=+end;return host.formatDateRange(state.handle,number(x),number(y),false);
    },
    formatRangeToParts(start,end){
      const state=receiver(this);if(start === undefined || end === undefined)throw new TypeError('Missing range endpoint');
      const x=+start,y=+end;return host.formatDateRange(state.handle,number(x),number(y),true);
    },
  };
  for(const name of Object.keys(methods))Object.defineProperty(DateTimeFormat.prototype,name,{...Object.getOwnPropertyDescriptor(methods,name),enumerable:false});
  Object.defineProperty(DateTimeFormat.prototype,Symbol.toStringTag,{configurable:true,value:'Intl.DateTimeFormat'});
  Object.defineProperty(DateTimeFormat,'prototype',{writable:false});
  const supported = {supportedLocalesOf(locales,options = undefined){
    const requested=canonicalLocales(locales);
    if(options === null)throw new TypeError('Cannot convert null to object');
    option(options === undefined ? Object.create(null) : Object(options),'localeMatcher',['lookup','best fit'],'best fit');
    return host.dateLocale(requested,Object.create(null),true);
  }};
  Object.defineProperty(DateTimeFormat,'supportedLocalesOf',{configurable:true,writable:true,value:supported.supportedLocalesOf});
  for (const [name,required,defaults] of [['toLocaleString','any','all'],['toLocaleDateString','date','date'],['toLocaleTimeString','time','time']]) {
    const method = {[name](locales = undefined, options = undefined){
      const time=dateValue.call(this);
      if(Number.isNaN(time))return 'Invalid Date';
      return host.formatDate(initialize(locales,options,required,defaults).handle,time,false);
    }}[name];
    Object.defineProperty(Date.prototype,name,{value:method,writable:true,configurable:true});
  }
  return DateTimeFormat;
})

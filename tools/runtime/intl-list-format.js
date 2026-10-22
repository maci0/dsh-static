((host, markUncloneable) => {
  'use strict';
  const slots = new WeakMap();
  const object = value => value !== null && (typeof value === 'object' || typeof value === 'function');
  const string = value => {
    if (typeof value === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
    return String(value);
  };
  // Check the Unicode language-id prefix; ICU validates the remaining extension grammar.
  const languagePrefix = /^(?:[a-z]{2,3}|[a-z]{5,8})(?:-[a-z]{4})?(?:-(?:[a-z]{2}|[0-9]{3}))?(?:-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*(?:-[a-z0-9](?:-|$)|$)/i;
  function canonicalLocales(locales) {
    if (locales === undefined) return [];
    if (locales === null) throw new TypeError('Cannot convert null to object');
    const list = typeof locales === 'string' ? [locales] : Object(locales);
    const length = Math.min(Math.max(Math.floor(+list.length || 0), 0), Number.MAX_SAFE_INTEGER);
    const result = [];
    for (let index = 0; index < length; index++) {
      if (!(index in list)) continue;
      const value = list[index];
      if (typeof value !== 'string' && !object(value)) throw new TypeError('Language tag must be a string or object');
      const tag = string(value);
      if (!languagePrefix.test(tag)) throw new RangeError('Invalid language tag: ' + tag);
      const canonical = host.canonicalLocale(tag);
      if (!result.includes(canonical)) result.push(canonical);
    }
    return result;
  }
  function option(options, key, allowed, fallback) {
    const value = options[key];
    if (value === undefined) return fallback;
    const text = string(value);
    if (!allowed.includes(text)) throw new RangeError('Invalid ' + key + ': ' + text);
    return text;
  }
  function state(receiver) {
    const value = slots.get(receiver);
    if (!value) throw new TypeError('Intl.ListFormat method called on incompatible receiver');
    return value;
  }
  function strings(list) {
    const result = [];
    if (list === undefined) return result;
    for (const value of list) {
      if (typeof value !== 'string') throw new TypeError('Iterable yielded a non-string value');
      result.push(value);
    }
    return result;
  }
  class ListFormat {
    constructor(locales = undefined, options = undefined) {
      const requested = canonicalLocales(locales);
      if (options === undefined) options = Object.create(null);
      if (!object(options)) throw new TypeError('Intl.ListFormat options must be an object');
      option(options, 'localeMatcher', ['lookup', 'best fit'], 'best fit');
      const locale = host.listLocale(requested, false);
      const type = option(options, 'type', ['conjunction', 'disjunction', 'unit'], 'conjunction');
      const style = option(options, 'style', ['long', 'short', 'narrow'], 'long');
      const handle = host.createListFormat(locale, ['conjunction', 'disjunction', 'unit'].indexOf(type), ['long', 'short', 'narrow'].indexOf(style));
      slots.set(this, {locale, type, style, handle});
      markUncloneable(this);
    }
    resolvedOptions() {
      const {locale, type, style} = state(this);
      return {locale, type, style};
    }
    format(list) {
      const {handle} = state(this);
      return host.formatList(handle, strings(list), false);
    }
    formatToParts(list) {
      const {handle} = state(this);
      return host.formatList(handle, strings(list), true);
    }
    static supportedLocalesOf(locales, options = undefined) {
      const requested = canonicalLocales(locales);
      if (options === null) throw new TypeError('Cannot convert null to object');
      option(options === undefined ? Object.create(null) : Object(options), 'localeMatcher', ['lookup', 'best fit'], 'best fit');
      return host.listLocale(requested, true);
    }
  }
  Object.defineProperty(ListFormat.prototype, Symbol.toStringTag, {value:'Intl.ListFormat', configurable:true});
  const DateTimeFormat = host.dateTimeFormatFactory(host,markUncloneable,{canonicalLocales,option,string});
  return {ListFormat, DateTimeFormat, getCanonicalLocales(locales) {return canonicalLocales(locales);}};
})

/* Web-platform globals installed before application modules. WHATWG streams
 * come from the unchanged, vendored web-streams-polyfill. This prelude owns
 * encoders, fetch value classes, events, abort signals, crypto and host timers.
 * TextDecoder uses static ICU for multibyte character sets. */
#ifdef SCR_DYNAMIC

#include "scr_runtime.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "quickjs.h"
extern JSValue dsh_async_context_bind(JSContext *,JSValueConst);
#include "scr_text_decoder_labels.h"
#include "scr_text_decoder_data.h"

/* The prelude: one arrow function evaluated at boot and called with a host
 * object (I/O-free today; the host parameter is the seam later slices —
 * encoders, crypto — bridge through). */
static const char web_prelude[] =
    "(host) => {\n"
    "  'use strict';\n"
    "  const g = globalThis;\n"
    "  /* Timers: Node's setTimeout/clearTimeout/setInterval/clearInterval\n"
    "   * for embedded code, bridged onto the SHARED static timer heap\n"
    "   * (host.setTimer/host.clearTimer) — REF'd like Node's (an armed\n"
    "   * timer keeps the process alive), FIFO-ordered against static\n"
    "   * timers on one heap, Node's <1ms clamp. Returns a Timeout-shaped\n"
    "   * object (ref/unref/refresh/close, numeric via toPrimitive) that\n"
    "   * clearTimeout/clearInterval accept alongside plain ids; unref is\n"
    "   * accepted but not honored (the entry stays ref'd — a documented\n"
    "   * approximation). */\n"
    "  class Timeout {\n"
    "    constructor(fn, delay, repeat) {\n"
    "      this._fn = fn;\n"
    "      this._delay = delay;\n"
    "      this._repeat = repeat;\n"
    "      this._id = host.setTimer(fn, delay, repeat);\n"
    "    }\n"
    "    ref() { return this; }\n"
    "    unref() { return this; }\n"
    "    hasRef() { return true; }\n"
    "    refresh() {\n"
    "      host.clearTimer(this._id);\n"
    "      this._id = host.setTimer(this._fn, this._delay, this._repeat);\n"
    "      return this;\n"
    "    }\n"
    "    close() { host.clearTimer(this._id); return this; }\n"
    "    [Symbol.toPrimitive]() { return this._id; }\n"
    "  }\n"
    "  const mkTimer = (fn, ms, args, repeat) => {\n"
    "    if (typeof fn !== 'function') {\n"
    "      throw new TypeError('The \"callback\" argument must be of type function. Received type ' + typeof fn);\n"
    "    }\n"
    "    const cb = args.length === 0 ? fn : () => fn(...args);\n"
    "    return new Timeout(cb, Number(ms), repeat);\n"
    "  };\n"
    "  g.setTimeout = (fn, ms, ...args) => mkTimer(fn, ms, args, false);\n"
    "  g.setInterval = (fn, ms, ...args) => mkTimer(fn, ms, args, true);\n"
    "  g.clearTimeout = (t) => {\n"
    "    if (t === undefined || t === null) return;\n"
    "    const id = typeof t === 'number' ? t : Number(t);\n"
    "    if (Number.isFinite(id)) host.clearTimer(id);\n"
    "  };\n"
    "  g.clearInterval = g.clearTimeout;\n"
    "\n"
    "  const { ReadableStream, WritableStream, TransformStream } = g;\n"
    "  g.Intl = {};\n"

    "\n"
    "\n"
    "  class TextEncoder {\n"
    "    get encoding() { return 'utf-8'; }\n"
    "    encode(input) {\n"
    "      const s = input === undefined ? '' : String(input);\n"
    "      const bytes = [];\n"
    "      for (let i = 0; i < s.length; i++) {\n"
    "        let c = s.charCodeAt(i);\n"
    "        if (c >= 0xd800 && c <= 0xdbff) {\n"
    "          const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;\n"
    "          if (n >= 0xdc00 && n <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (n - 0xdc00); i++; }\n"
    "          else c = 0xfffd;\n"
    "        } else if (c >= 0xdc00 && c <= 0xdfff) c = 0xfffd;\n"
    "        if (c <= 0x7f) bytes.push(c);\n"
    "        else if (c <= 0x7ff) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));\n"
    "        else if (c <= 0xffff) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));\n"
    "        else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));\n"
    "      }\n"
    "      return new Uint8Array(bytes);\n"
    "    }\n"
    "  }\n"
    "\n"
    "  /* The WHATWG utf-8 decoder state machine, exactly (maximal-subpart\n"
    "   * replacement, streaming carry, BOM stripping, fatal mode). */\n"
    "  function decoderOptions(options) {\n"
    "    if (options !== undefined && options !== null && typeof options !== 'object' && typeof options !== 'function') throw Object.assign(new TypeError('The options argument must be an object'), {code:'ERR_INVALID_ARG_TYPE'});\n"
    "  }\n"
    "  class TextDecoder {\n"
    "    constructor(label, options) {\n"
    "      if (typeof label === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');\n"
    "      const l = String(label === undefined ? 'utf-8' : label).replace(/^[\\t\\n\\f\\r ]+|[\\t\\n\\f\\r ]+$/g, '').toLowerCase();\n"
    "      decoderOptions(options);\n"
    "      const info = host.textDecoderInfo(l);\n"
    "      if (info === undefined) throw Object.assign(new RangeError('The \\\"' + l + '\\\" encoding is not supported'), {code:'ERR_ENCODING_NOT_SUPPORTED'});\n"
    "      this._encoding = info[0]; this._kind = info[1]; this._table = info[2];\n"
    "      this._fatal = !!(options && options.fatal);\n"
    "      this._ignoreBOM = !!(options && options.ignoreBOM);\n"
    "      if (this._kind >= 28) this._decoder = host.createTextDecoder(this._encoding, this._fatal, this._ignoreBOM);\n"
    "      this._reset();\n"
    "    }\n"
    "    get encoding() { return this._encoding; }\n"
    "    get fatal() { return this._fatal; }\n"
    "    get ignoreBOM() { return this._ignoreBOM; }\n"
    "    _reset() {\n"
    "      this._cp = 0; this._needed = 0; this._seen = 0; this._lo = 0x80; this._hi = 0xbf;\n"
    "      this._bomPending = this._kind < 0 && !this._ignoreBOM;\n"
    "    }\n"
    "    decode(input, options) {\n"
    "      decoderOptions(options);\n"
    "      const stream = !!(options && options.stream);\n"
    "      let bytes;\n"
    "      if (input === undefined) bytes = new Uint8Array(0);\n"
    "      else if (input instanceof Uint8Array) bytes = input;\n"
    "      else if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) bytes = new Uint8Array(input);\n"
    "      else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);\n"
    "      else throw Object.assign(new TypeError('TextDecoder.decode takes an ArrayBuffer or ArrayBufferView'), {code:'ERR_INVALID_ARG_TYPE'});\n"
    "      if (this._decoder) return host.decodeText(this._decoder, bytes, stream);\n"
    "      const units = [];\n"
    "      const fail = () => {\n"
    "        if (this._fatal) {\n"
    "          const bomPending = this._bomPending;\n"
    "          this._reset();\n"
    "          if (stream) this._bomPending = bomPending;\n"
    "          throw Object.assign(new TypeError('The encoded data was not valid for encoding ' + this._encoding), {code:'ERR_ENCODING_INVALID_ENCODED_DATA'});\n"
    "        }\n"
    "        units.push(0xfffd);\n"
    "      };\n"
    "      const emit = (cp) => {\n"
    "        if (cp <= 0xffff) units.push(cp);\n"
    "        else { cp -= 0x10000; units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)); }\n"
    "      };\n"
    "      for (let i = 0; i < bytes.length; i++) {\n"
    "        const b = bytes[i];\n"
    "        if (this._kind >= 0 && this._kind < 28) {\n"
    "          const cp = b < 0x80 ? b : this._kind === 27 ? 0xf780 + b - 0x80 : this._table[b - 0x80];\n"
    "          if (cp === 0xfffd) fail(); else units.push(cp);\n"
    "          continue;\n"
    "        }\n"
    "        if (this._needed === 0) {\n"
    "          if (b <= 0x7f) { emit(b); continue; }\n"
    "          if (b >= 0xc2 && b <= 0xdf) { this._needed = 1; this._cp = b & 0x1f; }\n"
    "          else if (b >= 0xe0 && b <= 0xef) {\n"
    "            if (b === 0xe0) this._lo = 0xa0;\n"
    "            if (b === 0xed) this._hi = 0x9f;\n"
    "            this._needed = 2; this._cp = b & 0xf;\n"
    "          } else if (b >= 0xf0 && b <= 0xf4) {\n"
    "            if (b === 0xf0) this._lo = 0x90;\n"
    "            if (b === 0xf4) this._hi = 0x8f;\n"
    "            this._needed = 3; this._cp = b & 0x7;\n"
    "          } else fail();\n"
    "          continue;\n"
    "        }\n"
    "        if (b < this._lo || b > this._hi) {\n"
    "          this._cp = 0; this._needed = 0; this._seen = 0; this._lo = 0x80; this._hi = 0xbf;\n"
    "          fail();\n"
    "          i--; // reprocess as a sequence start\n"
    "          continue;\n"
    "        }\n"
    "        this._lo = 0x80; this._hi = 0xbf;\n"
    "        this._cp = (this._cp << 6) | (b & 0x3f);\n"
    "        if (++this._seen === this._needed) {\n"
    "          emit(this._cp);\n"
    "          this._cp = 0; this._needed = 0; this._seen = 0;\n"
    "        }\n"
    "      }\n"
    "      if (!stream && this._needed !== 0) {\n"
    "        this._cp = 0; this._needed = 0; this._seen = 0; this._lo = 0x80; this._hi = 0xbf;\n"
    "        fail();\n"
    "      }\n"
    "      let start = 0;\n"
    "      if (this._bomPending && units.length > 0) {\n"
    "        this._bomPending = false;\n"
    "        if (units[0] === 0xfeff) start = 1;\n"
    "      }\n"
    "      let s = '';\n"
    "      for (let i = start; i < units.length; i += 4096) {\n"
    "        s += String.fromCharCode.apply(null, units.slice(i, i + 4096));\n"
    "      }\n"
    "      if (!stream) this._reset();\n"
    "      return s;\n"
    "    }\n"
    "  }\n"
    "\n"
    "  class TextDecoderStream extends g.TransformStream {\n"
    "    constructor(label, options) {\n"
    "      const dec = new TextDecoder(label, options);\n"
    "      super({\n"
    "        transform(chunk, c) {\n"
    "          const s = dec.decode(chunk, { stream: true });\n"
    "          if (s !== '') c.enqueue(s);\n"
    "        },\n"
    "        flush(c) {\n"
    "          const s = dec.decode();\n"
    "          if (s !== '') c.enqueue(s);\n"
    "        },\n"
    "      });\n"
    "      this._dec = dec;\n"
    "    }\n"
    "    get encoding() { return this._dec.encoding; }\n"
    "    get fatal() { return this._dec.fatal; }\n"
    "    get ignoreBOM() { return this._dec.ignoreBOM; }\n"
    "  }\n"
    "\n"
    "  /* application/x-www-form-urlencoded serializer/parser (URLSearchParams). */\n"
    "  const FORM_SAFE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789*-._';\n"
    "  const formEncode = (s) => {\n"
    "    const bytes = new TextEncoder().encode(s);\n"
    "    let out = '';\n"
    "    for (let i = 0; i < bytes.length; i++) {\n"
    "      const b = bytes[i];\n"
    "      const ch = String.fromCharCode(b);\n"
    "      if (b === 0x20) out += '+';\n"
    "      else if (FORM_SAFE.indexOf(ch) >= 0) out += ch;\n"
    "      else out += '%' + (b < 16 ? '0' : '') + b.toString(16).toUpperCase();\n"
    "    }\n"
    "    return out;\n"
    "  };\n"
    "  const formDecode = (s) => {\n"
    "    const bytes = [];\n"
    "    for (let i = 0; i < s.length; i++) {\n"
    "      const ch = s[i];\n"
    "      if (ch === '+') bytes.push(0x20);\n"
    "      else if (ch === '%' && i + 2 < s.length && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) {\n"
    "        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));\n"
    "        i += 2;\n"
    "      } else {\n"
    "        const enc = new TextEncoder().encode(ch);\n"
    "        for (let j = 0; j < enc.length; j++) bytes.push(enc[j]);\n"
    "      }\n"
    "    }\n"
    "    return new TextDecoder().decode(new Uint8Array(bytes));\n"
    "  };\n"
    "\n"
    "  class URLSearchParams {\n"
    "    constructor(init) {\n"
    "      this._pairs = [];\n"
    "      if (init === undefined || init === null) return;\n"
    "      if (init instanceof URLSearchParams) {\n"
    "        for (const [k, v] of init._pairs) this._pairs.push([k, v]);\n"
    "        return;\n"
    "      }\n"
    "      if (typeof init === 'string') {\n"
    "        let s = init;\n"
    "        if (s.startsWith('?')) s = s.slice(1);\n"
    "        if (s === '') return;\n"
    "        for (const part of s.split('&')) {\n"
    "          if (part === '') continue;\n"
    "          const eq = part.indexOf('=');\n"
    "          if (eq < 0) this._pairs.push([formDecode(part), '']);\n"
    "          else this._pairs.push([formDecode(part.slice(0, eq)), formDecode(part.slice(eq + 1))]);\n"
    "        }\n"
    "        return;\n"
    "      }\n"
    "      if (typeof init === 'object') {\n"
    "        if (typeof init[Symbol.iterator] === 'function') {\n"
    "          for (const pair of init) {\n"
    "            const p = [...pair];\n"
    "            if (p.length !== 2) throw new TypeError('URLSearchParams sequence init entries must be [name, value] pairs');\n"
    "            this._pairs.push([String(p[0]), String(p[1])]);\n"
    "          }\n"
    "        } else {\n"
    "          for (const k of Object.keys(init)) this._pairs.push([String(k), String(init[k])]);\n"
    "        }\n"
    "        return;\n"
    "      }\n"
    "      throw new TypeError('unsupported URLSearchParams init');\n"
    "    }\n"
    "    get size() { return this._pairs.length; }\n"
    "    append(name, value) { this._pairs.push([String(name), String(value)]); }\n"
    "    delete(name, value) {\n"
    "      name = String(name);\n"
    "      const hasValue = value !== undefined;\n"
    "      if (hasValue) value = String(value);\n"
    "      this._pairs = this._pairs.filter(([k, v]) => k !== name || (hasValue && v !== value));\n"
    "    }\n"
    "    get(name) {\n"
    "      name = String(name);\n"
    "      for (const [k, v] of this._pairs) if (k === name) return v;\n"
    "      return null;\n"
    "    }\n"
    "    getAll(name) {\n"
    "      name = String(name);\n"
    "      const out = [];\n"
    "      for (const [k, v] of this._pairs) if (k === name) out.push(v);\n"
    "      return out;\n"
    "    }\n"
    "    has(name, value) {\n"
    "      name = String(name);\n"
    "      const hasValue = value !== undefined;\n"
    "      if (hasValue) value = String(value);\n"
    "      for (const [k, v] of this._pairs) if (k === name && (!hasValue || v === value)) return true;\n"
    "      return false;\n"
    "    }\n"
    "    set(name, value) {\n"
    "      name = String(name);\n"
    "      value = String(value);\n"
    "      let found = false;\n"
    "      const next = [];\n"
    "      for (const pair of this._pairs) {\n"
    "        if (pair[0] !== name) { next.push(pair); continue; }\n"
    "        if (!found) { next.push([name, value]); found = true; }\n"
    "      }\n"
    "      if (!found) next.push([name, value]);\n"
    "      this._pairs = next;\n"
    "    }\n"
    "    sort() {\n"
    "      // stable sort by name (code units), preserving value order per name\n"
    "      this._pairs = this._pairs\n"
    "        .map((p, i) => [p, i])\n"
    "        .sort((a, b) => (a[0][0] < b[0][0] ? -1 : a[0][0] > b[0][0] ? 1 : a[1] - b[1]))\n"
    "        .map((x) => x[0]);\n"
    "    }\n"
    "    toString() {\n"
    "      return this._pairs.map(([k, v]) => formEncode(k) + '=' + formEncode(v)).join('&');\n"
    "    }\n"
    "    forEach(fn, thisArg) {\n"
    "      for (const [k, v] of this._pairs.slice()) fn.call(thisArg, v, k, this);\n"
    "    }\n"
    "    *entries() { for (const [k, v] of this._pairs) yield [k, v]; }\n"
    "    *keys() { for (const [k] of this._pairs) yield k; }\n"
    "    *values() { for (const [, v] of this._pairs) yield v; }\n"
    "    [Symbol.iterator]() { return this.entries(); }\n"
    "  }\n"
    "\n"
    "  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';\n"
    "  const invalidChar = (op) => {\n"
    "    const e = new Error(\"Invalid character\");\n"
    "    e.name = 'InvalidCharacterError';\n"
    "    return e;\n"
    "  };\n"
    "  const btoa = (data) => {\n"
    "    const s = String(data);\n"
    "    let out = '';\n"
    "    for (let i = 0; i < s.length; i += 3) {\n"
    "      const c0 = s.charCodeAt(i), c1 = i + 1 < s.length ? s.charCodeAt(i + 1) : NaN, c2 = i + 2 < s.length ? s.charCodeAt(i + 2) : NaN;\n"
    "      if (c0 > 0xff || c1 > 0xff || c2 > 0xff) throw invalidChar('btoa');\n"
    "      const n = (c0 << 16) | ((c1 || 0) << 8) | (c2 || 0);\n"
    "      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] +\n"
    "        (Number.isNaN(c1) ? '=' : B64[(n >> 6) & 63]) +\n"
    "        (Number.isNaN(c2) ? '=' : B64[n & 63]);\n"
    "    }\n"
    "    return out;\n"
    "  };\n"
    "  const atob = (data) => {\n"
    "    // forgiving-base64: strip ASCII whitespace, then up to two trailing '='\n"
    "    let s = String(data).replace(/[\\t\\n\\f\\r ]+/g, '');\n"
    "    if (s.length % 4 === 0) s = s.replace(/={1,2}$/, '');\n"
    "    if (s.length % 4 === 1) throw invalidChar('atob');\n"
    "    let out = '';\n"
    "    let buf = 0, bits = 0;\n"
    "    for (let i = 0; i < s.length; i++) {\n"
    "      const v = B64.indexOf(s[i]);\n"
    "      if (v < 0) throw invalidChar('atob');\n"
    "      buf = (buf << 6) | v;\n"
    "      bits += 6;\n"
    "      if (bits >= 8) {\n"
    "        bits -= 8;\n"
    "        out += String.fromCharCode((buf >> bits) & 0xff);\n"
    "      }\n"
    "    }\n"
    "    return out;\n"
    "  };\n"
    "\n"
    "  /* Headers: lowercase names, combine-on-append, sorted iteration. */\n"
    "  const HDR_TOKEN = /^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$/;\n"
    "  const normValue = (v) => String(v).replace(/^[\\t\\n\\r ]+|[\\t\\n\\r ]+$/g, '');\n"
    "  class Headers {\n"
    "    constructor(init) {\n"
    "      this._map = new Map(); // lowercased name -> [values]\n"
    "      if (init === undefined || init === null) return;\n"
    "      if (init instanceof Headers) {\n"
    "        for (const [k, vs] of init._map) this._map.set(k, vs.slice());\n"
    "        return;\n"
    "      }\n"
    "      if (typeof init === 'object' && typeof init[Symbol.iterator] === 'function') {\n"
    "        for (const pair of init) {\n"
    "          const p = [...pair];\n"
    "          if (p.length !== 2) throw new TypeError('Headers sequence init entries must be [name, value] pairs');\n"
    "          this.append(p[0], p[1]);\n"
    "        }\n"
    "        return;\n"
    "      }\n"
    "      if (typeof init === 'object') {\n"
    "        for (const k of Object.keys(init)) this.append(k, init[k]);\n"
    "        return;\n"
    "      }\n"
    "      throw new TypeError('unsupported Headers init');\n"
    "    }\n"
    "    _check(name) {\n"
    "      const n = String(name).toLowerCase();\n"
    "      if (!HDR_TOKEN.test(n)) throw new TypeError(`Invalid header name: \"${name}\"`);\n"
    "      return n;\n"
    "    }\n"
    "    append(name, value) {\n"
    "      const n = this._check(name);\n"
    "      const list = this._map.get(n);\n"
    "      if (list) list.push(normValue(value));\n"
    "      else this._map.set(n, [normValue(value)]);\n"
    "    }\n"
    "    set(name, value) { this._map.set(this._check(name), [normValue(value)]); }\n"
    "    get(name) {\n"
    "      const list = this._map.get(this._check(name));\n"
    "      return list ? list.join(', ') : null;\n"
    "    }\n"
    "    has(name) { return this._map.has(this._check(name)); }\n"
    "    delete(name) { this._map.delete(this._check(name)); }\n"
    "    getSetCookie() {\n"
    "      const list = this._map.get('set-cookie');\n"
    "      return list ? list.slice() : [];\n"
    "    }\n"
    "    _sorted() {\n"
    "      return [...this._map.keys()].sort().map((k) => [k, this._map.get(k).join(', ')]);\n"
    "    }\n"
    "    forEach(fn, thisArg) {\n"
    "      for (const [k, v] of this._sorted()) fn.call(thisArg, v, k, this);\n"
    "    }\n"
    "    *entries() { for (const p of this._sorted()) yield p; }\n"
    "    *keys() { for (const [k] of this._sorted()) yield k; }\n"
    "    *values() { for (const [, v] of this._sorted()) yield v; }\n"
    "    [Symbol.iterator]() { return this.entries(); }\n"
    "  }\n"
    "\n"
    /* Event + EventTarget + CustomEvent — the dyn event plumbing Node
     * exposes as globals since v15. Synchronous dispatch on one target
     * (no tree, no phases — composedPath answers []), once/capture-shaped
     * options accepted, handleEvent objects honored, dispatchEvent
     * answers !defaultPrevented. undici's fileapi/websocket classes
     * extend Event at LOAD. */
    "  class Event {\n"
    "    constructor(type, init) {\n"
    "      if (arguments.length === 0) throw new TypeError(\"Failed to construct 'Event': 1 argument required, but only 0 present.\");\n"
    "      this._type = String(type);\n"
    "      this.bubbles = !!(init && init.bubbles);\n"
    "      this.cancelable = !!(init && init.cancelable);\n"
    "      this.composed = !!(init && init.composed);\n"
    "      this.defaultPrevented = false;\n"
    "      this.target = null;\n"
    "      this.currentTarget = null;\n"
    "      this.srcElement = null;\n"
    "      this.eventPhase = 0;\n"
    "      this.isTrusted = false;\n"
    "      this.returnValue = true;\n"
    "      this.timeStamp = Date.now();\n"
    "      this._stopImmediate = false;\n"
    "      for (const name of Object.keys(this)) Object.defineProperty(this, name, {enumerable:false});\n"
    "    }\n"
    "    get type() { return this._type; }\n"
    "    preventDefault() { if (this.cancelable) { this.defaultPrevented = true; this.returnValue = false; } }\n"
    "    stopPropagation() {}\n"
    "    stopImmediatePropagation() { this._stopImmediate = true; }\n"
    "    composedPath() { return []; }\n"
    "  }\n"
    "  Object.defineProperty(Event.prototype, Symbol.toStringTag, {value:'Event', configurable:true});\n"
    "  Event.NONE = 0; Event.CAPTURING_PHASE = 1; Event.AT_TARGET = 2; Event.BUBBLING_PHASE = 3;\n"
    "  class CustomEvent extends Event {\n"
    "    constructor(type, init) {\n"
    "      super(type, init);\n"
    "      this.detail = init !== null && init !== undefined && init.detail !== undefined ? init.detail : null;\n"
    "    }\n"
    "  }\n"
    "  class EventTarget {\n"
    "    constructor() { this._et = Object.create(null); }\n"
    "    addEventListener(type, listener, options) {\n"
    "      if (listener === null || listener === undefined) return;\n"
    "      const t = String(type);\n"
    "      const once = !!(options !== null && typeof options === 'object' && options.once);\n"
    "      const list = this._et[t] || (this._et[t] = []);\n"
    "      for (const e of list) { if (e.listener === listener) return; }\n"
    "      list.push({ listener, once });\n"
    "    }\n"
    "    removeEventListener(type, listener) {\n"
    "      const list = this._et[String(type)];\n"
    "      if (!list) return;\n"
    "      const i = list.findIndex((e) => e.listener === listener);\n"
    "      if (i >= 0) list.splice(i, 1);\n"
    "    }\n"
    "    dispatchEvent(event) {\n"
    "      if (!(event instanceof Event)) throw new TypeError('The \"event\" argument must be an instance of Event.');\n"
    "      event.target = this;\n"
    "      event.currentTarget = this;\n"
    "      event.eventPhase = Event.AT_TARGET;\n"
    "      const list = this._et[event.type];\n"
    "      if (list) {\n"
    "        for (const e of [...list]) {\n"
    "          if (event._stopImmediate) break;\n"
    "          if (e.once) this.removeEventListener(event.type, e.listener);\n"
    "          if (typeof e.listener === 'function') e.listener.call(this, event);\n"
    "          else if (e.listener !== null && typeof e.listener.handleEvent === 'function') e.listener.handleEvent(event);\n"
    "        }\n"
    "      }\n"
    "      event.eventPhase = Event.NONE;\n"
    "      event.currentTarget = null;\n"
    "      return !event.defaultPrevented;\n"
    "    }\n"
    "  }\n"
    "\n"
    /* Blob + File — the WHATWG classes Node exposes as globals (and
     * re-exports from node:buffer) since v18. Bytes concatenate at
     * construction (strings through TextEncoder, views copied, nested
     * Blobs flattened); type normalizes per spec (printable-ASCII-only,
     * lowercased, else ""); slice carries WHATWG's negative-index
     * clamping; stream() rides the prelude's own ReadableStream. undici
     * (in embedded graphs) extends buffer.Blob at load. */
    "  const blobBytesOf = (parts) => {\n"
    "    const chunks = [];\n"
    "    let total = 0;\n"
    "    for (const p of parts) {\n"
    "      let u8;\n"
    "      if (typeof p === 'string') u8 = new TextEncoder().encode(p);\n"
    "      else if (p instanceof Blob) u8 = p._bytes;\n"
    "      else if (p instanceof ArrayBuffer) u8 = new Uint8Array(p.slice(0));\n"
    "      else if (ArrayBuffer.isView(p)) u8 = new Uint8Array(p.buffer.slice(p.byteOffset, p.byteOffset + p.byteLength));\n"
    "      else u8 = new TextEncoder().encode(String(p));\n"
    "      chunks.push(u8);\n"
    "      total += u8.length;\n"
    "    }\n"
    "    const out = new Uint8Array(total);\n"
    "    let off = 0;\n"
    "    for (const c of chunks) { out.set(c, off); off += c.length; }\n"
    "    return out;\n"
    "  };\n"
    "  const blobTypeOf = (t) => {\n"
    "    const s = String(t);\n"
    "    for (let i = 0; i < s.length; i++) {\n"
    "      const c = s.charCodeAt(i);\n"
    "      if (c < 0x20 || c > 0x7e) return '';\n"
    "    }\n"
    "    return s.toLowerCase();\n"
    "  };\n"
    "  class Blob {\n"
    "    constructor(parts = [], options = {}) {\n"
    "      if (typeof parts !== 'object' || parts === null || typeof parts[Symbol.iterator] !== 'function') {\n"
    "        throw new TypeError('The \"sources\" argument must be an instance of Iterable. Received ' + (parts === null ? 'null' : typeof parts));\n"
    "      }\n"
    "      this._bytes = blobBytesOf([...parts]);\n"
    "      this._type = options !== null && options !== undefined && options.type !== undefined ? blobTypeOf(options.type) : '';\n"
    "    }\n"
    "    get size() { return this._bytes.length; }\n"
    "    get type() { return this._type; }\n"
    "    async arrayBuffer() {\n"
    "      return this._bytes.buffer.slice(this._bytes.byteOffset, this._bytes.byteOffset + this._bytes.byteLength);\n"
    "    }\n"
    "    async bytes() { return new Uint8Array(this._bytes); }\n"
    "    async text() { return new TextDecoder().decode(this._bytes); }\n"
    "    slice(start, end, contentType) {\n"
    "      const size = this._bytes.length;\n"
    "      let s = start === undefined ? 0 : Math.trunc(Number(start) || 0);\n"
    "      s = s < 0 ? Math.max(size + s, 0) : Math.min(s, size);\n"
    "      let e = end === undefined ? size : Math.trunc(Number(end) || 0);\n"
    "      e = e < 0 ? Math.max(size + e, 0) : Math.min(e, size);\n"
    "      const b = new Blob([], contentType === undefined ? {} : { type: contentType });\n"
    "      b._bytes = this._bytes.slice(s, Math.max(e, s));\n"
    "      return b;\n"
    "    }\n"
    "    stream() {\n"
    "      const bytes = this._bytes;\n"
    "      return new ReadableStream({\n"
    "        start(c) {\n"
    "          if (bytes.length > 0) c.enqueue(new Uint8Array(bytes));\n"
    "          c.close();\n"
    "        },\n"
    "      });\n"
    "    }\n"
    "    get [Symbol.toStringTag]() { return 'Blob'; }\n"
    "  }\n"
    "  class File extends Blob {\n"
    "    constructor(fileBits, fileName, options = {}) {\n"
    "      if (arguments.length < 2) throw new TypeError('The \"fileName\" argument must be specified');\n"
    "      super(fileBits, options);\n"
    "      this._name = String(fileName);\n"
    "      this._lastModified = options !== null && options !== undefined && options.lastModified !== undefined ? Number(options.lastModified) : Date.now();\n"
    "    }\n"
    "    get name() { return this._name; }\n"
    "    get lastModified() { return this._lastModified; }\n"
    "    get webkitRelativePath() { return ''; }\n"
    "    get [Symbol.toStringTag]() { return 'File'; }\n"
    "  }\n"
    "\n"
    "  g.TextEncoder = TextEncoder;\n"
    "  g.TextDecoder = TextDecoder;\n"
    "  g.TextDecoderStream = TextDecoderStream;\n"
    "  g.URLSearchParams = URLSearchParams;\n"
    "  g.btoa = btoa;\n"
    "  g.atob = atob;\n"
    "  g.Headers = Headers;\n"
    "  g.Blob = Blob;\n"
    "  g.File = File;\n"
    "  g.Event = Event;\n"
    "  g.CustomEvent = CustomEvent;\n"
    "  g.EventTarget = EventTarget;\n"
    "\n"
    "  /* DOMException + AbortController/AbortSignal: pure JS state, with the\n"
    "   * ONE host hook AbortSignal.timeout needs (host.timer arms a one-shot\n"
    "   * island timer — unref'd like Node's, so an armed timeout never keeps\n"
    "   * the process alive). Default abort reasons match Node exactly:\n"
    "   * DOMException AbortError 'This operation was aborted' and\n"
    "   * TimeoutError 'The operation was aborted due to timeout'. */\n"
    "  const DOM_CODES = {\n"
    "    IndexSizeError: 1, HierarchyRequestError: 3, WrongDocumentError: 4,\n"
    "    InvalidCharacterError: 5, NoModificationAllowedError: 7, NotFoundError: 8,\n"
    "    NotSupportedError: 9, InUseAttributeError: 10, InvalidStateError: 11,\n"
    "    SyntaxError: 12, InvalidModificationError: 13, NamespaceError: 14,\n"
    "    InvalidAccessError: 15, TypeMismatchError: 17, SecurityError: 18,\n"
    "    NetworkError: 19, AbortError: 20, URLMismatchError: 21,\n"
    "    QuotaExceededError: 22, TimeoutError: 23, InvalidNodeTypeError: 24,\n"
    "    DataCloneError: 25,\n"
    "  };\n"
    "  class DOMException extends Error {\n"
    "    constructor(message, name) {\n"
    "      super(message === undefined ? '' : String(message));\n"
    "      this.name = name === undefined ? 'Error' : String(name);\n"
    "    }\n"
    "    get code() { return DOM_CODES[this.name] || 0; }\n"
    "  }\n"
    "\n"
    "  Object.defineProperty(DOMException.prototype, Symbol.toStringTag, {value:'DOMException', configurable:true});\n"
    "  const resistStopPropagation = Symbol('resistStopPropagation');\n"
    "  const abortEvent = signal => Object.assign(new Event('abort'), {target:signal, currentTarget:signal, srcElement:signal, eventPhase:Event.AT_TARGET, isTrusted:true});\n"
    "  const mkAbortError = () => new DOMException('This operation was aborted', 'AbortError');\n"
    "  const abortSignals = new WeakSet();\n"
    "  const mkSignal = () => {\n"
    "    const s = Object.create(AbortSignal.prototype);\n"
    "    s._aborted = false;\n"
    "    s._reason = undefined;\n"
    "    s._onabort = null;\n"
    "    s._listeners = [];\n"
    "    abortSignals.add(s);\n"
    "    return s;\n"
    "  };\n"
    "  /* Fires listeners in registration order (onabort first), each once-\n"
    "   * unregistered BEFORE its call like EventTarget; a throwing listener\n"
    "   * doesn't stop the others — the first error rethrows at the end. */\n"
    "  const signalAbort = (s, reason) => {\n"
    "    if (s._aborted) return;\n"
    "    s._aborted = true;\n"
    "    s._reason = reason === undefined ? mkAbortError() : reason;\n"
    "    const ev = abortEvent(s);\n"
    "    let firstErr;\n"
    "    let threw = false;\n"
    "    if (s._onabort !== null) {\n"
    "      try { s._onabort.call(s, ev); } catch (e) { firstErr = e; threw = true; }\n"
    "    }\n"
    "    for (const l of s._listeners.slice()) {\n"
    "      if (ev._stopImmediate && !l.resist) continue;\n"
    "      if (l.once) s.removeEventListener('abort', l.fn);\n"
    "      try { l.fn.call(s, ev); ev.currentTarget = null; ev.eventPhase = Event.NONE; } catch (e) { if (!threw) { firstErr = e; threw = true; } }\n"
    "    }\n"
    "    ev.currentTarget = null; ev.eventPhase = Event.NONE;\n"
    "    if (threw) throw firstErr;\n"
    "  };\n"
    "\n"
    "  class AbortSignal {\n"
    "    constructor() { throw new TypeError('Illegal constructor'); }\n"
    "    get aborted() { return this._aborted; }\n"
    "    get reason() { return this._reason; }\n"
    "    get onabort() { return this._onabort; }\n"
    "    set onabort(fn) { this._onabort = typeof fn === 'function' ? fn : null; }\n"
    "    throwIfAborted() { if (this._aborted) throw this._reason; }\n"
    "    addEventListener(type, fn, options) {\n"
    "      if (String(type) !== 'abort' || typeof fn !== 'function') return;\n"
    "      const once = options !== undefined && options !== null && !!options.once;\n"
    "      this._listeners.push({ fn, once, resist:!!(options && options[resistStopPropagation]) });\n"
    "    }\n"
    "    removeEventListener(type, fn) {\n"
    "      if (String(type) !== 'abort') return;\n"
    "      const i = this._listeners.findIndex((l) => l.fn === fn);\n"
    "      if (i >= 0) this._listeners.splice(i, 1);\n"
    "    }\n"
    "    static abort(reason) {\n"
    "      const s = mkSignal();\n"
    "      s._aborted = true;\n"
    "      s._reason = reason === undefined ? mkAbortError() : reason;\n"
    "      return s;\n"
    "    }\n"
    "    static timeout(ms) {\n"
    "      const s = mkSignal();\n"
    "      host.timer(() => {\n"
    "        signalAbort(s, new DOMException('The operation was aborted due to timeout', 'TimeoutError'));\n"
    "      }, Number(ms));\n"
    "      return s;\n"
    "    }\n"
    "    static any(signals) {\n"
    "      const list = [...signals];\n"
    "      const s = mkSignal();\n"
    "      for (const src of list) {\n"
    "        if (!(src instanceof AbortSignal)) throw new TypeError('AbortSignal.any takes AbortSignals');\n"
    "        if (src._aborted) {\n"
    "          s._aborted = true;\n"
    "          s._reason = src._reason;\n"
    "          return s;\n"
    "        }\n"
    "      }\n"
    "      const handlers = [];\n"
    "      for (const src of list) {\n"
    "        const h = () => {\n"
    "          for (const [sig, fn] of handlers) sig.removeEventListener('abort', fn);\n"
    "          signalAbort(s, src._reason);\n"
    "        };\n"
    "        handlers.push([src, h]);\n"
    "        src.addEventListener('abort', h);\n"
    "      }\n"
    "      return s;\n"
    "    }\n"
    "  }\n"
    "\n"
    "  class AbortController {\n"
    "    constructor() { this._signal = mkSignal(); }\n"
    "    get signal() { return this._signal; }\n"
    "    abort(reason) { signalAbort(this._signal, reason); }\n"
    "  }\n"
    "\n"
    "  g.DOMException = DOMException;\n"
    "  g.AbortSignal = AbortSignal;\n"
    "  g.AbortController = AbortController;\n"
    "  g[Symbol.for('dsh.add-abort-listener')] = function addAbortListener(signal, listener) {\n"
    "    const invalid = name => Object.assign(new TypeError('Invalid ' + name + ' argument'), {code:'ERR_INVALID_ARG_TYPE'});\n"
    "    if (signal === null || typeof signal !== 'object' || !('aborted' in signal)) throw invalid('signal');\n"
    "    if (typeof listener !== 'function') throw invalid('listener');\n"
    "    let remove;\n"
    "    if (signal.aborted) {\n"
    "      let disposed = false;\n"
    "      queueMicrotask(() => {\n"
    "        if (disposed) return;\n"
    "        const event = abortEvent(signal);\n"
    "        try { listener(event); } finally { event.currentTarget = null; event.eventPhase = Event.NONE; }\n"
    "      });\n"
    "      remove = () => { disposed = true; };\n"
    "    } else {\n"
    "      signal.addEventListener('abort', listener, {once:true, [resistStopPropagation]:true});\n"
    "      remove = () => signal.removeEventListener('abort', listener);\n"
    "    }\n"
    "    return {__proto__:null, [Symbol.dispose]() { remove?.(); remove = undefined; }};\n"
    "  };\n"
    "\n"
    "  const abortedResources = new FinalizationRegistry(handle => handle[Symbol.dispose]());\n"
    "  g[Symbol.for('dsh.aborted')] = async function aborted(signal, resource) {\n"
    "    const invalid = name => Object.assign(new TypeError('Invalid ' + name + ' argument'), {code:'ERR_INVALID_ARG_TYPE'});\n"
    "    if (!abortSignals.has(signal)) throw invalid('signal');\n"
    "    if (resource === null || (typeof resource !== 'object' && typeof resource !== 'function')) throw invalid('resource');\n"
    "    if (signal.aborted) return Promise.resolve();\n"
    "    const weak = new WeakRef(resource), token = {};\n"
    "    return new Promise(resolve => {\n"
    "      const handle = g[Symbol.for('dsh.add-abort-listener')](signal, event => {\n"
    "        abortedResources.unregister(token);\n"
    "        if (weak.deref() !== undefined) resolve(event);\n"
    "      });\n"
    "      abortedResources.register(resource, handle, token);\n"
    "    });\n"
    "  };\n"
    "  /* Structured clone preserves graph identities and native backing stores.\n"
    "   * ArrayBuffer transfer copies before detaching the source; SharedArrayBuffer\n"
    "   * clones retain process-owned storage. Ports move through native packets. */\n"
    "  const uncloneable = new WeakSet(), untransferable = new WeakSet(), cloneHandlers = new WeakMap();\n"
    "  const nativeSerializers = new WeakMap(), nativeDeserializers = new Map();\n"
    "  const transferValidators = new WeakMap();\n"
    "  const mark = (set, value) => { if (value !== null && (typeof value === 'object' || typeof value === 'function')) set.add(value); };\n"
    "  const cloneMarkers = Object.freeze({\n"
    "    markAsUncloneable: value => mark(uncloneable, value),\n"
    "    markAsUntransferable: value => { mark(untransferable, value); host.markBufferUntransferable(value); },\n"
    "    isMarkedAsUntransferable: value => untransferable.has(value),\n"
    "    registerClone: (value, callback) => cloneHandlers.set(value, callback),\n"
    "    registerTransfer: (value, validate) => transferValidators.set(value, validate),\n"
    "    registerSerializer: (value, kind, callback) => nativeSerializers.set(value, () => [kind, callback()]),\n"
    "    registerDeserializer: (kind, callback) => nativeDeserializers.set(kind, callback),\n"
    "  });\n"
    "  g[Symbol.for('dsh.clone-markers')] = cloneMarkers;\n"
    "  for (const [key,value] of Object.entries(host.listFormatFactory(host,cloneMarkers.markAsUncloneable))) {\n"
    "    Object.defineProperty(g.Intl,key,{value,writable:true,configurable:true});\n"
    "  }\n"
    "  const checkCloneable = value => { if (uncloneable.has(value)) throw new DOMException('Cannot clone object of unsupported type.', 'DataCloneError'); };\n"
    "  const scErr = (m) => { const e = new TypeError(m); e.code = 'ERR_INVALID_ARG_TYPE'; return e; };\n"
    "  const typedArrayCtors = [Uint8ClampedArray, Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array, BigUint64Array, Float16Array, Float32Array, Float64Array];\n"
    "  const typedPrototype = Object.getPrototypeOf(Uint8Array.prototype);\n"
    "  const getters = prototype => Object.fromEntries(['buffer', 'byteOffset', 'byteLength'].map(key => [key, Object.getOwnPropertyDescriptor(prototype, key).get]));\n"
    "  const typedGetters = getters(typedPrototype), dataGetters = getters(DataView.prototype);\n"
    "  const typedLength = Object.getOwnPropertyDescriptor(typedPrototype, 'length').get;\n"
    "  const isView = ArrayBuffer.isView;\n"
    "  const viewInfo = value => {\n"
    "    const type = host.arrayViewType(value), access = type < 0 ? dataGetters : typedGetters;\n"
    "    return {type, buffer:access.buffer.call(value), offset:access.byteOffset.call(value), length:type < 0 ? access.byteLength.call(value) : typedLength.call(value)};\n"
    "  };\n"
    "  const errorCtors = {Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError};\n"
    "  const scClone = (v, memo) => {\n"
    "    switch (typeof v) {\n"
    "    case 'undefined': case 'boolean': case 'number': case 'string': case 'bigint':\n"
    "      return v;\n"
    "    case 'symbol':\n"
    "      throw new DOMException('symbol could not be cloned.', 'DataCloneError');\n"
    "    case 'function':\n"
    "      throw new DOMException(String(v) + ' could not be cloned.', 'DataCloneError');\n"
    "    }\n"
    "    if (v === null) return null;\n"
    "    const validateTransfer = transferValidators.get(v);\n"
    "    if (validateTransfer) {\n"
    "      validateTransfer(false);\n"
    "      if (!memo.has(v)) throw new DOMException('Object that needs transfer was found in message but not listed in transferList', 'DataCloneError');\n"
    "      return v;\n"
    "    }\n"
    "    const seen = memo.get(v);\n"
    "    if (seen !== undefined) return seen;\n"
    "    const remember = copy => { memo.set(v, copy); return copy; };\n"
    "    const cloneNative = cloneHandlers.get(v);\n"
    "    if (cloneNative) { checkCloneable(v); return remember(cloneNative()); }\n"
    "    if (v instanceof Date) return remember(new Date(v.getTime()));\n"
    "    if (v instanceof RegExp) return remember(new RegExp(v.source, v.flags));\n"
    "    if (v instanceof DOMException) { checkCloneable(v); return remember(new DOMException(v.message, v.name)); }\n"
    "    if (host.arrayBufferKind(v)) {\n"
    "      try { return remember(host.cloneArrayBuffer(v)); }\n"
    "      catch (error) { if (error instanceof TypeError) throw new DOMException(error.message, 'DataCloneError'); throw error; }\n"
    "    }\n"
    "    if (isView(v)) {\n"
    "      let info;\n"
    "      try { info = viewInfo(v); } catch (error) { throw new DOMException(error.message, 'DataCloneError'); }\n"
    "      const constructor = info.type < 0 ? DataView : typedArrayCtors[info.type];\n"
    "      return remember(new constructor(scClone(info.buffer, memo), info.offset, info.length));\n"
    "    }\n"
    "    if (typeof g.Blob === 'function' && v instanceof g.Blob) { checkCloneable(v); return v; }\n"
    "    if (v instanceof Map) {\n"
    "      const m = new Map();\n"
    "      memo.set(v, m);\n"
    "      for (const [k, val] of v) m.set(scClone(k, memo), scClone(val, memo));\n"
    "      return m;\n"
    "    }\n"
    "    if (v instanceof Set) {\n"
    "      const s = new Set();\n"
    "      memo.set(v, s);\n"
    "      for (const val of v) s.add(scClone(val, memo));\n"
    "      return s;\n"
    "    }\n"
    "    if (Array.isArray(v)) {\n"
    "      const a = new Array(v.length);\n"
    "      memo.set(v, a);\n"
    "      for (const k of Object.keys(v)) Object.defineProperty(a, k, {value:scClone(v[k], memo), enumerable:true, writable:true, configurable:true});\n"
    "      return a;\n"
    "    }\n"
    "    if (v instanceof Number) return remember(new Number(Number.prototype.valueOf.call(v)));\n"
    "    if (v instanceof String) return remember(new String(String.prototype.valueOf.call(v)));\n"
    "    if (v instanceof Boolean) return remember(new Boolean(Boolean.prototype.valueOf.call(v)));\n"
    "    if (v instanceof BigInt) return remember(Object(BigInt.prototype.valueOf.call(v)));\n"
    "    checkCloneable(v);\n"
    "    /* Errors serialize name/message (the spec's error record). */\n"
    "    if (v instanceof Error) {\n"
    "      const constructor = Object.hasOwn(errorCtors, v.name) ? errorCtors[v.name] : Error;\n"
    "      const e = new constructor(v.message);\n"
    "      memo.set(v, e);\n"
    "      const stack = v.stack;\n"
    "      Object.defineProperty(e, 'stack', {value:typeof stack === 'string' ? stack : undefined, writable:true, configurable:true});\n"
    "      if (Object.hasOwn(v, 'cause')) Object.defineProperty(e, 'cause', {value:scClone(v.cause, memo), writable:true, configurable:true});\n"
    "      return e;\n"
    "    }\n"
    "    /* The default record path: own enumerable properties onto a plain\n"
    "     * object (class prototypes flatten, like the spec). */\n"
    "    const o = {};\n"
    "    memo.set(v, o);\n"
    "    for (const k of Object.keys(v)) Object.defineProperty(o, k, {value:scClone(v[k], memo), enumerable:true, writable:true, configurable:true});\n"
    "    return o;\n"
    "  };\n"
    "  const prepareClone = (value, options, source) => {\n"
    "    const transfers = [], ports = [];\n"
    "    if (options !== undefined && options !== null) {\n"
    "      if (typeof options !== 'object' && typeof options !== 'function') {\n"
    "        throw scErr(\"Failed to execute 'structuredClone': Options cannot be converted to a dictionary\");\n"
    "      }\n"
    "      const tr = options.transfer;\n"
    "      if (tr !== undefined) {\n"
    "        let list;\n"
    "        /* WebIDL sequence conversion rejects strings (iterable or\n"
    "         * not) — Node's transfer:'' error is the member error. */\n"
    "        try {\n"
    "          if (typeof tr === 'string') throw 0;\n"
    "          list = [...tr];\n"
    "        } catch (e) {\n"
    "          throw scErr(\"Failed to execute 'structuredClone': transfer in Options can not be converted to sequence.\");\n"
    "        }\n"
    "        const unique = new Set();\n"
    "        for (const item of list) {\n"
    "          const validate = transferValidators.get(item);\n"
    "          if (unique.has(item) || untransferable.has(item) || (!validate && !host.transferableArrayBuffer(item))) {\n"
    "            throw new DOMException('Found invalid value in transferList.', 'DataCloneError');\n"
    "          }\n"
    "          unique.add(item);\n"
    "          if (validate) {\n"
    "            if (item === source) throw new DOMException('Transfer list contains source port', 'DataCloneError');\n"
    "            validate(true); ports.push(item);\n"
    "          } else transfers.push(item);\n"
    "        }\n"
    "      }\n"
    "    }\n"
    "    const memo = new WeakMap(); for (const port of ports) memo.set(port, port);\n"
    "    return {value:scClone(value, memo), transfers, ports};\n"
    "  };\n"
    "  g.structuredClone = function structuredClone(value, options) {\n"
    "    if (arguments.length === 0) throw Object.assign(new TypeError('The value argument must be specified'), {code:'ERR_MISSING_ARGS'});\n"
    "    const prepared = prepareClone(value, options);\n"
    "    if (prepared.ports.length) return portApi.clonePrepared(prepared);\n"
    "    for (const buffer of prepared.transfers) {\n"
    "      if (untransferable.has(buffer)) throw new TypeError('ArrayBuffer cannot be transferred');\n"
    "      host.detachArrayBuffer(buffer);\n"
    "    }\n"
    "    return prepared.value;\n"
    "  };\n"
    "\n"
    "  /* MessageEvent carries the public native-port delivery envelope. */\n"
    "  class MessageEvent extends Event {\n"
    "    constructor(type, init) {\n"
    "      super(type, init);\n"
    "      const d = init || {};\n"
    "      this._data = d.data !== undefined ? d.data : null;\n"
    "      this._origin = d.origin || '';\n"
    "      this._lastEventId = d.lastEventId || '';\n"
    "      this._ports = d.ports ? [...d.ports] : [];\n"
    "    }\n"
    "    get data() { return this._data; }\n"
    "    get origin() { return this._origin; }\n"
    "    get lastEventId() { return this._lastEventId; }\n"
    "    get ports() { return this._ports; }\n"
    "  }\n"
    "  const portApi = host.messagePortFactory(host, {\n"
    "    prepare:prepareClone, cloneMarkers, typedArrayCtors, viewInfo,\n"
    "    serializeNative:value => nativeSerializers.get(value)?.(),\n"
    "    deserializeNative:(kind, data) => {\n"
    "      const deserialize = nativeDeserializers.get(kind);\n"
    "      if (!deserialize) throw new DOMException('Unsupported native message type: ' + kind, 'DataCloneError');\n"
    "      return deserialize(data);\n"
    "    },\n"
    "  });\n"
    "  const {MessagePort, MessageChannel} = portApi;\n"
    "  g[Symbol.for('dsh.message-ports')] = portApi;\n"
    "  g.MessageEvent = MessageEvent;\n"
    "  g.MessagePort = MessagePort;\n"
    "  g.MessageChannel = MessageChannel;\n"
    "\n"
    "  const te = () => new g.TextEncoder();\n"
    "\n"
    "  const coerceBodyBytes = (body) => {\n"
    "    // → [bytes|stream, implicit content-type or null]\n"
    "    if (typeof body === 'string') return [te().encode(body), 'text/plain;charset=UTF-8'];\n"
    "    if (body instanceof g.URLSearchParams) {\n"
    "      return [te().encode(String(body)), 'application/x-www-form-urlencoded;charset=UTF-8'];\n"
    "    }\n"
    "    if (body instanceof Uint8Array) return [new Uint8Array(body), null];\n"
    "    if (body instanceof ArrayBuffer) return [new Uint8Array(body.slice(0)), null];\n"
    "    if (ArrayBuffer.isView(body)) {\n"
    "      return [new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)), null];\n"
    "    }\n"
    "    if (body instanceof g.ReadableStream) return [body, null];\n"
    "    throw new TypeError('unsupported body type in the scriptc island (string, Uint8Array, ArrayBuffer, URLSearchParams, or ReadableStream)');\n"
    "  };\n"
    "\n"
    "  const consume = (self) => {\n"
    "    if (self._bodyUsed) return Promise.reject(new TypeError('Body is unusable: Body has already been read'));\n"
    "    self._bodyUsed = true;\n"
    "    const body = self._body;\n"
    "    if (body === null) return Promise.resolve(new Uint8Array(0));\n"
    "    if (body instanceof Uint8Array) return Promise.resolve(body);\n"
    "    // a ReadableStream of Uint8Array (or string) chunks\n"
    "    const chunks = [];\n"
    "    let total = 0;\n"
    "    const reader = body.getReader();\n"
    "    const step = () =>\n"
    "      reader.read().then((r) => {\n"
    "        if (r.done) {\n"
    "          const out = new Uint8Array(total);\n"
    "          let off = 0;\n"
    "          for (const c of chunks) { out.set(c, off); off += c.length; }\n"
    "          return out;\n"
    "        }\n"
    "        const c = typeof r.value === 'string' ? te().encode(r.value) : r.value;\n"
    "        if (!(c instanceof Uint8Array)) throw new TypeError('body stream produced a non-byte chunk');\n"
    "        chunks.push(c);\n"
    "        total += c.length;\n"
    "        return step();\n"
    "      });\n"
    "    return step();\n"
    "  };\n"
    "\n"
    "  const bodyMixin = (cls) => {\n"
    "    Object.defineProperties(cls.prototype, {\n"
    "      body: {\n"
    "        get() {\n"
    "          if (this._body === null) return null;\n"
    "          if (this._body instanceof Uint8Array) {\n"
    "            // lazily wrap fixed bytes in a stream, once\n"
    "            const bytes = this._body;\n"
    "            const self = this;\n"
    "            this._body = new g.ReadableStream({\n"
    "              start(c) { c.enqueue(bytes); c.close(); },\n"
    "              cancel() { self._bodyUsed = true; },\n"
    "            });\n"
    "          }\n"
    "          return this._body;\n"
    "        },\n"
    "        configurable: true,\n"
    "      },\n"
    "      bodyUsed: { get() { return this._bodyUsed; }, configurable: true },\n"
    "    });\n"
    "    cls.prototype.arrayBuffer = function () {\n"
    "      return consume(this).then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));\n"
    "    };\n"
    "    cls.prototype.bytes = function () { return consume(this); };\n"
    "    cls.prototype.text = function () {\n"
    "      return consume(this).then((b) => new g.TextDecoder().decode(b));\n"
    "    };\n"
    "    cls.prototype.json = function () { return this.text().then((t) => JSON.parse(t)); };\n"
    "    cls.prototype.clone = function () {\n"
    "      throw new Error(cls.name + '.clone is not supported in the scriptc island');\n"
    "    };\n"
    "  };\n"
    "\n"
    "  const normalizeMethod = (m) => {\n"
    "    const s = String(m);\n"
    "    const u = s.toUpperCase();\n"
    "    if (u === 'DELETE' || u === 'GET' || u === 'HEAD' || u === 'OPTIONS' || u === 'POST' || u === 'PUT') return u;\n"
    "    if (u === 'CONNECT' || u === 'TRACE' || u === 'TRACK') throw new TypeError(`'${s}' HTTP method is unsupported.`);\n"
    "    return s;\n"
    "  };\n"
    "\n"
    "  class Request {\n"
    "    constructor(input, init) {\n"
    "      init = init === undefined || init === null ? {} : init;\n"
    "      if (input instanceof Request) {\n"
    "        this._url = input._url;\n"
    "        this._method = input._method;\n"
    "        this._headers = new g.Headers(input._headers);\n"
    "        this._body = input._body; // shared bytes; fetch copies\n"
    "        this._signal = input._signal;\n"
    "        this._redirect = input._redirect;\n"
    "      } else {\n"
    "        this._url = String(input);\n"
    "        this._method = 'GET';\n"
    "        this._headers = new g.Headers();\n"
    "        this._body = null;\n"
    "        this._signal = null;\n"
    "        this._redirect = 'follow';\n"
    "      }\n"
    "      if (init.method !== undefined) this._method = normalizeMethod(init.method);\n"
    "      if (init.headers !== undefined) this._headers = new g.Headers(init.headers);\n"
    "      if (init.signal !== undefined) {\n"
    "        if (init.signal !== null && !(init.signal instanceof g.AbortSignal)) {\n"
    "          throw new TypeError('Request init.signal must be an AbortSignal or null');\n"
    "        }\n"
    "        this._signal = init.signal;\n"
    "      }\n"
    "      if (init.redirect !== undefined) {\n"
    "        const redirect = String(init.redirect);\n"
    "        if (redirect !== 'follow' && redirect !== 'error' && redirect !== 'manual') {\n"
    "          throw new TypeError(`undefined: ${redirect} is not an accepted type. Expected one of follow, manual, error.`);\n"
    "        }\n"
    "        this._redirect = redirect;\n"
    "      }\n"
    "      if (init.body !== undefined && init.body !== null) {\n"
    "        if (this._method === 'GET' || this._method === 'HEAD') {\n"
    "          throw new TypeError('Request with GET/HEAD method cannot have body.');\n"
    "        }\n"
    "        const [bytes, ct] = coerceBodyBytes(init.body);\n"
    "        if (bytes instanceof g.ReadableStream && init.duplex !== 'half') {\n"
    "          throw new TypeError('RequestInit: duplex option is required when sending a body.');\n"
    "        }\n"
    "        this._body = bytes;\n"
    "        if (ct !== null && !this._headers.has('content-type')) this._headers.set('content-type', ct);\n"
    "      }\n"
    "      // A method override still validates a body inherited from the\n"
    "      // input Request, not only a body supplied by this init.\n"
    "      if (this._body !== null && (this._method === 'GET' || this._method === 'HEAD')) {\n"
    "        throw new TypeError('Request with GET/HEAD method cannot have body.');\n"
    "      }\n"
    "      this._bodyUsed = false;\n"
    "    }\n"
    "    get url() { return this._url; }\n"
    "    get method() { return this._method; }\n"
    "    get headers() { return this._headers; }\n"
    "    get redirect() { return this._redirect; }\n"
    "    /* Node's Request.signal is never null — a request built without one\n"
    "     * carries an inert signal; mint it lazily on first access. */\n"
    "    get signal() {\n"
    "      if (this._signal === null) this._signal = mkSignal();\n"
    "      return this._signal;\n"
    "    }\n"
    "  }\n"
    "  bodyMixin(Request);\n"
    "\n"
    "  class Response {\n"
    "    constructor(body, init) {\n"
    "      init = init === undefined || init === null ? {} : init;\n"
    "      const status = init.status === undefined ? 200 : Number(init.status);\n"
    "      if (!Number.isInteger(status) || status < 200 || status > 599) {\n"
    "        throw new RangeError(`init[\"status\"] must be in the range of 200 to 599, inclusive.`);\n"
    "      }\n"
    "      this._status = status;\n"
    "      this._statusText = init.statusText === undefined ? '' : String(init.statusText);\n"
    "      this._headers = new g.Headers(init.headers);\n"
    "      this._url = '';\n"
    "      this._redirected = false;\n"
    "      this._type = 'default';\n"
    "      this._bodyUsed = false;\n"
    "      if (body === undefined || body === null) {\n"
    "        this._body = null;\n"
    "      } else {\n"
    "        const [bytes, ct] = coerceBodyBytes(body);\n"
    "        this._body = bytes;\n"
    "        if (ct !== null && !this._headers.has('content-type')) this._headers.set('content-type', ct);\n"
    "      }\n"
    "    }\n"
    "    get status() { return this._status; }\n"
    "    get statusText() { return this._statusText; }\n"
    "    get ok() { return this._status >= 200 && this._status <= 299; }\n"
    "    get headers() { return this._headers; }\n"
    "    get url() { return this._url; }\n"
    "    get redirected() { return this._redirected; }\n"
    "    get type() { return this._type; }\n"
    "    static json(data, init) {\n"
    "      const r = new Response(JSON.stringify(data), init);\n"
    "      r._headers.set('content-type', 'application/json');\n"
    "      return r;\n"
    "    }\n"
    "  }\n"
    "  bodyMixin(Response);\n"
    "\n"
    "  g.Request = Request;\n"
    "  g.Response = Response;\n"
    "  /* Internal: fetch builds Responses outside the constructor's 200–599\n"
    "   * validation surface (statusText from the wire, url/redirected set). */\n"
    "  g.__scr_mk_response = (status, statusText, headers, url, redirected, bodyStream) => {\n"
    "    const r = new Response(null, { statusText: String(statusText) });\n"
    "    r._status = status;\n"
    "    r._headers = headers;\n"
    "    r._url = url;\n"
    "    r._redirected = redirected;\n"
    "    r._type = 'basic';\n"
    "    r._body = bodyStream;\n"
    "    return r;\n"
    "  };\n"
    "  /* crypto: randomness bridges to the HOST functions (one source of truth —\n"
    "   * the same arc4random_buf CSPRNG behind the static crypto lowerings). */\n"
    "  const intTA = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'BigInt64Array', 'BigUint64Array'];\n"
    "  g.crypto = {\n"
    "    getRandomValues(ta) {\n"
    "      const tag = ta === null || typeof ta !== 'object' ? '' : Object.prototype.toString.call(ta).slice(8, -1);\n"
    "      if (intTA.indexOf(tag) < 0) {\n"
    "        const e = new TypeError('crypto.getRandomValues takes an integer TypedArray');\n"
    "        e.name = 'TypeMismatchError';\n"
    "        throw e;\n"
    "      }\n"
    "      if (ta.byteLength > 65536) {\n"
    "        const e = new Error('The requested length exceeds 65,536 bytes');\n"
    "        e.name = 'QuotaExceededError';\n"
    "        throw e;\n"
    "      }\n"
    "      host.fill(ta);\n"
    "      return ta;\n"
    "    },\n"
    "    randomUUID() { return host.uuid(); },\n"
    "  };\n"
    "\n"
    "  /* console: String()-formatted, space-joined, newline-terminated writes to\n"
    "   * the REAL fds (same stdio buffers as static console.log). No printf-style\n"
    "   * formatting and no object inspection — SEMANTICS.md documents the\n"
    "   * subset. */\n"
    "  const consoleFmt = (args) => {\n"
    "    let s = '';\n"
    "    for (let i = 0; i < args.length; i++) {\n"
    "      if (i > 0) s += ' ';\n"
    "      try { s += String(args[i]); } catch (_e) { s += '[value]'; }\n"
    "    }\n"
    "    return s + '\\n';\n"
    "  };\n"
    "  const consoleTo = (fd) => (...args) => { host.write(fd, consoleFmt(args)); };\n"
    "  g.console = {\n"
    "    log: consoleTo(1),\n"
    "    info: consoleTo(1),\n"
    "    debug: consoleTo(1),\n"
    "    warn: consoleTo(2),\n"
    "    error: consoleTo(2),\n"
    "    trace: consoleTo(2),\n"
    "  };\n"
    "\n"
    "  /* Date#toString/#toTimeString: the engine stops at the GMT offset\n"
    "   * (\"Tue Jan 02 2024 00:00:00 GMT+0000\"); Node/V8 appends the zone's\n"
    "   * long name (\"(Coordinated Universal Time)\"). The suffix rides\n"
    "   * host.tzname(ms) — exact for UTC, the C library's zone name for\n"
    "   * other zones (long names outside UTC are ICU data the runtime does\n"
    "   * not carry; SEMANTICS.md). */\n"
    "  {\n"
    "    const dToString = Date.prototype.toString;\n"
    "    const dToTimeString = Date.prototype.toTimeString;\n"
    "    const dGetTime = Date.prototype.getTime;\n"
    "    const withZone = (self, base) => {\n"
    "      if (base === 'Invalid Date') return base;\n"
    "      const name = host.tzname(dGetTime.call(self));\n"
    "      return name === '' ? base : base + ' (' + name + ')';\n"
    "    };\n"
    "    Date.prototype.toString = function toString() { return withZone(this, dToString.call(this)); };\n"
    "    Date.prototype.toTimeString = function toTimeString() { return withZone(this, dToTimeString.call(this)); };\n"
    "  }\n"
    "}\n";

/* ── island timers (AbortSignal.timeout) ──────────────────────────────
 * One-shot engine callbacks on the loop's monotonic clock, armed by the
 * prelude's host.timer(fn, ms). UNREF'd like Node's AbortSignal.timeout
 * timer: an armed timer never keeps the loop alive (it joins neither the
 * exhaustion test nor io-pending unless already DUE); the island's io
 * poll caps its sleeps at the earliest deadline and fires due timers, so
 * a fetch timeout fires on time while the transfer keeps the loop
 * running. Fired on the main stack from the io hook — isl_entry already
 * re-anchored the engine. Unfired callbacks are freed at teardown. */

typedef struct WebTimer {
  double deadline_ms;
  JSContext *ctx;
  JSValue fn; /* owned */
  struct WebTimer *next;
} WebTimer;

static SCR_TL WebTimer *web_timers = NULL;

/* ── the setTimeout/setInterval bridge (the prelude's host.setTimer) ──
 * Entries live on the STATIC timer heap (scr_async.c): ref'd liveness,
 * FIFO ordering against static timers, and clearing all come from there.
 * Each entry's closure captures the engine callback through a SCR_BOX_OBJ
 * whose retain/release manage this little handle. */

typedef struct {
  size_t rc;
  JSContext *ctx;
  JSValue fn; /* owned */
} WebTimerFn;

static void *web_timerfn_retain(void *p) {
  WebTimerFn *h = p;
  h->rc++;
  return p;
}

static void web_timerfn_release(void *p) {
  WebTimerFn *h = p;
  if (--h->rc == 0) {
    JS_FreeValue(h->ctx, h->fn);
    free(h);
  }
}

/* The static-heap closure body: calls the engine callback on the main
 * stack (where the loop fires every timer), then drains the engine jobs
 * it queued (Node runs microtasks right after the macrotask). A throw
 * bridges into the loop's uncaught path, exactly like a static timer
 * callback's throw. */
static void web_timer_fire_cb(ScrClosure *env) {
  WebTimerFn *h = scr_box_get_ref(env->caps[0]); /* +1 */
  JSValue r = JS_Call(h->ctx, h->fn, JS_UNDEFINED, 0, NULL);
  if (JS_IsException(r)) {
    scr_island_bridge_exception();
  } else {
    JS_FreeValue(h->ctx, r);
    scr_island_drain_jobs();
  }
  web_timerfn_release(h);
}

static JSValue web_host_set_timer(JSContext *ctx, JSValueConst this_val,
                                  int argc, JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  double ms = 0;
  if (JS_ToFloat64(ctx, &ms, argv[1])) return JS_EXCEPTION;
  bool repeat = JS_ToBool(ctx, argv[2]) > 0;
  WebTimerFn *h = malloc(sizeof *h);
  if (!h) {
    fprintf(stderr, "scriptc: out of memory\n");
    abort();
  }
  h->rc = 1;
  h->ctx = ctx;
  h->fn = dsh_async_context_bind(ctx, argv[0]);
  if(JS_IsException(h->fn)){free(h);return JS_EXCEPTION;}
  ScrBox *box = scr_box_new_obj(web_timerfn_retain, web_timerfn_release, NULL);
  scr_box_set_ref(box, h); /* the box owns the +1 */
  ScrClosure *cb = scr_closure_new((void *)web_timer_fire_cb, 1);
  cb->caps[0] = box;
  double id = repeat ? scr_set_interval(cb, ms) : scr_set_timeout_handle(cb, ms);
  return JS_NewFloat64(ctx, id);
}

static JSValue web_host_clear_timer(JSContext *ctx, JSValueConst this_val,
                                    int argc, JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  double id = 0;
  if (JS_ToFloat64(ctx, &id, argv[0])) return JS_EXCEPTION;
  scr_clear_interval(id);
  return JS_UNDEFINED;
}

static JSValue web_host_timer(JSContext *ctx, JSValueConst this_val, int argc,
                              JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  double ms = 0;
  if (JS_ToFloat64(ctx, &ms, argv[1])) return JS_EXCEPTION;
  if (!(ms >= 0)) ms = 0; /* NaN/negative clamp, like the static setTimeout */
  WebTimer *t = malloc(sizeof *t);
  if (!t) {
    fprintf(stderr, "scriptc: out of memory\n");
    abort();
  }
  t->deadline_ms = scr_now_ms() + ms;
  t->ctx = ctx;
  t->fn = dsh_async_context_bind(ctx, argv[0]);
  if(JS_IsException(t->fn)){free(t);return JS_EXCEPTION;}
  t->next = web_timers;
  web_timers = t;
  return JS_UNDEFINED;
}

double scr_island_timers_deadline(void) {
  double best = HUGE_VAL;
  for (WebTimer *t = web_timers; t; t = t->next) {
    if (t->deadline_ms < best) best = t->deadline_ms;
  }
  return best;
}

bool scr_island_timers_due(void) {
  return web_timers != NULL && scr_island_timers_deadline() <= scr_now_ms();
}

/* Fires every due timer (a callback may arm new ones — the scan restarts
 * after each firing, so late arrivals with passed deadlines fire too).
 * A throwing callback is our own glue misbehaving: reported, never fatal,
 * the remaining timers still fire. */
bool scr_island_timers_fire_due(void) {
  bool fired = false;
  double now = scr_now_ms();
  for (;;) {
    WebTimer **link = &web_timers;
    WebTimer *due = NULL;
    while (*link) {
      if ((*link)->deadline_ms <= now) {
        due = *link;
        *link = due->next;
        break;
      }
      link = &(*link)->next;
    }
    if (!due) break;
    JSValue r = JS_Call(due->ctx, due->fn, JS_UNDEFINED, 0, NULL);
    if (JS_IsException(r)) {
      JSValue e = JS_GetException(due->ctx);
      const char *msg = JS_ToCString(due->ctx, e);
      fprintf(stderr, "scriptc: island timer callback threw: %s\n", msg ? msg : "?");
      if (msg) JS_FreeCString(due->ctx, msg);
      JS_FreeValue(due->ctx, e);
    } else {
      JS_FreeValue(due->ctx, r);
    }
    JS_FreeValue(due->ctx, due->fn);
    free(due);
    fired = true;
  }
  return fired;
}

void scr_island_timers_teardown(void) {
  while (web_timers) {
    WebTimer *t = web_timers;
    web_timers = t->next;
    JS_FreeValue(t->ctx, t->fn);
    free(t);
  }
}

/* ── host functions ───────────────────────────────────────────────────
 * The prelude's I/O-free exceptions: randomness (bridged to the SAME
 * arc4random_buf CSPRNG behind the static crypto lowerings — one source
 * of truth), console's fd writes (the real stdio buffers, interleaving
 * correctly with static console.log), and the timer above. Engine
 * ownership rules as ever: argv borrowed, results owned. */

/* host.fill(typedArray): fill the view's bytes with CSPRNG output. The
 * JS side already validated the view kind and the 65536-byte quota. */
static JSValue web_host_fill(JSContext *ctx, JSValueConst this_val, int argc,
                             JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  size_t off = 0, len = 0, bpe = 0;
  JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[0], &off, &len, &bpe);
  if (JS_IsException(ab)) return JS_EXCEPTION;
  size_t absize = 0;
  uint8_t *buf = JS_GetArrayBuffer(ctx, &absize, ab);
  JS_FreeValue(ctx, ab);
  if (!buf) return JS_EXCEPTION;
  if (len > 0) arc4random_buf(buf + off, len);
  return JS_UNDEFINED;
}

static JSValue web_host_uuid(JSContext *ctx, JSValueConst this_val, int argc,
                             JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  (void)argv;
  ScrStr *s = scr_crypto_random_uuid(); /* +1 */
  JSValue r = JS_NewStringLen(ctx, s->data, s->len);
  scr_str_release(s);
  return r;
}

/* Date#toString's timezone-name suffix (the prelude's Date patch): Node
 * prints the zone's CLDR long name ("Coordinated Universal Time"); without
 * ICU data the C library only knows the zone's own name for the instant
 * (tm_zone: "UTC", "CST" — DST-correct via localtime). UTC maps to its
 * exact CLDR spelling; every other zone renders the C library name — the
 * documented divergence in SEMANTICS.md. */
static JSValue web_host_tzname(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  double ms = 0;
  if (JS_ToFloat64(ctx, &ms, argv[0])) return JS_EXCEPTION;
  if (!isfinite(ms)) return JS_NewString(ctx, "");
  time_t t = (time_t)floor(ms / 1000.0);
#if defined(_WIN32)
  /* MinGW's struct tm carries no tm_zone; tzname[] (after tzset) holds the
   * CRT's zone names — full names on Windows ("Central Standard Time"). */
  struct tm *lt = localtime(&t);
  if (lt == NULL) return JS_NewString(ctx, "");
  tzset();
  const char *name = tzname[lt->tm_isdst > 0 ? 1 : 0];
#else
  struct tm tmv;
  if (localtime_r(&t, &tmv) == NULL) return JS_NewString(ctx, "");
  const char *name = tmv.tm_zone;
#endif
  if (name == NULL) name = "";
  if (strcmp(name, "UTC") == 0) name = "Coordinated Universal Time";
  return JS_NewString(ctx, name);
}

static JSValue web_host_write(JSContext *ctx, JSValueConst this_val, int argc,
                              JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  int32_t fd = 1;
  JS_ToInt32(ctx, &fd, argv[0]);
  size_t len;
  const char *s = JS_ToCStringLen(ctx, &len, argv[1]);
  if (!s) return JS_EXCEPTION;
  scr_stdio_write(fd, s, len);
  JS_FreeCString(ctx, s);
  return JS_UNDEFINED;
}

static JSValue web_host_text_decoder_info(JSContext *ctx, JSValueConst this_val,
                                          int argc, JSValueConst *argv) {
  (void)this_val;
  (void)argc;
  size_t length;
  const char *label = JS_ToCStringLen(ctx, &length, argv[0]);
  if (!label) return JS_EXCEPTION;
  int encoding = -2;
  for (size_t index = 0; index < sizeof scr_td_labels / sizeof scr_td_labels[0]; index++) {
    if (strlen(scr_td_labels[index].label) == length && memcmp(scr_td_labels[index].label, label, length) == 0) {
      encoding = scr_td_labels[index].encoding;
      break;
    }
  }
  JS_FreeCString(ctx, label);
  if (encoding < -1) return JS_UNDEFINED;
  static const char *names[] = {
    "ibm866", "iso-8859-2", "iso-8859-3", "iso-8859-4", "iso-8859-5",
    "iso-8859-6", "iso-8859-7", "iso-8859-8", "iso-8859-10", "iso-8859-13",
    "iso-8859-14", "iso-8859-15", "iso-8859-16", "koi8-r", "koi8-u",
    "macintosh", "windows-874", "windows-1250", "windows-1251", "windows-1252",
    "windows-1253", "windows-1254", "windows-1255", "windows-1256", "windows-1257",
    "windows-1258", "x-mac-cyrillic", "x-user-defined", "utf-16le", "utf-16be",
    "gb18030", "big5", "euc-jp", "iso-2022-jp", "shift_jis", "euc-kr",
    "iso-8859-8-i", "gbk",
  };
  const char *name = encoding < 0 ? "utf-8" : names[encoding];
  if (encoding == 36) encoding = 7;
  JSValue info = JS_NewArray(ctx);
  if (JS_IsException(info)) return info;
  if (JS_SetPropertyUint32(ctx, info, 0, JS_NewString(ctx, name)) < 0 ||
      JS_SetPropertyUint32(ctx, info, 1, JS_NewInt32(ctx, encoding)) < 0) {
    JS_FreeValue(ctx, info);
    return JS_EXCEPTION;
  }
  if (encoding >= 0 && encoding < SCR_TD_SINGLE_COUNT) {
    JSValue table = JS_NewArray(ctx);
    if (JS_IsException(table)) { JS_FreeValue(ctx, info); return table; }
    for (uint32_t index = 0; index < 128; index++) {
      if (JS_SetPropertyUint32(ctx, table, index, JS_NewInt32(ctx, scr_td_single[encoding][index])) < 0) {
        JS_FreeValue(ctx, table);
        JS_FreeValue(ctx, info);
        return JS_EXCEPTION;
      }
    }
    if (JS_SetPropertyUint32(ctx, info, 2, table) < 0) { JS_FreeValue(ctx, info); return JS_EXCEPTION; }
  }
  return info;
}

extern int dsh_text_decoder_install(JSContext *ctx, JSValue host);
extern int dsh_intl_install(JSContext *ctx, JSValue host);
extern int dsh_clone_install(JSContext *ctx, JSValue host);
extern int dsh_ports_install(JSContext *ctx, JSValue host);
extern const char dsh_web_streams_script[], dsh_web_streams_script_end[];

void scr_island_web_boot(void *jsctx) {
  JSContext *ctx = (JSContext *)jsctx;
  JSValue streams = JS_Eval(ctx, dsh_web_streams_script,
                            dsh_web_streams_script_end - dsh_web_streams_script,
                            "<web-streams-polyfill>", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(streams)) {
    fprintf(stderr, "dsh: web-streams-polyfill initialization failed\n");
    abort();
  }
  JS_FreeValue(ctx, streams);
  JSValue fn = JS_Eval(ctx, web_prelude, sizeof web_prelude - 1,
                       "<scr-web>", JS_EVAL_TYPE_GLOBAL);
  if (JS_IsException(fn)) {
    fprintf(stderr, "scriptc: island web prelude failed to evaluate\n");
    JSValue e = JS_GetException(ctx);
    JS_FreeValue(ctx, e);
    abort();
  }
  JSValue host = JS_NewObject(ctx);
  if (dsh_clone_install(ctx, host) < 0) {
    fputs("dsh: clone binding initialization failed\n", stderr);
    abort();
  }
  if (dsh_ports_install(ctx, host) < 0) {
    fputs("dsh: message port initialization failed\n", stderr);
    abort();
  }
  if (dsh_text_decoder_install(ctx, host) < 0) {
    fprintf(stderr, "scriptc: ICU decoder initialization failed\n");
    abort();
  }
  if (dsh_intl_install(ctx, host) < 0) {
    fprintf(stderr, "scriptc: ICU list formatter initialization failed\n");
    abort();
  }
  /* JS_SetPropertyStr consumes the function values. */
  JS_SetPropertyStr(ctx, host, "fill", JS_NewCFunction(ctx, web_host_fill, "fill", 1));
  JS_SetPropertyStr(ctx, host, "uuid", JS_NewCFunction(ctx, web_host_uuid, "uuid", 0));
  JS_SetPropertyStr(ctx, host, "write", JS_NewCFunction(ctx, web_host_write, "write", 2));
  JS_SetPropertyStr(ctx, host, "textDecoderInfo", JS_NewCFunction(ctx, web_host_text_decoder_info, "textDecoderInfo", 1));
  JS_SetPropertyStr(ctx, host, "tzname", JS_NewCFunction(ctx, web_host_tzname, "tzname", 1));
  JS_SetPropertyStr(ctx, host, "timer", JS_NewCFunction(ctx, web_host_timer, "timer", 2));
  JS_SetPropertyStr(ctx, host, "setTimer", JS_NewCFunction(ctx, web_host_set_timer, "setTimer", 3));
  JS_SetPropertyStr(ctx, host, "clearTimer", JS_NewCFunction(ctx, web_host_clear_timer, "clearTimer", 1));
  JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, 1, (JSValueConst *)&host);
  JS_FreeValue(ctx, host);
  JS_FreeValue(ctx, fn);
  if (JS_IsException(r)) {
    fprintf(stderr, "scriptc: island web prelude failed to run\n");
    JSValue e = JS_GetException(ctx);
    JS_FreeValue(ctx, e);
    abort();
  }
  JS_FreeValue(ctx, r);
}

#endif /* SCR_DYNAMIC */

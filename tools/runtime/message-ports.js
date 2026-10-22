((host, clone) => {
  const resources = new WeakMap(), states = new WeakMap(), token = Symbol('MessagePort');
  const messageValues = new WeakMap();
  const errorCtors = {Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError};
  const own = (object, key, value) => Object.defineProperty(object, key, {value, enumerable:true, writable:true, configurable:true});
  const argumentError = message => Object.assign(new TypeError(message), {code:'ERR_INVALID_ARG_TYPE'});
  const resource = port => {
    const native = resources.get(port);
    if (!native) throw argumentError('The port argument must be a MessagePort');
    return native;
  };

  // Every record is produced here after structured-clone validation; user keys
  // remain data, and native SAB-pointer packets never enter JavaScript.
  const pack = (value, ports) => {
    const ids = new WeakMap(), nodes = [];
    const portIds = new Map(ports.map((port, index) => [port, index]));
    const encode = value => {
      if (value === null || typeof value !== 'object') return ['value', value];
      if (ids.has(value)) return ['ref', ids.get(value)];
      const id = nodes.length; ids.set(value, id); nodes.push(null);
      let record;
      const port = resources.has(value), native = port ? null : clone.serializeNative(value);
      if (port) {
        if (!portIds.has(value)) throw new DOMException('MessagePort requires transfer', 'DataCloneError');
        record = ['port', portIds.get(value)];
      }
      else if (native) record = ['host', native[0], encode(native[1])];
      else if (Array.isArray(value)) record = ['array', value.length, Object.keys(value).map(key => [key, encode(value[key])])];
      else if (host.arrayBufferKind(value)) record = ['buffer', value];
      else if (ArrayBuffer.isView(value)) {
        const info = clone.viewInfo(value);
        record = ['view', info.type, encode(info.buffer), info.offset, info.length];
      } else if (value instanceof Map) record = ['map', [...value].map(([key, item]) => [encode(key), encode(item)])];
      else if (value instanceof Set) record = ['set', [...value].map(encode)];
      else if (value instanceof Date) record = ['date', value.getTime()];
      else if (value instanceof RegExp) record = ['regexp', value.source, value.flags];
      else if (value instanceof DOMException) record = ['dom', value.message, value.name];
      else if (value instanceof Error) record = ['error', value.name, value.message, value.stack, Object.hasOwn(value, 'cause') ? encode(value.cause) : null];
      else if (value instanceof Blob) record = ['blob', value._bytes, value.type];
      else if (value instanceof Number) record = ['boxed', Number.prototype.valueOf.call(value)];
      else if (value instanceof String) record = ['boxed', String.prototype.valueOf.call(value)];
      else if (value instanceof Boolean) record = ['boxed', Boolean.prototype.valueOf.call(value)];
      else if (value instanceof BigInt) record = ['boxed', BigInt.prototype.valueOf.call(value)];
      else record = ['object', Object.keys(value).map(key => [key, encode(value[key])])];
      nodes[id] = record;
      return ['ref', id];
    };
    return [encode(value), nodes];
  };
  const unpack = ([root, nodes], ports) => {
    const objects = new Array(nodes.length);
    const decode = value => value[0] === 'value' ? value[1] : create(value[1]);
    const create = id => {
      if (objects[id] !== undefined) return objects[id];
      const record = nodes[id];
      let value;
      switch (record[0]) {
        case 'object': value = {}; break;
        case 'port': value = ports[record[1]]; break;
        case 'array': value = new Array(record[1]); break;
        case 'buffer': value = record[1]; break;
        case 'view': value = new (record[1] < 0 ? DataView : clone.typedArrayCtors[record[1]])(decode(record[2]), record[3], record[4]); break;
        case 'map': value = new Map(); break;
        case 'set': value = new Set(); break;
        case 'date': value = new Date(record[1]); break;
        case 'regexp': value = new RegExp(record[1], record[2]); break;
        case 'dom': value = new DOMException(record[1], record[2]); break;
        case 'error': value = new (Object.hasOwn(errorCtors, record[1]) ? errorCtors[record[1]] : Error)(record[2]); break;
        case 'boxed': value = Object(record[1]); break;
        case 'blob': value = new Blob([record[1]], {type:record[2]}); break;
        case 'host': value = clone.deserializeNative(record[1], decode(record[2])); break;
        default: throw new DOMException('Unsupported message record', 'DataCloneError');
      }
      objects[id] = value;
      return value;
    };
    for (let id = 0; id < nodes.length; id++) create(id);
    for (let id = 0; id < nodes.length; id++) {
      const record = nodes[id], value = objects[id];
      if (record[0] === 'object' || record[0] === 'array') {
        for (const [key, item] of record[record[0] === 'array' ? 2 : 1]) own(value, key, decode(item));
      } else if (record[0] === 'map') for (const [key, item] of record[1]) value.set(decode(key), decode(item));
      else if (record[0] === 'set') for (const item of record[1]) value.add(decode(item));
      else if (record[0] === 'error') {
        Object.defineProperty(value, 'stack', {value:typeof record[3] === 'string' ? record[3] : undefined, writable:true, configurable:true});
        if (record[4] !== null) Object.defineProperty(value, 'cause', {value:decode(record[4]), writable:true, configurable:true});
      }
    }
    return decode(root);
  };
  const unpackPacket = ([graph, native]) => {
    const ports = [];
    try {
      for (const value of native) ports.push(new MessagePort(token, value));
      return {message:unpack(graph, ports), ports};
    } catch (error) { for (const port of ports) port.close(); throw error; }
  };
  const prepareNative = (prepared, native) => {
    const graph = pack(prepared.value, prepared.ports), ports = prepared.ports.map(resource);
    try {
      return native === undefined ? host.portClone(graph, prepared.transfers, ports) : host.portPost(native, graph, prepared.transfers, ports);
    } catch (error) {
      if (error?.name === 'DataCloneError') throw new DOMException(error.message, 'DataCloneError');
      throw error;
    }
  };
  const clonePrepared = prepared => unpackPacket(prepareNative(prepared)).message;
  const receiveMessageOnPort = port => {
    const value = host.portReceive(resource(port));
    return value === undefined ? undefined : {message:unpackPacket(value).message};
  };
  class MessagePort extends EventTarget {
    constructor(secret, native) {
      if (secret !== token) throw Object.assign(new TypeError('Cannot construct MessagePort directly'), {code:'ERR_CONSTRUCT_CALL_INVALID'});
      super();
      resources.set(this, native);
      states.set(this, {handlers:new Map(), message:null, messageerror:null, count:0});
      clone.cloneMarkers.registerTransfer(this, inList => {
        if (!host.portTransferable(native)) throw new DOMException(inList ? 'MessagePort in transfer list is already detached' : 'Cannot clone object of unsupported type.', 'DataCloneError');
      });
      host.portCallback(native, (kind, value) => {
        if (kind === 'message') {
          let packet;
          try { packet = unpackPacket(value); }
          catch (error) { this.dispatchEvent(new MessageEvent('messageerror', {data:error})); return; }
          const event = new MessageEvent('message', {data:packet.message, ports:packet.ports});
          messageValues.set(event, packet.message);
          this.dispatchEvent(event);
        } else this.dispatchEvent(new Event('close'));
      });
    }
    _sync() {
      const state = states.get(this), count = this._et.message?.length || 0;
      if ((count === 0) !== (state.count === 0)) host.portListen(resource(this), count > 0);
      state.count = count;
    }
    addEventListener(type, listener, options) {
      super.addEventListener(type, listener, options);
      if (String(type) === 'message') this._sync();
    }
    removeEventListener(type, listener, options) {
      super.removeEventListener(type, listener, options);
      if (String(type) === 'message') this._sync();
    }
    postMessage(value, transferList) {
      const native = resources.get(this);
      if (!native) throw new TypeError('Illegal invocation');
      if (!arguments.length) throw Object.assign(new TypeError('The value argument must be specified'), {code:'ERR_MISSING_ARGS'});
      let options;
      if (transferList != null) {
        if (typeof transferList !== 'object' && typeof transferList !== 'function') throw argumentError('The transferList argument must be an iterable or options object');
        const iterator = transferList[Symbol.iterator];
        options = typeof iterator === 'function' ? {transfer:{[Symbol.iterator]:() => iterator.call(transferList)}} : transferList;
      }
      const prepared = clone.prepare(value, options, this);
      prepareNative(prepared, native);
    }
    start() { host.portStart(resource(this)); }
    close() { host.portClose(resource(this)); }
    ref() { host.portRef(resource(this), true); }
    unref() { host.portRef(resource(this), false); }
    hasRef() { return host.portHasRef(resource(this)); }
    on(name, fn) { return this._nodeListener(name, fn, false); }
    once(name, fn) { return this._nodeListener(name, fn, true); }
    _nodeListener(name, fn, once) {
      if (typeof fn !== 'function') throw argumentError('The listener argument must be a function');
      name = String(name);
      const state = states.get(this), handlers = state.handlers.get(name) || new Map();
      state.handlers.set(name, handlers);
      if (handlers.has(fn)) return this;
      const wrapper = event => {
        if (once) { handlers.delete(fn); this.removeEventListener(name, wrapper); }
        fn.call(this, name === 'message' || name === 'messageerror' ? messageValues.has(event) ? messageValues.get(event) : event.data : event);
      };
      handlers.set(fn, wrapper); this.addEventListener(name, wrapper);
      return this;
    }
    off(name, fn) {
      name = String(name);
      const handlers = states.get(this).handlers.get(name), wrapper = handlers?.get(fn);
      if (wrapper) { handlers.delete(fn); this.removeEventListener(name, wrapper); }
      return this;
    }
    removeAllListeners(name) {
      const names = name === undefined ? Object.keys(this._et) : [String(name)];
      for (const event of names) {
        delete this._et[event];
        states.get(this).handlers.delete(event);
        if (event === 'message') { states.get(this).count = 0; host.portForget(resource(this)); }
      }
      return this;
    }
    listenerCount(name) { return this._et[String(name)]?.length || 0; }
    eventNames() { return Object.keys(this._et).filter(name => this._et[name].length); }
    get onmessage() { return states.get(this).message; }
    set onmessage(fn) { this._property('message', fn); }
    get onmessageerror() { return states.get(this).messageerror; }
    set onmessageerror(fn) { this._property('messageerror', fn); }
    _property(name, fn) {
      const state = states.get(this), previous = state[name];
      if (previous) this.removeEventListener(name, previous);
      state[name] = typeof fn === 'function' ? fn : null;
      if (state[name]) this.addEventListener(name, state[name]);
    }
  }
  MessagePort.prototype.addListener = MessagePort.prototype.on;
  MessagePort.prototype.removeListener = MessagePort.prototype.off;
  Object.defineProperty(MessagePort.prototype, Symbol.toStringTag, {value:'MessagePort', configurable:true});
  class MessageChannel {
    constructor() {
      const ports = host.portCreate();
      this.port1 = new MessagePort(token, ports[0]); this.port2 = new MessagePort(token, ports[1]);
    }
  }
  return {MessagePort, MessageChannel, receiveMessageOnPort, clonePrepared, adoptResource:native => new MessagePort(token, native)};
})

((host, builtins) => {
  const contexts = new WeakMap(), scripts = new WeakMap();
  const constants = Object.freeze({ DONT_CONTEXTIFY: Symbol('vm_context_no_contextify'), USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default') });
  const main = host.realmCreate(true);
  const fail = (code, message, Constructor = TypeError) => Object.assign(new Constructor(message), { code });
  const unsupported = name => { throw fail('ERR_NOT_IMPLEMENTED', `vm ${name} is not implemented`); };
  const object = (value, name) => { if (!value || typeof value !== 'object') throw fail('ERR_INVALID_ARG_TYPE', `${name} must be an object`); return value; };
  const options = value => value === undefined ? {} : typeof value === 'string' ? { filename: value } : object(value, 'options');
  const integer = (value, name, min, max) => {
    if (typeof value !== 'number') throw fail('ERR_INVALID_ARG_TYPE', `${name} must be a number`);
    if (!Number.isInteger(value) || value < min || value > max) throw fail('ERR_OUT_OF_RANGE', `Invalid ${name}`, RangeError);
    return value;
  };
  function createContext(sandbox = {}, raw = {}) {
    const config = options(raw);
    if (sandbox !== constants.DONT_CONTEXTIFY) object(sandbox, 'contextObject');
    if (contexts.has(sandbox)) return sandbox;
    for (const name of ['name', 'origin']) if (config[name] !== undefined && typeof config[name] !== 'string') throw fail('ERR_INVALID_ARG_TYPE', `${name} must be a string`);
    if (config.microtaskMode !== undefined) unsupported('microtaskMode');
    if (config.codeGeneration !== undefined) unsupported('codeGeneration');
    const realm = sandbox === constants.DONT_CONTEXTIFY ? host.realmCreate(false) : host.realmCreate(false, sandbox);
    host.vmDefaults(realm);
    const result = sandbox === constants.DONT_CONTEXTIFY ? realm.global : sandbox;
    contexts.set(result, realm);
    globalThis[Symbol.for('dsh.clone-markers')]?.markAsUncloneable(realm.global);
    return result;
  }
  function isContext(value) { object(value, 'object'); return contexts.has(value); }
  function context(value) {
    object(value, 'contextifiedObject');
    const realm = contexts.get(value);
    if (!realm) throw fail('ERR_INVALID_ARG_TYPE', 'contextifiedObject must be a vm.Context');
    return realm;
  }
  function execute(script, realm, raw) {
    const config = options(raw), timeout = config.timeout === undefined ? 0 : integer(config.timeout, 'timeout', 1, 4294967295);
    if (config.breakOnSigint) unsupported('breakOnSigint');
    return host.vmRun(scripts.get(script), realm, timeout);
  }
  class Script {
    constructor(code, raw) {
      code = '' + code;
      const config = options(raw), filename = config.filename ?? 'evalmachine.<anonymous>';
      if (typeof filename !== 'string') throw fail('ERR_INVALID_ARG_TYPE', 'filename must be a string');
      const line = config.lineOffset === undefined ? 0 : integer(config.lineOffset, 'lineOffset', -2147483648, 2147483646);
      if (config.columnOffset !== undefined && config.columnOffset !== 0) unsupported('columnOffset');
      if (config.cachedData !== undefined || config.produceCachedData) unsupported('cachedData');
      if (config.importModuleDynamically !== undefined) unsupported('importModuleDynamically');
      scripts.set(this, host.vmCompile(code, filename, line));
      globalThis[Symbol.for('dsh.clone-markers')]?.markAsUncloneable(this);
    }
    runInContext(sandbox, config) { return execute(this, context(sandbox), config); }
    runInThisContext(config) { return execute(this, main, config); }
    runInNewContext(sandbox = {}, raw) {
      const config = options(raw);
      return this.runInContext(createContext(sandbox, { name: config.contextName, origin: config.contextOrigin,
        codeGeneration: config.contextCodeGeneration, microtaskMode: config.microtaskMode }), config);
    }
    createCachedData() { return unsupported('cachedData'); }
  }
  const runInContext = (code, sandbox, config) => new Script(code, config).runInContext(sandbox, config);
  const runInNewContext = (code, sandbox, config) => new Script(code, config).runInNewContext(sandbox, config);
  const runInThisContext = (code, config) => new Script(code, config).runInThisContext(config);
  function compileFunction(code, params = [], raw) {
    if (typeof code !== 'string' || !Array.isArray(params) || params.some(param => typeof param !== 'string')) throw fail('ERR_INVALID_ARG_TYPE', 'Expected function body and parameter strings');
    const config = options(raw);
    if (config.contextExtensions !== undefined) unsupported('contextExtensions');
    const script = new Script(`(function(${params.join(',')}){\n${code}\n})`, { ...config, lineOffset: (config.lineOffset ?? 0) - 1 });
    return config.parsingContext === undefined ? script.runInThisContext() : script.runInContext(config.parsingContext);
  }
  function measureMemory() {
    return Promise.reject(fail('ERR_NOT_IMPLEMENTED', 'vm context memory attribution is not implemented'));
  }
  return { Script, createContext, isContext, runInContext, runInNewContext, runInThisContext, compileFunction, measureMemory, constants };
})

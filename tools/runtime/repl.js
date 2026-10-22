((host, builtins) => {
  const { EventEmitter } = builtins.events(), process = builtins.process();
  const { StringDecoder } = builtins.string_decoder(), { inspect } = builtins.util();
  const resources = new WeakMap();
  const REPL_MODE_SLOPPY = Symbol('repl-sloppy'), REPL_MODE_STRICT = Symbol('repl-strict');
  const coded = (message, code = 'ERR_INVALID_ARG_TYPE') => Object.assign(new TypeError(message), { code });
  const writer = value => inspect(value);
  class Recoverable extends SyntaxError {
    constructor(error) { super(error.message); this.err = error; }
  }
  function isValidSyntax(code) {
    if (typeof code !== 'string') throw coded('code must be a string');
    return host.realmCheckSyntax(code);
  }
  class REPLServer extends EventEmitter {
    constructor(options = {}) {
      super();
      if (typeof options === 'string') options = { prompt: options };
      if (options.terminal === true || options.breakEvalOnSigint) throw coded('Interactive terminal REPL is not implemented', 'ERR_NOT_IMPLEMENTED');
      this.input = options.input ?? process.stdin;
      this.output = options.output ?? process.stdout;
      this.useGlobal = !!options.useGlobal;
      this.ignoreUndefined = !!options.ignoreUndefined;
      this.replMode = options.replMode ?? REPL_MODE_SLOPPY;
      this.writer = options.writer ?? writer;
      this._prompt = options.prompt ?? '> ';
      this._closed = false;
      this.resetContext();
      if (options.eval !== undefined) {
        if (typeof options.eval !== 'function') throw coded('eval must be a function');
        this.eval = options.eval;
      }
      const decoder = new StringDecoder('utf8');
      let pending = '';
      this._onData = chunk => {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, newline).replace(/\r$/, ''); pending = pending.slice(newline + 1);
          this.eval(line, this.context, 'REPL', (error, value) => {
            if (error) this._handleError(error);
            else if (!this.ignoreUndefined || value !== undefined) { this.context._ = value; this.output.write(this.writer(value) + '\n'); }
            this.displayPrompt();
          });
        }
      };
      this._onEnd = () => this.close();
      this.input.on('data', this._onData); this.input.once('end', this._onEnd);
      this.displayPrompt();
    }
    resetContext() {
      const resource = host.realmCreate(this.useGlobal), context = resource.global;
      if (!this.useGlobal) {
        for (const key of Reflect.ownKeys(globalThis)) {
          if (!Object.prototype.hasOwnProperty.call(context, key)) Object.defineProperty(context, key, Object.getOwnPropertyDescriptor(globalThis, key));
        }
        context.global = context;
        context.console = new (builtins.console().Console)(this.output, this.output);
      }
      const require = builtins.module().createRequire(builtins.path().join(process.cwd(), 'repl'));
      context.require = require;
      context.module = new (builtins.module().Module)('<repl>');
      context.module.filename = null;
      context.module.exports = {}; context.module.paths = require.resolve.paths(''); context.module.require = require;
      context.exports = context.module.exports;
      resources.set(this, resource); this.context = context;
      this.emit('reset', context);
    }
    eval(code, context, filename, callback) {
      if (typeof code !== 'string' || typeof filename !== 'string' || typeof callback !== 'function') throw coded('Expected source, context, filename and callback');
      if (context !== this.context) throw coded('Unknown REPL context', 'ERR_INVALID_ARG_VALUE');
      const complete = host.asyncContextBind(callback);
      let program = code;
      const expression = '(' + code.trim() + ')';
      if (code.trimStart().startsWith('{') && isValidSyntax(expression)) program = expression;
      let result;
      try { result = host.realmEvaluate(resources.get(this), program, filename, this.replMode === REPL_MODE_STRICT); }
      catch (error) { complete(error); return; }
      result.then(completion => complete(null, completion.value), error => this._handleError(error));
    }
    _handleError(error) {
      this.context._error = error;
      let text;
      try { text = inspect(error); } catch { text = '[unprintable exception]'; }
      this.output.write('Uncaught ' + text + '\n');
    }
    displayPrompt() { if (!this._closed) this.output.write(this._prompt); }
    setPrompt(prompt) { this._prompt = String(prompt); }
    getPrompt() { return this._prompt; }
    close() {
      if (this._closed) return;
      this._closed = true; this.input.off('data', this._onData); this.input.off('end', this._onEnd);
      process.nextTick(() => this.emit('exit'));
    }
  }
  return { REPLServer, Recoverable, start: options => new REPLServer(options), writer, isValidSyntax,
    REPL_MODE_SLOPPY, REPL_MODE_STRICT };
})

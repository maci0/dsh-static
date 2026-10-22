declare function runEmbeddedRuntime(source: string, args: string): number

const status = runEmbeddedRuntime(`(() => {
  const process = __scr_require('node:process');
  const console = __scr_require('node:console');
  const mode = process.argv[2];
  if (mode === 'evaluate') return Function(process.argv[3])();
  if (mode === 'resolve-evaluate') return import('/__dsh_runtime__/module-loader.mjs').then(() => Function(process.argv[3])());
  if (mode === 'modules') return import('/__dsh_fixture__/entry.mjs').then(module => console.log(JSON.stringify({result: module.result, url: module.url})));
  if (mode === 'invalid-exports') return import('/__dsh_fixture__/invalid.mjs');
  if (mode === 'exit-code') { process.exitCode = 37; return; }
  if (mode === 'throw') throw new Error('runtime throw control');
  if (mode === 'reject') { Promise.reject(new Error('runtime rejection control')); return; }
  const fs = __scr_require('node:fs');
  const os = __scr_require('node:os');
  const path = __scr_require('node:path');
  if (mode === 'packages') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-package-control-'));
    const names = ['sharp/lib', 'node-pty/lib', 'koffi', 'chokidar', '@opentelemetry/api-logs'];
    try {
      const loaded = names.map(name => {
        const entry = path.join(root, 'node_modules', name, 'index.js');
        fs.mkdirSync(path.dirname(entry), { recursive: true });
        fs.writeFileSync(entry, 'module.exports = ' + JSON.stringify(name));
        return __scr_require(entry);
      });
      console.log(JSON.stringify(loaded));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    return;
  }
  const { DatabaseSync } = __scr_require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const version = db.prepare('select sqlite_version() as version').get().version;
  db.exec('create virtual table documents using fts5(body)');
  db.prepare('insert into documents(body) values (?)').run('native runtime');
  const found = db.prepare('select body from documents where documents match ?').get('runtime').body;
  db.close();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-runtime-control-'));
  let read;
  try {
    fs.writeFileSync(path.join(root, 'state'), 'persisted');
    read = fs.readFileSync(path.join(root, 'state'), 'utf8');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  console.log(JSON.stringify({ answer: Function('return 40+2')(), version, found, read, args: process.argv.slice(2) }));
  __scr_require('node:timers').setTimeout(() => console.log('embedded timer completed'), 10);
})()`, process.argv.slice(1).join('\0') + '\0')
if (status !== 0) process.exit(status)
console.log('native host completed')

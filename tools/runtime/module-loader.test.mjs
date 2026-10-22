import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createResolver } from './module-loader.mjs'

const binary = new URL('./.build/probe', import.meta.url).pathname
function sourceUrlComparison(t, source) {
  const { root } = setup(t)
  const options = { cwd:root, encoding:'utf8', timeout:10000, env:{ HOME:root, USERPROFILE:root, TMPDIR:root, PATH:'' } }
  const expected = spawnSync(process.execPath,['--expose-gc','-e',`Function(${JSON.stringify(source)})()`],options)
  const actual = spawnSync(binary,['resolve-evaluate',source],options)
  assert.ifError(expected.error);assert.ifError(actual.error)
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  const value = JSON.parse(actual.stdout.split('\n')[0])
  assert.deepEqual(value,JSON.parse(expected.stdout))
  return value
}

test('data URL modules execute real imports and awaits with stable URL and fragment identities', t => {
  const result = sourceUrlComparison(t, `return(async()=>{const code='import {basename} from "node:path";await Promise.resolve();globalThis.__dataRuns=(globalThis.__dataRuns??0)+1;export const runs=globalThis.__dataRuns;export const value=basename("/a/雪");export const url=import.meta.url;export const builtin=import.meta.resolve("node:path");',url='data:text/javascript,'+encodeURIComponent(code);const a=await import(url),b=await import(url),c=await import(url+'#other');console.log(JSON.stringify({value:a.value,builtin:a.builtin,url:a.url===url,fragment:c.url===url+'#other',same:a===b,different:a!==c,runs:[a.runs,c.runs]}))})();`)
  assert.equal(result.value, '雪'); assert.deepEqual(result.runs, [1, 2])
})

test('data URL module bytes use percent decoding, UTF-8 and forgiving base64', t => {
  sourceUrlComparison(t, `return(async()=>{const sources=['data:text/javascript,export default "雪+%zz"','data:text/javascript,export default "%FF"','data:application/javascript;charset=utf-8,export default 42','data:TEXT/JAVASCRIPT;base64,'+Buffer.from('export default "雪"').toString('base64').replace(/=/g,'').split('').join('%20'),'data:text/javascript;BASE64,'+Buffer.from('export default 43').toString('base64')],values=[];for(const url of sources)values.push((await import(url)).default);console.log(JSON.stringify(values))})();`)
})

test('data URL modules resolve and load absolute file URLs without inventing a relative base', t => {
  const result = sourceUrlComparison(t, `return(async()=>{const {pathToFileURL}=await import('node:url'),file=pathToFileURL(process.cwd()+'/a/entry.mjs').href,code='import value from '+JSON.stringify(file)+';export default {value,resolved:import.meta.resolve('+JSON.stringify(file)+')};';const module=await import('data:text/javascript,'+encodeURIComponent(code));console.log(JSON.stringify({value:module.default.value,absolute:module.default.resolved===file}))})();`)
  assert.deepEqual(result, { value: 41, absolute: true })
})

test('data URL modules reject invalid payloads and relative bases without searching disk packages', t => {
  const result = sourceUrlComparison(t, `return(async()=>{const errors=[];for(const url of ['data:text/javascript;base64,%%%','data:text/javascript;base64,A','data:text/javascript','data:text/plain,hello','https://example.invalid/module.mjs',...['./missing.mjs','/missing.mjs','missing-package'].map(spec=>'data:text/javascript,'+encodeURIComponent('import '+JSON.stringify(spec)+';'))])try{await import(url)}catch(error){errors.push({name:error.name,code:error.code})}console.log(JSON.stringify(errors))})();`)
  assert.equal(result.length, 8)
})

test('JSON data URL attributes are checked on cache hits and static imports', t => {
  const result = sourceUrlComparison(t, `return(async()=>{const url='data:application/json,'+encodeURIComponent('{"value":42}'),errors=[];const first=await import(url,{with:{type:'json'}});for(const attributes of [undefined,{type:'javascript'},{other:'value'}])try{await import(url,{with:attributes})}catch(error){errors.push({name:error.name,code:error.code})}const source='import value from '+JSON.stringify(url)+' with {type:"json"};export default value.value;',nested=await import('data:text/javascript,'+encodeURIComponent(source));let incompatible;try{await import('data:text/javascript,export default 1',{with:{type:'json'}})}catch(error){incompatible={name:error.name,code:error.code}}console.log(JSON.stringify({first:first.default,same:first===await import(url,{with:{type:'json'}}),nested:nested.default,errors,incompatible}))})();`)
  assert.equal(result.nested, 42); assert.equal(result.errors.length, 3)
})
const setup = t => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-resolver-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, contents) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), typeof contents === 'string' ? contents : JSON.stringify(contents))
  }
  write('a/package.json', { name: 'owner', type: 'module', exports: { '.': './entry.mjs' }, imports: { '#internal': './internal.mjs', '#alias': 'shared' } })
  write('a/entry.mjs', 'export default 41;')
  write('a/internal.mjs', 'export default 42;')
  write('a/node_modules/shared/package.json', { name: 'shared', exports: { '.': { import: './esm.mjs', require: './cjs.cjs' }, './feature/*': './features/*.mjs', './hidden': null } })
  write('a/node_modules/shared/esm.mjs', 'export default "a-import";')
  write('a/node_modules/shared/cjs.cjs', 'module.exports = "a-require";')
  write('a/node_modules/shared/features/one.mjs', 'export default 1;')
  write('b/package.json', { type: 'module' })
  write('b/node_modules/shared/package.json', { name: 'shared', main: './index.cjs' })
  write('b/node_modules/shared/index.cjs', 'module.exports = "b-require";')
  write('c/entry.mjs', 'export default 0;')
  return { root, write, parent: join(root, 'a/entry.mjs') }
}

test('live resolution preserves conditional exports, imports, self references and package scopes', t => {
  const { root, parent } = setup(t)
  const { resolve } = createResolver()
  assert.equal(resolve(parent, 'shared'), join(root, 'a/node_modules/shared/esm.mjs'))
  assert.equal(resolve(parent, 'shared', 'require'), join(root, 'a/node_modules/shared/cjs.cjs'))
  assert.equal(resolve(join(root, 'b/entry.mjs'), 'shared', 'require'), join(root, 'b/node_modules/shared/index.cjs'))
  assert.equal(resolve(parent, '#internal'), join(root, 'a/internal.mjs'))
  assert.equal(resolve(parent, '#alias'), join(root, 'a/node_modules/shared/esm.mjs'))
  assert.equal(resolve(parent, 'owner'), parent)
  assert.equal(resolve(parent, 'shared/feature/one'), join(root, 'a/node_modules/shared/features/one.mjs'))
  assert.equal(resolve(parent, 'fs'), 'node:fs')
  assert.throws(() => resolve(join(root, 'c/entry.mjs'), 'shared'), { code: 'ERR_MODULE_NOT_FOUND' })
  assert.throws(() => resolve(parent, 'shared/hidden'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
  assert.throws(() => resolve(parent, 'shared/cjs.cjs', 'require'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' })
})

test('CommonJS callbacks retain their real filename and source line in engine errors', t => {
  const { root, write } = setup(t)
  const filename = join(root, 'a/diagnostic.cjs')
  write('a/diagnostic.cjs', 'exports.fail=function diskDiagnosticFrame(){\n throw new Error("disk context");\n};')
  const source = `return import(${JSON.stringify(filename)}).then(module=>{try{module.default.fail()}catch(error){console.log(JSON.stringify({message:error.message,named:error.stack.includes('diskDiagnosticFrame'),file:error.stack.includes(${JSON.stringify(filename+':2:')})}))}})`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding:'utf8', timeout:10000 })
  const actual = spawnSync(binary, ['resolve-evaluate',source], { encoding:'utf8', timeout:10000 })
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('CommonJS compile failures leave no cached exports and allow a repaired module to load', t => {
  const { root } = setup(t),filename=join(root,'a/repaired.cjs')
  const source=`return(async()=>{const {createRequire}=await import('node:module'),fs=await import('node:fs'),require=createRequire(${JSON.stringify(join(root,'a/entry.mjs'))}),file=${JSON.stringify(filename)},failures=[];fs.writeFileSync(file,'module.exports = ;');for(let n=0;n<2;n++){try{require(file);failures.push('allowed')}catch(error){failures.push(error.name)}}const cached=Object.hasOwn(require.cache,file);fs.writeFileSync(file,'module.exports = 42;');console.log(JSON.stringify({failures,cached,repaired:require(file)}))})();`
  const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:10000})
  const actual=spawnSync(binary,['resolve-evaluate',source],{encoding:'utf8',timeout:10000})
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
})

test('live resolution follows linked packages and reads manifest edits', t => {
  const { root, parent, write } = setup(t)
  write('linked/package.json', { name: 'linked', exports: './one.mjs' })
  write('linked/one.mjs', 'export default 1')
  write('linked/two.mjs', 'export default 2')
  symlinkSync(join(root, 'linked'), join(root, 'a/node_modules/linked'))
  const { resolve } = createResolver()
  assert.equal(resolve(parent, 'linked'), join(root, 'linked/one.mjs'))
  write('linked/package.json', { name: 'linked', exports: './two.mjs' })
  assert.equal(resolve(parent, 'linked'), join(root, 'linked/two.mjs'))
})

test('exports reject traversal and broken configuration without loading hidden files', t => {
  const { root, parent, write } = setup(t)
  const { resolve } = createResolver()
  for (const target of ['../outside.mjs', './%2e%2e/outside.mjs', './node_modules/hidden.mjs']) {
    write('a/node_modules/shared/package.json', { name: 'shared', exports: target })
    assert.throws(() => resolve(parent, 'shared'), { code: 'ERR_INVALID_PACKAGE_TARGET' })
  }
  write('a/node_modules/shared/package.json', '{broken')
  assert.throws(() => resolve(parent, 'shared'), { code: 'ERR_INVALID_PACKAGE_CONFIG' })
  assert.throws(() => resolve(parent, './node_modules'), { code: 'ERR_UNSUPPORTED_DIR_IMPORT' })
  assert.throws(() => resolve(parent, '#'), { code: 'ERR_PACKAGE_IMPORT_NOT_DEFINED' })
  assert.ok(root)
})

test('embedded resolution is keyed by importer and import kind', () => {
  const edges = new Map([
    ['a:shared:import', '/embedded/a-import.mjs'],
    ['a:shared:require', '/embedded/a-require.cjs'],
    ['b:shared:import', '/embedded/b-import.mjs'],
  ])
  const { resolve } = createResolver({ embeddedResolve: (from, spec, kind) => edges.get(`${from}:${spec}:${kind}`) })
  assert.equal(resolve('a', 'shared'), '/embedded/a-import.mjs')
  assert.equal(resolve('a', 'shared', 'require'), '/embedded/a-require.cjs')
  assert.equal(resolve('b', 'shared'), '/embedded/b-import.mjs')
  assert.throws(() => resolve('/__dsh_nonexistent__/entry.mjs', 'shared'), { code: 'ERR_MODULE_NOT_FOUND' })
})

test('the static runtime resolves and executes live package code with Node results', t => {
  const { root, parent } = setup(t)
  const source = `return (async () => {
    const { createRequire } = await import('node:module');
    const requireA = createRequire(${JSON.stringify(parent)});
    const requireB = createRequire(${JSON.stringify(join(root, 'b/entry.mjs'))});
    const requireC = createRequire(${JSON.stringify(join(root, 'c/entry.mjs'))});
    const codes = [];
    for (const [req, name] of [[requireA, 'shared/hidden'], [requireC, 'shared']]) {
      try { req(name); } catch (error) { codes.push(error.code); }
    }
    const entry = await import(${JSON.stringify(join(root, 'a/entry.mjs'))});
    console.log(JSON.stringify({ a: requireA('shared'), b: requireB('shared'), self: requireA.resolve('owner'), entry: entry.default, codes }));
  })();`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding: 'utf8', timeout: 10_000 })
  const actual = spawnSync(binary, ['resolve-evaluate', source], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.equal(actual.stdout.replace(/native host completed\n$/, ''), expected.stdout)
})

test('the static runtime serves and requests real HTTP over loopback', () => {
  const source = `return (async () => {
    const http = await import('node:http');
    const server = http.createServer((request, response) => { if (!(response instanceof http.ServerResponse)) throw new Error('wrong response class'); response.setHeader('content-type', 'text/plain; charset=utf-8'); response.end('native 雪 ' + request.url); });
    server.listen(0, '127.0.0.1', () => {
      http.get('http://127.0.0.1:' + server.address().port + '/control', response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => { console.log(response.statusCode, response.headers['content-type'], Buffer.concat(chunks).toString()); server.close(); });
      }).on('error', error => { server.close(); throw error; });
    });
  })();`
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding: 'utf8', timeout: 10_000 })
  const actual = spawnSync(binary, ['resolve-evaluate', source], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.equal(actual.stdout.replace(/native host completed\n$/, ''), expected.stdout)
})

test('HTTP response headers reject injection and handler exceptions fail the native process', () => {
  const request = handler => `return import('node:http').then(http => {
    const server = http.createServer((request, response) => { ${handler} });
    server.listen(0, '127.0.0.1', () => http.get('http://127.0.0.1:' + server.address().port, response => {
      response.on('data', data => console.log(data.toString())); response.on('end', () => server.close());
    }));
  });`
  const source = request(`try { response.setHeader('x-test', 'bad\\r\\ninjected: value'); } catch (error) { response.statusCode = 400; response.end(error.code); }`)
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], { encoding: 'utf8', timeout: 10_000 })
  const actual = spawnSync(binary, ['resolve-evaluate', source], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.equal(actual.stdout.replace(/native host completed\n$/, ''), expected.stdout)
  const failed = spawnSync(binary, ['resolve-evaluate', request(`throw new Error('network listener control');`)], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(failed.error, undefined)
  assert.equal(failed.status, 1, failed.stderr)
  assert.ok(failed.stderr.includes('network listener control'), failed.stderr)
})

test('native addon files fail explicitly instead of being interpreted as JavaScript', t => {
  const { parent, write } = setup(t)
  write('a/unsupported.node', 'module.exports = "must not run";')
  const source = `return import('node:module').then(({createRequire}) => { try { createRequire(${JSON.stringify(parent)})('./unsupported.node'); } catch (error) { console.log(error.code); } });`
  const actual = spawnSync(binary, ['resolve-evaluate', source], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.equal(actual.stdout, 'ERR_DLOPEN_FAILED\nnative host completed\n')
})

test('only the known system package version selects the static flock binding', t => {
  const { root, write } = setup(t)
  const packageRoot = join(root,'system')
  const path = join(packageRoot,'bin/musl/system.node')
  const check = (name, version) => {
    write('system/package.json',{name,version})
    return spawnSync(binary,['resolve-evaluate',`return import('node:module').then(({createRequire})=>{try{const binding=createRequire(${JSON.stringify(join(packageRoot,'entry.js'))})(${JSON.stringify(path)});console.log(typeof binding.tryLock);}catch(error){console.log(error.code);}});`],{encoding:'utf8',timeout:10_000})
  }
  write('system/bin/musl/system.node','throw new Error("must never evaluate addon bytes");')
  const known = check('@deepseek-ai/node-addon-system-linux-x64','0.1.2')
  assert.equal(known.status,0,known.stderr)
  assert.equal(known.stdout,'function\nnative host completed\n')
  for (const [name,version] of [['other','0.1.2'],['@deepseek-ai/node-addon-system-linux-x64','0.1.3']]) {
    const unknown=check(name,version)
    assert.equal(unknown.status,0,unknown.stderr)
    assert.equal(unknown.stdout,'ERR_DLOPEN_FAILED\nnative host completed\n')
  }
})

test('CLI module evaluation uses real ESM imports, top-level await and an in-memory entry', t => {
  const {root,write}=setup(t)
  write('[eval1]', 'throw new Error("the CLI entry must not read this file")')
  const source=`import value from './a/entry.mjs';import {basename} from 'node:path';await new Promise(resolve=>setTimeout(resolve,1));console.log(JSON.stringify({value,url:basename(import.meta.url)}));`
  const expected=spawnSync(process.execPath,['--input-type=module','--eval',source],{cwd:root,encoding:'utf8',timeout:10000})
  const actual=spawnSync(binary,['resolve-evaluate',`return import('/__dsh_runtime__/module-loader.mjs').then(module=>module.evaluateModule(${JSON.stringify(source)}));`],{cwd:root,encoding:'utf8',timeout:10000})
  assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr)
  assert.equal(actual.stdout.replace(/native host completed\n$/,''),expected.stdout)
  assert.deepEqual(JSON.parse(expected.stdout),{value:41,url:'[eval1]'})
})

test('CLI modules preserve actual failures, unresolved await and explicit exit decisions',t=>{
  const {root}=setup(t)
  for(const source of [
    'import { from',
    "throw new Error('CLI module failure control')",
    "await Promise.reject(new Error('CLI await failure control'))",
    'await new Promise(()=>{})',
    'process.exitCode=37;await new Promise(()=>{})',
    'await new Promise(()=>process.exit(0))',
    "let release;const ready=new Promise(resolve=>release=resolve);process.once('beforeExit',()=>setTimeout(release,1));await ready;console.log('resumed');",
  ]){
    const expected=spawnSync(process.execPath,['--input-type=module','--eval',source],{cwd:root,encoding:'utf8',timeout:10000})
    const actual=spawnSync(binary,['resolve-evaluate',`return import('/__dsh_runtime__/module-loader.mjs').then(module=>module.evaluateModule(${JSON.stringify(source)}));`],{cwd:root,encoding:'utf8',timeout:10000})
    assert.ifError(expected.error);assert.ifError(actual.error);assert.equal(actual.signal,null,actual.stderr);assert.equal(actual.status,expected.status,source+'\n'+actual.stderr)
    assert.equal(actual.stdout.replace(/native host completed\n$/,''),expected.stdout)
    if(source.includes('failure control'))assert.match(actual.stderr,/failure control/)
  }
})

test('real sourceURL comments label nested functions while strings, templates and block comments remain data',t=>{
  const cases = [
    ['return function inner(){throw Error("control")};\n//# sourceURL=chosen-雪.js','chosen-雪.js',true],
    ['return function inner(){throw Error("control")};\n//@ sourceURL=legacy.js','legacy.js',true],
    ['return function inner(){throw Error("control")};\n//# sourceURL=first.js\n//# sourceURL=last.js','last.js',true],
    ['return function inner(){throw Error("control")};\n//# sourceURL=first.js\n//# sourceURL=invalid label','first.js',false],
    ['return function inner(){throw Error("control")};\n//# sourceURL=','sourceURL=',false],
    ['return function inner(){throw Error("control")};\n//#  sourceURL=spaced.js','spaced.js',false],
    ['return function inner(){throw Error("control")};\n//# sourceURL=trimmed.js \t','trimmed.js',true],
    ['const text="//# sourceURL=string.js";return function inner(){throw Error("control")};','string.js',false],
    ['const text=`//# sourceURL=template.js`;return function inner(){throw Error("control")};','template.js',false],
    ['/* //# sourceURL=block.js */return function inner(){throw Error("control")};','block.js',false],
    ['return function inner(){throw Error("control")};\n//#\u00a0sourceURL=unicode-space.js','unicode-space.js',true],
    ['return function inner(){throw Error("control")};\n//# sourceURL=line-end.js\u2028','line-end.js',true],
  ]
  const result=sourceUrlComparison(t,`const cases=${JSON.stringify(cases)};console.log(JSON.stringify(cases.map(([code,label])=>{try{Function(code)()()}catch(error){return error.stack.includes(label)}})));`)
  assert.deepEqual(result,cases.map(row=>row[2]))
})

test('sourceURL debug labels preserve the actual ESM import base and import.meta.url',t=>{
  const {root,write}=setup(t),entry=join(root,'a/source-url.mjs')
  write('a/dependency.mjs','export default 42;')
  write('a/source-url.mjs','export async function run(){const {default:value}=await import("./dependency.mjs");try{throw Error("origin")}catch(error){return {value,url:import.meta.url,label:error.stack.includes("virtual-label.js")}}}\n//# sourceURL=virtual-label.js')
  const result=sourceUrlComparison(t,`return import(${JSON.stringify(entry)}).then(module=>module.run()).then(value=>console.log(JSON.stringify(value)));`)
  assert.equal(result.value,42);assert.equal(result.label,true);assert.ok(result.url.endsWith('/a/source-url.mjs'))
})

test('structured stack call sites use sourceURL labels from the actual compiled function',t=>{
  const result=sourceUrlComparison(t,`Error.prepareStackTrace=(error,frames)=>frames.map(frame=>({name:frame.getFunctionName(),file:frame.getScriptNameOrSourceURL()}));const fn=Function('return function labelled(){return new Error("site").stack};\\n//# sourceURL=structured-label.js')();const site=fn().find(site=>site.name==='labelled');console.log(JSON.stringify(site));`)
  assert.deepEqual(result,{name:'labelled',file:'structured-label.js'})
})

test('sourceURL atoms survive real bytecode serialization, restoration and collection',t=>{
  const program='(()=>{function retained(){throw Error("roundtrip")};return retained})()\n//# sourceURL=bytecode-雪.js'
  const result=sourceUrlComparison(t,`const source=${JSON.stringify(program)},fn=typeof dshTestBytecodeRoundtrip==='function'?dshTestBytecodeRoundtrip(source):(0,eval)(source);gc();try{fn()}catch(error){console.log(JSON.stringify({message:error.message,label:error.stack.includes('bytecode-雪.js'),name:error.stack.includes('retained')}))}`)
  assert.deepEqual(result,{message:'roundtrip',label:true,name:true})
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'dsh-glob 雪-'))
for (const path of ['packages/core/alpha', 'packages/tools/beta', 'packages/tools/gamma', 'nested/deeper', '.hidden']) mkdirSync(join(root, path), { recursive: true })
for (const path of ['packages/core/alpha/package.json', 'packages/tools/beta/package.json', 'packages/tools/gamma/package.json', 'nested/a.js', 'nested/b.ts', 'nested/.dot.js', 'nested/deeper/雪.js', 'top.js', 'top.txt', '.hidden/secret.js']) writeFileSync(join(root, path), path)
symlinkSync('nested', join(root, 'linked'))
symlinkSync('top.js', join(root, 'alias.js'))
symlinkSync('missing', join(root, 'dangling'))
const fifo = spawnSync('mkfifo', [join(root, 'fifo')], { encoding: 'utf8' })
assert.equal(fifo.status, 0, fifo.stderr)
after(() => rmSync(root, { recursive: true, force: true }))

test('the SDK glob instance serves concurrent native callers through its owning thread', () => {
  const options = JSON.stringify({ cwd: root, exclude: [], followSymlinks: false, withFileTypes: false })
  const result = spawnSync(new URL('./.build/fixture-glob-threads', import.meta.url).pathname, [options], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { HOME: root, USERPROFILE: root, TMPDIR: root, PATH: '', LANG: 'C.UTF-8' },
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '256 native glob calls completed from eight concurrent threads\n')
})

function compare(body, env=process.env) {
  const source = `return Promise.all([import('node:fs'), import('node:url')]).then(async ([fs, url]) => {const root=${JSON.stringify(root)};${body}});`
  const options = { encoding: 'utf8', timeout: 10_000, cwd: root, env }
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], options)
  const actual = spawnSync(new URL('./.build/probe', import.meta.url).pathname, ['evaluate', source], options)
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]), JSON.parse(expected.stdout))
}

test('native glob executes the harness package pattern, globstars, braces, extglobs and pattern arrays like Node', () => {
  compare(`console.log(JSON.stringify(['packages/*/*/package.json', '**/*.js', '**/*.{js,ts}', '**/@(a|b).*', ['**/*.js','top.*'], '.hidden/**/*', 'nothing/**', []].map(pattern => fs.globSync(pattern,{cwd:root}))));`)
})

test('native glob applies exclusions, symlink traversal, URL cwd and the actual process cwd like Node', () => {
  compare(`console.log(JSON.stringify([
    fs.globSync('**/*',{cwd:root,exclude:['packages/**','nested/deeper/**']}),
    fs.globSync('**/*.js',{cwd:root,followSymlinks:true}),
    fs.globSync('**/*.js',{cwd:url.pathToFileURL(root+'/')}),
    fs.globSync('top.*'),fs.globSync('**/*',{cwd:root+'/missing'})
  ]));`)
})

test('native glob Dirents preserve names, parents and real file, directory, symlink and FIFO kinds like Node', () => {
  compare(`const encode = entry => ({name:entry.name,parentPath:entry.parentPath,keys:Object.keys(entry),class:entry.constructor.name,
    kinds:[entry.isFile(),entry.isDirectory(),entry.isSymbolicLink(),entry.isFIFO(),entry.isSocket(),entry.isCharacterDevice(),entry.isBlockDevice()]});
    console.log(JSON.stringify([fs.globSync('*',{cwd:root,withFileTypes:true}).map(encode),fs.globSync('**/*.js',{cwd:root,withFileTypes:true,followSymlinks:true}).map(encode)]));`)
})

test('native glob validates arguments before invoking the filesystem like Node', () => {
  compare(`const cases = [[42,{}],[null,{}],[{},{}],[[1],{}],['*',null],['*',[]],['*',{cwd:42}],['*',{exclude:42}],['*',{exclude:[1]}],['*',{followSymlinks:1}]];
    console.log(JSON.stringify(cases.map(args=>{try{fs.globSync(...args);return 'unexpected'}catch(error){return [error.name,error.code]}})));`)
})

test('unported glob callback exclusions fail explicitly instead of returning unfiltered matches', () => {
  const source = `return import('node:fs').then(fs=>{try{fs.globSync('*',{cwd:${JSON.stringify(root)},exclude:()=>true});throw Error('unexpected successful glob')}catch(error){if(error.code!=='ERR_NOT_IMPLEMENTED')throw error;console.log(error.code)}});`
  const result = spawnSync(new URL('./.build/probe', import.meta.url).pathname, ['evaluate', source], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ERR_NOT_IMPLEMENTED\nnative host completed\n')
})

test('async glob callbacks and iterators export real matches and Dirents through both builtin namespaces', () => {
  compare(`const fsp=await import('node:fs/promises');const collect=async iterable=>{const values=[];for await(const value of iterable)values.push(value);return values;};
    const values=await collect(fsp.glob('**/*.{js,ts}',{cwd:url.pathToFileURL(root+'/'),exclude:['nested/deeper/**']}));
    const callback=await new Promise((resolve,reject)=>fs.glob(['top.*','nested/*.js'],{cwd:root},(error,values)=>error?reject(error):resolve(values)));
    const entries=await collect(fsp.glob('*',{cwd:root,withFileTypes:true}));
    const normalized=entries.map(e=>({name:e.name,parentPath:e.parentPath,class:e.constructor.name,kinds:[e.isFile(),e.isDirectory(),e.isSymbolicLink(),e.isFIFO(),e.isSocket(),e.isCharacterDevice(),e.isBlockDevice()]})).sort((a,b)=>a.name.localeCompare(b.name));
    console.log(JSON.stringify({values:values.sort(),callback:callback.sort(),entries:normalized,empty:await collect(fsp.glob([],{cwd:root}))}));`)
})

test('async glob leaves the calling event loop responsive while native work waits in the real worker pool', () => {
  compare(`const {glob}=await import('node:fs/promises');const {AsyncLocalStorage}=await import('node:async_hooks');const als=new AsyncLocalStorage();
    const fd=fs.openSync(root+'/fifo','r+');try{
      const reads=Array.from({length:4},()=>new Promise((resolve,reject)=>fs.read(fd,Buffer.alloc(1),0,1,null,(error,count)=>error?reject(error):resolve(count))));
      const query=als.run('glob-owner',async()=>{const matches=[];for await(const value of glob('top.*',{cwd:root}))matches.push(value);return {matches:matches.sort(),store:als.getStore()};});
      let finished=false;query.then(()=>finished=true);let pending;
      await new Promise(resolve=>setTimeout(()=>{pending=!finished;fs.writeSync(fd,Buffer.from('abcd'));resolve();},20));
      const value=await query;const counts=await Promise.all(reads);console.log(JSON.stringify({pending,counts,value}));
    }finally{fs.closeSync(fd);}`, {...process.env,UV_THREADPOOL_SIZE:'4'})
})

test('async glob validates callback arguments synchronously and iterator arguments on iteration like Node', () => {
  compare(`const fsp=await import('node:fs/promises');const results=[];
    const cases=[[42,{}],[null,{}],[[1],{}],['*',null],['*',[]],['*',{cwd:42}],['*',{exclude:42}],['*',{exclude:[1]}],['*',{followSymlinks:1}]];
    for(const args of cases){
      try{fs.glob(...args,()=>{});results.push('callback accepted')}catch(error){results.push(['throw',error.name,error.code]);}
      let phase='call';try{const iterator=fsp.glob(...args);phase='next';await iterator.next();results.push('iterator accepted');}catch(error){results.push([phase,error.name,error.code]);}
    }
    for(const cb of [undefined,1,'callback'])try{fs.glob('*',cb);results.push('accepted callback')}catch(error){results.push([error.name,error.code]);}
    console.log(JSON.stringify(results));`)
})

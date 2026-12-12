import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const staged = process.env.DSH_STAGED_DIST ?? join(root, 'tools/runtime/.build/staged')

test('standalone file execution preserves ESM, CommonJS main metadata and Node launch arguments', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-native-file-'))
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home }
    for (const key of ['DSH_HOME', 'DSH_INSTALL', 'DEEPSEEK_API_KEY', 'NODE_TEST_CONTEXT']) delete env[key]
    writeFileSync(join(home, 'package.json'), '{"type":"module"}')
    writeFileSync(join(home, 'value 雪.mjs'), 'export default 42;')
    const metadata = "args:process.argv.slice(1),exe:process.argv[0]===process.execPath,argv0:process.argv0,execArgv:process.execArgv,home:process.env.DSH_HOME??null"
    const esm = `import value from './value 雪.mjs';await new Promise(resolve=>setTimeout(resolve,1));console.log(JSON.stringify({value,url:import.meta.url,resolved:import.meta.resolve('./value 雪.mjs'),${metadata}}));`
    writeFileSync(join(home, 'entry 雪.mjs'), esm)
    writeFileSync(join(home, 'entry.js'), esm)
    writeFileSync(join(home, 'child.cjs'), "module.exports={id:module.id,parent:module.parent.id,main:require.main===module.parent,loaded:module.loaded,parentLoaded:module.parent.loaded};")
    writeFileSync(join(home, 'entry.cjs'), `const child=require('./child.cjs');console.log(JSON.stringify({id:module.id,filename:module.filename,parent:module.parent,loaded:module.loaded,main:require.main===module,processMain:process.mainModule===module,paths:module.paths,child,childLoaded:module.children[0].loaded,childCached:require.cache[require.resolve('./child.cjs')]===module.children[0],${metadata}}));`)
    symlinkSync(join(home, 'entry.cjs'), join(home, 'linked.cjs'))
    for (const name of ['entry 雪.mjs', 'entry.js', 'entry.cjs', 'linked.cjs']) {
      for (const filename of [join(home, name), './' + name, name]) {
        const args = ['--max-old-space-size=128', filename, 'space 雪', '--profile', 'web']
        const options = { cwd: home, env, argv0: 'chosen-file-name', encoding: 'utf8', timeout: 10000 }
        const expected = spawnSync(process.execPath, args, options), actual = spawnSync(join(staged, 'dsh'), args, options)
        assert.ifError(expected.error); assert.ifError(actual.error)
        assert.equal(expected.status, 0, expected.stderr); assert.equal(actual.status, 0, actual.stderr)
        assert.deepEqual(JSON.parse(actual.stdout), JSON.parse(expected.stdout))
      }
    }
    for (const program of ["throw new Error('standalone file failure')", 'await new Promise(()=>{})', 'await new Promise(()=>process.exit(0))', 'process.exitCode=37;await Promise.resolve()']) {
      const filename = join(home, 'exit.mjs'); writeFileSync(filename, program)
      const options = { cwd: home, env, encoding: 'utf8', timeout: 10000 }
      const expected = spawnSync(process.execPath, [filename], options), actual = spawnSync(join(staged, 'dsh'), [filename], options)
      assert.ifError(actual.error); assert.equal(actual.signal, null); assert.equal(actual.status, expected.status, actual.stderr)
      if (program.includes('failure')) assert.match(actual.stderr, /standalone file failure/)
    }
    assert.equal(existsSync(join(home, '.dsh-native')), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('standalone heap flag enforces an engine allocation budget and rejects invalid limits', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-native-heap-'))
  try {
    const filename = join(home, 'allocate.mjs')
    writeFileSync(filename, "const arrays=[];try{for(let i=0;i<6;i++)arrays.push(Array(1000000).fill(i));console.log('allocated')}catch(error){arrays.length=0;console.log(error.message)}")
    const options = { cwd: home, env: { HOME: home, USERPROFILE: home, TMPDIR: home }, encoding: 'utf8', timeout: 10000 }
    for (const [flags, expected] of [[[], /allocated/], [['--max-old-space-size=32'], /out of memory/], [['--max-old-space-size=32', '--max-old-space-size=256'], /allocated/]]) {
      const actual = spawnSync(join(staged, 'dsh'), [...flags, filename], options)
      assert.ifError(actual.error); assert.equal(actual.signal, null); assert.equal(actual.status, 0, actual.stderr); assert.match(actual.stdout, expected)
    }
    for (const value of ['', '-1', 'NaN', '1.5', '2147483648', '1x']) {
      const actual = spawnSync(join(staged, 'dsh'), ['--max-old-space-size=' + value, filename], options)
      assert.ifError(actual.error); assert.equal(actual.signal, null); assert.equal(actual.status, 9); assert.match(actual.stderr, /invalid --max-old-space-size/)
    }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('standalone module evaluation preserves Node imports, arguments and exit decisions',()=>{
  const home=mkdtempSync(join(tmpdir(),'dsh-native-module-'))
  try{
    writeFileSync(join(home,'value.mjs'),'export default 42;')
    const env={...process.env,HOME:home,USERPROFILE:home};for(const key of ['DSH_HOME','DSH_INSTALL','DEEPSEEK_API_KEY','NODE_TEST_CONTEXT'])delete env[key]
    const source="import value from './value.mjs';await new Promise(resolve=>setTimeout(resolve,1));console.log(JSON.stringify({value,args:process.argv.slice(1),exe:process.argv[0]===process.execPath,argv0:process.argv0===process.execPath?'executable':process.argv0,execArgv:process.execArgv,home:process.env.DSH_HOME??null}));"
    for(const flag of ['--eval','-e']){
      for(const argv0 of [undefined,'chosen-eval-name']){
        const args=['--input-type=module',flag,source,'--','space 雪','--profile','web'],options={cwd:home,env,argv0,encoding:'utf8',timeout:10000}
        const expected=spawnSync(process.execPath,args,options),actual=spawnSync(join(staged,'dsh'),args,options)
        assert.ifError(expected.error);assert.ifError(actual.error);assert.equal(expected.status,0,expected.stderr);assert.equal(actual.status,0,actual.stderr);assert.deepEqual(JSON.parse(actual.stdout),JSON.parse(expected.stdout))
      }
    }
    for(const program of ["throw new Error('standalone eval failure')",'await new Promise(()=>{})','await new Promise(()=>process.exit(0))','process.exitCode=37;await Promise.resolve()']){
      const args=['--input-type=module','--eval',program],options={cwd:home,env,encoding:'utf8',timeout:10000}
      const expected=spawnSync(process.execPath,args,options),actual=spawnSync(join(staged,'dsh'),args,options)
      assert.ifError(expected.error);assert.ifError(actual.error);assert.equal(actual.signal,null);assert.equal(actual.status,expected.status,program+'\n'+actual.stderr)
      if(program.includes('failure'))assert.match(actual.stderr,/standalone eval failure/)
    }
    const invalid=spawnSync(join(staged,'dsh'),['--input-type=module','--eval'],{cwd:home,env,encoding:'utf8',timeout:10000})
    assert.ifError(invalid.error);assert.notEqual(invalid.status,0);assert.match(invalid.stderr,/requires --eval/)
    assert.equal(existsSync(join(home,'.dsh-native')),false)
  }finally{rmSync(home,{recursive:true,force:true})}
})

test('the native data default preserves .dsh-native and explicit DSH_HOME overrides', () => {
  const home=mkdtempSync(join(tmpdir(),'dsh-native-default-home-'))
  try {
    const env={...process.env,HOME:home,USERPROFILE:home}
    delete env.DSH_HOME;delete env.DSH_INSTALL
    const invoke=()=>spawnSync(join(staged,'dsh'),['--profile','web','--dump-config'],{env,encoding:'utf8',timeout:15_000})
    for (const value of [undefined,'','   ','\u00a0']) {
      if (value === undefined) delete env.DSH_HOME; else env.DSH_HOME=value
      const defaultHome=invoke()
      assert.equal(defaultHome.status,0,defaultHome.stderr)
      assert.ok(existsSync(join(home,'.dsh-native')))
      assert.equal(existsSync(join(home,'.dsh')),false)
    }
    const chosen=join(home,'explicit home 雪');env.DSH_HOME=chosen
    const overridden=invoke()
    assert.equal(overridden.status,0,overridden.stderr)
    assert.ok(existsSync(chosen))
    assert.equal(existsSync(join(home,'.dsh')),false)
  } finally {rmSync(home,{recursive:true,force:true})}
})

test('staging refuses an existing directory before running package-manager mutations', () => {
  const result = spawnSync(process.execPath, [join(root, 'tools/runtime/stage-harness.mjs'), root], { encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Staging requires a new destination/)
})

test('relocated static distribution serves real UI and Session RPC with the entire checkout hidden', { timeout: 60_000 }, () => {
  assert.ok(existsSync(join(staged, 'dsh')), 'Stage and build the static host first')
  const temporary = mkdtempSync(join(tmpdir(), 'dsh-static-relocation-'))
  const installed = join(temporary, 'installed with spaces 雪')
  try {
    cpSync(staged, installed, { recursive: true })
    assert.equal(existsSync(join(installed, 'hatch_build.py')), false)
    assert.ok(existsSync(join(installed, 'licenses/vendor/quickjs/LICENSE')))
    assert.ok(existsSync(join(installed, 'licenses/vendor/zlib/LICENSE')))
    assert.ok(existsSync(join(installed, 'licenses/vendor/zstd/LICENSE')))
    assert.equal(readFileSync(join(installed, 'licenses/vendor/web-streams-polyfill/LICENSE'),'utf8'),readFileSync(join(root,'tools/runtime/vendor/web-streams-polyfill/LICENSE'),'utf8'))
    for (const name of ['wamr','simde']) assert.equal(readFileSync(join(installed, `licenses/vendor/${name}/LICENSE`),'utf8'),readFileSync(join(root,`tools/runtime/vendor/${name}/LICENSE`),'utf8'))
    for (const name of ['LICENSE.md','dist/LICENSE']) assert.equal(readFileSync(join(installed, `licenses/vendor/amaro/${name}`),'utf8'),readFileSync(join(root,`tools/runtime/vendor/amaro/${name}`),'utf8'))
    assert.ok(existsSync(join(installed, 'licenses/landlock-run/LICENSE')))
    const ripgrep = spawnSync(join(installed, 'node_modules/@vscode/ripgrep-linux-x64/bin/rg'), ['--version'], { encoding: 'utf8' })
    assert.ifError(ripgrep.error)
    assert.equal(ripgrep.status, 0, ripgrep.stderr)
    assert.match(ripgrep.stdout, /^ripgrep /)
    const binary = join(installed, 'dsh')
    assert.equal(readFileSync(binary).includes(Buffer.from('dsh-test-gc')), false, 'Fixture GC instrumentation must not enter the application')
    for (const executable of [binary,join(installed,'node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run')]) {
      const headers = spawnSync('readelf', ['-l', executable], { encoding: 'utf8' })
      assert.ifError(headers.error)
      assert.equal(headers.status, 0, headers.stderr)
      assert.doesNotMatch(headers.stdout, /INTERP/)
      const dynamic = spawnSync('readelf', ['-d', executable], { encoding: 'utf8' })
      assert.equal(dynamic.status, 0, dynamic.stderr)
      assert.doesNotMatch(dynamic.stdout, /NEEDED/)
    }
    const hidden = spawnSync('bwrap', ['--die-with-parent', '--ro-bind', '/', '/', '--tmpfs', root,
      '/usr/bin/test', '!', '-e', join(root, 'deepseek-harness/apps/cli/lib/bin.js')], { encoding: 'utf8' })
    assert.ifError(hidden.error)
    assert.equal(hidden.status, 0, hidden.stderr)
    const home = join(temporary, 'home')
    mkdirSync(home)
    const moduleProgram="import {stripTypeScriptTypes} from 'node:module';const typed=stripTypeScriptTypes('const answer: number = 42;');if(Function(typed+';return answer;')()!==42)throw Error('embedded TypeScript parser failed');import {basename} from 'node:path';import {spawn} from 'node:child_process';const child=spawn(process.execPath,['--input-type=module','--eval',\"console.log('child module')\"]);let data='';child.stdout.on('data',chunk=>data+=chunk);await new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>code===0?resolve():reject(Error('child module failed')));});if(data.trim()!=='child module')throw Error('child module bytes missing');console.log('native module '+basename(import.meta.url));"
    const portProgram=`import {MessageChannel,receiveMessageOnPort} from 'node:worker_threads';const {port1:p,port2:q}=new MessageChannel();q.ref();const object={answer:42},array=new Array(4),buffer=new ArrayBuffer(12),view=new Uint16Array(buffer,2,3);array[2]=object;array.extra=object;Object.defineProperty(array,'__proto__',{value:object,enumerable:true});view[0]=1234;const error=new TypeError('native port',{cause:object}),value={object,array,buffer,view,error};value.self=value;p.postMessage(value,{transfer:new Set([buffer])});const copy=receiveMessageOnPort(q).message;if(!buffer.detached||copy.self!==copy||copy.array[2]!==copy.object||copy.array.extra!==copy.object||copy.array.__proto__!==copy.object||Object.hasOwn(copy.array,'0')||copy.view.buffer!==copy.buffer||copy.view[0]!==1234||!(copy.error instanceof TypeError)||copy.error.cause!==copy.object)throw Error('relocated native port graph failed');const response=new Promise(resolve=>p.once('message',resolve));q.postMessage({answer:42});if((await response).answer!==42)throw Error('relocated native port notification failed');const closed=Promise.all([p,q].map(port=>new Promise(resolve=>port.once('close',resolve))));p.close();q.close();await closed;const late=new MessageChannel();late.port2.postMessage(17);late.port2.close();await new Promise(resolve=>setTimeout(resolve,5));if(receiveMessageOnPort(late.port1)?.message!==17)throw Error('relocated stopped port lost queued message on peer close');receiveMessageOnPort(late.port1);late.port1.close();
      const carrier=new MessageChannel(),leaf=new MessageChannel();leaf.port2.postMessage('before-transfer');
      carrier.port1.postMessage({port:leaf.port1,again:leaf.port1},[leaf.port1]);const transferred=receiveMessageOnPort(carrier.port2).message;
      if(transferred.port!==transferred.again||leaf.port1.hasRef())throw Error('relocated port transfer identity');
      const cloned=structuredClone({port:transferred.port},{transfer:[transferred.port]});
      if(receiveMessageOnPort(cloned.port)?.message!=='before-transfer')throw Error('relocated transferred queue lost');
      const reply=new Promise(resolve=>leaf.port2.once('message',resolve));
      const delivered=new Promise(resolve=>carrier.port2.onmessage=event=>{
        if(event.ports.length!==1||event.ports[0]!==event.data.port)throw Error('relocated MessageEvent ports');
        event.data.port.postMessage(42);event.data.port.close();resolve();
      });
      carrier.port1.postMessage({port:cloned.port},[cloned.port]);await delivered;if(await reply!==42)throw Error('relocated transferred reply lost');
      for(const port of [carrier.port1,carrier.port2,leaf.port1,leaf.port2])port.close();
      const closing=new MessageChannel();closing.port1.postMessage('closing');closing.port2.close();
      if(receiveMessageOnPort(closing.port2)?.message!=='closing')throw Error('relocated explicit close lost queue');closing.port1.close();
      console.log('native module [eval1] public native ports');`
    const signalProgram=`const done=Promise.withResolvers(),guard=setTimeout(()=>{throw Error('relocated signal deadline')},1000);process.once('SIGUSR2',(...args)=>done.resolve(args));process.kill(process.pid,'SIGUSR2');const args=await done.promise;clearTimeout(guard);if(args[0]!=='SIGUSR2'||args[1]!==12||process.listenerCount('SIGUSR2')!==0)throw Error('relocated signal arguments');console.log('native module [eval1] process signals');`
    for (const args of [['-V'], ['--help'], ['web', '--help'], ['headless', '--help'], ['--input-type=module','--eval',moduleProgram], ['--input-type=module','--eval',portProgram], ['--input-type=module','--eval',signalProgram]]) {
      const smoke = spawnSync('bwrap', ['--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', root,
        '--setenv', 'PATH', '/__dsh_no_external_runtime__',
        ...existsSync('/usr/bin/node') ? ['--ro-bind', '/dev/null', '/usr/bin/node'] : [],
        '--bind', home, home, '--chdir', home, binary, ...args], {
        env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, DSH_HOME: home, DSH_INSTALL: '' }, encoding: 'utf8', timeout: 15_000,
      })
      assert.ifError(smoke.error)
      assert.equal(smoke.status, 0, args.join(' ') + ': ' + smoke.stderr)
      assert.match(smoke.stdout, args[0] === '-V' ? /0\.2\.1-rc\.2/ : args[0] === '--input-type=module' ? /native module \[eval1\]/ : /Usage:/)
    }
    const env = { ...process.env, DSH_NATIVE_BINARY: binary, DSH_NATIVE_HIDE_WORKSPACE: '1' }
    // A nested Node test runner must not inherit the parent's worker protocol.
    delete env.NODE_TEST_CONTEXT
    const result = spawnSync(process.execPath, ['--test', join(root, 'tools/runtime/harness-http.test.mjs')], {
      env,
      encoding: 'utf8', timeout: 45_000,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /tests 2/)
    assert.match(result.stdout, /pass 2/)
    assert.match(result.stdout, /scriptc prototype: real UI assets/)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
})

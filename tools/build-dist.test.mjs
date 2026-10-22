import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'
import { publishDistribution } from './build-dist.mjs'

const tools = fileURLToPath(new URL('./', import.meta.url))
const controls = mkdtempSync(join(tmpdir(), 'dsh-build-control-'))
after(() => rmSync(controls, {recursive:true,force:true}))
writeFileSync(join(controls,'control.ts'),'console.log("0.2.1-rc.2")\n')
const compiled = spawnSync(process.execPath,[join(tools,'scriptc-node.mjs'),'build',join(controls,'control.ts'),'-o',join(controls,'native')],{
  encoding:'utf8',timeout:120_000,env:{...process.env,SCRIPTC_TARGET:'x86_64-linux-musl',SCRIPTC_LINKER:join(tools,'zigcc')},
})
assert.equal(compiled.status,0,compiled.stdout+compiled.stderr)

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'dsh-build fixture 雪-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  for(const directory of ['tools/runtime','tools/node_modules/@scriptc/compiler','deepseek-harness/apps/cli/lib','deepseek-harness/apps/web/dist','deepseek-harness/packages/bundle/base']) mkdirSync(join(root,directory),{recursive:true})
  copyFileSync(join(tools,'build-dist.mjs'),join(root,'tools/build-dist.mjs'))
  copyFileSync(join(controls,'native'),join(root,'native-control'))
  writeFileSync(join(root,'tools/node_modules/@scriptc/compiler/package.json'),'{"version":"0.3.6"}')
  writeFileSync(join(root,'deepseek-harness/apps/cli/package.json'),'{"name":"@deepseek-ai/dsh","version":"0.2.1-rc.2"}')
  writeFileSync(join(root,'deepseek-harness/apps/cli/lib/bin.js'),'export {}')
  writeFileSync(join(root,'deepseek-harness/apps/web/dist/index.html'),'build transaction fixture')
  writeFileSync(join(root,'deepseek-harness/packages/bundle/base/package.json'),'{"dsh":{"bundle":{"patch":"./base.patch.yml"}}}')
  writeFileSync(join(root,'deepseek-harness/packages/bundle/base/base.patch.yml'),'- id: fixture')
  // These phases simulate build outputs/failures, not application or plugin behavior.
  const prelude=`import{appendFileSync,copyFileSync,mkdirSync,readFileSync,writeFileSync}from'node:fs';import{join}from'node:path';import{fileURLToPath}from'node:url';const root=fileURLToPath(new URL('../../',import.meta.url)),output=process.argv[2];`
  writeFileSync(join(root,'tools/runtime/stage-harness.mjs'),prelude+`
    appendFileSync(join(root,'phases.log'),'stage\\n');if(process.env.DSH_FIXTURE_FAIL==='stage')throw Error('stage control');
    mkdirSync(output,{recursive:true});mkdirSync(join(output,'assets'));mkdirSync(join(output,'licenses'));
    copyFileSync(join(root,'deepseek-harness/apps/web/dist/index.html'),join(output,'assets/index.html'));
    writeFileSync(join(output,'licenses/runtime-sources.json'),'{}');writeFileSync(join(output,'package.json'),'{}');`)
  writeFileSync(join(root,'tools/runtime/build-staged.mjs'),prelude+`
    appendFileSync(join(root,'phases.log'),'build\\n');if(process.env.DSH_FIXTURE_FAIL==='build')throw Error('build control');
    if(process.env.DSH_FIXTURE_FAIL==='not-elf')writeFileSync(join(output,'dsh'),'invalid executable');
    else copyFileSync(process.env.DSH_FIXTURE_FAIL==='dynamic'?'/bin/true':join(root,'native-control'),join(output,'dsh'));`)
  return root
}
const run = (root, output=join(root,'dist/dsh'), env={}) => spawnSync(process.execPath,[join(root,'tools/build-dist.mjs'),output],{encoding:'utf8',timeout:30_000,env:{...process.env,...env}})
function previous(root, managed=true) {
  const directory=join(root,'dist');mkdirSync(directory)
  copyFileSync(join(controls,'native'),join(directory,'dsh'))
  writeFileSync(join(directory,'keep.txt'),'previous distribution')
  if(managed)writeFileSync(join(directory,'.dsh-build.json'),'{"format":1,"generator":"dsh-static"}')
  else writeFileSync(join(directory,'package.json'),'{"name":"@deepseek-ai/dsh","version":"0.1.1"}')
  return directory
}
function unchanged(root) {
  assert.equal(readFileSync(join(root,'dist/keep.txt'),'utf8'),'previous distribution')
  assert.deepEqual(readFileSync(join(root,'dist/dsh')),readFileSync(join(controls,'native')))
  assert.ok(!readdirSync(root).some(name=>name.startsWith('.dsh-build-')))
}

test('failed staging, compilation and invalid native artifacts leave the existing installation untouched',t=>{
  for(const failure of ['stage','build','not-elf','dynamic','version']){
    const root=fixture(t);previous(root)
    if(failure==='version')writeFileSync(join(root,'deepseek-harness/apps/cli/package.json'),'{"version":"9.9.9"}')
    const result=run(root,undefined,{DSH_FIXTURE_FAIL:failure})
    assert.notEqual(result.status,0,result.stdout)
    assert.match(result.stderr,failure==='not-elf'?/did not produce an ELF/:failure==='dynamic'?/not statically linked/:failure==='version'?/does not match source/:/control/)
    unchanged(root)
  }
})

test('missing UI or declared patches and escaping patch paths fail before build phases run',t=>{
  for(const failure of ['ui','patch','escape']){
    const root=fixture(t);previous(root)
    if(failure==='ui')rmSync(join(root,'deepseek-harness/apps/web/dist/index.html'))
    else if(failure==='patch')rmSync(join(root,'deepseek-harness/packages/bundle/base/base.patch.yml'))
    else writeFileSync(join(root,'deepseek-harness/packages/bundle/base/package.json'),'{"dsh":{"bundle":{"patch":"../outside.yml"}}}')
    const result=run(root)
    assert.notEqual(result.status,0)
    assert.equal(existsSync(join(root,'phases.log')),false)
    unchanged(root)
  }
})

test('a complete build preserves the legacy distribution and safely replaces subsequent generated trees',t=>{
  const root=fixture(t);previous(root,false)
  const first=run(root);assert.equal(first.status,0,first.stderr)
  assert.match(first.stdout,/Preserved previous distribution/)
  const backups=readdirSync(join(root,'.scratch'))
  assert.equal(backups.length,1)
  assert.equal(readFileSync(join(root,'.scratch',backups[0],'dist/keep.txt'),'utf8'),'previous distribution')
  const metadata=JSON.parse(readFileSync(join(root,'dist/.dsh-build.json'),'utf8'))
  assert.equal(metadata.version,'0.2.1-rc.2')
  assert.equal(metadata.binarySha256,createHash('sha256').update(readFileSync(join(root,'dist/dsh'))).digest('hex'))
  writeFileSync(join(root,'dist/stale.txt'),'old generated resource')
  writeFileSync(join(root,'deepseek-harness/apps/web/dist/index.html'),'changed source asset')
  const second=run(root);assert.equal(second.status,0,second.stderr)
  assert.equal(existsSync(join(root,'dist/stale.txt')),false)
  assert.equal(readFileSync(join(root,'dist/assets/index.html'),'utf8'),'changed source asset')
  assert.deepEqual(readdirSync(join(root,'.scratch')),backups)
  assert.equal(readFileSync(join(root,'phases.log'),'utf8'),'stage\nbuild\nstage\nbuild\n')
})

test('custom output names retain the canonical executable and existing user directories or symlinks are refused',t=>{
  const root=fixture(t),output=join(root,'custom install 雪/my-dsh')
  const built=run(root,output);assert.equal(built.status,0,built.stderr)
  assert.deepEqual(readFileSync(output),readFileSync(join(root,'custom install 雪/dsh')))
  const unsupported=run(root,output,{SCRIPTC_TARGET:'aarch64-linux-musl'})
  assert.notEqual(unsupported.status,0)
  assert.match(unsupported.stderr,/target must be x86_64-linux-musl/)
  const user=join(root,'user files');mkdirSync(user);writeFileSync(join(user,'keep.txt'),'user data')
  const linked=join(root,'linked');symlinkSync(user,linked)
  const broken=join(root,'broken');symlinkSync(join(root,'missing'),broken)
  for(const directory of [user,linked,broken]){
    const refused=run(root,join(directory,'dsh'))
    assert.notEqual(refused.status,0)
    assert.match(refused.stderr,/unrecognized directory|real directory/)
  }
  assert.equal(readFileSync(join(user,'keep.txt'),'utf8'),'user data')
  assert.equal(readFileSync(join(root,'phases.log'),'utf8'),'stage\nbuild\n')
})

test('a publication rename failure restores the previous tree',t=>{
  const root=fixture(t),destination=previous(root),backup=join(root,'rollback')
  assert.throws(()=>publishDistribution(join(root,'missing candidate'),destination,backup),{code:'ENOENT'})
  unchanged(root)
  assert.equal(existsSync(backup),false)
})

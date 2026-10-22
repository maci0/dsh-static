import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../',import.meta.url))
const distribution = process.env.DSH_STAGED_DIST ?? join(root,'dist')

test('the packaged sandbox resolves its real static launcher and enforces allowed and denied reads under Node and native runtime',()=>{
  const directory=mkdtempSync(join(tmpdir(),'dsh-landlock package 雪-'))
  try {
    const allowed=join(directory,'allowed.txt'),denied=join(directory,'denied.txt')
    writeFileSync(allowed,'allowed control\n');writeFileSync(denied,'private denied control\n')
    const module=join(distribution,'node_modules/@deepseek-ai/node-addon-system/lib/index.js')
    const launcher=join(distribution,'node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run')
    const grants=['/usr','/bin','/lib','/lib64'].filter(existsSync).flatMap(path=>['--ro',path])
    const source=`return Promise.all([import(${JSON.stringify(module)}),import('node:child_process')]).then(async([system,cp])=>{
      const launcher=system.launcherPath();
      const execute=file=>new Promise((resolve,reject)=>{const child=cp.spawn(launcher,[...${JSON.stringify(grants)},'--ro',${JSON.stringify(allowed)},'--','/usr/bin/cat',file],{env:{PATH:'/__dsh_no_external_runtime__'},stdio:['ignore','pipe','pipe']});
        let out='',err='';child.stdout.on('data',data=>out+=data.toString());child.stderr.on('data',data=>err+=data.toString());child.once('error',reject);child.once('close',(status,signal)=>resolve({status,signal,out,hadError:err.length>0}));});
      console.log(JSON.stringify({launcher,verdict:system.probe(),allowed:await execute(${JSON.stringify(allowed)}),denied:await execute(${JSON.stringify(denied)})}));
    });`
    const options={encoding:'utf8',timeout:15_000}
    const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
    const actual=spawnSync(join(root,'tools/runtime/.build/probe'),['resolve-evaluate',source],options)
    assert.equal(expected.status,0,expected.stderr)
    assert.equal(actual.error,undefined)
    assert.equal(actual.status,0,actual.stderr)
    const value=JSON.parse(expected.stdout)
    assert.deepEqual(value,{launcher,verdict:'full',allowed:{status:0,signal:null,out:'allowed control\n',hadError:false},denied:{status:1,signal:null,out:'',hadError:true}})
    assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),value)
  } finally {rmSync(directory,{recursive:true,force:true})}
})

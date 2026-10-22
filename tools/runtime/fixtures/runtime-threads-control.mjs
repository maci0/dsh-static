import * as fs from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {lookup} from 'node:dns/promises'
import {AsyncLocalStorage} from 'node:async_hooks'
import {gzip,gunzipSync} from 'node:zlib'
import {promisify,inspect} from 'node:util'
import {spawnSync} from 'node:child_process'
import {Script,createContext} from 'node:vm'
import {DatabaseSync} from 'node:sqlite'
import {stripTypeScriptTypes} from 'node:module'

export async function run(id) {
  const checks=[]
  const check=(value,label)=>{if(!value)throw new Error(`runtime ${id}: ${label}`);checks.push(label)}
  globalThis.__nativeRuntimeId=id
  process.env.NATIVE_RUNTIME_TEST_ID=String(id)
  const root=await fs.mkdtemp(join(tmpdir(),'dsh-private-runtime-'))
  try {
    const als=new AsyncLocalStorage()
    await als.run(id,async()=>{
      const file=join(root,'source'),destination=join(root,'destination')
      const handle=await fs.open(file,'wx+',0o600)
      try {
        await handle.writeFile(`runtime-${id}`)
        const before=await handle.stat({bigint:true})
        await fs.rename(file,destination)
        const after=await fs.stat(destination,{bigint:true})
        check(before.ino===after.ino&&(Number(after.mode)&0o777)===0o600&&await fs.readFile(destination,'utf8')===`runtime-${id}`,'files')
      } finally {await handle.close()}
      const matches=[]
      for await (const match of fs.glob('*',{cwd:root})) matches.push(match)
      check(matches.includes('destination'),'glob')
      check((await lookup('localhost',{all:true})).some(value=>value.family===4||value.family===6),'dns')
      const encoded=await promisify(gzip)(Buffer.from(`compressed-${id}`))
      check(gunzipSync(encoded).toString()===`compressed-${id}`,'codecs')
      await new Promise(resolve=>setTimeout(resolve,5))
      check(als.getStore()===id&&Number(process.env.NATIVE_RUNTIME_TEST_ID)===id,'async-locals-and-environment')
    })
    const module=await import('data:text/javascript,export const captured=globalThis.__nativeRuntimeId')
    check(module.captured===id,'module-identity')
    check(new TextDecoder('windows-1252').decode(Uint8Array.of(0x80))==='€','decoder')
    check(new Intl.ListFormat('en',{type:'conjunction'}).format(['a','b'])==='a and b','intl-list')
    check(new Intl.DateTimeFormat('en-US',{timeZone:'UTC',year:'numeric'}).format(new Date(0))==='1970','intl-date')
    const wasm=new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11])))
    check(wasm.exports.add(id,40)===id+40,'wasm')
    let compileError=false
    try{new WebAssembly.Module(Uint8Array.of(0))}catch(error){compileError=error instanceof WebAssembly.CompileError}
    check(compileError,'wasm-errors')
    const stripped=stripTypeScriptTypes(`const value: number = ${id};`)
    check(Function(`${stripped}; return value`)()===id,'typescript')
    const context=createContext({value:id})
    check(new Script('value += 40; value').runInContext(context)===id+40,'vm')
    let timeout=false
    try{new Script('while(true){}').runInContext(context,{timeout:5})}catch(error){timeout=error.code==='ERR_SCRIPT_EXECUTION_TIMEOUT'}
    check(timeout&&new Script('value').runInContext(context)===id+40,'vm-deadline')
    const db=new DatabaseSync(':memory:')
    try{db.exec('create table identity(value integer)');db.prepare('insert into identity values (?)').run(id);check(db.prepare('select value from identity').get().value===id,'sqlite')}finally{db.close()}
    const held=new DatabaseSync(join(root,'owned-until-exit.sqlite'))
    check(held.prepare('select ? as identity').get(id).identity===id,'sqlite-owned-exit')
    const child=spawnSync('/bin/sh',['-c','printf "%s" "$PRIVATE_RUNTIME"'],{env:{PRIVATE_RUNTIME:String(id)}})
    check(child.status===0&&child.stdout.toString()===String(id),'child')
    check(inspect({identity:id}).includes(String(id))&&globalThis.__nativeRuntimeId===id,'inspection')
    return {id,pid:process.pid,checks}
  } finally {await fs.rm(root,{recursive:true,force:true})}
}

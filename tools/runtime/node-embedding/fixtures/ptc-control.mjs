import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
if(process.env.DSH_SUBPROCESS_RUNNER) throw new Error('embedded host selected app instead of subprocess runner')
const require=createRequire(new URL('../../../../deepseek-harness/packages/ptc-runtime/ptc-runtime-node/package.json',import.meta.url))
const load=name=>import(pathToFileURL(require.resolve(name)))
const {Context}=await load('@deepseek-ai/cordis')
const {NodePtcRuntime}=await load('@deepseek-ai/dsh-ptc-runtime-node')
const ctx=new Context()
const temporary=mkdtempSync(join(tmpdir(),'dsh-native-ptc-'))
const outside=join(temporary,'outside.txt')
writeFileSync(outside,'unchanged')
try{
 for(const name of ['session-projection','fs-local','subprocess-local','sandbox-local']) await ctx.plugin((await load('@deepseek-ai/dsh-'+name)).default,{})
 const terminal=await ctx.subprocess.spawnTerminal({argv:['/bin/sh','-c','read -r value; printf "value=%s;size=" "$value"; stty size'],cwd:process.cwd(),rows:30,cols:90,terminalType:'xterm-256color',graceMs:500})
 let terminalOutput=''
 const drained=(async()=>{for await(const chunk of terminal.output)terminalOutput+=chunk.toString()})()
 const timeout=setTimeout(()=>void terminal.terminate().catch(()=>{}),5000)
 try{
  await terminal.resize(96,32)
  await terminal.write('native 雪\r')
  assert.equal((await terminal.done).exitCode,0)
  await drained
  assert.match(terminalOutput,/value=native 雪;size=32 96/)
 }finally{clearTimeout(timeout);await terminal.terminate()}
 await ctx.plugin((await load('@deepseek-ai/dsh-sandbox-policy')).default,{mode:'read-only'})
 await ctx.plugin(NodePtcRuntime,{})
 const result=await ctx.ptcRuntime.run(ctx.ptcRuntime.resolve({
  program:`const {writeFileSync}=await import('node:fs'); let denied=false; try { writeFileSync(${JSON.stringify(outside)},'changed') } catch(error) { denied=['EACCES','EPERM','EROFS'].includes(error.code) } if(!denied) throw new Error('read-only write was not denied'); console.log('write-denied'); const doubled: number = await tools.double({ n: 21 }); console.log("halfway", doubled); let failure; try { await tools.fail({}) } catch (error) { failure = { typed: error instanceof ToolCallError, name: error.name, toolName: error.toolName, message: error.message } } return { doubled, failure };`,
  bindings:[{global:'tools',functions:{double:async args=>args.n*2,fail:async()=>{throw new Error('denied')}},errorClass:{name:'ToolCallError',memberNameProperty:'toolName'}}],
 }))
 console.log(JSON.stringify(result))
 assert.equal(result.error,undefined)
 assert.deepEqual(result.value,{doubled:42,failure:{typed:true,name:'ToolCallError',toolName:'fail',message:'denied'}})
 assert.ok(result.logs.includes('halfway 42'))
 assert.ok(result.logs.includes('write-denied'))
 assert.equal(readFileSync(outside,'utf8'),'unchanged')
}finally{await ctx.fiber.dispose();rmSync(temporary,{recursive:true,force:true})}

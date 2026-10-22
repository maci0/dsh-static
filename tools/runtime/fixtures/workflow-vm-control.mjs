import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const require=createRequire(process.argv[2]),load=name=>import(pathToFileURL(require.resolve(name)).href)
const {Context}=await load('@deepseek-ai/cordis'),ctx=new Context()
let starts=0,disposals=0
let inFlight=0,maxInFlight=0
const bothStarted=Promise.withResolvers()
try{
 for(const name of ['session-projection','session','agent','system-prompt','fs-local','subprocess-local','sandbox-local'])await ctx.plugin((await load('@deepseek-ai/dsh-'+name)).default)
 await ctx.plugin((await load('@deepseek-ai/dsh-working-directory')).default,{defaultDirectory:process.cwd()})
 await ctx.plugin((await load('@deepseek-ai/dsh-sandbox-policy')).default,{mode:'read-only',workspaceRoot:process.cwd()})
 await ctx.plugin((await load('@deepseek-ai/dsh-ptc-runtime-node')).default,{graceMs:50})
 await ctx.plugin((await load('@deepseek-ai/dsh-subagent')).default)
 ctx.subagents.registerProvider({name:'recorded-control',inheritsParentContext:false,capabilities:{agentOptions:true,agentPreset:false,outputSchema:true,depthLimit:true},async start(request){
  const seq=++starts,prompt=request.prompt.map(block=>block.text??'').join('')
  return{id:'workflow-child-'+seq,result:bothStarted.promise.then(()=>({output:[{type:'text',text:'answer:'+prompt}],stopReason:'completed'})),async dispose(){disposals++}}
 }})
 await ctx.plugin((await load('@deepseek-ai/dsh-workflow-ptc')).default,{provider:'recorded-control',syncTimeoutMs:25,maxConcurrentAgents:2})
 const session=ctx.sessions.create('workflow-control',{meta:{cwd:process.cwd()}})
 const unexpected=()=>{throw Error('unexpected model interaction')}
 const parent={id:session.id,session,ctx,options:{},status:'idle',inbox:{nextTurn:[],nextStep:[],append:unexpected,clear:unexpected},send:unexpected,followup:unexpected,steer:unexpected,inject:unexpected,cancel:unexpected,whenIdle:()=>Promise.resolve(),runMaintenance:task=>task(new AbortController().signal)}
 await ctx.agents.register(parent)
 const events=[]
 for(const event of ['workflow/start','workflow/phase','workflow/log','workflow/agent-start','workflow/agent-end','workflow/end'])ctx.on(event,()=>events.push(event))
 ctx.on('workflow/agent-start',()=>{inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);if(inFlight===2)bothStarted.resolve()})
 ctx.on('workflow/agent-end',()=>{inFlight--})
 const run=async(script,args)=>{const handle=ctx.workflowEngine.start({script,args,parent,meta:{name:'control',description:'runtime check'}});try{return await handle.result}finally{await handle.dispose()}}
 const first=await run('phase("Run");log("workflow log");const answers=await parallel([()=>agent("first"),()=>agent("second")]);return {value:args.base*2,answers,hidden:typeof process}',{base:21})
 assert.deepEqual(first,{value:{value:42,answers:['answer:first','answer:second'],hidden:'undefined'},stopReason:'completed',agentsStarted:2})
 assert.equal(starts,2);assert.equal(disposals,2)
 assert.equal(maxInFlight,2);assert.equal(inFlight,0)
 const failure=await run('throw Error("workflow diagnostic")')
 assert.equal(failure.stopReason,'error');assert.match(failure.error,/Error: workflow diagnostic/);assert.match(failure.error,/workflow:control:1:/)
 const timeout=await run('for(;;){}')
 assert.equal(timeout.stopReason,'error');assert.match(timeout.error,/Script execution timed out after 25ms/)
 const recovered=await run('return 43');assert.equal(recovered.value,43)
 console.log(JSON.stringify({first,starts,disposals,maxInFlight,diagnostic:true,timeout:true,recovery:recovered.value,events}))
}finally{await ctx.fiber.dispose()}

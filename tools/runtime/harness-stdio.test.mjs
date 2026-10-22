import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {EventEmitter,once} from 'node:events'
import {copyFileSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {zstdDecompressSync} from 'node:zlib'
import test from 'node:test'
import {SESSION_FORMAT_VERSION} from '../../deepseek-harness/packages/core/session/lib/index.js'

const root=fileURLToPath(new URL('../../',import.meta.url)),distribution=process.env.DSH_STAGED_DIST??join(root,'dist')

for(const profile of ['sdk','sdk-minimal','acp'])for(const native of [false,true])test(`${native?'relocated native':'Node reference'} ${profile} profile completes recorded turns over stdio and persists them at shutdown`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'dsh stdio 雪-')),home=join(directory,'home'),nested=join(home,'nested 雪')
 let child,closed,timer,finished=false
 t.after(async()=>{clearTimeout(timer);try{if(child&&!finished){child.kill('SIGKILL');await closed}}finally{rmSync(directory,{recursive:true,force:true})}})
 mkdirSync(nested,{recursive:true})
 const env={...process.env,HOME:home,USERPROFILE:home,TMPDIR:home,DSH_HOME:home,DO_NOT_TRACK:'1',OTEL_SDK_DISABLED:'true'}
 for(const name of Object.keys(env))if((name.startsWith('DSH_')&&name!=='DSH_HOME')||['DEEPSEEK_API_KEY','NODE_TEST_CONTEXT'].includes(name))delete env[name]
 const install=join(directory,'install')
 let command=process.execPath,args=[join(root,'deepseek-harness/apps/cli/lib/bin.js'),'--profile',profile]
 if(native){
  cpSync(distribution,install,{recursive:true})
  command='/usr/bin/bwrap';args=['--die-with-parent','--ro-bind','/','/','--dev','/dev','--tmpfs',root,'--setenv','PATH','/__dsh_no_external_runtime__',...['/usr/bin/node','/usr/bin/nodejs'].filter(existsSync).flatMap(path=>['--ro-bind','/dev/null',path]),'--bind',directory,directory,'--chdir',home,join(install,'dsh'),'--profile',profile]
 }
 const replay=join(directory,'replay'),source=join(root,'deepseek-harness/packages/test-support/llm-replay');mkdirSync(replay)
 copyFileSync(join(source,'package.json'),join(replay,'package.json'));cpSync(join(source,'lib'),join(replay,'lib'),{recursive:true})
 symlinkSync(native?join(install,'node_modules'):join(source,'node_modules'),join(replay,'node_modules'),'dir')
 const primary=join(directory,`session.v${SESSION_FORMAT_VERSION}.jsonl`),script=join(directory,'responses.json'),patch=join(directory,'replay.yml'),answers=['First snow 雪','Second reply é']
 writeFileSync(primary,JSON.stringify({type:'session',version:SESSION_FORMAT_VERSION,id:'stdio-recording',createdAt:1,cwd:home,isSeeded:false,delegationDepth:0})+'\n')
 writeFileSync(script,JSON.stringify(answers.map(text=>({kind:'chunks',chunks:[{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:text.slice(0,5)},{type:'text-delta',index:0,text:text.slice(5)},{type:'block-end',index:0,block:{type:'text',text}},{type:'usage',usage:{inputTokens:3,outputTokens:2}},{type:'finish',reason:{kind:'stop'}}]})))+'\n')
 writeFileSync(patch,`- id: session-title-llm\n  disabled: true\n- id: llm-deepseek\n  disabled: true\n- insert:\n    - id: llm-replay\n      name: ${JSON.stringify(pathToFileURL(join(replay,'lib/index.js')).href)}\n      config:\n        file: ${JSON.stringify(primary)}\n        overrideFile: ${JSON.stringify(script)}\n        providers:\n          - id: deepseek-official\n            models:\n              - id: deepseek-v4-flash\n                contextWindow: 100000\n`)
 args.push('--patch',patch)
 child=spawn(command,args,{cwd:home,env,stdio:['pipe','pipe','pipe']});closed=once(child,'close')
 const events=new EventEmitter(),frames=[]
 let stdout='',stderr='',failure,identifier=0
 timer=setTimeout(()=>{failure=new Error('stdio profile deadline: '+stderr);child.kill('SIGKILL');events.emit('change')},20000)
 child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8')
 child.stdout.on('data',chunk=>{stdout+=chunk;while(stdout.includes('\n')){const at=stdout.indexOf('\n'),line=stdout.slice(0,at);stdout=stdout.slice(at+1);try{frames.push(JSON.parse(line))}catch(error){failure=error}}events.emit('change')})
 child.stderr.on('data',chunk=>stderr+=chunk)
 child.stdin.on('error',error=>{failure=error;events.emit('change')})
 child.on('close',()=>{finished=true;events.emit('change')})
 async function request(method,params){
  const id=++identifier;child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
  for(;;){
   if(failure)throw failure
   const frame=frames.find(frame=>frame.id===id)
   if(frame){assert.equal(frame.jsonrpc,'2.0');return frame}
   if(finished)throw new Error('CLI closed before '+method+': '+stderr)
   await once(events,'change')
  }
 }
 const result=async(method,params)=>{const response=await request(method,params);assert.equal(response.error,undefined,JSON.stringify(response));return response.result}
 let sessionId='stdio-session'
 const unknown=await request('nonexistent-stdio-method',{})
 assert.equal(unknown.error.code,profile==='acp'?-32601:-32603)
 assert.match(unknown.error.message,/nonexistent-stdio-method/)
 if(profile==='acp'){
  const initialized=await result('initialize',{protocolVersion:1,clientCapabilities:{}})
  assert.equal(initialized.protocolVersion,1);assert.equal(initialized.agentInfo.name,'deepseek-harness-acp')
  assert.deepEqual(initialized.agentCapabilities.sessionCapabilities,{close:{},list:{},resume:{}})
  const created=await result('session/new',{cwd:home,mcpServers:[]});assert.equal(typeof created.sessionId,'string');assert.ok(created.sessionId.length>0);sessionId=created.sessionId
  assert.deepEqual(await result('session/list',{}),{sessions:[]})
  const invalid=await request('session/list',{cwd:'relative'});assert.equal(invalid.error.code,-32602)
  for(const prompt of ['first question','follow-up question'])assert.equal((await result('session/prompt',{sessionId,prompt:[{type:'text',text:prompt}]})).stopReason,'end_turn')
  const updates=frames.filter(frame=>frame.method==='session/update'&&frame.params.sessionId===sessionId).map(frame=>frame.params.update)
  assert.deepEqual(updates.filter(update=>update.sessionUpdate==='agent_message_chunk').map(update=>update.content),answers.map(text=>({type:'text',text})))
  assert.equal(updates.filter(update=>update.sessionUpdate==='usage_update').length,2)
  assert.deepEqual(await result('session/close',{sessionId}),{})
  assert.ok((await result('session/list',{})).sessions.some(session=>session.sessionId===sessionId&&session.cwd===home))
  child.stdin.end()
 }else{
  const invalid=await request('initialize',{cwd:home,provider:'deepseek-official',model:'deepseek-v4-flash',maxTokens:0})
  assert.equal(invalid.error.code,-32603);assert.match(invalid.error.message,/maxTokens must be a positive safe integer/)
  assert.deepEqual(await result('initialize',{cwd:home,provider:'deepseek-official',model:'deepseek-v4-flash'}),{serverInfo:{name:'deepseek-harness-sdk-runtime',version:'0.0.1'}})
  assert.deepEqual(await result('session/working-directory/get',{sessionId:'stdio-session'}),{cwd:home})
  assert.deepEqual(await result('session/working-directory/set',{sessionId:'stdio-session',path:'nested 雪'}),{cwd:nested})
  assert.deepEqual(await result('session/working-directory/get',{sessionId:'stdio-session'}),{cwd:nested})
  const receipts=[]
  for(const prompt of ['first question','follow-up question']){
   const receipt=await result('session/prompt',{sessionId,contentBlocks:[{type:'text',text:prompt}]});assert.equal(typeof receipt.messageId,'string');receipts.push(receipt.messageId)
   assert.deepEqual(await result('session/wait',{sessionId}),{})
  }
  const committed=frames.filter(frame=>frame.method==='session.event'&&frame.params.sessionId===sessionId).map(frame=>frame.params.event)
  assert.deepEqual(committed.filter(event=>event.type==='user/message'&&event.data.source.kind==='user').map(event=>event.data.id),receipts)
  assert.deepEqual(committed.filter(event=>event.type==='assistant/message').map(event=>event.data.message.content),answers.map(text=>[{type:'text',text}]))
  assert.equal(committed.filter(event=>event.type==='turn/end'&&event.data.reason.kind==='completed').length,2)
  assert.deepEqual(await result('shutdown',{}),{})
 }
 assert.deepEqual(await closed,[0,null],stderr);assert.ifError(failure);assert.equal(stdout,'')
 const files=readdirSync(join(home,'sessions'),{recursive:true}).filter(name=>/session\.v\d+\.jsonl(?:\.zstd)?$/.test(name))
 const persisted=files.map(name=>{const bytes=readFileSync(join(home,'sessions',name));return (name.endsWith('.zstd')?zstdDecompressSync(bytes):bytes).toString('utf8').trim().split('\n').map(line=>JSON.parse(line))}).find(rows=>rows[0].id===sessionId)
 assert.ok(persisted,'protocol-created session must survive clean shutdown');assert.equal(persisted[0].version,SESSION_FORMAT_VERSION);assert.equal(persisted[0].cwd,home)
 assert.deepEqual(persisted.filter(event=>event.type==='user/message'&&event.data.source.kind==='user').map(event=>event.data.content),['first question','follow-up question'].map(text=>[{type:'text',text}]))
 assert.deepEqual(persisted.filter(event=>event.type==='assistant/message').map(event=>event.data.message.content),answers.map(text=>[{type:'text',text}]))
})

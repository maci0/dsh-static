import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {gunzipSync,inflateSync,inflateRawSync,zstdDecompressSync,deflateSync,gzipSync,zstdCompressSync} from 'node:zlib'
import test from 'node:test'
const binary=new URL('./.build/probe',import.meta.url).pathname
const invoke=source=>spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024})
const checked=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stderr);return JSON.parse(result.stdout.split('\n')[0])}
function compare(source){const expected=checked(spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],{encoding:'utf8',timeout:15000,maxBuffer:4*1024*1024}));const actual=checked(invoke(source));assert.deepEqual(actual,expected);return actual}
const payload=`const data=Buffer.alloc(65537);let state=123;for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)|0;data[i]=state>>>24;}`

test('native codecs emit real zlib/raw/gzip/Zstandard streams that current Node decodes',()=>{
 const value=checked(invoke(`return import('node:zlib').then(z=>{${payload}console.log(JSON.stringify(['deflate','deflateRaw','gzip','zstdCompress'].map(name=>({name,encoded:z[name+'Sync'](data,name==='zstdCompress'?{params:{[z.constants.ZSTD_c_checksumFlag]:1}}:undefined).toString('base64')}))));});`))
 const data=Buffer.alloc(65537);let state=123;for(let i=0;i<data.length;i++){state=(Math.imul(state,1664525)+1013904223)|0;data[i]=state>>>24}
 const codecs={deflate:inflateSync,deflateRaw:inflateRawSync,gzip:gunzipSync,zstdCompress:zstdDecompressSync}
 for(const {name,encoded} of value){const bytes=Buffer.from(encoded,'base64');assert.deepEqual(codecs[name](bytes),data);if(name==='zstdCompress'){assert.equal(bytes.readUInt32LE(0),0xfd2fb528);assert.equal(bytes[4]&4,4)}}
})

test('native decoders read current Node frames, dictionaries, concatenation and checksums',()=>{
 const data=Buffer.from('binary\0雪 '+ 'payload '.repeat(1000)),dictionary=Buffer.from('common payload dictionary')
 const frames={zlib:deflateSync(data),gzip:gzipSync(data),zstd:zstdCompressSync(data,{params:{201:1}}),dict:deflateSync(data,{dictionary})}
 const source=`return import('node:zlib').then(z=>{
 const frames=Object.fromEntries(Object.entries(${JSON.stringify(Object.fromEntries(Object.entries(frames).map(([k,v])=>[k,v.toString('base64')])))}).map(([k,v])=>[k,Buffer.from(v,'base64')]));
 const dictionary=Buffer.from(${JSON.stringify(dictionary.toString('base64'))},'base64');
 console.log(JSON.stringify([z.inflateSync(frames.zlib),z.unzipSync(frames.gzip),z.gunzipSync(Buffer.concat([frames.gzip,frames.gzip])),z.zstdDecompressSync(Buffer.concat([frames.zstd,frames.zstd])),z.inflateSync(frames.dict,{dictionary})].map(v=>v.toString('base64'))));
 });`
 const value=compare(source);assert.equal(value[0],data.toString('base64'));assert.equal(value[2],Buffer.concat([data,data]).toString('base64'))
})

test('checksums, invalid input, truncated frames, trailing junk and prefix recovery match current Node',()=>{
 compare(`return import('node:zlib').then(z=>{
 const results=[];const capture=fn=>{try{return {value:fn().toString()};}catch(e){return {name:e.name,code:e.code,errno:e.errno,message:e.message};}};
 for(const [compress,decompress]of [['gzip','gunzip'],['deflate','inflate'],['deflateRaw','inflateRaw'],['zstdCompress','zstdDecompress']]){
  const frame=z[compress+'Sync']('hello 雪',{params:{[z.constants.ZSTD_c_checksumFlag]:1}});
  const corrupt=Buffer.from(frame);corrupt[Math.max(0,corrupt.length-2)]^=0x80;
  for(const bytes of [Buffer.alloc(0),Buffer.from('bad'),frame.subarray(0,frame.length-1),corrupt,Buffer.concat([frame,Buffer.from('junk')])])results.push([decompress,capture(()=>z[decompress+'Sync'](bytes))]);
  results.push([decompress,'strict',capture(()=>z[decompress+'Sync'](Buffer.concat([frame,Buffer.from('junk')]),{rejectGarbageAfterEnd:true}))]);
  results.push([decompress,'prefix',capture(()=>z[decompress+'Sync'](frame.subarray(0,frame.length-1),{finishFlush:decompress==='zstdDecompress'?z.constants.ZSTD_e_flush:z.constants.Z_SYNC_FLUSH}))]);
 }
 console.log(JSON.stringify(results));
 });`)
})

test('codec callbacks are asynchronous and output limits preserve real RangeError and error codes',()=>{
 compare(`return import('node:zlib').then(async z=>{
 const results=[];for(const name of ['gzip','deflateRaw','zstdCompress']){
  let sync=true;const value=new Promise((resolve,reject)=>z[name]('hello',(error,data)=>error?reject(error):resolve({sync,data:data.toString('base64')})));sync=false;const result=await value;
  results.push([name,result.sync,z[{gzip:'gunzip',deflateRaw:'inflateRaw',zstdCompress:'zstdDecompress'}[name]+'Sync'](Buffer.from(result.data,'base64')).toString()]);
 }
 for(const name of ['gunzip','inflate','zstdDecompress']){
  const encoded=z[{gunzip:'gzip',inflate:'deflate',zstdDecompress:'zstdCompress'}[name]+'Sync']('too large');
  try{z[name+'Sync'](encoded,{maxOutputLength:2});results.push('unexpected');}catch(error){results.push({name:error.name,code:error.code,range:error instanceof RangeError});}
  results.push(await new Promise(resolve=>z[name](encoded,{maxOutputLength:2},error=>resolve({name:error?.name,code:error?.code,range:error instanceof RangeError}))));
 }
 console.log(JSON.stringify(results));
 });`)
})

test('gzip and Zstandard streams flush actual incremental output before end and decode it',()=>{
 compare(`return import('node:zlib').then(async z=>{
 const results=[];for(const [compress,decompress]of [['Gzip','Gunzip'],['DeflateRaw','InflateRaw'],['ZstdCompress','ZstdDecompress']]){
  const stream=z['create'+compress](),chunks=[];stream.on('data',data=>chunks.push(Buffer.from(data)));stream.on('error',error=>{throw error});
  const done=new Promise(resolve=>stream.on('end',resolve));
  const write=data=>new Promise((resolve,reject)=>stream.write(data,error=>error?reject(error):resolve()));
  await write('first 雪 '.repeat(100));await new Promise((resolve,reject)=>stream.flush(error=>error?reject(error):resolve()));
  const before=Buffer.concat(chunks);const prefix=z[decompress[0].toLowerCase()+decompress.slice(1)+'Sync'](before,{finishFlush:compress==='ZstdCompress'?z.constants.ZSTD_e_flush:z.constants.Z_SYNC_FLUSH}).toString();
  await write('second '.repeat(100));stream.end();await done;const encoded=Buffer.concat(chunks);
  const decoder=z['create'+decompress](),decoded=[];decoder.on('data',data=>decoded.push(Buffer.from(data)));const ended=new Promise((resolve,reject)=>{decoder.once('end',resolve);decoder.once('error',reject)});
  for(let at=0;at<encoded.length;at+=3)decoder.write(encoded.subarray(at,at+3));decoder.end();await ended;
  results.push({compress,prefix,final:Buffer.concat(decoded).toString(),count:stream.bytesWritten,early:before.length>0,instance:stream instanceof z[compress]});
 }
 console.log(JSON.stringify(results));
 });`)
})

test('CRC32 supports incremental bytes and UTF-8 with the current Node results',()=>{
 compare(`return import('node:zlib').then(z=>{const first=Buffer.from([0,255,1,127]);console.log(JSON.stringify([z.crc32('hello 雪'),z.crc32(Buffer.alloc(0)),z.crc32(Buffer.concat([first,Buffer.from('tail')])),z.crc32('tail',z.crc32(first))]));});`)
})

test('Zstandard pledges, completed frame flushes, reset and split concatenation match Node',()=>{
 compare(`return import('node:zlib').then(async z=>{
  const results=[];
  for(const pledge of [0,2,3,4]){try{z.zstdCompressSync('abc',{pledgedSrcSize:pledge});results.push([pledge,'ok']);}catch(e){results.push([pledge,e.code]);}}
  const stream=z.createZstdCompress({pledgedSrcSize:3}),chunks=[];stream.on('data',data=>chunks.push(data));
  const ended=new Promise((resolve,reject)=>{stream.on('end',resolve);stream.on('error',reject)});
  const write=data=>new Promise((resolve,reject)=>stream.write(data,e=>e?reject(e):resolve()));
  const endFrame=()=>new Promise((resolve,reject)=>stream.flush(z.constants.ZSTD_e_end,e=>e?reject(e):resolve()));
  await write('abc');await endFrame();await write('defgh');await endFrame();stream.reset();await write('ijk');stream.end();await ended;
  results.push(z.zstdDecompressSync(Buffer.concat(chunks)).toString());
  const frame=z.zstdCompressSync('frame'),skip=Buffer.from([0x50,0x2a,0x4d,0x18,3,0,0,0,65,66,67]);
  for(const strict of [false,true])for(const suffix of [Buffer.concat([skip,frame]),Buffer.from([0x28,0xb5]),Buffer.from('junk')]){
   const decoder=z.createZstdDecompress({rejectGarbageAfterEnd:strict}),output=[];decoder.on('data',data=>output.push(data));
   const done=new Promise(resolve=>{decoder.once('end',()=>resolve({text:Buffer.concat(output).toString()}));decoder.once('error',e=>resolve({name:e.name,code:e.code}));});
   const input=Buffer.concat([frame,suffix]);for(const byte of input)decoder.write(Buffer.from([byte]));decoder.end();results.push(await done);
  }
  console.log(JSON.stringify(results));
 });`)
})

test('real codec workers allow timers and retain their native input through completion',()=>{
 const value=checked(invoke(`return import('node:zlib').then(async z=>{
  const data=Buffer.alloc(4*1024*1024);let seed=1;for(let i=0;i<data.length;i++){seed=(Math.imul(seed,1664525)+1013904223)|0;data[i]=seed>>>24;}
  let timer=false;setTimeout(()=>timer=true,0);
  const pending=Array.from({length:8},()=>new Promise((resolve,reject)=>z.gzip(data,{level:9},(e,result)=>e?reject(e):resolve(result))));
  const outputs=await Promise.all(pending);console.log(JSON.stringify({timer,count:outputs.length,valid:outputs.every(output=>z.gunzipSync(output).equals(data))}));
 });`));assert.deepEqual(value,{timer:true,count:8,valid:true})
})

test('codec callback exceptions and explicit exit with queued work preserve native ownership',()=>{
 const thrown=invoke(`return import('node:zlib').then(z=>z.gzip('data',()=>{throw new Error('codec callback control');}));`)
 assert.ifError(thrown.error);assert.equal(thrown.status,1,thrown.stderr);assert.match(thrown.stderr,/codec callback control/)
 const exited=invoke(`return import('node:zlib').then(z=>{const data=Buffer.alloc(1024*1024,65);for(let i=0;i<64;i++)z.gzip(data,()=>{throw new Error('late codec callback');});process.exit(23);});`)
 assert.ifError(exited.error);assert.equal(exited.status,23,exited.stderr);assert.doesNotMatch(exited.stderr,/late codec callback/)
})

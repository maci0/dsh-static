import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const binary = new URL('./.build/probe',import.meta.url).pathname
function compare(source) {
  const options = {encoding:'utf8',timeout:20_000,maxBuffer:8*1024*1024}
  const expected = spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
  const actual = spawnSync(binary,['evaluate',source],options)
  assert.equal(expected.error,undefined)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.error,undefined)
  assert.equal(actual.status,0,actual.stderr)
  const wanted=JSON.parse(expected.stdout), received=JSON.parse(actual.stdout.split('\n')[0])
  assert.equal(received.length,wanted.length)
  for(let index=0;index<wanted.length;index++) assert.deepEqual(received[index],wanted[index],`DNS case ${index}`)
}

test('DNS lookup callbacks and promises resolve literals and OS hosts with family and ordering options',()=>{
  compare(`return Promise.all([import('node:dns'),import('node:dns/promises')]).then(async([dns,promises])=>{
    // glibc and musl differ in duplicate hosts-file aliases; compare each distinct address in order.
    const distinct=value=>Array.isArray(value)?value.filter((entry,index)=>value.findIndex(other=>other.address===entry.address&&other.family===entry.family)===index):value;
    const results=[[dns.ADDRCONFIG,dns.V4MAPPED,dns.ALL,dns.default.promises===promises.default]];
    for(const hostname of ['127.0.0.1','::1','localhost','ｌｏｃａｌｈｏｓｔ']) {
      for(const options of [undefined,0,4,6,null,{all:true,order:'ipv4first'},{all:true,order:'ipv6first'},{family:4,all:true},{family:6,all:true},{hints:dns.ADDRCONFIG,all:true,order:'ipv4first'},{verbatim:false}]) {
        const p=await promises.lookup(hostname,options).then(value=>value,error=>({name:error.name,code:error.code,syscall:error.syscall,hostname:error.hostname}));
        const cb=await new Promise(resolve=>{let sync=true;dns.lookup(hostname,options,(error,address,family)=>resolve(error?{name:error.name,code:error.code,syscall:error.syscall,hostname:error.hostname}:{address,family,sync}));sync=false;});
        results.push([hostname,options,distinct(p),{...cb,address:distinct(cb.address)}]);
      }
    }
    for(const order of ['ipv4first','ipv6first','verbatim']) {
      dns.setDefaultResultOrder(order);
      results.push([dns.getDefaultResultOrder(),promises.getDefaultResultOrder()]);
      if(order!=='verbatim') results.push(distinct(await promises.lookup('localhost',{all:true})));
    }
    results.push(await promises.lookupService('127.0.0.1',80));
    results.push(await new Promise(resolve=>dns.lookupService('127.0.0.1','80',(error,hostname,service)=>resolve(error?{code:error.code}:{hostname,service}))));
    results.push(await new Promise(resolve=>dns.lookup('127.0.0.1',{family:'IPv6'},(error,address,family)=>resolve({address,family}))));
    console.log(JSON.stringify(results));
  });`)
})

test('DNS validation preserves callback errors and promise synchronous throws versus rejection',()=>{
  compare(`return Promise.all([import('node:dns'),import('node:dns/promises')]).then(async([dns,promises])=>{
    const results=[];
    const capture=async fn=>{try{const value=fn();return await Promise.resolve(value).then(()=>({ok:true}),error=>({phase:'reject',name:error.name,code:error.code}));}catch(error){return {phase:'throw',name:error.name,code:error.code};}};
    const values=[undefined,null,'',0,false,NaN,{},true,42,Symbol('x'),'local\\0host'];
    for(const hostname of values) {
      results.push(await capture(()=>promises.lookup(hostname)));
      results.push(await capture(()=>dns.lookup(hostname,()=>{})));
    }
    for(const options of [false,true,'4',()=>{},NaN,Infinity,-1,5,{family:'IPv4'},{family:'IPv6'},{family:5},{family:false},{all:1},{all:'true'},{all:null},{verbatim:1},{order:'bad'},{order:42},{hints:'0'},{hints:1},{hints:NaN},{hints:Infinity},{hints:-1},{hints:32.5}]) {
      results.push(await capture(()=>promises.lookup('127.0.0.1',options)));
      results.push(await capture(()=>dns.lookup('127.0.0.1',options,()=>{})));
    }
    for(const args of [[],['127.0.0.1'],['localhost',80],[null,80],['127.0.0.1',-1],['127.0.0.1',65536],['127.0.0.1',''],['127.0.0.1',true],['127.0.0.1',{}],['127.0.0.1',NaN]]) {
      results.push(await capture(()=>promises.lookupService(...args)));
      results.push(await capture(()=>dns.lookupService(...args,()=>{})));
    }
    for(const value of [null,undefined,1,'bad']) results.push(await capture(()=>dns.setDefaultResultOrder(value)));
    console.log(JSON.stringify(results));
  });`)
})

test('DNS failures report actual getaddrinfo errors and callbacks cannot silently swallow throws',()=>{
  compare(`return Promise.all([import('node:dns'),import('node:dns/promises')]).then(async([dns,promises])=>{
    const results=[];
    for(const hostname of ['bad..hostname.invalid','\\ud800.invalid']) {
      results.push(await promises.lookup(hostname).then(()=>({unexpected:true}),error=>({name:error.name,code:error.code,syscall:error.syscall,hostname:error.hostname})));
      results.push(await new Promise(resolve=>dns.lookup(hostname,error=>resolve({name:error.name,code:error.code,syscall:error.syscall,hostname:error.hostname}))));
    }
    console.log(JSON.stringify(results));
  });`)
  const source=`return import('node:dns').then(dns=>dns.lookup('localhost',()=>{throw new Error('DNS callback failure');}));`
  const result=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:10_000})
  assert.equal(result.error,undefined)
  assert.equal(result.status,1)
  assert.match(result.stderr,/DNS callback failure/)
})


test('OS lookup work runs off the JavaScript thread and keeps the event loop alive',()=>{
  const source=`return import('node:dns/promises').then(async dns=>{
    const events=[];
    const timer=new Promise(resolve=>setTimeout(()=>{events.push('timer');resolve();},10));
    const query=dns.lookup('dsh-delayed-control.invalid').then(value=>{events.push('lookup');return value;});
    const result=await query;await timer;
    console.log(JSON.stringify({events,result}));
  });`
  const result=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:5_000})
  assert.equal(result.error,undefined)
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]),{events:['timer','lookup'],result:{address:'127.0.0.1',family:4}})
})

test('explicit exit discards pending DNS callbacks without waiting for the OS worker',()=>{
  const source=`return import('node:dns').then(dns=>{dns.lookup('dsh-long-control.invalid',()=>console.log('unexpected'));process.exit(19);});`
  const result=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:750})
  assert.equal(result.error,undefined)
  assert.equal(result.status,19,result.stderr)
  assert.equal(result.stdout,'')
})


test('IP literal validation matches Node for compression, embedded IPv4, zones, and coercion',()=>{
  compare(`return import('node:net').then(net=>{
    const samples=['',':','::','::1',':1:2:3:4:5:6:7','1:2:3:4:5:6:7:','1:2:3:4:5:6:7:8','[::1]','::ffff:127.0.0.1','::ffff:127.00.0.1','fe80::1%eth0','fe80::1%eth_0','::1%a:b','::1%','::1%a%b','127.0.0.1\\0bad','01.2.3.4','256.1.2.3','127.1'];
    for(let count=0;count<10;count++) for(const position of [0,1,3,6,8]) for(const group of ['0','ffff','12345','-1','']) {
      const groups=Array(count).fill(group);groups.splice(position,0,'');samples.push(groups.join(':'));
    }
    samples.push(undefined,null,42,false,new String('127.0.0.1'),{toString:()=> '::1'},Symbol('ip'));
    const call=(fn,value)=>{try{return fn(value);}catch(error){return {name:error.name,code:error.code};}};
    console.log(JSON.stringify(samples.map(value=>[call(net.isIP,value),call(net.isIPv4,value),call(net.isIPv6,value)])));
  });`)
})


test('unported DNS record operations and resolver configuration fail explicitly',()=>{
  const source=`return Promise.all([import('node:dns'),import('node:dns/promises')]).then(async([dns,promises])=>{
    const capture=fn=>{try{fn();return 'unexpected';}catch(error){return error.code;}};
    const results=[capture(()=>dns.getServers()),capture(()=>dns.setServers([])),capture(()=>new dns.Resolver()),capture(()=>new promises.Resolver())];
    results.push(await promises.resolve4('example.invalid').then(()=> 'unexpected',error=>error.code));
    results.push(await new Promise(resolve=>dns.resolve4('example.invalid',error=>resolve(error.code))));
    console.log(JSON.stringify(results));
  });`
  const result=spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:5_000})
  assert.equal(result.status,0,result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]),Array(6).fill('ERR_NOT_IMPLEMENTED'))
})

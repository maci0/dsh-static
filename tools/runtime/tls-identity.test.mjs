import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
function compare(body) {
  const source = `return Promise.all([import('node:tls'),import('node:url')]).then(([tls,url])=>{${body}});`
  const options = { encoding:'utf8', timeout:10_000, maxBuffer:4*1024*1024 }
  const expected = spawnSync(process.execPath, ['-e',`Function(${JSON.stringify(source)})()`], options)
  const actual = spawnSync(binary, ['evaluate',source], options)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.error,undefined)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
}
const capture = `const check=(host,cert)=>{try{const error=tls.checkServerIdentity(host,cert);return error ? {name:error.name,code:error.code,message:error.message,reason:error.reason,host:error.host,sameCert:error.cert===cert,keys:Object.keys(error),string:String(error)} : null;}catch(error){return {thrown:true,name:error.name,code:error.code,message:error.message,keys:Object.keys(error),string:String(error)}}};`

test('TLS identity compares DNS, CN precedence, constrained wildcards and international names with current Node',()=>{
  compare(capture+`
    const hosts=['a.com','b.a.com','c.b.a.com','a.co.uk','b.a.com.','A.COM','bad.x.example.com','x.example.com','bücher.example.com','xn--bcher-kva.example.com','foo。bar.example.com','faß.de','ＦＯＯ.example.com','%65xample.com','example.com:443','a.com/path','\\n.b.com','',false,null,undefined];
    const patterns=['a.com','A.COM','a.com.','.a.com','*.com','*.a.com','*b.a.com','b**.a.com','ab*cd.a.com','*.co.uk','bad..example.com','café.example.com','bad label.com','*.example.com','xn--*.example.com','xn--bcher-kva.example.com','xn--fa-hia.de','foo.example.com','example.com',''];
    const certs=[{},...patterns.flatMap(name=>[{subject:{CN:name}},{subjectaltname:'DNS:'+name,subject:{CN:'a.com'}}]),{subject:{CN:['a.com','b.a.com']}},{subjectaltname:'URI:https://a.com',subject:{CN:'a.com'}}];
    console.log(JSON.stringify(hosts.flatMap(host=>certs.map(cert=>check(host,cert)))));
  `)
})

test('TLS identity uses real canonical IP addresses and rejects DNS or CN substitutions for IP SANs like Node',()=>{
  compare(capture+`
    const hosts=['127.0.0.1','127.0.0.2','::1','2001:db8::1','2001:DB8:0:0:0:0:0:1','::ffff:127.0.0.1','::ffff:7f00:1','fe80::1%eth0','localhost','１２７.０.０.１'];
    const sans=['127.0.0.1','127.0.0.2','::1','::2','2001:DB8:0:0:0:0:0:1','::ffff:127.0.0.1','::ffff:7f00:1','fe80::1%eth0','8.8.8.0/24','bad'];
    const certs=sans.flatMap(ip=>[{subjectaltname:'IP Address:'+ip},{subjectaltname:'DNS:'+ip},{subject:{CN:ip}}]);
    console.log(JSON.stringify(hosts.flatMap(host=>certs.map(cert=>check(host,cert)))));
  `)
})

test('TLS identity parses quoted SAN separators and rejects malformed JSON escapes like Node',()=>{
  compare(capture+`
    const certs=[
      'DNS:"a.com", DNS:b.com', 'DNS:"a.com, DNS:evil.com"', 'DNS:"a\\\\u002ecom"',
      'DNS:"a.com\\\\u0000evil"', 'DNS:a.com, URI:"https://evil.com/a,b"',
      'DNS:"a.com', 'DNS:"a\\\\q.com"', 'DNS:"a\\\\uZZZZ.com"', 'DNS:"a'+String.fromCharCode(0)+'com"',
      'DNS:"a.com", DNS:"b.com"', 'DNS:a.com, IP Address:::1', 'DNS:"evil.com, DNS:a.com"'
    ];
    console.log(JSON.stringify(['a.com','b.com','evil.com','::1'].flatMap(host=>certs.map(subjectaltname=>check(host,{subjectaltname})))));
  `)
})

test('TLS identity rejects non-canonical IP spellings before DNS SAN or CN matching',()=>{
  compare(capture+`
    const hosts=['127.1','2130706433','0x7f000001','0177.0.0.1','127.000.000.001','１２７.０.０.１','127.0.0.1','127.0.0.1.','127.0.0.1.example'];
    const certs=[{subjectaltname:'DNS:127.0.0.1'},{subject:{CN:'127.0.0.1'}},{subjectaltname:'IP Address:127.0.0.1'},{subjectaltname:'DNS:127.0.0.1.example'}];
    const results=hosts.flatMap(host=>certs.map(cert=>check(host,cert)));
    if(results.slice(0,24).some(error=>error?.reason!=='Host is a non-canonical IP address'))throw Error('non-canonical address accepted');
    console.log(JSON.stringify(results));
  `)
})

test('URL domain conversion performs actual IDNA, percent decoding, IPv4/IPv6 normalization and coercion like Node',()=>{
  compare(`const domains=['example.com','BÜCHER.example','faß.de','測試。com','ＦＯＯ.com','xn--bcher-kva.example','%65xample.com','0x7f000001','127.1','0177.0.0.1','[2001:DB8:0:0:0:0:0:1]','::1','bad host','x:443','x/path','a..b','-a.com','a-.com','xn--.com','',null,undefined,42,{},Symbol('domain'),'a'+String.fromCharCode(0)+'b','\\ud800'];
    const call=(name,args)=>{try{return url[name](...args)}catch(error){return [error.name,error.code]}};
    console.log(JSON.stringify(['domainToASCII','domainToUnicode'].map(name=>[call(name,[]),...domains.map(domain=>call(name,[domain])),call(name,[{toString(){return 'BÜCHER.example'}}])])));
  `)
})

test('TLS exposes the real current Node bundled root certificates as a frozen array',()=>{
  compare(`console.log(JSON.stringify({roots:tls.rootCertificates,frozen:Object.isFrozen(tls.rootCertificates),same:tls.rootCertificates===tls.rootCertificates}));`)
})

test('unported TLS extensions fail explicitly without fake native handles',()=>{
  const source = `return import('node:tls').then(tls=>{for(const call of [()=>tls.createSecureContext({pfx:Buffer.from('unported')}),()=>tls.createServer({SNICallback(){}}),()=>new tls.TLSSocket(undefined,{onread:{}}),()=>{const socket=new tls.TLSSocket();try{socket.getPeerX509Certificate()}finally{socket.destroy()}}]){try{call();throw Error('unexpected extension success')}catch(error){if(error.code!=='ERR_NOT_IMPLEMENTED')throw error}}console.log('unported TLS extensions refused')});`
  const result = spawnSync(binary,['evaluate',source],{encoding:'utf8',timeout:10_000})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout,'unported TLS extensions refused\nnative host completed\n')
})

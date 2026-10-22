import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
function compare(source, env = process.env) {
  const options = {encoding:'utf8',timeout:10_000,maxBuffer:8*1024*1024,env}
  const expected = spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
  const actual = spawnSync(binary,['evaluate',source],options)
  assert.equal(expected.status,0,expected.stderr)
  assert.equal(actual.error,undefined)
  assert.equal(actual.status,0,actual.stderr)
  assert.deepEqual(JSON.parse(actual.stdout.split('\n')[0]),JSON.parse(expected.stdout))
}

test('ICU ListFormat matches current Node for actual multilingual lists, styles, parts and exact UTF-16 input',()=>{
  compare(`const output=[];
    for(const locale of ['en','en-GB','fr','de','es','ar','he','ja','zh-CN','zh-Hant-TW','ru','hi','sr-Latn','th'])
      for(const type of ['conjunction','disjunction','unit'])for(const style of ['long','short','narrow']){
        const formatter=new Intl.ListFormat(locale,{type,style});
        output.push([formatter.resolvedOptions(),...[[],['one'],['one','two'],['one','two','three'],['雪','🙂','<x>'],['','b',''],['\\ud800','\\u0000','\\udfff']].map(list=>[formatter.format(list),formatter.formatToParts(list)])]);
      }
    console.log(JSON.stringify(output));`)
})

test('ListFormat negotiates requested locales, aliases, extensions and supported-locale subsets like Node',()=>{
  compare(`const requested=[undefined,[],['zz-ZZ','fr-CA'],['zz','de'],['zz'],['en-XX'],['zh-CN'],['zh-Hans-SG'],['zh-Hant'],['de-XX'],['no'],['nb-NO'],['iw-IL'],['sh'],['tl'],['en-u-ca-gregory-nu-arab'],['en-US-u-va-posix'],['en-a-hello-x-foo'],['sr-Latn-RS'],['pt-AO'],['en-US','en-us','fr']];
    console.log(JSON.stringify(requested.flatMap(locales=>['lookup','best fit'].map(localeMatcher=>({canonical:Intl.getCanonicalLocales(locales),resolved:new Intl.ListFormat(locales,{localeMatcher}).resolvedOptions(),supported:Intl.ListFormat.supportedLocalesOf(locales,{localeMatcher})})))));`)
})

test('ListFormat rejects invalid tags and option types and preserves observable coercion order like Node',()=>{
  compare(`const capture=call=>{try{return ['ok',call()]}catch(error){return [error.name,error.code]}};
    const tags=['','e','abcd','root','en_US','en-','en--US','i-klingon','x-private','zh-cmn','en-u','en-u-ca-gregory-u-nu-latn','de-1901-1901','en-a-foo-a-bar','en-1234','en-US-u-ca-gregory','en-UK','BH','bh','en-x-'+('a-'.repeat(1000))+'!','a'.repeat(10000)];
    const values=[null,42,true,Symbol('locale'),[42],[null],[Symbol()],{length:1,0:{toString(){return 'EN-us'}}},['en',,'fr'],{length:1n,0:'en'}];
    const options=[null,42,'short',true,Symbol(),{type:'bogus'},{style:'bogus'},{localeMatcher:'bogus'},{type:Symbol()},{type:{toString(){return 'unit'},valueOf(){throw Error('wrong coercion')}}}];
    const trace=[];new Intl.ListFormat({get length(){trace.push('length');return 1},get 0(){trace.push('locale');return {toString(){trace.push('tag');return 'en'}}}},{get localeMatcher(){trace.push('matcher');return 'lookup'},get type(){trace.push('type');return 'unit'},get style(){trace.push('style');return 'short'}});
    Object.prototype.localeMatcher='bogus';Object.prototype.type='unit';let inherited;
    try{inherited=[capture(()=>new Intl.ListFormat().resolvedOptions()),capture(()=>Intl.ListFormat.supportedLocalesOf(['en'])),capture(()=>new Intl.ListFormat('en',{}).resolvedOptions())];}finally{delete Object.prototype.localeMatcher;delete Object.prototype.type}
    console.log(JSON.stringify({tags:tags.map(tag=>capture(()=>Intl.getCanonicalLocales(tag))),values:values.map(value=>capture(()=>Intl.getCanonicalLocales(value))),options:options.map(option=>capture(()=>new Intl.ListFormat('en',option).resolvedOptions())),supported:options.map(option=>capture(()=>Intl.ListFormat.supportedLocalesOf(['en'],option))),trace,inherited}));`)
})

test('ListFormat consumes real iterables, closes them on invalid strings and propagates iterator errors like Node',()=>{
  compare(`const formatter=new Intl.ListFormat('en');
    const capture=call=>{try{return ['ok',call()]}catch(error){return [error.name,error.message==='iterator control']}};
    const results=[];
    for(const method of ['format','formatToParts']){
      results.push(...[undefined,null,42,{},'🙂雪',new Set(['a','b']),['a',1],['a',new String('b')]].map(value=>capture(()=>formatter[method](value))));
      const trace=[];
      function* invalid(){try{yield 'a';yield 1;yield 'unreachable'}finally{trace.push('closed')}}
      results.push(capture(()=>formatter[method](invalid())),trace);
      function* broken(){yield 'a';throw new Error('iterator control')}
      results.push(capture(()=>formatter[method](broken())));
    }
    console.log(JSON.stringify(results));`)
})

test('ListFormat retains native handles through GC, validates receivers and supports subclass instances like Node',()=>{
  compare(`const formatter=new Intl.ListFormat('fr',{type:'disjunction'});
    class Derived extends Intl.ListFormat{};const derived=new Derived('en',{type:'unit',style:'narrow'});
    const capture=call=>{try{return ['ok',call()]}catch(error){return error.name}};
    const shapes=[Object.keys(formatter),Object.getOwnPropertyNames(formatter),Object.prototype.toString.call(formatter),Intl.ListFormat.length,Intl.ListFormat.supportedLocalesOf.length,Intl.ListFormat.prototype.format.length,Intl.ListFormat.prototype.resolvedOptions.length,...['ListFormat','getCanonicalLocales'].map(name=>{const {value,...descriptor}=Object.getOwnPropertyDescriptor(Intl,name);return descriptor})];
    const rejected=[()=>Intl.ListFormat('en'),()=>new Intl.getCanonicalLocales('en'),()=>Intl.ListFormat.prototype.format.call({},['a']),()=>Intl.ListFormat.prototype.formatToParts.call(Object.create(formatter),['a']),()=>Intl.ListFormat.prototype.resolvedOptions.call(null)];
    const original=formatter.resolvedOptions();original.type='unit';
    for(let i=0;i<50;i++)new Intl.ListFormat('ja').format(['雪','🙂']);if(typeof globalThis.gc==='function')globalThis.gc();
    console.log(JSON.stringify({shapes,rejected:rejected.map(capture),fresh:formatter.resolvedOptions(),formatted:formatter.format(['a','b','c']),derived:[derived instanceof Intl.ListFormat,derived.format(['a','b'])]}));`)
})

test('ListFormat selects its real default locale from the process environment like Node',()=>{
  for (const variables of [{LANG:'C',LC_ALL:''},{LANG:'en_GB.UTF-8',LC_ALL:''},{LANG:'fr_FR.UTF-8',LC_ALL:''},{LANG:'zh_TW.UTF-8',LC_ALL:''},{LANG:'ja_JP.UTF-8',LC_ALL:'de_DE.UTF-8'}]) {
    compare(`const formatter=new Intl.ListFormat();console.log(JSON.stringify({options:formatter.resolvedOptions(),text:formatter.format(['a','b','c'])}));`,{...process.env,LC_MESSAGES:'',LANGUAGE:'',...variables})
  }
})

test('ListFormat native state cannot be silently lost through structured clone or message passing like Node',()=>{
  compare(`const formatter=new Intl.ListFormat('en');class Derived extends Intl.ListFormat{};
    const capture=call=>{try{return ['ok',call()]}catch(error){return [error.name,error.code]}};
    const channel=new MessageChannel();
    try{console.log(JSON.stringify([...[formatter,{formatter},new Map([[formatter,'value']]),new Derived('fr')].map(value=>capture(()=>structuredClone(value))),capture(()=>channel.port1.postMessage(formatter)),capture(()=>structuredClone(Object.create(formatter))),JSON.stringify(formatter)]));}
    finally{channel.port1.close();channel.port2.close();}`)
})

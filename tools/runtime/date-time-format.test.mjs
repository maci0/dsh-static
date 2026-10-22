import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import test from 'node:test'

const binary=new URL('./.build/probe',import.meta.url).pathname
function compare(source,{env=process.env,resolve=false}={}){
 const options={encoding:'utf8',timeout:20000,maxBuffer:32*1024*1024,env}
 const expected=spawnSync(process.execPath,['-e',`Function(${JSON.stringify(source)})()`],options)
 const actual=spawnSync(binary,[resolve?'resolve-evaluate':'evaluate',source],options)
 assert.ifError(expected.error);assert.equal(expected.status,0,expected.stderr)
 assert.ifError(actual.error);assert.equal(actual.status,0,actual.stderr)
 const got=JSON.parse(actual.stdout.split('\n')[0]),wanted=JSON.parse(expected.stdout)
 if(Array.isArray(wanted)){assert.equal(got.length,wanted.length);for(let index=0;index<wanted.length;index++)assert.deepEqual(got[index],wanted[index],`case ${index}`)}
 else assert.deepEqual(got,wanted)
}

test('ICU DateTimeFormat matches Node for real multilingual patterns, parts, hour cycles and styles',()=>{
 compare(`const output=[];const dates=[0,Date.UTC(2026,0,15,0,4,5,678),Date.UTC(2026,6,15,23,59,59,999)];
 for(const locale of ['en-US','en-GB','fr','de','es','ar','ja','zh-CN','hi','he','th','sr-Latn'])for(const options of [{},{weekday:'long',year:'numeric',month:'long',day:'numeric'},{year:'2-digit',month:'2-digit',day:'2-digit'},...['h11','h12','h23','h24'].map(hourCycle=>({hourCycle,hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3})),{dayPeriod:'long',hour:'numeric'},{era:'narrow',year:'numeric'},{dateStyle:'full',timeStyle:'long'},{dateStyle:'short',timeStyle:'short',hour12:false}]){
  const formatter=new Intl.DateTimeFormat(locale,{...options,timeZone:'Asia/Shanghai'});output.push({locale,options,resolved:formatter.resolvedOptions(),values:dates.map(value=>[formatter.format(value),formatter.formatToParts(value)])});
 }console.log(JSON.stringify(output));`)
})

test('DateTimeFormat uses real IANA aliases, numeric offsets, DST transitions and proleptic Gregorian dates',()=>{
 compare(`const dates=[Date.UTC(2026,2,8,6,59,59),Date.UTC(2026,2,8,7),Date.UTC(2026,10,1,5,59,59),Date.UTC(2026,10,1,6),-12219292800000,-62167219200000,-8640000000000000,8640000000000000];const output=[];
 for(const timeZone of ['UTC','Etc/UTC','GMT','GMT0','UCT','CST','EST','US/Pacific','america/new_york','Europe/London','Europe/Kyiv','Asia/Shanghai','Asia/Kolkata','Asia/Kathmandu','Australia/Lord_Howe','Pacific/Apia','Etc/GMT+5','SystemV/EST5EDT','+05:45','-0030','−05:30','+23','-00:00']){
  const formatter=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',timeZoneName:'longOffset'});
  output.push([timeZone,formatter.resolvedOptions(),dates.map(date=>[formatter.format(date),formatter.formatToParts(date)])]);
 }console.log(JSON.stringify(output));`)
})

test('DateTimeFormat resolves actual calendar and numbering extensions, explicit overrides and locale subsets',()=>{
 compare(`const output=[];
 for(const locales of [undefined,[],['zz','fr-CA'],['en-XX'],'zh-Hant','no','iw-IL','en-US-u-ca-gregory-nu-arab-hc-h23','ja-JP-u-ca-japanese','th-TH-u-nu-thai','en-u-ca-foobar-nu-foobar-hc-h99','en-u-co-phonebk-ca-iso8601'])for(const options of [{},{hour12:true},{hourCycle:'h23'},{calendar:'Japanese'},{calendar:'islamicc'},{hour:'numeric'},{hour:'numeric',hour12:true},{hour:'numeric',hourCycle:'h23'},{calendar:'buddhist',numberingSystem:'arab'},{calendar:'chinese',year:'numeric',month:'long',day:'numeric'},{calendar:'islamic-civil',numberingSystem:'latn'},{calendar:'foobar',numberingSystem:'foobar'},{calendar:'Gregory',numberingSystem:'LATN'}]){
  const formatter=new Intl.DateTimeFormat(locales,{...options,timeZone:'UTC'});output.push([locales,options,formatter.resolvedOptions(),formatter.format(0),formatter.formatToParts(0)]);
 }output.push(Intl.DateTimeFormat.supportedLocalesOf(['zz','fr-CA','zh-Hant','no','en-u-ca-japanese','en-US-u-co-phonebk']));console.log(JSON.stringify(output));`)
})

test('DateTimeFormat validates inputs and preserves option access, coercion and error order',()=>{
 compare(`const capture=call=>{try{return ['ok',call()]}catch(error){return [error.name,error.message==='control']}};const output=[];
 const options=[null,42,true,'text',Symbol(),{calendar:'bad_'},{numberingSystem:'a'},{hourCycle:'h99'},{weekday:'numeric'},{era:'numeric'},{year:'long'},{month:'bad'},{day:'long'},{dayPeriod:'numeric'},{fractionalSecondDigits:0},{fractionalSecondDigits:3.5},{fractionalSecondDigits:2.9},{fractionalSecondDigits:1n},{timeZone:Symbol()},{timeZone:'Factory'},{timeZone:'Etc/Unknown'},{timeZone:'local'},{timeZone:'+24:00'},{timeZone:'+00:60'},{timeZone:'+05:30:00'},{timeZone:'UTC\\0bad'},{dateStyle:'full',year:'numeric'},{dateStyle:'medium',timeStyle:'long',hourCycle:'h11'}];
 output.push(options.map(options=>capture(()=>new Intl.DateTimeFormat('en',options).resolvedOptions())));
 const trace=[];const keys=['localeMatcher','calendar','numberingSystem','hour12','hourCycle','timeZone','weekday','era','year','month','day','dayPeriod','hour','minute','second','fractionalSecondDigits','timeZoneName','formatMatcher','dateStyle','timeStyle'];
 const getters=Object.fromEntries(keys.map(key=>[key,{get(){trace.push(key);return key==='timeZone'?'UTC':undefined}}]));new Intl.DateTimeFormat('en',Object.defineProperties({},getters));output.push(trace);
 for(const method of ['format','formatToParts']){const formatter=new Intl.DateTimeFormat('en',{timeZone:'UTC'});output.push([NaN,Infinity,-Infinity,8640000000000001,1n,Symbol(),new Date(NaN),{valueOf(){throw new Error('control')}}].map(value=>capture(()=>formatter[method](value))));}
 output.push(capture(()=>new Intl.DateTimeFormat('en',{get timeZone(){throw new Error('control')},get year(){throw new Error('wrong order')}})));
 console.log(JSON.stringify(output));`)
})

test('DateTimeFormat owns native state through GC, binds format, validates receivers and supports subclassing',()=>{
 compare(`const formatter=new Intl.DateTimeFormat('fr',{timeZone:'Europe/Paris',dateStyle:'full'}),bound=formatter.format;class Derived extends Intl.DateTimeFormat{};const derived=new Derived('ja',{timeZone:'UTC'});
 const capture=call=>{try{return ['ok',call()]}catch(error){return error.name}};
 const invalid=[()=>Intl.DateTimeFormat.prototype.resolvedOptions.call({}),()=>Intl.DateTimeFormat.prototype.formatToParts.call(Object.create(formatter),0),()=>Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype,'format').get.call(null)];
 const shape=[Object.keys(formatter),Object.getOwnPropertyNames(formatter),Object.prototype.toString.call(formatter),Intl.DateTimeFormat.length,Intl.DateTimeFormat.supportedLocalesOf.length,Intl.DateTimeFormat.prototype.formatToParts.length,bound.length,bound.name,bound===formatter.format,'prototype' in bound];
 const before=formatter.resolvedOptions();before.timeZone='UTC';for(let i=0;i<200;i++)new Intl.DateTimeFormat('ar',{timeZone:'Asia/Kathmandu'}).format(i);if(typeof gc==='function')gc();
 const legacy=Object.create(Intl.DateTimeFormat.prototype),same=Intl.DateTimeFormat.call(legacy,'en',{timeZone:'UTC'});const legacyResults=[same===legacy,legacy.format(0),legacy.resolvedOptions(),capture(()=>legacy.formatToParts(0)),capture(()=>legacy.formatRange(0,1))];
 console.log(JSON.stringify({shape,invalid:invalid.map(capture),text:bound.call(null,0),options:formatter.resolvedOptions(),derived:[derived instanceof Intl.DateTimeFormat,derived.format(0)],legacyResults,clone:[capture(()=>structuredClone(formatter)),capture(()=>structuredClone({formatter})),capture(()=>structuredClone(Object.create(formatter)))]}));`)
})

test('DateTimeFormat formats actual interval ranges and source parts, including shared output and coercion failures',()=>{
 compare(`const output=[];const capture=call=>{try{return ['ok',call()]}catch(error){return [error.name,error.message==='control']}};
 for(const locale of ['en-US','en-GB','fr','ar','ja','zh-CN'])for(const options of [{dateStyle:'medium'},{dateStyle:'full',timeStyle:'short'},{year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'},{hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3,hourCycle:'h11'}]){
  const formatter=new Intl.DateTimeFormat(locale,{...options,timeZone:'America/New_York'});for(const [start,end]of [[0,0],[0,1],[0,86400000],[Date.UTC(2026,2,8,6,59),Date.UTC(2026,2,8,7,1)],[-12219292800000,-12219206400000],[86400000,0]])output.push([locale,options,start,end,capture(()=>formatter.formatRange(start,end)),capture(()=>formatter.formatRangeToParts(start,end))]);
 }
 const formatter=new Intl.DateTimeFormat('en',{timeZone:'UTC'});const trace=[];output.push(capture(()=>formatter.formatRange({valueOf(){trace.push('start');return NaN}},{valueOf(){trace.push('end');return 0}})),trace);
 for(const method of ['formatRange','formatRangeToParts'])output.push(...[[undefined,0],[0,undefined],[NaN,0],[0,Infinity],[1n,0],[0,Symbol()]].map(args=>capture(()=>formatter[method](...args))));
 console.log(JSON.stringify(output));`)
})

test('Date locale methods use ICU and preserve invalid-date behavior and date/time-specific option rules',()=>{
 compare(`const output=[];const capture=call=>{try{return ['ok',call()]}catch(error){return error.name}};
 for(const method of ['toLocaleString','toLocaleDateString','toLocaleTimeString'])for(const locale of ['en-US','fr','ar','ja'])for(const options of [{timeZone:'Asia/Shanghai'},{timeZone:'America/New_York',hour12:false},{timeZone:'UTC',dateStyle:'full'},{timeZone:'UTC',timeStyle:'short'},{timeZone:'UTC',weekday:'short',year:'numeric',hour:'numeric'}])output.push([method,locale,options,capture(()=>new Date(0)[method](locale,options))]);
 output.push(...['toLocaleString','toLocaleDateString','toLocaleTimeString'].map(method=>[capture(()=>new Date(NaN)[method]('bad_tag',null)),capture(()=>Date.prototype[method].call({},'en'))]));console.log(JSON.stringify(output));`)
})

test('DateTimeFormat derives real default zones and locales from the process environment',()=>{
 for(const variables of [{TZ:'Asia/Shanghai',LANG:'en_US.UTF-8'},{TZ:'America/New_York',LANG:'fr_FR.UTF-8'},{TZ:'Europe/Paris',LANG:'ar_EG.UTF-8'},{TZ:'UTC',LANG:'C'}])compare(`const f=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});console.log(JSON.stringify([f.resolvedOptions(),f.format(0),f.formatToParts(0)]));`,{env:{...process.env,LC_ALL:'',LC_MESSAGES:'',LANGUAGE:'',...variables}})
})

test('the actual harness time-context formatter and zone validator work across DST and aliases',()=>{
 const time=new URL('../../deepseek-harness/packages/util/time/lib/index.js',import.meta.url).pathname,timestamp=new URL('../../deepseek-harness/packages/context/time-context/lib/types/timestamp.js',import.meta.url).pathname
 compare(`return Promise.all([import(${JSON.stringify(time)}),import(${JSON.stringify(timestamp)})]).then(([{canonicalClientTimeZone},{createTimestampFormatter,formatTimestamp}])=>{
 const output=[];for(const zone of ['Asia/Shanghai','US/Pacific','Europe/Kyiv','UTC','CST','bad/zone','+05:30']){const canonical=canonicalClientTimeZone(zone);output.push([zone,canonical]);if(canonical)for(const now of [0,Date.UTC(2026,2,8,9,59),Date.UTC(2026,2,8,10,1)])output.push(formatTimestamp(now,createTimestampFormatter(canonical),canonical));}console.log(JSON.stringify(output));});`,{resolve:true})
})

test('every current Node named zone uses the same canonical identity and real winter/summer offsets',()=>{
 const zones=Intl.supportedValuesOf('timeZone')
 compare(`const output=[];for(const timeZone of ${JSON.stringify(zones)}){const formatter=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZoneName:'longOffset',hourCycle:'h23'});output.push([timeZone,formatter.resolvedOptions().timeZone,...[Date.UTC(2026,0,15),Date.UTC(2026,6,15)].map(now=>formatter.formatToParts(now))]);}console.log(JSON.stringify(output));`)
})

test('formatter legacy wrappers inherit their actual hidden state and formatting uses captured Date intrinsics',()=>{
 compare(`const capture=call=>{try{return ['ok',call()]}catch(error){return error.name}};
 const legacy=Object.create(Intl.DateTimeFormat.prototype);Intl.DateTimeFormat.call(legacy,'en',{timeZone:'UTC'});const inherited=Object.create(legacy),symbol=Object.getOwnPropertySymbols(legacy)[0];const descriptor=Object.getOwnPropertyDescriptor(legacy,symbol);
 const output=[symbol.description,{writable:descriptor.writable,enumerable:descriptor.enumerable,configurable:descriptor.configurable},inherited.format(0),inherited.resolvedOptions(),capture(()=>inherited.formatToParts(0)),capture(()=>Intl.DateTimeFormat.call(legacy,'fr'))];
 const formatter=new Intl.DateTimeFormat('en',{timeZone:'UTC',year:'numeric'}),sample=new Date(1735689600000),before=sample.toLocaleString('en',{timeZone:'UTC'});Date.now=()=>0;Date.prototype.getTime=()=>0;
 output.push(formatter.format()!==formatter.format(0),formatter.formatToParts().some(part=>part.type==='year'&&part.value!=='1970'),sample.toLocaleString('en',{timeZone:'UTC'})===before);console.log(JSON.stringify(output));`)
})

test('DateTimeFormat public methods have native-compatible descriptors and cannot be constructed',()=>{
 compare(`const descriptor=Object.getOwnPropertyDescriptor(Intl.DateTimeFormat,'prototype');const output=[{writable:descriptor.writable,enumerable:descriptor.enumerable,configurable:descriptor.configurable}];for(const name of ['resolvedOptions','formatToParts','format','formatRange','formatRangeToParts']){const d=Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype,name),fn=d.value||d.get;output.push([name,fn.name,fn.length,'prototype'in fn,d.enumerable,d.configurable,d.writable]);}const fn=Intl.DateTimeFormat.supportedLocalesOf;output.push([fn.name,fn.length,'prototype'in fn]);console.log(JSON.stringify(output));`)
})

test('default-zone detection preserves actual ICU host offsets and unknown names without inventing UTC',()=>{
 for(const TZ of [':Asia/Shanghai','invalid','GMT+05',''])compare(`const f=new Intl.DateTimeFormat('en',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',timeZoneName:'longOffset',hourCycle:'h23'});console.log(JSON.stringify([f.resolvedOptions(),f.format(0),f.formatToParts(0)]));`,{env:{...process.env,TZ}})
})

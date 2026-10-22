import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
function compare(t, body) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-typescript-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const source = `return import('node:module').then(async ({stripTypeScriptTypes:strip})=>{${body}})`
  const env = { HOME:home, USERPROFILE:home, TMPDIR:home, PATH:'', LANG:'C.UTF-8' }
  const options = { cwd:home, env, encoding:'utf8', timeout:20000, maxBuffer:2*1024*1024 }
  const node = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], options)
  const native = spawnSync(binary, ['resolve-evaluate', source], options)
  for (const result of [node,native]) {
    assert.ifError(result.error)
    assert.equal(result.signal, null, result.stderr.slice(0,2000))
    assert.equal(result.status, 0, result.stderr.slice(0,2000))
  }
  const expected = JSON.parse(node.stdout.trim()), actual = JSON.parse(native.stdout.split('\n')[0])
  assert.deepEqual(actual, expected)
  return actual
}

test('TypeScript stripping preserves Node source positions, literals, comments and Unicode', t => {
  const sources = [
    'interface Item { readonly name: string }\nconst item: Item = {name:"雪"};',
    'type Pair<T> = readonly [T, T];\nconst values: Pair<number> = [20, 22];',
    'import type { Value } from "./types.ts";\nimport { value, type Other } from "./value.ts";\nexport { value };',
    'const value = {text:"a: number", pattern:/: string/} satisfies Record<string,unknown>;\nconst literal = `type T = ${42}`;',
    'function id<const T>(value: T): T { return value!; }\nconst result = id<number>(42) as number;',
    '// type: kept\r\nconst snow: string = "雪"; /* comment kept */\r\n',
  ]
  const result = compare(t, String.raw`console.log(JSON.stringify(${JSON.stringify(sources)}.map(source=>strip(source))));`)
  assert.equal(result.length, sources.length)
  assert.ok(result[0].includes('"雪"'))
  assert.ok(result[3].includes('"a: number"'))
  assert.equal(result[5].split('\n').length, sources[5].split('\n').length)
})

test('TypeScript stripping preserves the real PTC wrapper slice and async binding calls', t => {
  const result = compare(t, String.raw`const prefix='async function __dsh_program__() {\n',suffix='\n}',program='const doubled: number = await tools.double({n:21}); return {doubled} satisfies {doubled:number};';const transformed=strip(prefix+program+suffix),body=transformed.slice(prefix.length,transformed.length-suffix.length),AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;const value=await new AsyncFunction('tools',body)({double:async args=>args.n*2});console.log(JSON.stringify({value,lines:body.split('\n').length}));`)
  assert.deepEqual(result.value, { doubled:42 })
})

test('TypeScript stripping rejects unsupported syntax and malformed programs with Node error classes', t => {
  const sources = ['enum Value { One }','namespace Example { export const value=1; }','class Example { constructor(public value:number){} }','import value = require("value");','export = 42;','let value: = 42;','const value = ;']
  const result = compare(t, String.raw`console.log(JSON.stringify(${JSON.stringify(sources)}.map(source=>{try{strip(source);return 'allowed'}catch(error){return {name:error.name,code:error.code}}})));`)
  assert.ok(result.every(error => error.name === 'SyntaxError'))
  assert.ok(result.some(error => error.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'))
  assert.ok(result.some(error => error.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX'))
})

test('TypeScript stripping validates code and options before invoking the parser', t => {
  const result = compare(t, String.raw`const calls=[()=>strip(),()=>strip(null),()=>strip(1),()=>strip({}),()=>strip(Symbol()),()=>strip('const n:number=1;',null),()=>strip('',[]),()=>strip('',1),()=>strip('',()=>{}),()=>strip('',{mode:'transform'}),()=>strip('',{mode:null}),()=>strip('',{sourceUrl:42}),()=>strip('',{sourceMap:true}),()=>strip('',{sourceMap:0})];console.log(JSON.stringify(calls.map(call=>{try{call();return 'allowed'}catch(error){return {name:error.name,code:error.code}}})));`)
  assert.equal(result.length, 14)
  assert.ok(result.every(error => error.code?.startsWith('ERR_INVALID_ARG_')))
})

test('TypeScript source URLs preserve transformed text and real error-stack filenames', t => {
  const result = compare(t, String.raw`const code=strip('const value: number = 42;\nthrow new Error(String(value));',{sourceUrl:'chosen-雪.ts'});let failure;try{Function(code)()}catch(error){failure={message:error.message,file:error.stack.includes('chosen-雪.ts')}}console.log(JSON.stringify({code,failure}));`)
  assert.deepEqual(result.failure, { message:'42', file:true })
  assert.ok(result.code.endsWith('\n\n//# sourceURL=chosen-雪.ts'))
})

test('TypeScript parser failures preserve getter exceptions and permit subsequent valid calls', t => {
  const result = compare(t, String.raw`const marker=new Error('option getter');let same=false;try{strip('',{get mode(){throw marker}})}catch(error){same=error===marker}const values=[];for(let i=0;i<8;i++){try{strip('const n: = 1')}catch(error){values.push(error.code)}values.push(Function(strip('const n: number = 42;')+';return n;')())}console.log(JSON.stringify({same,values}));`)
  assert.equal(result.same, true)
  assert.equal(result.values.filter(value => value === 42).length, 8)
})

test('TypeScript parser handles repeated large inputs with genuine WebAssembly memory growth', t => {
  const result = compare(t, String.raw`const source=Array.from({length:3000},(_,n)=>'const value'+n+': {n:number} = {n:'+n+'};').join('\n')+'\nreturn value2999.n;';const outcomes=[];for(let round=0;round<3;round++){const stripped=strip('function run(){\n'+source+'\n}');outcomes.push(Function(stripped+';return run();')())}console.log(JSON.stringify(outcomes));`)
  assert.deepEqual(result, [2999,2999,2999])
})

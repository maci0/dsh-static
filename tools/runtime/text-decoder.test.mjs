import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const binary = new URL('./.build/probe', import.meta.url).pathname
const labelEntries = [...readFileSync(new URL('./vendor/scriptc/src/scr_text_decoder_labels.h', import.meta.url), 'utf8')
  .matchAll(/\{"([^"]+)", (-?\d+)\}/g)]
  .map(match => ({label:match[1], kind:Number(match[2])}))
const labels = labelEntries.map(entry => entry.label)
const singleByteLabels = labelEntries.filter(entry => entry.kind >= 0 && entry.kind < 28 || entry.kind === 36).map(entry => entry.label)

function compare(source) {
  const options = { encoding: 'utf8', timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }
  const expected = spawnSync(process.execPath, ['-e', `Function(${JSON.stringify(source)})()`], options)
  const actual = spawnSync(binary, ['evaluate', source], options)
  assert.equal(expected.error, undefined)
  assert.equal(expected.status, 0, expected.stderr)
  assert.equal(actual.error, undefined)
  assert.equal(actual.status, 0, actual.stderr)
  const wanted = JSON.parse(expected.stdout)
  const received = JSON.parse(actual.stdout.split('\n')[0])
  assert.equal(received.length, wanted.length)
  for (let index = 0; index < wanted.length; index++) assert.deepEqual(received[index], wanted[index], `decoder case ${index}`)
}

test('single-byte encodings and aliases match Node for every byte, options, and streaming chunks', () => {
  compare(`const results = [];
    const bytes = Uint8Array.from({length: 256}, (_, index) => index);
    const capture = fn => { try { return fn(); } catch (error) { return {name: error.name, code: error.code}; } };
    for (const label of ${JSON.stringify(singleByteLabels)}) {
      const encoding = new TextDecoder(label).encoding;
      for (const fatal of [false, true]) for (const ignoreBOM of [false, true]) {
        for (const chunk of [1, 17, 256]) {
          const decoder = new TextDecoder(label, {fatal, ignoreBOM});
          const parts = capture(() => {
            const out = [];
            for (let at = 0; at < bytes.length; at += chunk) out.push(decoder.decode(bytes.subarray(at, at + chunk), {stream: true}));
            out.push(decoder.decode());
            return out;
          });
          results.push([label, fatal, ignoreBOM, chunk, encoding, decoder.fatal, decoder.ignoreBOM, parts]);
        }
      }
    }
    console.log(JSON.stringify(results));`)
})

test('UTF decoders preserve byte and surrogate boundaries, BOMs, fatal errors, and reset state', () => {
  compare(`const results = [];
    const samples = [[],[255],[255,254],[254,255],[255,254,65,0],[254,255,0,65],
      [0,216],[0,220],[0,216,0],[0,216,65,0],[0,216,0,220],[0,216,0,216,0,220],
      [239,187,191,65],[226,130,172],[237,160,128],[240,159,152,128],[240,144],[224,128],[194,65]];
    let seed = 127;
    for (let index = 0; index < 32; index++) {
      const sample = [];
      for (let byte = 0; byte < 8; byte++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; sample.push(seed >>> 24); }
      samples.push(sample);
    }
    const capture = fn => { try { return fn(); } catch (error) { return {name: error.name, code: error.code}; } };
    for (const label of ['utf-8','utf-16le','utf-16be']) for (const fatal of [false,true]) for (const ignoreBOM of [false,true]) {
      for (const bytes of samples) for (let cut = 0; cut <= bytes.length; cut++) {
        const decoder = new TextDecoder(label, {fatal, ignoreBOM});
        const value = capture(() => [decoder.decode(new Uint8Array(bytes.slice(0,cut)), {stream:true}), decoder.decode(new Uint8Array(bytes.slice(cut)), {stream:true}), decoder.decode()]);
        const after = capture(() => decoder.decode(new Uint8Array([65,0])));
        results.push([label, fatal, ignoreBOM, bytes, cut, value, after]);
      }
    }
    console.log(JSON.stringify(results));`)
})

test('decoder label conversion and BufferSource views follow Node', () => {
  compare(`const results = [];
    const capture = fn => { try { return fn(); } catch (error) { return {name:error.name, code:error.code}; } };
    for (const label of ${JSON.stringify(labels)}) results.push([label, new TextDecoder(label).encoding]);
    for (const label of ['', '\\tAsCiI\\f', '\\r UTF-16be\\n', '\\u00a0utf8', 'utf8\\u00a0', '\\ufeffutf8', '\\u212Aoi8-r', 'utf-8\\0junk', null, undefined, 42, {}, Symbol('x')]) {
      results.push(capture(() => new TextDecoder(label).encoding));
    }
    const backing = new Uint8Array([0,65,66,0]).buffer;
    for (const source of [backing, new Uint8Array(backing,1,2), new DataView(backing,1,2), undefined, null, {}, 'AB', 42]) {
      results.push(capture(() => new TextDecoder('ascii').decode(source)));
    }
    console.log(JSON.stringify(results));`)
})


test('multibyte decoders match Node across aliases, malformed input, streaming state, and fatal recovery', () => {
  compare(`const results = [];
    const capture = fn => { try { return fn(); } catch (error) { return {name:error.name, code:error.code}; } };
    const names = ['gbk','gb18030','big5','euc-jp','iso-2022-jp','shift_jis','euc-kr'];
    const samples = [[],[65],[128],[255],[129],[129,48,129,48],[144,48,129,48],
      [164,164],[164,64],[130,160],[143,162,175],[142,166],[161,161],
      [27,36,66,36,34,27,40,66,65],[27],[27,36],[27,36,66,36],
      [27,36,66,36,34,27,40,74,92],[27,40,73,38],[239,187,191]];
    let seed = 7919;
    for (let index = 0; index < 24; index++) {
      const sample = [];
      for (let byte = 0; byte < 8; byte++) { seed = (Math.imul(seed,1664525)+1013904223)>>>0; sample.push(seed>>>24); }
      samples.push(sample);
    }
    for (const label of ${JSON.stringify(labels)}) {
      const encoding = new TextDecoder(label).encoding;
      if (!names.includes(encoding)) continue;
      results.push([label,encoding,capture(() => new TextDecoder(label).decode(Uint8Array.from({length:256},(_,i)=>i)))]);
    }
    for (const label of names) for (const fatal of [false,true]) for (const ignoreBOM of [false,true]) {
      for (const bytes of samples) for (let cut = 0; cut <= bytes.length; cut++) {
        const decoder = new TextDecoder(label,{fatal,ignoreBOM});
        const value = capture(() => [decoder.decode(new Uint8Array(bytes.slice(0,cut)),{stream:true}),decoder.decode(new Uint8Array(bytes.slice(cut)),{stream:true}),decoder.decode()]);
        const after = capture(() => decoder.decode(new Uint8Array([65,66])));
        const reset = capture(() => decoder.decode(new Uint8Array([67,68])));
        results.push([label,fatal,ignoreBOM,bytes,cut,value,after,reset]);
      }
    }
    console.log(JSON.stringify(results));`)
})


test('decoder options and BOM state after fatal streaming errors match Node', () => {
  compare(`const results = [];
    const capture = fn => { try { return fn(); } catch (error) { return {name:error.name, code:error.code}; } };
    for (const options of [undefined,null,{},[],()=>{},false,0,'',Symbol('x')]) {
      results.push(capture(() => new TextDecoder('utf-8',options).encoding));
      results.push(capture(() => new TextDecoder('utf-8').decode(new Uint8Array([65]),options)));
      results.push(capture(() => new TextDecoder('bad-label',options).encoding));
    }
    const bytes = [[],[65],[239,187,191],[255],[224,128],[240,144],[194,65]];
    for (const first of bytes) for (const second of bytes) {
      const decoder = new TextDecoder('utf-8',{fatal:true});
      results.push([first,second,...[first,second,[239,187,191,65]].map(value => capture(() => decoder.decode(new Uint8Array(value),{stream:true}))),capture(() => decoder.decode())]);
    }
    console.log(JSON.stringify(results));`)
})

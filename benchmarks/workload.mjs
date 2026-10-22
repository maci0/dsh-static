import assert from 'node:assert/strict'

const workload = process.argv[2]
let result
if (workload === 'json') {
  const value = Array.from({length: 4096}, (_, id) => ({id, name: `row ${id}`, values: [id, id + 1, null, true]}))
  const text = JSON.stringify(value)
  let sum = 0
  for (let iteration = 0; iteration < 12; iteration++) {
    const copy = JSON.parse(text)
    assert.equal(JSON.stringify(copy), text)
    sum += copy[4095].id
  }
  result = {bytes: text.length, sum}
} else if (workload === 'gzip') {
  const {gzipSync, gunzipSync} = await import('node:zlib')
  const input = Buffer.alloc(256 * 1024)
  for (let index = 0; index < input.length; index++) input[index] = (index * 31 + (index >> 8)) & 255
  let sum = 0
  for (let iteration = 0; iteration < 16; iteration++) {
    const compressed = gzipSync(input, {level: 6})
    assert.deepEqual(gunzipSync(compressed), input)
    sum += compressed.length
  }
  result = {bytes: input.length, sum}
} else if (workload === 'sqlite') {
  const {DatabaseSync} = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE rows(id INTEGER PRIMARY KEY, value TEXT); BEGIN')
    const insert = db.prepare('INSERT INTO rows VALUES (?, ?)')
    for (let id = 0; id < 1500; id++) insert.run(id, `row ${id}`)
    db.exec('COMMIT')
    const row = db.prepare('SELECT count(*) AS count, sum(id) AS sum FROM rows').get()
    assert.equal(row.count, 1500)
    assert.equal(row.sum, 1124250)
    result = {count: row.count, sum: row.sum}
  } finally { db.close() }
} else if (workload === 'message-ports') {
  const {MessageChannel} = await import('node:worker_threads')
  const {port1, port2} = new MessageChannel()
  const done = Promise.withResolvers()
  let count = 0, sum = 0
  port2.on('message', value => port2.postMessage(value, [value.bytes.buffer]))
  port1.on('message', value => {
    sum += value.bytes[0]
    if (++count === 1000) {
      port1.close(); port2.close(); done.resolve()
    } else send()
  })
  function send() {
    const bytes = new Uint8Array(256)
    bytes[0] = count & 255
    port1.postMessage({bytes}, [bytes.buffer])
    assert.equal(bytes.byteLength, 0)
  }
  send()
  await done.promise
  assert.equal(sum, 124716)
  result = {count, sum}
} else if (workload === 'intl') {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
  let sum = 0
  for (let index = 0; index < 5000; index++) {
    const text = formatter.format(1700000000000 + index * 60000)
    for (let offset = 0; offset < text.length; offset++) sum += text.charCodeAt(offset)
  }
  result = {count: 5000, sum}
} else if (workload === 'typescript') {
  const {stripTypeScriptTypes} = await import('node:module')
  const source = 'interface Row { id: number; name: string }\n' + Array.from({length: 500}, (_, id) => `const row${id}: Row = {id:${id},name:"row ${id}"};`).join('\n')
  let bytes = 0
  for (let iteration = 0; iteration < 8; iteration++) {
    const stripped = stripTypeScriptTypes(source)
    assert.ok(!stripped.includes('interface Row'))
    bytes += stripped.length
  }
  result = {count: 8, bytes}
} else throw new Error(`Unknown benchmark: ${workload}`)
console.log(JSON.stringify(result))

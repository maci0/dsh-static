import { setTimeout as delay } from 'node:timers/promises'
import { MessageChannel, MessagePort, receiveMessageOnPort } from 'node:worker_threads'

export async function run(id, transport) {
  const previous = id === 1 ? 4 : id - 1
  const local = new MessageChannel()
  local.port1.postMessage({id})
  const localId = receiveMessageOnPort(local.port2).message.id
  local.port1.close()
  local.port2.close()
  if (localId !== id) throw new Error('public port crossed a runtime owner')
  const done = Promise.withResolvers()
  const received = []
  const shared = new Int32Array(new SharedArrayBuffer(4))
  let timerRan = false
  setTimeout(() => { timerRan = true }, 0)
  transport.listen(async message => {
    try {
      await delay(1)
      if (message.origin !== previous || message.sequence !== received.length) throw new Error('native port FIFO/origin')
      if (message.self !== message || message.object !== message.alias || message.map.get(message.object) !== message.alias) throw new Error('native port graph')
      if (message.view.buffer !== message.shared || message.bytes[0] !== previous || message.bytes[1] !== message.sequence) throw new Error('native port backing store')
      Atomics.add(message.view, 0, 1)
      received.push(message.sequence)
      if (received.length === 16) {
        transport.close()
        done.resolve({id, pid:process.pid, from:previous, count:received.length, order:received, sharedUpdates:Atomics.load(message.view, 0), timerRan, localId})
      }
    } catch (error) {
      transport.close()
      done.reject(error)
    }
  })
  for (let sequence = 0; sequence < 16; sequence++) {
    const object = {id}
    const message = {origin:id, sequence, object, alias:object, map:new Map([[object, object]]), view:shared, shared:shared.buffer, bytes:new Uint8Array([id, sequence])}
    message.self = message
    transport.send(message)
  }
  transport.end()
  return done.promise
}

export async function runPublic(id, {incoming, outgoing}) {
  const rpc = await import('../../../deepseek-harness/packages/experimental/browser-use-stagehand-native/lib/types/worker-rpc.js')
  const previous = id === 1 ? 4 : id - 1
  const next = id === 4 ? 1 : id + 1
  const received = [], buffers = [], replies = []
  const done = Promise.withResolvers()
  const shared = new Int32Array(new SharedArrayBuffer(4))
  let completed = 0
  incoming.onmessage = async event => {
    try {
      const message = event.data, port = message.reply
      if (message.kind === 'rpc') {
        message.port.on('message', raw => {
          if (raw.method === 'malformed') { raw.reply.postMessage({ok:true,unexpected:true});raw.reply.close();return }
          rpc.answer(raw, async (method, args) => {
            if (method === 'fail') throw new Error('expected transferred RPC failure')
            if (method === 'wait') { await delay(25); return 'late' }
            return args.value * 2
          }).catch(done.reject)
        })
        return
      }
      if (message.origin !== previous || message.sequence !== received.length) throw new Error('public transferred port FIFO/origin')
      if (!(port instanceof MessagePort) || port !== message.alias || message.map.get(port) !== port || event.ports[0] !== port || event.ports.length !== 2) throw new Error('public transferred port identity')
      if (message.self !== message || message.bytes.buffer !== message.buffer || message.bytes[0] !== message.sequence || message.view.buffer !== message.shared) throw new Error('public transfer graph')
      if (receiveMessageOnPort(port).message !== message.sequence || port.hasRef()) throw new Error('transferred port queue/ref')
      received.push(message.sequence)
      await delay(1)
      Atomics.add(message.view, 0, 1)
      port.postMessage({origin:id, sequence:message.sequence})
      port.close()
      event.ports[1].close()
      if (++completed === 16) { incoming.close(); done.resolve() }
    } catch (error) { incoming.close(); done.reject(error) }
  }
  const rpcChannel = new MessageChannel()
  outgoing.postMessage({kind:'rpc',port:rpcChannel.port2}, [rpcChannel.port2])
  for (let sequence = 0; sequence < 16; sequence++) {
    const reply = new MessageChannel(), extra = new MessageChannel()
    const buffer = new ArrayBuffer(8), bytes = new Uint8Array(buffer)
    bytes[0] = sequence
    buffers.push(buffer)
    replies.push(new Promise((resolve, reject) => {
      let delivered = false
      reply.port1.once('message', value => {
        delivered = true
        reply.port1.close()
        if (value.origin !== next || value.sequence !== sequence) reject(new Error('transferred port reply'))
        else resolve(value.sequence)
      })
      reply.port1.once('messageerror', reject)
      reply.port1.once('close', () => { if (!delivered) reject(new Error('reply closed before queued message')) })
    }))
    reply.port1.postMessage(sequence)
    const message = {origin:id, sequence, reply:reply.port2, alias:reply.port2, map:new Map([[reply.port2, reply.port2]]), buffer, bytes, view:shared, shared:shared.buffer}
    message.self = message
    outgoing.postMessage(message, [reply.port2, buffer, extra.port2])
    extra.port1.close()
  }
  outgoing.close()
  const responses = await Promise.all(replies)
  const rpcValue = await rpc.request(rpcChannel.port1, 'double', {value:id})
  let rpcFailure, rpcMalformed, rpcAborted
  try { await rpc.request(rpcChannel.port1, 'fail') } catch (error) { rpcFailure = error.message }
  try { await rpc.request(rpcChannel.port1, 'malformed') } catch (error) { rpcMalformed = error.name }
  const controller = new AbortController()
  const pending = rpc.request(rpcChannel.port1, 'wait', undefined, controller.signal)
  setTimeout(() => controller.abort(new Error('expected transferred RPC cancellation')), 1)
  try { await pending } catch (error) { rpcAborted = error.message }
  rpcChannel.port1.close()
  await done.promise
  return {id, pid:process.pid, from:previous, count:received.length, order:received, responses, sharedUpdates:Atomics.load(shared, 0), detached:buffers.every(buffer => buffer.byteLength === 0), rpcValue, rpcFailure, rpcMalformed, rpcAborted}
}

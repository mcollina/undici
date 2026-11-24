'use strict'

const assert = require('node:assert')
const { test, after } = require('node:test')
const { createServer } = require('node:net')
const { once } = require('node:events')

const { Client } = require('..')

// Some requests are queued on an h2 session without opening a stream: the peer
// advertised SETTINGS_MAX_CONCURRENT_STREAMS = 0, or an extended CONNECT is
// waiting for the peer's SETTINGS. No stream timeout or GOAWAY refusal budget
// covers them. If the peer then sends GOAWAY or closes the connection, the
// client reconnects at once and the peer can repeat this forever: the request
// never settles and the reconnect loop pins a CPU core.
//
// These tests drive the connection at the frame level, because Node's http2
// server cannot be made to send GOAWAY(lastStreamID = 0) before any stream.

const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n')

function frame (type, flags, streamId, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(9)
  head.writeUIntBE(payload.length, 0, 3)
  head[3] = type
  head[4] = flags
  head.writeUInt32BE(streamId >>> 0, 5)
  return Buffer.concat([head, payload])
}

// SETTINGS_MAX_CONCURRENT_STREAMS (0x3) = 0
const SETTINGS_NO_STREAMS = frame(4, 0, 0, Buffer.from([0, 3, 0, 0, 0, 0]))

function goaway (lastStreamId, errorCode) {
  const payload = Buffer.alloc(8)
  payload.writeUInt32BE(lastStreamId >>> 0, 0)
  payload.writeUInt32BE(errorCode >>> 0, 4)
  return frame(7, 0, 0, payload)
}

// onPreface(socket, connectionNumber, rest) runs once the client preface
// arrives, with the bytes that followed it.
async function h2cServer (onPreface) {
  let connections = 0
  const sockets = new Set()

  const server = createServer((socket) => {
    const n = ++connections
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})

    let buf = Buffer.alloc(0)
    socket.on('data', function onData (chunk) {
      buf = Buffer.concat([buf, chunk])
      if (buf.length < PREFACE.length) return
      socket.off('data', onData)
      onPreface(socket, n, buf.subarray(PREFACE.length))
    })
  })

  await once(server.listen(0, '127.0.0.1'), 'listening')
  server.connections = () => connections
  server.shutdown = () => {
    for (const socket of sockets) socket.destroy()
    server.close()
  }
  return server
}

// A spinning h2 client can leave the event loop without a ref'd handle.
function holdEventLoop () {
  const timer = setInterval(() => {}, 1000)
  return () => clearInterval(timer)
}

async function assertBounded (onPreface, dispatch) {
  const release = holdEventLoop()
  const server = await h2cServer(onPreface)
  const client = new Client(`http://127.0.0.1:${server.address().port}`, {
    allowH2: true,
    useH2c: true,
    headersTimeout: 10_000,
    bodyTimeout: 10_000
  })
  after(async () => {
    await client.destroy().catch(() => {})
    server.shutdown()
    release()
  })

  const pending = dispatch(client).then(() => null, (err) => err)

  let timer
  const err = await Promise.race([
    pending,
    new Promise((resolve) => { timer = setTimeout(resolve, 2000, 'stuck') })
  ]).finally(() => clearTimeout(timer))

  const connections = server.connections()
  await client.destroy().catch(() => {})

  // The request must settle long before headersTimeout, with an error, after
  // the first attempt plus at most one replay (RFC 9113 section 8.7).
  assert.notStrictEqual(err, 'stuck', `the request never settled (${connections} connections)`)
  assert.ok(err instanceof Error, 'the request must fail')
  assert.ok(connections <= 3, `reconnected ${connections} times`)
}

function get (client) {
  return client.request({ path: '/', method: 'GET' }).then((res) => res.body.dump())
}

test('SETTINGS_MAX_CONCURRENT_STREAMS = 0 then GOAWAY(lastStreamID = 0) must not reconnect without bound', async () => {
  // ENHANCE_YOUR_CALM, as in the report, and NO_ERROR.
  for (const code of [11, 0]) {
    await assertBounded((socket) => {
      socket.write(SETTINGS_NO_STREAMS)
      socket.write(goaway(0, code))
    }, get)
  }
})

test('a peer that allows no streams and closes the connection must not cause unbounded reconnects', async () => {
  // The first connection leaves the client believing that no streams are
  // allowed. Every later connection is closed before it can raise the limit.
  await assertBounded((socket, n) => {
    socket.write(SETTINGS_NO_STREAMS)
    if (n === 1) {
      socket.write(goaway(0, 0))
    } else {
      socket.end()
    }
  }, get)
})

test('an extended CONNECT waiting for SETTINGS must not reconnect without bound when the peer closes', async () => {
  await assertBounded((socket) => socket.end(), (client) => client.connect({ path: '/' }))
  await assertBounded((socket) => socket.end(), (client) => client.upgrade({ path: '/', protocol: 'websocket' }))
})

test('a request held by SETTINGS_MAX_CONCURRENT_STREAMS = 0 is still replayed once', async () => {
  // A draining peer that hands over to a healthy connection must not fail the
  // held request: the GOAWAY only uses up its single replay.
  const release = holdEventLoop()
  const server = await h2cServer((socket, n, rest) => {
    // The first connection serves one request, then allows no more streams
    // and drains. The second one is healthy.
    socket.write(n === 1 ? SETTINGS_NO_STREAMS : frame(4, 0, 0))

    let buf = Buffer.alloc(0)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 9) {
        const length = buf.readUIntBE(0, 3)
        if (buf.length < 9 + length) break
        const type = buf[3]
        const streamId = buf.readUInt32BE(5) & 0x7fffffff
        buf = buf.subarray(9 + length)
        if (type === 1) {
          // HEADERS :status 200 (HPACK static index 8), END_STREAM | END_HEADERS
          socket.write(frame(1, 0x5, streamId, Buffer.from([0x88])))
          if (n === 1) setTimeout(() => socket.write(goaway(streamId, 0)), 100).unref()
        }
      }
    }
    socket.on('data', onData)
    onData(rest)
  })
  const client = new Client(`http://127.0.0.1:${server.address().port}`, {
    allowH2: true,
    useH2c: true
  })
  after(async () => {
    await client.destroy().catch(() => {})
    server.shutdown()
    release()
  })

  const request = () => client.request({ path: '/', method: 'GET' })
    .then((res) => res.body.dump().then(() => res.statusCode))

  // Opened before the first connection's SETTINGS arrive.
  assert.strictEqual(await request(), 200)
  // Held: the first connection now allows no streams, then goes away.
  assert.strictEqual(await request(), 200)
  assert.strictEqual(server.connections(), 2)
})

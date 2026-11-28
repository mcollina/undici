'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { createSecureServer } = require('node:http2')
const { Readable, Writable } = require('node:stream')
const pem = require('@metcoder95/https-pem')

const { Client } = require('..')

function trackUncaught (t) {
  const errors = []
  const onUncaught = (err) => { errors.push(err) }
  process.on('uncaughtException', onUncaught)
  t.after(() => process.removeListener('uncaughtException', onUncaught))
  return errors
}

async function setup (t, protocol, onRequest) {
  let server
  let client

  if (protocol === 'h2') {
    server = createSecureServer(await pem.generate({ opts: { keySize: 2048 } }))
    server.on('stream', (stream) => {
      // A client-side reset surfaces here as ECONNRESET; without a listener it
      // would leak into the next test as an uncaught exception.
      stream.on('error', () => {})
      onRequest({
        writeHead: (status) => stream.respond({ ':status': status }),
        write: (chunk) => stream.write(chunk),
        readBody: () => stream.resume(),
        end: (chunk) => stream.end(chunk)
      })
    })
  } else {
    server = createServer((req, res) => onRequest({
      writeHead: (status) => res.writeHead(status),
      write: (chunk) => res.write(chunk),
      readBody: () => req.resume(),
      end: (chunk) => res.end(chunk)
    }))
  }

  server.listen(0)
  await once(server, 'listening')
  t.after(() => server.close())

  if (protocol === 'h2') {
    client = new Client(`https://localhost:${server.address().port}`, {
      allowH2: true,
      connect: { rejectUnauthorized: false }
    })
  } else {
    client = new Client(`http://localhost:${server.address().port}`)
  }
  t.after(() => client.destroy())

  return client
}

for (const protocol of ['h1', 'h2']) {
  test(`stream() invokes the callback once when the request body errors after the response started (${protocol})`, async (t) => {
    const uncaught = trackUncaught(t)

    const client = await setup(t, protocol, (res) => {
      res.writeHead(200)
      res.write('partial')
    })

    const uploadError = new Error('upload source failed')
    let sentFirstChunk = false
    // Sends one chunk, then stays pending until it is destroyed.
    const body = new Readable({
      read () {
        if (!sentFirstChunk) {
          sentFirstChunk = true
          this.push(Buffer.alloc(1024, 'a'))
        }
      }
    })

    let writable
    let calls = 0
    const { promise: callbackCalled, resolve } = Promise.withResolvers()

    client.stream({ path: '/', method: 'POST', body }, ({ statusCode }) => {
      assert.strictEqual(statusCode, 200)
      writable = new Writable({
        write (chunk, encoding, callback) {
          // The response has started: the application's upload source now fails.
          body.destroy(uploadError)
          callback()
        }
      })
      return writable
    }, (err) => {
      calls++
      assert.strictEqual(err, uploadError)
      resolve()
    })

    await callbackCalled
    if (!writable.closed) {
      await once(writable, 'close')
    }
    await new Promise((resolve) => setImmediate(resolve))

    assert.deepStrictEqual(uncaught, [])
    assert.strictEqual(calls, 1)
  })

  test(`stream() with a Readable request body completes normally (${protocol})`, async (t) => {
    const uncaught = trackUncaught(t)

    const client = await setup(t, protocol, (res) => {
      res.readBody()
      res.writeHead(200)
      res.end('hello')
    })

    const chunks = []
    let calls = 0
    const { promise: callbackCalled, resolve } = Promise.withResolvers()

    client.stream({ path: '/', method: 'POST', body: Readable.from([Buffer.from('payload')]) }, ({ statusCode }) => {
      assert.strictEqual(statusCode, 200)
      return new Writable({
        write (chunk, encoding, callback) {
          chunks.push(chunk)
          callback()
        }
      })
    }, (err) => {
      calls++
      assert.ifError(err)
      resolve()
    })

    await callbackCalled
    await client.close()

    assert.strictEqual(Buffer.concat(chunks).toString(), 'hello')
    assert.deepStrictEqual(uncaught, [])
    assert.strictEqual(calls, 1)
  })
}

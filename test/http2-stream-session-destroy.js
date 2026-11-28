'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')
const { createSecureServer } = require('node:http2')
const { Readable, Writable } = require('node:stream')
const pem = require('@metcoder95/https-pem')

const { Client } = require('..')

test('stream() survives an h2 session destroy after a partial response while the Readable body is still uploading', async (t) => {
  const uncaught = []
  const onUncaught = (err) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  t.after(() => process.removeListener('uncaughtException', onUncaught))

  const server = createSecureServer(await pem.generate({ opts: { keySize: 2048 } }))
  server.on('stream', (stream) => {
    // Never read the request body: send headers and a few bytes, then kill the session.
    stream.respond({ ':status': 200 })
    stream.write('partial', () => {
      stream.session.destroy()
    })
  })

  server.listen(0)
  await once(server, 'listening')
  t.after(() => server.close())

  const client = new Client(`https://localhost:${server.address().port}`, {
    allowH2: true,
    connect: { rejectUnauthorized: false }
  })
  t.after(() => client.destroy())

  const total = 1024 * 1024
  let sent = 0
  const body = new Readable({
    read () {
      if (sent >= total) {
        this.push(null)
        return
      }
      sent += 16384
      this.push(Buffer.alloc(16384, 'a'))
    }
  })

  let writable
  let calls = 0
  const { promise: callbackCalled, resolve } = Promise.withResolvers()

  client.stream({ path: '/', method: 'POST', body }, ({ statusCode }) => {
    assert.strictEqual(statusCode, 200)
    writable = new Writable({
      write (chunk, encoding, callback) {
        callback()
      }
    })
    return writable
  }, (err) => {
    calls++
    assert.ok(err instanceof Error)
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

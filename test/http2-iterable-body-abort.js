'use strict'

const assert = require('node:assert')
const { test, after } = require('node:test')
const { createSecureServer } = require('node:http2')

const pem = require('@metcoder95/https-pem')

const { Client } = require('..')

// A peer that advertises a zero initial stream window and never sends a
// response forces the request body to stall on HTTP/2 backpressure
// (h2stream.write() reports false, so writeIterable() awaits a drain that never
// comes). A headersTimeout then aborts the request. writeIterable() must not
// leave the async body iterator running after the abort: if it simply loops,
// write() on the destroyed stream reports backpressure again and the loop
// waits forever on the drain, leaking any resources the body holds (e.g. the
// file descriptors of a FormData part created with fs.openAsBlob()).
//
// This test uses a tracked async-iterable body so it can assert deterministically
// that the iterator's return() is invoked when the request is aborted,
// independent of garbage-collection timing.
test('writeIterable releases the async body iterator when the request is aborted', async () => {
  const server = createSecureServer(await pem.generate({ opts: { keySize: 2048 } }), {
    settings: { initialWindowSize: 0, maxConcurrentStreams: 8 }
  })

  server.on('stream', () => {
    // Deliberately never respond and never grant any stream-window credit.
  })

  after(() => server.close())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `https://127.0.0.1:${server.address().port}`

  const client = new Client(origin, {
    allowH2: true,
    connect: { rejectUnauthorized: false },
    headersTimeout: 100,
    bodyTimeout: 0
  })
  after(() => client.destroy())

  let returned = false
  const body = {}
  body[Symbol.asyncIterator] = function () {
    let i = 0
    return {
      next: async () => {
        if (i < 100) {
          i++
          return { value: Buffer.alloc(65536), done: false }
        }
        return { value: undefined, done: true }
      },
      return: async () => {
        returned = true
        return { value: undefined, done: true }
      }
    }
  }

  await assert.rejects(
    client.request({
      method: 'POST',
      path: '/upload',
      headersTimeout: 100,
      body
    }),
    (err) => err.code === 'UND_ERR_HEADERS_TIMEOUT',
    'the upload must time out because the peer never grants window credit'
  )

  // The abort must run to completion and release the iterator.
  await new Promise(resolve => setImmediate(resolve))

  assert.strictEqual(returned, true, 'writeIterable must return the body iterator on abort')
})

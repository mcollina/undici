'use strict'

const { test } = require('node:test')
const http = require('node:http')
const { once, getEventListeners } = require('node:events')
const { fetch, Request } = require('../..')
const { closeServerAsPromise } = require('../utils/node-http')

async function startServer (t) {
  const server = http.createServer({ joinDuplicateHeaders: true }, (req, res) => {
    res.end('hello')
  })
  t.after(closeServerAsPromise(server))
  await once(server.listen(0), 'listening')
  return `http://localhost:${server.address().port}`
}

// https://github.com/nodejs/undici/issues/5285
test('fetch removes the source abort listener when the request fails', async (t) => {
  // Grab a port that nothing listens on.
  const closed = http.createServer()
  await once(closed.listen(0), 'listening')
  const { port } = closed.address()
  await new Promise((resolve) => closed.close(resolve))

  const { signal } = new AbortController()
  await t.assert.rejects(fetch(`http://localhost:${port}`, { signal }), TypeError)

  t.assert.strictEqual(getEventListeners(signal, 'abort').length, 0)
})

test('fetch(request) removes its listener from the input request signal', async (t) => {
  const url = await startServer(t)
  const controller = new AbortController()
  const request = new Request(url, { signal: controller.signal })

  for (let i = 0; i < 20; i++) {
    const res = await fetch(request)
    await res.text()
  }

  // End-of-body cleanup for the last fetch runs on the next macrotask.
  await new Promise(setImmediate)

  // The caller-owned request still follows the caller's signal...
  t.assert.strictEqual(getEventListeners(controller.signal, 'abort').length, 1)
  // ...but no fetch-internal request copy follows the request's signal anymore.
  t.assert.strictEqual(getEventListeners(request.signal, 'abort').length, 0)
})

test('fetch(request) still aborts when the source signal aborts before request.signal is read', async (t) => {
  const url = await startServer(t)
  const controller = new AbortController()
  const request = new Request(url, { signal: controller.signal })
  const reason = new Error('aborted before read')
  controller.abort(reason)

  await t.assert.rejects(fetch(request), reason)
})

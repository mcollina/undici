'use strict'

const assert = require('node:assert/strict')
const { test, beforeEach } = require('node:test')
const { once } = require('node:events')
const net = require('node:net')
const { Client, Pool, errors } = require('..')
const { tick, reset } = require('../lib/util/timers')

beforeEach(reset)

async function createInterimServer (t, createDispatcher) {
  let requests = 0
  let firstSocket
  const server = net.createServer(socket => {
    firstSocket ??= socket
    socket.once('data', () => {
      if (++requests === 1) {
        socket.write('HTTP/1.1 102 Processing\r\n\r\n')
      } else {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK')
      }
    })
  })
  server.listen(0)
  await once(server, 'listening')
  const dispatcher = createDispatcher(`http://localhost:${server.address().port}`)
  t.after(async () => {
    await dispatcher.destroy()
    await new Promise(resolve => server.close(resolve))
  })
  return { dispatcher, getFirstSocket: () => firstSocket, getRequests: () => requests }
}

function sendInterimResponses (socket, onSecond) {
  const infos = []
  return {
    infos,
    onInfo ({ statusCode }) {
      infos.push(statusCode)
      if (statusCode === 102) {
        tick(600)
        setImmediate(() => socket.write('HTTP/1.1 103 Early Hints\r\n\r\n'))
      } else {
        tick(650)
        setImmediate(onSecond)
      }
    }
  }
}

test('informational responses do not extend the headers timeout', async t => {
  const { dispatcher: client, getFirstSocket } = await createInterimServer(t, origin => new Client(origin, { headersTimeout: 1200 }))

  let observedSecond
  const second = new Promise(resolve => { observedSecond = resolve })
  const infos = sendInterimResponses({
    write (chunk) { getFirstSocket().write(chunk) }
  }, observedSecond)
  const result = client.request({ path: '/', method: 'GET', onInfo: infos.onInfo }).then(
    () => null,
    err => err
  )

  await second
  await new Promise(resolve => setImmediate(resolve))
  const error = await Promise.race([result, Promise.resolve(null)])
  assert.deepEqual(infos.infos, [102, 103])
  assert.ok(error instanceof errors.HeadersTimeoutError)
})

test('a timed-out informational response frees a single-connection pool', async t => {
  let observedSecond
  const secondInfo = new Promise(resolve => { observedSecond = resolve })
  const { dispatcher: pool, getFirstSocket, getRequests } = await createInterimServer(t, origin => new Pool(origin, { connections: 1, headersTimeout: 1200 }))
  const infos = sendInterimResponses({
    write (chunk) { getFirstSocket().write(chunk) }
  }, observedSecond)

  const first = pool.request({ path: '/first', method: 'GET', onInfo: infos.onInfo }).then(
    () => null,
    err => err
  )
  const second = pool.request({ path: '/second', method: 'GET' }).then(async ({ body }) => body.text(), err => err)

  await secondInfo
  await new Promise(resolve => setImmediate(resolve))
  const error = await Promise.race([first, Promise.resolve(null)])
  assert.deepEqual(infos.infos, [102, 103])
  assert.ok(error instanceof errors.HeadersTimeoutError)
  assert.equal(await second, 'OK')
  assert.equal(getRequests(), 2)
})

test('a final response after informational responses completes normally', async t => {
  const server = net.createServer(socket => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 102 Processing\r\n\r\nHTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK')
    })
  })
  server.listen(0)
  await once(server, 'listening')
  const client = new Client(`http://localhost:${server.address().port}`, { headersTimeout: 1200 })
  t.after(async () => {
    await client.destroy()
    await new Promise(resolve => server.close(resolve))
  })

  const infos = []
  const { statusCode, body } = await client.request({
    path: '/',
    method: 'GET',
    onInfo ({ statusCode }) { infos.push(statusCode) }
  })
  assert.deepEqual(infos, [102, 103])
  assert.equal(statusCode, 200)
  assert.equal(await body.text(), 'OK')
})

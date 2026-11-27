'use strict'

const { tspl } = require('@matteo.collina/tspl')
const assert = require('node:assert')
const { test, after } = require('node:test')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { spawnSync } = require('node:child_process')

const { Client, interceptors } = require('../..')
const { retry, redirect, dns } = interceptors

test('Should handle informational responses', async t => {
  t = tspl(t, { plan: 4 })

  const server = createServer({ joinDuplicateHeaders: true }, (_req, res) => {
    res.writeEarlyHints({ link: '</style.css>; rel=preload; as=style' })
    res.end('hello world!')
  })
  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const infos = []
  const response = await client.request({
    method: 'GET',
    path: '/',
    onInfo: info => infos.push(info)
  })

  t.strictEqual(response.statusCode, 200)
  t.strictEqual(await response.body.text(), 'hello world!')
  t.strictEqual(infos.length, 1)
  t.deepStrictEqual(infos[0], {
    statusCode: 103,
    headers: { link: '</style.css>; rel=preload; as=style' }
  })
})

test('Should retry status code', async t => {
  t = tspl(t, { plan: 4 })

  let counter = 0
  const server = createServer({ joinDuplicateHeaders: true })
  const retryOptions = {
    retry: (err, { state, opts }, done) => {
      counter++

      if (err.statusCode === 500 || err.message.includes('other side closed')) {
        setTimeout(done, 500)
        return
      }

      return done(err)
    }
  }
  const requestOptions = {
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  }

  server.on('request', (req, res) => {
    switch (counter) {
      case 0:
        req.destroy()
        t.ok(true, 'pass')
        return
      case 1:
        res.writeHead(500)
        res.end('failed')
        t.ok(true, 'pass')
        return
      case 2:
        res.writeHead(200)
        res.end('hello world!')
        return
      default:
        t.fail()
    }
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry(retryOptions))

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)

  t.equal(response.statusCode, 200)
  t.equal(await response.body.text(), 'hello world!')
})

test('Should settle retries when the response closes the connection', async t => {
  t = tspl(t, { plan: 2 })

  let requestCount = 0
  const server = createServer({ joinDuplicateHeaders: true }, (_req, res) => {
    requestCount++
    res.statusCode = 500
    res.shouldKeepAlive = false
    res.end('failed')
  })
  server.listen(0)

  await once(server, 'listening')

  const baseClient = new Client(`http://localhost:${server.address().port}`)
  const client = baseClient.compose(retry({
    throwOnError: false,
    maxRetries: 1,
    minTimeout: 10
  }))

  after(async () => {
    await baseClient.close()
    server.close()

    await once(server, 'close')
  })

  const bodies = await Promise.all(Array.from({ length: 10 }, async () => {
    const response = await client.request({ method: 'GET', path: '/' })
    return response.body.text()
  }))

  t.deepStrictEqual(bodies, Array(10).fill('failed'))
  t.strictEqual(requestCount, 20)
})

test('Should retry on error code', async t => {
  t = tspl(t, { plan: 2 })

  let counter = 0
  const retryOptions = {
    retry: (err, _state, done) => {
      if (counter < 5) {
        counter++
        setTimeout(done, 500)
      } else {
        done(err)
      }
    },
    maxRetries: 5
  }
  const requestOptions = {
    origin: 'http://localhost:123',
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  }

  const client = new Client(
    'http://localhost:123'
  ).compose(dns({
    lookup: (_h, _o, cb) => {
      const error = new Error('ENOTFOUND')
      error.code = 'ENOTFOUND'

      cb(error)
    }
  }), retry(retryOptions))

  after(async () => {
    await client.close()
  })

  await t.rejects(client.request(requestOptions), { code: 'ENOTFOUND' })
  t.equal(counter, 5)
})

test('Should use retry-after header for retries', async t => {
  t = tspl(t, { plan: 3 })

  let counter = 0
  const server = createServer({ joinDuplicateHeaders: true })
  let checkpoint
  const dispatchOptions = {
    method: 'PUT',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  }

  server.on('request', (req, res) => {
    switch (counter) {
      case 0:
        res.writeHead(429, {
          'retry-after': 1
        })
        res.end('rate limit')
        checkpoint = Date.now()
        counter++
        return
      case 1:
        res.writeHead(200)
        res.end('hello world!')
        t.ok(Date.now() - checkpoint >= 500)
        counter++
        return
      default:
        t.fail('unexpected request')
    }
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(dispatchOptions)

  t.equal(response.statusCode, 200)
  t.equal(await response.body.text(), 'hello world!')
})

test('Should use retry-after header for retries (date)', async t => {
  t = tspl(t, { plan: 3 })

  let counter = 0
  const server = createServer({ joinDuplicateHeaders: true })
  let checkpoint
  const requestOptions = {
    method: 'PUT',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  }

  server.on('request', (req, res) => {
    switch (counter) {
      case 0:
        checkpoint = Date.now()
        res.writeHead(429, {
          'retry-after': new Date(
            checkpoint + 2000
          ).toUTCString()
        })
        res.end('rate limit')
        counter++
        return
      case 1:
        res.writeHead(200)
        res.end('hello world!')
        t.ok(Date.now() - checkpoint >= 1000)
        counter++
        return
      default:
        t.fail('unexpected request')
    }
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)

  t.equal(response.statusCode, 200)
  t.equal(await response.body.text(), 'hello world!')
})

test('Should retry with defaults', async t => {
  t = tspl(t, { plan: 2 })

  let counter = 0
  const server = createServer({ joinDuplicateHeaders: true })
  const requestOptions = {
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  }

  server.on('request', (req, res) => {
    switch (counter) {
      case 0:
        req.destroy()
        counter++
        return
      case 1:
        res.writeHead(500)
        res.end('failed')
        counter++
        return
      case 2:
        res.writeHead(200)
        res.end('hello world!')
        counter++
        return
      default:
        t.fail()
    }
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)

  t.equal(response.statusCode, 200)
  t.equal(await response.body.text(), 'hello world!')
})

test('Should pass context from other interceptors', async t => {
  t = tspl(t, { plan: 2 })

  const server = createServer({ joinDuplicateHeaders: true })
  const requestOptions = {
    method: 'GET',
    path: '/'
  }

  server.on('request', (req, res) => {
    res.writeHead(200)
    res.end('hello world!')
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(redirect({ maxRedirections: 1 }), retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)

  t.equal(response.statusCode, 200)
  t.deepStrictEqual(response.context, { history: [new URL(requestOptions.path, `http://localhost:${server.address().port}`)] })
})

test('Should handle 206 partial content', async t => {
  t = tspl(t, { plan: 5 })

  let counter = 0

  // Took from: https://github.com/nxtedition/nxt-lib/blob/4b001ebc2f22cf735a398f35ff800dd553fe5933/test/undici/retry.js#L47
  let x = 0
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    if (x === 0) {
      t.ok(true, 'pass')
      res.setHeader('content-length', '6')
      res.setHeader('etag', 'asd')
      res.write('abc')
      setTimeout(() => {
        res.destroy()
      }, 1e2)
    } else if (x === 1) {
      t.deepStrictEqual(req.headers.range, 'bytes=3-5')
      res.setHeader('content-range', 'bytes 3-5/6')
      res.setHeader('etag', 'asd')
      res.statusCode = 206
      res.end('def')
    }
    x++
  })

  const retryOptions = {
    retry: function (err, _, done) {
      counter++

      if (err.code && err.code === 'UND_ERR_DESTROYED') {
        return done(false)
      }

      if (err.statusCode === 206) return done(err)

      setTimeout(done, 800)
    }
  }
  const requestOptions = {
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    },
    retryOptions
  }

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)

  t.equal(response.statusCode, 200)
  t.strictEqual(await response.body.text(), 'abcdef')
  t.strictEqual(counter, 1)
})

test('Should reject initial 206 partial content with mismatched content-length', async t => {
  t = tspl(t, { plan: 3 })

  let x = 0
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    if (x === 0) {
      t.strictEqual(req.headers.range, 'bytes=0-99')
      res.statusCode = 206
      res.setHeader('content-range', 'bytes 0-99/300')
      res.setHeader('content-length', '300')
      res.end('1'.repeat(99))
      res.socket?.destroy()
    } else if (x === 1) {
      res.statusCode = 206
      res.setHeader('content-range', 'bytes 99-99/300')
      res.setHeader('content-length', '1')
      res.end('1')
    }
    x++
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  await t.rejects(async () => {
    const response = await client.request({
      method: 'GET',
      path: '/',
      headers: {
        range: 'bytes=0-99'
      }
    })
    await response.body.text()
  }, {
    name: 'RequestRetryError',
    code: 'UND_ERR_REQ_RETRY',
    message: 'Content-Length mismatch'
  })
  t.strictEqual(x, 1)
})

test('Should forward a multipart/byteranges 206 without content-range', async t => {
  t = tspl(t, { plan: 4 })

  const body = [
    '--THIS_STRING_SEPARATES',
    'content-type: text/plain',
    'content-range: bytes 0-3/25',
    '',
    'abcd',
    '--THIS_STRING_SEPARATES',
    'content-type: text/plain',
    'content-range: bytes 10-14/25',
    '',
    'klmno',
    '--THIS_STRING_SEPARATES--',
    ''
  ].join('\r\n')

  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    t.strictEqual(req.headers.range, 'bytes=0-3,10-14')
    res.statusCode = 206
    res.setHeader('content-type', 'multipart/byteranges; boundary=THIS_STRING_SEPARATES')
    res.end(body)
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry({ maxRetries: 0 }))

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request({
    method: 'GET',
    path: '/',
    headers: {
      range: 'bytes=0-3,10-14'
    }
  })

  t.strictEqual(response.statusCode, 206)
  t.strictEqual(response.headers['content-type'], 'multipart/byteranges; boundary=THIS_STRING_SEPARATES')
  t.strictEqual(await response.body.text(), body)
})

test('Should handle 206 partial content - bad-etag', async t => {
  t = tspl(t, { plan: 5 })

  // Took from: https://github.com/nxtedition/nxt-lib/blob/4b001ebc2f22cf735a398f35ff800dd553fe5933/test/undici/retry.js#L47
  let x = 0
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    if (x === 0) {
      t.ok(true, 'pass')
      res.setHeader('etag', 'asd')
      res.write('abc')
      setTimeout(() => {
        res.destroy()
      }, 1e2)
    } else if (x === 1) {
      t.deepStrictEqual(req.headers.range, 'bytes=3-')
      res.setHeader('content-range', 'bytes 3-5/6')
      res.setHeader('etag', 'erwsd')
      res.statusCode = 206
      res.end('def')
    }
    x++
  })

  const requestOptions = {
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    },
    retryOptions: {
      retry: (err, { state, opts }, done) => {
        if (err.message.includes('other side closed')) {
          setTimeout(done, 100)
          return
        }

        return done(err)
      }
    }
  }

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  try {
    const response = await client.request(requestOptions)
    await response.body.text()
  } catch (error) {
    t.strictEqual(error.name, 'RequestRetryError')
    t.strictEqual(error.code, 'UND_ERR_REQ_RETRY')
    t.strictEqual(error.message, 'ETag mismatch')
  }
})

test('#4970 - Should reject resumed partial content when body exceeds Content-Range', async t => {
  t = tspl(t, { plan: 5 })

  let x = 0
  const injectedResponse = 'HTTP/1.1 302 Found\r\nLocation: http://evil.com\r\nContent-Length: 0\r\n\r\n'
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    if (x === 0) {
      t.ok(true, 'pass')
      res.setHeader('content-length', '5')
      res.setHeader('etag', '123')
      res.write('use')
      setTimeout(() => {
        res.destroy()
      }, 1e2)
    } else if (x === 1) {
      t.deepStrictEqual(req.headers.range, 'bytes=3-4')
      t.deepStrictEqual(req.headers['if-match'], '123')
      res.statusCode = 206
      res.setHeader('etag', '123')
      res.setHeader('content-range', 'bytes 3-4/5')
      res.end(`r1${injectedResponse}`)
    }
    x++
  })

  const requestOptions = {
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    },
    retryOptions: {
      retry: (err, { state, opts }, done) => {
        if (err.message.includes('other side closed')) {
          setTimeout(done, 100)
          return
        }

        return done(err)
      }
    }
  }

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)
  t.strictEqual(response.statusCode, 200)
  await t.rejects(response.body.text(), {
    name: 'RequestRetryError',
    code: 'UND_ERR_REQ_RETRY',
    message: 'Content-Length mismatch'
  })
})

test('#3900615 - Should reject a resumed response that exceeds an error response content-length', async t => {
  t = tspl(t, { plan: 3 })

  let x = 0
  let retries = 0
  const injectedResponse = 'HTTP/1.1 302 Found\r\nLocation: http://evil.com\r\nContent-Length: 0\r\n\r\n'
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    if (x === 0) {
      res.statusCode = 404
      res.setHeader('content-length', '2')
      res.end('1', () => res.destroy())
    } else if (x === 1) {
      t.strictEqual(req.headers.range, 'bytes=1-1')
      res.statusCode = 206
      res.setHeader('connection', 'close')
      res.setHeader('content-range', `bytes 1-${injectedResponse.length + 1}/${injectedResponse.length + 2}`)
      res.end(`2${injectedResponse}`)
    }
    x++
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.destroy()
    server.closeAllConnections()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request({
    method: 'GET',
    path: '/',
    retryOptions: {
      retry: (err, _context, done) => {
        if (err.message.includes('other side closed') && retries++ === 0) {
          done(null)
          return
        }

        done(err)
      }
    }
  })
  t.strictEqual(response.statusCode, 404)
  await t.rejects(response.body.text(), {
    name: 'RequestRetryError',
    code: 'UND_ERR_REQ_RETRY',
    message: 'Content-Range mismatch'
  })
})

test('#3900104 - Should not resume a 206 response without a usable content-range', async t => {
  t = tspl(t, { plan: 4 })

  let x = 0
  const server = createServer({ joinDuplicateHeaders: true }, (_req, res) => {
    t.strictEqual(x, 0, 'must not retry an uncheckpointed partial response')
    res.statusCode = 206
    res.setHeader('content-length', '2')
    res.setHeader('content-range', 'bytes 0-999')
    res.write('1', () => res.destroy())
    x++
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.destroy()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request({ method: 'GET', path: '/' })
  t.strictEqual(response.statusCode, 206)
  await t.rejects(response.body.text(), {
    name: 'SocketError',
    code: 'UND_ERR_SOCKET',
    message: 'other side closed'
  })
  t.strictEqual(x, 1)
})

test('Should not reject a HEAD response with content-length', async t => {
  t = tspl(t, { plan: 3 })

  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    res.setHeader('content-length', '1234')
    res.end()
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request({ method: 'HEAD', path: '/' })
  t.strictEqual(response.statusCode, 200)
  t.strictEqual(response.headers['content-length'], '1234')
  t.strictEqual(await response.body.text(), '')
})

test('retrying a request with a body', async t => {
  t = tspl(t, { plan: 2 })
  let counter = 0
  const server = createServer({ joinDuplicateHeaders: true })
  const requestOptions = {
    method: 'POST',
    path: '/',
    headers: {
      'content-type': 'application/json'
    },
    body: JSON.stringify({ hello: 'world' }),
    retryOptions: {
      retry: (err, { state, opts }, done) => {
        counter++

        if (
          err.statusCode === 500 ||
          err.message.includes('other side closed')
        ) {
          setTimeout(done, 500)
          return
        }

        return done(err)
      }
    }
  }

  server.on('request', (req, res) => {
    switch (counter) {
      case 0:
        req.destroy()
        return
      case 1:
        res.writeHead(500)
        res.end('failed')
        return
      case 2:
        res.writeHead(200)
        res.end('hello world!')
        return
      default:
        t.fail()
    }
  })

  server.listen(0)

  await once(server, 'listening')
  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request(requestOptions)
  t.equal(response.statusCode, 200)
  t.equal(await response.body.text(), 'hello world!')
})

test('should not error if request is not meant to be retried', async t => {
  t = tspl(t, { plan: 2 })

  const server = createServer({ joinDuplicateHeaders: true })
  server.on('request', (req, res) => {
    res.writeHead(400)
    res.end('Bad request')
  })

  server.listen(0)

  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`
  ).compose(retry())

  after(async () => {
    await client.close()
    server.close()

    await once(server, 'close')
  })

  const response = await client.request({
    method: 'GET',
    path: '/',
    headers: {
      'content-type': 'application/json'
    }
  })

  t.equal(response.statusCode, 400)
  t.equal(await response.body.text(), 'Bad request')
})

test('should reject the original response body when a retry returns a non-retryable status', async t => {
  t = tspl(t, { plan: 3 })

  let count = 0
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    count++

    if (count === 1) {
      res.setHeader('content-length', '5')
      res.write('123', () => res.destroy())
      return
    }

    if (count === 2) {
      res.writeHead(400)
      res.end()
      return
    }

    t.fail('unexpected request')
  })

  server.listen(0)
  await once(server, 'listening')

  const client = new Client(
    `http://localhost:${server.address().port}`,
    { bodyTimeout: 100 }
  ).compose(retry({ minTimeout: 10 }))

  after(async () => {
    await client.close()
    server.close()
    await once(server, 'close')
  })

  const response = await client.request({
    method: 'GET',
    path: '/'
  })

  t.strictEqual(response.statusCode, 200)

  let timer
  let bodyError
  try {
    bodyError = await Promise.race([
      response.body.text().then(() => null, err => err),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(new Error('response body timed out')), 2e3)
      })
    ])
  } finally {
    clearTimeout(timer)
    response.body.destroy()
  }

  t.strictEqual(bodyError?.code, 'UND_ERR_REQ_RETRY')
  t.strictEqual(count, 2)
})

test('#3975 - keep event loop ticking', async t => {
  const suite = tspl(t, { plan: 2 })

  const res = spawnSync('node', ['./test/fixtures/interceptors/retry-event-loop.js'], {
    stdio: 'pipe'
  })

  const output = res.stderr.toString()
  suite.ok(output.includes('UND_ERR_REQ_RETRY'))
  suite.ok(output.includes('RequestRetryError: Request failed'))
})

test('not crash when a truncated response is dumped and composed with retry (GHSA-pj2v-wx4q-45vc)', async t => {
  const suite = tspl(t, { plan: 3 })

  const res = spawnSync('node', ['./test/fixtures/interceptors/dump-retry-truncated.js'], {
    stdio: 'pipe'
  })

  // The truncated response must not surface as an unhandled 'error' event on
  // the internal Client that terminates the process.
  suite.strictEqual(res.status, 0)
  suite.ok(res.stdout.includes('process survived'))
  suite.ok(!res.stderr.includes('Cannot destructure property'))
})

for (const [name, headers] of [
  ['an object', { authorization: 'Bearer T', 'x-foo': 'bar' }],
  ['an array', ['authorization', 'Bearer T', 'x-foo', 'bar']],
  ['a Map', new Map([['authorization', 'Bearer T'], ['x-foo', 'bar']])],
  ['an object with Range', { authorization: 'Bearer T', 'x-foo': 'bar', Range: 'bytes=0-' }],
  ['an object with If-Match', { authorization: 'Bearer T', 'x-foo': 'bar', 'If-Match': '"old"' }]
]) {
  test(`Should keep request headers given as ${name} when resuming`, async (t) => {
    const body = 'abcdefghij'
    const requests = []
    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      requests.push(req.rawHeaders)
      if (requests.length === 1) {
        if (req.headers.range) {
          res.writeHead(206, { 'content-range': `bytes 0-9/${body.length}`, 'content-length': body.length, etag: '"v1"' })
        } else {
          res.writeHead(200, { 'content-length': body.length, etag: '"v1"' })
        }
        res.write(body.slice(0, 4))
        setTimeout(() => res.destroy(), 10)
      } else {
        res.writeHead(206, { 'content-range': `bytes 4-9/${body.length}`, 'content-length': 6, etag: '"v1"' })
        res.end(body.slice(4))
      }
    })
    server.listen(0)
    await once(server, 'listening')

    const client = new Client(`http://localhost:${server.address().port}`)
      .compose(retry({ minTimeout: 1, timeoutFactor: 1 }))
    t.after(async () => {
      await client.close()
      server.close()
    })

    const response = await client.request({ method: 'GET', path: '/', headers })
    assert.strictEqual(await response.body.text(), body)
    assert.strictEqual(requests.length, 2)

    const resumed = []
    for (let i = 0; i < requests[1].length; i += 2) {
      const key = requests[1][i].toLowerCase()
      if (key !== 'host' && key !== 'connection') {
        resumed.push([key, requests[1][i + 1]])
      }
    }
    assert.deepStrictEqual(resumed.sort(), [
      ['authorization', 'Bearer T'],
      ['if-match', '"v1"'],
      ['range', 'bytes=4-9'],
      ['x-foo', 'bar']
    ].sort())
  })
}

test('resume: false retries a failure before the headers but not after them', async t => {
  t = tspl(t, { plan: 3 })

  let count = 0
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    count++
    if (count === 1) {
      req.socket.destroy()
      return
    }

    res.setHeader('content-length', '5')
    res.write('123', () => setTimeout(() => res.destroy(), 20))
  })

  server.listen(0)
  await once(server, 'listening')

  const client = new Client(`http://localhost:${server.address().port}`)
    .compose(retry({ minTimeout: 1, resume: false }))

  after(async () => {
    await client.destroy()
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })

  const response = await client.request({ method: 'GET', path: '/' })
  t.strictEqual(response.statusCode, 200)
  await t.rejects(response.body.text(), { code: 'UND_ERR_SOCKET' })
  t.strictEqual(count, 2, 'no range request should be sent')
})

// Answers the first request with `firstStatus` and every later one with 200,
// recording the exact request body bytes received on each attempt.
async function startRecordingServer (t, firstStatus, firstHeaders = {}) {
  const received = []
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      received.push(Buffer.concat(chunks).toString())
      if (received.length === 1) {
        res.writeHead(firstStatus, firstHeaders).end()
      } else {
        res.writeHead(200).end('ok')
      }
    })
  })

  server.listen(0)
  await once(server, 'listening')

  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })

  return { received, origin: `http://localhost:${server.address().port}` }
}

test('does not re-send a consumed async iterable request body as empty', async t => {
  const payload = 'hello-upload-payload-'.repeat(50)
  const { received, origin } = await startRecordingServer(t, 503, { 'retry-after': '0' })

  const client = new Client(origin)
    .compose(retry({ minTimeout: 1, maxTimeout: 1, maxRetries: 2 }))
  t.after(() => client.close())

  await assert.rejects(client.request({
    method: 'PUT',
    path: '/',
    body: (async function * () {
      yield payload.slice(0, 500)
      yield payload.slice(500)
    })()
  }), { code: 'UND_ERR_REQ_RETRY', statusCode: 503 })

  assert.deepStrictEqual(received, [payload])
})

test('does not re-send a consumed sync iterator request body as empty', async t => {
  const payload = 'hello-upload-payload-'.repeat(50)
  const { received, origin } = await startRecordingServer(t, 503, { 'retry-after': '0' })

  const client = new Client(origin)
    .compose(retry({ minTimeout: 1, maxTimeout: 1, maxRetries: 2 }))
  t.after(() => client.close())

  await assert.rejects(client.request({
    method: 'PUT',
    path: '/',
    body: (function * () {
      yield payload.slice(0, 500)
      yield payload.slice(500)
    })()
  }), { code: 'UND_ERR_REQ_RETRY', statusCode: 503 })

  assert.deepStrictEqual(received, [payload])
})

test('replays Buffer and array request bodies intact on retry', async t => {
  const payload = 'hello-upload-payload-'.repeat(50)

  for (const body of [Buffer.from(payload), [payload.slice(0, 500), payload.slice(500)]]) {
    const { received, origin } = await startRecordingServer(t, 503, { 'retry-after': '0' })

    const client = new Client(origin)
      .compose(retry({ minTimeout: 1, maxTimeout: 1, maxRetries: 2 }))
    t.after(() => client.close())

    const response = await client.request({ method: 'PUT', path: '/', body })

    assert.strictEqual(response.statusCode, 200)
    assert.strictEqual(await response.body.text(), 'ok')
    assert.deepStrictEqual(received, [payload, payload])
  }
})

// GHSA-4232-7JH5-4QQF - a request whose headers are given as an array of pairs
// crashes the retry interceptor when resuming because buildResumeHeaders read
// every array as a flat key/value list and called toLowerCase() on a tuple.
test('Should keep request headers given as an array of pairs when resuming', async (t) => {
  const body = 'abcdefghij'
  const requests = []
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    requests.push(req.rawHeaders)
    if (requests.length === 1) {
      if (req.headers.range) {
        res.writeHead(206, { 'content-range': `bytes 0-9/${body.length}`, 'content-length': body.length, etag: '"v1"' })
      } else {
        res.writeHead(200, { 'content-length': body.length, etag: '"v1"' })
      }
      res.write(body.slice(0, 4))
      setTimeout(() => res.destroy(), 10)
    } else {
      res.writeHead(206, { 'content-range': `bytes 4-9/${body.length}`, 'content-length': 6, etag: '"v1"' })
      res.end(body.slice(4))
    }
  })
  server.listen(0)
  await once(server, 'listening')

  // The dns interceptor flattens tuple-array headers for the first request, so
  // the retry handler holds the raw array of pairs. Without the fix, resuming
  // threw an uncaught TypeError and the process exited.
  const client = new Client(`http://localhost:${server.address().port}`)
    .compose(dns(), retry({ minTimeout: 1, timeoutFactor: 1 }))
  t.after(async () => {
    await client.close()
    server.close()
  })

  const response = await client.request({
    method: 'GET',
    path: '/',
    headers: [['authorization', 'Bearer T'], ['x-foo', 'bar']]
  })
  assert.strictEqual(await response.body.text(), body)
  assert.strictEqual(requests.length, 2)

  const resumed = []
  for (let i = 0; i < requests[1].length; i += 2) {
    const key = requests[1][i].toLowerCase()
    if (key !== 'host' && key !== 'connection') {
      resumed.push([key, requests[1][i + 1]])
    }
  }
  assert.deepStrictEqual(resumed.sort(), [
    ['authorization', 'Bearer T'],
    ['if-match', '"v1"'],
    ['range', 'bytes=4-9'],
    ['x-foo', 'bar']
  ].sort())
})

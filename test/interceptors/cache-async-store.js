'use strict'

const { test, after, describe } = require('node:test')
const { strictEqual, notStrictEqual, rejects } = require('node:assert')
const { createServer } = require('node:http')
const { once, EventEmitter } = require('node:events')
const { Readable, Writable } = require('node:stream')
const { request, Client, Dispatcher, interceptors } = require('../../index')
const MemoryCacheStore = require('../../lib/cache/memory-cache-store')
const FakeTimers = require('@sinonjs/fake-timers')
const { setTimeout } = require('node:timers/promises')

/**
 * Wraps a MemoryCacheStore to simulate an async remote store:
 * - get() always returns a Promise
 * - body is returned as a Readable stream instead of an array
 */
class AsyncCacheStore {
  #inner

  constructor () {
    this.#inner = new MemoryCacheStore()
  }

  async get (key) {
    const result = this.#inner.get(key)
    if (!result) return undefined

    const { body, ...rest } = result
    const readable = new Readable({ read () {} })
    if (body) {
      for (const chunk of body) {
        readable.push(chunk)
      }
    }
    readable.push(null)

    return { ...rest, body: readable }
  }

  createWriteStream (key, value) {
    return this.#inner.createWriteStream(key, value)
  }

  delete (key) {
    return this.#inner.delete(key)
  }
}

describe('cache interceptor with async store', () => {
  // Respects dispatcher backpressure, including when an async 304 lookup
  // pauses the response before its end is delivered.
  class SyncDispatcher extends Dispatcher {
    requests = 0

    constructor ({ dataOn304, errorOn304, headers304 } = {}) {
      super()
      this.dataOn304 = dataOn304
      this.errorOn304 = errorOn304
      this.headers304 = headers304
    }

    dispatch (opts, handler) {
      this.requests++
      const controller = {
        paused: false,
        aborted: false,
        reason: null,
        resumeCallback: null,
        pause () {
          this.paused = true
        },
        resume () {
          if (!this.paused) return
          this.paused = false
          const callback = this.resumeCallback
          this.resumeCallback = null
          callback?.()
        },
        abort (reason) {
          if (this.aborted) return
          this.aborted = true
          this.reason = reason
          this.resumeCallback = null
          handler.onResponseError?.(this, reason)
        }
      }
      handler.onRequestStart?.(controller, {})
      if (opts.upgrade) {
        handler.onRequestUpgrade?.(controller, 101, {}, {})
        return true
      }
      if (opts.headers?.['if-none-match'] === '"abc"') {
        handler.onResponseStart?.(controller, 304, this.headers304 ?? { etag: '"abc"', 'cache-control': 'public, max-age=60' }, 'Not Modified')
        const onResponseEnd = () => {
          if (this.errorOn304) {
            handler.onResponseError?.(controller, this.errorOn304)
            return
          }
          if (this.dataOn304) {
            handler.onResponseData?.(controller, this.dataOn304)
          }
          handler.onResponseEnd?.(controller, {})
        }
        if (controller.paused) {
          controller.resumeCallback = onResponseEnd
        } else {
          onResponseEnd()
        }
        return true
      }
      handler.onResponseStart?.(controller, 200, {
        'cache-control': 'public, max-age=60',
        etag: '"abc"',
        'content-length': '11'
      }, 'OK')
      handler.onResponseData?.(controller, Buffer.from('cached '))
      handler.onResponseData?.(controller, Buffer.from('body'))
      handler.onResponseEnd?.(controller, {})
      return true
    }
  }

  test('a 304 to a conditional request that missed the cache reaches the client intact', async () => {
    const store = new AsyncCacheStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))

    const response = await client.request({
      origin: 'http://localhost',
      method: 'GET',
      path: '/',
      headers: { 'if-none-match': '"abc"' }
    })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), '')
  })

  test('a downstream handler can abort a pending 304', async () => {
    const store = new AsyncCacheStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    const expected = new Error('aborted by downstream')

    await new Promise((resolve, reject) => {
      client.dispatch({
        origin: 'http://localhost',
        method: 'GET',
        path: '/',
        headers: { 'if-none-match': '"abc"' }
      }, {
        onRequestStart () {},
        onResponseStart (controller) {
          controller.abort(expected)
        },
        onResponseData () {
          reject(new Error('unexpected response data'))
        },
        onResponseEnd () {
          reject(new Error('unexpected response end'))
        },
        onResponseError (_, err) {
          strictEqual(err, expected)
          resolve()
        }
      })
    })
  })

  test('an upgrade receives the downstream controller', () => {
    const client = new SyncDispatcher().compose(interceptors.cache({ store: new AsyncCacheStore() }))
    let requestController

    client.dispatch({
      origin: 'http://localhost',
      method: 'GET',
      path: '/',
      upgrade: 'websocket'
    }, {
      onRequestStart (controller) {
        requestController = controller
      },
      onRequestUpgrade (controller, statusCode) {
        strictEqual(controller, requestController)
        strictEqual(statusCode, 101)
      },
      onResponseError (_, err) {
        throw err
      }
    })
  })

  test('a rejected asynchronous delete does not interrupt a 304 response', async () => {
    const store = new AsyncCacheStore()
    store.delete = () => Promise.reject(new Error('delete failed'))
    const client = new SyncDispatcher({ headers304: { etag: '"abc"', 'cache-control': 'no-store' } })
      .compose(interceptors.cache({ store }))

    const response = await client.request({
      origin: 'http://localhost',
      method: 'GET',
      path: '/',
      headers: { 'if-none-match': '"abc"' }
    })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), '')
  })

  // Misses on the interceptor's lookup and hits on the lookup CacheHandler
  // makes after the 304, so handle304 runs with a cached value to replay.
  class MissThenHitStore {
    #inner = new MemoryCacheStore()
    #asyncGet
    #asStream
    #bodyError
    #bodyErrorThenEnd
    #unsupportedBody
    misses = 0
    deletes = 0
    // 'slow', 'error', 'close', 'none' or 'throw': the write stream handed out from now on
    writeStream = null

    constructor ({ asyncGet = true, asStream = false, bodyError = null, bodyErrorThenEnd = false, unsupportedBody = false } = {}) {
      this.#asyncGet = asyncGet
      this.#asStream = asStream
      this.#bodyError = bodyError
      this.#bodyErrorThenEnd = bodyErrorThenEnd
      this.#unsupportedBody = unsupportedBody
    }

    get (key) {
      let value
      if (this.misses > 0) {
        this.misses--
      } else {
        const result = this.#inner.get(key)
        if (!result) {
          value = result
        } else if (this.#bodyErrorThenEnd) {
          const body = new EventEmitter()
          setImmediate(() => {
            body.emit('error', new Error('body failed'))
            body.emit('end')
          })
          value = { ...result, body }
        } else if (this.#unsupportedBody) {
          value = { ...result, body: {} }
        } else if (!this.#asStream) {
          value = result
        } else {
          const { body, ...rest } = result
          const bodyError = this.#bodyError
          const readable = Readable.from(body ?? [])
          if (bodyError) {
            readable.push = readable.push.bind(readable)
            readable.once('data', () => readable.destroy(bodyError))
          }
          value = { ...rest, body: readable }
        }
      }
      return this.#asyncGet ? Promise.resolve(value) : value
    }

    createWriteStream (key, value) {
      if (this.writeStream === 'slow') {
        // Each write exceeds the high water mark: write() returns false and
        // the replay has to wait for 'drain'.
        return new Writable({ highWaterMark: 1, write (chunk, encoding, callback) { setImmediate(callback) } })
      }
      if (this.writeStream === 'error') {
        return new Writable({ write (chunk, encoding, callback) { callback(new Error('write failed')) } })
      }
      if (this.writeStream === 'close') {
        return new Writable({ highWaterMark: 1, write (chunk, encoding, callback) { this.destroy(); callback() } })
      }
      if (this.writeStream === 'none') {
        return undefined
      }
      if (this.writeStream === 'throw') {
        throw new Error('write failed')
      }
      return this.#inner.createWriteStream(key, value)
    }

    delete (key) {
      this.deletes++
      return this.#inner.delete(key)
    }
  }

  for (const [name, asStream] of [['an array of Buffers', false], ['a Readable', true]]) {
    test(`a 304 resolved against an async store replays a cached body that is ${name} before the end`, async () => {
      const store = new MissThenHitStore({ asStream })
      const dispatcher = new SyncDispatcher()
      const client = dispatcher.compose(interceptors.cache({ store }))

      {
        const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })
        strictEqual(response.statusCode, 200)
        strictEqual(await response.body.text(), 'cached body')
      }

      // The origin's 304 goes downstream, followed by the cached body, then the end.
      store.misses = 1
      {
        const response = await client.request({
          origin: 'http://localhost',
          method: 'GET',
          path: '/',
          headers: { 'if-none-match': '"abc"' }
        })
        strictEqual(response.statusCode, 304)
        strictEqual(await response.body.text(), 'cached body')
      }
      strictEqual(dispatcher.requests, 2)
    })
  }

  test('the replay of an array body waits for the write stream to drain', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    store.writeStream = 'slow'
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), 'cached body')
  })

  test('a synchronous store pauses the 304 until cached body replay completes', async () => {
    const store = new MissThenHitStore({ asyncGet: false })
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    store.writeStream = 'slow'
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), 'cached body')
  })

  test('a downstream pause during replay holds the 304 end until it resumes', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    let controller
    let body = ''
    let ended = false
    let resolvePaused
    const paused = new Promise((resolve) => {
      resolvePaused = resolve
    })
    let resolveEnd
    const end = new Promise((resolve) => {
      resolveEnd = resolve
    })

    client.dispatch({
      origin: 'http://localhost',
      method: 'GET',
      path: '/',
      headers: { 'if-none-match': '"abc"' }
    }, {
      onRequestStart () {},
      onResponseStart () {},
      onResponseData (downstreamController, chunk) {
        body += chunk
        if (!controller) {
          controller = downstreamController
          strictEqual(controller.paused, false)
          controller.pause()
          strictEqual(controller.paused, true)
          resolvePaused()
        }
      },
      onResponseEnd () {
        ended = true
        resolveEnd()
      },
      onResponseError (_, err) {
        throw err
      }
    })

    await paused
    strictEqual(body, 'cached body')
    strictEqual(ended, false)
    controller.resume()
    strictEqual(controller.paused, false)
    await end
  })

  test('the replay of an array body continues if the write stream closes while full', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    store.writeStream = 'close'
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), 'cached body')
  })

  test('a 304 without a cache write stream ends after the lookup', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    store.writeStream = 'none'
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), '')
  })

  test('a 304 with an unsupported cached body ends after the lookup', async () => {
    const store = new MissThenHitStore({ unsupportedBody: true })
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), '')
  })

  test('a cached body error followed by end releases a 304 once', async () => {
    const store = new MissThenHitStore({ bodyErrorThenEnd: true })
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), '')
    strictEqual(store.deletes, 1)
  })

  test('an error while handling an async 304 aborts the request', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    store.writeStream = 'throw'
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    await rejects(response.body.text(), { message: 'write failed' })
  })

  for (const [name, asStream] of [['an array of Buffers', false], ['a Readable', true]]) {
    test(`a failing write stream during the replay of ${name} drops the entry and still ends the response`, async () => {
      const store = new MissThenHitStore({ asStream })
      const client = new SyncDispatcher().compose(interceptors.cache({ store }))
      await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

      store.misses = 1
      store.writeStream = 'error'
      const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
      strictEqual(response.statusCode, 304)
      strictEqual(await response.body.text(), 'cached body')
      strictEqual(store.deletes, 1)
    })
  }

  test('a cached body stream that errors during the replay drops the entry and still ends the response', async () => {
    const store = new MissThenHitStore({ asStream: true, bodyError: new Error('body failed') })
    const client = new SyncDispatcher().compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    await response.body.text()
    strictEqual(store.deletes, 1)
  })

  test('data from the origin after a pending 304 is delivered after the cached body', async () => {
    const store = new MissThenHitStore()
    const client = new SyncDispatcher({ dataOn304: Buffer.from('+extra') }).compose(interceptors.cache({ store }))
    await (await client.request({ origin: 'http://localhost', method: 'GET', path: '/' })).body.text()

    store.misses = 1
    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    strictEqual(await response.body.text(), 'cached body+extra')
  })

  test('an error from the origin after a pending 304 is delivered after the start', async () => {
    const store = new AsyncCacheStore()
    const client = new SyncDispatcher({ errorOn304: new Error('origin failed') }).compose(interceptors.cache({ store }))

    const response = await client.request({ origin: 'http://localhost', method: 'GET', path: '/', headers: { 'if-none-match': '"abc"' } })
    strictEqual(response.statusCode, 304)
    await rejects(response.body.text(), { message: 'origin failed' })
  })

  test('stale-while-revalidate 304 refreshes cache with async store', async () => {
    const clock = FakeTimers.install({ now: 1 })
    after(() => clock.uninstall())

    let count200 = 0
    let count304 = 0

    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('Date', new Date(clock.now).toUTCString())
      res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=3600')
      res.setHeader('ETag', '"test-etag"')

      if (req.headers['if-none-match']) {
        count304++
        res.statusCode = 304
        res.end()
      } else {
        res.end('hello world ' + count200++)
      }
    })

    server.listen(0)
    await once(server, 'listening')

    const store = new AsyncCacheStore()
    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ store }))

    after(async () => {
      server.close()
      await dispatcher.close()
    })

    const url = `http://localhost:${server.address().port}`

    // First request, populates cache
    {
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 0')
      strictEqual(res.statusCode, 200)
      strictEqual(res.headers.warning, undefined)
    }

    // Advance past max-age into stale-while-revalidate window
    clock.tick(12000)

    // Second request: stale, triggers background 304 revalidation
    {
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 0')
      strictEqual(res.statusCode, 200)
      strictEqual(res.headers.warning, '110 - "response is stale"')
      await setTimeout(100)
    }

    // Third request: should be fresh after 304 revalidation
    {
      clock.tick(10)
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 0')
      strictEqual(res.statusCode, 200)
      strictEqual(res.headers.warning, undefined)
    }

    strictEqual(count200, 1)
    strictEqual(count304, 1)
  })

  test('synchronous 304 revalidation refetches when Vary adds a request header', async () => {
    const clock = FakeTimers.install({ now: 1, toFake: ['Date'] })
    let count200 = 0
    let count304 = 0

    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('date', new Date(clock.now).toUTCString())

      if (req.headers['if-none-match']) {
        count304++
        res.statusCode = 304
        res.setHeader('vary', 'x-variant')
        res.end()
        return
      }

      count200++
      res.setHeader('cache-control', `public, max-age=${count200 === 1 ? 10 : 60}`)
      res.setHeader('etag', `"response-${count200}"`)

      if (count200 === 1) {
        res.end('cached')
      } else {
        res.setHeader('vary', 'x-variant')
        res.end(`variant ${req.headers['x-variant']}`)
      }
    })

    server.listen(0)
    await once(server, 'listening')

    const store = new AsyncCacheStore()
    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ store }))
    const url = `http://localhost:${server.address().port}`
    const makeRequest = variant => request(url, {
      dispatcher,
      headers: {
        'x-variant': variant
      }
    })

    try {
      {
        const res = await makeRequest('a')
        strictEqual(await res.body.text(), 'cached')
      }

      clock.tick(12000)

      {
        const res = await makeRequest('b')
        strictEqual(await res.body.text(), 'variant b')
        strictEqual(count304, 1)
        strictEqual(count200, 2)
      }

      {
        const res = await makeRequest('c')
        strictEqual(await res.body.text(), 'variant c')
        strictEqual(count200, 3)
      }

      {
        const res = await makeRequest('b')
        strictEqual(await res.body.text(), 'variant b')
        strictEqual(count200, 3)
      }
    } finally {
      await dispatcher.close()
      await new Promise(resolve => server.close(resolve))
      clock.uninstall()
    }
  })

  test('stale-while-revalidate 200 refreshes cache with async store', async () => {
    const clock = FakeTimers.install({ now: 1 })
    after(() => clock.uninstall())

    let requestCount = 0

    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('Date', new Date(clock.now).toUTCString())
      res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=3600')
      res.setHeader('ETag', `"etag-${requestCount}"`)
      res.end('hello world ' + requestCount++)
    })

    server.listen(0)
    await once(server, 'listening')

    const store = new AsyncCacheStore()
    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ store }))

    after(async () => {
      server.close()
      await dispatcher.close()
    })

    const url = `http://localhost:${server.address().port}`

    // First request
    {
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 0')
    }

    // Advance past max-age
    clock.tick(12000)

    // Stale response, triggers background 200 revalidation
    {
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 0')
      strictEqual(res.headers.warning, '110 - "response is stale"')
      await setTimeout(100)
    }

    // Should be fresh with new content
    {
      clock.tick(10)
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world 1')
      strictEqual(res.headers.warning, undefined)
    }
  })

  test('null vary values are not sent in revalidation headers', async () => {
    const clock = FakeTimers.install({ now: 1 })
    after(() => clock.uninstall())

    let revalidationHeaders = null

    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('Date', new Date(clock.now).toUTCString())
      res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=3600')
      res.setHeader('ETag', '"test-etag"')
      res.setHeader('Vary', 'X-Custom-Header, X-Another-Header')

      if (req.headers['if-none-match']) {
        revalidationHeaders = { ...req.headers }
        res.statusCode = 304
        res.end()
      } else {
        res.end('hello world')
      }
    })

    server.listen(0)
    await once(server, 'listening')

    const store = new AsyncCacheStore()
    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ store }))

    after(async () => {
      server.close()
      await dispatcher.close()
    })

    const url = `http://localhost:${server.address().port}`

    // First request without X-Custom-Header or X-Another-Header
    // These will be stored as null in the vary record
    {
      const res = await request(url, { dispatcher })
      strictEqual(await res.body.text(), 'hello world')
    }

    // Advance past max-age
    clock.tick(12000)

    // Trigger stale-while-revalidate
    {
      const res = await request(url, { dispatcher })
      strictEqual(res.headers.warning, '110 - "response is stale"')
      await setTimeout(100)
    }

    // Verify the revalidation request did NOT include null vary headers
    notStrictEqual(revalidationHeaders, null)
    strictEqual(revalidationHeaders['x-custom-header'], undefined)
    strictEqual(revalidationHeaders['x-another-header'], undefined)
    strictEqual(revalidationHeaders['if-none-match'], '"test-etag"')
  })

  test('background revalidation with an async store discards a 304 whose ETag differs from the cached representation', async () => {
    const clock = FakeTimers.install({ toFake: ['Date'] })

    let requestsToOrigin = 0
    let conditionalRequests = 0
    let unconditionalRefetches = 0
    const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('Date', new Date().toUTCString())

      if (req.headers['if-none-match'] || req.headers['if-modified-since']) {
        conditionalRequests++
        // The origin "changed" its representation, but returns a 304 carrying a
        // different ETag — a malformed validating response that must not
        // freshen the stored body or replay it under a foreign validator.
        res.statusCode = 304
        res.setHeader('etag', '"v2"')
        res.setHeader('cache-control', 'public, max-age=60')
        res.end()
        return
      }

      requestsToOrigin++
      if (requestsToOrigin === 1) {
        res.setHeader('cache-control', 'public, max-age=1, stale-while-revalidate=60')
        res.setHeader('etag', '"v1"')
        res.setHeader('x-account', 'alice')
        res.end('alice-body')
        return
      }

      // Unconditional refetch after the mismatched 304 was discarded.
      unconditionalRefetches++
      res.setHeader('cache-control', 'public, max-age=60')
      res.setHeader('etag', '"v2"')
      res.setHeader('x-account', 'bob')
      res.end('bob-body')
    })

    server.listen(0)
    await once(server, 'listening')

    const store = new AsyncCacheStore()

    // Detect the second cache write (the unconditional refetch) so the test
    // does not race the fire-and-forget background revalidation.
    const originalCreate = store.createWriteStream.bind(store)
    let writes = 0
    let secondWriteResolve
    const secondWrite = new Promise(resolve => { secondWriteResolve = resolve })
    store.createWriteStream = (...args) => {
      const stream = originalCreate(...args)
      writes++
      if (writes >= 2 && stream) stream.once('finish', secondWriteResolve)
      return stream
    }

    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ type: 'shared', store }))

    after(async () => {
      server.close()
      await dispatcher.close()
      clock.uninstall()
    })

    const url = `http://localhost:${server.address().port}`
    const request = user => ({
      origin: url,
      method: 'GET',
      path: '/',
      headers: { 'x-user': user }
    })

    {
      const res = await dispatcher.request(request('a'))
      strictEqual(await res.body.text(), 'alice-body')
    }

    clock.tick(1500)

    // Serves stale immediately and triggers a background revalidation.
    {
      const res = await dispatcher.request(request('b'))
      strictEqual(await res.body.text(), 'alice-body')
    }

    await Promise.race([
      secondWrite,
      setTimeout(5000).then(() => { throw new Error('background revalidation did not complete') })
    ])

    strictEqual(conditionalRequests, 1)
    strictEqual(unconditionalRefetches, 1)

    // The mismatched 304 must not be bound to the old body; the cache now holds
    // the origin's currently selected representation with the new validator.
    {
      const res = await dispatcher.request(request('b'))
      // One initial request plus the unconditional refetch: the third request
      // must be served from cache without another origin round-trip.
      strictEqual(requestsToOrigin, 2)
      strictEqual(await res.body.text(), 'bob-body')
      strictEqual(res.headers['x-account'], 'bob')
      strictEqual(res.headers.etag, '"v2"')
    }
  })

  // Builds an async store whose get() returns the body as a Readable that emits
  // on a later tick, so a stale replay is still in flight when the background
  // 304 arrives. Records every body stream handed out so leaks can be detected.
  function makeSlowAsyncStore (handedOutBodies) {
    const inner = new MemoryCacheStore()
    return {
      get (key) {
        const result = inner.get(key)
        if (!result) return undefined
        const { body, ...rest } = result
        const chunks = body ? [...body] : []
        let i = 0
        const readable = new Readable({
          read () {
            if (i >= chunks.length) {
              this.push(null)
              return
            }
            const chunk = chunks[i++]
            // global.setTimeout: this file shadows setTimeout with the
            // timers/promises version.
            global.setTimeout(() => this.push(chunk), 50)
          }
        })
        handedOutBodies.push(readable)
        return { ...rest, body: readable }
      },
      createWriteStream (key, value) {
        return inner.createWriteStream(key, value)
      },
      delete (key) {
        return inner.delete(key)
      }
    }
  }

  function makeMismatchServer (counters) {
    return createServer({ joinDuplicateHeaders: true }, (req, res) => {
      res.sendDate = false
      res.setHeader('Date', new Date().toUTCString())

      if (req.headers['if-none-match'] || req.headers['if-modified-since']) {
        counters.conditionalRequests++
        // The origin answers the background revalidation fast, with a 304
        // carrying a different ETag, before the stale body has finished
        // streaming to the caller that triggered the revalidation.
        res.statusCode = 304
        res.setHeader('etag', '"v2"')
        res.setHeader('cache-control', 'public, max-age=60')
        res.end()
        return
      }

      counters.requestsToOrigin++
      if (counters.requestsToOrigin === 1) {
        res.setHeader('cache-control', 'public, max-age=1, stale-while-revalidate=60')
        res.setHeader('etag', '"v1"')
        res.setHeader('x-account', 'alice')
        res.end('alice-body')
        return
      }

      res.setHeader('cache-control', 'public, max-age=60')
      res.setHeader('etag', '"v2"')
      res.setHeader('x-account', 'bob')
      res.end('bob-body')
    })
  }

  test('background revalidation does not truncate the in-flight stale response when the 304 ETag differs (async store)', async () => {
    const clock = FakeTimers.install({ toFake: ['Date'] })

    const counters = { requestsToOrigin: 0, conditionalRequests: 0 }
    const server = makeMismatchServer(counters)
    server.listen(0)
    await once(server, 'listening')

    const handedOutBodies = []
    const store = makeSlowAsyncStore(handedOutBodies)

    let writes = 0
    let secondWriteResolve
    const secondWrite = new Promise(resolve => { secondWriteResolve = resolve })
    const originalCreate = store.createWriteStream.bind(store)
    store.createWriteStream = (...args) => {
      const stream = originalCreate(...args)
      writes++
      if (writes >= 2 && stream) stream.once('finish', secondWriteResolve)
      return stream
    }

    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ type: 'shared', store }))

    after(async () => {
      server.close()
      await dispatcher.close()
      clock.uninstall()
    })

    const url = `http://localhost:${server.address().port}`
    const request = user => ({ origin: url, method: 'GET', path: '/', headers: { 'x-user': user } })

    {
      const res = await dispatcher.request(request('a'))
      strictEqual(await res.body.text(), 'alice-body')
    }

    clock.tick(1500)

    // Serves stale over a slow stream and triggers the background revalidation.
    // The mismatched 304 must discard the cache for later callers, but it must
    // not destroy the stream currently serving this caller's stale response.
    {
      const res = await dispatcher.request(request('b'))
      strictEqual(await res.body.text(), 'alice-body')
    }

    await Promise.race([
      secondWrite,
      setTimeout(5000).then(() => { throw new Error('background revalidation did not complete') })
    ])
  })

  test('background revalidation does not leak the cached body stream when the 304 ETag differs (async store)', async () => {
    const clock = FakeTimers.install({ toFake: ['Date'] })

    const counters = { requestsToOrigin: 0, conditionalRequests: 0 }
    const server = makeMismatchServer(counters)
    server.listen(0)
    await once(server, 'listening')

    const handedOutBodies = []
    const store = makeSlowAsyncStore(handedOutBodies)

    let writes = 0
    let secondWriteResolve
    const secondWrite = new Promise(resolve => { secondWriteResolve = resolve })
    const originalCreate = store.createWriteStream.bind(store)
    store.createWriteStream = (...args) => {
      const stream = originalCreate(...args)
      writes++
      if (writes >= 2 && stream) stream.once('finish', secondWriteResolve)
      return stream
    }

    const dispatcher = new Client(`http://localhost:${server.address().port}`)
      .compose(interceptors.cache({ type: 'shared', store }))

    after(async () => {
      server.close()
      await dispatcher.close()
      clock.uninstall()
    })

    const url = `http://localhost:${server.address().port}`
    const request = user => ({ origin: url, method: 'GET', path: '/', headers: { 'x-user': user } })

    {
      const res = await dispatcher.request(request('a'))
      strictEqual(await res.body.text(), 'alice-body')
    }

    clock.tick(1500)

    {
      const res = await dispatcher.request(request('b'))
      await res.body.text().catch(() => {})
    }

    await Promise.race([
      secondWrite,
      setTimeout(5000).then(() => { throw new Error('background revalidation did not complete') })
    ])

    // Let the mismatch branch settle its stream cleanup.
    await setTimeout(100)

    // Every body stream the store handed out must be cleaned up (ended or
    // destroyed). The mismatch branch must not abandon the cached body stream
    // it fetched from the store.
    for (const body of handedOutBodies) {
      strictEqual(
        body.destroyed || body.readableEnded,
        true,
        'a store body stream was neither consumed nor destroyed (leak)'
      )
    }
  })
})

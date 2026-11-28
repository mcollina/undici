'use strict'

const { test, after } = require('node:test')
const { strictEqual } = require('node:assert')
const { createServer } = require('node:http')
const { once } = require('node:events')
const FakeTimers = require('@sinonjs/fake-timers')
const { Client, interceptors, cacheStores } = require('../../index')

// A background (stale-while-revalidate) revalidation either re-stores the
// cached entry or deletes it. Resolve with whichever happens first, so the test
// waits for the fire-and-forget revalidation without timers.
function watchStore (store) {
  let settle = null
  const createWriteStream = store.createWriteStream.bind(store)
  const deleteEntry = store.delete.bind(store)

  store.createWriteStream = (key, value) => {
    const stream = createWriteStream(key, value)
    stream?.once('finish', () => settle?.('write'))
    return stream
  }

  store.delete = (key) => {
    const result = deleteEntry(key)
    settle?.('delete')
    return result
  }

  return () => new Promise(resolve => {
    settle = (outcome) => {
      settle = null
      resolve(outcome)
    }
  })
}

async function setup (handler, { redirect = false } = {}) {
  const clock = FakeTimers.install({ toFake: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') })
  after(() => clock.uninstall())

  const requests = []
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    requests.push(req.url)
    res.setHeader('date', new Date().toUTCString())
    handler(req, res)
  }).listen(0)
  await once(server, 'listening')

  const store = new cacheStores.MemoryCacheStore()
  const nextStoreUpdate = watchStore(store)

  const origin = `http://localhost:${server.address().port}`
  const cache = interceptors.cache({ type: 'shared', store })
  const client = new Client(origin)
    .compose(redirect ? [interceptors.redirect({ maxRedirections: 3 }), cache] : [cache])

  after(async () => {
    server.close()
    await client.close()
  })

  async function request (path, headers = {}) {
    const res = await client.request({ origin, method: 'GET', path, headers })
    return res.body.text()
  }

  return { clock, requests, request, nextStoreUpdate }
}

function isConditional (req) {
  return req.headers['if-none-match'] !== undefined || req.headers['if-modified-since'] !== undefined
}

test('background revalidation does not refresh an entry when the 304 adds a Vary field', async () => {
  let fullResponses = 0
  const { clock, request, nextStoreUpdate } = await setup((req, res) => {
    if (isConditional(req)) {
      res.statusCode = 304
      res.setHeader('etag', '"v1"')
      res.setHeader('vary', 'x-tenant')
      res.setHeader('cache-control', 'public, max-age=3600')
      return res.end()
    }

    fullResponses++
    if (fullResponses === 1) {
      res.setHeader('cache-control', 'public, max-age=1, stale-while-revalidate=60')
      res.setHeader('etag', '"v1"')
      return res.end('unvaried')
    }

    res.setHeader('cache-control', 'public, max-age=60')
    res.setHeader('vary', 'x-tenant')
    res.end(`body for ${req.headers['x-tenant']}`)
  })

  strictEqual(await request('/', { 'x-tenant': 't1' }), 'unvaried')

  clock.tick(1500)

  // Stale but within stale-while-revalidate: served from cache, revalidated in
  // the background with the second caller's headers.
  const storeUpdated = nextStoreUpdate()
  strictEqual(await request('/', { 'x-tenant': 't2' }), 'unvaried')
  strictEqual(await storeUpdated, 'delete')

  clock.tick(10000)

  strictEqual(await request('/', { 'x-tenant': 't2' }), 'body for t2')
})

test('background revalidation does not refresh an entry when the 304 removes a Vary field', async () => {
  let fullResponses = 0
  const { clock, request, nextStoreUpdate } = await setup((req, res) => {
    if (isConditional(req)) {
      res.statusCode = 304
      res.setHeader('etag', '"v1"')
      res.setHeader('vary', 'x-tenant')
      res.setHeader('cache-control', 'public, max-age=3600')
      return res.end()
    }

    fullResponses++
    res.setHeader('vary', 'x-tenant, x-region')
    res.setHeader('etag', '"v1"')
    res.setHeader('cache-control', fullResponses === 1
      ? 'public, max-age=1, stale-while-revalidate=60'
      : 'public, max-age=60')
    res.end(`body for ${req.headers['x-tenant']}/${req.headers['x-region']}`)
  })

  const r1 = { 'x-tenant': 't1', 'x-region': 'r1' }
  strictEqual(await request('/', r1), 'body for t1/r1')

  clock.tick(1500)

  const storeUpdated = nextStoreUpdate()
  strictEqual(await request('/', r1), 'body for t1/r1')
  strictEqual(await storeUpdated, 'delete')

  clock.tick(10000)

  strictEqual(await request('/', { 'x-tenant': 't1', 'x-region': 'r2' }), 'body for t1/r2')
})

test('background revalidation refreshes an entry when the 304 keeps the same Vary fields', async () => {
  let fullResponses = 0
  const { clock, requests, request, nextStoreUpdate } = await setup((req, res) => {
    if (isConditional(req)) {
      res.statusCode = 304
      res.setHeader('etag', '"v1"')
      res.setHeader('vary', 'x-tenant')
      res.setHeader('cache-control', 'public, max-age=3600')
      return res.end()
    }

    fullResponses++
    res.setHeader('vary', 'x-tenant')
    res.setHeader('etag', '"v1"')
    res.setHeader('cache-control', 'public, max-age=1, stale-while-revalidate=60')
    res.end(`body for ${req.headers['x-tenant']}`)
  })

  strictEqual(await request('/', { 'x-tenant': 't1' }), 'body for t1')

  clock.tick(1500)

  const storeUpdated = nextStoreUpdate()
  strictEqual(await request('/', { 'x-tenant': 't1' }), 'body for t1')
  strictEqual(await storeUpdated, 'write')

  // Past the original stale-while-revalidate window: only the refreshed entry
  // can still be served.
  clock.tick(120000)

  strictEqual(await request('/', { 'x-tenant': 't1' }), 'body for t1')
  strictEqual(fullResponses, 1)
  strictEqual(requests.length, 2)
})

test('background revalidation does not refresh an entry from a 304 for a redirect target', async () => {
  let aRequests = 0
  const { clock, request, nextStoreUpdate } = await setup((req, res) => {
    if (req.url === '/a') {
      aRequests++
      if (aRequests === 1) {
        res.setHeader('cache-control', 'public, max-age=1, stale-while-revalidate=60')
        res.setHeader('etag', '"a1"')
        return res.end('a body')
      }

      res.statusCode = 302
      res.setHeader('location', '/b')
      res.setHeader('cache-control', 'public, max-age=3600')
      return res.end()
    }

    if (isConditional(req)) {
      res.statusCode = 304
      res.setHeader('cache-control', 'max-age=3600')
      return res.end()
    }

    res.setHeader('cache-control', 'public, max-age=60')
    res.end('b body')
  }, { redirect: true })

  strictEqual(await request('/a'), 'a body')

  clock.tick(1500)

  // The background revalidation of /a is redirected to /b, which answers 304.
  const storeUpdated = nextStoreUpdate()
  strictEqual(await request('/a'), 'a body')
  strictEqual(await storeUpdated, 'delete')

  clock.tick(120000)

  strictEqual(await request('/a'), 'b body')
})

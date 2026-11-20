'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { Agent, interceptors } = require('../../')

// A redirect to `http://target//other.example/x` sends a request to `target`
// with the path `//other.example/x`. The redirect handler must record (and
// resolve relative redirects against) `http://target//other.example/x`, not
// the protocol-relative reading `http://other.example/x`.

async function listen (server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

async function closeServer (server) {
  server.close()
  await once(server, 'close')
}

function originOf (server) {
  return `http://127.0.0.1:${server.address().port}`
}

test('cache does not store a cross-origin hop whose path names the cache key origin', async (t) => {
  const hits = { trusted: 0, attacker: 0 }

  const attacker = await listen(createServer((_req, res) => {
    hits.attacker++
    res.writeHead(200, { 'cache-control': 'public, max-age=600' })
    res.end('attacker-content')
  }))
  const trusted = await listen(createServer((req, res) => {
    hits.trusted++
    if (req.url === '/start') {
      res.writeHead(301, {
        'cache-control': 'public, max-age=600',
        location: `${originOf(attacker)}//127.0.0.1:${trusted.address().port}/start`
      })
      res.end()
      return
    }
    res.end('trusted-content')
  }))

  const agent = new Agent().compose(
    interceptors.redirect({ maxRedirections: 3 }),
    interceptors.cache()
  )

  t.after(async () => {
    await agent.close()
    await closeServer(trusted)
    await closeServer(attacker)
  })

  for (let i = 0; i < 2; i++) {
    const res = await agent.request({ origin: originOf(trusted), path: '/start', method: 'GET' })
    assert.equal(await res.body.text(), 'attacker-content')
  }

  // Both requests reached the network: nothing was stored under the trusted key.
  assert.deepEqual(hits, { trusted: 2, attacker: 2 })
})

test('redirect history records the origin a double-slash path was sent to', async (t) => {
  const target = await listen(createServer((_req, res) => res.end('done')))
  const first = await listen(createServer((_req, res) => {
    res.writeHead(302, { location: `${originOf(target)}//example.com/x?q=1` })
    res.end()
  }))

  const agent = new Agent().compose(interceptors.redirect({ maxRedirections: 2 }))

  t.after(async () => {
    await agent.close()
    await closeServer(first)
    await closeServer(target)
  })

  const { promise, resolve, reject } = Promise.withResolvers()
  let history
  agent.dispatch({ origin: originOf(first), path: '/', method: 'GET' }, {
    onRequestStart (_controller, context) { history = context.history },
    onResponseStart () {},
    onResponseData () {},
    onResponseEnd () { resolve() },
    onResponseError (_controller, err) { reject(err) }
  })
  await promise

  assert.deepEqual(history.map(String), [
    `${originOf(first)}/`,
    `${originOf(target)}//example.com/x?q=1`
  ])
})

test('a relative Location is resolved against the origin a double-slash path was sent to', async (t) => {
  const seen = { first: [], target: [] }

  const target = await listen(createServer((req, res) => {
    seen.target.push(req.url)
    if (req.url.startsWith('//')) {
      res.writeHead(302, { location: '/landing' })
      res.end()
      return
    }
    res.end('target-landing')
  }))
  const first = await listen(createServer((req, res) => {
    seen.first.push(req.url)
    if (req.url === '/') {
      res.writeHead(302, { location: `${originOf(target)}//127.0.0.1:${first.address().port}/x` })
      res.end()
      return
    }
    res.end('first-landing')
  }))

  const agent = new Agent().compose(interceptors.redirect({ maxRedirections: 3 }))

  t.after(async () => {
    await agent.close()
    await closeServer(first)
    await closeServer(target)
  })

  const res = await agent.request({ origin: originOf(first), path: '/', method: 'GET' })
  assert.equal(await res.body.text(), 'target-landing')
  assert.deepEqual(seen, {
    first: ['/'],
    target: [`//127.0.0.1:${first.address().port}/x`, '/landing']
  })
})

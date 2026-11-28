'use strict'

const { test } = require('node:test')
const { createServer } = require('node:http')
const { connect: netConnect } = require('node:net')
const { once } = require('node:events')
const { Agent, interceptors } = require('../../')

async function setup (t, { type, defaultPortOrigin = false } = {}) {
  const requests = []
  const server = createServer({ joinDuplicateHeaders: true }, (req, res) => {
    requests.push({ method: req.method, host: req.headers.host })
    res.setHeader('cache-control', 'public, max-age=60')
    res.end(`host=${req.headers.host}`)
  })

  server.listen(0)
  await once(server, 'listening')

  const { port } = server.address()

  // To exercise the default port, the origin has no port and every
  // connection is routed to the test server instead.
  const agentOpts = defaultPortOrigin
    ? {
        connect (opts, callback) {
          const socket = netConnect(port, 'localhost')
          socket.once('connect', () => callback(null, socket))
          socket.once('error', callback)
        }
      }
    : {}

  const agent = new Agent(agentOpts).compose(interceptors.cache({ type }))

  t.after(async () => {
    server.close()
    await agent.close()
  })

  const origin = defaultPortOrigin ? 'http://localhost' : `http://localhost:${port}`

  async function get (headers, method = 'GET') {
    const res = await agent.request({ origin, path: '/p', method, headers })
    return { statusCode: res.statusCode, body: await res.body.text() }
  }

  return { requests, port, origin, get }
}

for (const type of ['shared', 'private']) {
  test(`${type}: a different Host header does not reuse another authority's entry`, async (t) => {
    const { requests, get } = await setup(t, { type })

    const a = await get({ host: 'a.example' })
    t.assert.strictEqual(a.body, 'host=a.example')
    t.assert.strictEqual(requests.length, 1)

    const b = await get({ host: 'b.example' })
    t.assert.strictEqual(b.body, 'host=b.example')
    t.assert.strictEqual(requests.length, 2)
    t.assert.strictEqual(requests[1].host, 'b.example')

    // The Host overrides are not cached either.
    const a2 = await get({ host: 'a.example' })
    t.assert.strictEqual(a2.body, 'host=a.example')
    t.assert.strictEqual(requests.length, 3)
  })

  test(`${type}: a mismatched Host header neither reads nor writes the origin's entry`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const first = await get({ host: 'b.example' })
    t.assert.strictEqual(first.body, 'host=b.example')
    t.assert.strictEqual(requests.length, 1)

    // Nothing was stored for the origin.
    const own = await get()
    t.assert.strictEqual(own.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 2)

    // The origin's entry is not served to a mismatched Host.
    const other = await get({ host: 'b.example' })
    t.assert.strictEqual(other.body, 'host=b.example')
    t.assert.strictEqual(requests.length, 3)

    // The origin's entry is still cached.
    const cached = await get()
    t.assert.strictEqual(cached.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 3)
  })

  test(`${type}: a Host header equal to the origin's host is cached`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const first = await get({ host: `localhost:${port}` })
    t.assert.strictEqual(first.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 1)

    const sameCase = await get({ host: `localhost:${port}` })
    t.assert.strictEqual(sameCase.body, `host=localhost:${port}`)

    const otherCase = await get({ Host: `LocalHost:${port}` })
    t.assert.strictEqual(otherCase.body, `host=localhost:${port}`)

    const noHost = await get()
    t.assert.strictEqual(noHost.body, `host=localhost:${port}`)

    t.assert.strictEqual(requests.length, 1)
  })

  test(`${type}: the default port is treated like no port`, async (t) => {
    const { requests, get } = await setup(t, { type, defaultPortOrigin: true })

    const first = await get({ host: 'localhost:80' })
    t.assert.strictEqual(first.body, 'host=localhost:80')
    t.assert.strictEqual(requests.length, 1)

    const noPort = await get({ host: 'LOCALHOST' })
    t.assert.strictEqual(noPort.body, 'host=localhost:80')

    const noHost = await get()
    t.assert.strictEqual(noHost.body, 'host=localhost:80')

    t.assert.strictEqual(requests.length, 1)

    // A non-default port names another authority.
    const otherPort = await get({ host: 'localhost:8080' })
    t.assert.strictEqual(otherPort.body, 'host=localhost:8080')
    t.assert.strictEqual(requests.length, 2)
  })

  test(`${type}: no Host header is cached`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const first = await get()
    t.assert.strictEqual(first.body, `host=localhost:${port}`)

    const second = await get({})
    t.assert.strictEqual(second.body, `host=localhost:${port}`)

    t.assert.strictEqual(requests.length, 1)
  })

  test(`${type}: only-if-cached with a mismatched Host header returns 504`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const own = await get()
    t.assert.strictEqual(own.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 1)

    const res = await get({ host: 'b.example', 'cache-control': 'only-if-cached' })
    t.assert.strictEqual(res.statusCode, 504)
    t.assert.strictEqual(res.body, '')
    t.assert.strictEqual(requests.length, 1)

    // The same request for the origin's own host is still served.
    const cached = await get({ 'cache-control': 'only-if-cached' })
    t.assert.strictEqual(cached.statusCode, 200)
    t.assert.strictEqual(cached.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 1)
  })

  test(`${type}: flat array, array of pairs and Map header shapes`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const a = await get(['Host', 'a.example'])
    t.assert.strictEqual(a.body, 'host=a.example')
    t.assert.strictEqual(requests.length, 1)

    const b = await get(new Map([['HOST', 'b.example']]))
    t.assert.strictEqual(b.body, 'host=b.example')
    t.assert.strictEqual(requests.length, 2)

    const c = await get([['hOsT', 'c.example']])
    t.assert.strictEqual(c.body, 'host=c.example')
    t.assert.strictEqual(requests.length, 3)

    // Equal hosts in these shapes still share the origin's entry.
    const own = await get(['Host', `localhost:${port}`])
    t.assert.strictEqual(own.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 4)

    const ownMap = await get(new Map([['Host', `LOCALHOST:${port}`]]))
    t.assert.strictEqual(ownMap.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 4)
  })

  test(`${type}: an unsafe method with a mismatched Host header does not invalidate the origin's entry`, async (t) => {
    const { requests, port, get } = await setup(t, { type })

    const own = await get()
    t.assert.strictEqual(own.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 1)

    const post = await get({ host: 'b.example' }, 'POST')
    t.assert.strictEqual(post.body, 'host=b.example')
    t.assert.strictEqual(requests.length, 2)

    const cached = await get()
    t.assert.strictEqual(cached.body, `host=localhost:${port}`)
    t.assert.strictEqual(requests.length, 2)
  })
}

'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createServer } = require('node:https')
const { createServer: createHttpServer } = require('node:http')
const { createProxy } = require('proxy')
const { EnvHttpProxyAgent, request, buildConnector } = require('..')
const { TestSocks5Server } = require('./fixtures/socks5-test-server')

const ca = readFileSync(join(__dirname, 'fixtures', 'ca.pem'), 'utf8')
const key = readFileSync(join(__dirname, 'fixtures', 'key.pem'), 'utf8')
const cert = readFileSync(join(__dirname, 'fixtures', 'cert.pem'), 'utf8')

const PROXY_ENV_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']

function pinned () {
  return new Error('pinned')
}

function accepted () {}

function clearProxyEnv (t) {
  const saved = {}
  for (const name of PROXY_ENV_VARS) {
    if (name in process.env) {
      saved[name] = process.env[name]
      delete process.env[name]
    }
  }
  t.after(() => {
    for (const name of PROXY_ENV_VARS) {
      delete process.env[name]
    }
    Object.assign(process.env, saved)
  })
}

async function startServer (t) {
  const server = createServer({ key, cert }, (req, res) => {
    res.end('ok')
  })
  // The SOCKS5 test server does not close its upstream socket when the client
  // goes away, which would leave a TLS handshake pending on the target.
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => {
    server.close()
    for (const socket of sockets) {
      socket.destroy()
    }
  })
  return `https://localhost:${server.address().port}`
}

async function startProxy (t) {
  const proxy = createProxy(createHttpServer())
  proxy.listen(0)
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  return proxy
}

async function startTlsProxy (t) {
  const proxy = createProxy(createServer({ key, cert }))
  proxy.listen(0)
  await once(proxy, 'listening')
  t.after(() => proxy.close())
  return proxy
}

// Each proxied route returns the EnvHttpProxyAgent options that select it and
// the number of tunnels the proxy has opened so far.
const proxiedRoutes = {
  async 'http:// proxy from HTTP_PROXY' (t) {
    const proxy = await startProxy(t)
    let tunnels = 0
    proxy.on('connect', () => tunnels++)
    process.env.HTTP_PROXY = `http://localhost:${proxy.address().port}`
    return { opts: {}, tunnels: () => tunnels }
  },
  async 'https:// proxy from HTTPS_PROXY' (t) {
    const proxy = await startTlsProxy(t)
    let tunnels = 0
    proxy.on('connect', () => tunnels++)
    process.env.HTTPS_PROXY = `https://localhost:${proxy.address().port}`
    return { opts: { proxyTls: { ca, servername: 'agent1' } }, tunnels: () => tunnels }
  },
  async 'socks5:// proxy from the httpsProxy option' (t) {
    const proxy = new TestSocks5Server()
    const { port } = await proxy.listen(0, '127.0.0.1')
    t.after(() => proxy.close())
    let tunnels = 0
    proxy.server.on('connection', () => tunnels++)
    return { opts: { httpsProxy: `socks5://127.0.0.1:${port}` }, tunnels: () => tunnels }
  }
}

const routes = {
  async direct () {
    return { opts: {}, tunnels: () => 0 }
  },
  async 'NO_PROXY' (t) {
    const proxy = await startProxy(t)
    proxy.on('connect', () => assert.fail('NO_PROXY host must not be proxied'))
    return { opts: { httpsProxy: `http://localhost:${proxy.address().port}`, noProxy: 'localhost' }, tunnels: () => 0 }
  },
  ...proxiedRoutes
}

test('requestTls.checkServerIdentity is applied when no proxy is configured', async (t) => {
  clearProxyEnv(t)
  const origin = await startServer(t)

  const dispatcher = new EnvHttpProxyAgent({
    requestTls: { ca, servername: 'agent1', checkServerIdentity: pinned }
  })
  t.after(() => dispatcher.close())

  await assert.rejects(request(origin, { dispatcher }), { message: 'pinned' })
})

test('requestTls.ca is applied when no proxy is configured', async (t) => {
  clearProxyEnv(t)
  const origin = await startServer(t)

  const dispatcher = new EnvHttpProxyAgent({
    requestTls: { ca, servername: 'agent1' }
  })
  t.after(() => dispatcher.close())

  const { statusCode, body } = await request(origin, { dispatcher })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
})

test('requestTls is applied to hosts matching noProxy', async (t) => {
  const origin = await startServer(t)
  const proxy = await startProxy(t)
  proxy.on('connect', () => assert.fail('NO_PROXY host must not be proxied'))
  const proxyUrl = `http://localhost:${proxy.address().port}`

  const pinnedDispatcher = new EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    noProxy: 'localhost',
    requestTls: { ca, servername: 'agent1', checkServerIdentity: pinned }
  })
  t.after(() => pinnedDispatcher.close())

  await assert.rejects(request(origin, { dispatcher: pinnedDispatcher }), { message: 'pinned' })

  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    noProxy: 'localhost',
    requestTls: { ca, servername: 'agent1' }
  })
  t.after(() => dispatcher.close())

  const { statusCode, body } = await request(origin, { dispatcher })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
})

// Field by field, connect takes precedence over requestTls, which takes
// precedence over the top-level tls option, whichever route a request takes.
const precedenceCases = [
  {
    name: 'connect over requestTls',
    opts: {
      requestTls: { ca, servername: 'agent1', checkServerIdentity: accepted },
      connect: { checkServerIdentity: pinned }
    },
    rejects: true
  },
  {
    name: 'connect over requestTls (reversed)',
    opts: {
      requestTls: { ca, servername: 'agent1', checkServerIdentity: pinned },
      connect: { checkServerIdentity: accepted }
    },
    rejects: false
  },
  {
    name: 'requestTls over tls',
    opts: {
      tls: { ca, servername: 'agent1', checkServerIdentity: accepted },
      requestTls: { checkServerIdentity: pinned }
    },
    rejects: true
  },
  {
    name: 'requestTls over tls (reversed)',
    opts: {
      tls: { ca, servername: 'agent1', checkServerIdentity: pinned },
      requestTls: { checkServerIdentity: accepted }
    },
    rejects: false
  },
  {
    name: 'connect over tls',
    opts: {
      tls: { ca, servername: 'agent1', checkServerIdentity: accepted },
      connect: { checkServerIdentity: pinned }
    },
    rejects: true
  },
  {
    name: 'connect over tls (reversed)',
    opts: {
      tls: { ca, servername: 'agent1', checkServerIdentity: pinned },
      connect: { checkServerIdentity: accepted }
    },
    rejects: false
  }
]

for (const [routeName, startRoute] of Object.entries(routes)) {
  test(`tls, connect and requestTls combine the same way on the ${routeName} route`, async (t) => {
    clearProxyEnv(t)
    const origin = await startServer(t)
    const route = await startRoute(t)

    for (const { name, opts, rejects } of precedenceCases) {
      const dispatcher = new EnvHttpProxyAgent({ ...route.opts, ...opts })
      t.after(() => dispatcher.close())

      if (rejects) {
        await assert.rejects(request(origin, { dispatcher }), { message: 'pinned' }, name)
      } else {
        const { statusCode, body } = await request(origin, { dispatcher })
        assert.strictEqual(statusCode, 200, name)
        assert.strictEqual(await body.text(), 'ok', name)
      }
    }

    if (routeName in proxiedRoutes) {
      assert.ok(route.tunnels() >= precedenceCases.length)
    } else {
      assert.strictEqual(route.tunnels(), 0)
    }
  })
}

test('a connect function is used as-is on direct routes', async (t) => {
  clearProxyEnv(t)
  const origin = await startServer(t)

  const connector = buildConnector({ ca, servername: 'agent1' })
  let calls = 0
  const dispatcher = new EnvHttpProxyAgent({
    requestTls: { checkServerIdentity: pinned },
    connect (opts, cb) {
      calls++
      return connector(opts, cb)
    }
  })
  t.after(() => dispatcher.close())

  const { statusCode, body } = await request(origin, { dispatcher })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
  assert.strictEqual(calls, 1)
})

test('requestTls is still applied to the target on proxied routes', async (t) => {
  const origin = await startServer(t)
  const proxy = await startProxy(t)
  let tunnels = 0
  proxy.on('connect', () => tunnels++)
  const proxyUrl = `http://localhost:${proxy.address().port}`

  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: proxyUrl,
    httpsProxy: proxyUrl,
    noProxy: '',
    requestTls: { ca, servername: 'agent1' }
  })
  t.after(() => dispatcher.close())

  const { statusCode, body } = await request(origin, { dispatcher })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
  assert.strictEqual(tunnels, 1)
})

for (const [routeName, startRoute] of Object.entries(proxiedRoutes)) {
  test(`connect TLS options are applied to the target through the ${routeName}`, async (t) => {
    clearProxyEnv(t)
    const origin = await startServer(t)
    const route = await startRoute(t)

    const pinnedDispatcher = new EnvHttpProxyAgent({
      ...route.opts,
      connect: { ca, servername: 'agent1', checkServerIdentity: pinned }
    })
    t.after(() => pinnedDispatcher.close())

    await assert.rejects(request(origin, { dispatcher: pinnedDispatcher }), { message: 'pinned' })
    assert.ok(route.tunnels() > 0)

    const dispatcher = new EnvHttpProxyAgent({
      ...route.opts,
      connect: { ca, servername: 'agent1' }
    })
    t.after(() => dispatcher.close())

    const { statusCode, body } = await request(origin, { dispatcher })
    assert.strictEqual(statusCode, 200)
    assert.strictEqual(await body.text(), 'ok')
  })

  test(`top-level tls options are applied to the target through the ${routeName}`, async (t) => {
    clearProxyEnv(t)
    const origin = await startServer(t)
    const route = await startRoute(t)

    const dispatcher = new EnvHttpProxyAgent({
      ...route.opts,
      tls: { ca, servername: 'agent1', checkServerIdentity: pinned }
    })
    t.after(() => dispatcher.close())

    await assert.rejects(request(origin, { dispatcher }), { message: 'pinned' })
    assert.ok(route.tunnels() > 0)
  })
}

test('proxyTls and connect each apply only to their own connection', async (t) => {
  clearProxyEnv(t)
  const origin = await startServer(t)
  const proxy = await startTlsProxy(t)
  let tunnels = 0
  proxy.on('connect', () => tunnels++)
  const httpsProxy = `https://localhost:${proxy.address().port}`

  const checked = []
  const dispatcher = new EnvHttpProxyAgent({
    httpsProxy,
    proxyTls: { ca, servername: 'agent1', checkServerIdentity: () => { checked.push('proxy') } },
    connect: { ca, servername: 'agent1', checkServerIdentity: () => { checked.push('target') } }
  })
  t.after(() => dispatcher.close())

  const { statusCode, body } = await request(origin, { dispatcher })
  assert.strictEqual(statusCode, 200)
  assert.strictEqual(await body.text(), 'ok')
  assert.deepStrictEqual(checked, ['proxy', 'target'])
  assert.strictEqual(tunnels, 1)

  // The CA trusted for the proxy is not trusted for the target...
  const proxyOnly = new EnvHttpProxyAgent({ httpsProxy, proxyTls: { ca, servername: 'agent1' } })
  t.after(() => proxyOnly.close())
  await assert.rejects(request(origin, { dispatcher: proxyOnly }), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
  assert.strictEqual(tunnels, 2)

  // ...and the CA trusted for the target is not trusted for the proxy.
  const targetOnly = new EnvHttpProxyAgent({ httpsProxy, connect: { ca, servername: 'agent1' } })
  t.after(() => targetOnly.close())
  await assert.rejects(request(origin, { dispatcher: targetOnly }), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
  assert.strictEqual(tunnels, 2)
})

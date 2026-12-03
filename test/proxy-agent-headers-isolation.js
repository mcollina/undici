'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')
const { createServer } = require('node:http')
const { ProxyAgent, EnvHttpProxyAgent, request } = require('..')

const PROXY_ENV_VARS = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']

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

function basic (user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

// A proxy that records the headers of every request it receives, then
// refuses it. Forwarded (absolute-form) requests and CONNECT tunnels are both
// recorded.
async function startProxy (t) {
  const seen = []
  const server = createServer((req, res) => {
    seen.push(req.headers)
    res.writeHead(407).end()
  })
  server.on('connect', (req, socket) => {
    seen.push(req.headers)
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  return { seen, url: `http://127.0.0.1:${server.address().port}` }
}

function withCredentials (url, user, pass) {
  const u = new URL(url)
  u.username = user
  u.password = pass
  return u.href
}

async function send (url, dispatcher) {
  const { statusCode, body } = await request(url, { dispatcher }).catch(err => ({ err }))
  await body?.dump()
  return statusCode
}

test('ProxyAgent does not write proxy credentials into the caller headers', async (t) => {
  const proxy = await startProxy(t)

  for (const opts of [
    { uri: withCredentials(proxy.url, 'user', 'pass') },
    { uri: proxy.url, token: 'Bearer secret' },
    { uri: proxy.url, auth: Buffer.from('user:pass').toString('base64') }
  ]) {
    const headers = { 'x-tenant': 't1' }
    const agent = new ProxyAgent({ ...opts, headers })
    t.after(() => agent.close())
    assert.deepStrictEqual(headers, { 'x-tenant': 't1' })
  }
})

test('ProxyAgents sharing a headers object send only their own credentials', async (t) => {
  const a = await startProxy(t)
  const b = await startProxy(t)

  const headers = { 'x-tenant': 't1' }
  const agentA = new ProxyAgent({ uri: a.url, token: 'Bearer secret-for-a', headers })
  const agentB = new ProxyAgent({ uri: b.url, headers })
  t.after(() => agentA.close())
  t.after(() => agentB.close())

  await send('https://target.example/', agentB)
  await send('https://target.example/', agentA)

  assert.strictEqual(b.seen.length, 1)
  assert.strictEqual(b.seen[0]['x-tenant'], 't1')
  assert.strictEqual(b.seen[0]['proxy-authorization'], undefined)

  assert.strictEqual(a.seen.length, 1)
  assert.strictEqual(a.seen[0]['x-tenant'], 't1')
  assert.strictEqual(a.seen[0]['proxy-authorization'], 'Bearer secret-for-a')

  assert.deepStrictEqual(headers, { 'x-tenant': 't1' })
})

test('EnvHttpProxyAgent with headers does not send one proxy\'s credentials to the other', async (t) => {
  clearProxyEnv(t)
  const a = await startProxy(t)
  const b = await startProxy(t)

  const headers = { 'x-tenant': 't1' }
  const agent = new EnvHttpProxyAgent({
    httpProxy: withCredentials(a.url, 'userA', 'passA'),
    httpsProxy: b.url,
    noProxy: '',
    headers
  })
  t.after(() => agent.close())

  await send('https://target.example/', agent)
  await send('http://target.example/', agent)

  assert.strictEqual(b.seen.length, 1)
  assert.strictEqual(b.seen[0]['x-tenant'], 't1')
  assert.strictEqual(b.seen[0]['proxy-authorization'], undefined)

  assert.strictEqual(a.seen.length, 1)
  assert.strictEqual(a.seen[0]['x-tenant'], 't1')
  assert.strictEqual(a.seen[0]['proxy-authorization'], basic('userA', 'passA'))

  assert.deepStrictEqual(headers, { 'x-tenant': 't1' })
})

test('EnvHttpProxyAgent with headers sends each proxy its own credentials', async (t) => {
  clearProxyEnv(t)
  const a = await startProxy(t)
  const b = await startProxy(t)

  const agent = new EnvHttpProxyAgent({
    httpProxy: withCredentials(a.url, 'userA', 'passA'),
    httpsProxy: withCredentials(b.url, 'userB', 'passB'),
    noProxy: '',
    headers: { 'x-tenant': 't1' }
  })
  t.after(() => agent.close())

  await send('http://target.example/', agent)
  await send('https://target.example/', agent)

  assert.strictEqual(a.seen.length, 1)
  assert.strictEqual(a.seen[0]['proxy-authorization'], basic('userA', 'passA'))

  assert.strictEqual(b.seen.length, 1)
  assert.strictEqual(b.seen[0]['proxy-authorization'], basic('userB', 'passB'))
})

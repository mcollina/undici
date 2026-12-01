'use strict'

const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const https = require('node:https')
const { Agent, interceptors, request } = require('../..')

// The fixture certificate is issued to `agent1` only. The redirect target is
// reached as `b.test`, so a correct TLS check must reject its certificate.
const key = readFileSync(join(__dirname, '..', 'fixtures', 'key.pem'))
const cert = readFileSync(join(__dirname, '..', 'fixtures', 'cert.pem'))
const ca = readFileSync(join(__dirname, '..', 'fixtures', 'ca.pem'))

const lookup = (_hostname, opts, cb) => opts?.all
  ? cb(null, [{ address: '127.0.0.1', family: 4 }])
  : cb(null, '127.0.0.1', 4)
const dnsLookup = (_origin, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4, ttl: 1000 }])

async function listen (handler) {
  const server = https.createServer({ key, cert }, handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  after(() => server.close())
  return server
}

async function setup () {
  const target = await listen((req, res) => res.end('target'))
  const first = await listen((req, res) => {
    if (req.url === '/same-origin') {
      res.writeHead(302, { location: '/landing' })
      res.end()
      return
    }
    if (req.url === '/landing') {
      res.end('landing')
      return
    }
    res.writeHead(302, { location: `https://b.test:${target.address().port}/` })
    res.end()
  })
  return { target, first }
}

function agent (...extra) {
  const dispatcher = new Agent({ connect: { ca, lookup } })
    .compose(interceptors.redirect({ maxRedirections: 2 }), ...extra)
  after(() => dispatcher.close())
  return dispatcher
}

test('a request servername is not used to verify a cross-origin redirect target', async () => {
  const { first } = await setup()

  await assert.rejects(
    request(`https://127.0.0.1:${first.address().port}/`, { dispatcher: agent(), servername: 'agent1' }),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
  )
})

test('the dns interceptor servername is not used to verify a cross-origin redirect target', async () => {
  const { first } = await setup()

  await assert.rejects(
    request(`https://agent1:${first.address().port}/`, { dispatcher: agent(interceptors.dns({ lookup: dnsLookup })) }),
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }
  )
})

test('a request servername is kept for a same-origin redirect', async () => {
  const { first } = await setup()

  const res = await request(`https://127.0.0.1:${first.address().port}/same-origin`, { dispatcher: agent(), servername: 'agent1' })
  assert.equal(res.statusCode, 200)
  assert.equal(await res.body.text(), 'landing')
})

test('a request servername is kept for a same-origin redirect when origin is a URL', async () => {
  const { first } = await setup()

  const res = await agent().request({
    origin: new URL(`https://127.0.0.1:${first.address().port}`),
    path: '/same-origin',
    method: 'GET',
    servername: 'agent1'
  })
  assert.equal(res.statusCode, 200)
  assert.equal(await res.body.text(), 'landing')
})

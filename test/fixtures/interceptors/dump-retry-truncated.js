'use strict'

const net = require('node:net')
const {
  Agent,
  interceptors: { dump, retry },
  request
} = require('../../..')

// A server that announces a large content-length, sends a small prefix and
// then closes the connection. This truncates the response body while a
// BodyReadable is being dumped, which used to leave an undefined abort reason
// that, when composed with the retry interceptor, crashed the Node.js process
// with an unhandled 'error' event on the internal Client.
const server = net.createServer((socket) => {
  socket.on('error', () => {})
  socket.once('data', () => {
    socket.write(
      'HTTP/1.1 200 OK\r\ncontent-length: 200000\r\n\r\n' +
        'x'.repeat(1000)
    )
    setTimeout(() => socket.end(), 100)
  })
})

server.listen(0, '127.0.0.1', async () => {
  const agent = new Agent().compose(dump(), retry())
  try {
    const { body } = await request(
      `http://127.0.0.1:${server.address().port}/`,
      { dispatcher: agent }
    )
    await body.dump()
  } catch (err) {
    // The error (if any) must be caught here, not escape as an unhandled
    // 'error' event on the internal Client. If it does escape, the process
    // terminates here with a non-zero status and never prints the marker.
    console.log('request failed (expected, recoverable):', err.code)
  }

  // Give the truncated socket time to close so the error path is exercised,
  // then tear everything down so the process can exit naturally.
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await agent.close()
  server.close()
  console.log('process survived')
})

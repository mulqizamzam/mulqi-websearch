/**
 * Proxy egress locks: `config.proxies` routes the plugin's HTTP through an
 * operator-supplied proxy (the Cloudflare WARP `warp-proxy` case); with
 * no proxies the global dispatcher is untouched and traffic goes direct.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { fakeContext, loadPlugin, startServer, closeServer } from './helpers.mjs'

/**
 * A minimal CONNECT-tunnel proxy that records every target it was asked to
 * reach. undici's ProxyAgent tunnels even plain-HTTP targets with
 * CONNECT, so the fixture tunnels to the real upstream: the plugin sees
 * the upstream's own body, and the routing proof is the log entry.
 */
function startProxy() {
  const log = []
  const server = net.createServer((client) => {
    let head = ''
    let upstream = null
    let piping = false
    client.on('data', (chunk) => {
      if (piping) { upstream?.write(chunk); return }
      head += chunk.toString('binary')
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) return
      const requestHead = head.slice(0, end + 4)
      head = ''
      const first = requestHead.split('\r\n')[0]
      const verb = first.split(' ')[0].toUpperCase()
      const target = first.split(' ')[1]
      let dest
      let forwardText = null
      if (verb === 'CONNECT') {
        dest = target
      } else {
        // Absolute-URI request: rewrite to origin form for the upstream.
        // Test requests carry no body, so the head is the whole request.
        const origin = new URL(target)
        dest = origin.host
        forwardText = requestHead.replace(target, origin.pathname + origin.search)
      }
      log.push(verb + ' ' + target)
      const [host, port] = dest.split(':')
      upstream = net.connect(Number(port), host, () => {
        if (verb === 'CONNECT') client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        piping = true
        if (forwardText !== null) upstream.write(forwardText)
        upstream.on('data', (data) => client.write(data))
      })
      upstream.on('error', () => client.destroy())
    })
    client.on('error', () => upstream?.destroy())
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, log, port: server.address().port }))
  })
}

async function stopProxy(proxy) {
  proxy.server.closeAllConnections?.()
  await new Promise((resolve) => proxy.server.close(resolve))
}

async function withRestoredDispatcher(fn) {
  // The proxy effect mutates the process-wide undici dispatcher; always
  // restore it, even on assertion failure, so sibling tests see the
  // default dispatcher again.
  const undici = await import('undici')
  const before = undici.getGlobalDispatcher()
  try {
    await fn()
  } finally {
    undici.setGlobalDispatcher(before)
  }
}

test('config.proxies routes the fetch provider through the proxy', async () => {
  await withRestoredDispatcher(async function () {
    const upstream = await startServer((request, response) => {
      response.setHeader('content-type', 'text/plain')
      response.end('UPSTREAM-BODY')
    })
    const proxy = await startProxy()
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      proxies: ['http://127.0.0.1:' + proxy.port],
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0, fetchCacheTtlMs: 0,
    })
    try {
      const result = await registered.fetch[0].fetch({ url: 'http://127.0.0.1:' + upstream.port + '/' }, undefined)
      assert.equal(result.statusCode, 200)
      assert.equal(result.body.content, 'UPSTREAM-BODY', 'the tunnel must reach the upstream itself')
      assert.deepEqual(proxy.log, ['CONNECT 127.0.0.1:' + upstream.port], 'the request must travel through the proxy')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      await stopProxy(proxy)
      await closeServer(upstream.server)
    }
  })
})

test('no proxies leaves the proxy idle and traffic direct', async () => {
  await withRestoredDispatcher(async function () {
    const upstream = await startServer((request, response) => {
      response.setHeader('content-type', 'text/plain')
      response.end('UPSTREAM-BODY')
    })
    const proxy = await startProxy()
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0, fetchCacheTtlMs: 0,
    })
    try {
      const result = await registered.fetch[0].fetch({ url: 'http://127.0.0.1:' + upstream.port + '/' }, undefined)
      assert.equal(result.body.content, 'UPSTREAM-BODY')
      assert.deepEqual(proxy.log, [], 'the proxy must see no traffic when proxies are unset')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      await stopProxy(proxy)
      await closeServer(upstream.server)
    }
  })
})

test('an invalid proxy entry fails the load with an actionable error', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  for (const bad of ['file:///etc/hosts', 'not a url', '']) {
    assert.throws(
      () => mod.apply(ctx, { proxies: [bad] }),
      (error) => /config\.proxies/.test(error.message),
      'expected an actionable proxy error for: ' + bad,
    )
  }
  assert.equal(registered.tools.length, 0, 'a failed apply must register nothing')
})

test('the proxy dispatcher is restored after disposal', async () => {
  const undici = await import('undici')
  const defaultDispatcher = undici.getGlobalDispatcher()
  await withRestoredDispatcher(async function () {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { proxies: ['http://127.0.0.1:65535'], networkPolicy: { allowPrivateHosts: true } })
    assert.notEqual(undici.getGlobalDispatcher(), defaultDispatcher, 'apply must swap the dispatcher')
    for (const cleanup of registered.cleansups) cleanup()
    assert.equal(undici.getGlobalDispatcher(), defaultDispatcher, 'disposal must restore the default dispatcher')
  })
})

/**
 * Proxy egress locks: `config.proxies` routes the plugin's HTTP through an
 * operator-supplied proxy (the Cloudflare WARP `warp-proxy` case); with
 * no proxies the global dispatcher is untouched and traffic goes direct.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fakeContext, loadPlugin, startServer, closeServer } from './helpers.mjs'
import { isLoopbackHostname } from '../lib/proxy.js'

// The egress log lives under $DSH_HOME/logs; keep test runs out of the real
// home directory and assert against this sandbox instead.
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'mulqi-egress-'))
process.env.DSH_HOME = DSH_HOME
test.after(function () {
  fs.rmSync(DSH_HOME, { recursive: true, force: true })
})

/**
 * A minimal CONNECT-tunnel proxy that records every target it was asked to
 * reach. undici's ProxyAgent tunnels even plain-HTTP targets with
 * CONNECT, so the fixture always tunnels to the local upstream: the plugin
 * sees the upstream's own body, and the routing proof is the log entry.
 *
 * `target` (host:port) is what the proxy actually connects to. It is
 * independent of the CONNECT target so a test can ask for an unroutable
 * public address (192.0.2.0/24, TEST-NET-1): a body can only arrive through
 * the tunnel, which makes "the proxy was used" a fact and not a log detail.
 */
function startProxy(target) {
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
      const asked = first.split(' ')[1]
      let forwardText = null
      if (verb !== 'CONNECT') {
        // Absolute-URI request: rewrite to origin form for the upstream.
        // Test requests carry no body, so the head is the whole request.
        const origin = new URL(asked)
        forwardText = requestHead.replace(asked, origin.pathname + origin.search)
      }
      log.push(verb + ' ' + asked)
      const [host, port] = target.split(':')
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
    const proxy = await startProxy('127.0.0.1:' + upstream.port)
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      proxies: ['http://127.0.0.1:' + proxy.port],
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0, fetchCacheTtlMs: 0,
    })
    try {
      // 192.0.2.0/24 is TEST-NET-1: a public literal that nothing routes.
      // Only the tunnel can deliver the body, so a 200 proves the proxy path.
      const result = await registered.fetch[0].fetch({ url: 'http://192.0.2.10:' + upstream.port + '/' }, undefined)
      assert.equal(result.statusCode, 200)
      assert.equal(result.body.content, 'UPSTREAM-BODY', 'the tunnel must reach the upstream itself')
      assert.deepEqual(proxy.log, ['CONNECT 192.0.2.10:' + upstream.port], 'the request must travel through the proxy')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      await stopProxy(proxy)
      await closeServer(upstream.server)
    }
  })
})

test('loopback traffic bypasses the proxy even while it is installed', async () => {
  // A process-wide proxy dispatcher must never tunnel DSH's own control
  // plane: a stalled tunnel under 127.0.0.1 turns every local call into an
  // instant connection error while the target itself is healthy.
  await withRestoredDispatcher(async function () {
    const upstream = await startServer((request, response) => {
      response.setHeader('content-type', 'text/plain')
      response.end('LOOPBACK-BODY')
    })
    const proxy = await startProxy('127.0.0.1:' + upstream.port)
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
      assert.equal(result.body.content, 'LOOPBACK-BODY')
      assert.deepEqual(proxy.log, [], 'loopback must never be handed to an egress proxy')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      await stopProxy(proxy)
      await closeServer(upstream.server)
    }
  })
})

test('a request outside the plugin scope is never tunneled', async () => {
  await withRestoredDispatcher(async function () {
    const upstream = await startServer(function (request, response) {
      response.setHeader('content-type', 'text/plain')
      response.end('VIA-PROXY')
    })
    const proxy = await startProxy('127.0.0.1:' + upstream.port)
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      proxies: ['http://127.0.0.1:' + proxy.port],
      networkPolicy: { allowPrivateHosts: true },
      fetchCacheTtlMs: 0,
    })
    try {
      // Same process, same global dispatcher, but not this plugin's async
      // work: the proxy must not see it. DSH's gateway and every other plugin
      // depend on this — the swap is process-wide, the routing is not.
      await assert.rejects(
        fetch('http://192.0.2.10:' + upstream.port + '/', { signal: AbortSignal.timeout(400) }),
      )
      assert.deepEqual(proxy.log, [], 'an outside request must not reach the proxy')

      const result = await registered.fetch[0].fetch({ url: 'http://192.0.2.10:' + upstream.port + '/' }, undefined)
      assert.equal(result.body.content, 'VIA-PROXY')
      assert.equal(proxy.log.length, 1, 'the plugin\'s own fetch still tunnels')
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

test('repeated activation cannot leave a disposed proxy installed', async () => {
  // A config reload can activate twice; if the second activate captured this
  // dispatcher as "previous", the restores would re-install closed pools and
  // break every later request.
  const undici = await import('undici')
  const defaultDispatcher = undici.getGlobalDispatcher()
  const { createProxyDispatcher } = await import('../lib/proxy.js')
  await withRestoredDispatcher(async function () {
    const wiring = createProxyDispatcher(['http://127.0.0.1:65535'])
    const first = wiring.activate()
    const second = wiring.activate()
    first()
    second()
    assert.equal(undici.getGlobalDispatcher(), defaultDispatcher, 'restores must land on the original dispatcher')
    wiring.dispose()
  })
})

test('a dispatcher swap is recorded in the egress log', async () => {
  await withRestoredDispatcher(async function () {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { proxies: ['http://127.0.0.1:65535'] })
    for (const cleanup of registered.cleansups) cleanup()
    const logPath = path.join(DSH_HOME, 'logs', 'mulqi-egress.log')
    assert.ok(fs.existsSync(logPath), 'the swap must leave a diagnostic trail')
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n')
    assert.match(lines.at(-1), /swap-out/, 'the restore is the newest entry')
    assert.ok(lines.some((line) => /swap-in[\s\S]*65535/.test(line)), 'the swap-in names the proxy it installs')
  })
})

test('a stalled explicit proxy fails fast instead of hanging for the fetch timeout', async () => {
  // An operator-supplied proxy that accepts the connection and never answers
  // used to burn the whole fetch timeout on every call. The guard turns that
  // into one bounded error that names the proxy.
  await withRestoredDispatcher(async function () {
    const sockets = new Set()
    const stalled = net.createServer(function (client) {
      sockets.add(client)
      client.on('error', function () {})
      client.on('close', function () { sockets.delete(client) })
    })
    await new Promise(function (resolve) { stalled.listen(0, '127.0.0.1', resolve) })
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      proxies: ['http://127.0.0.1:' + stalled.address().port],
      proxyGuardMs: 1_000,
      searchCacheTtlMs: 0, fetchCacheTtlMs: 0,
    })
    const startedAt = Date.now()
    try {
      await assert.rejects(
        registered.fetch[0].fetch({ url: 'http://192.0.2.10/' }, undefined),
        function (error) {
          assert.equal(error.code, 'MULQI_EGRESS_TIMEOUT')
          assert.match(error.message, /egress proxy http:\/\/127\.0\.0\.1:\d+ did not answer within 1000ms/)
          assert.match(error.message, /explicit proxies are not bypassed automatically/)
          return true
        },
      )
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed < 5_000, 'the guard must bound the attempt, elapsed ' + elapsed + 'ms')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      // net.Server has no closeAllConnections: destroy the held sockets first,
      // otherwise close() waits forever on the client the proxy never answered.
      for (const socket of sockets) socket.destroy()
      await new Promise(function (resolve) { stalled.close(resolve) })
    }
  })
})
test('search_stats reports the egress owner without leaking proxy credentials', async () => {
  await withRestoredDispatcher(async function () {
    const mod = await loadPlugin()
    const direct = fakeContext()
    mod.apply(direct.ctx, {})
    try {
      const stats = direct.registered.tools.find(function (tool) { return tool.name === 'search_stats' })
      assert.equal((await stats.execute({}, { signal: undefined })).egress.owner, 'direct')
    } finally {
      for (const cleanup of direct.registered.cleansups) cleanup()
    }
    const proxied = fakeContext()
    mod.apply(proxied.ctx, { proxies: ['http://user:secret@127.0.0.1:40001'] })
    try {
      const stats = proxied.registered.tools.find(function (tool) { return tool.name === 'search_stats' })
      const egress = (await stats.execute({}, { signal: undefined })).egress
      assert.equal(egress.owner, 'proxies')
      assert.deepEqual(egress.proxies, ['http://127.0.0.1:40001'], 'credentials must never reach a tool result')
      assert.equal(egress.active, 'http://127.0.0.1:40001')
      assert.equal(egress.count, 1)
      assert.equal(egress.guardMs, 8000)
    } finally {
      for (const cleanup of proxied.registered.cleansups) cleanup()
    }
  })
})
test('a dead pool member is skipped after its first failure', async () => {
  await withRestoredDispatcher(async function () {
    const upstream = await startServer(function (request, response) {
      response.setHeader('content-type', 'text/plain')
      response.end('VIA-LIVE-PROXY')
    })
    const live = await startProxy('127.0.0.1:' + upstream.port)
    // A bound-then-closed port is a deterministic refused connection.
    const probeServer = net.createServer()
    await new Promise(function (resolve) { probeServer.listen(0, '127.0.0.1', resolve) })
    const deadPort = probeServer.address().port
    await new Promise(function (resolve) { probeServer.close(resolve) })
    const deadUrl = 'http://127.0.0.1:' + deadPort
    const liveUrl = 'http://127.0.0.1:' + live.port
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      proxies: [deadUrl, liveUrl],
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0, fetchCacheTtlMs: 0,
    })
    try {
      // First call lands on the dead member and fails on its own merit.
      await assert.rejects(
        registered.fetch[0].fetch({ url: 'http://192.0.2.10/' }, undefined),
        function (error) {
          assert.equal(error.code, 'MULQI_EGRESS_UNREACHABLE', 'a refused proxy is reported as such, not as a guard timeout')
          assert.match(error.message, /will not bypass an explicit proxy/)
          return true
        },
      )
      const stats = registered.tools.find(function (tool) { return tool.name === 'search_stats' })
      const afterFailure = await stats.execute({}, { signal: undefined })
      assert.deepEqual(afterFailure.egress.unhealthy, ['http://127.0.0.1:' + deadPort], 'the refused member is reported as down')

      // The next call rotates past the cooling member onto the live tunnel.
      const result = await registered.fetch[0].fetch({ url: 'http://192.0.2.11/' }, undefined)
      assert.equal(result.statusCode, 200)
      assert.equal(result.body.content, 'VIA-LIVE-PROXY')
      assert.equal(live.log.length, 1, 'only the live proxy served a request')
    } finally {
      for (const cleanup of registered.cleansups) cleanup()
      await stopProxy(live)
      await closeServer(upstream.server)
    }
  })
})

test('a fully cooling pool still attempts a member instead of refusing traffic', async () => {
  await withRestoredDispatcher(async function () {
    const probeServer = net.createServer()
    await new Promise(function (resolve) { probeServer.listen(0, '127.0.0.1', resolve) })
    const port = probeServer.address().port
    await new Promise(function (resolve) { probeServer.close(resolve) })
    const url = 'http://127.0.0.1:' + port
    const { createProxyDispatcher } = await import('../lib/proxy.js')
    const { runInEgressScope } = await import('../lib/egress-scope.js')
    const wiring = createProxyDispatcher([url])
    const restore = wiring.activate()
    try {
      // Only the plugin's own async work is routed; the scope is the contract.
      await assert.rejects(runInEgressScope(function () { return fetch('http://192.0.2.10/') }))
      assert.equal(wiring.poolState()[0].down, true)
      // Skipping is an optimization, never a gate: with every member down the
      // request is still attempted and fails on the connection, not on policy.
      await assert.rejects(runInEgressScope(function () { return fetch('http://192.0.2.10/') }))
    } finally {
      restore()
      wiring.dispose()
    }
  })
})

test('a cooling member returns to rotation when its cooldown expires', async () => {
  await withRestoredDispatcher(async function () {
    const probeServer = net.createServer()
    await new Promise(function (resolve) { probeServer.listen(0, '127.0.0.1', resolve) })
    const port = probeServer.address().port
    await new Promise(function (resolve) { probeServer.close(resolve) })
    let clock = 1_000
    const { createProxyDispatcher } = await import('../lib/proxy.js')
    const { runInEgressScope } = await import('../lib/egress-scope.js')
    const wiring = createProxyDispatcher(['http://127.0.0.1:' + port], {
      now: function () { return clock },
      cooldownMs: 5_000,
    })
    const restore = wiring.activate()
    try {
      await assert.rejects(runInEgressScope(function () { return fetch('http://192.0.2.10/') }))
      const down = wiring.poolState()[0]
      assert.equal(down.down, true)
      assert.equal(down.retryInMs, 5_000)
      clock += 5_001
      const back = wiring.poolState()[0]
      assert.equal(back.down, false, 'the cooldown, not a manual reset, restores the member')
      assert.equal(back.retryInMs, 0)
    } finally {
      restore()
      wiring.dispose()
    }
  })
})
test('loopback detection covers every host form undici hands over', () => {
  for (const host of ['127.0.0.1', '127.9.9.9', 'localhost', 'api.localhost', '0.0.0.0', '::1', '[::1]',
    '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1', '[::ffff:7f00:1]']) {
    assert.equal(isLoopbackHostname(host), true, host + ' is loopback')
  }
  for (const host of ['', 'example.com', '10.0.0.1', '192.0.2.10', '::', '2001:db8::1', 'not.localhost.example']) {
    assert.equal(isLoopbackHostname(host), false, JSON.stringify(host) + ' is not loopback')
  }
})

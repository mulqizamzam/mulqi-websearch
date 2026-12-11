/**
 * WARP egress locks: the plugin owns its Cloudflare WARP proxy usage.
 * - mode parsing never mistakes a tunnel mode for the safe proxy mode,
 * - a live endpoint is used, a dead one falls back to the direct path,
 * - repair only ever asks for proxy mode (a tunnel would fight Tailscale).
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import {
  parseWarpMode,
  warpProxyCandidates,
  probeHttpProxy,
  ensureWarpProxy,
  runCommand,
  MAX_COMMAND_OUTPUT_CHARS,
} from '../lib/warp.js'
import { normalizeWarpConfig, createEgressManager } from '../lib/index.js'
import { loadPlugin, fakeContext, startServer, closeServer } from './helpers.mjs'

function startTunnelProxy(log, control = { closed: false }) {
  const server = net.createServer((client) => {
    if (control.closed) { client.destroy(); return }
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
      let dest = target
      let forwardText = null
      if (verb !== 'CONNECT') {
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
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

async function stopTunnelProxy(proxy) {
  proxy.server.closeAllConnections?.()
  await new Promise((resolve) => proxy.server.close(resolve))
}

test('parseWarpMode: proxy mode is never read as a tunnel', () => {
  assert.equal(parseWarpMode('(consumer overrides)\tMode: WarpProxy on port 40001'), 'proxy')
  assert.equal(parseWarpMode('(default)\tMode: Warp'), 'tunnel')
  assert.equal(parseWarpMode('Mode: WarpWithDnsOverHttps'), 'tunnel')
  assert.equal(parseWarpMode('Mode: WarpWithDnsOverTls'), 'tunnel')
  assert.equal(parseWarpMode('Mode: TunnelOnly'), 'tunnel')
  assert.equal(parseWarpMode('nothing useful here'), 'unknown')
  assert.equal(parseWarpMode(''), 'absent')
  assert.equal(parseWarpMode(undefined), 'absent')
})

test('warpProxyCandidates: explicit URL wins, defaults are probed in order', () => {
  assert.deepEqual(warpProxyCandidates({}), ['http://127.0.0.1:40001/', 'http://127.0.0.1:40000/'])
  assert.deepEqual(warpProxyCandidates({ warpPorts: [40002, 40002, 40003] }), ['http://127.0.0.1:40002/', 'http://127.0.0.1:40003/'])
  assert.deepEqual(warpProxyCandidates({ warpProxyUrl: 'http://127.0.0.1:4999' }), ['http://127.0.0.1:4999/'])
  assert.throws(() => warpProxyCandidates({ warpProxyUrl: 'socks5://x' }), /unsupported scheme/)
  assert.throws(() => warpProxyCandidates({ warpProxyUrl: 'not a url' }), /not a URL/)
  assert.throws(() => warpProxyCandidates({ warpPorts: [70000] }), /not a TCP port/)
})

test('normalizeWarpConfig: opt-in, mutually exclusive with proxies, clamped', () => {
  assert.deepEqual(normalizeWarpConfig({}), { enabled: false })
  const on = normalizeWarpConfig({ warp: true })
  assert.equal(on.enabled, true)
  assert.equal(on.repair, false)
  assert.equal(on.retryMs, 60_000)
  assert.equal(normalizeWarpConfig({ warp: 'auto', warpRetryMs: 1 }).retryMs, 5_000)
  assert.throws(() => normalizeWarpConfig({ warp: true }, { proxies: ['http://127.0.0.1:1'] }), /mutually exclusive/)
})

test('createEgressManager: swaps the dispatcher only while the endpoint answers', async () => {
  const calls = []
  let answer = 'http://127.0.0.1:40001/'
  const manager = createEgressManager({ enabled: true, candidates: ['http://127.0.0.1:40001/'], retryMs: 60_000, repair: false }, {
    ensureWarpProxy: async function () { calls.push('ensure'); return { url: answer, mode: 'proxy' } },
    createProxyDispatcher: function (urls) {
      calls.push('dispatcher:' + urls.join(','))
      return {
        activate: function () { calls.push('activate'); return function () { calls.push('restore') } },
        dispose: function () { calls.push('dispose') },
      }
    },
  })
  assert.equal(await manager.refresh(false), 'http://127.0.0.1:40001/')
  assert.deepEqual(calls, ['ensure', 'dispatcher:http://127.0.0.1:40001/', 'activate'])
  // Within the TTL nothing is re-probed.
  assert.equal(await manager.refresh(false), 'http://127.0.0.1:40001/')
  assert.equal(calls.filter((c) => c === 'ensure').length, 1)
  // Once the endpoint dies the dispatcher is restored and the direct path wins.
  answer = null
  assert.equal(await manager.refresh(true), null)
  assert.deepEqual(calls.slice(-2), ['restore', 'dispose'])
  manager.dispose()
})

test('probeHttpProxy: a live tunnel answers, a closed port does not', async () => {
  const log = []
  const proxy = await startTunnelProxy(log)
  const origin = await startServer(function (req, res) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok') })
  try {
    const probeUrl = 'http://127.0.0.1:' + origin.port + '/health'
    assert.equal(await probeHttpProxy('http://127.0.0.1:' + proxy.port, { probeUrl, timeoutMs: 4000 }), true)
    assert.ok(log.some((row) => row.startsWith('CONNECT 127.0.0.1:' + origin.port)))
  } finally {
    await stopTunnelProxy(proxy)
    await closeServer(origin.server)
  }
  assert.equal(await probeHttpProxy('http://127.0.0.1:1', { probeUrl: 'http://127.0.0.1:1/', timeoutMs: 1000 }), false)
})

test('ensureWarpProxy: a tunnel-mode WARP is refused, never hijacked', async () => {
  const exec = []
  const outcome = await ensureWarpProxy({
    candidates: ['http://127.0.0.1:40001/'],
    repair: true,
    probe: async function () { return false },
    runner: {
      settings: async function () { return { code: 0, stdout: '(default)\tMode: Warp\n', stderr: '' } },
      exec: async function (args) { exec.push(args.join(' ')); return { code: 0, stdout: '', stderr: '' } },
    },
  })
  assert.equal(outcome.url, null)
  assert.equal(outcome.mode, 'tunnel')
  assert.match(outcome.reason, /tunnel mode/)
  assert.deepEqual(exec, [])
})

test('ensureWarpProxy: repair asks for proxy mode, sets the port and connects', async () => {
  const exec = []
  let probes = 0
  const outcome = await ensureWarpProxy({
    candidates: ['http://127.0.0.1:40555/'],
    repair: true,
    probe: async function () { probes += 1; return probes > 1 },
    runner: {
      settings: async function () { return { code: 0, stdout: '(default)\tMode: WarpProxy on port 40001\n', stderr: '' } },
      exec: async function (args) { exec.push(args.join(' ')); return { code: 0, stdout: 'Success', stderr: '' } },
    },
  })
  assert.equal(outcome.repaired, true)
  assert.equal(outcome.url, 'http://127.0.0.1:40555/')
  assert.deepEqual(exec, [
    '--accept-tos mode proxy',
    '--accept-tos proxy port 40555',
    '--accept-tos connect',
  ])
})

test('ensureWarpProxy: a failing repair reports why instead of pretending', async () => {
  const outcome = await ensureWarpProxy({
    candidates: ['http://127.0.0.1:40001/'],
    repair: true,
    probe: async function () { return false },
    runner: {
      settings: async function () { return { code: 0, stdout: 'Mode: WarpProxy on port 40001', stderr: '' } },
      exec: async function () { return { code: 1, stdout: '', stderr: 'sudo: a password is required', error: null } },
    },
  })
  assert.equal(outcome.url, null)
  assert.match(outcome.reason, /failed/)
  assert.match(outcome.reason, /password is required/)
})

test('createEgressManager: invalidate withdraws a dead endpoint without a probe', async () => {
  const calls = []
  const manager = createEgressManager({ enabled: true, candidates: ['http://127.0.0.1:40001/'], retryMs: 60_000, repair: false }, {
    ensureWarpProxy: async function () { calls.push('ensure'); return { url: 'http://127.0.0.1:40001/', mode: 'proxy' } },
    createProxyDispatcher: function (urls) {
      return {
        activate: function () { calls.push('activate'); return function () { calls.push('restore:' + urls[0]) } },
        dispose: function () { calls.push('dispose') },
      }
    },
  })
  await manager.refresh(false)
  assert.equal(manager.url(), 'http://127.0.0.1:40001/')
  assert.equal(manager.invalidate('guard timeout'), true)
  assert.equal(manager.url(), null)
  assert.deepEqual(calls.slice(-2), ['restore:http://127.0.0.1:40001/', 'dispose'], 'the dispatcher must be restored')
  assert.equal(manager.invalidate('again'), false, 'a second invalidate has nothing to withdraw')
  assert.equal(calls.filter((c) => c === 'ensure').length, 1, 'invalidate must not probe')
  manager.dispose()
})

test('apply: warp and proxies cannot both own the dispatcher', async () => {
  const undici = await import('undici')
  const before = undici.getGlobalDispatcher()
  const plugin = await loadPlugin()
  const { ctx, registered } = fakeContext()
  assert.throws(function () {
    plugin.apply(ctx, { warp: true, proxies: ['http://127.0.0.1:40001'] })
  }, /mutually exclusive/)
  assert.equal(undici.getGlobalDispatcher(), before, 'a rejected config must not leave a dispatcher installed')
  assert.equal(registered.cleansups.length, 0, 'a rejected config must not register cleanups')
})
test('apply: warp routes the fetch provider through the resolved endpoint', async () => {
  const undici = await import('undici')
  const before = undici.getGlobalDispatcher()
  const log = []
  const upstream = await startServer(function (request, response) {
    response.setHeader('content-type', 'text/plain')
    response.end('WARP-BODY')
  })
  const proxy = await startTunnelProxy(log)
  const plugin = await loadPlugin()
  const { ctx, registered } = fakeContext()
  plugin.apply(ctx, {
    warp: true,
    warpProxyUrl: 'http://127.0.0.1:' + proxy.port,
    warpProbeUrl: 'http://127.0.0.1:' + upstream.port + '/health',
    networkPolicy: { allowPrivateHosts: true },
    searchCacheTtlMs: 0,
    fetchCacheTtlMs: 0,
  })
  try {
    const result = await registered.fetch[0].fetch({ url: 'http://127.0.0.1:' + upstream.port + '/page' }, undefined)
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.content, 'WARP-BODY')
    assert.ok(log.some((row) => row === 'CONNECT 127.0.0.1:' + upstream.port), 'fetch must travel through the WARP endpoint')
  } finally {
    for (const cleanup of registered.cleansups) cleanup()
    undici.setGlobalDispatcher(before)
    await stopTunnelProxy(proxy)
    await closeServer(upstream.server)
  }
})
test('apply: a tunnel that dies inside the TTL window fails over to direct', async () => {
  const undici = await import('undici')
  const before = undici.getGlobalDispatcher()
  const log = []
  const upstream = await startServer(function (request, response) {
    response.setHeader('content-type', 'text/plain')
    response.end('DIRECT-OK')
  })
  const control = { closed: false }
  const proxy = await startTunnelProxy(log, control)
  const plugin = await loadPlugin()
  const { ctx, registered } = fakeContext()
  plugin.apply(ctx, {
    warp: true,
    warpProxyUrl: 'http://127.0.0.1:' + proxy.port,
    warpProbeUrl: 'http://127.0.0.1:' + upstream.port + '/health',
    warpRetryMs: 60_000,
    warpGuardMs: 1_000,
    networkPolicy: { allowPrivateHosts: true },
    fetchCacheTtlMs: 0,
  })
  const url = 'http://127.0.0.1:' + upstream.port + '/page'
  try {
    const first = await registered.fetch[0].fetch({ url }, undefined)
    assert.equal(first.body.content, 'DIRECT-OK')
    const throughTunnel = log.length
    assert.ok(throughTunnel >= 1, 'the first fetch must travel through the tunnel')
    // Kill the tunnel behaviour without letting the TTL expire: only the failure
    // path can discover the endpoint is gone.
    control.closed = true
    const startedAt = Date.now()
    const second = await registered.fetch[0].fetch({ url }, undefined)
    assert.ok(Date.now() - startedAt < 15_000, 'a dead tunnel must cost one guard window, not the fetch timeout')
    assert.equal(second.statusCode, 200)
    assert.equal(second.body.content, 'DIRECT-OK', 'the retry must use the direct dispatcher')
    assert.equal(log.length, throughTunnel, 'the dead tunnel must not be retried')
  } finally {
    for (const cleanup of registered.cleansups) cleanup()
    undici.setGlobalDispatcher(before)
    await stopTunnelProxy(proxy)
    await closeServer(upstream.server)
  }
})

// The repair path runs real processes through runCommand; these lock its
// contract with `node -e` children so no external binary is required.
const NODE = process.execPath

test('runCommand captures stdout, the exit code, and stderr', async () => {
  const ok = await runCommand(NODE, ['-e', 'process.stdout.write("hi")'], { timeoutMs: 10_000 })
  assert.equal(ok.code, 0)
  assert.equal(ok.stdout, 'hi')
  assert.equal(ok.error, null)
  assert.equal(ok.truncated, undefined)

  const failed = await runCommand(NODE, ['-e', 'process.stderr.write("boom"); process.exit(3)'], { timeoutMs: 10_000 })
  assert.equal(failed.code, 3)
  assert.equal(failed.stderr, 'boom')
  assert.equal(failed.error, null)
})

test('runCommand kills a hanging command at the deadline', async () => {
  const startedAt = Date.now()
  const result = await runCommand(NODE, ['-e', 'setTimeout(function () {}, 10000)'], { timeoutMs: 300 })
  const elapsed = Date.now() - startedAt
  assert.equal(result.code, null)
  assert.equal(result.error, 'timeout after 300ms')
  assert.ok(elapsed < 3_000, 'the deadline must bound the wait, elapsed ' + elapsed + 'ms')
})

test('runCommand reports a missing binary instead of throwing', async () => {
  const result = await runCommand('mulqi-no-such-binary-xyz', [], { timeoutMs: 5_000 })
  assert.equal(result.code, null)
  assert.match(result.error, /ENOENT/)
})

test('runCommand caps captured output and says so', async () => {
  const result = await runCommand(
    NODE,
    ['-e', 'process.stdout.write("x".repeat(' + (MAX_COMMAND_OUTPUT_CHARS + 50_000) + '))'],
    { timeoutMs: 20_000 },
  )
  assert.equal(result.code, 0)
  assert.equal(result.stdout.length, MAX_COMMAND_OUTPUT_CHARS)
  assert.equal(result.truncated, true)
})
// A TTL re-probe spends real seconds in `warp-cli` and endpoint probes. It
// must never be charged to the search that triggered it.
const { refreshEgressWithin } = await import('../lib/index.js')

test('refreshEgressWithin bounds a hanging probe and keeps the result when fast', async () => {
  const startedAt = Date.now()
  const hung = await refreshEgressWithin({ enabled: true, refresh: function () { return new Promise(function () {}) } }, 150)
  assert.equal(hung, null)
  assert.ok(Date.now() - startedAt < 1_500, 'the bound must end the wait')

  const fast = await refreshEgressWithin({ enabled: true, refresh: async function () { return 'http://127.0.0.1:40001/' } }, 5_000)
  assert.equal(fast, 'http://127.0.0.1:40001/')

  const failing = await refreshEgressWithin({ enabled: true, refresh: async function () { throw new Error('probe failed') } }, 5_000)
  assert.equal(failing, null, 'a failed probe falls back to direct, never throws')
})

test('refreshEgressWithin is a no-op when WARP is not the egress owner', async () => {
  let called = 0
  const url = await refreshEgressWithin({ enabled: false, refresh: function () { called += 1 } }, 5_000)
  assert.equal(url, null)
  assert.equal(called, 0)
})

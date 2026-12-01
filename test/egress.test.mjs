/**
 * Egress-health regressions: failure taxonomy, block quarantine, tier order.
 *
 * Measured motivation (2026-12-02, datacenter IP): DuckDuckGo answers 202
 * anti-bot in ~150ms but the old retry loop spent ~3.4s on it, and the ring
 * reached a working quota engine only after walking every blocked scraper.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const egressUrl = new URL('../lib/egress.js', import.meta.url).href
const schedulerUrl = new URL('../lib/scheduler.js', import.meta.url).href

test('failure classifier separates refusals from transient errors', async () => {
  const { classifyEngineFailure, BLOCKED, FAILED } = await import(egressUrl)
  const blocked = (message, code) => Object.assign(new Error(message), code ? { code } : {})
  for (const error of [
    blocked('rate limited', 'MULQI_BLOCKED'),
    blocked('x', 'MULQI_BLOCKED'),
    Object.assign(blocked('anti-bot'), { blocked: true }),
    blocked('DuckDuckGo is rate-limited right now (anti-bot challenge, usually temporary) - another engine will be tried'),
    blocked('all SearXNG instances failed: https://opnxng.com: HTTP 429; https://priv.au: HTTP 429'),
    blocked('TinyFish API error (HTTP 403)'),
    blocked('verifying your browser... challenge page'),
  ]) {
    assert.equal(classifyEngineFailure(error), BLOCKED, error.message)
  }
  for (const error of [
    blocked('boom'),
    blocked('HTTP 500 from https://example.test'),
    blocked('search timed out after 5000ms', 'MULQI_ABORTED'),
    blocked('fetch failed: ECONNRESET'),
    null,
  ]) {
    assert.equal(classifyEngineFailure(error), FAILED, String(error && error.message))
  }
})

const makeBackend = (id, tier, run, timeoutMs = 2_000) => ({ id, label: id, group: 'test', tier, time: false, timeoutMs, run })
const ok = () => ({ sources: [{ url: 'https://example.test/' }], truncated: false })
const boom = () => { throw new Error('boom') }
const refused = () => { throw Object.assign(new Error('anti-bot challenge'), { code: 'MULQI_BLOCKED' }) }

test('a blocked engine is quarantined for minutes, not seconds', async () => {
  const { RoundRobinScheduler } = await import(schedulerUrl)
  const scheduler = new RoundRobinScheduler([makeBackend('blocked', 'scraper', refused)], { maxAttempts: 1 })
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}), (error) => error.code === 'MULQI_ALL_BACKENDS_FAILED')
  const row = scheduler.snapshot({})[0]
  assert.ok(row.coolingMs > 25 * 60_000, 'a refusal must quarantine ~30min, got ' + row.coolingMs)
  assert.equal(row.blockedCount, 1)
  assert.ok(row.lastBlockedAt > 0)
  assert.equal(scheduler.isEgressSuspicious(), false, 'one blocked scraper is not enough for egress suspicion')

  const transient = new RoundRobinScheduler([makeBackend('flaky', 'scraper', boom)], { maxAttempts: 1 })
  await assert.rejects(() => transient.search({ query: 'q' }, {}, {}))
  const short = transient.snapshot({})[0]
  assert.ok(short.coolingMs > 0 && short.coolingMs <= 30_000, 'a transient failure keeps the 30s base, got ' + short.coolingMs)
  assert.equal(short.blockedCount, 0)
})

test('consecutive refusals double the quarantine up to the cap', async () => {
  const { RoundRobinScheduler } = await import(schedulerUrl)
  const scheduler = new RoundRobinScheduler([makeBackend('blocked', 'scraper', refused)], {
    maxAttempts: 1, blockedCooldownBaseMs: 60_000, blockedCooldownMaxMs: 240_000,
  })
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}))
  scheduler.state('blocked').blockedUntil = 0 // simulate the window expiring
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}))
  assert.equal(scheduler.state('blocked').blockedCount, 2)
  assert.ok(scheduler.state('blocked').blockedUntil - Date.now() > 100_000, 'second refusal must double the delay')
  scheduler.state('blocked').blockedUntil = 0
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}))
  assert.equal(scheduler.state('blocked').blockedUntil - Date.now() <= 240_000, true, 'cap must hold')
})

test('free-api engines are tried before scrapers regardless of the ring cursor', async () => {
  const { RoundRobinScheduler } = await import(schedulerUrl)
  const backends = [
    makeBackend('scraper-a', 'scraper', ok),
    makeBackend('free-api', 'free-api', ok),
    makeBackend('paid', 'paid', ok),
  ]
  const scheduler = new RoundRobinScheduler(backends, { maxAttempts: 3 })
  for (let i = 0; i < 3; i += 1) {
    const result = await scheduler.search({ query: 'q' + i }, {}, {})
    assert.equal(result.backend, 'free-api', 'call ' + i + ' must start at the free-api tier')
  }
  // An explicit engine still wins over the tier order.
  const forced = await scheduler.search({ query: 'forced', engine: 'paid' }, {}, {})
  assert.equal(forced.backend, 'paid')
})

test('two blocked scrapers mark the egress suspicious and scrapers move last', async () => {
  const { RoundRobinScheduler } = await import(schedulerUrl)
  const backends = [
    makeBackend('scraper-a', 'scraper', refused),
    makeBackend('scraper-b', 'scraper', refused),
    makeBackend('paid', 'paid', ok),
  ]
  const scheduler = new RoundRobinScheduler(backends, { maxAttempts: 3 })
  // Two refusals inside the window are the actual signal, so record them
  // directly (the search path that produces them is covered above).
  const blockedError = () => Object.assign(new Error('anti-bot challenge'), { code: 'MULQI_BLOCKED' })
  scheduler.markFail('scraper-a', blockedError())
  scheduler.markFail('scraper-b', blockedError())
  assert.equal(scheduler.isEgressSuspicious(), true, 'two refusals inside the window = suspicious egress')
  // Scrapers are healthy again (their quarantine window expired): suspicion
  // alone must keep them behind the paid quota engine.
  for (const id of ['scraper-a', 'scraper-b']) scheduler.state(id).blockedUntil = 0
  const queue = scheduler.order({ query: 'q1' }, {})
  assert.equal(queue[0].tier, 'paid', 'suspicious egress puts the paid quota engine first')
  assert.deepEqual(queue.slice(1).map((b) => b.tier), ['scraper', 'scraper'], 'every scraper moves behind it')
})

test('an anti-bot response is not retried inside one attempt', async () => {
  const freeSearch = await import('dsh-free-search')
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return { ok: true, status: 202, headers: { get: () => 'text/html' }, text: async () => '<html>anomaly</html>' }
  }
  try {
    await assert.rejects(
      () => freeSearch.searchDdgHtml('q', 5, {}, undefined),
      (error) => error.code === 'MULQI_BLOCKED' && error.blocked === true && /anti-bot/.test(error.message),
    )
    assert.equal(calls, 1, 'a 202 must not be retried (old loop burned 3 requests + 2 sleeps)')
  } finally {
    globalThis.fetch = original
  }
})

test('snapshot exposes tier and block counters for diagnostics', async () => {
  const { RoundRobinScheduler } = await import(schedulerUrl)
  const scheduler = new RoundRobinScheduler([makeBackend('scraper-a', 'scraper', refused), makeBackend('free-api', 'free-api', ok)], { maxAttempts: 2 })
  await scheduler.search({ query: 'q', engine: 'scraper-a' }, {}, {})
  const rows = scheduler.snapshot({})
  const scraper = rows.find((row) => row.id === 'scraper-a')
  assert.equal(scraper.tier, 'scraper')
  assert.equal(scraper.blockedCount, 1)
  assert.ok(scraper.coolingMs > 0)
  assert.equal(rows.find((row) => row.id === 'free-api').tier, 'free-api')
})
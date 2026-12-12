/**
 * Engine cooldowns and the server's own `Retry-After`.
 *
 * A refusal that names its retry time knows better than the backoff curve in
 * both directions: a quota API that says 60 was benched for 30 minutes before,
 * and one that says 3600 was hammered after thirty. Everything here runs
 * offline against a stubbed fetch.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { BACKENDS, resetSearxngDead, searxngDeadSnapshot, searxngSearch } from '../lib/backends.js'
import { MIN_RETRY_AFTER_MS, parseRetryAfterMs } from '../lib/egress.js'
import { RoundRobinScheduler } from '../lib/scheduler.js'

function engine(id) {
  const found = BACKENDS.find(function (backend) { return backend.id === id })
  assert.ok(found, id + ' must be a declared backend')
  return found
}

function withFetch(answer, fn) {
  const real = globalThis.fetch
  globalThis.fetch = async function (url, init) {
    return answer(String(url), init ?? {})
  }
  return Promise.resolve()
    .then(fn)
    .finally(function () { globalThis.fetch = real })
}

function refused(status, retryAfter) {
  return {
    ok: false,
    status,
    headers: { get: function (name) { return name.toLowerCase() === 'retry-after' ? (retryAfter ?? null) : null } },
    async json() { return {} },
    async text() { return '' },
    // No stream: the engines fall back to text(), exactly like a short body.
    body: null,
  }
}

test('Retry-After is read as delta-seconds or an HTTP-date, and never trusted blindly', () => {
  const now = Date.UTC(2026, 11, 12, 4, 0, 0)
  assert.equal(parseRetryAfterMs('90', now), 90_000)
  assert.equal(parseRetryAfterMs(' 5 ', now), 5_000)
  assert.equal(parseRetryAfterMs('0', now), 0)
  assert.equal(parseRetryAfterMs(String(30 * 24 * 60 * 60), now), 24 * 60 * 60_000, 'a fortnight is capped at a day')
  assert.equal(parseRetryAfterMs('Wed, 12 Dec 2026 04:01:30 GMT', now), 90_000)
  assert.equal(parseRetryAfterMs('Wed, 12 Dec 2026 03:00:00 GMT', now), 0, 'a date in the past means no hint')
  assert.equal(parseRetryAfterMs('soon', now), 0)
  assert.equal(parseRetryAfterMs('-90', now), 0)
  assert.equal(parseRetryAfterMs('', now), 0)
  assert.equal(parseRetryAfterMs(undefined, now), 0)
})

test('a server-specified retry time replaces the anti-bot quarantine', () => {
  const scheduler = new RoundRobinScheduler([{ id: 'quota', label: 'quota', tier: 'paid' }], {
    blockedCooldownBaseMs: 30 * 60_000,
    blockedCooldownMaxMs: 6 * 60 * 60_000,
  })
  const error = new Error('Quota API error (HTTP 429)')
  error.retryAfterMs = 60_000
  scheduler.markFail('quota', error)
  const cooling = scheduler.state('quota').blockedUntil - Date.now()
  assert.ok(cooling > 55_000 && cooling <= 60_000, 'the engine comes back when the server said, not in 30 minutes')
  assert.equal(scheduler.snapshot({})[0].lastRetryAfterMs, 60_000)
})

test('a retry hint is clamped at both ends', () => {
  const scheduler = new RoundRobinScheduler([{ id: 'a', label: 'a', tier: 'paid' }], {
    blockedCooldownBaseMs: 60_000,
    blockedCooldownMaxMs: 6 * 60 * 60_000,
  })
  const tiny = new Error('API error (HTTP 429)')
  tiny.retryAfterMs = 1
  scheduler.markFail('a', tiny)
  assert.ok(scheduler.state('a').blockedUntil - Date.now() >= MIN_RETRY_AFTER_MS - 1000, 'a hint of 1ms must not restart the engine immediately')

  const huge = new Error('API error (HTTP 429)')
  huge.retryAfterMs = 72 * 60 * 60_000
  scheduler.markFail('a', huge)
  const cooling = scheduler.state('a').blockedUntil - Date.now()
  assert.ok(cooling <= 6 * 60 * 60_000, 'a hostile header cannot bench an engine for days')
})

test('a transient failure also honours the hint, and no hint keeps the curve', () => {
  const scheduler = new RoundRobinScheduler([{ id: 'a', label: 'a', tier: 'paid' }], {
    cooldownBaseMs: 1000,
    cooldownMaxMs: 600_000,
  })
  const hinted = new Error('upstream is restarting')
  hinted.retryAfterMs = 45_000
  scheduler.markFail('a', hinted)
  assert.ok(scheduler.state('a').until - Date.now() > 40_000)

  const plain = new RoundRobinScheduler([{ id: 'b', label: 'b', tier: 'paid' }], { cooldownBaseMs: 1000 })
  plain.markFail('b', new Error('boom'))
  assert.ok(plain.state('b').until - Date.now() <= 1100, 'without a hint the exponential curve still applies')
  assert.equal(plain.snapshot({})[0].lastRetryAfterMs, 0)
})

test('the paid HTTP engines attach the header to their error', async () => {
  for (const id of ['tinyfish', 'firecrawl', 'monid']) {
    for (const [header, expected] of [['120', 120_000], [null, 0]]) {
      await withFetch(
        function () { return refused(id === 'monid' ? 500 : 429, header) },
        async function () {
          const backend = engine(id)
          const keys = { TINYFISH_API_KEY: 'k', FIRECRAWL_API_KEY: 'k', MONID_API_KEY: 'k' }
          await assert.rejects(
            function () { return backend.run('probe', 3, { keys, options: {}, timeParsed: null }, undefined) },
            function (error) {
              assert.equal(error.retryAfterMs, expected, id + ' must carry Retry-After')
              return true
            },
          )
        },
      )
    }
  }
})

test('a SearXNG instance that names its retry time is cooled for that long', async () => {
  resetSearxngDead()
  const instance = 'https://searx.example'
  try {
    await withFetch(
      function () { return refused(429, '90') },
      async function () {
        await assert.rejects(
          function () { return searxngSearch('probe', 5, { options: { searxngInstances: [instance] } }, undefined) },
          /all SearXNG instances failed/,
        )
      },
    )
    const rows = searxngDeadSnapshot()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].base, instance)
    assert.ok(rows[0].coolingMs > 85_000 && rows[0].coolingMs <= 90_000, 'the fixed 10-minute window is replaced by the server hint')
  } finally {
    resetSearxngDead()
  }
})

test('an instance without a hint keeps the fixed dead window', async () => {
  resetSearxngDead()
  try {
    await withFetch(
      function () { return refused(429, null) },
      async function () {
        await assert.rejects(
          function () { return searxngSearch('probe', 5, { options: { searxngInstances: ['https://dead.example'] } }, undefined) },
          /all SearXNG instances failed/,
        )
      },
    )
    const rows = searxngDeadSnapshot()
    assert.equal(rows.length, 1)
    assert.ok(rows[0].coolingMs > 9 * 60_000, 'no hint means the 10-minute default')
  } finally {
    resetSearxngDead()
  }
})
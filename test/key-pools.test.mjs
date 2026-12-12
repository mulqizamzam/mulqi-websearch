/**
 * Key pools: one engine configured with several credentials rotates through
 * them, remembers the ones the API just refused, and persists the
 * refusals by position so a state file never names a credential.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseKeyPool } from '../lib/index.js'
import { RoundRobinScheduler } from '../lib/scheduler.js'
import { fakeContext, loadPlugin } from './helpers.mjs'

function poolScheduler(options = {}) {
  const backend = {
    id: 'tv', label: 'Tavily', group: 'paid', tier: 'paid', key: 'TAVILY_API_KEY',
    time: false, timeoutMs: 1000,
    run: async function () { throw new Error('unused') },
  }
  return {
    scheduler: new RoundRobinScheduler([backend], { keyPools: { TAVILY_API_KEY: ['k1', 'k2', 'k3'] }, ...options }),
    backend,
  }
}

test('parseKeyPool reads plain, comma and JSON forms', () => {
  assert.deepEqual(parseKeyPool('single'), ['single'])
  assert.deepEqual(parseKeyPool('k1, k2 ,k3'), ['k1', 'k2', 'k3'])
  assert.deepEqual(parseKeyPool('["j1", "j2", ""]'), ['j1', 'j2'])
  assert.deepEqual(parseKeyPool(''), [])
  assert.deepEqual(parseKeyPool(' , , '), [])
})

test('a pool rotates and a refused slot is skipped', () => {
  const { scheduler, backend } = poolScheduler()
  const base = { TAVILY_API_KEY: 'k1' }
  assert.equal(scheduler.keysFor(backend, base).TAVILY_API_KEY, 'k1')
  assert.equal(scheduler.keysFor(backend, base).TAVILY_API_KEY, 'k2')
  scheduler.markKeyFail(backend, new Error('Tavily API error (HTTP 429): rate limit'))
  assert.equal(scheduler.keysFor(backend, base).TAVILY_API_KEY, 'k3', 'k2 is cooling')
  assert.equal(scheduler.keysFor(backend, base).TAVILY_API_KEY, 'k1', 'the ring wraps back to the healthy slot')
})

test('refusal class sets the key cooldown: auth long, quota short, hint respected', () => {
  const now = Date.now()
  const { scheduler, backend } = poolScheduler()
  scheduler.keysFor(backend, { TAVILY_API_KEY: 'k1' }) // uses slot 0
  scheduler.markKeyFail(backend, new Error('Tavily API error (HTTP 429): quota') )
  let failures = scheduler.keyRotState('tv').failures
  assert.ok(failures[0].until - now <= 30 * 60_000 + 1000, 'quota refusal cools ~30 min')
  assert.ok(failures[0].until - now > 29 * 60_000)

  const { scheduler: auth, backend: authBackend } = poolScheduler()
  auth.keysFor(authBackend, { TAVILY_API_KEY: 'k1' })
  auth.markKeyFail(authBackend, new Error('Tavily API error (HTTP 401): invalid api key') )
  failures = auth.keyRotState('tv').failures
  assert.ok(failures[0].until - now >= 60 * 60_000 - 1000, 'a 401 cools the key for an hour')

  const { scheduler: hinted, backend: hintBackend } = poolScheduler()
  hinted.keysFor(hintBackend, { TAVILY_API_KEY: 'k1' })
  const error = new Error('Tavily API error (HTTP 429)')
  error.retryAfterMs = 60_000
  hinted.markKeyFail(hintBackend, error)
  failures = hinted.keyRotState('tv').failures
  assert.ok(failures[0].until - now > 55_000 && failures[0].until - now <= 60_000 + 1000, 'the server hint wins')
})

test('single-key engines pay nothing', () => {
  const { scheduler, backend } = poolScheduler()
  const plain = { id: 'solo', label: 'solo', tier: 'paid', key: 'EXA_API_KEY', time: false, timeoutMs: 1000, run: async function () {} }
  const keys = { EXA_API_KEY: 'only' }
  assert.equal(scheduler.keysFor(plain, keys), keys, 'no pool: the caller object is returned as is')
  scheduler.markKeyFail(plain, new Error('boom'))
  assert.equal(scheduler.keyRotState('solo').failures.length, 0)
})

test('key refusals persist as positions, never as values', () => {
  const { scheduler, backend } = poolScheduler()
  const keys = { TAVILY_API_KEY: 'k1' }
  scheduler.keysFor(backend, keys)
  const refused = new Error('Tavily API error (HTTP 429): quota')
  refused.retryAfterMs = 90_000
  scheduler.markKeyFail(backend, refused)
  scheduler.markFail(backend.id, new Error('Tavily API error (HTTP 429): quota')) // creates the health row
  const state = scheduler.exportHealth(Date.now())
  const row = state.rows.find((entry) => entry.id === 'tv')
  assert.ok(row, 'a health row exists')
  assert.equal(row.keyFailures.length, 1)
  assert.equal(row.keyFailures[0].i, 0)
  const json = JSON.stringify(state)
  for (const secret of ['k1', 'k2', 'k3']) assert.ok(!json.includes(secret), 'no credential value in the file')

  const { scheduler: fresh } = poolScheduler()
  assert.equal(fresh.importHealth(state), 1)
  const restored = fresh.keyRotState('tv').failures
  assert.equal(restored.length, 1)
  assert.equal(restored[0].slot, 0)
  assert.equal(fresh.keysFor(backend, keys).TAVILY_API_KEY, 'k2', 'the restored refusal is honoured after a restart')

  const { scheduler: other } = poolScheduler()
  other.importHealth({ version: 1, rows: [{ id: 'tv', keyFailures: [{ i: 99, until: Date.now() + 60_000 }] }] })
  assert.equal(other.keyRotState('tv').failures.length, 0, 'a slot outside the pool is dropped')
})

test('an engine with a pool of two keys alternates across searches', async () => {
  const mod = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = mod.BACKENDS.slice()
  mod.BACKENDS.length = 0
  const seen = []
  mod.BACKENDS.push({
    id: 'tv', label: 'Tavily', group: 'paid', tier: 'paid', key: 'TAVILY_API_KEY', time: false, timeoutMs: 1000,
    run: async function (_query, _n, ctx) {
      seen.push(ctx.keys.TAVILY_API_KEY)
      throw new Error('Tavily API error (HTTP 429): quota')
    },
  })
  const previous = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    const plugin = await loadPlugin()
    const { ctx, registered } = fakeContext()
    plugin.apply(ctx, { searchCacheTtlMs: 0, keys: { TAVILY_API_KEY: 'aa,bb' } })
    const advanced = registered.tools.find((tool) => tool.name === 'advanced_search')
    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(() => advanced.execute({ query: 'pool probe ' + i }, { signal: undefined }))
    }
    // aa then bb are refused; with the whole pool cooling, the engine keeps
    // probing the key that recovers soonest (aa) instead of deadlocking.
    assert.deepEqual(seen, ['aa', 'bb', 'aa', 'aa'], 'both keys 429; the soonest-recovering key is re-proven')
    const stats = await registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
    const row = stats.health.find((entry) => entry.id === 'tv')
    assert.equal(row.keyPool.pool, 2)
    assert.equal(row.keyPool.cooling, 2, 'both keys were refused and are cooling')
    for (const cleanup of registered.cleansups) cleanup()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    mod.BACKENDS.length = 0
    mod.BACKENDS.push(...saved)
  }
})
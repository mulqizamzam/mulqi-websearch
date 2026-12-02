/**
 * Wave A foundation locks: conservative cache-key normalization, canonical URL
 * dedupe, bounded cache counters, bounded metrics, and the search_stats tool.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

const PLUGIN_URL = new URL('../lib/index.js', import.meta.url)

function fakeContext() {
  const registered = { search: [], fetch: [], tools: [], effects: [] }
  const ctx = {
    web: {
      registerSearchProvider(provider) {
        registered.search.push(provider)
        return () => {}
      },
      registerFetchProvider(provider) {
        registered.fetch.push(provider)
        return () => {}
      },
    },
    effect(fn) {
      registered.effects.push(fn)
      return fn()
    },
    inject(_names, fn) {
      fn(Object.assign({}, ctx, {
        tools: {
          register(definition) {
            registered.tools.push(definition)
            return () => {}
          },
        },
      }))
    },
  }
  return { ctx, registered }
}

async function loadPlugin() {
  return import(PLUGIN_URL.href + '?t=' + Date.now())
}

test('normalizeQueryForCache collapses whitespace but preserves case', async () => {
  const { normalizeQueryForCache } = await loadPlugin()
  assert.equal(normalizeQueryForCache('  java   test '), 'java test')
  assert.equal(normalizeQueryForCache('Java  test'), 'Java test')
  assert.equal(normalizeQueryForCache('java test'), 'java test')
  assert.equal(normalizeQueryForCache(''), '')
  assert.equal(normalizeQueryForCache(undefined), '')
})

test('canonicalSourceUrl is conservative for dedupe', async () => {
  const { canonicalSourceUrl, effectiveHost } = await import(new URL('../lib/backends.js', import.meta.url).href)
  const a = canonicalSourceUrl('https://Example.com/Path/?utm_source=x&keep=1#frag')
  const b = canonicalSourceUrl('https://example.com/Path/?keep=1&utm_medium=y')
  assert.equal(a, b)
  assert.equal(canonicalSourceUrl('http://example.com:80/a/'), 'http://example.com/a/')
  assert.equal(canonicalSourceUrl('https://example.com:443/a'), 'https://example.com/a')
  assert.equal(canonicalSourceUrl('not a url'), 'not a url')
  assert.equal(effectiveHost('https://www.example.com:443/x'), 'example.com')
  assert.equal(effectiveHost('ftp://example.com/'), '')
})

test('normalizeResult dedupes tracking/fragment duplicates but keeps distinct paths', async () => {
  const { normalizeResult } = await import(new URL('../lib/backends.js', import.meta.url).href)
  const result = normalizeResult({
    sources: [
      { url: 'https://example.com/a?utm_source=one&b=2', title: 'A' },
      { url: 'https://example.com/a?b=2#top', title: 'A duplicate' },
      { url: 'https://example.com/b', title: 'B' },
    ],
    truncated: false,
  })
  assert.deepEqual(result.sources.map((source) => source.url), [
    'https://example.com/a?utm_source=one&b=2',
    'https://example.com/b',
  ])
})

test('search cache reports hits, misses, and in-flight joins', async () => {
  const { createSearchCache } = await import(new URL('../lib/result-cache.js', import.meta.url).href)
  const cache = createSearchCache({ ttlMs: 10_000, maxEntries: 10 })
  const outcome = { result: { sources: [{ url: 'https://example.test/' }], truncated: false }, backend: 'fake', attempts: [] }

  await cache.peak('key', async () => outcome)
  await cache.peak('key', async () => { throw new Error('unused') })

  let releaseFirst
  const first = cache.peak('second', () => new Promise((resolve) => { releaseFirst = resolve }))
  const second = cache.peak('second', async () => { throw new Error('must not run') })
  await new Promise((resolve) => setTimeout(resolve, 0))
  releaseFirst(outcome)
  const [firstValue, secondValue] = await Promise.all([first, second])
  assert.equal(firstValue.backend, 'fake')
  assert.equal(secondValue.backend, 'fake')

  const stats = cache.stats()
  assert.equal(stats.misses, 2)
  assert.equal(stats.hits, 1)
  assert.equal(stats.inFlightJoins, 1)
  assert.equal(stats.size, 2)
  assert.equal(stats.maxEntries, 10)
})

test('search metrics record counters, percentiles, and redacted errors', async () => {
  const { createSearchMetrics } = await import(new URL('../lib/metrics.js', import.meta.url).href)
  const metrics = createSearchMetrics({
    backendIds: ['a', 'b'],
    redact: (value) => String(value).replace('Bearer token123', 'Bearer [redacted]'),
  })

  metrics.recordSearch({ ms: 100, attempts: [{ backend: 'a', ok: true, ms: 90 }, { backend: 'b', ok: false, empty: true, ms: 10 }] })
  metrics.recordSearch({ ms: 200, error: { code: 'MULQI_ALL_BACKENDS_FAILED' }, attempts: [{ backend: 'a', ok: false, failed: true, ms: 180, error: 'failed Bearer token123' }] })

  const snapshot = metrics.snapshot()
  assert.equal(snapshot.totals.searches, 2)
  assert.equal(snapshot.totals.allBackendsFailed, 1)
  assert.equal(snapshot.engines.find((row) => row.id === 'a').attempts, 2)
  assert.equal(snapshot.engines.find((row) => row.id === 'a').ok, 1)
  assert.equal(snapshot.engines.find((row) => row.id === 'a').failed, 1)
  assert.equal(snapshot.engines.find((row) => row.id === 'a').lastError, 'failed Bearer [redacted]')
  assert.equal(snapshot.engines.find((row) => row.id === 'b').empty, 1)
  assert.equal(snapshot.totals.p50WallMs, 100)
  assert.equal(snapshot.totals.p95WallMs, 200)
})

test('advanced_search uses whitespace-normalized cache keys and search_stats reports it', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: { sources: [{ url: 'https://example.test/' }], truncated: false },
      backend: 'fake',
      attempts: [{ backend: 'fake', ok: true, ms: 10 }],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})

    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    assert.ok(advancedSearch, 'advanced_search must be registered')
    assert.ok(searchStats, 'search_stats must be registered')

    await advancedSearch.execute({ query: '  cache  test ' }, { signal: undefined })
    await advancedSearch.execute({ query: 'cache test' }, { signal: undefined })

    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.ok, true)
    assert.equal(stats.sinceProcessStart, true)
    assert.equal(stats.cache.enabled, true)
    assert.equal(stats.cache.misses, 1)
    assert.equal(stats.cache.hits, 1)
    assert.equal(stats.cache.hitRate, 0.5)
    assert.equal(stats.totals.searches, 2)
    assert.equal(stats.engines.find((row) => row.id === 'fake').attempts, 2)
    assert.equal(stats.engines.find((row) => row.id === 'fake').ok, 2)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_stats records failure codes and keeps error strings bounded', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    const error = new Error('all backends failed')
    error.code = 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = [{ backend: 'ddg', ok: false, failed: true, ms: 10, error: 'failed Bearer token123' }]
    throw error
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})

    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')

    await assert.rejects(async () => advancedSearch.execute({ query: 'fail' }, { signal: undefined }), /all backends failed/)

    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.allBackendsFailed, 1)
    assert.equal(stats.engines.find((row) => row.id === 'ddg').failed, 1)
    assert.equal(stats.engines.find((row) => row.id === 'ddg').lastError, 'failed Bearer [redacted]')
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})
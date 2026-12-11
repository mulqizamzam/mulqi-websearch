/**
 * Cache + parser performance regressions for Mulqi Websearch.
 *
 * The search cache must: serve repeated identical queries from memory, share
 * one in-flight attempt across concurrent identical calls, never store
 * failures, expire on TTL, stay LRU-bounded, and stay disabled by
 * `searchCacheTtlMs: 0`. Parsers must produce the first-N unique results in
 * document order (the differential fixture gate lives in bench/bench.mjs).
 *
 * Run with:  node --test test/
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeContext, loadPlugin } from './helpers.mjs'

const BACKENDS = {
  calls: 0,
  delayMs: 0,
  fail: false,
}

async function withMockBackends(config = {}, sourceCount = 1) {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = backends.BACKENDS.slice()
  backends.BACKENDS.length = 0
  backends.BACKENDS.push({
    id: 'mock', label: 'mock', group: 'bench', time: false, timeoutMs: 5_000,
    run: async function () {
      BACKENDS.calls += 1
      if (BACKENDS.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, BACKENDS.delayMs))
      if (BACKENDS.fail) throw new Error('mock failure')
      return {
        sources: Array.from({ length: sourceCount }, (_, index) => ({ url: 'https://site' + index + '.test/page', title: 'mock ' + index })),
        truncated: false,
      }
    },
  })
  const plugin = await loadPlugin()
  const { ctx, registered } = fakeContext()
  plugin.apply(ctx, config)
  return {
    advanced: registered.tools.find((t) => t.name === 'advanced_search'),
    provider: registered.search[0],
    restore() {
      backends.BACKENDS.length = 0
      backends.BACKENDS.push(...saved)
      BACKENDS.calls = 0
      BACKENDS.delayMs = 0
      BACKENDS.fail = false
    },
  }
}

test('a repeated identical search hits the cache, not the engine', async () => {
  const mocks = await withMockBackends()
  try {
    const first = await mocks.advanced.execute({ query: 'repeat' }, { signal: undefined })
    const second = await mocks.advanced.execute({ query: 'repeat' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 1, 'the second identical search must not touch the engine')
    assert.deepEqual(second, first, 'a cache hit must return the same normalized result')
  } finally {
    mocks.restore()
  }
})

test('the web search provider path shares the cache too', async () => {
  const mocks = await withMockBackends()
  try {
    await mocks.provider.search({ query: 'shared', maxResults: 5 })
    await mocks.advanced.execute({ query: 'shared' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 1, 'provider and tool searches of one query share one engine call')
  } finally {
    mocks.restore()
  }
})

test('the cache stores the capped result, so a hit is identical and never re-caps', async () => {
  const mocks = await withMockBackends({}, 10)
  try {
    const first = await mocks.advanced.execute({ query: 'capped' }, { signal: undefined })
    const second = await mocks.advanced.execute({ query: 'capped' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 1, 'the hit must not touch the engine')
    assert.equal(first.sources.length, 5, 'the default maxResults caps the stored result')
    assert.equal(first.truncated, true)
    assert.deepEqual(second, first, 'a hit returns the same capped, truncated answer')
  } finally {
    mocks.restore()
  }
})

test('different queries, limits, windows, and engines never share a cache entry', async () => {
  const mocks = await withMockBackends()
  try {
    await mocks.advanced.execute({ query: 'a' }, { signal: undefined })
    await mocks.advanced.execute({ query: 'b' }, { signal: undefined })
    await mocks.advanced.execute({ query: 'a', maxResults: 10 }, { signal: undefined })
    await mocks.advanced.execute({ query: 'a', timeRange: 'day' }, { signal: undefined })
    await mocks.advanced.execute({ query: 'a', engine: 'bing' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 5, 'each distinct request must miss the cache')
  } finally {
    mocks.restore()
  }
})

test('searchCacheTtlMs 0 disables the cache', async () => {
  const mocks = await withMockBackends({ searchCacheTtlMs: 0 })
  try {
    await mocks.advanced.execute({ query: 'no-cache' }, { signal: undefined })
    await mocks.advanced.execute({ query: 'no-cache' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 2, 'a disabled cache must run the engine every time')
  } finally {
    mocks.restore()
  }
})

test('failures are never cached and the next call retries the engine', async () => {
  const mocks = await withMockBackends()
  try {
    BACKENDS.fail = true
    await assert.rejects(() => mocks.advanced.execute({ query: 'flaky' }, { signal: undefined }), /mock failure/)
    BACKENDS.fail = false
    const ok = await mocks.advanced.execute({ query: 'flaky' }, { signal: undefined })
    assert.equal(ok.ok, true, 'the recovery must reach the engine, not a cached failure')
    assert.equal(BACKENDS.calls, 2)
  } finally {
    mocks.restore()
  }
})

test('a stale entry expires after its TTL', async () => {
  const mocks = await withMockBackends({ searchCacheTtlMs: 40 })
  try {
    await mocks.advanced.execute({ query: 'ttl' }, { signal: undefined })
    await new Promise((resolve) => setTimeout(resolve, 80))
    await mocks.advanced.execute({ query: 'ttl' }, { signal: undefined })
    assert.equal(BACKENDS.calls, 2, 'after the TTL the query must miss and re-run the engine')
  } finally {
    mocks.restore()
  }
})

test('concurrent identical searches run the engine exactly once (single-flight)', async () => {
  const mocks = await withMockBackends()
  try {
    BACKENDS.delayMs = 80
    await Promise.all(Array.from({ length: 4 }, () => mocks.advanced.execute({ query: 'storm' }, { signal: undefined })))
    assert.equal(BACKENDS.calls, 1, 'parallel identical calls must share one in-flight attempt')
  } finally {
    mocks.restore()
  }
})

test('an already-aborted signal bypasses the cache and still aborts', async () => {
  const mocks = await withMockBackends()
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => mocks.advanced.execute({ query: 'abort-me' }, { signal: controller.signal }),
      (error) => error.code === 'MULQI_ABORTED',
    )
    assert.equal(BACKENDS.calls, 0, 'an aborted call must not start engine work')
    const ok = await mocks.advanced.execute({ query: 'abort-me' }, { signal: undefined })
    assert.equal(ok.ok, true)
  } finally {
    mocks.restore()
  }
})

test('the fetch cache stays bounded and drops the oldest entry', async () => {
  const { createFetchCache } = await import(new URL('../lib/result-cache.js', import.meta.url).href)
  const cache = createFetchCache({ ttlMs: 60_000, maxEntries: 2 })
  let calls = 0
  const compute = function (tag) {
    return async function () {
      calls += 1
      return { url: 'https://' + tag + '.test/', statusCode: 200, body: { kind: 'text', content: tag }, truncated: false }
    }
  }
  await cache.peak('a', compute('a'))
  await cache.peak('b', compute('b'))
  await cache.peak('c', compute('c'))
  assert.equal(cache.size(), 2, 'maxEntries bounds the map')
  assert.equal(calls, 3)
  // 'a' was evicted, so it is recomputed instead of served: eviction is
  // capacity pressure, not silent corruption of a served value.
  const refetched = await cache.peak('a', compute('a'))
  assert.equal(refetched.body.content, 'a')
  assert.equal(calls, 4)
  assert.equal(cache.size(), 2)
})

test('clearing a cache drops entries and forces recomputation', async () => {
  const { createFetchCache, createSearchCache } = await import(new URL('../lib/result-cache.js', import.meta.url).href)
  const fetchCache = createFetchCache({ ttlMs: 60_000, maxEntries: 4 })
  let calls = 0
  const compute = async function () { calls += 1; return { url: 'https://a.test/', statusCode: 200, body: { kind: 'text', content: 'a' } } }
  await fetchCache.peak('a', compute)
  fetchCache.clear()
  assert.equal(fetchCache.size(), 0)
  await fetchCache.peak('a', compute)
  assert.equal(calls, 2)

  const searchCache = createSearchCache({ ttlMs: 60_000, maxEntries: 4 })
  let searches = 0
  const outcome = async function () { searches += 1; return { result: { sources: [{ url: 'https://s.test/', title: 's' }] }, attempts: [] } }
  await searchCache.peak('q', outcome)
  searchCache.clear()
  assert.equal(searchCache.size(), 0)
  await searchCache.peak('q', outcome)
  assert.equal(searches, 2)
})
test('the cache stays LRU-bounded under a long query stream', async () => {
  const { createSearchCache } = await import(new URL('../lib/result-cache.js', import.meta.url).href)
  const cache = createSearchCache({ ttlMs: 60_000, maxEntries: 50 })
  for (let i = 0; i < 300; i += 1) {
    await cache.peak('k' + i, async () => ({ result: { sources: [{ url: 'https://m.test/' + i }] }, backend: 'x', attempts: [] }))
  }
  assert.ok(cache.size() <= 50, 'the cache must never grow past its entry bound: ' + cache.size())
})

test('the HTML parsers stop at the result cap without changing the first-N output', async () => {
  const freeSearch = await import('dsh-free-search')
  const original = globalThis.fetch
  const ddgPage =
    '<html><body>' +
    Array.from({ length: 40 }, (_, i) =>
      '<div class="result results_links web-result"><div class="result__body">' +
      '<h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsite' + i + '.example">Site ' + i + '</a></h2>' +
      '<a class="result__snippet" href="https://site' + i + '.example">Snippet ' + i + '</a>' +
      '</div></div></div>',
    ).join('') +
    '</body></html>'
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => ddgPage })
  try {
    const capped = await freeSearch.searchDdgHtml('q', 5, {}, undefined)
    assert.equal(capped.sources.length, 5, 'the cap still limits the output')
    assert.deepEqual(capped.sources.map((s) => s.url), Array.from({ length: 5 }, (_, i) => 'https://site' + i + '.example'))
    // duplicates must not consume cap slots: first-N-UNIQUE semantics
    const ddgDupes =
      '<html><body>' +
      Array.from({ length: 10 }, (_, i) =>
        '<div class="result results_links web-result"><div class="result__body">' +
        '<h2 class="result__title"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdup.example">Dup</a></h2>' +
        '<a class="result__snippet" href="https://dup.example">s</a>' +
        '</div></div></div>',
      ).join('') +
      '</body></html>'
    globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => ddgDupes })
    const dupes = await freeSearch.searchDdgHtml('q', 5, {}, undefined)
    assert.equal(dupes.sources.length, 1, 'duplicate URLs must collapse to one source')
  } finally {
    globalThis.fetch = original
  }
})
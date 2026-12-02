/**
 * Wave 2 locks: domain diversity, HTML distillation, fetch cache, stale-if-error.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { distillHtml } from '../lib/html-distill.js'
import { createSearchCache, createFetchCache } from '../lib/result-cache.js'

const PLUGIN_URL = new URL('../lib/index.js', import.meta.url)

function fakeContext() {
  const registered = { search: [], fetch: [], tools: [], effects: [] }
  const ctx = {
    web: {
      registerSearchProvider(provider) { registered.search.push(provider); return () => {} },
      registerFetchProvider(provider) { registered.fetch.push(provider); return () => {} },
    },
    effect(fn) { registered.effects.push(fn); return fn() },
    inject(_names, fn) {
      fn(Object.assign({}, ctx, {
        tools: {
          register(definition) { registered.tools.push(definition); return () => {} },
        },
      }))
    },
  }
  return { ctx, registered }
}

async function loadPlugin() {
  return import(PLUGIN_URL.href + '?t=' + Date.now())
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
}

test('domain diversity caps repeated hosts and fills back when diversity is low', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  const sources = []
  for (let i = 1; i <= 5; i += 1) sources.push({ url: 'https://example.com/a' + i })
  for (let i = 1; i <= 3; i += 1) sources.push({ url: 'https://a.com/b' + i })
  for (let i = 1; i <= 2; i += 1) sources.push({ url: 'https://b.com/c' + i })
  RoundRobinScheduler.prototype.search = async function () {
    return { result: { sources: sources.map((source) => ({ ...source })), truncated: false }, backend: 'fake', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const value = await advancedSearch.execute({ query: 'diversity', maxResults: 5 }, { signal: undefined })
    assert.deepEqual(value.sources.map((source) => source.url), [
      'https://example.com/a1',
      'https://example.com/a2',
      'https://a.com/b1',
      'https://a.com/b2',
      'https://b.com/c1',
    ])
    assert.equal(value.truncated, true)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('domain diversity fills back from the original order when there are too few hosts', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  const sources = []
  for (let i = 1; i <= 5; i += 1) sources.push({ url: 'https://example.com/item' + i })
  RoundRobinScheduler.prototype.search = async function () {
    return { result: { sources: sources.map((source) => ({ ...source })), truncated: false }, backend: 'fake', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const value = await advancedSearch.execute({ query: 'single host', maxResults: 5 }, { signal: undefined })
    assert.deepEqual(value.sources.map((source) => source.url), [
      'https://example.com/item1',
      'https://example.com/item2',
      'https://example.com/item3',
      'https://example.com/item4',
      'https://example.com/item5',
    ])
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('distillHtml removes noise, keeps text, and decodes common entities', async () => {
  const html = '<html><head><script>var bad=1</script><style>.a{}</style></head><body><p>Hello&nbsp;world</p><div>Second &amp; third</div></body></html>'
  const text = distillHtml(html)
  assert.ok(text.includes('Hello world'))
  assert.ok(text.includes('Second & third'))
  assert.equal(text.includes('bad'), false)
  assert.equal(text.includes('{'), false)
})

test('fetch provider distills HTML and marks the result', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/html')
    response.end('<html><head><script>var bad=1</script></head><body><p>Visible&nbsp;text</p></body></html>')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/' }, undefined)
    assert.equal(result.body.kind, 'text')
    assert.equal(result.distilled, true)
    assert.ok(result.body.content.includes('Visible text'))
    assert.equal(result.body.content.includes('bad'), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch provider keeps raw HTML when distillation would leave almost no text', async () => {
  const script = 'x'.repeat(6000)
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/html')
    response.end('<html><head><script>' + script + '</script></head><body><p>tiny</p></body></html>')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/' }, undefined)
    assert.equal(result.body.kind, 'html')
    assert.equal(result.distillSkipped, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch provider leaves non-HTML bodies untouched', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end('plain body')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/' }, undefined)
    assert.equal(result.body.kind, 'text')
    assert.equal('distilled' in result, false)
    assert.equal('distillSkipped' in result, false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch cache serves repeated canonical URLs from memory', async () => {
  let requests = 0
  const { server, port } = await startServer((request, response) => {
    requests += 1
    response.setHeader('content-type', 'text/plain')
    response.end('cached body')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 60_000 })
    const fetchProvider = registered.fetch[0]
    const baseUrl = 'http://127.0.0.1:' + port + '/page'
    await fetchProvider.fetch({ url: baseUrl + '?utm_source=one' }, undefined)
    await fetchProvider.fetch({ url: baseUrl + '?utm_medium=two' }, undefined)
    assert.equal(requests, 1)

    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.fetchCache.enabled, true)
    assert.equal(stats.fetchCache.hits, 1)
    assert.equal(stats.fetchCache.misses, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch cache does not store non-2xx results', async () => {
  let requests = 0
  const { server, port } = await startServer((request, response) => {
    requests += 1
    response.statusCode = 404
    response.end('missing')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 60_000 })
    const fetchProvider = registered.fetch[0]
    const url = 'http://127.0.0.1:' + port + '/missing'
    const first = await fetchProvider.fetch({ url }, undefined)
    const second = await fetchProvider.fetch({ url }, undefined)
    assert.equal(first.statusCode, 404)
    assert.equal(second.statusCode, 404)
    assert.equal(requests, 2)

    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.fetchCache.hits, 0)
    assert.equal(stats.fetchCache.misses, 2)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch cache is bypassed when the caller signal is already aborted', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end('should not run')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 60_000 })
    const fetchProvider = registered.fetch[0]
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/' }, controller.signal),
      /aborted|operation aborted/,
    )
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.fetchCache.misses, 0)
    assert.equal(stats.fetchCache.size, 0)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch cache joins one in-flight attempt for the same key', async () => {
  const cache = createFetchCache({ ttlMs: 60_000 })
  let release
  const first = cache.peak('key', () => new Promise((resolve) => { release = resolve }))
  const second = cache.peak('key', async () => { throw new Error('must not run') })
  await new Promise((resolve) => setTimeout(resolve, 0))
  release({ statusCode: 200, body: { kind: 'text', content: 'ok' } })
  const [firstValue, secondValue] = await Promise.all([first, second])
  assert.equal(firstValue.statusCode, 200)
  assert.equal(secondValue.statusCode, 200)
  assert.equal(cache.stats().inFlightJoins, 1)
  assert.equal(cache.stats().misses, 1)
})

test('fetch cache discards results that fail the cache predicate', async () => {
  const cache = createFetchCache({ ttlMs: 60_000 })
  await cache.peak('key', async () => ({ statusCode: 404, body: { kind: 'text', content: '' } }))
  await assert.rejects(async () => cache.peak('key', async () => { throw new Error('expected miss') }), /expected miss/)
  assert.equal(cache.stats().hits, 0)
  assert.equal(cache.stats().misses, 2)
  assert.equal(cache.size(), 0)
})

test('expired search results are served as stale on total failure', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  let calls = 0
  RoundRobinScheduler.prototype.search = async function () {
    calls += 1
    if (calls === 1) {
      return { result: { sources: [{ url: 'https://example.test/' }], truncated: false }, backend: 'fake', attempts: [{ backend: 'fake', ok: true, ms: 1 }] }
    }
    const error = new Error('all backends failed')
    error.code = 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = []
    throw error
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 1, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    await advancedSearch.execute({ query: 'stale' }, { signal: undefined })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const staleValue = await advancedSearch.execute({ query: 'stale' }, { signal: undefined })
    assert.equal(staleValue.stale, true)
    assert.equal(typeof staleValue.staleAgeMs, 'number')

    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.staleServed, 1)
    assert.equal(stats.engines.find((row) => row.id === 'fake').attempts, 1)
    assert.equal(stats.engines.find((row) => row.id === 'fake').ok, 1)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('stale results are not used when the caller signal is already aborted', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    const error = new Error('all backends failed')
    error.code = 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = []
    throw error
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 1, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    await assert.rejects(
      () => advancedSearch.execute({ query: 'aborted' }, { signal: { aborted: true } }),
      /all backends failed/
    )
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.staleServed, 0)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('no stale result is served before a success has been stored', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    const error = new Error('all backends failed')
    error.code = 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = []
    throw error
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 60_000, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    await assert.rejects(
      () => advancedSearch.execute({ query: 'never cached' }, { signal: undefined }),
      /all backends failed/
    )
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.staleServed, 0)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})
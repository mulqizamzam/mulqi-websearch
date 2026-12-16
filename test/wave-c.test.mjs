/**
 * Wave 3 locks: fetch_many, search_many, search_then_read.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { fakeContext, loadPlugin, startServer, closeServer } from './helpers.mjs'

test('fetch_many succeeds for multiple local URLs', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end(request.url === '/a' ? 'A' : 'B')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const value = await fetchMany.execute({ urls: ['http://127.0.0.1:' + port + '/a', 'http://127.0.0.1:' + port + '/b'] }, { signal: undefined })
    assert.equal(value.ok, true)
    assert.equal(value.total, 2)
    assert.equal(value.succeeded, 2)
    assert.equal(value.results[0].body.content, 'A')
    assert.equal(value.results[1].body.content, 'B')
  } finally {
    await closeServer(server)
  }
})

test('fetch_many marks non-2xx responses as failed items', async () => {
  const { server, port } = await startServer((request, response) => {
    if (request.url === '/missing') { response.statusCode = 404; response.end('nope'); return }
    if (request.url === '/bad') { response.statusCode = 500; response.end('boom'); return }
    response.setHeader('content-type', 'text/plain')
    response.end('ok')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const base = 'http://127.0.0.1:' + port
    const value = await fetchMany.execute({ urls: [base + '/good', base + '/missing', base + '/bad'] }, { signal: undefined })
    assert.equal(value.succeeded, 1)
    assert.equal(value.failed, 2)
    assert.equal(value.results[0].ok, true)
    assert.equal(value.results[1].ok, false)
    assert.equal(value.results[1].statusCode, 404)
    assert.equal(value.results[1].error, 'HTTP 404')
    assert.equal(value.results[2].statusCode, 500)
  } finally {
    await closeServer(server)
  }
})

test('fetch_many dedupes tracking-param duplicates before fetching', async () => {
  let requests = 0
  const { server, port } = await startServer((request, response) => {
    requests += 1
    response.setHeader('content-type', 'text/plain')
    response.end('page')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const base = 'http://127.0.0.1:' + port + '/page'
    const value = await fetchMany.execute({ urls: [base + '?utm_source=one', base + '?utm_medium=two'] }, { signal: undefined })
    assert.equal(requests, 1)
    assert.equal(value.total, 2)
    assert.equal(value.succeeded, 2)
  } finally {
    await closeServer(server)
  }
})

test('fetch_many respects its concurrency cap', async () => {
  let active = 0
  let maxActive = 0
  const { server, port } = await startServer((request, response) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    setTimeout(() => {
      active -= 1
      response.setHeader('content-type', 'text/plain')
      response.end('delayed')
    }, 50)
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const urls = Array.from({ length: 6 }, (_, index) => 'http://127.0.0.1:' + port + '/d' + index)
    const value = await fetchMany.execute({ urls, concurrency: 3 }, { signal: undefined })
    assert.equal(value.succeeded, 6)
    assert.ok(maxActive <= 3, 'concurrency cap must hold')
  } finally {
    await closeServer(server)
  }
})

test('fetch_many rejects fractional or non-positive concurrency before fetching', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { fetchCacheTtlMs: 0 })
  const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
  for (const concurrency of [2.5, 0, -1, 'two']) {
    await assert.rejects(
      () => fetchMany.execute({ urls: ['http://127.0.0.1:1/never'], concurrency }, { signal: undefined }),
      /concurrency must be a positive number/,
    )
  }
})

test('fetch_many continues after a partial failure', async () => {
  const { server, port } = await startServer((request, response) => {
    if (request.url === '/bad') { response.statusCode = 500; response.end('bad'); return }
    response.setHeader('content-type', 'text/plain')
    response.end('good')
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const base = 'http://127.0.0.1:' + port
    const value = await fetchMany.execute({ urls: [base + '/one', base + '/bad', base + '/two'] }, { signal: undefined })
    assert.equal(value.succeeded, 2)
    assert.equal(value.failed, 1)
    assert.equal(value.results[0].ok, true)
    assert.equal(value.results[1].ok, false)
    assert.equal(value.results[2].ok, true)
  } finally {
    await closeServer(server)
  }
})

test('search_many runs multiple queries and combines unique sources', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function (request) {
    return {
      result: { sources: [{ url: 'https://q.test/' + request.query }], truncated: false },
      backend: 'mock',
      attempts: [{ backend: 'mock', ok: true, ms: 1 }],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    const value = await searchMany.execute({ queries: ['alpha', 'beta'], maxResults: 2 }, { signal: undefined })
    assert.equal(value.total, 2)
    assert.equal(value.succeeded, 2)
    assert.equal(value.results[0].ok, true)
    assert.equal(value.results[1].ok, true)
    assert.equal(value.combinedSources.length, 2)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_many continues when one query fails', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function (request) {
    if (request.query === 'fail') {
      const error = new Error('all backends failed')
      error.code = 'MULQI_ALL_BACKENDS_FAILED'
      error.attempts = []
      throw error
    }
    return { result: { sources: [{ url: 'https://ok.test/' + request.query }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    const value = await searchMany.execute({ queries: ['fail', 'work'] }, { signal: undefined })
    assert.equal(value.succeeded, 1)
    assert.equal(value.failed, 1)
    assert.equal(value.results[0].ok, false)
    assert.equal(value.results[1].ok, true)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_many dedupes whitespace-equivalent queries and records one search', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  let calls = 0
  RoundRobinScheduler.prototype.search = async function (request) {
    calls += 1
    return { result: { sources: [{ url: 'https://dup.test/' + request.query }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    const value = await searchMany.execute({ queries: ['  same  query ', 'same query'] }, { signal: undefined })
    assert.equal(calls, 1)
    assert.equal(value.succeeded, 2)
    assert.equal(value.results[0].ok, true)
    assert.equal(value.results[1].ok, true)
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.searches, 1)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_many combinedSources dedupes repeated URLs across queries', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return { result: { sources: [{ url: 'https://same.test/page?utm_source=one' }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    const value = await searchMany.execute({ queries: ['first', 'second'] }, { signal: undefined })
    assert.equal(value.combinedSources.length, 1)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_stats records searches made by search_many', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function (request) {
    return { result: { sources: [{ url: 'https://stats.test/' + request.query }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    await searchMany.execute({ queries: ['one', 'two'] }, { signal: undefined })
    const searchStats = registered.tools.find((tool) => tool.name === 'search_stats')
    const stats = await searchStats.execute({}, { signal: undefined })
    assert.equal(stats.totals.searches, 2)
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('search_then_read reads the top result pages and returns excerpts', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end(request.url === '/a' ? 'page a' : 'page b')
  })
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: {
        sources: [{ url: 'http://127.0.0.1:' + port + '/a' }, { url: 'http://127.0.0.1:' + port + '/b' }],
        truncated: false,
      },
      backend: 'mock',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const research = registered.tools.find((tool) => tool.name === 'search_then_read')
    const value = await research.execute({ query: 'test', maxPages: 2 }, { signal: undefined })
    assert.equal(value.ok, true)
    assert.equal(value.pageTotal, 2)
    assert.equal(value.pageSucceeded, 2)
    assert.equal(value.pages[0].excerpt, 'page a')
    assert.equal(value.pages[1].excerpt, 'page b')
  } finally {
    RoundRobinScheduler.prototype.search = original
    await closeServer(server)
  }
})

test('search_then_read truncates page excerpts', async () => {
  const body = 'x'.repeat(1000)
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end(body)
  })
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return { result: { sources: [{ url: 'http://127.0.0.1:' + port + '/' }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const research = registered.tools.find((tool) => tool.name === 'search_then_read')
    const value = await research.execute({ query: 'test' }, { signal: undefined })
    assert.equal(value.pages[0].excerpt.length, 800)
  } finally {
    RoundRobinScheduler.prototype.search = original
    await closeServer(server)
  }
})

test('search_then_read continues when one page fails', async () => {
  const { server, port } = await startServer((request, response) => {
    if (request.url === '/missing') { response.statusCode = 404; response.end('no'); return }
    response.setHeader('content-type', 'text/plain')
    response.end('good')
  })
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: {
        sources: [{ url: 'http://127.0.0.1:' + port + '/good' }, { url: 'http://127.0.0.1:' + port + '/missing' }],
        truncated: false,
      },
      backend: 'mock',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const research = registered.tools.find((tool) => tool.name === 'search_then_read')
    const value = await research.execute({ query: 'test', maxPages: 2 }, { signal: undefined })
    assert.equal(value.pageSucceeded, 1)
    assert.equal(value.pageFailed, 1)
    assert.equal(value.pages[1].ok, false)
    assert.equal(value.pages[1].statusCode, 404)
  } finally {
    RoundRobinScheduler.prototype.search = original
    await closeServer(server)
  }
})

test('search_then_read propagates stale search results into the workflow output', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end('stale page')
  })
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  let calls = 0
  RoundRobinScheduler.prototype.search = async function (request) {
    calls += 1
    if (calls === 1 || request.query !== 'stale workflow') {
      return { result: { sources: [{ url: 'http://127.0.0.1:' + port + '/' }], truncated: false }, backend: 'mock', attempts: [] }
    }
    const error = new Error('all backends failed')
    error.code = 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = []
    throw error
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 1, fetchCacheTtlMs: 0 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const research = registered.tools.find((tool) => tool.name === 'search_then_read')
    await advancedSearch.execute({ query: 'stale workflow' }, { signal: undefined })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const value = await research.execute({ query: 'stale workflow' }, { signal: undefined })
    assert.equal(value.ok, true)
    assert.equal(value.stale, true)
    assert.equal(value.pageSucceeded, 1)
  } finally {
    RoundRobinScheduler.prototype.search = original
    await closeServer(server)
  }
})

test('search_then_read propagates timeRangeIgnored when a forced engine cannot honor the window', async () => {
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end('page')
  })
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return { result: { sources: [{ url: 'http://127.0.0.1:' + port + '/' }], truncated: false }, backend: 'exa-mcp', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const research = registered.tools.find((tool) => tool.name === 'search_then_read')
    const value = await research.execute(
      { query: 'windowed', engine: 'exa-mcp', timeRange: 'day' },
      { signal: undefined },
    )
    assert.equal(value.timeRangeIgnored, true, 'a forced time:false engine must surface the dropped window')
    const capable = await research.execute(
      { query: 'windowed', engine: 'ddg', timeRange: 'day' },
      { signal: undefined },
    )
    assert.equal(capable.timeRangeIgnored, undefined, 'a time:true engine honors the window')
  } finally {
    RoundRobinScheduler.prototype.search = original
    await closeServer(server)
  }
})

test('renderers surface timeRangeIgnored in the human-readable card', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
  const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
  const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
  const research = registered.tools.find((tool) => tool.name === 'search_then_read')

  const advancedText = advancedSearch.output.render({}, {
    backend: 'exa-mcp',
    sources: [],
    timeRangeIgnored: true,
  }).map((block) => block.text).join('')
  assert.ok(advancedText.includes('time window ignored'), 'advanced_search card must say the window was dropped')

  const manyText = searchMany.output.render({}, {
    total: 1,
    succeeded: 1,
    results: [{ query: 'q', ok: true, sources: [], timeRangeIgnored: true }],
  }).map((block) => block.text).join('')
  assert.ok(manyText.includes('time window ignored'), 'search_many card must say the window was dropped')

  const researchText = research.output.render({}, {
    query: 'q',
    backend: 'exa-mcp',
    timeRangeIgnored: true,
    pages: [],
    sources: [],
  }).map((block) => block.text).join('')
  assert.ok(researchText.includes('time window ignored'), 'search_then_read card must say the window was dropped')
})

test('Wave 3 tool outputs remain lossless JSON', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function (request) {
    return { result: { sources: [{ url: 'https://json.test/' + request.query }], truncated: false }, backend: 'mock', attempts: [] }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
    const searchThenRead = registered.tools.find((tool) => tool.name === 'search_then_read')
    const manyValue = await searchMany.execute({ queries: ['lossless'] }, { signal: undefined })
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(manyValue)))
    const researchValue = await searchThenRead.execute({ query: 'lossless' }, { signal: undefined })
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(researchValue)))
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('Wave 3 renderers do not dump full bodies into the card', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
  const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
  const searchMany = registered.tools.find((tool) => tool.name === 'search_many')
  const research = registered.tools.find((tool) => tool.name === 'search_then_read')
  const big = 'x'.repeat(1000)

  const fetchRendered = fetchMany.output.render({}, {
    total: 1,
    succeeded: 1,
    results: [{ inputUrl: 'https://a.test/', url: 'https://a.test/', ok: true, statusCode: 200, body: { kind: 'text', content: big } }],
  }).map((block) => block.text).join('')
  assert.equal(fetchRendered.includes(big), false)
  assert.ok(fetchRendered.includes('https://a.test/'))

  const manyRendered = searchMany.output.render({}, {
    total: 1,
    succeeded: 1,
    results: [{ query: 'q', ok: true, sources: [{ url: 'https://value-marker.test/', title: 'VALUE-MARKER' }] }],
    combinedSources: [{ url: 'https://value-marker.test/' }],
    sources: [{ url: 'https://value-marker.test/', title: 'VALUE-MARKER' }],
  }).map((block) => block.text).join('')
  assert.ok(manyRendered.includes('VALUE-MARKER'))

  const researchRendered = research.output.render({}, {
    query: 'q',
    pages: [{ url: 'https://page.test/', ok: true, excerpt: big.slice(0, 800) }],
    sources: [{ url: 'https://value-marker.test/', title: 'VALUE-MARKER' }],
  }).map((block) => block.text).join('')
  assert.ok(researchRendered.includes('VALUE-MARKER'))
  assert.ok(researchRendered.includes('https://page.test/'))
})
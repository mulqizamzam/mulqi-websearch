/**
 * Wayback fallback: a page that stopped answering is not a page that never
 * existed. Every test here runs offline against a local stand-in for the
 * archive API.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  archiveLookupUrl,
  archiveRawUrl,
  createArchiveMissCache,
  formatArchiveTimestamp,
  pickArchivedSnapshot,
} from '../lib/archive.js'
import { fakeContext, loadPlugin, startServer } from './helpers.mjs'

const ARTICLE = '<html><head><script>var bad=1</script></head><body><p>Archived&nbsp;article body that survived the first failure.</p></body></html>'
const TIMESTAMP = '20240102030405'

function capturePayload(base) {
  return {
    archived_snapshots: {
      closest: {
        available: true,
        status: '200',
        timestamp: TIMESTAMP,
        url: base + '/web/' + TIMESTAMP + '/http://dead.example/page',
      },
    },
  }
}

async function withArchiveServer(payload, handler) {
  const state = { lookups: 0, pages: 0, dead: 0 }
  const base = { value: '' }
  const started = await startServer((request, response) => {
    const path = request.url || '/'
    if (path.startsWith('/available')) {
      state.lookups += 1
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(payload(base.value)))
      return
    }
    if (path.startsWith('/web/')) {
      state.pages += 1
      response.setHeader('content-type', 'text/html')
      response.end(ARTICLE)
      return
    }
    if (path.startsWith('/good')) {
      response.setHeader('content-type', 'text/plain')
      response.end('live page')
      return
    }
    if (path.startsWith('/dead')) {
      state.dead += 1
      response.statusCode = 404
      response.setHeader('content-type', 'text/html')
      response.end('<html><body><p>Not found</p></body></html>')
      return
    }
    response.statusCode = 500
    response.end('unexpected path ' + path)
  })
  base.value = 'http://127.0.0.1:' + started.port
  try {
    await handler({ port: started.port, base: base.value, state })
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
  }
}

test('archiveLookupUrl encodes the target and keeps an existing query string', () => {
  assert.equal(
    archiveLookupUrl('https://example.com/a b?x=1&y=2'),
    'https://archive.org/wayback/available?url=' + encodeURIComponent('https://example.com/a b?x=1&y=2'),
  )
  assert.equal(
    archiveLookupUrl('https://example.com/', 'http://127.0.0.1:9/available?key=1'),
    'http://127.0.0.1:9/available?key=1&url=' + encodeURIComponent('https://example.com/'),
  )
})

test('formatArchiveTimestamp accepts only real 14-digit stamps', () => {
  assert.equal(formatArchiveTimestamp(TIMESTAMP), '2024-01-02T03:04:05Z')
  assert.equal(formatArchiveTimestamp('20241302030405'), '')
  assert.equal(formatArchiveTimestamp('2024'), '')
  assert.equal(formatArchiveTimestamp(''), '')
})

test('archiveRawUrl asks for the untouched capture and is idempotent', () => {
  assert.equal(
    archiveRawUrl('https://web.archive.org/web/' + TIMESTAMP + '/https://example.com/x'),
    'https://web.archive.org/web/' + TIMESTAMP + 'id_/https://example.com/x',
  )
  assert.equal(
    archiveRawUrl('https://web.archive.org/web/' + TIMESTAMP + 'id_/https://example.com/x'),
    'https://web.archive.org/web/' + TIMESTAMP + 'id_/https://example.com/x',
  )
  assert.equal(archiveRawUrl('https://example.com/no-capture-here'), null)
  assert.equal(archiveRawUrl(undefined), null)
})

test('pickArchivedSnapshot rejects everything that is not a usable capture', () => {
  const base = 'https://web.archive.org'
  const picked = pickArchivedSnapshot(capturePayload('https://web.archive.org'))
  assert.equal(picked.url, base + '/web/' + TIMESTAMP + '/http://dead.example/page')
  assert.equal(picked.archivedAt, '2024-01-02T03:04:05Z')
  assert.equal(picked.rawUrl, base + '/web/' + TIMESTAMP + 'id_/http://dead.example/page')
  assert.equal(pickArchivedSnapshot(null), null)
  assert.equal(pickArchivedSnapshot({}), null)
  assert.equal(pickArchivedSnapshot({ archived_snapshots: {} }), null)
  assert.equal(pickArchivedSnapshot({ archived_snapshots: { closest: { available: false } } }), null)
  assert.equal(pickArchivedSnapshot({ archived_snapshots: { closest: { available: true, status: '404', url: 'https://web.archive.org/web/' + TIMESTAMP + '/x' } } }), null)
  assert.equal(pickArchivedSnapshot({ archived_snapshots: { closest: { available: true, status: '200', url: 'file:///etc/passwd' } } }), null)
})

test('a 404 page is rescued from the archive and reported as archived', async () => {
  await withArchiveServer(capturePayload, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const url = 'http://127.0.0.1:' + port + '/dead/page'
    const result = await fetchProvider.fetch({ url }, undefined)
    assert.equal(result.archived, true)
    assert.equal(result.archivedAt, '2024-01-02T03:04:05Z')
    assert.equal(result.url, url)
    assert.match(result.archiveUrl, /\/web\/20240102030405id_\//)
    assert.ok(result.body.content.includes('Archived article body'))
    assert.equal(result.statusCode, 200)
    assert.equal(state.lookups, 1)
    assert.equal(state.pages, 1)
    assert.equal(state.dead, 1)
  })
})

test('a network failure is rescued from the archive', async () => {
  await withArchiveServer(capturePayload, async ({ base }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:1/gone' }, undefined)
    assert.equal(result.archived, true)
    assert.ok(result.body.content.includes('Archived article body'))
    assert.equal(result.url, 'http://127.0.0.1:1/gone')
  })
})

test('without a capture the original 404 response is returned unchanged', async () => {
  await withArchiveServer(() => ({ archived_snapshots: {} }), async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/dead' }, undefined)
    assert.equal(result.statusCode, 404)
    assert.equal('archived' in result, false)
    assert.equal(state.lookups, 1)
    assert.equal(state.pages, 0)
  })
})

test('fetchArchiveFallback: false keeps the fetch path off the archive', async () => {
  await withArchiveServer(capturePayload, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveFallback: false,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const result = await fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/dead' }, undefined)
    assert.equal(result.statusCode, 404)
    assert.equal(state.lookups, 0)
    assert.equal(state.pages, 0)
  })
})

test('a host-policy refusal is never laundered through the archive', async () => {
  await withArchiveServer(capturePayload, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    await assert.rejects(
      () => fetchProvider.fetch({ url: 'http://127.0.0.1:' + port + '/dead' }, undefined),
      // The port check fires before the host check; both are policy refusals.
      (error) => typeof error.code === 'string' && error.code.startsWith('FETCH_'),
    )
    assert.equal(state.lookups, 0)
  })
})
test('fetch_many keeps the archive provenance on the item', async () => {
  await withArchiveServer(capturePayload, async ({ port, base }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const origin = 'http://127.0.0.1:' + port
    const value = await fetchMany.execute({ urls: [origin + '/dead', origin + '/good'] }, { signal: undefined })
    assert.equal(value.succeeded, 2)
    assert.equal(value.results[0].archived, true)
    assert.equal(value.results[0].archivedAt, '2024-01-02T03:04:05Z')
    assert.match(value.results[0].archiveUrl, /id_/)
    assert.ok(value.results[0].body.content.includes('Archived article body'))
    assert.equal(value.results[1].archived, undefined)
  })
})

test('search_then_read marks a page that came from the archive', async () => {
  await withArchiveServer(capturePayload, async ({ port, base }) => {
    const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
    const original = RoundRobinScheduler.prototype.search
    RoundRobinScheduler.prototype.search = async function () {
      return {
        result: { sources: [{ url: 'http://127.0.0.1:' + port + '/dead/page' }], truncated: false },
        backend: 'mock',
        attempts: [],
      }
    }
    try {
      const mod = await loadPlugin()
      const { ctx, registered } = fakeContext()
      mod.apply(ctx, {
        networkPolicy: { allowPrivateHosts: true },
        searchCacheTtlMs: 0,
        fetchCacheTtlMs: 0,
        fetchArchiveEndpoint: base + '/available',
      })
      const research = registered.tools.find((tool) => tool.name === 'search_then_read')
      const value = await research.execute({ query: 'archived', maxPages: 1 }, { signal: undefined })
      assert.equal(value.pageSucceeded, 1)
      assert.equal(value.pages[0].archived, true)
      assert.ok(value.pages[0].excerpt.includes('Archived article body'))
    } finally {
      RoundRobinScheduler.prototype.search = original
    }
  })
})
test('the archive miss cache is bounded, expiring, and off when asked', () => {
  const cache = createArchiveMissCache({ ttlMs: 1000, maxEntries: 2 })
  const now = 1_000_000
  assert.equal(cache.has('https://a.example/', now), false)
  assert.equal(cache.add('https://a.example/', now), true)
  assert.equal(cache.has('https://a.example/', now + 500), true)
  assert.equal(cache.has('https://a.example/', now + 1000), false, 'an expired row is not a hit')
  assert.equal(cache.add('', now), false)
  assert.equal(cache.add('https://b.example/', now), true)
  assert.equal(cache.add('https://c.example/', now), true)
  assert.equal(cache.size(), 2, 'the map is bounded')
  assert.equal(cache.add('https://d.example/', now), true)
  assert.equal(cache.size(), 2)
  assert.equal(cache.has('https://b.example/', now), false, 'the oldest row was evicted')
  assert.equal(cache.has('https://d.example/', now), true)
  cache.clear()
  assert.equal(cache.size(), 0)
})

test('a known-dead page asks the archive once', async () => {
  await withArchiveServer(function () { return { archived_snapshots: {} } }, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const target = 'http://127.0.0.1:' + port + '/dead'
    const first = await fetchProvider.fetch({ url: target }, undefined)
    assert.equal(first.statusCode, 404)
    const second = await fetchProvider.fetch({ url: target }, undefined)
    assert.equal(second.statusCode, 404, 'the caller still gets the real status')
    assert.equal(state.lookups, 1, 'the second fetch must not ask again')
    const stats = await registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
    assert.equal(stats.fetchPath.archive.lookups, 1)
    assert.equal(stats.fetchPath.archive.misses, 1)
    assert.equal(stats.fetchPath.archive.suppressed, 1)
    assert.equal(stats.fetchPath.archive.hitRate, 0)
  })
})

test('fetchArchiveMissTtlMs: 0 keeps every lookup', async () => {
  await withArchiveServer(function () { return { archived_snapshots: {} } }, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveMissTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const target = 'http://127.0.0.1:' + port + '/dead'
    await fetchProvider.fetch({ url: target }, undefined)
    await fetchProvider.fetch({ url: target }, undefined)
    assert.equal(state.lookups, 2)
  })
})

test('a rescue is never remembered as a miss', async () => {
  await withArchiveServer(capturePayload, async ({ port, base, state }) => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base + '/available',
    })
    const fetchProvider = registered.fetch[0]
    const target = 'http://127.0.0.1:' + port + '/dead'
    const first = await fetchProvider.fetch({ url: target }, undefined)
    assert.equal(first.archived, true)
    const second = await fetchProvider.fetch({ url: target }, undefined)
    assert.equal(second.archived, true)
    assert.equal(state.lookups, 2, 'a page with a capture keeps being served from it')
  })
})

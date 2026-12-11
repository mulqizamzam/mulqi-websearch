/**
 * Fetch-path counters: the numbers that explain a slow or degraded fetch.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFetchMetrics } from '../lib/fetch-metrics.js'
import { fakeContext, loadPlugin, startServer } from './helpers.mjs'

const TIMESTAMP = '20240102030405'

function statsTool(registered) {
  return registered.tools.find((tool) => tool.name === 'search_stats')
}

test('archive counters separate a rescue from a miss and an error', () => {
  const metrics = createFetchMetrics()
  metrics.recordArchive('rescued')
  metrics.recordArchive('miss')
  metrics.recordArchive('miss')
  metrics.recordArchive('error')
  const snapshot = metrics.snapshot()
  assert.equal(snapshot.archive.lookups, 4)
  assert.equal(snapshot.archive.rescued, 1)
  assert.equal(snapshot.archive.misses, 2)
  assert.equal(snapshot.archive.errors, 1)
  assert.equal(snapshot.archive.hitRate, 0.25)
  assert.equal(typeof snapshot.archive.lastRescuedAt, 'number')
})

test('charset counters ignore UTF-8 and stay bounded', () => {
  const metrics = createFetchMetrics()
  metrics.recordCharset({ charset: 'utf-8' })
  metrics.recordCharset({ charset: '' })
  metrics.recordCharset({ charset: 'windows-1252' })
  metrics.recordCharset({ charset: 'shift_jis', sniffed: true })
  metrics.recordCharset({ charset: 'utf-8', rejected: 'x-made-up' })
  let snapshot = metrics.snapshot()
  assert.equal(snapshot.charset.legacyDecodes, 2)
  assert.equal(snapshot.charset.sniffedDecodes, 1)
  assert.equal(snapshot.charset.rejectedLabels, 1)
  assert.deepEqual(snapshot.charset.byLabel, [
    { charset: 'windows-1252', count: 1 },
    { charset: 'shift_jis', count: 1 },
  ])
  for (let i = 0; i < 12; i += 1) metrics.recordCharset({ charset: 'label-' + i })
  snapshot = metrics.snapshot()
  assert.equal(snapshot.charset.byLabel.length, 8)
  assert.equal(snapshot.charset.legacyDecodes, 14)
})

test('search_stats reports an archive rescue it actually performed', async () => {
  const state = { lookups: 0 }
  const base = { value: '' }
  const started = await startServer((request, response) => {
    const path = request.url || '/'
    if (path.startsWith('/available')) {
      state.lookups += 1
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        archived_snapshots: {
          closest: {
            available: true,
            status: '200',
            timestamp: TIMESTAMP,
            url: base.value + '/web/' + TIMESTAMP + '/http://dead.example/x',
          },
        },
      }))
      return
    }
    if (path.startsWith('/web/')) {
      response.setHeader('content-type', 'text/html')
      response.end('<html><body><p>captured body</p></body></html>')
      return
    }
    response.statusCode = 404
    response.end('gone')
  })
  base.value = 'http://127.0.0.1:' + started.port
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveEndpoint: base.value + '/available',
    })
    const url = base.value + '/dead'
    await registered.fetch[0].fetch({ url }, undefined)
    const stats = await statsTool(registered).execute({}, { signal: undefined })
    assert.equal(stats.fetchPath.archive.lookups, 1)
    assert.equal(stats.fetchPath.archive.rescued, 1)
    assert.equal(stats.fetchPath.archive.misses, 0)
    assert.equal(typeof stats.fetchPath.archive.lastRescuedAt, 'number')
    assert.equal(state.lookups, 1)
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
  }
})

test('search_stats reports the charset a body was decoded with', async () => {
  const bodies = {
    '/legacy': {
      type: 'text/html; charset=windows-1252',
      bytes: Buffer.concat([Buffer.from('<html><body><p>'), Buffer.from([0x93, 0x41, 0x94]), Buffer.from('</p></body></html>')]),
    },
    '/meta': {
      type: 'text/html',
      bytes: Buffer.concat([
        Buffer.from('<html><head><meta charset="shift_jis"></head><body><p>'),
        Buffer.from([0x93, 0xfa]),
        Buffer.from('</p></body></html>'),
      ]),
    },
    '/plain': { type: 'text/plain', bytes: Buffer.from('plain') },
  }
  const started = await startServer((request, response) => {
    const entry = bodies[request.url]
    if (!entry) {
      response.statusCode = 404
      response.end('no')
      return
    }
    response.setHeader('content-type', entry.type)
    response.end(entry.bytes)
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0 })
    const provider = registered.fetch[0]
    const origin = 'http://127.0.0.1:' + started.port
    await provider.fetch({ url: origin + '/legacy' }, undefined)
    await provider.fetch({ url: origin + '/meta' }, undefined)
    await provider.fetch({ url: origin + '/plain' }, undefined)
    const stats = await statsTool(registered).execute({}, { signal: undefined })
    assert.equal(stats.fetchPath.charset.legacyDecodes, 2)
    assert.equal(stats.fetchPath.charset.sniffedDecodes, 1)
    assert.equal(stats.fetchPath.charset.rejectedLabels, 0)
    const labels = stats.fetchPath.charset.byLabel.map((row) => row.charset).sort()
    assert.deepEqual(labels, ['shift_jis', 'windows-1252'])
  } finally {
    await new Promise((resolve) => started.server.close(resolve))
  }
})
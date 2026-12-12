/**
 * The SearXNG instance-dead store: per-apply scoping, refusal extension
 * semantics, position-safe persistence, and two plugin instances in one
 * process keeping separate pictures of which instances are quiet.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSearxngStore } from '../lib/searxng-store.js'
import { searxngSearch } from '../lib/backends.js'
import { fakeContext, loadPlugin } from './helpers.mjs'

function withFetch(stub, fn) {
  const previous = globalThis.fetch
  globalThis.fetch = stub
  return Promise.resolve()
    .then(fn)
    .finally(function () { globalThis.fetch = previous })
}

function refused(status, retryAfter) {
  const headers = new Map()
  if (retryAfter !== null) headers.set('retry-after', retryAfter)
  return function () {
    return Promise.resolve(new Response('', { status, headers }))
  }
}

test('a refusal extends a cooldown, never shortens it', () => {
  const store = createSearxngStore()
  const now = Date.now()
  store.markDead('https://a.example', now + 30_000)
  assert.equal(store.until('https://a.example', now), now + 30_000)
  store.markDead('https://a.example', now + 20_000)
  assert.equal(store.until('https://a.example', now), now + 30_000, 'the shorter refusal is ignored')
  store.markDead('https://a.example', now + 90_000)
  assert.equal(store.until('https://a.example', now), now + 90_000, 'a longer one extends')
  store.markDead('not-a-url', now + 90_000)
  assert.equal(store.size(), 1, 'non-URL bases are refused')
  store.clear('https://a.example')
  assert.equal(store.size(), 0)
})

test('expired entries prune themselves and imports validate every row', () => {
  const store = createSearxngStore()
  const now = Date.now()
  store.markDead('https://gone.example', now - 1)
  assert.equal(store.until('https://gone.example', now), 0, 'an expired row is forgotten on read')
  const restored = store.import([
    { base: 'https://ok.example', until: now + 300_000 },
    { base: 'https://ok.example', until: now + 90_000 }, // shorter: markDead refuses it, not counted
    { base: 'file://nope', until: now + 300_000 },
    { base: 'https://stale.example', until: now - 1 },
    null,
  ], now)
  assert.equal(restored, 1)
  assert.equal(store.size(), 1)
  assert.equal(store.import('not-an-array', now), 0)
})

test('change notifications fire only on real changes', () => {
  const store = createSearxngStore()
  let changes = 0
  store.onChange(function () { changes += 1 })
  const now = Date.now()
  store.markDead('https://n.example', now + 60_000)
  assert.equal(changes, 1)
  store.markDead('https://n.example', now + 30_000)
  assert.equal(changes, 1, 'a shorter refusal changes nothing')
  store.clear('https://n.example')
  assert.equal(changes, 2, 'a clear is also a change')
})

test('two apply()s in one process keep separate SearXNG memories', async () => {
  const mod = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = mod.BACKENDS.slice()
  const previousHome = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    mod.BACKENDS.length = 0
    mod.BACKENDS.push({
      id: 'searxng', label: 'SearXNG', group: 'free', tier: 'scraper', time: true, timeoutMs: 5000,
      run: function (query, n, ctx, signal) { return searxngSearch(query, n, ctx, signal) },
    })
    const plugin = await loadPlugin()
    const { ctx: first, registered: firstTools } = fakeContext()
    plugin.apply(first, { searxngInstances: ['https://quiet.example'], searchCacheTtlMs: 0 })
    await withFetch(
      refused(429, '90'),
      async function () {
        await assert.rejects(
          function () { return firstTools.tools.find(function (tool) { return tool.name === 'advanced_search' }).execute({ query: 'one' }, { signal: undefined }) },
          /all SearXNG instances failed/,
        )
      },
    )
    const one = await firstTools.tools.find(function (tool) { return tool.name === 'search_stats' }).execute({}, { signal: undefined })
    assert.equal(one.egress.searxngInstances.length, 1, 'the first instance knows quiet.example is down')

    const { ctx: second, registered: secondTools } = fakeContext()
    plugin.apply(second, { searxngInstances: ['https://quiet.example'], searchCacheTtlMs: 0 })
    const two = await secondTools.tools.find(function (tool) { return tool.name === 'search_stats' }).execute({}, { signal: undefined })
    assert.equal(two.egress.searxngInstances.length, 0, 'the second instance has no memory of the first')
    for (const cleanup of firstTools.cleansups) cleanup()
    for (const cleanup of secondTools.cleansups) cleanup()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    mod.BACKENDS.length = 0
    mod.BACKENDS.push(...saved)
  }
})

test('a refused instance is quiet across a restart', async () => {
  const mod = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = mod.BACKENDS.slice()
  const home = mkdtempSync(join(tmpdir(), 'mulqi-searxng-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    mod.BACKENDS.length = 0
    mod.BACKENDS.push({
      id: 'searxng', label: 'SearXNG', group: 'free', tier: 'scraper', time: true, timeoutMs: 5000,
      run: function (query, n, ctx, signal) { return searxngSearch(query, n, ctx, signal) },
    })
    const plugin = await loadPlugin()
    const { ctx: first, registered: firstTools } = fakeContext()
    plugin.apply(first, { searxngInstances: ['https://restart.example'], searchCacheTtlMs: 0 })
    await withFetch(
      refused(429, '90'),
      async function () {
        await assert.rejects(
          function () { return firstTools.tools.find(function (tool) { return tool.name === 'advanced_search' }).execute({ query: 'probe' }, { signal: undefined }) },
          /all SearXNG instances failed/,
        )
      },
    )
    for (const cleanup of firstTools.cleansups) cleanup() // writes the state file on unload
    const file = JSON.parse(readFileSync(join(home, 'state', 'mulqi-websearch-searxng.json'), 'utf8'))
    assert.equal(file.searxng.length, 1)
    assert.equal(file.searxng[0].base, 'https://restart.example')
    assert.ok(!JSON.stringify(file).includes('probe'), 'no query or key material in the file')

    const { ctx: second, registered: secondTools } = fakeContext()
    plugin.apply(second, { searxngInstances: ['https://restart.example'], searchCacheTtlMs: 0 })
    const stats = await secondTools.tools.find(function (tool) { return tool.name === 'search_stats' }).execute({}, { signal: undefined })
    assert.equal(stats.egress.searxngRestored, 1, 'the quiet instance comes back after a restart')
    assert.equal(stats.egress.searxngInstances.length, 1)
    assert.ok(stats.egress.searxngInstances[0].coolingMs > 80_000, 'the 90-second hint survives the trip')
    for (const cleanup of secondTools.cleansups) cleanup()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    mod.BACKENDS.length = 0
    mod.BACKENDS.push(...saved)
    rmSync(home, { recursive: true, force: true })
  }
})
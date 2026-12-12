/**
 * Engine health across restarts: the file format, and the round trip through a
 * real plugin load. Everything runs in a temporary DSH_HOME.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHealthPersister, readHealthState, resolveHealthStatePath, writeHealthState } from '../lib/health-state.js'
import { RoundRobinScheduler } from '../lib/scheduler.js'
import { fakeContext, loadPlugin } from './helpers.mjs'

test('the persister coalesces changes into one write per window', async () => {
  const written = []
  const persister = createHealthPersister({
    path: '/tmp/health.json',
    intervalMs: 10,
    snapshot: function () { return { version: 1, savedAt: written.length + 1, rows: [] } },
    write: function (path, state) { written.push({ path, state }); return true },
  })
  for (let i = 0; i < 10; i += 1) persister.touch()
  assert.equal(persister.stats().coalesced, 9)
  assert.equal(persister.pending(), true)
  assert.equal(written.length, 0, 'nothing is written before the window closes')
  await new Promise(function (resolve) { setTimeout(resolve, 40) })
  assert.equal(written.length, 1)
  assert.equal(persister.pending(), false)
  assert.equal(persister.stats().writes, 1)
  persister.dispose()
})

test('the persister flushes on dispose and then goes quiet', async () => {
  const written = []
  const persister = createHealthPersister({
    path: '/tmp/health.json',
    intervalMs: 60000,
    snapshot: function () { return { version: 1, rows: [{ id: 'alpha' }] } },
    write: function (_path, state) { written.push(state); return true },
  })
  persister.touch()
  assert.equal(persister.pending(), true)
  // A pending unload must not lose the change: dispose writes it now.
  assert.equal(persister.dispose(), true)
  assert.equal(written.length, 1)
  assert.deepEqual(written[0].rows, [{ id: 'alpha' }])
  assert.equal(persister.pending(), false)
  assert.equal(persister.touch(), false, 'a disposed persister never re-arms')
  assert.equal(persister.dispose(), false)
  await new Promise(function (resolve) { setTimeout(resolve, 20) })
  assert.equal(written.length, 1, 'the cleared timer must not write again')
})

test('an interval of 0 and a missing path both mean no periodic write', async () => {
  const written = []
  const write = function (_path, state) { written.push(state); return true }
  const off = createHealthPersister({ path: '/tmp/x.json', intervalMs: 0, snapshot: () => ({}), write })
  assert.equal(off.touch(), false)
  assert.equal(off.pending(), false)
  const homeless = createHealthPersister({ path: '', intervalMs: 10, snapshot: () => ({}), write })
  assert.equal(homeless.touch(), false)
  assert.equal(homeless.dispose(), false)
  await new Promise(function (resolve) { setTimeout(resolve, 20) })
  assert.equal(written.length, 0)
})

test('a failing write is counted, never thrown', () => {
  const persister = createHealthPersister({
    path: '/tmp/x.json',
    intervalMs: 0,
    snapshot: function () { return {} },
    write: function () { return false },
  })
  assert.equal(persister.flush(), false)
  assert.equal(persister.stats().failures, 1)
  assert.equal(persister.stats().writes, 0)
})

const backends = [
  { id: 'alpha', label: 'alpha', group: 'free', tier: 'scraper', time: false, timeoutMs: 5000, run: async () => ({ sources: [], truncated: false }) },
  { id: 'beta', label: 'beta', group: 'free', tier: 'scraper', time: false, timeoutMs: 5000, run: async () => ({ sources: [], truncated: false }) },
]

test('the state path needs a home, unless one is given explicitly', () => {
  const previous = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    assert.equal(resolveHealthStatePath({ enabled: false, home: '/tmp/x' }), null)
    assert.equal(resolveHealthStatePath({ home: '' }), null)
    assert.equal(resolveHealthStatePath({ home: '/tmp/x' }), join('/tmp/x', 'state', 'mulqi-websearch-health.json'))
    assert.equal(resolveHealthStatePath({ path: '/tmp/explicit.json' }), '/tmp/explicit.json')
    process.env.DSH_HOME = '/tmp/env-home'
    assert.equal(resolveHealthStatePath({}), join('/tmp/env-home', 'state', 'mulqi-websearch-health.json'))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('the state file round-trips and never throws on bad input', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mulqi-health-'))
  try {
    const path = join(dir, 'nested', 'health.json')
    assert.equal(readHealthState(path), null)
    assert.equal(writeHealthState(path, { version: 1, savedAt: 1, rows: [{ id: 'alpha' }] }), true)
    assert.deepEqual(readHealthState(path), { version: 1, savedAt: 1, rows: [{ id: 'alpha' }] })
    assert.equal(writeHealthState('', {}), false)
    assert.equal(readHealthState(''), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('export keeps only state that still matters and import drops the rest', () => {
  const scheduler = new RoundRobinScheduler(backends, { cooldownBaseMs: 1000, suspicionWindowMs: 60000 })
  scheduler.markFail('alpha', new Error('boom'))
  const state = scheduler.exportHealth(Date.now())
  assert.equal(state.version, 1)
  assert.equal(state.rows.length, 1)
  assert.equal(state.rows[0].id, 'alpha')
  assert.equal('lastError' in state.rows[0], false)

  assert.equal(scheduler.exportHealth(Date.now() + 3600000).rows.length, 0)

  const fresh = new RoundRobinScheduler(backends, { cooldownBaseMs: 1000, suspicionWindowMs: 60000 })
  assert.equal(fresh.importHealth(state), 1)
  assert.equal(fresh.isCooling('alpha'), true)
  assert.equal(fresh.isCooling('beta'), false)

  const later = new RoundRobinScheduler(backends, { cooldownBaseMs: 1000 })
  assert.equal(later.importHealth(state, Date.now() + 3600000), 0)
  assert.equal(later.importHealth({ version: 1, rows: [{ id: 'gone', until: Date.now() + 60000 }] }), 0)
  assert.equal(later.importHealth(null), 0)
  assert.equal(later.importHealth({ version: 2, rows: [] }), 0)
  assert.equal(later.importHealth({ version: 1, rows: 'nope' }), 0)
})

async function withFailingBackend(home, run) {
  const mod = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = mod.BACKENDS.slice()
  mod.BACKENDS.length = 0
  mod.BACKENDS.push({
    id: 'boom', label: 'boom', group: 'free', tier: 'scraper', time: false, timeoutMs: 1000,
    run: async function () { throw new Error('engine refused') },
  })
  const previous = process.env.DSH_HOME
  if (home === null) delete process.env.DSH_HOME
  else process.env.DSH_HOME = home
  try {
    return await run()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    mod.BACKENDS.length = 0
    mod.BACKENDS.push(...saved)
  }
}

test('a cooldown survives a restart through DSH_HOME', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mulqi-dsh-'))
  try {
    await withFailingBackend(home, async () => {
      const first = await loadPlugin()
      const firstCtx = fakeContext()
      first.apply(firstCtx.ctx, { searchCacheTtlMs: 0 })
      const advanced = firstCtx.registered.tools.find((tool) => tool.name === 'advanced_search')
      await assert.rejects(() => advanced.execute({ query: 'health probe' }, { signal: undefined }))
      for (const cleanup of firstCtx.registered.cleansups) cleanup()

      const path = join(home, 'state', 'mulqi-websearch-health.json')
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(saved.version, 1)
      assert.equal(saved.rows.length, 1)
      assert.equal(saved.rows[0].id, 'boom')

      const second = await loadPlugin()
      const secondCtx = fakeContext()
      second.apply(secondCtx.ctx, { searchCacheTtlMs: 0 })
      const stats = await secondCtx.registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
      assert.equal(stats.engineHealth.persisted, true)
      assert.equal(stats.engineHealth.restored, 1)
      const row = stats.health.find((entry) => entry.id === 'boom')
      assert.ok(row.coolingMs > 0, 'the restored cooldown must still bench the engine')
      for (const cleanup of secondCtx.registered.cleansups) cleanup()
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a cooldown reaches the file before the plugin unloads', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mulqi-dsh-'))
  try {
    await withFailingBackend(home, async () => {
      const mod = await loadPlugin()
      const { ctx, registered } = fakeContext()
      mod.apply(ctx, { searchCacheTtlMs: 0, engineHealthSaveIntervalMs: 10 })
      const advanced = registered.tools.find((tool) => tool.name === 'advanced_search')
      await assert.rejects(() => advanced.execute({ query: 'crash probe' }, { signal: undefined }))
      const path = join(home, 'state', 'mulqi-websearch-health.json')
      // No cleanup here on purpose: a killed process never runs one.
      await new Promise(function (resolve) { setTimeout(resolve, 80) })
      const saved = JSON.parse(readFileSync(path, 'utf8'))
      assert.equal(saved.rows.length, 1)
      assert.equal(saved.rows[0].id, 'boom')
      const stats = await registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
      assert.equal(stats.engineHealth.saveIntervalMs, 10)
      assert.ok(stats.engineHealth.saved >= 1)
      for (const cleanup of registered.cleansups) cleanup()
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('persistence stays off without DSH_HOME or when disabled', async () => {
  await withFailingBackend(null, async () => {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { searchCacheTtlMs: 0 })
    const stats = await registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
    assert.equal(stats.engineHealth.persisted, false)
    assert.equal(stats.engineHealth.path, null)
    for (const cleanup of registered.cleansups) cleanup()
  })

  const home = mkdtempSync(join(tmpdir(), 'mulqi-dsh-'))
  try {
    await withFailingBackend(home, async () => {
      const mod = await loadPlugin()
      const { ctx, registered } = fakeContext()
      mod.apply(ctx, { searchCacheTtlMs: 0, persistEngineHealth: false })
      const stats = await registered.tools.find((tool) => tool.name === 'search_stats').execute({}, { signal: undefined })
      assert.equal(stats.engineHealth.persisted, false)
      for (const cleanup of registered.cleansups) cleanup()
      assert.throws(() => readFileSync(join(home, 'state', 'mulqi-websearch-health.json')))
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

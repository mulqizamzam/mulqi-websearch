/**
 * Engine health across restarts: the file format, and the round trip through a
 * real plugin load. Everything runs in a temporary DSH_HOME.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readHealthState, resolveHealthStatePath, writeHealthState } from '../lib/health-state.js'
import { RoundRobinScheduler } from '../lib/scheduler.js'
import { fakeContext, loadPlugin } from './helpers.mjs'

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

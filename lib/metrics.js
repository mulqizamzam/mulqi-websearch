/**
 * Bounded, read-only search metrics for Mulqi Websearch.
 *
 * The metrics are process-local. They are intentionally small: rolling latency
 * arrays, per-engine counters, and redacted last-error strings. No request
 * body, source, or secret is stored.
 */

const DEFAULT_MAX_SAMPLES = 200
const MAX_ERROR_CHARS = 200

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null
  const rank = Math.ceil(fraction * sorted.length)
  const index = Math.min(Math.max(rank - 1, 0), sorted.length - 1)
  return sorted[index]
}

function average(sorted) {
  if (sorted.length === 0) return null
  let total = 0
  for (const value of sorted) total += value
  return Math.round(total / sorted.length)
}

export function createSearchMetrics({ backendIds = [], redact = (value) => value } = {}) {
  const totals = {
    searches: 0,
    aborted: 0,
    budgetExhausted: 0,
    noResults: 0,
    allBackendsFailed: 0,
    staleServed: 0,
  }
  const globalSamples = []
  const engines = new Map()
  for (const id of backendIds) {
    engines.set(id, {
      id,
      attempts: 0,
      ok: 0,
      empty: 0,
      failed: 0,
      blocked: 0,
      samples: [],
      lastError: null,
    })
  }

  function engineOf(id) {
    let entry = engines.get(id)
    if (!entry) {
      entry = { id, attempts: 0, ok: 0, empty: 0, failed: 0, blocked: 0, samples: [], lastError: null }
      engines.set(id, entry)
    }
    return entry
  }

  function pushSample(list, value) {
    list.push(value)
    if (list.length > DEFAULT_MAX_SAMPLES) list.shift()
  }

  function recordSearch({ ms, attempts = [], error = null, stale = false } = {}) {
    totals.searches += 1
    pushSample(globalSamples, ms)
    if (stale) {
      totals.staleServed += 1
      return
    }
    if (error) {
      switch (error.code) {
        case 'MULQI_ABORTED':
          totals.aborted += 1
          break
        case 'MULQI_BUDGET_EXHAUSTED':
          totals.budgetExhausted += 1
          break
        case 'MULQI_NO_RESULTS':
          totals.noResults += 1
          break
        case 'MULQI_ALL_BACKENDS_FAILED':
          totals.allBackendsFailed += 1
          break
        default:
          break
      }
    }
    for (const attempt of attempts) {
      if (!attempt || typeof attempt.backend !== 'string') continue
      const entry = engineOf(attempt.backend)
      entry.attempts += 1
      if (typeof attempt.ms === 'number' && Number.isFinite(attempt.ms)) pushSample(entry.samples, attempt.ms)
      if (attempt.ok === true) {
        entry.ok += 1
        entry.lastError = null
      } else {
        if (attempt.empty === true) entry.empty += 1
        else if (attempt.blocked === true) entry.blocked += 1
        else entry.failed += 1
        if (typeof attempt.error === 'string' && attempt.error !== '') {
          entry.lastError = String(redact(attempt.error)).slice(0, MAX_ERROR_CHARS)
        }
      }
    }
  }

  function snapshot() {
    const sortedGlobal = [...globalSamples].sort((a, b) => a - b)
    const rows = []
    for (const id of backendIds) {
      const entry = engineOf(id)
      const sorted = [...entry.samples].sort((a, b) => a - b)
      rows.push({
        id: entry.id,
        attempts: entry.attempts,
        ok: entry.ok,
        empty: entry.empty,
        failed: entry.failed,
        blocked: entry.blocked,
        avgMs: average(sorted),
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        lastError: entry.lastError,
      })
    }
    // Include engines that appeared at runtime even if they were not declared up front.
    for (const entry of engines.values()) {
      if (backendIds.includes(entry.id)) continue
      const sorted = [...entry.samples].sort((a, b) => a - b)
      rows.push({
        id: entry.id,
        attempts: entry.attempts,
        ok: entry.ok,
        empty: entry.empty,
        failed: entry.failed,
        blocked: entry.blocked,
        avgMs: average(sorted),
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        lastError: entry.lastError,
      })
    }
    return {
      engines: rows,
      totals: {
        searches: totals.searches,
        aborted: totals.aborted,
        budgetExhausted: totals.budgetExhausted,
        noResults: totals.noResults,
        allBackendsFailed: totals.allBackendsFailed,
        staleServed: totals.staleServed,
        avgWallMs: average(sortedGlobal),
        p50WallMs: percentile(sortedGlobal, 0.5),
        p95WallMs: percentile(sortedGlobal, 0.95),
      },
    }
  }

  return { recordSearch, snapshot }
}
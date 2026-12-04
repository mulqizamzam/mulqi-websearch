/**
 * Bounded single-flight TTL caches for normalized search and fetch outcomes.
 *
 * The search cache supports an optional stale window so a total engine failure
 * can still return the last successful answer, clearly flagged as stale.
 * The fetch cache stores only results its caller says are cacheable.
 */

export function createSearchCache({ ttlMs = 60_000, maxEntries = 50, staleTtlMs = 3_600_000 } = {}) {
  const entries = new Map() // key -> { settled, outcome, expiresAt, staleExpiresAt, settledAt, promise }
  const stats = { hits: 0, misses: 0, inFlightJoins: 0 }

  function cloneOutcome(outcome) {
    return {
      ...outcome,
      result: {
        ...outcome.result,
        sources: (outcome.result.sources ?? []).map((source) => ({ ...source })),
      },
      attempts: (outcome.attempts ?? []).map((attempt) => ({ ...attempt })),
    }
  }

  function evict() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  function peak(key, compute) {
    const now = Date.now()
    const existing = entries.get(key)
    let staleCandidate = null
    if (existing) {
      if (existing.settled) {
        if (existing.expiresAt > now) {
          stats.hits += 1
          entries.delete(key)
          entries.set(key, existing) // LRU refresh
          return Promise.resolve(cloneOutcome(existing.outcome))
        }
        if (existing.staleExpiresAt > now && existing.outcome) staleCandidate = existing
        entries.delete(key) // expired
      } else {
        stats.inFlightJoins += 1
        return existing.promise // in-flight: join it, do not start a second attempt
      }
    }
    stats.misses += 1
    const entry = {
      settled: false,
      outcome: undefined,
      expiresAt: 0,
      staleExpiresAt: staleCandidate ? staleCandidate.staleExpiresAt : 0,
      settledAt: staleCandidate ? staleCandidate.settledAt : 0,
      promise: null,
    }
    entry.promise = Promise.resolve()
      .then(compute)
      .then(
        function (outcome) {
          const settledAt = Date.now()
          entry.settled = true
          // Store one isolated copy; the caller that computed the outcome owns
          // the original, so cloning a second time is pure allocation.
          entry.outcome = cloneOutcome(outcome)
          entry.expiresAt = settledAt + ttlMs
          entry.staleExpiresAt = settledAt + staleTtlMs
          entry.settledAt = settledAt
          evict()
          return outcome
        },
        function (error) {
          entry.settled = true
          // Keep an expired entry available as stale evidence only while its
          // stale window has not passed and no newer entry replaced it.
          if (entries.get(key) === entry && staleCandidate && staleCandidate.staleExpiresAt > Date.now() && staleCandidate.outcome) {
            entry.outcome = cloneOutcome(staleCandidate.outcome)
            entry.staleExpiresAt = staleCandidate.staleExpiresAt
            entry.settledAt = staleCandidate.settledAt
          } else if (entries.get(key) === entry) {
            entries.delete(key)
          }
          throw error
        }
      )
    entries.set(key, entry)
    evict()
    return entry.promise
  }

  function stale(key) {
    const entry = entries.get(key)
    const now = Date.now()
    if (!entry || !entry.settled || !entry.outcome || entry.expiresAt > now || entry.staleExpiresAt <= now) return null
    return { outcome: cloneOutcome(entry.outcome), ageMs: now - entry.settledAt }
  }

  function clear() {
    entries.clear()
  }

  return {
    peak,
    stale,
    clear,
    size: function () { return entries.size },
    stats: function () {
      return {
        hits: stats.hits,
        misses: stats.misses,
        inFlightJoins: stats.inFlightJoins,
        size: entries.size,
        maxEntries,
      }
    },
  }
}

export function createFetchCache({ ttlMs = 300_000, maxEntries = 20, shouldCache } = {}) {
  const entries = new Map()
  const stats = { hits: 0, misses: 0, inFlightJoins: 0 }
  const cacheable = typeof shouldCache === 'function' ? shouldCache : (result) => result && result.statusCode >= 200 && result.statusCode < 300

  function cloneResult(result) {
    return {
      ...result,
      body: result.body ? { ...result.body } : undefined,
    }
  }

  function evict() {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  function peak(key, compute) {
    const now = Date.now()
    const existing = entries.get(key)
    if (existing) {
      if (existing.settled) {
        if (existing.expiresAt > now && existing.outcome !== undefined) {
          stats.hits += 1
          entries.delete(key)
          entries.set(key, existing)
          return Promise.resolve(cloneResult(existing.outcome))
        }
        entries.delete(key)
      } else {
        stats.inFlightJoins += 1
        return existing.promise
      }
    }
    stats.misses += 1
    const entry = { settled: false, outcome: undefined, expiresAt: 0, promise: null }
    entry.promise = Promise.resolve()
      .then(compute)
      .then(
        function (result) {
          entry.settled = true
          if (cacheable(result)) {
            entry.outcome = cloneResult(result)
            entry.expiresAt = Date.now() + ttlMs
            evict()
          } else if (entries.get(key) === entry) {
            entries.delete(key)
          }
          return result
        },
        function (error) {
          entry.settled = true
          if (entries.get(key) === entry) entries.delete(key)
          throw error
        }
      )
    entries.set(key, entry)
    evict()
    return entry.promise
  }

  function clear() {
    entries.clear()
  }

  return {
    peak,
    clear,
    size: function () { return entries.size },
    stats: function () {
      return {
        hits: stats.hits,
        misses: stats.misses,
        inFlightJoins: stats.inFlightJoins,
        size: entries.size,
        maxEntries,
      }
    },
  }
}

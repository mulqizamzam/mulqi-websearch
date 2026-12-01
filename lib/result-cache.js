/**
 * Bounded single-flight TTL cache for normalized search outcomes.
 *
 * Why: repeated identical searches (an LLM re-running a query) redo the whole
 * network + parse pipeline. One hit replaces a 1-5s engine call with a map
 * lookup, and concurrent identical searches share one in-flight attempt
 * instead of stampeding the engine.
 *
 * Bounds: LRU of `maxEntries` entries (oldest evicted first), per-entry TTL,
 * failures are never stored. The stored value is a clone; hits hand out
 * fresh clones so callers can never mutate the shared entry.
 */
export function createSearchCache({ ttlMs = 60_000, maxEntries = 50 } = {}) {
  const entries = new Map() // key -> { settled, outcome, expiresAt, promise }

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

  /**
   * Look up `key`, or run `compute()` and store its successful outcome.
   * Concurrent calls with the same key share one in-flight attempt.
   * @returns {Promise<object>} the scheduler outcome ({ result, backend, attempts })
   */
  function peak(key, compute) {
    const now = Date.now()
    const hit = entries.get(key)
    if (hit) {
      if (hit.settled) {
        if (hit.expiresAt > now) {
          entries.delete(key)
          entries.set(key, hit) // LRU refresh
          return Promise.resolve(cloneOutcome(hit.outcome))
        }
        entries.delete(key) // expired
      } else {
        return hit.promise // in-flight: join it, do not start a second attempt
      }
    }
    const entry = { settled: false, outcome: undefined, expiresAt: 0, promise: null }
    entry.promise = Promise.resolve()
      .then(compute)
      .then(
        function (outcome) {
          entry.settled = true
          entry.outcome = cloneOutcome(outcome)
          entry.expiresAt = Date.now() + ttlMs
          evict()
          return cloneOutcome(outcome)
        },
        function (error) {
          entry.settled = true
          // Only drop the map entry while it still holds THIS entry: a later
          // call may have created a fresh in-flight entry under the same key
          // (LRU eviction of the pending one); deleting that would kill it.
          if (entries.get(key) === entry) entries.delete(key)
          // a failure must never be served to later callers
          throw error
        }
      )
    entries.set(key, entry)
    evict()
    return entry.promise
  }

  /** Drop every entry (diagnostics / tests). */
  function clear() {
    entries.clear()
  }

  return {
    peak,
    clear,
    size: function () { return entries.size },
  }
}
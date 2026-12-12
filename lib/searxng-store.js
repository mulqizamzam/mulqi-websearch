/**
 * Per-instance cooldown for a SearXNG base that refused the JSON API.
 *
 * A store instead of a module-level map: one DSH process can host several
 * plugin instances, and each of them keeps its own picture of which
 * third-party instances are quiet right now. `defaultSearxngStore` keeps
 * plain library use (no apply()) working.
 */

export function createSearxngStore() {
  const cooling = new Map() // base -> epoch ms
  const listeners = []

  function until(base, now = Date.now()) {
    const active = cooling.get(base)
    if (active === undefined) return 0
    if (!(active > now)) {
      cooling.delete(base)
      return 0
    }
    return active
  }

  function notify() {
    for (const listener of listeners.slice()) {
      try { listener() } catch { /* a listener must not break a search */ }
    }
  }

  return {
    until,
    markDead: function (base, untilMs) {
      if (typeof base !== 'string' || !/^https?:\/\//i.test(base)) return
      const current = cooling.get(base) ?? 0
      // A fresh refusal only extends a cooldown, never shortens one.
      if (!(untilMs > current)) return false
      cooling.set(base, untilMs)
      notify()
      return true
    },
    clear: function (base) {
      if (!cooling.delete(base)) return
      notify()
    },
    reset: function () { cooling.clear() },
    size: function () { return cooling.size },
    /** Live rows for diagnostics: base + how long it stays quiet. */
    snapshot: function (now = Date.now()) {
      const rows = []
      for (const [base, active] of cooling.entries()) {
        if (!(active > now)) continue
        rows.push({ base, coolingMs: active - now })
      }
      return rows.sort(function (left, right) { return right.coolingMs - left.coolingMs })
    },
    /** Rows for the health state file: base + deadline, nothing else. */
    export: function (now = Date.now()) {
      return this.snapshot(now).map(function (row) { return { base: row.base, until: row.coolingMs + now } })
    },
    /**
     * Restore rows from a state file. Anything expired, malformed or
     * non-http(s) is dropped: a stale row must not quiet a recovered
     * instance.
     */
    import: function (rows, now = Date.now()) {
      if (!Array.isArray(rows)) return 0
      let applied = 0
      for (const row of rows) {
        if (!row || typeof row.base !== 'string') continue
        if (!/^https?:\/\//i.test(row.base)) continue
        if (!Number.isFinite(row.until) || !(row.until > now)) continue
        if (this.markDead(row.base, row.until)) applied += 1
      }
      return applied
    },
    /** Subscribe to store changes; a persistence layer saves on this. */
    onChange: function (listener) {
      if (typeof listener !== 'function') return function () {}
      listeners.push(listener)
      return function () {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
  }
}

/** Store for library use without apply(); each apply() owns its own. */
export const defaultSearxngStore = createSearxngStore()
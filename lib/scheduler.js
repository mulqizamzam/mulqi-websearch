/**
 * Round-robin scheduler with bounded fallback and per-backend cooldown.
 *
 * Contract:
 *  - Every call STARTS at the next backend in the ring (`cursor++`), so load is
 *    spread across engines instead of always hammering the first one.
 *  - A failed backend is put on an exponential cooldown and moved behind the
 *    healthy ones for later calls — it is never removed, so it comes back.
 *  - Within one call the scheduler walks healthy → cooling → (optionally) the
 *    caller's explicit `engine`, bounded by `maxAttempts`.
 *  - An explicit `request.engine` is tried first, then the ring falls back.
 *  - A `timeRange` puts time-capable engines first and, when at least one is
 *    usable, keeps non-capable engines only as a last resort.
 *  - Abort always wins: no fallback attempt runs after `signal.aborted`.
 *  - One whole search carries a wall budget (`searchBudgetMs`): a run never
 *    outlives it even when every queued engine is slow.
 */
import { normalizeResult } from './backends.js'
import { BLOCKED, MIN_RETRY_AFTER_MS, classifyEngineFailure, tierRankOf } from './egress.js'

const COOLDOWN_BASE_MS = 30_000
const COOLDOWN_MAX_MS = 10 * 60_000
// A refused egress identity does not recover in 30 seconds: quarantine a
// blocked engine for 30 minutes, doubling per consecutive block, capped at 6h.
const BLOCKED_COOLDOWN_BASE_MS = 30 * 60_000
const BLOCKED_COOLDOWN_MAX_MS = 6 * 60 * 60_000
// A key the API says is invalid/forbidden is not worth retrying for an hour.
const KEY_AUTH_COOLDOWN_MS = 60 * 60_000
// A key at its quota usually clears within the hour; thirty minutes is the
// default, and rotation keeps working keys in service meanwhile.
const KEY_QUOTA_COOLDOWN_MS = 30 * 60_000
// >= this many scrapers blocked inside the window marks the egress suspicious.
const SUSPICION_WINDOW_MS = 10 * 60_000
const SUSPICION_THRESHOLD = 2
const SEARCH_BUDGET_MS = 100_000
// How many finished searches stay inspectable. The trail deliberately holds no
// query text: the model's search terms are not diagnostics material.
const RECENT_SEARCHES_MAX = 10

/** Delay the failing engine itself asked for, or 0 when it gave no hint. */
function retryAfterMsOf(error) {
  const value = error?.retryAfterMs
  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Final cooldown for one failure.
 *
 * A server that names its own retry time knows better than our backoff curve
 * in both directions: a quota API that says 60 is usable again in a minute,
 * and one that says 3600 must not be hammered after thirty. The hint is
 * clamped at both ends so a hostile or broken header cannot bench an engine
 * forever or restart it immediately.
 */
function cooldownWithHint(hint, computed, maxMs) {
  if (hint <= 0) return computed
  return Math.min(Math.max(hint, MIN_RETRY_AFTER_MS), maxMs)
}

function rotate(list, start) {
  if (list.length === 0) return []
  const offset = ((start % list.length) + list.length) % list.length
  return [...list.slice(offset), ...list.slice(0, offset)]
}

/**
 * Race work against a deadline and abort the work on timeout. Without the
 * abort, a timed-out engine leaves sockets and child processes running while
 * the ring moves on to the next attempt.
 */
export function withAbortTimeout(work, ms, label, signal) {
  const controller = new AbortController()
  let timer
  let onAbort
  // The caller's abort must settle the race immediately. Forwarding the signal
  // to work is not enough: a worker that ignores it would keep the race open
  // until its own timer, so abort would not win as promised.
  const aborted = new Promise(function (_resolve, reject) {
    onAbort = function () {
      controller.abort()
      const error = new Error('operation aborted')
      error.code = 'MULQI_ABORTED'
      reject(error)
    }
  })
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  const timeout = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () {
      controller.abort()
      const error = new Error(`${label} timed out after ${ms}ms`)
      error.code = 'MULQI_TIMEOUT'
      reject(error)
    }, ms)
  })
  return Promise.race([
    Promise.resolve().then(function () { return work(controller.signal) }),
    timeout,
    aborted,
  ]).finally(function () {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  })
}

export class RoundRobinScheduler {
  constructor(backends, options = {}) {
    this.backends = backends
    this.options = {
      maxAttempts: options.maxAttempts ?? Math.min(backends.length, 6),
      cooldownBaseMs: options.cooldownBaseMs ?? COOLDOWN_BASE_MS,
      cooldownMaxMs: options.cooldownMaxMs ?? COOLDOWN_MAX_MS,
      blockedCooldownBaseMs: options.blockedCooldownBaseMs ?? BLOCKED_COOLDOWN_BASE_MS,
      blockedCooldownMaxMs: options.blockedCooldownMaxMs ?? BLOCKED_COOLDOWN_MAX_MS,
      suspicionWindowMs: options.suspicionWindowMs ?? SUSPICION_WINDOW_MS,
      suspicionThreshold: options.suspicionThreshold ?? SUSPICION_THRESHOLD,
      searchBudgetMs: options.searchBudgetMs ?? SEARCH_BUDGET_MS,
      keyAuthCooldownMs: options.keyAuthCooldownMs ?? KEY_AUTH_COOLDOWN_MS,
      keyQuotaCooldownMs: options.keyQuotaCooldownMs ?? KEY_QUOTA_COOLDOWN_MS,
    }
    this.cursor = 0
    this.groupCursors = new Map() // tier rank -> rotation counter
    this.health = new Map() // id -> { failures, until, blockedUntil, lastError, lastOkAt, lastMs }
    this.recent = [] // bounded trail of finished searches (engine ids and timings only)
    this.healthListeners = []
    // Per-engine key pools (engine id -> key values), and the rotation state.
    // Pool values live only in memory: the persisted state stores key
    // positions, because a state file is a wider audience than search_stats.
    this.keyPools = new Map()
    const pools = options.keyPools ?? {}
    for (const backend of backends) {
      const pool = backend.key ? pools[backend.key] : undefined
      if (Array.isArray(pool) && pool.length > 1) this.keyPools.set(backend.id, pool)
    }
    this.keyState = new Map() // id -> { slot, lastUsed, failures: [{ slot, until }] }
  }

  /** Cheap local usability test — a key-gated backend without its key is skipped. */
  isUsable(backend, keys) {
    if (!backend.key) return true
    const value = keys?.[backend.key]
    return typeof value === 'string' && value.length > 0
  }

  /**
   * Keep one bounded record of a finished search: which engines were tried, in
   * what order, how long each took, and why the last one failed. The attempts
   * on a thrown error only cover failures — a *successful* search that quietly
   * burned four engines and twelve seconds left no trace at all, which is the
   * question "why was that slow?" could not answer after the fact.
   *
   * Never stores the query: search terms are the caller's data, not telemetry.
   */
  recordRecent(entry) {
    this.recent.push({
      at: Date.now(),
      ok: entry.ok === true,
      code: entry.code ?? null,
      backend: entry.backend ?? null,
      ms: entry.ms ?? 0,
      attempts: (entry.attempts ?? []).map(function (attempt) {
        return {
          backend: attempt.backend,
          ok: attempt.ok === true,
          ms: attempt.ms ?? 0,
          empty: attempt.empty === true,
          budgetLimited: attempt.budgetLimited === true,
          timedOut: attempt.timedOut === true,
          blocked: attempt.blocked === true,
          error: typeof attempt.error === 'string' ? attempt.error.slice(0, 120) : null,
        }
      }),
    })
    if (this.recent.length > RECENT_SEARCHES_MAX) {
      this.recent.splice(0, this.recent.length - RECENT_SEARCHES_MAX)
    }
  }

  /** Copy of the recent-search trail, oldest first. */
  recentSnapshot() {
    return this.recent.map(function (entry) {
      return {
        ...entry,
        attempts: entry.attempts.map(function (attempt) { return { ...attempt } }),
      }
    })
  }

  /** Per-tier rotation cursor: spreads one tier without shifting the ring twice. */
  groupCursor(rank) {
    const cursor = this.groupCursors.get(rank) ?? 0
    this.groupCursors.set(rank, cursor + 1)
    return cursor
  }

  isCooling(id, now = Date.now()) {
    const state = this.health.get(id)
    return Boolean(state && (state.until > now || (state.blockedUntil ?? 0) > now))
  }

  state(id) {
    let state = this.health.get(id)
    if (!state) {
      state = {
        failures: 0,
        until: 0,
        blockedUntil: 0,
        blockedCount: 0,
        lastBlockedAt: undefined,
        lastRetryAfterMs: 0,
        lastError: undefined,
        lastOkAt: undefined,
        lastMs: undefined,
      }
      this.health.set(id, state)
    }
    return state
  }

  /**
   * Serializable snapshot of the state that should survive a restart.
   *
   * Only the future-facing half is kept: a cooldown that has not expired, and
   * a block that still matters for egress suspicion. Error strings stay in
   * memory - they can name a host or a header, and a state file on disk is a
   * wider audience than search_stats.
   */
  exportHealth(now = Date.now()) {
    const rows = []
    for (const [id, state] of this.health.entries()) {
      const until = state.until ?? 0
      const blockedUntil = state.blockedUntil ?? 0
      const recentBlock = state.lastBlockedAt !== undefined && now - state.lastBlockedAt < this.options.suspicionWindowMs
      if (Math.max(until, blockedUntil) <= now && !recentBlock) continue
      const keyFailures = []
      const rot = this.keyState.get(id)
      if (rot) {
        const pool = this.keyPools.get(id)
        for (const failure of rot.failures) {
          if (!(failure.until > now)) continue
          if (pool && !(failure.slot < pool.length)) continue
          keyFailures.push({ i: failure.slot, until: failure.until })
        }
      }
      rows.push({
        id,
        failures: state.failures ?? 0,
        until,
        blockedUntil,
        blockedCount: state.blockedCount ?? 0,
        lastBlockedAt: state.lastBlockedAt ?? 0,
        // Key positions only: a persisted file must never name a credential.
        ...(keyFailures.length > 0 ? { keyFailures } : {}),
      })
    }
    return { version: 1, savedAt: now, rows }
  }

  /**
   * Restore previously saved health. Anything already expired, malformed, or
   * naming an engine that no longer exists is dropped: stale state must never
   * bench an engine that recovered while the process was down.
   */
  importHealth(state, now = Date.now()) {
    if (!state || state.version !== 1 || !Array.isArray(state.rows)) return 0
    const known = new Set(this.backends.map(function (backend) { return backend.id }))
    let applied = 0
    for (const row of state.rows) {
      if (!row || typeof row.id !== 'string' || !known.has(row.id)) continue
      const until = Number.isFinite(row.until) ? row.until : 0
      const blockedUntil = Number.isFinite(row.blockedUntil) ? row.blockedUntil : 0
      const lastBlockedAt = Number.isFinite(row.lastBlockedAt) && row.lastBlockedAt > 0 ? row.lastBlockedAt : undefined
      const recentBlock = lastBlockedAt !== undefined && now - lastBlockedAt < this.options.suspicionWindowMs
      if (Math.max(until, blockedUntil) <= now && !recentBlock) continue
      const failures = Number.isFinite(row.failures) && row.failures > 0 ? Math.floor(row.failures) : 0
      const blockedCount = Number.isFinite(row.blockedCount) && row.blockedCount > 0 ? Math.floor(row.blockedCount) : 0
      this.health.set(row.id, {
        failures,
        until: until > now ? until : 0,
        blockedUntil: blockedUntil > now ? blockedUntil : 0,
        blockedCount,
        lastBlockedAt,
        lastError: undefined,
        lastOkAt: undefined,
        lastMs: undefined,
      })
      // Key-slot cooldowns come back as positions, never as values.
      if (Array.isArray(row.keyFailures)) {
        const pool = this.keyPools.get(row.id)
        const restorable = []
        for (const entry of row.keyFailures) {
          if (!entry || !Number.isInteger(entry.i) || entry.i < 0) continue
          if (pool && entry.i >= pool.length) continue
          const until = Number.isFinite(entry.until) ? entry.until : 0
          if (until > now) restorable.push({ slot: entry.i, until })
        }
        if (restorable.length > 0) this.keyRotState(row.id).failures.push(...restorable)
      }
      applied += 1
    }
    return applied
  }

  /**
   * Subscribe to health changes. A persistence layer uses this to save a
   * cooldown before the process can be killed; a listener must never break a
   * search, so its throw is swallowed.
   */
  onHealthChange(listener) {
    if (typeof listener !== 'function') return function () {}
    this.healthListeners.push(listener)
    const listeners = this.healthListeners
    return function () {
      const index = listeners.indexOf(listener)
      if (index >= 0) listeners.splice(index, 1)
    }
  }

  notifyHealthChange() {
    for (const listener of this.healthListeners.slice()) {
      try {
        listener()
      } catch {
        // Diagnostics must never take a search down with them.
      }
    }
  }

  markOk(id, ms) {
    const state = this.state(id)
    // Only a real transition is worth a disk write: the common case is an
    // engine that was already healthy.
    const recovered = state.failures > 0 || state.until > 0 || state.blockedUntil > 0
    state.failures = 0
    state.until = 0
    state.blockedUntil = 0
    state.blockedCount = 0
    state.lastBlockedAt = undefined
    state.lastError = undefined
    state.lastOkAt = Date.now()
    state.lastMs = ms
    if (recovered) this.notifyHealthChange()
  }

  /**
   * Record one engine failure. A refused egress identity (`BLOCKED`: anti-bot
   * 202, 403, 429, challenge page) is deterministic, so it quarantines far
   * longer than a transient network error and never retries inside one call.
   */
  markFail(id, error) {
    const state = this.state(id)
    const now = Date.now()
    state.lastError = error instanceof Error ? error.message : String(error)
    const kind = classifyEngineFailure(error)
    if (kind === BLOCKED) {
      // Parallel searches can hit the block together; one backoff step per
      // quarantine window, exactly like the transient path below.
      if (state.blockedUntil > now) return
      state.blockedCount += 1
      state.lastBlockedAt = now
      const computed = Math.min(
        this.options.blockedCooldownBaseMs * 2 ** (state.blockedCount - 1),
        this.options.blockedCooldownMaxMs,
      )
      state.lastRetryAfterMs = retryAfterMsOf(error)
      state.blockedUntil = now + cooldownWithHint(state.lastRetryAfterMs, computed, this.options.blockedCooldownMaxMs)
      this.notifyHealthChange()
      return
    }
    // Parallel searches can fail the same engine before its first cooldown
    // elapses. One failure per backoff step: do not compound those into a
    // 2x/4x bench that no single caller caused.
    if (state.until > now) return
    state.failures += 1
    const computed = Math.min(this.options.cooldownBaseMs * 2 ** (state.failures - 1), this.options.cooldownMaxMs)
    state.lastRetryAfterMs = retryAfterMsOf(error)
    state.until = now + cooldownWithHint(state.lastRetryAfterMs, computed, this.options.cooldownMaxMs)
    this.notifyHealthChange()
  }

  /** State object for one engine's key rotation. */
  keyRotState(id) {
    let state = this.keyState.get(id)
    if (!state) {
      state = { slot: 0, lastUsed: undefined, failures: [] }
      this.keyState.set(id, state)
    }
    return state
  }

  /**
   * The keys one search attempt of an engine gets.
   *
   * An engine whose key was configured as a pool rotates through the pool:
   * each attempt takes the next slot, and a slot the API just refused (429
   * quota, 401 bad key) is skipped for its own cooldown. Without a pool the
   * caller's object is returned unchanged, so single-key engines pay zero.
   */
  keysFor(backend, keys, now = Date.now()) {
    const pool = this.keyPools.get(backend.id)
    if (!pool) return keys
    const state = this.keyRotState(backend.id)
    // Drop failures that have come back: a quota window closed while the
    // process was idle.
    state.failures = state.failures.filter(function (failure) { return failure.until > now })
    const start = state.slot % pool.length
    let used = -1
    let soonestUntil = Infinity
    let soonestSlot = start
    for (let i = 0; i < pool.length; i += 1) {
      const candidate = (start + i) % pool.length
      const cooling = state.failures.find(function (failure) { return failure.slot === candidate })
      if (!cooling) {
        used = candidate
        break
      }
      // Remember the key that comes back the soonest: if the whole pool is
      // cooling we still pick it, so a recovering key is re-proven first.
      if (cooling.until < soonestUntil) {
        soonestUntil = cooling.until
        soonestSlot = candidate
      }
    }
    if (used < 0) used = soonestSlot
    state.slot = (used + 1) % pool.length
    state.lastUsed = used
    if (pool.length === 1) return keys
    const override = { ...keys }
    override[backend.key] = pool[used]
    return override
  }

  /**
   * Cool the key slot a failed attempt used. The slot is remembered by
   * position, not value: a persisted state file never names a credential.
   * An engine that sent its own `Retry-After` gets that, clamped; an
   * authentication refusal cools far longer than a quota blip.
   */
  markKeyFail(backend, error, now = Date.now()) {
    const pool = this.keyPools.get(backend.id)
    if (!pool || pool.length === 0) return
    const state = this.keyRotState(backend.id)
    const used = Number.isInteger(state.lastUsed) ? state.lastUsed : 0
    if (state.failures.some(function (failure) { return failure.slot === used })) return
    const message = error instanceof Error ? error.message : String(error ?? '')
    const authRefused = /\b401\b|unauthori[sz]ed|invalid (?:api )?key|bad (?:api )?key|key (?:not found|expired|invalid)|forbidden/i.test(message)
    const hint = Number.isFinite(error?.retryAfterMs) && error.retryAfterMs > 0 ? error.retryAfterMs : 0
    const ms = hint > 0
      ? Math.min(Math.max(hint, MIN_RETRY_AFTER_MS), KEY_AUTH_COOLDOWN_MS)
      : authRefused ? KEY_AUTH_COOLDOWN_MS : KEY_QUOTA_COOLDOWN_MS
    state.failures.push({ slot: used, until: now + ms })
    if (state.failures.length > pool.length * 4) {
      // Bounded: only the newest failures matter for rotation.
      state.failures.splice(0, state.failures.length - pool.length * 4)
    }
  }

  /** Pool size and live per-key cooldowns for one engine; null when single-key. */
  keyPoolInfo(id, now = Date.now()) {
    const pool = this.keyPools.get(id)
    if (!pool) return null
    const state = this.keyState.get(id)
    const cooling = state
      ? state.failures.filter(function (failure) { return failure.until > now }).length
      : 0
    return {
      pool: pool.length,
      cooling,
      active: state && Number.isInteger(state.lastUsed) ? state.lastUsed : 0,
    }
  }
  /**
   * True when the egress identity itself looks blocked: several scraper
   * engines refused inside the window. Quota engines still work then; scrapers
   * move behind them.
   */
  isEgressSuspicious(now = Date.now()) {
    let blocked = 0
    for (const backend of this.backends) {
      if (backend.tier !== 'scraper') continue
      const state = this.health.get(backend.id)
      if (state?.lastBlockedAt && now - state.lastBlockedAt < this.options.suspicionWindowMs) blocked += 1
    }
    return blocked >= this.options.suspicionThreshold
  }

  /** Snapshot for the free_search_test tool and diagnostics. */
  snapshot(keys) {
    const now = Date.now()
    return this.backends.map((backend) => {
      const state = this.health.get(backend.id)
      const coolingUntil = Math.max(state?.until ?? 0, state?.blockedUntil ?? 0)
      return {
        id: backend.id,
        label: backend.label,
        group: backend.group,
        tier: backend.tier ?? 'scraper',
        timeFilter: backend.time,
        needsKey: backend.key ?? null,
        keyPresent: backend.key ? this.isUsable(backend, keys) : true,
        failures: state?.failures ?? 0,
        blockedCount: state?.blockedCount ?? 0,
        coolingMs: coolingUntil > now ? coolingUntil - now : 0,
        lastBlockedAt: state?.lastBlockedAt ?? null,
        lastOkAt: state?.lastOkAt ?? null,
        lastMs: state?.lastMs ?? null,
        // Non-zero only when the engine named its own retry time.
        lastRetryAfterMs: state?.lastRetryAfterMs ?? 0,
        // Present only for engines whose key was configured as a pool.
        keyPool: this.keyPoolInfo(backend.id, now),
        lastError: state?.lastError ?? null,
      }
    })
  }

  /**
   * Build the attempt queue for one request. Healthy engines are ordered by
   * cost tier (free quota API -> IP-rate-limited scraper -> paid key), ring
   * order inside a tier; a suspicious egress pushes scrapers last.
   */
  order(request, keys) {
    const usable = this.backends.filter((backend) => this.isUsable(backend, keys))
    const start = this.cursor++
    const ring = rotate(usable, start)
    // Keep the ring order for cooling bookkeeping, but group from the usable
    // order so each tier gets its own rotation cursor (one shift, not two).
    // `ring` is a rotation of `usable`, so the healthy set is exactly the usable
    // engines that are not cooling; usable order needs no id set.
    const healthy = usable.filter((backend) => !this.isCooling(backend.id))
    const cooling = ring.filter((backend) => this.isCooling(backend.id))
    const suspicious = this.isEgressSuspicious()
    // Tier first (cheapest reliable capacity), rotating inside the tier so one
    // quota engine is not hammered while its peers idle.
    const byTier = (list) => {
      const groups = new Map()
      for (const backend of list) {
        const rank = tierRankOf(backend, suspicious)
        if (!groups.has(rank)) groups.set(rank, [])
        groups.get(rank).push(backend)
      }
      const out = []
      for (const rank of [...groups.keys()].sort((a, b) => a - b)) {
        out.push(...rotate(groups.get(rank), this.groupCursor(rank)))
      }
      return out
    }

    let ordered
    if (request?.engine) {
      const explicit = usable.filter((backend) => backend.id === request.engine)
      ordered = [...explicit, ...byTier(healthy.filter((backend) => backend.id !== request.engine)), ...cooling]
    } else if (request?.timeRange) {
      const timeCapable = byTier(healthy.filter((backend) => backend.time))
      const rest = [...byTier(healthy.filter((backend) => !backend.time)), ...cooling]
      // Only advertise the window we can actually honor: if no time-capable
      // engine is usable, everything is still tried (best effort, noted).
      ordered = [...timeCapable, ...rest]
    } else {
      ordered = [...byTier(healthy), ...cooling]
    }

    const seen = new Set()
    const queue = []
    for (const backend of ordered) {
      if (seen.has(backend.id)) continue
      seen.add(backend.id)
      queue.push(backend)
      if (queue.length >= this.options.maxAttempts) break
    }
    return queue
  }

  /**
   * Run one search across the queue.
   * @returns {{ result, backend, attempts: Array<{backend,error,ms}> }}
   */
  async search(request, keys, options, signal) {
    const ctx = { keys, timeParsed: request.timeParsed, timeRange: request.timeRange, options }
    const queue = this.order(request, keys)
    if (queue.length === 0) {
      const error = new Error('no usable search backend: every engine is key-gated and no key is configured')
      error.code = 'MULQI_NO_BACKEND'
      throw error
    }
    const attempts = []
    const searchStartedAt = Date.now()
    const deadline = searchStartedAt + this.options.searchBudgetMs
    for (const backend of queue) {
      // A key-pool engine gets this attempt's slot; single-key engines get
      // the caller's object back unchanged.
      const attemptKeys = this.keysFor(backend, ctx.keys)
      if (signal?.aborted) {
        const error = new Error('search aborted')
        error.code = 'MULQI_ABORTED'
        throw error
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        const error = new Error(
          `search budget of ${this.options.searchBudgetMs}ms exhausted after ${attempts.length} attempt(s)`,
        )
        error.code = 'MULQI_BUDGET_EXHAUSTED'
        error.attempts = attempts
        this.recordRecent({
          ok: false, code: error.code, ms: Date.now() - searchStartedAt, attempts,
        })
        throw error
      }
      const startedAt = Date.now()
      const attemptTimeout = Math.min(backend.timeoutMs, remaining)
      const budgetLimited = attemptTimeout < backend.timeoutMs
      try {
        const raw = await withAbortTimeout(
          function (runSignal) { return backend.run(request.query, request.maxResults, { ...ctx, keys: attemptKeys }, runSignal) },
          attemptTimeout,
          backend.id,
          signal,
        )
        const result = normalizeResult(raw)
        const ms = Date.now() - startedAt
        if (result.sources.length === 0) {
          // A valid zero-hit answer is not an engine failure: no cooldown, but
          // keep walking the ring so the caller still gets results if possible.
          attempts.push({ backend: backend.id, ok: false, empty: true, ms, error: 'empty result' })
          continue
        }
        this.markOk(backend.id, ms)
        const trail = [...attempts, { backend: backend.id, ok: true, ms }]
        this.recordRecent({
          ok: true, backend: backend.id, ms: Date.now() - searchStartedAt, attempts: trail,
        })
        return { result, backend: backend.id, attempts: trail }
      } catch (error) {
        if (signal?.aborted) {
          const aborted = new Error('search aborted')
          aborted.code = 'MULQI_ABORTED'
          throw aborted
        }
        // A timeout caused by the scheduler's own remaining budget is not an
        // engine fault. Cooling a healthy engine here poisons later searches.
        // Identified by the withAbortTimeout deadline's error code, not by the
        // message text: an engine that reports its own "timed out after Nms"
        // must still be cooled.
        const timedOut = error?.code === 'MULQI_TIMEOUT'
        if (!(budgetLimited && timedOut)) {
          this.markFail(backend.id, error)
          this.markKeyFail(backend, error)
        }
        attempts.push({
          backend: backend.id,
          ok: false,
          budgetLimited,
          timedOut,
          blocked: classifyEngineFailure(error) === BLOCKED,
          ms: Date.now() - startedAt,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        })
      }
    }
    const detail = attempts.map((attempt) => `${attempt.backend}: ${attempt.error}`).join(' | ')
    const emptyOnly = attempts.length > 0 && attempts.every(function (attempt) { return attempt.empty })
    // Every attempt was cut short by the remaining budget rather than failing
    // on its own merit: the ring simply ran out of time. Reporting
    // ALL_BACKENDS_FAILED here blames engines that were never really tried,
    // and the outcome depended on jitter (whether the last attempt still had
    // a millisecond left), so the same run could produce either code.
    const budgetOnly = attempts.length > 0 && attempts.every(function (attempt) {
      // Only a timeout the *scheduler's* remaining budget produced counts: an
      // engine that fails instantly under a capped timeout was still tried.
      return attempt.budgetLimited === true && attempt.timedOut === true
    })
    const error = new Error(
      budgetOnly
        ? `search budget of ${this.options.searchBudgetMs}ms exhausted after ${attempts.length} attempt(s) — ${detail}`
        : emptyOnly
          ? `no search backend returned results — ${detail}`
          : `all ${attempts.length} search backends failed — ${detail}`,
    )
    error.code = budgetOnly
      ? 'MULQI_BUDGET_EXHAUSTED'
      : emptyOnly ? 'MULQI_NO_RESULTS' : 'MULQI_ALL_BACKENDS_FAILED'
    error.attempts = attempts
    this.recordRecent({
      ok: false, code: error.code, ms: Date.now() - searchStartedAt, attempts,
    })
    throw error
  }
}

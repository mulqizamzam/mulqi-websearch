/**
 * Engine health that survives a process restart.
 *
 * Without it, every restart forgets that ddg was blocked on this IP twenty
 * minutes ago and spends the first search rediscovering it. The file is small,
 * bounded, and contains no URLs, errors or credentials - only engine ids and
 * deadline timestamps.
 *
 * Persistence is opt-in by environment: it only writes when DSH_HOME exists (or
 * an explicit path is configured), so a plain library load or a test run never
 * touches the filesystem.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const STATE_FILE = 'mulqi-websearch-health.json'
const MAX_STATE_BYTES = 64 * 1024

/** Resolve the state path, or null when persistence is off. */
export function resolveHealthStatePath(options = {}) {
  if (options.enabled === false) return null
  if (typeof options.path === 'string' && options.path !== '') return options.path
  const home = typeof options.home === 'string' && options.home !== '' ? options.home : process.env.DSH_HOME
  if (typeof home !== 'string' || home === '') return null
  const file = typeof options.file === 'string' && options.file !== '' ? options.file : STATE_FILE
  return join(home, 'state', file)
}

/** Read the saved state. Any problem means "no state", never a throw. */
export function readHealthState(path) {
  if (typeof path !== 'string' || path === '') return null
  try {
    if (!existsSync(path)) return null
    const raw = readFileSync(path, 'utf8')
    if (raw.length > MAX_STATE_BYTES) return null
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * Write the state atomically (temp file + rename) with owner-only permissions:
 * a half-written file must never be read back as a longer cooldown.
 */
export function writeHealthState(path, state) {
  if (typeof path !== 'string' || path === '') return false
  try {
    const json = JSON.stringify(state)
    if (json.length > MAX_STATE_BYTES) return false
    mkdirSync(dirname(path), { recursive: true })
    const temporary = path + '.' + process.pid + '.tmp'
    writeFileSync(temporary, json, { mode: 0o600 })
    renameSync(temporary, path)
    return true
  } catch {
    return false
  }
}
/** Coalescing window for periodic saves. A crash between unload and the next
 * write loses nothing that matters: the file is a hint, and importHealth drops
 * anything already expired. */
export const HEALTH_SAVE_INTERVAL_MS = 5_000
export const HEALTH_SAVE_MAX_INTERVAL_MS = 600_000

/**
 * Coalesced writer for the state file.
 *
 * Unload-only persistence loses everything when the process is killed, so a
 * blocked engine is rediscovered after a crash. Writing on every health change
 * would put a synchronous file write on the search path, so changes coalesce
 * into one write per window and the timer is unref'd: a pending save never
 * keeps DSH alive. `dispose()` flushes whatever is still pending.
 *
 * `write` and `snapshot` are injectable so the windowing is testable without a
 * real file.
 */
export function createHealthPersister(options = {}) {
  const path = typeof options.path === 'string' && options.path !== '' ? options.path : null
  const snapshot = typeof options.snapshot === 'function' ? options.snapshot : function () { return null }
  const write = typeof options.write === 'function' ? options.write : writeHealthState
  const requested = Number(options.intervalMs)
  const intervalMs = Number.isFinite(requested) && requested >= 0
    ? Math.min(requested, HEALTH_SAVE_MAX_INTERVAL_MS)
    : HEALTH_SAVE_INTERVAL_MS
  let timer = null
  let disposed = false
  const stats = { writes: 0, failures: 0, coalesced: 0 }

  function flush() {
    if (path === null) return false
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    const ok = write(path, snapshot()) === true
    if (ok) stats.writes += 1
    else stats.failures += 1
    return ok
  }

  /** Record that health changed. Safe to call on every attempt. */
  function touch() {
    if (path === null || disposed) return false
    // 0 means the caller wants unload-only persistence.
    if (intervalMs === 0) return false
    if (timer !== null) {
      stats.coalesced += 1
      return false
    }
    timer = setTimeout(function () {
      timer = null
      flush()
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    return true
  }

  function dispose() {
    if (disposed) return false
    disposed = true
    return flush()
  }

  return {
    touch,
    flush,
    dispose,
    pending: function () { return timer !== null },
    stats: function () { return { intervalMs, path, ...stats } },
  }
}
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
  return join(home, 'state', STATE_FILE)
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
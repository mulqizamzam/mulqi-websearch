/**
 * Wayback Machine helpers for the fetch path.
 *
 * A 404, a paywall stub, or a page that stopped answering is not proof the
 * document never existed. These helpers stay pure: the caller performs every
 * request through its own fetch pipeline so host policy, egress proxies and
 * body caps still apply.
 */

const AVAILABILITY_ENDPOINT = 'https://archive.org/wayback/available'
const TIMESTAMP_PATTERN = /^\d{14}$/
const RAW_BYTES_PATTERN = /\/web\/(\d{14})(id_)?\//

/** Build the availability-API URL for one document URL. */
export function archiveLookupUrl(url, endpoint) {
  const base = typeof endpoint === 'string' && endpoint.length > 0 ? endpoint : AVAILABILITY_ENDPOINT
  const joiner = base.includes('?') ? '&' : '?'
  return base + joiner + 'url=' + encodeURIComponent(url)
}

/** `20240102030405` -> `2024-01-02T03:04:05Z`, or '' when it is not a real stamp. */
export function formatArchiveTimestamp(timestamp) {
  if (typeof timestamp !== 'string' || !TIMESTAMP_PATTERN.test(timestamp)) return ''
  const year = Number(timestamp.slice(0, 4))
  const month = Number(timestamp.slice(4, 6))
  const day = Number(timestamp.slice(6, 8))
  const hour = Number(timestamp.slice(8, 10))
  const minute = Number(timestamp.slice(10, 12))
  const second = Number(timestamp.slice(12, 14))
  // Reject impossible calendar values (month 13, day 32, 25:00) instead of
  // shipping a date that silently rolls over into the next unit.
  const parsed = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day ||
    parsed.getUTCHours() !== hour ||
    parsed.getUTCMinutes() !== minute ||
    parsed.getUTCSeconds() !== second
  ) return ''
  return parsed.toISOString().replace('.000Z', 'Z')
}

/**
 * The replay URL wraps the capture in the archive's own chrome. Inserting the
 * `id_` modifier asks for the untouched original response instead, which is
 * what the distillation step wants.
 */
export function archiveRawUrl(snapshotUrl) {
  if (typeof snapshotUrl !== 'string') return null
  const match = RAW_BYTES_PATTERN.exec(snapshotUrl)
  if (match === null) return null
  if (match[2] === 'id_') return snapshotUrl
  return snapshotUrl.replace('/web/' + match[1] + '/', '/web/' + match[1] + 'id_/')
}

/**
 * Pick the closest usable capture out of an availability-API payload.
 * Returns null for anything that is absent, unavailable, non-200 or not a
 * plain http(s) capture URL - a caller must never be handed a broken target.
 */
export function pickArchivedSnapshot(payload) {
  const snapshots = payload && typeof payload === 'object' ? payload.archived_snapshots : null
  const closest = snapshots && typeof snapshots === 'object' ? snapshots.closest : null
  if (closest === null || typeof closest !== 'object' || closest.available !== true) return null
  const url = typeof closest.url === 'string' ? closest.url.trim() : ''
  if (!/^https?:\/\//i.test(url)) return null
  const status = closest.status === undefined || closest.status === null ? '' : String(closest.status)
  if (status !== '' && status !== '200') return null
  const timestamp = typeof closest.timestamp === 'string' && TIMESTAMP_PATTERN.test(closest.timestamp)
    ? closest.timestamp
    : ''
  return {
    url,
    timestamp,
    archivedAt: formatArchiveTimestamp(timestamp),
    rawUrl: archiveRawUrl(url),
  }
}

export { AVAILABILITY_ENDPOINT }
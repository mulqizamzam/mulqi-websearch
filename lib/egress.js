/**
 * Egress health: how one search engine failed, and how much its use should be
 * trusted from this host's network identity.
 *
 * Measured on a datacenter IP (2026-12-02, this host): DuckDuckGo answers
 * HTTP 202 with an anti-bot page in ~150 ms for every header set, Bing returns
 * 200 with a JS-only page (no result markup), public SearXNG instances answer
 * 429. Those are deterministic refusals of the egress identity, not transient
 * rate limits: retrying them burns the search budget and deepens the block.
 * Only quota-based engines (keyless API/MCP or a configured key) still work.
 */
export const BLOCKED = 'blocked'
export const FAILED = 'failed'

const BLOCKED_PATTERN = /HTTP (?:403|429)\b|anti-bot|captcha|rate[- ]?limit|challenge|verify (?:that )?you.{0,3}re human|unusual traffic|robot check/i

/**
 * Classify one engine failure. `BLOCKED` means the egress identity was
 * refused (do not retry, quarantine long); `FAILED` is transient.
 */
export function classifyEngineFailure(error) {
  if (!error) return FAILED
  if (error.code === 'MULQI_BLOCKED' || error.blocked === true) return BLOCKED
  const message = error instanceof Error ? error.message : String(error)
  return BLOCKED_PATTERN.test(message) ? BLOCKED : FAILED
}

/**
 * Engine cost tiers, cheapest reliable capacity first: free quota APIs, then
 * IP-rate-limited scrapers, then paid keys, then the slow CLI bridge (its own
 * internal fallback duplicates ours, so it is the last resort). Lower rank
 * is tried first.
 */
export const TIER_RANK = Object.freeze({ 'free-api': 0, scraper: 1, paid: 2, bridge: 3 })

/** Rank a scraper falls to once the egress looks blocked (behind every other tier). */
const SUSPICIOUS_SCRAPER_RANK = 4

/**
 * Rank for one engine. A suspicious egress (>= suspicionThreshold scrapers
 * blocked inside the window) pushes scrapers behind paid quota engines: the
 * IP is the problem, so prefer paths whose limits are per key, not per IP.
 */
export function tierRankOf(backend, suspicious) {
  const base = TIER_RANK[backend?.tier] ?? TIER_RANK.scraper
  return suspicious && base === TIER_RANK.scraper ? SUSPICIOUS_SCRAPER_RANK : base
}
const DAY_MS = 24 * 60 * 60_000

/**
 * Read a `Retry-After` header as a delay in milliseconds.
 *
 * RFC 9110 allows delta-seconds or an HTTP-date; anything else is ignored. The
 * result is bounded to a day because a hostile or misconfigured server must not
 * be able to bench an engine for a month, and 0 means "no usable hint" so the
 * caller keeps its own backoff curve.
 */
export function parseRetryAfterMs(value, now = Date.now()) {
  if (typeof value !== 'string') return 0
  const text = value.trim()
  if (text === '') return 0
  if (/^\d{1,10}$/.test(text)) return Math.min(Number(text) * 1000, DAY_MS)
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return 0
  return Math.min(Math.max(0, at - now), DAY_MS)
}

/**
 * The shortest cooldown an explicit `Retry-After` may produce. A server that
 * says "1" still asked us to stop for a moment; retrying immediately would
 * read as a flood.
 */
export const MIN_RETRY_AFTER_MS = 5_000
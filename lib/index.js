/**
 * Mulqi Websearch - one DeepSeek Harness web plugin replacing four.
 *
 * Before: dsh-free-search + @liustack/modsearch + dsh-web-monid +
 * dsh-web-monid-fallback each registered their own provider with ctx.web, so
 * the seam had to be pinned to a single id and the rest sat idle.
 *
 * After: ONE search provider (`mulqi-websearch`) fronts every engine behind a
 * round-robin ring with bounded fallback, and ONE fetch provider
 * (`mulqi-fetch`) fronts HTTP fetch + the modsearch page reader. The public
 * tools (advanced_search, free_search_test, platform_search, x_search,
 * read_page) and the core web_search / web_fetch tools all route through them.
 *
 * Rotation rule: every call starts at the next engine in the ring, so load is
 * spread; a failing engine gets an exponential cooldown and is retried later,
 * never dropped. Inside one call the scheduler walks healthy then cooling,
 * bounded by maxAttempts, with an explicit `engine` always tried first.
 */
import { createRequire } from 'node:module'

import {
  BACKENDS,
  BACKEND_IDS,
  parseTimeRange,
  searchPlatform,
  PLATFORMS,
  KEY_NAMES,
  modsearchReadPage,
  modsearchXSearch,
  redactSecrets,
  effectiveHost,
  canonicalSourceUrl,
} from './backends.js'
import { RoundRobinScheduler, withAbortTimeout } from './scheduler.js'
import { assertPublicUrl, fetchPublic } from './net-policy.js'
import { createSearchCache, createFetchCache } from './result-cache.js'
import { createSearchMetrics } from './metrics.js'
import { distillHtml } from './html-distill.js'
import { archiveLookupUrl, createArchiveMissCache, pickArchivedSnapshot } from './archive.js'
import { decoderFor, isUtf8Prefix, sniffHtmlCharset } from './charset.js'
import { createFetchMetrics } from './fetch-metrics.js'
import { createHealthPersister, readHealthState, resolveHealthStatePath } from './health-state.js'
import { createSearxngStore } from './searxng-store.js'
import { createProxyDispatcher, describeProxyUrl, isProxyFailure } from './proxy.js'
import { scoped } from './egress-scope.js'
import { ensureWarpProxy, warpProxyCandidates, runCommand } from './warp.js'

/** Platform ids are the keys of the PLATFORMS map (github, v2ex, ...). */
const PLATFORM_IDS = Object.keys(PLATFORMS)

export const name = 'mulqi-websearch'
export const inject = ['web']

const SEARCH_PROVIDER_ID = 'mulqi-websearch'
const FETCH_PROVIDER_ID = 'mulqi-fetch'
const DEFAULT_MAX_BODY_CHARS = 200_000
// Repeated identical searches are served from an in-memory cache instead of
// re-running the network + parse pipeline. Default 60s keeps results fresh
// for a tool call while absorbing LLM query repetition; 0 disables it.
const DEFAULT_SEARCH_CACHE_TTL_MS = 60_000
const SEARCH_CACHE_MAX_TTL_MS = 10 * 60_000
const SEARCH_CACHE_MAX_ENTRIES = 50
const TOOL_TIMEOUT_MS = 120_000
const FETCH_TIMEOUT_MS = 100_000
const TEST_TIMEOUT_MS = 25_000
// A probe run has to finish inside TOOL_TIMEOUT_MS. Per-engine timeouts alone
// do not bound it: eight keyless engines could each burn their full 25s against
// a 120s tool deadline. The whole run therefore also carries a wall budget.
const TEST_BUDGET_MS = 90_000
// Probing is a diagnostic, not a search: run engines concurrently so the tool
// reports in roughly the slowest engine's time, not the sum of all engines.
const PROBE_CONCURRENCY = 4
const MAX_RESULTS_PER_HOST = 2
const DISTILL_MIN_TEXT_CHARS = 120
const DISTILL_MIN_RAW_CHARS = 5000
// The archive lookup is a small JSON document; the poll is one extra round trip
// that only runs after the direct request already failed, so its own budget is
// short - a dead page must not stall the fetch deadline.
const ARCHIVE_LOOKUP_TIMEOUT_MS = 5_000
const ARCHIVE_LOOKUP_MAX_CHARS = 64 * 1024
const ARCHIVE_MISS_TTL_MS = 10 * 60_000
const ARCHIVE_MISS_TTL_MAX_MS = 6 * 60 * 60_000
const FETCH_CACHE_MAX_ENTRIES = 20
const DEFAULT_FETCH_CACHE_TTL_MS = 300_000
const MAX_FETCH_CACHE_TTL_MS = 3_600_000
const SEARCH_STALE_TTL_MS = 3_600_000
const MAX_FETCH_MANY_URLS = 10
const DEFAULT_FETCH_MANY_CONCURRENCY = 3
const MAX_FETCH_MANY_CONCURRENCY = 5
const FETCH_MANY_BUDGET_MS = 110_000
const MAX_SEARCH_MANY_QUERIES = 5
const SEARCH_MANY_CONCURRENCY = 2
const SEARCH_MANY_BUDGET_MS = 110_000
const RESEARCH_MAX_PAGES = 5
const RESEARCH_EXCERPT_CHARS = 800
const RESEARCH_SEARCH_BUDGET_MS = 60_000
const RESEARCH_READ_BUDGET_MS = 50_000
// A search query longer than this is abuse or a stuck loop: it balloons
// engine URLs and CLI argv. Cap it, do not truncate (silent data loss).
const QUERY_MAX_CHARS = 1000
// x_search hands max_results to the CLI: bound it so the model cannot ask
// the bridge for an unbounded result set.
const X_SEARCH_MAX_RESULTS = 100
// Engines whose backend descriptor lacks `time: true` ignore ctx.timeParsed.
// The forced-engine path cannot fall back to a time-capable peer, so the caller
// must be told the window was dropped instead of assuming results are windowed.
const TIME_CAPABLE_BACKEND_IDS = new Set(BACKENDS.filter(function (backend) { return backend.time === true }).map(function (backend) { return backend.id }))

function fetchInvalidUrlError(value) {
  const error = new Error('mulqi-fetch needs an http(s) url')
  error.code = 'FETCH_INVALID_URL'
  return error
}

/** One entry point for query caps across the model-facing tools. */
function boundedQuery(query) {
  const trimmed = typeof query === 'string' ? query.trim() : ''
  if (trimmed === '') throw new Error('query is required')
  if (trimmed.length > QUERY_MAX_CHARS) {
    throw new Error('query is too long: max ' + QUERY_MAX_CHARS + ' characters')
  }
  return trimmed
}

// @deepseek-ai/dsh-launch-environment is an optional peer dependency: the
// plugin must still load on hosts that do not ship it. It is ESM-only, so a
// static import would hard-crash module load when the package is missing;
// Node >= 24 can require() an ESM graph synchronously, so resolve it lazily
// once and cache. A require failure means "no launch environment service",
// not an error: key resolution degrades to config + process env.
const requireModule = createRequire(import.meta.url)
let launchEnvironmentOf = undefined
export function loadLaunchEnvironmentOf() {
  if (launchEnvironmentOf === undefined) {
    try {
      launchEnvironmentOf = requireModule('@deepseek-ai/dsh-launch-environment').launchEnvironmentOf
    } catch {
      launchEnvironmentOf = null
    }
  }
  return launchEnvironmentOf
}

/**
 * One configured key value is a pool when it is a comma-separated list or a
 * JSON array: `TAVILY_API_KEY=k1,k2` rotates across both engines. A lone
 * string (the common case) is a pool of one, which the scheduler treats as
 * "no rotation".
 */
export function parseKeyPool(value) {
  if (typeof value !== 'string') return []
  const text = value.trim()
  if (text === '') return []
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) {
        const pool = parsed.map(function (entry) { return String(entry) }).filter(function (entry) { return entry !== '' })
        if (pool.length > 0) return pool
      }
    } catch {
      // Not JSON: fall through to the comma form.
    }
  }
  const pool = text.split(',').map(function (entry) { return entry.trim() }).filter(function (entry) { return entry !== '' })
  return pool
}

/** Keys are declared once in lib/backends.js, next to the engines that need them. */
function resolveKeys(ctx, overrides) {
  // The launch environment is the third key source (config > process env >
  // launch env). It is optional: a context without that service still works.
  const launchEnvironmentOf = loadLaunchEnvironmentOf()
  let env = null
  if (launchEnvironmentOf) {
    try {
      env = launchEnvironmentOf(ctx)
    } catch {
      env = null
    }
  }
  const keys = {}
  const pools = {}
  for (const keyName of KEY_NAMES) {
    const fromConfig = overrides ? overrides[keyName] : undefined
    const fromEnv = process.env[keyName]
    let fromLaunch
    if (env && typeof env.get === 'function') {
      try {
        const launchEntry = env.get(keyName)
        fromLaunch = launchEntry ? launchEntry.value : undefined
      } catch {
        fromLaunch = undefined
      }
    }
    const value = fromConfig ?? fromEnv ?? fromLaunch ?? ''
    const pool = parseKeyPool(typeof value === 'string' ? value : String(value))
    keys[keyName] = pool[0] ?? ''
    if (pool.length > 1) pools[keyName] = pool
  }
  return { keys, pools }
}

/**
 * Decode buffered bytes with the charset that actually fits them.
 * Precedence: header charset, then <meta>, then UTF-8; a declared legacy
 * charset still loses when the bytes are valid UTF-8.
 */
function decodeBytes(bytes, decode, sniffHtml) {
  const declared = decode && typeof decode.declared === 'string' ? decode.declared : ''
  let charset = declared
  if (charset === '' && sniffHtml) charset = sniffHtmlCharset(bytes)
  if (charset === '' || charset === 'utf-8' || charset === 'utf8') {
    return { text: new TextDecoder().decode(bytes), charset: 'utf-8' }
  }
  if (isUtf8Prefix(bytes)) return { text: new TextDecoder().decode(bytes), charset: 'utf-8' }
  if (decode && decode.decoder && decode.charset === charset) {
    return { text: decode.decoder.decode(bytes), charset }
  }
  try {
    return { text: new TextDecoder(charset).decode(bytes), charset }
  } catch {
    return { text: new TextDecoder().decode(bytes), charset: 'utf-8' }
  }
}

/** Stream the body as UTF-8, cancelling once `limit` characters are reached. */
async function readStreamCapped(body, limit, signal, decoder) {
  const reader = body.getReader()
  let content = ''
  let truncated = false
  const onAbort = function () { reader.cancel().catch(function () {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (!signal?.aborted) {
      const part = await reader.read()
      if (part.done) break
      const text = decoder.decode(part.value, { stream: true })
      const room = limit - content.length
      if (text.length > room) {
        content += text.slice(0, Math.max(room, 0))
        truncated = true
        break
      }
      content += text
    }
    if (!truncated && !signal?.aborted) content += decoder.decode()
    if (signal?.aborted) throw new Error('fetch aborted')
    return { content, truncated, charset: 'utf-8' }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (truncated || signal?.aborted) reader.cancel().catch(function () {})
    else reader.releaseLock()
  }
}

/**
 * Buffer the body (bounded by the same cap) so the charset can be settled from
 * the bytes themselves: no declared charset, or a legacy label that may be a
 * misconfiguration over UTF-8.
 */
async function readBytesCapped(body, limit, signal, decode, sniffHtml) {
  const reader = body.getReader()
  // 3 bytes per character is the widest UTF-8 character, plus one for a
  // sequence the cap cut in half.
  const byteLimit = limit * 3 + 16
  const chunks = []
  let bytes = 0
  let cut = false
  const onAbort = function () { reader.cancel().catch(function () {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    while (!signal?.aborted) {
      const part = await reader.read()
      if (part.done) break
      chunks.push(part.value)
      bytes += part.value.byteLength
      if (bytes >= byteLimit) {
        cut = true
        break
      }
    }
    if (signal?.aborted) throw new Error('fetch aborted')
    const picked = decodeBytes(Buffer.concat(chunks), decode, sniffHtml)
    return {
      content: picked.text.slice(0, limit),
      truncated: cut || picked.text.length > limit,
      charset: picked.charset,
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (cut || signal?.aborted) reader.cancel().catch(function () {})
    else reader.releaseLock()
  }
}

/** Read at most `limit` characters from a stream, cancelling once the cap is hit. */
async function readCapped(body, limit, signal, decode = null, sniffHtml = false) {
  if (!body) return { content: '', truncated: false, charset: 'utf-8' }
  const declared = decode && typeof decode.declared === 'string' ? decode.declared : ''
  if (typeof body.getReader !== 'function') {
    if (typeof body.arrayBuffer === 'function') {
      const picked = decodeBytes(new Uint8Array(await body.arrayBuffer()), decode, sniffHtml)
      if (signal?.aborted) throw new Error('fetch aborted')
      return { content: picked.text.slice(0, limit), truncated: picked.text.length > limit, charset: picked.charset }
    }
    const raw = await body.text()
    if (signal?.aborted) throw new Error('fetch aborted')
    return { content: raw.slice(0, limit), truncated: raw.length > limit, charset: 'utf-8' }
  }
  const legacy = declared !== '' && declared !== 'utf-8' && declared !== 'utf8'
  if (sniffHtml || legacy) return await readBytesCapped(body, limit, signal, decode, sniffHtml)
  return await readStreamCapped(body, limit, signal, decode && decode.decoder ? decode.decoder : new TextDecoder())
}
async function httpFetch(url, signal, maxBodyChars, networkPolicy = {}, distillEnabled = true, observer = null) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw fetchInvalidUrlError(url)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const error = new Error('unsupported URL scheme: ' + parsed.protocol)
    error.code = 'FETCH_SCHEME_DENIED'
    throw error
  }
  const response = await fetchPublic(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; mulqi-websearch/1.0)',
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
    },
  }, networkPolicy, signal)
  const contentType = response.headers.get('content-type') || ''
  const limit = typeof maxBodyChars === 'number' && maxBodyChars > 0 ? maxBodyChars : DEFAULT_MAX_BODY_CHARS
  // Decode with the charset the server declared, not an assumed UTF-8: a
  // windows-1252 or Shift_JIS page otherwise arrives as replacement chars.
  const decoded = decoderFor(contentType)
  const isHtml = /html/i.test(contentType)
  // HTML that declares no charset (common on legacy sites) needs its bytes kept:
  // the encoding then comes from <meta> or from the bytes themselves.
  const read = await readCapped(response.body, limit, signal, decoded, isHtml)
  let kind = isHtml ? 'html' : 'text'
  let content = read.content
  const extras = {}
  if (read.charset !== 'utf-8') extras.charset = read.charset
  if (decoded.fallbackFrom !== '') extras.charsetRejected = decoded.fallbackFrom
  if (observer !== null) {
    observer.recordCharset({
      charset: read.charset,
      // The header declared nothing, so the label came from <meta> or the bytes.
      sniffed: decoded.declared === '' && read.charset !== 'utf-8',
      rejected: decoded.fallbackFrom,
    })
  }
  if (isHtml && distillEnabled) {
    const distilled = distillHtml(read.content)
    if (distilled.length >= DISTILL_MIN_TEXT_CHARS || read.content.length <= DISTILL_MIN_RAW_CHARS) {
      kind = 'text'
      content = distilled
      extras.distilled = true
    } else {
      extras.distillSkipped = true
    }
  }
  return {
    url: response.url || url,
    statusCode: response.status,
    body: { kind, content },
    truncated: read.truncated,
    ...extras,
  }
}

/** Keep result coverage healthy: at most two per host when the list is cut. */
function diversifySources(result, maxResults) {
  if (typeof maxResults !== 'number' || maxResults <= 0) return result
  if (result.sources.length <= maxResults) return result
  const perHost = new Map()
  const kept = []
  for (const source of result.sources) {
    const host = effectiveHost(source.url) || '\u0000' + source.url
    const count = perHost.get(host) || 0
    if (count < MAX_RESULTS_PER_HOST) {
      kept.push(source)
      perHost.set(host, count + 1)
    }
  }
  if (kept.length >= maxResults) {
    return { ...result, sources: kept.slice(0, maxResults), truncated: true }
  }
  const keptUrls = new Set(kept.map((source) => source.url))
  const filled = kept.slice()
  for (const source of result.sources) {
    if (filled.length >= maxResults) break
    if (!keptUrls.has(source.url)) filled.push(source)
  }
  return { ...result, sources: filled.slice(0, maxResults), truncated: true }
}

/** Truncate sources to the request bound, flagging the cut like the seam does. */
function capSources(result, maxResults) {
  if (typeof maxResults !== 'number' || maxResults <= 0) return result
  if (result.sources.length <= maxResults) return result
  return { ...result, sources: result.sources.slice(0, maxResults), truncated: true }
}

/** Cap one text value, reporting whether it was cut. */
function capString(value, limit) {
  const cap = typeof limit === 'number' && limit > 0 ? limit : DEFAULT_MAX_BODY_CHARS
  if (typeof value !== 'string' || value.length <= cap) {
    return { value, truncated: false }
  }
  return { value: value.slice(0, cap), truncated: true }
}

/** Truncate sources and generated content to their request bounds. */
function capSearchResult(result, maxResults, maxBodyChars) {
  const capped = capSources(diversifySources(result, maxResults), maxResults)
  const content = capString(capped.content, maxBodyChars)
  if (!content.truncated && !capped.truncated) return capped
  return {
    ...capped,
    ...(content.value !== undefined ? { content: content.value } : {}),
    truncated: true,
  }
}

const MAX_ENVELOPE_ITEMS = 50
const MAX_ENVELOPE_FIELD_CHARS = 1_000

/**
 * Cap one envelope value recursively: every string at any depth is cut to the
 * field cap, and arrays nested inside an item are cut to MAX_ENVELOPE_ITEMS
 * too (a nested list is still an envelope array). Non-plain values pass
 * through untouched so the shape the caller sees elsewhere is preserved.
 */
function capEnvelopeValue(value) {
  if (typeof value === 'string') {
    const capped = capString(value, MAX_ENVELOPE_FIELD_CHARS)
    return { value: capped.value, truncated: capped.truncated }
  }
  if (Array.isArray(value)) {
    let truncated = value.length > MAX_ENVELOPE_ITEMS
    const out = value.slice(0, MAX_ENVELOPE_ITEMS).map(function (item) {
      const capped = capEnvelopeValue(item)
      truncated = truncated || capped.truncated
      return capped.value
    })
    return { value: out, truncated }
  }
  if (!value || typeof value !== 'object') return { value, truncated: false }
  let truncated = false
  const out = {}
  for (const key of Object.keys(value)) {
    const capped = capEnvelopeValue(value[key])
    truncated = truncated || capped.truncated
    out[key] = capped.value
  }
  return { value: out, truncated }
}

/** Cap a structured envelope array: length, and every string field of each item, at any depth. */
function capEnvelopeArray(value) {
  return capEnvelopeValue(value)
}

/** Cap the modsearch page envelope before it reaches a tool card or context. */
function capPage(page, limit) {
  const content = capString(page.content, limit)
  const summary = capString(page.summary, limit)
  let truncated = page.truncated === true || content.truncated || summary.truncated
  const out = {
    ...page,
    ...(content.value ? { content: content.value } : {}),
    ...(summary.value ? { summary: summary.value } : {}),
    truncated,
  }
  for (const key of ['items', 'links', 'uncertainty', 'warnings']) {
    if (!Array.isArray(page[key])) continue
    const capped = capEnvelopeArray(page[key])
    out[key] = capped.value
    truncated = truncated || capped.truncated
  }
  out.truncated = truncated
  return out
}

/**
 * Strip undefined recursively. The tool runtime rejects an output value that is
 * not lossless JSON, and `{ content: undefined }` is exactly that failure.
 */
function clean(value) {
  if (Array.isArray(value)) return value.map(clean)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      const entry = clean(value[key])
      if (entry !== undefined) out[key] = entry
    }
    return out
  }
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined
  return value
}

function textRender(_args, value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }]
}

function renderSearch(_args, value) {
  const lines = []
  if (value && value.content) lines.push(String(value.content), '')
  if (value && value.backend) lines.push('engine: ' + value.backend)
  const sources = value && Array.isArray(value.sources) ? value.sources : []
  sources.forEach(function (source, index) {
    lines.push(index + 1 + '. ' + (source.title || source.url))
    lines.push('   ' + source.url)
    if (source.snippet) lines.push('   ' + source.snippet)
  })
  if (value && value.truncated) lines.push('(truncated)')
  if (value && value.timeRangeIgnored) lines.push('(time window ignored: this engine cannot honor it)')
  if (value && value.stale) {
    lines.push(value.staleAgeMs ? '(stale result, ' + value.staleAgeMs + ' ms old)' : '(stale result)')
  }
  if (value && Array.isArray(value.attempts)) {
    const failed = value.attempts.filter(function (attempt) { return attempt.ok === false })
    if (failed.length > 0) {
      lines.push('fell back past: ' + failed.map(function (attempt) { return attempt.backend }).join(', '))
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderFetchMany(_args, value) {
  const lines = []
  if (value && typeof value.total === 'number') {
    lines.push((value.succeeded ?? 0) + '/' + value.total + ' succeeded')
  }
  const results = value && Array.isArray(value.results) ? value.results : []
  for (const item of results) {
    const status = item && item.statusCode ? ' HTTP ' + item.statusCode : ''
    const archive = item && item.archived ? ' [archive ' + (item.archivedAt || 'capture') + ']' : ''
    const error = item && item.error ? ' ' + item.error : ''
    lines.push((item && item.ok ? 'ok ' : 'fail ') + ((item && (item.url || item.inputUrl)) || '-') + status + archive + error)
  }
  if (value && Array.isArray(value.sources)) {
    for (const source of value.sources) {
      lines.push((source.title || source.url) + ' ' + source.url)
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderSearchMany(_args, value) {
  const lines = []
  if (value && typeof value.total === 'number') {
    lines.push((value.succeeded ?? 0) + '/' + value.total + ' queries succeeded')
  }
  const results = value && Array.isArray(value.results) ? value.results : []
  for (const item of results) {
    const stale = item && item.stale ? ' (stale)' : ''
    const ignored = item && item.timeRangeIgnored ? ' (time window ignored)' : ''
    const sources = item && Array.isArray(item.sources) ? item.sources.length : 0
    lines.push((item.query || '-') + ': ' + (item.ok ? sources + ' source(s)' + stale + ignored : 'failed ' + (item.error || '')))
  }
  if (value && Array.isArray(value.combinedSources)) {
    lines.push('combined: ' + value.combinedSources.length + ' unique source(s)')
  }
  if (value && Array.isArray(value.sources)) {
    for (const source of value.sources) {
      lines.push((source.title || source.url) + ' ' + source.url)
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

function renderSearchThenRead(_args, value) {
  const lines = []
  if (value && value.query) lines.push('query: ' + value.query)
  if (value && value.backend) lines.push('engine: ' + value.backend + (value.stale ? ' (stale)' : ''))
  if (value && value.timeRangeIgnored) lines.push('(time window ignored: this engine cannot honor it)')
  if (value && typeof value.pageTotal === 'number') {
    lines.push((value.pageSucceeded ?? 0) + '/' + value.pageTotal + ' pages succeeded')
  }
  const pages = value && Array.isArray(value.pages) ? value.pages : []
  for (const page of pages) {
    const status = page.statusCode ? ' HTTP ' + page.statusCode : ''
    const archive = page.archived ? ' [archive ' + (page.archivedAt || 'capture') + ']' : ''
    const error = page.error ? ' ' + page.error : ''
    const excerpt = page.excerpt ? ' ' + String(page.excerpt).slice(0, 120) : ''
    lines.push((page.ok ? 'ok ' : 'fail ') + ((page.url || page.inputUrl) || '-') + status + archive + error + excerpt)
  }
  if (value && Array.isArray(value.sources)) {
    for (const source of value.sources) {
      lines.push((source.title || source.url) + ' ' + source.url)
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Upstream parseTimeRange accepts any YYYY-MM-DD shape, even impossible dates. */
function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** Positive integer limit with a documented fallback; rejects fractional/zero values. */
function positiveLimit(value, fallback, max = 10) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new Error('result limit must be a positive number')
  }
  return Math.min(value, max)
}

/** Whitespace-only query normalization for cache keys. Case is intentionally preserved. */
export function normalizeQueryForCache(query) {
  if (typeof query !== 'string') return ''
  return query.trim().replace(/\s+/g, ' ')
}

const WARP_DEFAULT_PROBE_TIMEOUT_MS = 4_000
/** How long a request may sit on the WARP dispatcher before it is treated as dead. */
const WARP_DEFAULT_GUARD_MS = 8_000
/** How long a request may sit on an operator-supplied proxy before it fails fast. */
const PROXY_DEFAULT_GUARD_MS = 8_000
/** Pause after aborting a tunnel attempt, so its socket is gone before the retry. */
const EGRESS_SETTLE_MS = 50
const WARP_DEFAULT_RETRY_MS = 60_000
/** Upper bound on the TTL re-probe a single search/fetch will wait for. */
const EGRESS_RESOLVE_MAX_MS = 5_000

function clampNumber(value, min, max, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, min), max) : fallback
}

/**
 * Normalize `config.warp*`. WARP is opt-in (`warp: true`); an explicit
 * `proxies` list and WARP are mutually exclusive because two owners of the
 * same process-wide dispatcher would silently fight. Candidate URLs are
 * validated here so a typo fails the plugin load, not the first search.
 */
export function normalizeWarpConfig(config = {}, options = {}) {
  const raw = config.warp
  const enabled = raw === true || raw === 'auto' || raw === 'on'
  if (!enabled) return { enabled: false }
  if (Array.isArray(options.proxies) && options.proxies.length > 0) {
    throw new Error('config.warp and config.proxies are mutually exclusive: keep one egress owner')
  }
  return {
    enabled: true,
    candidates: warpProxyCandidates({ warpProxyUrl: config.warpProxyUrl, warpPorts: config.warpPorts }),
    repair: config.warpRepair === true,
    sudo: config.warpSudo !== false,
    probeUrl: typeof config.warpProbeUrl === 'string' && config.warpProbeUrl !== '' ? config.warpProbeUrl : undefined,
    probeTimeoutMs: clampNumber(config.warpProbeTimeoutMs, 500, 10_000, WARP_DEFAULT_PROBE_TIMEOUT_MS),
    retryMs: clampNumber(config.warpRetryMs, 5_000, 600_000, WARP_DEFAULT_RETRY_MS),
    commandTimeoutMs: clampNumber(config.warpCommandTimeoutMs, 1_000, 30_000, 10_000),
    guardMs: clampNumber(config.warpGuardMs, 1_000, 30_000, WARP_DEFAULT_GUARD_MS),
  }
}

/**
 * Owns the process-wide egress dispatcher for WARP: re-probes the endpoint
 * on a TTL, swaps the dispatcher in while a proxy answers and restores the
 * previous dispatcher the moment it stops answering (direct fallback beats a
 * dead tunnel). Disposal always restores the original dispatcher.
 */
export function createEgressManager(warpConfig = {}, deps = {}) {
  const createDispatcher = deps.createProxyDispatcher || createProxyDispatcher
  const ensure = deps.ensureWarpProxy || ensureWarpProxy
  const run = deps.runCommand || runCommand
  const now = deps.now || Date.now
  const log = typeof deps.log === 'function' ? deps.log : function () {}
  if (!warpConfig || !warpConfig.enabled) {
    return { enabled: false, url: function () { return null }, refresh: async function () { return null }, dispose: function () {} }
  }
  let active = null
  let state = { url: null, checkedAt: 0, reason: '' }
  let inflight = null

  function setActive(url) {
    if (active !== null && active.url === url) return
    if (active !== null) {
      try { active.restore() } catch { /* already restored */ }
      try { active.wiring.dispose() } catch { /* already closed */ }
      active = null
    }
    if (!url) return
    const wiring = createDispatcher([url])
    const restore = wiring.activate()
    active = { url: url, wiring: wiring, restore: restore }
  }

  async function readSettings() {
    const plain = await run('warp-cli', ['settings'], { timeoutMs: warpConfig.commandTimeoutMs })
    if (plain && plain.code === 0 && String(plain.stdout || '').trim() !== '') return plain
    return run('sudo', ['-n', 'warp-cli', 'settings'], { timeoutMs: warpConfig.commandTimeoutMs })
  }

  async function exec(args) {
    if (warpConfig.sudo) {
      const elevated = await run('sudo', ['-n', 'warp-cli'].concat(args), { timeoutMs: warpConfig.commandTimeoutMs })
      if (elevated && elevated.code === 0) return elevated
      const plain = await run('warp-cli', args, { timeoutMs: warpConfig.commandTimeoutMs })
      if (plain && plain.code === 0) return plain
      return elevated && elevated.code !== 0 ? elevated : plain
    }
    return run('warp-cli', args, { timeoutMs: warpConfig.commandTimeoutMs })
  }

  async function compute() {
    const outcome = await ensure({
      candidates: warpConfig.candidates,
      repair: warpConfig.repair,
      probeUrl: warpConfig.probeUrl,
      probeTimeoutMs: warpConfig.probeTimeoutMs,
      runner: { settings: readSettings, exec: exec },
      log: log,
    })
    state = { url: outcome.url, checkedAt: now(), reason: outcome.reason || '' }
    setActive(outcome.url)
    if (!outcome.url && outcome.reason) log('warp: no proxy (' + outcome.reason + ')')
    return outcome.url
  }

  async function refresh(force) {
    if (!force && state.checkedAt !== 0 && now() - state.checkedAt < warpConfig.retryMs) return state.url
    if (inflight) return inflight
    inflight = compute()
      .catch(function () { state = { url: null, checkedAt: now(), reason: 'probe failed' }; setActive(null); return null })
      .finally(function () { inflight = null })
    return inflight
  }

  return {
    enabled: true,
    url: function () { return state.url },
    reason: function () { return state.reason },
    refresh: refresh,
    /**
     * Withdraw an endpoint that just failed to answer, without waiting for the
     * TTL probe or paying for another probe: the caller retries on the direct
     * dispatcher instead of hanging for the whole fetch timeout. The next TTL
     * window re-probes as usual.
     */
    invalidate: function (reason) {
      const had = state.url !== null
      setActive(null)
      state = { url: null, checkedAt: now(), reason: reason || 'invalidated' }
      return had
    },
    dispose: function () { setActive(null) },
  }
}
/**
 * Resolve the current WARP endpoint, but never for longer than `timeoutMs`.
 *
 * A TTL re-probe runs `warp-cli` (possibly twice: plain, then `sudo -n`) and
 * probes each candidate endpoint. On a host where the firewall drops instead
 * of refusing, that is seconds of wall time paid by the *search* that
 * triggered it — before the search budget even starts. The request therefore
 * proceeds on the direct path while resolution keeps running in the
 * background; the next call sees the completed result.
 *
 * Never throws: egress resolution is an optimization, not a prerequisite.
 * @returns The resolved proxy URL, or null when it is not known yet.
 */
export async function refreshEgressWithin(egress, timeoutMs) {
  if (!egress || egress.enabled !== true) return null
  let timer = null
  try {
    const result = await Promise.race([
      Promise.resolve(egress.refresh(false)).catch(function () { return null }),
      new Promise(function (resolve) {
        timer = setTimeout(function () { resolve(null) }, timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    ])
    return typeof result === 'string' && result !== '' ? result : null
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/**
 * Wrap a tool definition so its execute runs inside the plugin's egress scope.
 * Only network work this plugin starts may be routed through its egress.
 */
function withEgressScope(definition) {
  const execute = definition && definition.execute
  if (typeof execute !== 'function') return definition
  return { ...definition, execute: scoped(execute) }
}

export function apply(ctx, config = {}) {
  const { keys, pools: keyPools } = resolveKeys(ctx, config.keys)
  // Every configured credential, pool members included, redacts itself from
  // error text and diagnostics.
  const redactValues = [...Object.values(keys), ...Object.values(keyPools).flat()].filter(Boolean)
  const fetchDistillHtml = config.fetchDistillHtml !== false
  const fetchCacheTtlMs = config.fetchCacheTtlMs === 0
    ? 0
    : typeof config.fetchCacheTtlMs === 'number' && config.fetchCacheTtlMs > 0
      ? Math.min(config.fetchCacheTtlMs, MAX_FETCH_CACHE_TTL_MS)
      : DEFAULT_FETCH_CACHE_TTL_MS
  const fetchTimeoutMs = typeof config.fetchTimeoutMs === 'number' && config.fetchTimeoutMs > 0
    ? Math.min(config.fetchTimeoutMs, TOOL_TIMEOUT_MS - 5_000)
    : FETCH_TIMEOUT_MS
  // A dead page is the most common fetch failure. The archive fallback rescues
  // it for free, but it is still an extra request: an operator who wants the
  // fetch path to stay offline can switch it off.
  const fetchArchiveFallback = config.fetchArchiveFallback !== false
  const fetchArchiveEndpoint = typeof config.fetchArchiveEndpoint === 'string' && config.fetchArchiveEndpoint.length > 0
    ? config.fetchArchiveEndpoint
    : undefined
  // A page with no capture stays that way for a while, but every fetch of it
  // paid another availability-API round trip. Remembering the miss briefly
  // removes the repeat cost; 0 keeps every lookup.
  const archiveMissTtlMs = config.fetchArchiveMissTtlMs === 0
    ? 0
    : typeof config.fetchArchiveMissTtlMs === 'number' && config.fetchArchiveMissTtlMs > 0
      ? Math.min(config.fetchArchiveMissTtlMs, ARCHIVE_MISS_TTL_MAX_MS)
      : ARCHIVE_MISS_TTL_MS
  const archiveMissCache = archiveMissTtlMs > 0 ? createArchiveMissCache({ ttlMs: archiveMissTtlMs }) : null
  // Fetch-path counters (archive rescues, decoded charsets). Process-local and
  // bounded; exposed read-only through search_stats.
  const fetchMetrics = createFetchMetrics()
  // Each plugin instance keeps its own picture of which third-party SearXNG
  // instances are quiet; a module-level map would let one instance's refusals
  // bench another instance's searches in the same process.
  const searxngStore = createSearxngStore()
  const options = {
    region: config.region,
    lang: config.lang,
    bingMarket: config.bingMarket,
    safeSearch: config.safeSearch,
    searxngInstances: config.searxngInstances,
    searxngStore, // consumed by searxngSearch for per-instance dead memory
    modsearchCli: config.modsearchCli,
    maxBodyChars: config.maxBodyChars,
    networkPolicy: config.networkPolicy || {},
    childEnvAllowlist: config.childEnvAllowlist,
    proxies: Array.isArray(config.proxies) ? config.proxies : [],
  }
  // Operator-supplied egress proxies: routed through undici's global
  // dispatcher while the plugin is loaded; validated up front so a bad
  // entry fails the load, not the first search. No proxies = no side
  // effect at all (the dispatcher swap below never runs).
  // Validate the egress contract before touching the process-wide dispatcher:
  // `warp` + `proxies` is a configuration error, and a config error must never
  // leave a proxy dispatcher installed behind a thrown load.
  const warpConfig = normalizeWarpConfig(config, options)
  const proxyGuardMs = clampNumber(config.proxyGuardMs, 1_000, 30_000, PROXY_DEFAULT_GUARD_MS)
  let proxyWiring = null
  if (options.proxies.length > 0) {
    proxyWiring = createProxyDispatcher(options.proxies)
    ctx.effect(function () {
      const restore = proxyWiring.activate()
      return function () {
        restore()
        proxyWiring.dispose()
      }
    }, 'mulqi-websearch: proxy dispatcher')
  }

  // Cloudflare WARP egress, owned by this plugin: the plugin finds a live
  // WARP proxy endpoint (or asks warp-svc to serve one), routes its HTTP
  // traffic through it and falls back to the direct path whenever the
  // endpoint stops answering. WARP proxy mode owns no routes and no DNS, so
  // it coexists with Tailscale; a tunnel-mode WARP is refused rather than
  // hijacked (see ensureWarpProxy).
  const egress = createEgressManager(warpConfig)
  if (warpConfig.enabled) {
    ctx.effect(function () {
      return function () { egress.dispose() }
    }, 'mulqi-websearch: WARP egress')
  }
  const scheduler = new RoundRobinScheduler(BACKENDS, {
    keyPools,
    maxAttempts: config.maxAttempts,
    cooldownBaseMs: config.cooldownBaseMs,
    cooldownMaxMs: config.cooldownMaxMs,
    blockedCooldownBaseMs: config.blockedCooldownBaseMs,
    blockedCooldownMaxMs: config.blockedCooldownMaxMs,
    suspicionWindowMs: config.suspicionWindowMs,
    suspicionThreshold: config.suspicionThreshold,
    searchBudgetMs: typeof config.searchBudgetMs === 'number' && config.searchBudgetMs > 0
      ? Math.min(config.searchBudgetMs, TOOL_TIMEOUT_MS - 5_000)
      : undefined,
  })
  // Engine cooldowns outlive a restart when a state directory exists. A stale
  // entry can only shorten nobody's work: importHealth drops anything already
  // expired and anything naming an engine that no longer exists.
  const healthStatePath = resolveHealthStatePath({
    enabled: config.persistEngineHealth !== false,
    path: config.engineHealthStatePath,
  })
  const restoredHealth = healthStatePath === null ? 0 : scheduler.importHealth(readHealthState(healthStatePath))
  // An explicit engineHealthStatePath is a single-file setup: the operator owns
  // that file, so the SearXNG store persists only with the default DSH_HOME
  // layout (its own file in the same state dir).
  const searxngStatePath = config.engineHealthStatePath !== undefined
    ? null
    : resolveHealthStatePath({
        enabled: config.persistEngineHealth !== false,
        file: 'mulqi-websearch-searxng.json',
      })
  const restoredSearxng = searxngStatePath === null
    ? 0
    : searxngStore.import(readHealthState(searxngStatePath)?.searxng ?? [])
  // Unload-only persistence loses the whole file when the process is killed,
  // so a blocked engine is rediscovered after a crash. Health changes instead
  // coalesce into one write per window; 0 keeps the unload-only behaviour.
  const healthPersister = healthStatePath === null ? null : createHealthPersister({
    path: healthStatePath,
    snapshot: function () { return scheduler.exportHealth() },
    intervalMs: typeof config.engineHealthSaveIntervalMs === 'number'
      ? config.engineHealthSaveIntervalMs
      : undefined,
  })
  if (healthPersister !== null) {
    scheduler.onHealthChange(function () { healthPersister.touch() })
    ctx.effect(function () {
      return function () {
        healthPersister.dispose()
      }
    }, 'mulqi-websearch: engine health')
  }
  const searxngPersister = searxngStatePath === null ? null : createHealthPersister({
    path: searxngStatePath,
    snapshot: function () { return { version: 1, savedAt: Date.now(), searxng: searxngStore.export() } },
    intervalMs: typeof config.engineHealthSaveIntervalMs === 'number'
      ? config.engineHealthSaveIntervalMs
      : undefined,
  })
  if (searxngPersister !== null) {
    // Refusals arrive while searxngSearch runs, not through the scheduler's
    // health hook: the store notifies its persistence listener instead.
    searxngStore.onChange(function () { searxngPersister.touch() })
    ctx.effect(function () {
      return function () {
        searxngPersister.dispose()
      }
    }, 'mulqi-websearch: searxng instance memory')
  }
  // 0 explicitly disables the cache; undefined uses the 60s default.
  const cacheTtlMs = config.searchCacheTtlMs === 0
    ? 0
    : typeof config.searchCacheTtlMs === 'number' && config.searchCacheTtlMs > 0
      ? Math.min(config.searchCacheTtlMs, SEARCH_CACHE_MAX_TTL_MS)
      : DEFAULT_SEARCH_CACHE_TTL_MS
  const searchCache = cacheTtlMs > 0
    ? createSearchCache({ ttlMs: cacheTtlMs, maxEntries: SEARCH_CACHE_MAX_ENTRIES, staleTtlMs: SEARCH_STALE_TTL_MS })
    : null
  const fetchCache = fetchCacheTtlMs > 0 ? createFetchCache({ ttlMs: fetchCacheTtlMs, maxEntries: FETCH_CACHE_MAX_ENTRIES }) : null
  const searchMetrics = createSearchMetrics({
    backendIds: BACKEND_IDS,
    redact: (text) => redactSecrets(text, redactValues),
  })

  /**
   * Stable key for one normalized search. The key fingerprint uses presence,
   * never key values (keys are secrets). Every option that can change the
   * engine outcome is in the key so a settings change never reads a stale entry.
   */
  // Keys and options are fixed at load, so their fingerprint is built once
  // instead of on every search. The egress IP changes which engines answer
  // and how, so it stays per call: a proxy change must never read another
  // egress identity's cached result.
  const cacheKeyFingerprint = [
    KEY_NAMES.map((keyName) => (keys[keyName] ? '1' : '0')).join(''),
    options.lang ?? '',
    options.bingMarket ?? '',
    options.safeSearch ?? '',
    options.region ?? '',
    (Array.isArray(options.searxngInstances) ? options.searxngInstances : []).join(','),
    options.modsearchCli ? 'cli' : '',
    (Array.isArray(options.proxies) ? options.proxies : []).join('|'),
  ].join('\u0000')

  function searchCacheKey(request, egressUrl) {
    return [normalizeQueryForCache(request.query), request.maxResults, request.timeRange ?? '', request.engine ?? '', cacheKeyFingerprint, egressUrl ?? ''].join('\u0000')
  }

  /**
   * Search through the bounded cache: identical in-flight calls share one
   * attempt, and a success within the TTL is served without touching an engine.
   * Failures are never cached. An aborted caller signal skips the cache so the
   * scheduler's abort semantics stay unchanged.
   */
  function canUseStale(error, signal) {
    if (signal?.aborted || !error) return false
    return error.code === 'MULQI_ALL_BACKENDS_FAILED'
      || error.code === 'MULQI_NO_RESULTS'
      || error.code === 'MULQI_BUDGET_EXHAUSTED'
  }

  /**
   * Re-resolve WARP egress on its TTL before a network call: a live endpoint
   * is swapped in, a dead one is dropped so the call falls back to the direct
   * path instead of failing. Skipped when the caller already aborted.
   */
  async function refreshEgress(signal) {
    if (!egress.enabled || signal?.aborted) return
    await refreshEgressWithin(egress, EGRESS_RESOLVE_MAX_MS)
  }

  /**
   * Drop a WARP endpoint that stopped answering between TTL probes. Returns
   * true only when the endpoint was actually withdrawn, so a failure that is
   * not egress-related (an engine refusing the request, a 429, a timeout on a
   * healthy tunnel) is never retried a second time.
   */
  async function dropDeadEgress(signal) {
    if (!egress.enabled || signal?.aborted || !egress.url()) return false
    try {
      await egress.refresh(true)
    } catch {
      return false
    }
    return egress.url() === null
  }

  /**
   * Run a network call under the current egress, with a fast guard when a WARP
   * endpoint is in force. A tunnel that dies between TTL probes must cost one
   * retry on the direct dispatcher, not a request hanging for the whole fetch
   * timeout; a failure from a healthy tunnel (engine refusal, 429) is rethrown
   * untouched so retries never mask real errors.
   */
  async function runWithEgressfailover(run, signal) {
    // Two egress owners share this guard. WARP is owned by the plugin, so a
    // stalled tunnel can be withdrawn and the call retried direct. An
    // operator-supplied `proxies` list is not ours to withdraw: the request
    // fails fast instead of hanging for the whole fetch timeout, which is the
    // difference between an 8 s error naming the proxy and a silent 100 s
    // stall in the middle of a search.
    const warpActive = egress.enabled && signal?.aborted !== true && egress.url() !== null
    const proxyActive = egress.enabled !== true && proxyWiring !== null && signal?.aborted !== true
    if (!warpActive && !proxyActive) return run(signal)
    const guardMs = warpActive ? warpConfig.guardMs : proxyGuardMs
    // The guard aborts the attempt instead of abandoning it: an in-flight
    // tunnel request must release its sockets before the direct retry starts,
    // otherwise the retry races a dispatcher swap and fails for no reason.
    const attempt = new AbortController()
    const abortAttempt = function () { attempt.abort() }
    if (typeof signal?.addEventListener === 'function') signal.addEventListener('abort', abortAttempt, { once: true })
    let timer = null
    const guard = new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        abortAttempt()
        const error = new Error('mulqi-websearch: egress did not answer within ' + guardMs + 'ms')
        error.code = 'MULQI_EGRESS_TIMEOUT'
        reject(error)
      }, guardMs)
    })
    try {
      return await Promise.race([run(attempt.signal), guard])
    } catch (error) {
      if (signal?.aborted) throw error
      if (error && error.code === 'MULQI_EGRESS_TIMEOUT') {
        if (!warpActive) {
          const label = proxyWiring.proxies.slice(0, 3).map(describeProxyUrl).join(', ')
          const stalled = new Error(
            'mulqi-websearch: egress proxy ' + label + ' did not answer within ' + guardMs
            + 'ms; explicit proxies are not bypassed automatically (check the proxy, or clear config.proxies)',
          )
          stalled.code = 'MULQI_EGRESS_TIMEOUT'
          throw stalled
        }
        egress.invalidate('no answer within ' + guardMs + 'ms')
        // Let the aborted attempt release its tunnel socket before the retry
        // opens the direct one; without this the retry can race the swap.
        await new Promise(function (resolve) { setTimeout(resolve, EGRESS_SETTLE_MS) })
        return await run(signal)
      }
      if (!(await dropDeadEgress(signal))) throw error
      return await run(signal)
    } finally {
      if (timer) clearTimeout(timer)
      if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', abortAttempt)
    }
  }

  /**
   * Describe the egress path a request takes right now, without secrets.
   *
   * The first question after an egress incident is "is a proxy actually in
   * force?", and until now the only answer lived in a log file. Proxy URLs may
   * carry credentials, so only scheme/host/port are reported.
   */
  function egressStatus() {
    if (egress.enabled) {
      const active = egress.url()
      return {
        owner: 'warp',
        active: active === null ? null : describeProxyUrl(active),
        reason: typeof egress.reason === 'function' ? egress.reason() : '',
        guardMs: warpConfig.guardMs,
      }
    }
    if (proxyWiring !== null) {
      // A pool member in cooldown is skipped by the round-robin, which is the
      // difference between "slow" and "one of the proxies is dead".
      const pool = typeof proxyWiring.poolState === 'function' ? proxyWiring.poolState() : []
      return {
        owner: 'proxies',
        active: describeProxyUrl(proxyWiring.proxies[0]),
        count: proxyWiring.proxies.length,
        proxies: proxyWiring.proxies.map(describeProxyUrl),
        unhealthy: pool.filter(function (member) { return member.down === true }).map(function (member) { return member.proxy }),
        guardMs: proxyGuardMs,
      }
    }
    return { owner: 'direct', active: null }
  }

  async function cachedSearch(request, keys, options, signal, budgetMs) {
    await refreshEgress(signal)
    const compute = budgetMs
      ? (outerSignal) => withAbortTimeout(
          (innerSignal) => scheduler.search(request, keys, options, innerSignal),
          budgetMs,
          'mulqi-websearch search budget',
          outerSignal,
        )
      : (outerSignal) => scheduler.search(request, keys, options, outerSignal ?? signal)
    const run = async function (attemptSignal) {
      if (searchCache === null || attemptSignal?.aborted) return compute(attemptSignal)
      const key = searchCacheKey(request, egress.enabled ? egress.url() : null)
      // Cap before storing: the cache key already includes maxResults, so the
      // capped result is identical for every reader of this entry. A hit then
      // never re-parses every source URL to re-apply the same cap.
      const computeCapped = async function (signalToUse) {
        const outcome = await compute(signalToUse)
        return { ...outcome, result: capSearchResult(outcome.result, request.maxResults, options.maxBodyChars) }
      }
      try {
        return await searchCache.peak(key, function () { return computeCapped(attemptSignal) })
      } catch (error) {
        if (searchCache && canUseStale(error, attemptSignal)) {
          const stale = searchCache.stale(key)
          if (stale) return { ...stale.outcome, stale: true, staleAgeMs: stale.ageMs }
        }
        throw error
      }
    }
    // A tunnel that died inside the TTL window must cost one retry, not a
    // failed search; the retry runs on the restored direct dispatcher and its
    // cache key no longer carries the dead endpoint.
    return await runWithEgressfailover(run, signal)
  }

  function buildRequest(args) {
    const request = { query: boundedQuery(args && args.query), maxResults: positiveLimit(args.maxResults, 5) }
    if (typeof args.timeRange === 'string' && args.timeRange.trim() !== '') {
      request.timeRange = args.timeRange.trim()
      request.timeParsed = parseTimeRange(request.timeRange)
      if (!request.timeParsed || (request.timeParsed.after && !isValidIsoDate(request.timeParsed.after))) {
        throw new Error('invalid timeRange: ' + request.timeRange)
      }
    }
    if (args && typeof args.engine === 'string' && args.engine !== '') {
      if (BACKEND_IDS.indexOf(args.engine) < 0) {
        throw new Error('invalid engine: ' + args.engine + ' (expected one of ' + BACKEND_IDS.join(', ') + ')')
      }
      request.engine = args.engine
    }
    return request
  }

  async function runAdvancedSearchInternal(args, signal, budgetMs) {
    const request = buildRequest(args)
    const startedAt = Date.now()
    try {
      const outcome = await cachedSearch(request, keys, options, signal, budgetMs)
      const ms = Date.now() - startedAt
      if (outcome.stale) searchMetrics.recordSearch({ ms, stale: true })
      else searchMetrics.recordSearch({ ms, attempts: outcome.attempts })
      const result = capSearchResult(outcome.result, request.maxResults, options.maxBodyChars)
      // A forced engine that cannot honor the window ran WITHOUT the filter, and
      // no fallback to a time-capable peer happened: say so in the result rather
      // than let the caller believe the window was applied.
      const timeRangeIgnored = Boolean(request.engine && request.timeRange && !TIME_CAPABLE_BACKEND_IDS.has(request.engine))
      return clean({
        ok: true,
        backend: outcome.backend,
        content: result.content,
        sources: result.sources,
        truncated: result.truncated,
        attempts: outcome.attempts,
        ...(outcome.stale ? { stale: true, staleAgeMs: outcome.staleAgeMs } : {}),
        ...(timeRangeIgnored ? { timeRangeIgnored: true } : {}),
      })
    } catch (error) {
      searchMetrics.recordSearch({ ms: Date.now() - startedAt, error, attempts: error?.attempts })
      throw error
    }
  }

  async function fetchOneUrl(url, signal, timeoutMs) {
    const compute = function (deadlineSignal) {
      return withAbortTimeout(
        function (innerSignal) { return retrievePage(url, innerSignal) },
        timeoutMs,
        FETCH_PROVIDER_ID,
        signal,
      )
    }
    if (fetchCache === null || signal?.aborted) return compute(signal)
    const key = canonicalSourceUrl(url) || url
    return fetchCache.peak(key, function () { return compute(signal) })
  }

  async function fetchManyInternal(urls, signal, budgetMs = FETCH_MANY_BUDGET_MS, concurrency = DEFAULT_FETCH_MANY_CONCURRENCY) {
    if (!Array.isArray(urls) || urls.length === 0) throw new Error('urls must be a non-empty array')
    if (urls.length > MAX_FETCH_MANY_URLS) throw new Error('at most ' + MAX_FETCH_MANY_URLS + ' urls are allowed')
    const requestedConcurrency = concurrency === undefined || concurrency === null ? DEFAULT_FETCH_MANY_CONCURRENCY : concurrency
    if (typeof requestedConcurrency !== 'number' || !Number.isFinite(requestedConcurrency) || !Number.isInteger(requestedConcurrency) || requestedConcurrency < 1) {
      throw new Error('concurrency must be a positive number')
    }
    const workerCount = Math.max(1, Math.min(requestedConcurrency, MAX_FETCH_MANY_CONCURRENCY, urls.length))
    const byCanonical = new Map()
    const requested = []
    for (const rawUrl of urls) {
      if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl.trim())) {
        throw new Error('fetch_many needs http(s) urls')
      }
      const url = rawUrl.trim()
      const key = canonicalSourceUrl(url) || url
      // Canonicalize once: the result mapping below reuses this key.
      requested.push({ url, key })
      if (!byCanonical.has(key)) byCanonical.set(key, url)
    }
    const uniqueUrls = [...byCanonical.values()]
    const items = new Map()
    let next = 0
    const startedAt = Date.now()
    async function worker() {
      while (next < uniqueUrls.length && !signal?.aborted) {
        const index = next++
        const url = uniqueUrls[index]
        const remaining = budgetMs - (Date.now() - startedAt)
        if (remaining <= 0) {
          items.set(url, { inputUrl: url, url, ok: false, error: 'fetch_many budget exhausted' })
          continue
        }
        try {
          const result = await fetchOneUrl(url, signal, Math.min(fetchTimeoutMs, remaining))
          const success = result.statusCode >= 200 && result.statusCode < 300
          items.set(url, {
            inputUrl: url,
            url: result.url || url,
            ok: success,
            statusCode: result.statusCode,
            ...(success ? { body: result.body } : {}),
            ...(result.truncated ? { truncated: true } : {}),
            ...(result.distilled ? { distilled: true } : {}),
            ...(result.distillSkipped ? { distillSkipped: true } : {}),
            // Provenance must survive the batch: a caller that cannot tell an
            // archived replay or a legacy charset from a live UTF-8 page will
            // trust stale numbers.
            ...(result.archived ? { archived: true } : {}),
            ...(result.archivedAt ? { archivedAt: result.archivedAt } : {}),
            ...(result.archiveUrl ? { archiveUrl: result.archiveUrl } : {}),
            ...(result.charset ? { charset: result.charset } : {}),
            ...(result.charsetRejected ? { charsetRejected: result.charsetRejected } : {}),
            ...(!success ? { error: 'HTTP ' + result.statusCode } : {}),
          })
        } catch (error) {
          if (signal?.aborted) return
          items.set(url, { inputUrl: url, url, ok: false, error: String(error?.message || error).slice(0, 200) })
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, worker))
    if (signal?.aborted) {
      const error = new Error('fetch_many aborted')
      error.code = 'MULQI_ABORTED'
      throw error
    }
    const results = requested.map(function (entry) {
      const item = items.get(byCanonical.get(entry.key))
      return item ? { ...item, inputUrl: entry.url } : { inputUrl: entry.url, url: entry.url, ok: false, error: 'not fetched' }
    })
    const succeeded = results.filter(function (item) { return item.ok === true }).length
    return clean({
      ok: true,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
    })
  }

  const searchProvider = {
    id: SEARCH_PROVIDER_ID,
    available: function () { return true },
    // Scoped so every engine this search reaches inherits the plugin's egress
    // (the dispatcher routes only work this plugin started).
    search: scoped(async function (request, signal) {
      // The host seam passes the query through unvalidated: cap it here too.
      const safeRequest = { ...request, query: boundedQuery(request && request.query) }
      const outcome = await cachedSearch(safeRequest, keys, options, signal)
      const capped = capSearchResult(outcome.result, request.maxResults, options.maxBodyChars)
      if (!outcome.stale) return capped
      return { ...capped, stale: true, staleAgeMs: outcome.staleAgeMs }
    }),
  }

  /**
   * Ask the Wayback Machine for a capture of a page that just failed.
   *
   * The request goes through httpFetch like every other request, so host
   * policy, egress proxies and the body cap still apply; it also stays inside
   * the caller's scope for the same reason. Returns null on any failure so the
   * caller keeps its original error: a dead page must not turn into a second,
   * different error.
   */
  async function fetchArchivedPage(url, signal) {
    if (!fetchArchiveFallback) return null
    // A page the archive already said it does not have is not asked again
    // inside the window: the caller gets the same original error, without a
    // second round trip that cannot answer differently.
    if (archiveMissCache !== null && archiveMissCache.has(url)) {
      fetchMetrics.recordArchive('suppressed')
      return null
    }
    const lookupUrl = archiveLookupUrl(url, fetchArchiveEndpoint)
    // One attempt, one counter. Every exit below is part of the same attempt,
    // so the bookkeeping lives in one finally: an exit that returned before
    // the counter used to leave 'no capture' invisible in search_stats.
    let attempted = false
    let outcome = 'error'
    const attempt = async function () {
      attempted = true
      const response = await withAbortTimeout(
        function (innerSignal) {
          return httpFetch(lookupUrl, innerSignal, ARCHIVE_LOOKUP_MAX_CHARS, options.networkPolicy, false, fetchMetrics)
        },
        ARCHIVE_LOOKUP_TIMEOUT_MS,
        FETCH_PROVIDER_ID,
        signal,
      )
      if (response.statusCode !== 200) {
        outcome = 'miss'
        return null
      }
      let payload
      try {
        payload = JSON.parse(response.body.content)
      } catch {
        outcome = 'miss'
        return null
      }
      const snapshot = pickArchivedSnapshot(payload)
      if (snapshot === null) {
        outcome = 'miss'
        return null
      }
      // The raw capture drops the archive's own banner and rewritten links, so
      // distillation sees the document instead of the replay chrome.
      const replayUrl = snapshot.rawUrl || snapshot.url
      const page = await withAbortTimeout(
        function (innerSignal) {
          return httpFetch(replayUrl, innerSignal, options.maxBodyChars, options.networkPolicy, fetchDistillHtml, fetchMetrics)
        },
        ARCHIVE_LOOKUP_TIMEOUT_MS,
        FETCH_PROVIDER_ID,
        signal,
      )
      if (page.statusCode < 200 || page.statusCode >= 300) {
        outcome = 'miss'
        return null
      }
      if (typeof page.body.content !== 'string' || page.body.content.trim().length === 0) {
        outcome = 'miss'
        return null
      }
      outcome = 'rescued'
      return {
        ...page,
        url,
        archiveUrl: page.url,
        archived: true,
        ...(snapshot.archivedAt ? { archivedAt: snapshot.archivedAt } : {}),
      }
    }
    try {
      try {
        return await attempt()
      } catch (error) {
        if (signal?.aborted) {
          // A cancelled fetch is not an archive outage.
          outcome = 'aborted'
          throw error
        }
        return null
      }
    } finally {
      if (attempted && outcome !== 'aborted') {
        fetchMetrics.recordArchive(outcome)
        // Only a real miss is remembered: an archive outage must not teach
        // the cache that this page has no capture.
        if (outcome === 'miss' && archiveMissCache !== null) archiveMissCache.add(url)
      }
    }
  }

  async function retrievePage(url, signal) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) throw fetchInvalidUrlError(url)
    const failures = []
    let direct = null
    try {
      direct = await httpFetch(url, signal, options.maxBodyChars, options.networkPolicy, fetchDistillHtml, fetchMetrics)
    } catch (error) {
      // A policy refusal must not be retried through the CLI bridge.
      if (typeof error?.code === 'string' && error.code.startsWith('FETCH_')) throw error
      if (signal?.aborted) throw error
      // The CLI bridge is a separate process and is NOT routed by `proxies`.
      // Falling back to it after the proxy refused the connection would
      // silently bypass the egress the operator configured, and the operator
      // would see a guard timeout instead of the real cause.
      if (proxyWiring !== null && isProxyFailure(error)) {
        const egressError = new Error(
          'mulqi-websearch: egress proxy is unreachable; the CLI fallback is not routed and will not bypass an explicit proxy',
        )
        egressError.code = 'MULQI_EGRESS_UNREACHABLE'
        egressError.cause = error
        throw egressError
      }
      failures.push('http: ' + (error && error.message ? error.message : String(error)))
    }
    if (direct !== null) {
      const text = typeof direct.body?.content === 'string' ? direct.body.content.trim() : ''
      if (direct.statusCode >= 200 && direct.statusCode < 300 && text.length > 0) return direct
      // A 404 or an empty body is not an answer. Try the archive, then hand the
      // direct response back unchanged so callers still see the real status.
      const archived = await fetchArchivedPage(url, signal)
      return archived || direct
    }
    const archived = await fetchArchivedPage(url, signal)
    if (archived !== null) return archived
    if (fetchArchiveFallback) failures.push('archive: no usable capture')
    try {
      const page = await modsearchReadPage(url, undefined, { options, keys }, signal)
      const content = page.content && page.content.length > 0 ? page.content : page.summary
      if (!content) throw new Error('empty page evidence')
      const limit = options.maxBodyChars > 0 ? options.maxBodyChars : DEFAULT_MAX_BODY_CHARS
      return {
        url,
        statusCode: 200,
        body: { kind: 'text', content: content.slice(0, limit) },
        truncated: content.length > limit,
      }
    } catch (error) {
      if (signal?.aborted) throw error
      failures.push('read_page: ' + (error && error.message ? error.message : String(error)))
    }
    throw new Error('mulqi-fetch could not retrieve ' + url + ' - ' + failures.join(' | '))
  }

  const fetchProvider = {
    id: FETCH_PROVIDER_ID,
    available: function () { return true },
    fetch: scoped(async function (request, signal) {
      await refreshEgress(signal)
      // The attempt signal is threaded all the way down: when the WARP guard
      // fires it aborts this attempt, so the direct retry never races a
      // tunnel request that is still holding a socket.
      const compute = function (attemptSignal) {
        return withAbortTimeout(
          function (innerSignal) { return retrievePage(request.url, innerSignal) },
          fetchTimeoutMs,
          FETCH_PROVIDER_ID,
          attemptSignal ?? signal,
        )
      }
      const run = function (attemptSignal) {
        if (fetchCache === null || attemptSignal?.aborted) return compute(attemptSignal)
        const key = canonicalSourceUrl(request.url) || request.url
        return fetchCache.peak(key, function () { return compute(attemptSignal) })
      }
      return await runWithEgressfailover(run, signal)
    }),
  }

  ctx.effect(function () {
    return ctx.web.registerSearchProvider(searchProvider)
  }, 'mulqi-websearch: search provider')

  ctx.effect(function () {
    return ctx.web.registerFetchProvider(fetchProvider)
  }, 'mulqi-websearch: fetch provider')

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'advanced_search',
        description:
          'Search the web through Mulqi Websearch: a round-robin ring over DuckDuckGo, Bing, SearXNG, AnySearch, Exa, Tavily, Keenable, TinyFish, Firecrawl, Monid, Perplexity, DeepSeek and the modsearch bridge. Failed engines fall back automatically. Use timeRange for a specific window and engine to force one backend.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search query.' },
            maxResults: { type: 'number', minimum: 1, maximum: 10, description: 'Result count (default 5, max 10).' },
            timeRange: {
              type: 'string',
              description: 'Optional window: day, week, month, year, or 12h, 3d, 2mo, 1y, or an absolute date like 2026-07-01.',
            },
            engine: {
              type: 'string',
              enum: BACKEND_IDS,
              description: 'Force one backend id; the ring still falls back on failure.',
            },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: renderSearch },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          return runAdvancedSearchInternal(args, exec.signal)
        },
      }))
    }, 'mulqi-websearch: advanced_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'free_search_test',
        description:
          'Probe every Mulqi Websearch backend and report which ones answer right now, including cooldown state and missing API keys.',
        parameters: {
          type: 'object',
          properties: {
            engines: {
              type: 'array',
              items: { type: 'string', enum: BACKEND_IDS },
              description: 'Subset of backend ids to probe (default: all).',
            },
            query: { type: 'string', description: 'Probe query (default: DeepSeek Harness).' },
          },
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          const query = args && typeof args.query === 'string' && args.query.trim() !== ''
            ? boundedQuery(args.query)
            : 'DeepSeek Harness'
          const wanted = args && Array.isArray(args.engines) && args.engines.length > 0
            ? [...new Set(args.engines)]
            : BACKEND_IDS
          const targets = BACKENDS.filter(function (backend) {
            return wanted.indexOf(backend.id) >= 0
          })
          const results = new Array(targets.length)
          const startedAll = Date.now()
          if (exec.signal?.aborted) {
            const error = new Error('probe aborted')
            error.code = 'MULQI_ABORTED'
            throw error
          }
          let next = 0
          let aborted = false
          async function probeWorker() {
            while (!aborted && next < targets.length) {
              const index = next++
              const backend = targets[index]
              const remaining = TEST_BUDGET_MS - (Date.now() - startedAll)
              if (remaining <= 0) {
                results[index] = { id: backend.id, ok: false, error: 'probe budget exhausted before this engine ran' }
                continue
              }
              if (backend.key && !keys[backend.key]) {
                results[index] = { id: backend.id, ok: false, error: backend.key + ' is not configured' }
                continue
              }
              const startedAt = Date.now()
              try {
                const raw = await withAbortTimeout(
                  function (probeSignal) {
                    return backend.run(query, 3, { keys, options }, probeSignal)
                  },
                  Math.min(backend.timeoutMs, TEST_TIMEOUT_MS, remaining),
                  backend.id,
                  exec.signal,
                )
                const count = Array.isArray(raw && raw.sources) ? raw.sources.length : 0
                results[index] = {
                  id: backend.id,
                  ok: count > 0,
                  ms: Date.now() - startedAt,
                  sources: count,
                  // A zero-source answer is a valid engine response, not a
                  // failure — but it must still say why `ok` is false, or the
                  // operator reads a silent `ok: false` as a broken engine.
                  ...(count === 0 ? { error: 'engine answered with no sources' } : {}),
                }
                // The probe is a real engine attempt: feed the same health map
                // the search scheduler reads, so one probe warms the ring.
                if (results[index].ok) scheduler.markOk(backend.id, results[index].ms)
              } catch (error) {
                if (error?.code === 'MULQI_ABORTED' || exec.signal?.aborted) {
                  aborted = true
                  const wrapped = new Error('probe aborted')
                  wrapped.code = 'MULQI_ABORTED'
                  throw wrapped
                }
                results[index] = {
                  id: backend.id,
                  ok: false,
                  ms: Date.now() - startedAt,
                  error: (error && error.message ? error.message : String(error)).slice(0, 200),
                }
                scheduler.markFail(backend.id, error)
              }
            }
          }
          await Promise.all(
            Array.from({ length: Math.min(PROBE_CONCURRENCY, targets.length) }, probeWorker),
          )
          const health = scheduler.snapshot(keys)
          const blocked = health
            .filter(function (row) { return row.blockedCount > 0 && row.coolingMs > 0 })
            .map(function (row) { return row.id })
          return clean({
            query,
            ok: results.filter(function (r) { return r.ok }).length,
            total: results.length,
            elapsedMs: Date.now() - startedAll,
            budgetMs: TEST_BUDGET_MS,
            results,
            health,
            egress: {
              ...egressStatus(),
              suspicious: scheduler.isEgressSuspicious(),
              blocked,
              advice: blocked.length > 0
                ? 'blocked engines refuse this host egress (deterministic anti-bot) and stay quarantined; free-api engines or a configured API key carry the load'
                : '',
            },
          })
        },
      }))
    }, 'mulqi-websearch: free_search_test')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'platform_search',
        description:
          'Search one platform for a query: github, v2ex, bilibili, reddit, hn, stackoverflow, wikipedia or npm. Returns source URLs with titles and snippets.',
        parameters: {
          type: 'object',
          properties: {
            platform: { type: 'string', enum: PLATFORM_IDS, description: 'Platform to search.' },
            query: { type: 'string', description: 'The search query.' },
            maxResults: { type: 'number', minimum: 1, maximum: 10, description: 'Result count (default 5, max 10).' },
          },
          required: ['platform', 'query'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: renderSearch },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          if (typeof args.platform !== 'string' || PLATFORM_IDS.indexOf(args.platform) < 0) {
            throw new Error('platform must be one of: ' + PLATFORM_IDS.join(', '))
          }
          const limit = positiveLimit(args.maxResults, 5)
          const raw = await searchPlatform(args.platform, boundedQuery(args && args.query), limit, exec.signal, options.lang)
          return clean({
            ok: true,
            platform: args.platform,
            backend: 'platform:' + args.platform,
            sources: raw.sources || [],
            truncated: raw.truncated === true,
          })
        },
      }))
    }, 'mulqi-websearch: platform_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'x_search',
        description:
          'Search X (Twitter) posts through the modsearch bridge. Returns a summary, per-post items with URLs, and an uncertainty list.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to look for on X (max ' + QUERY_MAX_CHARS + ' chars).' },
            max_results: { type: 'number', minimum: 1, maximum: X_SEARCH_MAX_RESULTS, description: 'Maximum result items (default 8, max ' + X_SEARCH_MAX_RESULTS + ').' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          const limit = positiveLimit(args.max_results, 8, X_SEARCH_MAX_RESULTS)
          return clean(capPage(
            await modsearchXSearch(boundedQuery(args && args.query), limit, { options, keys }, exec.signal),
            options.maxBodyChars,
          ))
        },
      }))
    }, 'mulqi-websearch: x_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'read_page',
        description:
          'Read one web page through the modsearch bridge: a summary, extracted content, outgoing links, uncertainty and operational warnings. Pass query to focus the reading.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'The http(s) URL to read.' },
            query: { type: 'string', description: 'Optional question to focus the reading on.' },
          },
          required: ['url'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          if (typeof args.url !== 'string' || !/^https?:\/\//i.test(args.url.trim())) {
            throw new Error('read_page needs an http(s) url')
          }
          await assertPublicUrl(args.url.trim(), { ...options.networkPolicy, signal: exec.signal })
          const focusQuery = typeof args.query === 'string' && args.query.trim() !== ''
            ? args.query.trim().slice(0, QUERY_MAX_CHARS)
            : undefined
          return clean(capPage(
            await modsearchReadPage(args.url.trim(), focusQuery, { options, keys }, exec.signal),
            options.maxBodyChars,
          ))
        },
      }))
    }, 'mulqi-websearch: read_page')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'search_stats',
        description:
          'Read bounded process-start diagnostics for Mulqi Websearch: search/fetch cache counters, per-engine attempts, p50/p95 latency, stale counters, recent error codes, and the engines each of the last 10 searches actually tried. Read-only.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute() {
          const search = searchCache
            ? searchCache.stats()
            : { hits: 0, misses: 0, inFlightJoins: 0, size: 0, maxEntries: SEARCH_CACHE_MAX_ENTRIES }
          const fetch = fetchCache
            ? fetchCache.stats()
            : { hits: 0, misses: 0, inFlightJoins: 0, size: 0, maxEntries: FETCH_CACHE_MAX_ENTRIES }
          const searchTotals = search.hits + search.misses
          const fetchTotals = fetch.hits + fetch.misses
          const snapshot = searchMetrics.snapshot()
          // Scheduler health is the other half of "why is this slow": an
          // engine in cooldown is silently skipped by the ring. It is read
          // from memory only — no probe, no network, no state change.
          const health = scheduler.snapshot(keys)
          const blocked = health
            .filter(function (row) { return row.blockedCount > 0 && row.coolingMs > 0 })
            .map(function (row) { return row.id })
          return clean({
            ok: true,
            sinceProcessStart: true,
            cache: {
              enabled: searchCache !== null,
              hits: search.hits,
              misses: search.misses,
              inFlightJoins: search.inFlightJoins,
              hitRate: searchTotals > 0 ? search.hits / searchTotals : 0,
              size: search.size,
              maxEntries: search.maxEntries,
            },
            fetchCache: {
              enabled: fetchCache !== null,
              hits: fetch.hits,
              misses: fetch.misses,
              inFlightJoins: fetch.inFlightJoins,
              hitRate: fetchTotals > 0 ? fetch.hits / fetchTotals : 0,
              size: fetch.size,
              maxEntries: fetch.maxEntries,
            },
            engines: snapshot.engines,
            totals: snapshot.totals,
            health,
            // What the last searches actually did: engines tried, in order, with
            // timings. Answers "why was that slow?" for searches that SUCCEEDED,
            // which the error-only attempts trail could not.
            recent: scheduler.recentSnapshot(),
            // Fetch-path counters: how often the archive rescued a dead page and
            // which charsets bodies really arrived in. Counts only, no URLs.
            fetchPath: fetchMetrics.snapshot(),
            engineHealth: {
              persisted: healthStatePath !== null,
              path: healthStatePath,
              restored: restoredHealth,
              // 0 means the file is only written when the plugin unloads.
              saveIntervalMs: healthPersister === null ? null : healthPersister.stats().intervalMs,
              saved: healthPersister === null ? 0 : healthPersister.stats().writes,
            },
            egress: {
              ...egressStatus(),
              suspicious: scheduler.isEgressSuspicious(),
              blocked,
              // Public SearXNG instances are third-party and refuse often; this
              // is the only place their cooldown is visible.
              // This apply() owns its store, so report it, not the default.
              searxngInstances: searxngStore.snapshot(),
              searxngRestored: restoredSearxng,
            },
          })
        },
      }))
    }, 'mulqi-websearch: search_stats')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'fetch_many',
        description:
          'Fetch several http(s) URLs in one bounded call. Reuses the fetch cache and HTML distillation; one URL failure does not fail the batch.',
        parameters: {
          type: 'object',
          properties: {
            urls: {
              type: 'array',
              items: { type: 'string', minLength: 1 },
              minItems: 1,
              maxItems: MAX_FETCH_MANY_URLS,
              description: 'URLs to fetch (max 10).',
            },
            concurrency: {
              type: 'number',
              minimum: 1,
              maximum: MAX_FETCH_MANY_CONCURRENCY,
              description: 'Concurrent fetches (default 3, max 5).',
            },
          },
          required: ['urls'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: renderFetchMany },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          return fetchManyInternal(args.urls, exec.signal, FETCH_MANY_BUDGET_MS, args.concurrency)
        },
      }))
    }, 'mulqi-websearch: fetch_many')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'search_many',
        description:
          'Run several Mulqi Websearch queries in one bounded call. Duplicate queries are normalized, and one query failure does not fail the batch.',
        parameters: {
          type: 'object',
          properties: {
            queries: {
              type: 'array',
              items: { type: 'string', minLength: 1 },
              minItems: 1,
              maxItems: MAX_SEARCH_MANY_QUERIES,
              description: 'Queries to run (max 5).',
            },
            maxResults: { type: 'number', minimum: 1, maximum: 10, description: 'Result count per query (default 5, max 10).' },
            timeRange: { type: 'string', description: 'Optional shared time window.' },
            engine: { type: 'string', enum: BACKEND_IDS, description: 'Optional shared backend preference.' },
          },
          required: ['queries'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: renderSearchMany },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          const queries = args && args.queries
          if (!Array.isArray(queries) || queries.length === 0) throw new Error('queries must be a non-empty array')
          if (queries.length > MAX_SEARCH_MANY_QUERIES) throw new Error('at most ' + MAX_SEARCH_MANY_QUERIES + ' queries are allowed')
          for (const query of queries) {
            if (typeof query !== 'string' || query.trim() === '') throw new Error('queries must be non-empty strings')
          }
          const uniqueByNormalized = new Map()
          for (const query of queries) {
            const normalized = normalizeQueryForCache(query)
            if (!uniqueByNormalized.has(normalized)) uniqueByNormalized.set(normalized, query.trim())
          }
          const uniqueEntries = [...uniqueByNormalized.entries()]
          const uniqueResults = new Map()
          let next = 0
          const startedAt = Date.now()
          async function worker() {
            while (next < uniqueEntries.length && !exec.signal?.aborted) {
              const index = next++
              const [normalized, query] = uniqueEntries[index]
              const remaining = SEARCH_MANY_BUDGET_MS - (Date.now() - startedAt)
              if (remaining <= 0) {
                uniqueResults.set(normalized, { query, ok: false, error: 'search_many budget exhausted' })
                continue
              }
              try {
                const result = await runAdvancedSearchInternal(
                  { query, maxResults: args.maxResults, timeRange: args.timeRange, engine: args.engine },
                  exec.signal,
                  remaining,
                )
                uniqueResults.set(normalized, { query, ...result })
              } catch (error) {
                if (exec.signal?.aborted) return
                uniqueResults.set(normalized, { query, ok: false, error: String(error?.message || error).slice(0, 200) })
              }
            }
          }
          await Promise.all(Array.from({ length: Math.min(SEARCH_MANY_CONCURRENCY, uniqueEntries.length) }, worker))
          if (exec.signal?.aborted) {
            const error = new Error('search_many aborted')
            error.code = 'MULQI_ABORTED'
            throw error
          }
          const results = queries.map(function (query) {
            const normalized = normalizeQueryForCache(query)
            const item = uniqueResults.get(normalized)
            return item ? { ...item, query } : { query, ok: false, error: 'not searched' }
          })
          const seenCanonical = new Set()
          const combinedSources = []
          for (const item of results) {
            if (!item.ok || !Array.isArray(item.sources)) continue
            for (const source of item.sources) {
              const canonical = canonicalSourceUrl(source.url) || source.url
              if (seenCanonical.has(canonical)) continue
              seenCanonical.add(canonical)
              combinedSources.push(source)
            }
          }
          const succeeded = results.filter(function (item) { return item.ok === true }).length
          return clean({
            ok: true,
            total: results.length,
            succeeded,
            failed: results.length - succeeded,
            results,
            combinedSources,
          })
        },
      }))
    }, 'mulqi-websearch: search_many')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register(withEgressScope({
        name: 'search_then_read',
        description:
          'Search the web and then fetch the top result pages in one bounded call. Returns the search result plus bounded excerpts from the pages.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search query.' },
            maxResults: { type: 'number', minimum: 1, maximum: 10, description: 'Search result count (default 5, max 10).' },
            maxPages: { type: 'number', minimum: 1, maximum: RESEARCH_MAX_PAGES, description: 'Pages to read (default 2, max 5).' },
            timeRange: { type: 'string', description: 'Optional time window.' },
            engine: { type: 'string', enum: BACKEND_IDS, description: 'Optional backend preference.' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: renderSearchThenRead },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          const trimmedQuery = boundedQuery(args && args.query)
          const maxPages = positiveLimit(args.maxPages, 2, RESEARCH_MAX_PAGES)
          let searchResult
          try {
            searchResult = await runAdvancedSearchInternal(
              { query: trimmedQuery, maxResults: args.maxResults, timeRange: args.timeRange, engine: args.engine },
              exec.signal,
              RESEARCH_SEARCH_BUDGET_MS,
            )
          } catch (error) {
            return clean({
              ok: false,
              query: trimmedQuery,
              error: String(error?.message || error).slice(0, 200),
              pages: [],
              pageTotal: 0,
              pageSucceeded: 0,
              pageFailed: 0,
            })
          }
          const selected = (Array.isArray(searchResult.sources) ? searchResult.sources : [])
            .filter(function (source) { return source && typeof source.url === 'string' })
            .slice(0, maxPages)
          let pages = []
          if (selected.length > 0) {
            const many = await fetchManyInternal(
              selected.map(function (source) { return source.url }),
              exec.signal,
              RESEARCH_READ_BUDGET_MS,
              Math.min(DEFAULT_FETCH_MANY_CONCURRENCY, selected.length),
            )
            pages = many.results.map(function (item) {
              const excerpt = item.ok && item.body && typeof item.body.content === 'string'
                ? item.body.content.slice(0, RESEARCH_EXCERPT_CHARS)
                : undefined
              return {
                inputUrl: item.inputUrl,
                url: item.url,
                ok: item.ok,
                ...(item.statusCode !== undefined ? { statusCode: item.statusCode } : {}),
                ...(excerpt !== undefined ? { excerpt } : {}),
                ...(item.truncated ? { truncated: true } : {}),
                ...(item.distilled ? { distilled: true } : {}),
                ...(item.distillSkipped ? { distillSkipped: true } : {}),
                ...(item.archived ? { archived: true } : {}),
                ...(item.archivedAt ? { archivedAt: item.archivedAt } : {}),
                ...(item.archiveUrl ? { archiveUrl: item.archiveUrl } : {}),
                ...(item.charset ? { charset: item.charset } : {}),
                ...(item.charsetRejected ? { charsetRejected: item.charsetRejected } : {}),
                ...(!item.ok ? { error: item.error } : {}),
              }
            })
          }
          const pageSucceeded = pages.filter(function (page) { return page.ok === true }).length
          return clean({
            ok: true,
            query: trimmedQuery,
            backend: searchResult.backend,
            content: searchResult.content,
            sources: searchResult.sources,
            truncated: searchResult.truncated,
            ...(searchResult.stale ? { stale: true, staleAgeMs: searchResult.staleAgeMs } : {}),
            ...(searchResult.timeRangeIgnored ? { timeRangeIgnored: true } : {}),
            pages,
            pageTotal: pages.length,
            pageSucceeded,
            pageFailed: pages.length - pageSucceeded,
          })
        },
      }))
    }, 'mulqi-websearch: search_then_read')
  })
}

export { SEARCH_PROVIDER_ID, FETCH_PROVIDER_ID, KEY_NAMES }

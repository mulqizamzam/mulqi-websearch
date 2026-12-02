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
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'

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
const FETCH_CACHE_MAX_ENTRIES = 20
const DEFAULT_FETCH_CACHE_TTL_MS = 300_000
const MAX_FETCH_CACHE_TTL_MS = 3_600_000
const SEARCH_STALE_TTL_MS = 3_600_000

/** Keys are declared once in lib/backends.js, next to the engines that need them. */
function resolveKeys(ctx, overrides) {
  // The launch environment is the third key source (config > process env >
  // launch env). It is optional: a context without that service still works.
  let env = null
  try {
    env = launchEnvironmentOf(ctx)
  } catch {
    env = null
  }
  const keys = {}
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
    keys[keyName] = typeof value === 'string' ? value : String(value)
  }
  return keys
}

/** Read at most `limit` characters from a stream, cancelling once the cap is hit. */
async function readCapped(body, limit, signal) {
  if (!body) return { content: '', truncated: false }
  if (typeof body.getReader !== 'function') {
    const raw = await body.text()
    if (signal?.aborted) throw new Error('fetch aborted')
    return { content: raw.slice(0, limit), truncated: raw.length > limit }
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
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
    return { content, truncated }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (truncated || signal?.aborted) reader.cancel().catch(function () {})
    else reader.releaseLock()
  }
}

/** Fetch one URL with the platform fetch, decoded into the seam body union. */
async function httpFetch(url, signal, maxBodyChars, networkPolicy = {}, distillEnabled = true) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('unsupported URL scheme: ' + parsed.protocol)
  }
  const response = await fetchPublic(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; mulqi-websearch/1.0)',
      accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
    },
  }, networkPolicy, signal)
  const contentType = response.headers.get('content-type') || ''
  const limit = typeof maxBodyChars === 'number' && maxBodyChars > 0 ? maxBodyChars : DEFAULT_MAX_BODY_CHARS
  const read = await readCapped(response.body, limit, signal)
  const isHtml = /html/i.test(contentType)
  let kind = isHtml ? 'html' : 'text'
  let content = read.content
  const extras = {}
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

/** Cap a structured envelope array: length, and each string field of each item. */
function capEnvelopeArray(value) {
  if (!Array.isArray(value)) return { value, truncated: false }
  const truncated = value.length > MAX_ENVELOPE_ITEMS
  return {
    value: value.slice(0, MAX_ENVELOPE_ITEMS).map(function (item) {
      if (typeof item === 'string') return capString(item, MAX_ENVELOPE_FIELD_CHARS).value
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const out = {}
      for (const key of Object.keys(item)) {
        const capped = capString(item[key], MAX_ENVELOPE_FIELD_CHARS)
        out[key] = capped.value
      }
      return out
    }),
    truncated,
  }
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

/** Upstream parseTimeRange accepts any YYYY-MM-DD shape, even impossible dates. */
function isValidIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** Positive integer limit with a documented fallback; rejects fractional/zero values. */
function positiveLimit(value, fallback, max = 10) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new Error('result limit must be a positive number')
  }
  return Math.min(Math.floor(value), max)
}

/** Whitespace-only query normalization for cache keys. Case is intentionally preserved. */
export function normalizeQueryForCache(query) {
  if (typeof query !== 'string') return ''
  return query.trim().replace(/\s+/g, ' ')
}

export function apply(ctx, config = {}) {
  const keys = resolveKeys(ctx, config.keys)
  const fetchDistillHtml = config.fetchDistillHtml !== false
  const fetchCacheTtlMs = config.fetchCacheTtlMs === 0
    ? 0
    : typeof config.fetchCacheTtlMs === 'number' && config.fetchCacheTtlMs > 0
      ? Math.min(config.fetchCacheTtlMs, MAX_FETCH_CACHE_TTL_MS)
      : DEFAULT_FETCH_CACHE_TTL_MS
  const fetchTimeoutMs = typeof config.fetchTimeoutMs === 'number' && config.fetchTimeoutMs > 0
    ? Math.min(config.fetchTimeoutMs, TOOL_TIMEOUT_MS - 5_000)
    : FETCH_TIMEOUT_MS
  const options = {
    region: config.region,
    lang: config.lang,
    bingMarket: config.bingMarket,
    safeSearch: config.safeSearch,
    searxngInstances: config.searxngInstances,
    modsearchCli: config.modsearchCli,
    maxBodyChars: config.maxBodyChars,
    networkPolicy: config.networkPolicy || {},
    childEnvAllowlist: config.childEnvAllowlist,
  }
  const scheduler = new RoundRobinScheduler(BACKENDS, {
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
    redact: (text) => redactSecrets(text, Object.values(keys)),
  })

  /**
   * Stable key for one normalized search. The key fingerprint uses presence,
   * never key values (keys are secrets). Every option that can change the
   * engine outcome is in the key so a settings change never reads a stale entry.
   */
  function searchCacheKey(request, keys, options) {
    const keyPresence = KEY_NAMES.map((keyName) => (keys[keyName] ? '1' : '0')).join('')
    const localization = [
      options.lang ?? '',
      options.bingMarket ?? '',
      options.safeSearch ?? '',
      options.region ?? '',
      (Array.isArray(options.searxngInstances) ? options.searxngInstances : []).join(','),
      options.modsearchCli ? 'cli' : '',
    ]
    return [normalizeQueryForCache(request.query), request.maxResults, request.timeRange ?? '', request.engine ?? '', keyPresence, ...localization].join('\u0000')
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

  async function cachedSearch(request, keys, options, signal) {
    const compute = () => scheduler.search(request, keys, options, signal)
    if (searchCache === null || signal?.aborted) return compute()
    const key = searchCacheKey(request, keys, options)
    try {
      return await searchCache.peak(key, compute)
    } catch (error) {
      if (searchCache && canUseStale(error, signal)) {
        const stale = searchCache.stale(key)
        if (stale) return { ...stale.outcome, stale: true, staleAgeMs: stale.ageMs }
      }
      throw error
    }
  }

  function buildRequest(args) {
    const query = args && args.query
    if (typeof query !== 'string' || query.trim() === '') throw new Error('query is required')
    const request = { query: query.trim(), maxResults: positiveLimit(args.maxResults, 5) }
    if (typeof args.timeRange === 'string' && args.timeRange.trim() !== '') {
      request.timeRange = args.timeRange.trim()
      request.timeParsed = parseTimeRange(request.timeRange)
      if (!request.timeParsed || (request.timeParsed.after && !isValidIsoDate(request.timeParsed.after))) {
        throw new Error('invalid timeRange: ' + request.timeRange)
      }
    }
    if (typeof args.engine === 'string' && BACKEND_IDS.indexOf(args.engine) >= 0) {
      request.engine = args.engine
    }
    return request
  }

  const searchProvider = {
    id: SEARCH_PROVIDER_ID,
    available: function () { return true },
    async search(request, signal) {
      const outcome = await cachedSearch(request, keys, options, signal)
      const capped = capSearchResult(outcome.result, request.maxResults, options.maxBodyChars)
      if (!outcome.stale) return capped
      return { ...capped, stale: true, staleAgeMs: outcome.staleAgeMs }
    },
  }

  async function retrievePage(url, signal) {
    const failures = []
    try {
      return await httpFetch(url, signal, options.maxBodyChars, options.networkPolicy, fetchDistillHtml)
    } catch (error) {
      // A policy refusal must not be retried through the CLI bridge.
      if (typeof error?.code === 'string' && error.code.startsWith('FETCH_')) throw error
      if (signal?.aborted) throw error
      failures.push('http: ' + (error && error.message ? error.message : String(error)))
    }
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
    fetch(request, signal) {
      const compute = function (deadlineSignal) {
        return withAbortTimeout(
          function (innerSignal) { return retrievePage(request.url, innerSignal) },
          fetchTimeoutMs,
          FETCH_PROVIDER_ID,
          signal,
        )
      }
      if (fetchCache === null || signal?.aborted) return compute(signal)
      const key = canonicalSourceUrl(request.url) || request.url
      return fetchCache.peak(key, function () { return compute(signal) })
    },
  }

  ctx.effect(function () {
    return ctx.web.registerSearchProvider(searchProvider)
  }, 'mulqi-websearch: search provider')

  ctx.effect(function () {
    return ctx.web.registerFetchProvider(fetchProvider)
  }, 'mulqi-websearch: fetch provider')

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
        name: 'advanced_search',
        description:
          'Search the web through Mulqi Websearch: a round-robin ring over DuckDuckGo, Bing, SearXNG, AnySearch, Exa, Tavily, Keenable, TinyFish, Firecrawl, Monid, Perplexity, DeepSeek and the modsearch bridge. Failed engines fall back automatically. Use timeRange for a specific window and engine to force one backend.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'The search query.' },
            maxResults: { type: 'number', description: 'Result count (default 5, max 10).' },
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
          const request = buildRequest(args)
          const startedAt = Date.now()
          try {
            const outcome = await cachedSearch(request, keys, options, exec.signal)
            const ms = Date.now() - startedAt
            if (outcome.stale) searchMetrics.recordSearch({ ms, stale: true })
            else searchMetrics.recordSearch({ ms, attempts: outcome.attempts })
            const result = capSearchResult(outcome.result, request.maxResults, options.maxBodyChars)
            return clean({
              ok: true,
              backend: outcome.backend,
              content: result.content,
              sources: result.sources,
              truncated: result.truncated,
              attempts: outcome.attempts,
              ...(outcome.stale ? { stale: true, staleAgeMs: outcome.staleAgeMs } : {}),
            })
          } catch (error) {
            searchMetrics.recordSearch({ ms: Date.now() - startedAt, error, attempts: error?.attempts })
            throw error
          }
        },
      })
    }, 'mulqi-websearch: advanced_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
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
            ? args.query.trim()
            : 'DeepSeek Harness'
          const wanted = args && Array.isArray(args.engines) && args.engines.length > 0
            ? args.engines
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
                results[index] = {
                  id: backend.id,
                  ok: Array.isArray(raw && raw.sources) && raw.sources.length > 0,
                  ms: Date.now() - startedAt,
                  sources: Array.isArray(raw && raw.sources) ? raw.sources.length : 0,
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
              suspicious: scheduler.isEgressSuspicious(),
              blocked,
              advice: blocked.length > 0
                ? 'blocked engines refuse this host egress (deterministic anti-bot) and stay quarantined; free-api engines or a configured API key carry the load'
                : '',
            },
          })
        },
      })
    }, 'mulqi-websearch: free_search_test')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
        name: 'platform_search',
        description:
          'Search one platform for a query: github, v2ex, bilibili, reddit, hn, stackoverflow, wikipedia or npm. Returns source URLs with titles and snippets.',
        parameters: {
          type: 'object',
          properties: {
            platform: { type: 'string', enum: PLATFORM_IDS, description: 'Platform to search.' },
            query: { type: 'string', description: 'The search query.' },
            maxResults: { type: 'number', description: 'Result count (default 5, max 10).' },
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
          if (typeof args.query !== 'string' || args.query.trim() === '') {
            throw new Error('query is required')
          }
          const limit = positiveLimit(args.maxResults, 5)
          const raw = await searchPlatform(args.platform, args.query.trim(), limit, exec.signal, options.lang)
          return clean({
            ok: true,
            platform: args.platform,
            backend: 'platform:' + args.platform,
            sources: raw.sources || [],
            truncated: raw.truncated === true,
          })
        },
      })
    }, 'mulqi-websearch: platform_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
        name: 'x_search',
        description:
          'Search X (Twitter) posts through the modsearch bridge. Returns a summary, per-post items with URLs, and an uncertainty list.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to look for on X.' },
            max_results: { type: 'number', description: 'Maximum result items (default 8).' },
          },
          required: ['query'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
        timeoutMs: TOOL_TIMEOUT_MS,
        isConcurrencySafe: function () { return true },
        async execute(args, exec) {
          if (typeof args.query !== 'string' || args.query.trim() === '') {
            throw new Error('x_search needs a non-empty query')
          }
          const limit = positiveLimit(args.max_results, 8, Infinity)
          return clean(capPage(
            await modsearchXSearch(args.query.trim(), limit, { options, keys }, exec.signal),
            options.maxBodyChars,
          ))
        },
      })
    }, 'mulqi-websearch: x_search')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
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
          return clean(capPage(
            await modsearchReadPage(args.url.trim(), args.query, { options, keys }, exec.signal),
            options.maxBodyChars,
          ))
        },
      })
    }, 'mulqi-websearch: read_page')
  })

  ctx.inject(['tools'], function (sctx) {
    sctx.effect(function () {
      return sctx.tools.register({
        name: 'search_stats',
        description:
          'Read bounded process-start diagnostics for Mulqi Websearch: search/fetch cache counters, per-engine attempts, p50/p95 latency, stale counters, and recent error codes. Read-only.',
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
          const snapshot = searchMetrics.snapshot()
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
              size: fetch.size,
              maxEntries: fetch.maxEntries,
            },
            engines: snapshot.engines,
            totals: snapshot.totals,
          })
        },
      })
    }, 'mulqi-websearch: search_stats')
  })
}

export { SEARCH_PROVIDER_ID, FETCH_PROVIDER_ID, KEY_NAMES }

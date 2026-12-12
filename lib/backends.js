/**
 * Backend adapters for Mulqi Websearch.
 *
 * Every backend is a plain descriptor:
 *   { id, label, group, time, key, timeoutMs, run(query, maxResults, ctx, signal) }
 *
 * `ctx` carries per-request context: { keys, timeParsed, timeRange, options }.
 * A backend resolves to a WebSearchResult-shaped object ({ content?, sources,
 * truncated }) or throws; the scheduler owns retries and cooldowns.
 *
 * Engine implementations are REUSED from dsh-free-search (linked, not copied)
 * so an upstream fix lands here too. The three engines that package keeps
 * private (tinyfish, firecrawl, monid) are implemented locally below with the
 * same request/response contract. modsearch is reused through its own CLI,
 * exactly as @liustack/modsearch's DSH plugin invokes it.
 */
import { spawn } from 'node:child_process'
import { parseRetryAfterMs } from './egress.js'
import { createSearxngStore, defaultSearxngStore } from './searxng-store.js'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import {
  searchBing,
  searchDdgHtml,
  searchDdgLite,
  searchAnysearch,
  searchExaMCP,
  searchExa,
  searchTavily,
  searchKeenable,
  searchPerplexity,
  searchDeepSeekOfficial,
  searchPlatform,
  parseTimeRange,
  PLATFORMS,
  SEARXNG_INSTANCES,
  approximateTimeRange,
  resolveTimeRangeDays,
  uniqueSources,
} from 'dsh-free-search'

export { parseTimeRange, searchPlatform, PLATFORMS }

/** Single source of truth for key-gated engines; lib/index.js imports this list. */
export const KEY_NAMES = [
  'TINYFISH_API_KEY',
  'FIRECRAWL_API_KEY',
  'MONID_API_KEY',
  'TAVILY_API_KEY',
  'EXA_API_KEY',
  'KEENABLE_API_KEY',
  'PERPLEXITY_API_KEY',
  'DEEPSEEK_API_KEY',
]

const requireFromPlugin = createRequire(import.meta.url)
const MAX_CHILD_CHARS = 1_000_000

/**
 * Resolve the modsearch CLI from its package manifest `bin` entry. The package
 * root export points at its DSH plugin entry, not at the CLI, so it must not be
 * used here. No hardcoded host path.
 *
 * The manifest-derived path is stable for the process lifetime (node_modules
 * does not move under a running plugin), so it is resolved once; the explicit
 * config/env path is returned as-is on every call.
 */
let cachedManifestCli
export function resolveModsearchCli(ctx) {
  const configured = ctx?.options?.modsearchCli || process.env.MODSEARCH_CLI
  if (configured) return configured
  if (cachedManifestCli) return cachedManifestCli
  try {
    const manifest = requireFromPlugin.resolve('@liustack/modsearch/package.json')
    const pkg = requireFromPlugin(manifest)
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.modsearch
    cachedManifestCli = join(dirname(manifest), bin || join('dist', 'main.js'))
    return cachedManifestCli
  } catch { /* fall through to the actionable error */ }
  throw new Error('modsearch CLI not configured: set modsearchCli or MODSEARCH_CLI')
}

const CHILD_ENV_BASE = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']
const CHILD_ENV_PROXY = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]
// These can alter module loading, dynamic linking, or TLS verification;
// never hand them to a subprocess, even if an operator lists them in
// childEnvAllowlist. DYLD_* is the macOS equivalent of LD_PRELOAD: it
// injects dylibs into the node child at load time.
const CHILD_ENV_DENY = ['NODE_OPTIONS', 'LD_PRELOAD', 'NODE_EXTRA_CA_CERTS']

/** Explicit child environment: no ambient secrets, only declared needs. */
export function buildChildEnv(ctx) {
  const env = {}
  const names = [...CHILD_ENV_BASE, ...CHILD_ENV_PROXY]
  const extra = Array.isArray(ctx?.options?.childEnvAllowlist) ? ctx.options.childEnvAllowlist : []
  for (const name of names.concat(extra)) {
    if (typeof name !== 'string') continue
    const upper = name.toUpperCase()
    if (CHILD_ENV_DENY.includes(upper) || upper.startsWith('DYLD_')) continue
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** Run one child process, collecting stdout/stderr, honoring an AbortSignal. */
function runChild(command, args, signal, timeoutMs, childEnv = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env: childEnv,
    })
    let stdout = ''
    let stderr = ''
    let truncated = false
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    const tooBig = (current, chunk) => current.length + chunk.length > MAX_CHILD_CHARS
    child.stdout.on('data', (chunk) => {
      if (truncated) return
      if (tooBig(stdout, chunk)) { truncated = true; child.kill('SIGKILL'); return }
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      if (truncated) return
      if (tooBig(stderr, chunk)) { truncated = true; child.kill('SIGKILL'); return }
      stderr += chunk
    })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, truncated }) })
  })
}

/** Keep CLI-derived error fragments from echoing credentials back into context. */
export function redactSecrets(text, values = []) {
  let out = String(text)
  const secrets = []
  for (const name of KEY_NAMES) {
    if (process.env[name]) secrets.push(process.env[name])
  }
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) secrets.push(value)
  }
  for (const secret of new Set(secrets)) out = out.split(secret).join('[redacted]')
  return out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
}

/** Actionable failure for a child that was killed for output size or exited badly. */
function childFailure(child, label, secrets) {
  if (child.truncated) throw new Error(`${label} output exceeded ${MAX_CHILD_CHARS} chars`)
  if (child.code !== 0) {
    throw new Error(`${label} exit ${child.code}: ${redactSecrets((child.stderr || child.stdout).trim().slice(0, 300), secrets)}`)
  }
}

/** Parse a CLI envelope with an actionable error instead of a raw SyntaxError. */
function parseCliJson(stdout, label, secrets) {
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(`${label} produced no JSON: ${redactSecrets(stdout.trim().slice(0, 200), secrets)}`)
  }
}

/* ------------------------------------------------------------------ */
/* Engines whose implementations dsh-free-search keeps private         */
/* ------------------------------------------------------------------ */

/** TinyFish Search API: GET https://api.search.tinyfish.ai (x-api-key). */
async function tinyfishSearch(query, maxResults, apiKey, signal) {
  if (!apiKey) throw new Error('TinyFish requires TINYFISH_API_KEY')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort)
  let response
  try {
    response = await fetch(`https://api.search.tinyfish.ai?query=${encodeURIComponent(query)}`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'x-api-key': apiKey,
        'user-agent': 'mulqi-websearch/1.0',
      },
      signal: controller.signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`TinyFish request failed: ${error?.message ?? String(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      detail = body?.error?.message ?? body?.message ?? ''
    } catch { /* body was not JSON */ }
    throw apiError('TinyFish', response, detail)
  }
  const data = await response.json()
  const results = Array.isArray(data?.results) ? data.results : []
  return {
    sources: results
      .filter((item) => item && item.url)
      .slice(0, maxResults ?? 10)
      .map((item) => ({
        url: String(item.url),
        ...(item.title ? { title: String(item.title) } : {}),
        ...(item.snippet ? { snippet: String(item.snippet).slice(0, 300) } : {}),
        ...(item.date ? { publishedAt: String(item.date) } : {}),
      })),
    truncated: false,
  }
}

/** Firecrawl Search API: POST https://api.firecrawl.dev/v1/search (Bearer). */
async function firecrawlSearch(query, maxResults, apiKey, signal) {
  if (!apiKey) throw new Error('Firecrawl requires FIRECRAWL_API_KEY')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort)
  let response
  try {
    response = await fetch('https://api.firecrawl.dev/v1/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, limit: Math.min(Math.max(maxResults ?? 5, 1), 10) }),
      signal: controller.signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`Firecrawl request failed: ${error?.message ?? String(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      detail = body?.error ?? body?.message ?? ''
    } catch { /* body was not JSON */ }
    throw apiError('Firecrawl', response, detail)
  }
  const data = await response.json()
  if (data?.success === false) throw new Error(`Firecrawl API error: ${data.error ?? 'unknown'}`)
  const results = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.data?.web) ? data.data.web : [])
  return {
    sources: results
      .filter((item) => item && item.url)
      .map((item) => ({
        url: String(item.url),
        ...(item.title ? { title: String(item.title) } : {}),
        ...(item.description ? { snippet: String(item.description).slice(0, 300) } : {}),
      })),
    truncated: false,
  }
}

/** MONID gateway: POST https://api.monid.ai/v1/run -> Octen /search. */
async function monidSearch(query, maxResults, apiKey, signal) {
  if (!apiKey) throw new Error('Monid requires MONID_API_KEY')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort)
  let response
  try {
    response = await fetch('https://api.monid.ai/v1/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        provider: 'octen',
        endpoint: '/search',
        input: { body: { query, count: Math.min(Math.max(maxResults ?? 5, 1), 10) } },
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new Error(`Monid request failed: ${error?.message ?? String(error)}`)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      detail = body?.error?.message ?? body?.message ?? ''
    } catch { /* body was not JSON */ }
    throw apiError('Monid', response, detail)
  }
  const data = await response.json()
  if (data?.status && data.status !== 'COMPLETED') {
    throw new Error(`Monid run status ${data.status}${data.error?.message ? `: ${data.error.message}` : ''}`)
  }
  const results = Array.isArray(data?.output?.data?.results) ? data.output.data.results : []
  return {
    sources: results
      .filter((item) => item && item.url)
      .map((item) => ({
        url: String(item.url),
        ...(item.title ? { title: String(item.title) } : {}),
        ...(item.highlight ? { snippet: String(item.highlight).slice(0, 300) } : {}),
      })),
    truncated: false,
  }
}

/* ------------------------------------------------------------------ */
/* CLI bridge engines                                                  */
/* ------------------------------------------------------------------ */

/** modsearch CLI search (`--source web`). Returns normalized sources. */
async function modsearchSearch(query, maxResults, ctx, signal) {
  const cli = resolveModsearchCli(ctx)
  if (!existsSync(cli)) throw new Error(`modsearch CLI not found at ${cli}`)
  const args = ['-q', query, '--source', 'web', '--timeout', '40000', '--deadline', '55000']
  if (typeof maxResults === 'number' && maxResults > 0) args.push('--max-results', String(Math.floor(maxResults)))
  const secrets = Object.values(ctx?.keys ?? {})
  const child = await runChild(process.execPath, [cli, ...args], signal, 70_000, buildChildEnv(ctx))
  childFailure(child, 'modsearch', secrets)
  const parsed = parseCliJson(child.stdout, 'modsearch', secrets)
  const entry = Array.isArray(parsed?.results) ? parsed.results[0] : undefined
  if (!entry || typeof entry.summary !== 'string') throw new Error('modsearch envelope without a usable entry')
  if (entry.status === 'unavailable') {
    const trail = (Array.isArray(entry.attempts) ? entry.attempts : [])
      .map((attempt) => `${attempt.engine}: ${attempt.error ?? 'skipped'}`)
      .join('; ')
    throw new Error(`modsearch could not reach the web${trail ? ` (${redactSecrets(trail.slice(0, 300), secrets)})` : ''}`)
  }
  const sources = (Array.isArray(entry.items) ? entry.items : [])
    .filter((item) => item && typeof item.url === 'string')
    .map((item) => ({
      url: item.url,
      ...(item.title ? { title: String(item.title) } : {}),
      ...(item.snippet ? { snippet: String(item.snippet).slice(0, 400) } : {}),
      ...(item.published_at ? { publishedAt: String(item.published_at) } : {}),
    }))
  if (sources.length === 0) throw new Error('modsearch returned no sources')
  return { content: entry.summary, sources, truncated: false }
}

/** modsearch CLI page read (`-u <url>`), used as the fetch fallback. */
export async function modsearchReadPage(url, query, ctx, signal) {
  const cli = resolveModsearchCli(ctx)
  if (!existsSync(cli)) throw new Error(`modsearch CLI not found at ${cli}`)
  const args = ['-u', url, '--timeout', '40000', '--deadline', '55000']
  if (typeof query === 'string' && query.trim() !== '') args.push('-q', query)
  const secrets = Object.values(ctx?.keys ?? {})
  const child = await runChild(process.execPath, [cli, ...args], signal, 70_000, buildChildEnv(ctx))
  childFailure(child, 'modsearch read', secrets)
  const parsed = parseCliJson(child.stdout, 'modsearch read', secrets)
  const entry = Array.isArray(parsed?.results) ? parsed.results[0] : undefined
  if (!entry) throw new Error('modsearch read returned an empty envelope')
  return {
    summary: String(entry.summary ?? ''),
    content: String(entry.content ?? ''),
    links: Array.isArray(entry.links) ? entry.links : [],
    uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
    warnings: Array.isArray(entry.warnings) ? entry.warnings : [],
  }
}

/** modsearch CLI X/Twitter search (`--source x`). */
export async function modsearchXSearch(query, maxResults, ctx, signal) {
  const cli = resolveModsearchCli(ctx)
  if (!existsSync(cli)) throw new Error(`modsearch CLI not found at ${cli}`)
  const args = ['-q', query, '--source', 'x', '--timeout', '40000', '--deadline', '55000']
  if (typeof maxResults === 'number' && maxResults > 0) args.push('--max-results', String(Math.floor(maxResults)))
  const secrets = Object.values(ctx?.keys ?? {})
  const child = await runChild(process.execPath, [cli, ...args], signal, 70_000, buildChildEnv(ctx))
  childFailure(child, 'modsearch x', secrets)
  const parsed = parseCliJson(child.stdout, 'modsearch x', secrets)
  const entry = Array.isArray(parsed?.results) ? parsed.results[0] : undefined
  if (!entry || typeof entry.summary !== 'string') throw new Error('modsearch x envelope without a usable entry')
  return {
    summary: entry.summary,
    items: (Array.isArray(entry.items) ? entry.items : []).filter((item) => item && typeof item.url === 'string'),
    uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
    status: entry.status === 'degraded' ? 'degraded' : 'ok',
  }
}

/**
 * Error for a refused HTTP response, carrying the server's own `Retry-After`.
 *
 * Without it a quota API that says "retry in 60" sits out the full anti-bot
 * quarantine (30 minutes), and one that says "3600" is hammered long before
 * it will answer. The scheduler reads `retryAfterMs` and clamps it.
 */
function apiError(label, response, detail) {
  const error = new Error(`${label} API error (HTTP ${response.status})${detail ? `: ${detail}` : ''}`)
  error.retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
  return error
}

/* ------------------------------------------------------------------ */
/* SearXNG: bounded instance walk with dead-instance memory            */
/* ------------------------------------------------------------------ */

/**
 * Public SearXNG instances increasingly refuse the JSON API: they answer 403
 * or 429, or return 200 with an anti-bot HTML page ("Verifying your browser...",
 * "Making sure you're not a bot!", "Security check"). None of those carry
 * results, and walking six of them at the upstream 8s timeout spends ~48s of
 * the ring's time on one dead engine before the scheduler can cool it down.
 *
 * This walker bounds the whole attempt, recognises the anti-bot bodies, and
 * remembers an instance that refused so later calls skip it for a while.
 */
const SEARXNG_INSTANCE_TIMEOUT_MS = 6_000
const SEARXNG_TOTAL_BUDGET_MS = 12_000
const SEARXNG_CONCURRENCY = 4
const SEARXNG_DEAD_MS = 10 * 60_000
// An instance's own Retry-After wins over the fixed window, inside sane bounds.
const SEARXNG_DEAD_MIN_MS = 30_000
const SEARXNG_DEAD_MAX_MS = 60 * 60_000
// Public instances are third-party: a hostile or broken one must not be able
// to stream an unbounded JSON body into process memory.
const SEARXNG_MAX_BODY_CHARS = 256_000

/** Read at most `limit` characters from a response body, cancelling the rest. */
async function readCappedBody(response, limit) {
  const stream = response.body
  if (!stream || typeof stream.getReader !== 'function') {
    return (await response.text()).slice(0, limit)
  }
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    text += decoder.decode(part.value, { stream: true })
    if (text.length > limit) {
      await reader.cancel().catch(function () {})
      return text.slice(0, limit)
    }
  }
  return text + decoder.decode()
}
const SEARXNG_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

/** Time-window values the SearXNG JSON API accepts. */
const SEARXNG_TIME = { day: 'day', week: 'week', month: 'month', year: 'year' }

/** Library default; every apply() installs its own store in `options`. */
const searxngDead = defaultSearxngStore

/** Instances currently on a dead cooldown, for diagnostics. Never the query. */
export function searxngDeadSnapshot(now = Date.now()) {
  return searxngDead.snapshot(now)
}

/** Forget every dead-instance cooldown (diagnostics and test isolation). */
export function resetSearxngDead() {
  searxngDead.reset()
}

const SEARXNG_ANTI_BOT =
  /captcha|just a moment|checking your browser|verifying your browser|making sure you.{0,3}re not a bot|security check|not a bot/i

/**
 * Classify one SearXNG response. Pure, so every shape that actually occurs in
 * the wild -- JSON results, JSON with zero results, 403/429, anti-bot HTML,
 * plain HTML with the JSON API disabled -- is testable without a network.
 *
 * `dead` means "do not retry this instance for a while": it refused the API
 * outright rather than merely having nothing for this query.
 */
export function classifySearxngResponse(status, contentType, body) {
  if (status === 403 || status === 429) {
    return { ok: false, dead: true, reason: 'HTTP ' + status }
  }
  if (status < 200 || status >= 300) {
    return { ok: false, dead: false, reason: 'HTTP ' + status }
  }
  const text = typeof body === 'string' ? body : ''
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (parsed && Array.isArray(parsed.results)) {
    const sources = parsed.results
      .filter((entry) => entry && typeof entry.url === 'string' && entry.url.length > 0)
      .map((entry) => ({
        url: entry.url,
        ...(entry.title ? { title: String(entry.title) } : {}),
        ...(entry.content ? { snippet: String(entry.content) } : {}),
      }))
    if (sources.length === 0) return { ok: false, dead: false, sources, reason: '0 results' }
    return { ok: true, dead: false, sources, reason: 'ok' }
  }
  if (SEARXNG_ANTI_BOT.test(text)) {
    return { ok: false, dead: true, reason: 'anti-bot page' }
  }
  return {
    ok: false,
    dead: false,
    reason: 'JSON API disabled (got ' + (contentType || 'unknown') + ')',
  }
}

async function fetchSearxngInstance(base, query, timeRange, signal, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, timeoutMs)
  const onAbort = function () { controller.abort() }
  signal?.addEventListener('abort', onAbort)
  try {
    const params = new URLSearchParams({ q: query, format: 'json' })
    if (timeRange) params.set('time_range', timeRange)
    const response = await fetch(base + '/search?' + params.toString(), {
      headers: { 'user-agent': SEARXNG_UA, accept: 'application/json' },
      signal: controller.signal,
    })
    const body = await readCappedBody(response, SEARXNG_MAX_BODY_CHARS)
    const outcome = classifySearxngResponse(response.status, response.headers.get('content-type'), body)
    // An instance that names its own retry time comes back on that schedule
    // instead of the fixed dead window; a recovered one is then discovered
    // exactly when it said it would be.
    if (!outcome.ok) outcome.retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
    return outcome
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Probe one phase of SearXNG instances with bounded concurrency. Outcomes keep
 * the instance order so error reports stay deterministic. The first success
 * cancels in-flight requests; losers still record dead cooldowns from their own
 * responses. The shared `startedAt` preserves the whole-walk budget across
 * phases.
 */
async function probeSearxngPhase(instances, query, timeRange, startedAt, signal, errors, store) {
  const outcomes = new Array(instances.length)
  const phase = new AbortController()
  const onAbort = function () { phase.abort() }
  if (signal?.aborted) phase.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  let next = 0
  let winner = -1
  async function worker() {
    while (next < instances.length && winner < 0 && !phase.signal.aborted) {
      const index = next++
      const remaining = SEARXNG_TOTAL_BUDGET_MS - (Date.now() - startedAt)
      if (remaining <= 0) {
        outcomes[index] = { ok: false, reason: 'instance budget exhausted' }
        continue
      }
      try {
        outcomes[index] = await fetchSearxngInstance(
          instances[index], query, timeRange, phase.signal,
          Math.min(SEARXNG_INSTANCE_TIMEOUT_MS, remaining),
        )
      } catch (error) {
        if (signal?.aborted) throw error
        outcomes[index] = {
          ok: false,
          reason: phase.signal.aborted
            ? 'cancelled by another instance'
            : (error && error.message ? error.message : String(error)),
        }
        continue
      }
      if (outcomes[index].ok && winner < 0) {
        winner = index
        phase.abort()
      }
    }
  }
  try {
    await Promise.all(
      Array.from({ length: Math.min(SEARXNG_CONCURRENCY, instances.length) }, worker),
    )
  } finally {
    phase.abort()
    signal?.removeEventListener('abort', onAbort)
  }
  if (signal?.aborted) {
    const error = new Error('searxng aborted')
    error.code = 'MULQI_ABORTED'
    throw error
  }
  for (let i = 0; i < instances.length; i += 1) {
    const outcome = outcomes[i]
    if (!outcome) {
      errors.push(instances[i] + ': not probed')
      continue
    }
    if (!outcome.ok && outcome.dead) {
      const delay = outcome.retryAfterMs > 0
        ? Math.min(Math.max(outcome.retryAfterMs, SEARXNG_DEAD_MIN_MS), SEARXNG_DEAD_MAX_MS)
        : SEARXNG_DEAD_MS
      store.markDead(instances[i], Date.now() + delay)
    }
    if (!outcome.ok) errors.push(instances[i] + ': ' + outcome.reason)
  }
  return winner < 0 ? undefined : { base: instances[winner], outcome: outcomes[winner] }
}
/**
 * Walk the SearXNG instances inside one wall-clock budget. Instances on
 * dead-cooldown are tried only as a last resort, so a recovered instance is
 * still discovered without paying for it on every call.
 */
export async function searxngSearch(query, maxResults, ctx, signal) {
  // Every apply() owns a store, so two plugin instances in one process never
  // share which third-party SearXNG instances are quiet. Library use keeps the
  // module default.
  const store = ctx?.options?.searxngStore ?? searxngDead
  const configured = ctx.options.searxngInstances
  const instances = Array.isArray(configured) && configured.length > 0 ? configured : SEARXNG_INSTANCES
  if (instances.length === 0) throw new Error('searxng: no instances configured')
  // Operator-supplied instance bases go straight to fetch() without the
  // model-URL policy; reject anything that is not a string http(s) URL up
  // front so a misconfiguration fails with an actionable message, not an
  // opaque fetch rejection.
  for (const base of instances) {
    let parsed
    try {
      parsed = new URL(base)
    } catch {
      throw new Error('searxng: invalid instance URL: ' + String(base))
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('searxng: instance must be an http(s) URL: ' + String(base))
    }
  }

  let timeRange
  if (ctx.timeParsed) {
    const days = resolveTimeRangeDays(ctx.timeParsed) ?? 7
    timeRange = SEARXNG_TIME[approximateTimeRange(days)]
  }

  const now = Date.now()
  const live = instances.filter((base) => store.until(base, now) <= now)
  const cooling = instances.filter((base) => store.until(base, now) > now)

  const startedAt = Date.now()
  const errors = []
  for (const group of [live, cooling]) {
    if (group.length === 0) continue
    const hit = await probeSearxngPhase(group, query, timeRange, startedAt, signal, errors, store)
    if (hit) {
      store.clear(hit.base)
      return { sources: uniqueSources(hit.outcome.sources, maxResults ?? 10), truncated: false }
    }
  }
  throw new Error('all SearXNG instances failed: ' + errors.join('; '))
}

/* ------------------------------------------------------------------ */
/* The round-robin ring                                                */
/* ------------------------------------------------------------------ */

/**
 * Keyless, fast engines first; key-gated ones next; the subprocess bridge
 * last. `time: true` means the engine honors a time window natively.
 */
export const BACKENDS = [
  {
    id: 'ddg', label: 'DuckDuckGo HTML', group: 'free', tier: 'scraper', time: true, timeoutMs: 15_000,
    run: (q, n, ctx, signal) => searchDdgHtml(q, n, {
      region: ctx.options.region,
      safeSearch: ctx.options.safeSearch,
      timeRange: ctx.timeParsed,
      lang: ctx.options.lang,
    }, signal),
  },
  {
    id: 'ddg-lite', label: 'DuckDuckGo Lite', group: 'free', tier: 'scraper', time: true, timeoutMs: 15_000,
    run: (q, n, ctx, signal) => searchDdgLite(q, n, {
      safeSearch: ctx.options.safeSearch,
      timeRange: ctx.timeParsed,
    }, signal),
  },
  {
    id: 'bing', label: 'Bing', group: 'free', tier: 'scraper', time: true, timeoutMs: 15_000,
    run: (q, n, ctx, signal) => searchBing(q, n, {
      bingMarket: ctx.options.bingMarket,
      safeSearch: ctx.options.safeSearch,
      timeRange: ctx.timeParsed,
      lang: ctx.options.lang,
    }, signal),
  },
  {
    id: 'searxng', label: 'SearXNG (public instances, often anti-bot)', group: 'free', tier: 'scraper', time: true, timeoutMs: 20_000,
    run: (q, n, ctx, signal) => searxngSearch(q, n, ctx, signal),
  },
  {
    id: 'anysearch', label: 'AnySearch', group: 'free', tier: 'free-api', time: false, timeoutMs: 15_000,
    run: (q, n, ctx, signal) => searchAnysearch(q, n, signal),
  },
  {
    id: 'exa-mcp', label: 'Exa (anonymous MCP)', group: 'free', tier: 'free-api', time: false, timeoutMs: 25_000,
    run: (q, n, ctx, signal) => searchExaMCP(q, n, signal),
  },
  {
    id: 'keenable', label: 'Keenable (keyless MCP / REST)', group: 'keyless-or-key', tier: 'free-api', time: true, timeoutMs: 30_000,
    run: (q, n, ctx, signal) => searchKeenable(q, n, ctx.keys.KEENABLE_API_KEY, ctx.timeParsed, signal),
  },
  {
    id: 'tavily', label: 'Tavily', group: 'paid', tier: 'paid', time: true, key: 'TAVILY_API_KEY', timeoutMs: 25_000,
    run: (q, n, ctx, signal) => searchTavily(q, n, ctx.keys.TAVILY_API_KEY, ctx.timeParsed, signal),
  },
  {
    id: 'exa', label: 'Exa', group: 'paid', tier: 'paid', time: true, key: 'EXA_API_KEY', timeoutMs: 25_000,
    run: (q, n, ctx, signal) => searchExa(q, n, ctx.keys.EXA_API_KEY, ctx.timeParsed, signal),
  },
  {
    id: 'tinyfish', label: 'TinyFish', group: 'paid', tier: 'paid', time: false, key: 'TINYFISH_API_KEY', timeoutMs: 20_000,
    run: (q, n, ctx, signal) => tinyfishSearch(q, n, ctx.keys.TINYFISH_API_KEY, signal),
  },
  {
    id: 'firecrawl', label: 'Firecrawl', group: 'paid', tier: 'paid', time: false, key: 'FIRECRAWL_API_KEY', timeoutMs: 25_000,
    run: (q, n, ctx, signal) => firecrawlSearch(q, n, ctx.keys.FIRECRAWL_API_KEY, signal),
  },
  {
    id: 'monid', label: 'Monid (Octen /search)', group: 'paid', tier: 'paid', time: false, key: 'MONID_API_KEY', timeoutMs: 35_000,
    run: (q, n, ctx, signal) => monidSearch(q, n, ctx.keys.MONID_API_KEY, signal),
  },
  {
    id: 'perplexity', label: 'Perplexity', group: 'paid', tier: 'paid', time: false, key: 'PERPLEXITY_API_KEY', timeoutMs: 40_000,
    run: (q, n, ctx, signal) => searchPerplexity(q, n, ctx.keys.PERPLEXITY_API_KEY, signal),
  },
  {
    id: 'deepseek-official', label: 'DeepSeek official search', group: 'paid', tier: 'paid', time: false, key: 'DEEPSEEK_API_KEY', timeoutMs: 25_000,
    run: (q, n, ctx, signal) => searchDeepSeekOfficial(q, n, ctx.keys.DEEPSEEK_API_KEY, signal),
  },
  {
    id: 'modsearch', label: 'modsearch CLI', group: 'bridge', tier: 'bridge', time: false, timeoutMs: 75_000,
    run: (q, n, ctx, signal) => modsearchSearch(q, n, ctx, signal),
  },
]

export const BACKEND_IDS = BACKENDS.map((backend) => backend.id)

/** Known tracking parameters that are safe to ignore for source dedupe. */
const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
])

/**
 * Conservative canonical form for dedupe only. It lowercases host, removes
 * default ports, fragments, and known tracking params. It does NOT lowercase
 * the path, sort query params, or remove trailing slashes.
 */
export function canonicalSourceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return ''
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return rawUrl
  }
  const protocol = parsed.protocol
  if (protocol !== 'http:' && protocol !== 'https:') return rawUrl
  // Every component write re-serializes the whole URL, so touch only the parts
  // this canonical form actually changes.
  if (parsed.hash !== '') parsed.hash = ''
  const port = parsed.port
  if ((protocol === 'http:' && port === '80') || (protocol === 'https:' && port === '443')) parsed.port = ''
  // Filter on a detached URLSearchParams: deleting from the URL's live list
  // re-serializes the URL once per removed parameter.
  if (parsed.search !== '') {
    const params = new URLSearchParams(parsed.search)
    let changed = false
    for (const name of [...params.keys()]) {
      if (TRACKING_PARAMS.has(name.toLowerCase())) {
        params.delete(name)
        changed = true
      }
    }
    if (changed) parsed.search = params.toString()
  }
  return parsed.toString()
}

/** Effective host for later domain-diversity work: lowercase, no www, no port. */
export function effectiveHost(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return ''
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  let host = parsed.hostname.toLowerCase()
  if (host.startsWith('www.')) host = host.slice(4)
  return host
}

/** Normalize any backend payload to the seam's WebSearchResult shape. */
export function normalizeResult(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('backend returned no result')
  const seenCanonical = new Set()
  const sources = []
  const input = Array.isArray(raw.sources) ? raw.sources : []
  for (const source of input) {
    if (!source || typeof source.url !== 'string' || source.url.length === 0) continue
    const canonical = canonicalSourceUrl(source.url)
    if (seenCanonical.has(canonical)) continue
    seenCanonical.add(canonical)
    const normalized = { url: source.url }
    if (source.title) normalized.title = String(source.title)
    if (source.snippet) normalized.snippet = String(source.snippet)
    if (source.publishedAt) normalized.publishedAt = String(source.publishedAt)
    sources.push(normalized)
  }
  const result = {}
  if (typeof raw.content === 'string' && raw.content.trim() !== '') result.content = raw.content
  result.sources = sources
  result.truncated = raw.truncated === true
  return result
}

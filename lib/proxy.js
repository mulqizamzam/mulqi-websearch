/**
 * Optional operator-supplied egress proxies for the plugin's HTTP traffic.
 *
 * Motivation: on datacenter IPs the scraper engines (DuckDuckGo, Bing,
 * public SearXNG) answer with deterministic anti-bot refusals, so the ring
 * only has quota engines left. An operator-supplied residential-exit
 * proxy — Cloudflare WARP's warp-proxy on 127.0.0.1:40000 is the common
 * case — restores the blocked capacity.
 *
 * Semantics (enabled only when `config.proxies` is non-empty):
 * - Every plugin-issued HTTP call (search engines, the mulqi-fetch
 *   provider, SearXNG instances) is routed through the proxies in
 *   round-robin order, via undici's ProxyAgent. The URL-level SSRF guard
 *   in net-policy.js still applies; the proxy addresses themselves are
 *   operator configuration and are not subject to it.
 * - The global fetch dispatcher is swapped only while the plugin is
 *   loaded and restored on disposal; no proxy configured = no side
 *   effect, byte-identical behavior to before.
 * - The modsearch CLI child process is NOT routed (it is a separate
 *   process; point it at a proxy via its own HTTP(S)_PROXY environment
 *   if needed).
 */
import { createRequire } from 'node:module'
import { inEgressScope } from './egress-scope.js'
import { appendFileSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const EGRESS_LOG_MAX_BYTES = 1_048_576

/**
 * Append one line about a process-wide dispatcher swap to
 * `$DSH_HOME/logs/mulqi-egress.log` (default `~/.dsh/logs/`). Logging is
 * best-effort: a read-only home must never break egress wiring.
 * @param event - `swap-in` or `swap-out`.
 * @param detail - proxies (or the reason) the swap carries.
 */
export function egressLog(event, detail) {
  try {
    const base = process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh')
    const dir = join(base, 'logs')
    const file = join(dir, 'mulqi-egress.log')
    mkdirSync(dir, { recursive: true })
    try {
      if (statSync(file).size > EGRESS_LOG_MAX_BYTES) renameSync(file, file + '.1')
    } catch { /* first write */ }
    appendFileSync(file, `${new Date().toISOString()} pid=${process.pid} ${event} ${String(detail).slice(0, 300)}\n`)
  } catch { /* diagnostics must never fail a load */ }
}

/**
 * True when an HTTP hostname names this machine's loopback interface.
 *
 * Covers every form undici can hand to `dispatch()`: `localhost` (and its
 * subdomains), IPv4 literals in 127/8, the unspecified `0.0.0.0`, IPv6
 * `::1` in compressed or expanded form, and IPv4-mapped IPv6 addresses
 * (`::ffff:7f00:1`, `::ffff:127.0.0.1`) that reach the same interface. The
 * mapped form matters: WHATWG URL normalizes `::ffff:127.0.0.1` to
 * `::ffff:7f00:1`, so only a hex-aware check sees it.
 * @param hostname - Host without port, brackets optional.
 */
export function isLoopbackHostname(hostname) {
  if (typeof hostname !== 'string' || hostname === '') return false
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '0.0.0.0' || /^127\./.test(host)) return true
  if (host === '::1' || /^(?:0{1,4}:){7}0{0,3}1$/.test(host)) return true
  const mapped = /^::ffff:([0-9a-f.]+|([0-9a-f]{1,4}):[0-9a-f]{1,4})$/.exec(host)
  if (mapped === null) return false
  const tail = mapped[1]
  if (/^127\./.test(tail)) return true
  return /^7f[0-9a-f]{2}:/i.test(tail)
}

/** Validate and normalize `config.proxies`; throws an actionable error. */
export function normalizeProxyUrls(proxies) {
  const out = []
  for (const value of proxies) {
    const url = typeof value === 'string' ? value.trim() : ''
    if (url === '') throw new Error('config.proxies: entries must be non-empty http(s) proxy URLs')
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('config.proxies: not a URL: ' + String(value).slice(0, 120))
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('config.proxies: unsupported scheme ' + parsed.protocol + ' for ' + url)
    }
    out.push(parsed.toString())
  }
  return out
}

/**
 * Safe label for a proxy URL: scheme, host and port only. Credentials in
 * `http://user:pass@host` must never reach a log line or a tool result.
 * @param url - Normalized proxy URL.
 */
export function describeProxyUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol + '//' + parsed.hostname + (parsed.port === '' ? '' : ':' + parsed.port)
  } catch {
    return 'proxy'
  }
}

/**
 * Build the round-robin proxy dispatcher. `undici` is required lazily so
 * the proxy-free path never pays for it; when it is missing and a proxy
 * IS configured the plugin load fails with an actionable error.
 */
/**
 * Failures that mean "this proxy endpoint is not reachable right now", as
 * opposed to a target-side error that a different proxy would repeat.
 * Abort errors are excluded: a caller abort or the request guard must never
 * take a healthy member out of rotation.
 */
const PROXY_DOWN_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
])

/**
 * True when an error means the proxy endpoint itself was unreachable (or the
 * tunnel could not be opened), as opposed to a target-side answer.
 * @param error - Error from a proxied request.
 */
export function isProxyFailure(error) {
  return proxyFailureCode(error) !== null
}

/** How long a member stays out of rotation after a connect-level failure. */
const PROXY_DOWN_COOLDOWN_MS = 30_000

/**
 * Classify a failure as "this proxy endpoint is unreachable", or return null.
 *
 * undici can surface the connect error directly or wrapped as `TypeError:
 * fetch failed` with the socket error on `cause`, so the chain is walked.
 * An abort anywhere in the chain wins: a caller abort is not a dead proxy.
 */
function proxyFailureCode(error) {
  let current = error
  for (let depth = 0; current !== null && current !== undefined && depth < 4; depth += 1) {
    const name = typeof current.name === 'string' ? current.name : ''
    if (name === 'AbortError') return null
    if (name === 'ConnectTimeoutError') return 'UND_ERR_CONNECT_TIMEOUT'
    const code = typeof current.code === 'string' ? current.code : ''
    if (PROXY_DOWN_CODES.has(code)) return code
    current = current.cause
  }
  return null
}

/**
 * Forward every handler callback to the real handler, tapping `onError`.
 *
 * undici hands the dispatcher its own handler object and calls the callbacks
 * with `this` set to whatever the dispatcher passed. Each inherited method is
 * therefore bound to the original handler: internal state still lives on the
 * object undici built, and only the error is observed.
 */
function tapHandler(handler, onError) {
  const tap = Object.create(null)
  for (let source = handler; source !== null && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
    for (const key of Object.getOwnPropertyNames(source)) {
      if (key === 'constructor' || key in tap) continue
      const value = handler[key]
      if (typeof value === 'function') tap[key] = value.bind(handler)
    }
  }
  // Two handler interfaces exist in the wild: `request()` callbacks use
  // onError, while Node's global fetch uses onResponseError. Both are tapped,
  // once per request, and each still forwards to the handler undici built.
  let reported = false
  const tapError = function (name) {
    // Signatures differ: `onError(err)` but fetch's `onResponseError(controller, err)`.
    // Forward the original argument list untouched and read the error from the
    // last position, so neither interface is broken by observation.
    return function (...args) {
      const error = args.length > 0 ? args[args.length - 1] : undefined
      if (!reported) {
        reported = true
        try { onError(error) } catch { /* diagnostics never break a request */ }
      }
      const original = handler[name]
      if (typeof original === 'function') return original.apply(handler, args)
      return undefined
    }
  }
  tap.onError = tapError('onError')
  tap.onResponseError = tapError('onResponseError')
  return tap
}

/**
 * Build the round-robin proxy dispatcher. `undici` is required lazily so
 * the proxy-free path never pays for it; when it is missing and a proxy
 * IS configured the plugin load fails with an actionable error.
 *
 * @param proxies - Proxy URLs, tried round-robin.
 * @param options - `now` and `cooldownMs` are injectable for tests.
 */
export function createProxyDispatcher(proxies, options = {}) {
  const normalized = normalizeProxyUrls(proxies)
  const requireModule = createRequire(import.meta.url)
  let undici
  try {
    undici = requireModule('undici')
  } catch (error) {
    throw new Error('proxy support requires the undici package: ' + (error?.message ?? error))
  }
  const now = typeof options.now === 'function' ? options.now : Date.now
  const cooldownMs = Number.isInteger(options.cooldownMs) && options.cooldownMs >= 0
    ? options.cooldownMs
    : PROXY_DOWN_COOLDOWN_MS
  const agents = normalized.map((uri) => ({ uri: uri, agent: new undici.ProxyAgent(uri), downUntil: 0, lastError: '' }))
  let next = 0

  /**
   * Next member to use: the first healthy one from the cursor, and — when
   * every member is cooling down — the cursor member anyway. A pool is a
   * capacity optimization, never a gate that can refuse all traffic.
   */
  function pickIndex() {
    const at = now()
    for (let offset = 0; offset < agents.length; offset += 1) {
      const index = (next + offset) % agents.length
      if (agents[index].downUntil <= at) {
        next = index + 1
        return index
      }
    }
    const index = next % agents.length
    next = index + 1
    return index
  }

  function reportError(entry, error) {
    const code = proxyFailureCode(error)
    if (code === null) return
    entry.downUntil = now() + cooldownMs
    entry.lastError = code
    egressLog('proxy-down', describeProxyUrl(entry.uri) + ' ' + entry.lastError + ' retry-in=' + cooldownMs + 'ms')
  }
  // The dispatcher this proxy replaces. Loopback traffic must never tunnel:
  // DSH's own control plane (LLM gateway on 127.0.0.1, MCP bridges, local
  // services) lives on the loopback address, and an egress proxy that stalls
  // or dies under it turns every local call into an instant connection error
  // while the target itself stays healthy. Observed 2026-12-12: a WARP swap
  // routed llm-pi-ai -> 127.0.0.1:20127 through the tunnel and every model
  // request failed with "Connection error." until the process restarted.
  let previous = undici.getGlobalDispatcher()
  let loopbackFallback = null
  const hostOf = (request) => {
    try { return new URL(request.origin).hostname } catch { /* not a URL origin */ }
    const host = request?.headers?.host
    if (typeof host === 'string') return host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    return ''
  }
  const dispatcher = {
    dispatch(request, handler) {
      // Only the plugin's own async work is captured. Everything else (DSH's
      // gateway, other plugins' tools, anything the operator runs in-process)
      // keeps the dispatcher that was installed before this one.
      if (!inEgressScope()) return previous.dispatch(request, handler)
      const hostname = hostOf(request)
      if (isLoopbackHostname(hostname)) {
        // Never hand loopback to a proxy — and never to ourselves.
        if (previous !== dispatcher) return previous.dispatch(request, handler)
        if (loopbackFallback === null) loopbackFallback = new undici.Agent()
        return loopbackFallback.dispatch(request, handler)
      }
      const index = pickIndex()
      const entry = agents[index]
      return entry.agent.dispatch(request, tapHandler(handler, function (error) {
        reportError(entry, error)
      }))
    },
  }
  return {
    proxies: normalized,
    /** Swap the global dispatcher in; returns the restore function. */
    activate() {
      // Re-activation must not capture our own dispatcher as "previous": the
      // restore would then re-install this proxy after it was disposed, and
      // every later request would fail against closed pools.
      const current = undici.getGlobalDispatcher()
      if (current !== dispatcher) previous = current
      undici.setGlobalDispatcher(dispatcher)
      // The swap is process-wide, so an incident that looks like "the provider
      // stopped answering" leaves no trace anywhere else: the provider is
      // healthy and the proxy in front of it is not. One line per swap makes
      // that visible after the fact (see DSH-EGRESS-NOTES.md).
      egressLog('swap-in', normalized.join(','))
      return () => {
        if (undici.getGlobalDispatcher() === dispatcher) undici.setGlobalDispatcher(previous)
        egressLog('swap-out', normalized.join(','))
      }
    },
    /**
     * Current pool health: which members are in cooldown and for how long.
     * Read-only; safe to call from a diagnostics tool.
     */
    poolState() {
      const at = now()
      return agents.map(function (entry) {
        return {
          proxy: describeProxyUrl(entry.uri),
          down: entry.downUntil > at,
          retryInMs: Math.max(0, entry.downUntil - at),
          lastError: entry.lastError,
        }
      })
    },
    /** Close the pools and any lingering connections. */
    dispose() {
      for (const entry of agents) {
        try { entry.agent.close?.() } catch { /* already closed */ }
        try { entry.agent.destroy?.() } catch { /* already closed */ }
        entry.downUntil = 0
      }
      if (loopbackFallback !== null) {
        try { loopbackFallback.close?.() } catch { /* already closed */ }
        try { loopbackFallback.destroy?.() } catch { /* already closed */ }
        loopbackFallback = null
      }
    },
  }
}

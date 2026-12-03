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
 * Build the round-robin proxy dispatcher. `undici` is required lazily so
 * the proxy-free path never pays for it; when it is missing and a proxy
 * IS configured the plugin load fails with an actionable error.
 */
export function createProxyDispatcher(proxies) {
  const normalized = normalizeProxyUrls(proxies)
  const requireModule = createRequire(import.meta.url)
  let undici
  try {
    undici = requireModule('undici')
  } catch (error) {
    throw new Error('proxy support requires the undici package: ' + (error?.message ?? error))
  }
  const agents = normalized.map((uri) => new undici.ProxyAgent(uri))
  let next = 0
  const dispatcher = {
    dispatch(request, handler) {
      const agent = agents[next % agents.length]
      next += 1
      return agent.dispatch(request, handler)
    },
  }
  return {
    proxies: normalized,
    /** Swap the global dispatcher in; returns the restore function. */
    activate() {
      const previous = undici.getGlobalDispatcher()
      undici.setGlobalDispatcher(dispatcher)
      return () => undici.setGlobalDispatcher(previous)
    },
    /** Close the pools and any lingering connections. */
    dispose() {
      for (const agent of agents) {
        try { agent.close?.() } catch { /* already closed */ }
        try { agent.destroy?.() } catch { /* already closed */ }
      }
    },
  }
}

/**
 * Cloudflare WARP integration for the plugin's HTTP egress.
 *
 * Why: the scraper engines answer anti-bot refusals on a datacenter IP, and
 * the usual fix is a residential-exit proxy. The 2026 WARP client has no
 * `warp-proxy` binary: proxy mode lives inside `warp-svc`, which listens on
 * 127.0.0.1:<port> and speaks SOCKS5 + HTTP CONNECT. Crucially that mode owns
 * NO routes and NO DNS (verified: no tun device, `ip route show table all |
 * grep -c warp` = 0), so it can run beside Tailscale — which is why this
 * plugin refuses to touch WARP while it is in a tunnel mode: a tunnel would
 * steal the default route/DNS from the other overlay.
 *
 * Everything here is dependency light and side-effect free until called:
 * - warpProxyCandidates(): which local endpoints to probe
 * - parseWarpMode(): proxy | tunnel | absent | unknown from `warp-cli settings`
 * - probeHttpProxy(): does the endpoint actually tunnel HTTPS right now
 * - ensureWarpProxy(): detect, optionally repair through `warp-cli`, re-probe
 */
import { spawn } from 'node:child_process'

/**
 * Default probe target: a ~100 byte plain-text trace that answers 200 on the
 * direct path and through WARP. api.ipify.org is deliberately not used — it
 * rate-limits (429) and a 429 would look like a dead proxy.
 */
export const WARP_PROBE_URL = 'https://1.1.1.1/cdn-cgi/trace'

/** Ports tried, in order, when no explicit URL is configured. */
export const WARP_DEFAULT_PORTS = [40001, 40000]

export const WARP_MODES = ['proxy', 'tunnel', 'absent', 'unknown']

/**
 * Candidate proxy URLs: an explicit `warpProxyUrl` wins and is used alone,
 * otherwise every configured/default port becomes http://127.0.0.1:<port>.
 */
export function warpProxyCandidates(warp = {}) {
  const explicit = typeof warp.warpProxyUrl === 'string' ? warp.warpProxyUrl.trim() : ''
  if (explicit !== '') {
    let parsed
    try {
      parsed = new URL(explicit)
    } catch {
      throw new Error('config.warpProxyUrl: not a URL: ' + explicit.slice(0, 120))
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('config.warpProxyUrl: unsupported scheme ' + parsed.protocol)
    }
    return [parsed.toString()]
  }
  const rawPorts = Array.isArray(warp.warpPorts) && warp.warpPorts.length > 0 ? warp.warpPorts : WARP_DEFAULT_PORTS
  const ports = []
  for (const raw of rawPorts) {
    const port = Number(raw)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('config.warpPorts: not a TCP port: ' + String(raw).slice(0, 40))
    }
    if (!ports.includes(port)) ports.push(port)
  }
  return ports.map(function (port) { return 'http://127.0.0.1:' + port + '/' })
}

/**
 * Read the operation mode out of `warp-cli settings` output. The mode line
 * looks like `(consumer overrides)	Mode: WarpProxy on port 40001`; tunnel
 * modes print `Mode: Warp`, `Mode: WarpWithDnsOverHttps`, `Mode:
 * WarpWithDnsOverTls` or `Mode: TunnelOnly`.
 */
export function parseWarpMode(settingsText) {
  if (typeof settingsText !== 'string' || settingsText.trim() === '') return 'absent'
  const line = settingsText
    .split(/\r?\n/)
    .find(function (row) { return /\bMode:/i.test(row) })
  if (!line) return 'unknown'
  if (/WarpProxy/i.test(line)) return 'proxy'
  if (/WarpWithDnsOverHttps|WarpWithDnsOverTls|TunnelOnly/i.test(line)) return 'tunnel'
  if (/Mode:\s*Warp\b/i.test(line)) return 'tunnel'
  return 'unknown'
}

/**
 * Output kept per stream. `warp-cli settings` prints a few hundred bytes; a
 * wedged binary that prints megabytes must cost a bounded buffer, not the
 * plugin's heap. The result says so via `truncated` instead of pretending the
 * captured text is complete.
 */
export const MAX_COMMAND_OUTPUT_CHARS = 65_536

/** Spawn one command with a hard timeout; never rejects. */
export function runCommand(command, args = [], options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10_000
  return new Promise(function (resolve) {
    let child
    try {
      // A detached child leads its own process group, so the timeout can kill
      // `sudo`/wrapper trees instead of orphaning them; a shell that refuses
      // the group kill still gets the direct SIGKILL below.
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let truncated = false
    let settled = false
    let timer = null
    const capture = function (current, chunk) {
      if (current.length >= MAX_COMMAND_OUTPUT_CHARS) {
        truncated = true
        return current
      }
      const next = current + String(chunk)
      if (next.length > MAX_COMMAND_OUTPUT_CHARS) truncated = true
      return next.slice(0, MAX_COMMAND_OUTPUT_CHARS)
    }
    const finish = function (result) {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      stdout = ''
      stderr = ''
      resolve(truncated ? { ...result, truncated: true } : result)
    }
    timer = setTimeout(function () {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      if (child.pid !== undefined && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* group already gone */ }
      }
      finish({ code: null, stdout: stdout, stderr: stderr, error: 'timeout after ' + timeoutMs + 'ms' })
    }, timeoutMs)
    child.stdout?.on('data', function (chunk) { stdout = capture(stdout, chunk) })
    child.stderr?.on('data', function (chunk) { stderr = capture(stderr, chunk) })
    child.on('error', function (error) {
      finish({ code: null, stdout: stdout, stderr: stderr, error: String(error?.message ?? error) })
    })
    child.on('close', function (code) {
      finish({ code: code, stdout: stdout, stderr: stderr, error: null })
    })
  })
}

/**
 * Probe one local proxy endpoint by tunnelling a tiny HTTPS request through
 * it. undici is required lazily so the WARP-off path never loads it.
 */
export async function probeHttpProxy(proxyUrl, options = {}) {
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 5_000
  const probeUrl = typeof options.probeUrl === 'string' && options.probeUrl !== '' ? options.probeUrl : WARP_PROBE_URL
  const requireUndici = options.requireModule
  let undici
  try {
    undici = requireUndici ? requireUndici('undici') : await import('undici')
  } catch {
    return false
  }
  let agent
  try {
    agent = new undici.ProxyAgent(proxyUrl)
  } catch {
    return false
  }
  const controller = new AbortController()
  const timer = setTimeout(function () { controller.abort() }, timeoutMs)
  try {
    const response = await undici.fetch(probeUrl, { dispatcher: agent, signal: controller.signal, redirect: 'manual' })
    return response.status >= 200 && response.status < 400
  } catch {
    return false
  } finally {
    clearTimeout(timer)
    try { agent.close?.() } catch { /* already closed */ }
    try { agent.destroy?.() } catch { /* already closed */ }
  }
}

/**
 * Resolve a usable WARP proxy endpoint.
 *
 * Order: probe the candidates as-is; when nothing answers and `repair` is on,
 * ask warp-svc to switch to proxy mode, set the port and connect, then probe
 * again. A tunnel-mode WARP is never touched: doing so would take the default
 * route and DNS away from Tailscale on the same host.
 */
export async function ensureWarpProxy(options = {}) {
  const candidates = Array.isArray(options.candidates) ? options.candidates : warpProxyCandidates(options.warp || {})
  const probe = typeof options.probe === 'function' ? options.probe : probeHttpProxy
  const runner = options.runner || {}
  const readSettings = typeof runner.settings === 'function'
    ? runner.settings
    : function () { return runCommand('warp-cli', ['settings']) }
  const exec = typeof runner.exec === 'function'
    ? runner.exec
    : function (args) { return runCommand('warp-cli', args) }
  const repair = options.repair === true
  const log = typeof options.log === 'function' ? options.log : function () {}
  const probeOptions = { timeoutMs: options.probeTimeoutMs, probeUrl: options.probeUrl, requireModule: options.requireModule }
  for (const candidate of candidates) {
    if (await probe(candidate, probeOptions)) return { url: candidate, mode: 'proxy', repaired: false }
  }
  const settings = await readSettings()
  const mode = parseWarpMode(settings && settings.stdout)
  if (mode === 'tunnel') {
    return {
      url: null,
      mode: mode,
      repaired: false,
      reason: 'WARP is in a tunnel mode; left untouched so Tailscale keeps the default route and DNS (switch it to proxy mode: warp-cli --accept-tos mode proxy)',
    }
  }
  if (!repair) {
    return { url: null, mode: mode, repaired: false, reason: 'no WARP proxy answered on ' + candidates.join(', ') }
  }
  if (mode === 'absent') {
    return { url: null, mode: mode, repaired: false, reason: 'warp-cli answered nothing (daemon stopped or sudo required): ' + String((settings && settings.stderr) || '').slice(0, 160) }
  }
  const port = (function () {
    for (const candidate of candidates) {
      try {
        const parsed = new URL(candidate)
        const value = Number(parsed.port || 80)
        if (Number.isInteger(value) && value > 0) return value
      } catch { /* skip malformed */ }
    }
    return WARP_DEFAULT_PORTS[0]
  })()
  const steps = [
    ['--accept-tos', 'mode', 'proxy'],
    ['--accept-tos', 'proxy', 'port', String(port)],
    ['--accept-tos', 'connect'],
  ]
  for (const step of steps) {
    const result = await exec(step)
    if (result && result.code !== 0) {
      return {
        url: null,
        mode: mode,
        repaired: false,
        reason: 'warp-cli ' + step.join(' ') + ' failed: ' + String((result.stderr || result.stdout || result.error || 'unknown error')).trim().slice(0, 200),
      }
    }
  }
  log('warp: repair ran (' + steps.map(function (s) { return s.join(' ') }).join('; ') + ')')
  // A freshly connected tunnel needs a moment before it carries traffic, so a
  // single probe right after `connect` would report a false negative.
  const attempts = Number.isInteger(options.repairProbeAttempts) && options.repairProbeAttempts > 0
    ? options.repairProbeAttempts
    : 3
  const delayMs = Number.isInteger(options.repairProbeDelayMs) && options.repairProbeDelayMs > 0
    ? options.repairProbeDelayMs
    : 1_500
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    for (const candidate of candidates) {
      if (await probe(candidate, probeOptions)) return { url: candidate, mode: 'proxy', repaired: true }
    }
    if (attempt < attempts - 1) await new Promise(function (resolve) { setTimeout(resolve, delayMs) })
  }
  return { url: null, mode: mode, repaired: true, reason: 'repair ran but no proxy answered on ' + candidates.join(', ') }
}

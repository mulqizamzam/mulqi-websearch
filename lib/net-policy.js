/**
 * Network policy for URLs supplied by a model or an upstream tool.
 *
 * Scope: the fetch provider and the read_page tool. Search engines generate
 * their own result URLs and are not part of this policy.
 *
 * The guard checks the request URL and every manual redirect hop. It rejects
 * non-public IP literals, loopback, link-local, private and reserved ranges,
 * and hostnames whose DNS answers include any of those addresses. Redirect
 * handling is manual so a public URL cannot bounce to an internal one.
 */
import dns from 'node:dns/promises'
import { isIP } from 'node:net'

const DEFAULT_MAX_REDIRECTS = 5
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

function policyError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** WHATWG URL lowercases the host; strip the optional trailing dot as well. */
export function normalizeHost(host) {
  return String(host ?? '').toLowerCase().replace(/\.$/, '')
}

function isPrivateV4(address) {
  const parts = String(address).split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  return a >= 224
}

/**
 * Expand one IPv6 literal into eight 16-bit words, or null when it is not a
 * parseable IPv6 address. Handles the IPv4-dotted tail (`::ffff:127.0.0.1`)
 * and `::` compression. WHATWG URL normalizes dotted tails to hex, but raw
 * DNS answers may carry either form.
 */
function v6Words(address) {
  let value = String(address).toLowerCase()
  const dotted = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (dotted) {
    const quads = [2, 3, 4, 5].map((index) => Number(dotted[index]))
    if (quads.some((quad) => !Number.isInteger(quad) || quad < 0 || quad > 255)) return null
    const hi = ((quads[0] << 8) | quads[1]).toString(16)
    const lo = ((quads[2] << 8) | quads[3]).toString(16)
    value = dotted[1] + hi + ':' + lo
  }
  const halves = value.split('::')
  if (halves.length > 2) return null
  const left = halves.length === 2 ? halves[0] : value
  const right = halves.length === 2 ? halves[1] : ''
  const leftGroups = left === '' ? [] : left.split(':')
  const rightGroups = right === '' ? [] : right.split(':')
  const fill = 8 - leftGroups.length - rightGroups.length
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null
  const groups = [...leftGroups, ...Array(fill).fill('0'), ...rightGroups]
  if (groups.length !== 8) return null
  const words = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null
    words.push(parseInt(group, 16))
  }
  return words
}

/**
 * IPv4-in-IPv6 disguises: `::/96` (v4-compatible, `::127.0.0.1`),
 * `::ffff:0:0/96` (v4-mapped, `::ffff:7f00:1`), and the NAT64 prefix
 * `64:ff9b::/96`. Kernels and resolvers translate these to the embedded IPv4
 * address, so a private embedded address is a private address.
 */
function embeddedV4(words) {
  const [w0, w1, w2, w3, w4, w5, w6, w7] = words
  // Both the deprecated v4-compatible form (`::1.2.3.4`) and the v4-mapped
  // form (`::ffff:1.2.3.4`) leave the first 96 bits zero and carry the IPv4
  // address in the final 32 bits (words 6 and 7).
  let ipv4 = null
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0 || w5 === 0xffff)) {
    ipv4 = (w6 << 16) | w7
  } else if (w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    ipv4 = (w6 << 16) | w7 // NAT64 well-known prefix
  }
  if (ipv4 === null) return null
  return [ipv4 >>> 24, (ipv4 >>> 16) & 0xff, (ipv4 >>> 8) & 0xff, ipv4 & 0xff].join('.')
}

export function isPrivateAddress(address) {
  const value = String(address)
  const version = isIP(value)
  if (version === 4) return isPrivateV4(value)
  if (version === 6) {
    const words = v6Words(value)
    if (words) {
      const embedded = embeddedV4(words)
      if (embedded !== null && isPrivateV4(embedded)) return true
      if ((words[0] & 0xfe00) === 0xfc00) return true // fc00::/7
      if ((words[0] & 0xffc0) === 0xfe80) return true // fe80::/10
      if (words.every((word) => word === 0)) return true // :: unspecified
      return false
    }
    // Unparseable strings keep the prefix checks of the old regex version.
    const lowered = value.toLowerCase()
    if (lowered === '::' || lowered === '::1') return true
    return /^f[cd][0-9a-f]{2}:/.test(lowered) || /^fe[89ab][0-9a-f]:/.test(lowered)
  }
  return false
}

/**
 * Validate one URL. `resolver` is injectable so tests never touch DNS.
 * Returns the parsed URL; throws a FETCH_* error with a `code` on refusal.
 */
export async function assertPublicUrl(input, policy = {}, resolver = dns.lookup) {
  let url
  try {
    url = new URL(input)
  } catch {
    throw policyError('FETCH_SCHEME_DENIED', 'invalid fetch URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw policyError('FETCH_SCHEME_DENIED', 'unsupported fetch scheme: ' + url.protocol)
  }
  if (url.username || url.password) {
    throw policyError('FETCH_HOST_DENIED', 'fetch URL must not contain credentials')
  }

  const host = normalizeHost(url.hostname)
  const allowHosts = Array.isArray(policy.allowHosts)
    ? policy.allowHosts.map(normalizeHost)
    : []
  const explicitlyAllowed = allowHosts.includes(host)
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const allowedPorts = Array.isArray(policy.allowPorts) ? policy.allowPorts.map(String) : []
  if (!policy.allowPrivateHosts && !explicitlyAllowed && port !== '80' && port !== '443' && !allowedPorts.includes(port)) {
    throw policyError('FETCH_PORT_DENIED', 'fetch port is not allowed: ' + port)
  }

  // An IP literal needs no DNS. Everything else must resolve only to public IPs.
  if (isIP(host.replace(/^\[|\]$/g, ''))) {
    const literal = host.replace(/^\[|\]$/g, '')
    if (!policy.allowPrivateHosts && !explicitlyAllowed && isPrivateAddress(literal)) {
      throw policyError('FETCH_HOST_DENIED', 'fetch host is not public: ' + host)
    }
    return url
  }

  if (host === 'localhost' || host.endsWith('.localhost')) {
    if (!policy.allowPrivateHosts && !explicitlyAllowed) {
      throw policyError('FETCH_HOST_DENIED', 'fetch host is not public: ' + host)
    }
    return url
  }

  let answers
  try {
    answers = await resolver(host, { all: true, signal: policy.signal })
  } catch (error) {
    if (policy.signal?.aborted) throw error
    throw policyError('FETCH_DNS_FAILED', 'fetch host could not be resolved: ' + host)
  }
  const addresses = (Array.isArray(answers) ? answers : []).map((answer) =>
    typeof answer === 'string' ? answer : answer?.address,
  ).filter(Boolean)
  if (addresses.length === 0) {
    throw policyError('FETCH_DNS_FAILED', 'fetch host has no DNS answers: ' + host)
  }
  if (!policy.allowPrivateHosts && !explicitlyAllowed && addresses.some(isPrivateAddress)) {
    throw policyError('FETCH_HOST_DENIED', 'fetch host resolves to a private address: ' + host)
  }
  return url
}

/**
 * Fetch with manual, validated redirects. `fetchImpl` and `resolver` are
 * injectable; the caller keeps ownership of the AbortSignal and deadline.
 */
export async function fetchPublic(input, options, policy = {}, signal, fetchImpl = fetch, resolver = dns.lookup) {
  const maxRedirects = Number.isInteger(policy.maxRedirects) && policy.maxRedirects >= 0
    ? policy.maxRedirects
    : DEFAULT_MAX_REDIRECTS
  const seen = new Set()
  let current = String(input)

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const target = await assertPublicUrl(current, { ...policy, signal }, resolver)
    if (seen.has(target.href)) {
      throw policyError('FETCH_REDIRECT_LOOP', 'fetch redirect loop: ' + target.host)
    }
    seen.add(target.href)

    const response = await fetchImpl(target.href, { ...options, redirect: 'manual', signal })
    const location = response.headers?.get?.('location')
    if (!REDIRECT_STATUS.has(response.status) || !location) return response

    // A manual redirect response still carries a body stream; release it.
    try { response.body?.cancel?.() } catch { /* already closed */ }
    current = new URL(location, target).href
  }
  throw policyError('FETCH_REDIRECT_DENIED', 'fetch exceeded ' + maxRedirects + ' redirects')
}

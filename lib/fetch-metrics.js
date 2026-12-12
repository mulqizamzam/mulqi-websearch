/**
 * Process-local counters for the fetch path.
 *
 * Two facts are invisible without them: how often a dead page was rescued
 * from the archive, and which charsets bodies actually arrive in. Neither
 * stores URLs, bodies, or credentials - only counts and charset labels.
 */

const MAX_CHARSET_ROWS = 8

export function createFetchMetrics() {
  const archive = { lookups: 0, rescued: 0, misses: 0, errors: 0, suppressed: 0, lastRescuedAt: null }
  const charsets = new Map()
  let legacyDecodes = 0
  let sniffedDecodes = 0
  let rejectedLabels = 0

  /**
   * One archive attempt: 'rescued', 'miss' (no usable capture), or 'error'.
   * 'suppressed' counts a lookup the negative cache avoided: no request was
   * made, so it must not move the lookup denominator.
   */
  function recordArchive(outcome) {
    if (outcome === 'suppressed') {
      archive.suppressed += 1
      return
    }
    archive.lookups += 1
    if (outcome === 'rescued') {
      archive.rescued += 1
      archive.lastRescuedAt = Date.now()
    } else if (outcome === 'miss') {
      archive.misses += 1
    } else {
      archive.errors += 1
    }
  }

  /** One decoded body. `sniffed` means the label came from a <meta> tag. */
  function recordCharset({ charset, sniffed = false, rejected = '' } = {}) {
    if (typeof rejected === 'string' && rejected !== '') rejectedLabels += 1
    if (typeof charset !== 'string' || charset === '' || charset === 'utf-8') return
    legacyDecodes += 1
    if (sniffed) sniffedDecodes += 1
    const key = charset.slice(0, 40)
    charsets.set(key, (charsets.get(key) || 0) + 1)
    while (charsets.size > MAX_CHARSET_ROWS) {
      // Oldest-inserted row goes: the map is bounded, not a log.
      charsets.delete(charsets.keys().next().value)
    }
  }

  function snapshot() {
    return {
      archive: {
        lookups: archive.lookups,
        rescued: archive.rescued,
        misses: archive.misses,
        errors: archive.errors,
        suppressed: archive.suppressed,
        hitRate: archive.lookups > 0 ? archive.rescued / archive.lookups : 0,
        lastRescuedAt: archive.lastRescuedAt,
      },
      charset: {
        legacyDecodes,
        sniffedDecodes,
        rejectedLabels,
        byLabel: [...charsets.entries()].map(function (entry) {
          return { charset: entry[0], count: entry[1] }
        }),
      },
    }
  }

  return { recordArchive, recordCharset, snapshot }
}
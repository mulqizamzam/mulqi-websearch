/**
 * Character-set handling for fetched pages.
 *
 * `new TextDecoder()` always assumes UTF-8. A legacy page served as
 * windows-1252, Shift_JIS, GBK or windows-1251 then decodes into replacement
 * characters: the fetch reports success and hands the caller mojibake, which
 * is worse than a clean error because nothing looks wrong.
 *
 * Precedence follows the HTML standard: HTTP header charset, then a <meta>
 * declaration, then UTF-8. A declared legacy charset still loses to UTF-8 when
 * the bytes are valid UTF-8, because misdeclaring windows-1252 over UTF-8 is a
 * very common real-world bug and the bytes settle the question.
 */

const CHARSET_PATTERN = /;\s*charset\s*=\s*"?([^";,\s]+)"?/i
const META_CHARSET_PATTERN = /<meta[^>]+charset\s*=\s*["']?([a-z0-9_:.-]+)/i
const CHARSET_MAX_CHARS = 40
const SNIFF_MAX_BYTES = 2048

/** Extract a lower-cased charset label from a Content-Type header. */
export function charsetFromContentType(contentType) {
  if (typeof contentType !== 'string' || contentType.length === 0) return ''
  const match = CHARSET_PATTERN.exec(contentType)
  if (match === null) return ''
  return match[1].trim().slice(0, CHARSET_MAX_CHARS).toLowerCase()
}

/** True when this runtime can decode the label. */
function supported(label) {
  try {
    new TextDecoder(label)
    return true
  } catch {
    return false
  }
}

/**
 * Read a <meta charset> / <meta http-equiv> declaration out of the first 2KB.
 * Only used when the header declares nothing: a header always wins.
 */
export function sniffHtmlCharset(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return ''
  const head = Buffer.from(bytes.subarray(0, SNIFF_MAX_BYTES)).toString('latin1')
  const match = META_CHARSET_PATTERN.exec(head)
  if (match === null) return ''
  const label = match[1].trim().toLowerCase().slice(0, CHARSET_MAX_CHARS)
  if (label === 'utf-8' || label === 'utf8') return 'utf-8'
  return supported(label) ? label : ''
}

/**
 * True when the bytes are valid UTF-8, tolerating a tail cut by the body cap.
 *
 * Half of the legacy pages declaring a single-byte charset actually send
 * UTF-8, and decoding those with the declared charset produces mojibake. The
 * bytes themselves settle it: real legacy text is almost never valid UTF-8,
 * while a truncated UTF-8 stream is only invalid in its final bytes.
 */
export function isUtf8Prefix(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return true
  // Streaming mode buffers an incomplete final sequence instead of failing, so
  // a cap that cut a multi-byte character does not disqualify the stream; a
  // stray continuation byte or an invalid lead still throws immediately.
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
    return true
  } catch {
    return false
  }
}

/**
 * Build the decoder for one response. Never throws: an unknown label must not
 * fail the fetch, so it is reported as a fallback instead.
 */
export function decoderFor(contentType) {
  const declared = charsetFromContentType(contentType)
  if (declared === '' || declared === 'utf-8' || declared === 'utf8') {
    return { decoder: new TextDecoder(), charset: 'utf-8', declared: '', fallbackFrom: '' }
  }
  if (!supported(declared)) {
    return { decoder: new TextDecoder(), charset: 'utf-8', declared, fallbackFrom: declared }
  }
  return { decoder: new TextDecoder(declared), charset: declared, declared, fallbackFrom: '' }
}
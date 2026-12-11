/**
 * Charset handling: a page served as windows-1252 or Shift_JIS must not reach
 * the caller as replacement characters.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { charsetFromContentType, decoderFor } from '../lib/charset.js'
import { fakeContext, loadPlugin, startServer } from './helpers.mjs'

async function fetchFromServer(bytes, contentType, config = {}) {
  const { server, port } = await startServer((request, response) => {
    if (contentType !== null) response.setHeader('content-type', contentType)
    response.end(Buffer.from(bytes))
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {
      networkPolicy: { allowPrivateHosts: true },
      searchCacheTtlMs: 0,
      fetchCacheTtlMs: 0,
      fetchArchiveFallback: false,
      ...config,
    })
    return await registered.fetch[0].fetch({ url: 'http://127.0.0.1:' + port + '/' }, undefined)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('charsetFromContentType reads the declared label and nothing else', () => {
  assert.equal(charsetFromContentType('text/html; charset=windows-1252'), 'windows-1252')
  assert.equal(charsetFromContentType('text/html;charset="Shift_JIS"'), 'shift_jis')
  assert.equal(charsetFromContentType('text/html; charset=UTF-8'), 'utf-8')
  assert.equal(charsetFromContentType('text/html'), '')
  assert.equal(charsetFromContentType(''), '')
  assert.equal(charsetFromContentType(undefined), '')
  assert.equal(charsetFromContentType('text/html; charset=' + 'x'.repeat(80)).length, 40)
})

test('decoderFor picks the declared charset and falls back on an unknown one', () => {
  assert.equal(decoderFor('text/html').charset, 'utf-8')
  assert.equal(decoderFor('text/html; charset=utf-8').fallbackFrom, '')
  const win = decoderFor('text/html; charset=windows-1252')
  assert.equal(win.charset, 'windows-1252')
  assert.equal(win.decoder.decode(Buffer.from([0x93, 0x41, 0x94])), '\u201cA\u201d')
  const unknown = decoderFor('text/html; charset=x-not-a-real-charset')
  assert.equal(unknown.charset, 'utf-8')
  assert.equal(unknown.fallbackFrom, 'x-not-a-real-charset')
  assert.equal(unknown.decoder.decode(Buffer.from([0x41])), 'A')
})

test('a windows-1252 page is decoded with its declared charset', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><body><p>'),
    Buffer.from([0x93, 0x51, 0x75, 0x6f, 0x74, 0x65, 0x94]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html; charset=windows-1252')
  assert.equal(result.charset, 'windows-1252')
  assert.ok(result.body.content.includes('\u201cQuote\u201d'))
  assert.equal(result.body.content.includes('\ufffd'), false)
})

test('a Shift_JIS page keeps its characters instead of becoming replacement chars', async () => {
  // 日本語 in Shift_JIS.
  const body = Buffer.concat([
    Buffer.from('<html><body><p>'),
    Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html; charset=shift_jis')
  assert.equal(result.charset, 'shift_jis')
  assert.ok(result.body.content.includes('\u65e5\u672c\u8a9e'))
})

test('an unknown charset label falls back to UTF-8 and says so', async () => {
  const result = await fetchFromServer(Buffer.from('<html><body><p>plain</p></body></html>'), 'text/html; charset=x-made-up')
  assert.equal(result.charset, undefined)
  assert.equal(result.charsetRejected, 'x-made-up')
  assert.ok(result.body.content.includes('plain'))
})

test('an undeclared charset adds no charset field', async () => {
  const result = await fetchFromServer(Buffer.from('<html><body><p>plain</p></body></html>'), 'text/html')
  assert.equal('charset' in result, false)
  assert.equal('charsetRejected' in result, false)
})

test('the character cap still applies through a non-UTF-8 decoder', async () => {
  // 0x93 is not valid UTF-8, so the declared iso-8859-1 charset is the one used.
  const body = Buffer.concat([
    Buffer.from('<html><body><p>'),
    Buffer.alloc(500, 0x93),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html; charset=iso-8859-1', { maxBodyChars: 40, fetchDistillHtml: false })
  assert.equal(result.charset, 'iso-8859-1')
  assert.equal(result.body.content.length, 40)
  assert.equal(result.truncated, true)
})

test('UTF-8 bytes win over a misdeclared legacy charset', async () => {
  // A very common misconfiguration: the header says windows-1252 but the bytes
  // are UTF-8. Trusting the header would hand the caller "Ã©" instead of "é".
  const body = Buffer.concat([
    Buffer.from('<html><body><p>caf'),
    Buffer.from([0xc3, 0xa9]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html; charset=windows-1252')
  assert.ok(result.body.content.includes('caf\u00e9'))
  assert.equal(result.body.content.includes('\u00c3'), false)
  assert.equal('charset' in result, false)
})

test('isUtf8Prefix tolerates a cut multi-byte tail but rejects real legacy bytes', async () => {
  const { isUtf8Prefix } = await import('../lib/charset.js')
  const nihon = Buffer.from([0xe6, 0x97, 0xa5]) // 日
  assert.equal(isUtf8Prefix(nihon), true)
  assert.equal(isUtf8Prefix(nihon.subarray(0, 2)), true)
  assert.equal(isUtf8Prefix(nihon.subarray(0, 1)), true)
  assert.equal(isUtf8Prefix(Buffer.from([0x93, 0x41])), false)
  assert.equal(isUtf8Prefix(Buffer.from([0xff])), false)
  assert.equal(isUtf8Prefix(Buffer.from([])), true)
})
test('JSON without a charset is not sniffed for <meta> declarations', async () => {
  const result = await fetchFromServer(Buffer.from('{"a":1}'), 'application/json')
  assert.equal('charset' in result, false)
  assert.equal(result.body.content, '{"a":1}')
})

test('a <meta charset> settles HTML that declares nothing in the header', async () => {
  // The classic legacy shape: no header charset, Shift_JIS declared in <meta>.
  const body = Buffer.concat([
    Buffer.from('<html><head><meta charset="shift_jis"><title>t</title></head><body><p>'),
    Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html')
  assert.equal(result.charset, 'shift_jis')
  assert.ok(result.body.content.includes('\u65e5\u672c\u8a9e'))
})

test('a <meta http-equiv> declaration works too', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><head><meta http-equiv="content-type" content="text/html; charset=windows-1252"></head><body><p>'),
    Buffer.from([0x93, 0x41, 0x94]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html')
  assert.equal(result.charset, 'windows-1252')
  assert.ok(result.body.content.includes('\u201cA\u201d'))
})

test('a header charset beats a conflicting <meta> charset', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><head><meta charset="windows-1252"></head><body><p>caf'),
    Buffer.from([0xc3, 0xa9]),
    Buffer.from('</p></body></html>'),
  ])
  const result = await fetchFromServer(body, 'text/html; charset=utf-8')
  assert.equal('charset' in result, false)
  assert.ok(result.body.content.includes('caf\u00e9'))
  assert.equal(result.body.content.includes('\u00c3'), false)
})

test('sniffHtmlCharset ignores absent or undecodable labels', async () => {
  const { sniffHtmlCharset } = await import('../lib/charset.js')
  const encode = (text) => Buffer.from(text, 'latin1')
  assert.equal(sniffHtmlCharset(encode('<html><head><title>x</title></head></html>')), '')
  assert.equal(sniffHtmlCharset(encode('<meta charset="x-not-real">')), '')
  assert.equal(sniffHtmlCharset(encode("<meta charset='Shift_JIS'>")), 'shift_jis')
  assert.equal(sniffHtmlCharset(encode('<meta charset=utf-8>')), 'utf-8')
  assert.equal(sniffHtmlCharset(Buffer.from([])), '')
})

test('fetch_many reports the charset it decoded with', async () => {
  const body = Buffer.concat([
    Buffer.from('<html><body><p>'),
    Buffer.from([0x93, 0x41, 0x94]),
    Buffer.from('</p></body></html>'),
  ])
  const { server, port } = await startServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=windows-1252')
    response.end(Buffer.from(body))
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, searchCacheTtlMs: 0, fetchCacheTtlMs: 0, fetchArchiveFallback: false })
    const fetchMany = registered.tools.find((tool) => tool.name === 'fetch_many')
    const value = await fetchMany.execute({ urls: ['http://127.0.0.1:' + port + '/'] }, { signal: undefined })
    assert.equal(value.results[0].charset, 'windows-1252')
    assert.ok(value.results[0].body.content.includes('\u201cA\u201d'))
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
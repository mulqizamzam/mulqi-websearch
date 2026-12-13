/**
 * Conservative HTML-to-text distillation for fetch results.
 *
 * This is intentionally not a full HTML parser. It removes obvious noise and
 * collapses markup into readable text so raw HTML does not burn model context.
 * The caller keeps the raw document when the distilled output is too thin.
 *
 * Performance (II-d7130dce cycle): the original ran 18 sequential regex
 * scans. Now:
 * - the six noise-block scans stay separate (merging them changes the result
 *   on malformed overlapping blocks such as `<!-- <script> a --> </script>`);
 * - br and the known block closes share one scan (disjoint start markers,
 *   both replace '\n', so the merged scan is byte-identical to the pair);
 * - the six entity scans become two: `&nbsp;|&amp;` then `&lt;|&gt;|&quot;|&#39;`.
 *   The split keeps a `&` emitted by the first scan visible to the second,
 *   exactly as the sequential amp-then-lt passes behaved;
 * - bodies without `<` skip the markup scans, bodies without `&` skip the
 *   entity scans (plain-text fetches used to pay 11 no-match scans).
 */

const NOISE_RES = [
  /<script[\s\S]*?<\/script>/gi,
  /<style[\s\S]*?<\/style>/gi,
  /<noscript[\s\S]*?<\/noscript>/gi,
  /<template[\s\S]*?<\/template>/gi,
  /<svg[\s\S]*?<\/svg>/gi,
  /<!--[\s\S]*?-->/g,
]
const BR_OR_CLOSE_RE = /<br\s*\/?>|<\/(?:p|div|section|article|header|footer|li|ul|ol|table|tr|h[1-6]|pre|blockquote)>/gi
const ANY_TAG_RE = /<[^>]+>/g
const NAMED_ENTITY_RE = /&nbsp;|&amp;/gi
const CODE_ENTITY_RE = /&lt;|&gt;|&quot;|&#39;/gi
const CODE_ENTITY_MAP = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }

export function distillHtml(html) {
  if (typeof html !== 'string' || html.length === 0) return ''
  let text = html
  if (text.includes('<')) {
    for (const re of NOISE_RES) text = text.replace(re, ' ')
    text = text
      .replace(BR_OR_CLOSE_RE, '\n')
      .replace(ANY_TAG_RE, ' ')
  }
  if (text.includes('&')) {
    text = text
      .replace(NAMED_ENTITY_RE, (m) => (m.toLowerCase() === '&nbsp;' ? ' ' : '&'))
      .replace(CODE_ENTITY_RE, (m) => CODE_ENTITY_MAP[m.toLowerCase()] ?? m)
  }
  text = text
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text
}

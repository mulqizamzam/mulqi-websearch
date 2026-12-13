#!/usr/bin/env node
/**
 * Mulqi Websearch — offline performance benchmark.
 *
 * No network. Engines are exercised against generated HTML fixtures through a
 * stubbed global fetch; the scheduler pipeline runs on mock backends.
 *
 * Usage:
 *   node bench/bench.mjs [--save] [--check] [--json out.json]
 *
 *   --save   write parsed-fixture reference output (run BEFORE an optimization
 *            pass; the references land in bench/results/fixture-*.json)
 *   --check  verify current parse output equals the saved references
 *            (differential correctness gate for parser rewrites)
 *   --json   also write the metric table to a file
 */
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { distillHtml } from '../lib/html-distill.js'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const RESULTS_DIR = join(ROOT, 'bench', 'results')
const args = process.argv.slice(2)
const SAVE = args.includes('--save')
const CHECK = args.includes('--check')
const jsonArg = args.indexOf('--json')
const JSON_OUT = jsonArg >= 0 ? args[jsonArg + 1] : undefined

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}
async function timed(fn, runs, warmup = 3) {
  for (let i = 0; i < warmup; i += 1) await fn()
  const samples = []
  for (let i = 0; i < runs; i += 1) {
    const t0 = process.hrtime.bigint()
    await fn()
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6)
  }
  return median(samples)
}

/* ------------------------------------------------------------------ */
/* Fixtures: deterministic search-result pages                         */
/* ------------------------------------------------------------------ */

function pad(text) {
  const filler = ' '.repeat(4096)
  return text + filler.repeat(Math.max(1, Math.floor((30_000 - text.length) / 4096)))
}

function buildDdgPage(count = 30) {
  const blocks = []
  for (let i = 0; i < count; i += 1) {
    blocks.push(
      '<div class="result results_links web-result">\n' +
      '<div class="result__body">\n' +
      '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsite' + i + '.example%2Fdoc' + i + '&rut=1">Site ' + i + ' &amp; Title ' + i + '</a></h2>\n' +
      '<a class="result__snippet" href="https://site' + i + '.example/doc' + i + '">' + pad('Snippet ' + i + ' with &amp; entities and filler') + '</a>\n' +
      '<div class="result__extras"><span>days ago</span></div>\n' +
      '</div>\n' +
      '</div>\n',
    )
  }
  return '<html><body><div id="center">' + blocks.join('<div class="gap">ad filler text </div>') + '</div></body></html>'
}

function buildBingPage(count = 30) {
  const blocks = []
  for (let i = 0; i < count; i += 1) {
    blocks.push(
      '<li class="b_algo" id="b' + i + '">\n' +
      '<h2><a href="https://site' + i + '.example/doc' + i + '" h="id?">Title ' + i + '</a></h2>\n' +
      '<p>' + pad('Snippet ' + i + ' with &amp; entities and filler') + '</p>\n' +
      '</li>\n',
    )
  }
  return '<html><body><ol id="b_results">' + blocks.join('') + '</ol></body></html>'
}

function buildDdgLitePage(count = 30) {
  const rows = []
  for (let i = 0; i < count; i += 1) {
    rows.push(
      "<tr><td><a class='result-link' href=\"//duckduckgo.com/l/?uddg=https%3A%2F%2Fsite" + i + ".example%2Fdoc" + i + "\">Lite " + i + "</a></td>" +
      "<td class='result-snippet'>" + pad('Lite snippet ' + i + ' filler') + '</td></tr>\n',
    )
  }
  return '<html><body><table>' + rows.join('') + '</table></body></html>'
}

async function withFetchStub(html, fn) {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    text: async () => html,
  })
  try {
    return await fn()
  } finally {
    globalThis.fetch = original
  }
}

/* ------------------------------------------------------------------ */
/* Plugin pipeline (scheduler + cap + clean), mock backends            */
/* ------------------------------------------------------------------ */

function fakeContext() {
  const registered = { search: [], fetch: [], tools: [] }
  const ctx = {
    web: {
      registerSearchProvider(provider) { registered.search.push(provider); return () => {} },
      registerFetchProvider(provider) { registered.fetch.push(provider); return () => {} },
    },
    effect(fn) { return fn() },
    inject(_names, fn) {
      fn(Object.assign({}, ctx, {
        tools: { register(definition) { registered.tools.push(definition); return () => {} } },
      }))
    },
  }
  return { ctx, registered }
}

const BACKENDS_STATE = { calls: 0, delayMs: 0 }

async function setupMocks() {
  const moduleUrl = new URL('../lib/backends.js', import.meta.url).href
  const backends = await import(moduleUrl)
  const saved = backends.BACKENDS.slice()
  backends.BACKENDS.length = 0
  for (const id of ['mock-a', 'mock-b', 'mock-c']) {
    backends.BACKENDS.push({
      id,
      label: id,
      group: 'bench',
      time: false,
      timeoutMs: 10_000,
      run: async function () {
        BACKENDS_STATE.calls += 1
        if (BACKENDS_STATE.delayMs > 0) await sleep(BACKENDS_STATE.delayMs)
        return {
          sources: Array.from({ length: 10 }, (_, k) => ({ url: 'https://mock.test/' + k, title: 't' + k, snippet: 's' + k })),
          truncated: false,
        }
      },
    })
  }
  const plugin = await import(new URL('../lib/index.js', import.meta.url).href + '#bench' + Math.random())
  const { ctx, registered } = fakeContext()
  plugin.apply(ctx, {})
  return {
    advanced: registered.tools.find((t) => t.name === 'advanced_search'),
    restore() {
      backends.BACKENDS.length = 0
      backends.BACKENDS.push(...saved)
      BACKENDS_STATE.calls = 0
      BACKENDS_STATE.delayMs = 0
    },
  }
}

/* ------------------------------------------------------------------ */
/* I/O: local server, fetch provider                                    */
/* ------------------------------------------------------------------ */

async function benchIo() {
  const plugin = await import(new URL('../lib/index.js', import.meta.url).href + '#io' + Math.random())
  const { ctx, registered } = fakeContext()
  plugin.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, fetchCacheTtlMs: 0 })
  const body = 'x'.repeat(200_000)
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/page'
  try {
    return await timed(() => registered.fetch[0].fetch({ url }, undefined), 20)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

/* ------------------------------------------------------------------ */
/* Main                                                                 */
/* ------------------------------------------------------------------ */

async function main() {
  const metrics = {}
  const notes = []

  const freeSearch = await import('dsh-free-search')

  const ddgPage = buildDdgPage()
  const bingPage = buildBingPage()
  const litePage = buildDdgLitePage()

  const ddgParse = async () => withFetchStub(ddgPage, () => freeSearch.searchDdgHtml('q', 5, {}, undefined))
  const bingParse = async () => withFetchStub(bingPage, () => freeSearch.searchBing('q', 5, {}, undefined))
  const liteParse = async () => withFetchStub(litePage, () => freeSearch.searchDdgLite('q', 5, {}, undefined))

  metrics['parse.ddg'] = { medianMs: await timed(ddgParse, 20), pageBytes: ddgPage.length, runs: 20 }
  metrics['parse.bing'] = { medianMs: await timed(bingParse, 20), pageBytes: bingPage.length, runs: 20 }
  metrics['parse.ddg-lite'] = { medianMs: await timed(liteParse, 20), pageBytes: litePage.length, runs: 20 }

  const refsDir = RESULTS_DIR
  if (!existsSync(refsDir)) mkdirSync(refsDir, { recursive: true })
  const refNames = { ddg: 'fixture-ddg.json', bing: 'fixture-bing.json', ddgLite: 'fixture-ddg-lite.json' }
  if (SAVE) {
    writeFileSync(join(refsDir, refNames.ddg), JSON.stringify(await ddgParse(), null, 1))
    writeFileSync(join(refsDir, refNames.bing), JSON.stringify(await bingParse(), null, 1))
    writeFileSync(join(refsDir, refNames.ddgLite), JSON.stringify(await liteParse(), null, 1))
    notes.push('saved fixture references: ' + Object.keys(refNames).join(', '))
  } else if (CHECK) {
    let failures = 0
    for (const [name, produce] of [[refNames.ddg, ddgParse], [refNames.bing, bingParse], [refNames.ddgLite, liteParse]]) {
      const refPath = join(refsDir, name)
      if (!existsSync(refPath)) { notes.push('no reference for ' + name + ' (run --save first)'); continue }
      const ref = JSON.parse(readFileSync(refPath, 'utf8'))
      const now = await produce()
      const same = JSON.stringify(now) === JSON.stringify(ref)
      if (!same) {
        failures += 1
        notes.push('EQUIVALENCE FAIL: ' + name + ' — ' + now.sources.length + ' vs ' + ref.sources.length + ' sources')
      }
    }
    if (failures === 0) notes.push('equivalence gate: all parse outputs match saved references')
  }

  const mocks = await setupMocks()
  try {
    const fresh = () => mocks.advanced.execute({ query: 'fresh-' + Math.random() }, { signal: undefined })
    metrics['pipeline.search'] = { medianMs: await timed(fresh, 50), runs: 50 }

    BACKENDS_STATE.delayMs = 150
    let callsBefore = BACKENDS_STATE.calls
    let t0 = process.hrtime.bigint()
    for (let i = 0; i < 10; i += 1) await mocks.advanced.execute({ query: 'repeat-q' }, { signal: undefined })
    metrics['pipeline.repeat10'] = { wallMs: Number(process.hrtime.bigint() - t0) / 1e6, engineCalls: BACKENDS_STATE.calls - callsBefore }

    callsBefore = BACKENDS_STATE.calls
    t0 = process.hrtime.bigint()
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      mocks.advanced.execute({ query: 'distinct-' + i }, { signal: undefined })))
    metrics['pipeline.parallel8'] = { wallMs: Number(process.hrtime.bigint() - t0) / 1e6, engineCalls: BACKENDS_STATE.calls - callsBefore }

    callsBefore = BACKENDS_STATE.calls
    t0 = process.hrtime.bigint()
    await Promise.all(Array.from({ length: 8 }, () =>
      mocks.advanced.execute({ query: 'identical-q' }, { signal: undefined })))
    metrics['pipeline.parallel8identical'] = { wallMs: Number(process.hrtime.bigint() - t0) / 1e6, engineCalls: BACKENDS_STATE.calls - callsBefore }
  } finally {
    mocks.restore()
  }

  metrics['io.fetch200kb'] = { medianMs: await benchIo(), runs: 20 }
  metrics['distill.html'] = { medianMs: await timed(() => distillHtml(ddgPage), 20), pageBytes: ddgPage.length, runs: 20 }
  const plainBody = 'lorem ipsum dolor sit amet\n'.repeat(20000)
  metrics['distill.plain'] = { medianMs: await timed(() => distillHtml(plainBody), 20), pageBytes: plainBody.length, runs: 20 }
  if (metrics['distill.html'].medianMs > 10) {
    notes.push('DISTILL SLOW: median ' + metrics['distill.html'].medianMs.toFixed(3) + ' ms exceeds the 10 ms stop rule')
    if (CHECK) process.exitCode = 1
  }

  const cachePath = join(ROOT, 'lib', 'result-cache.js')
  if (existsSync(cachePath)) {
    const { createSearchCache } = await import(new URL('../lib/result-cache.js', import.meta.url).href)
    const cache = createSearchCache({ ttlMs: 60_000, maxEntries: 50 })
    const t0 = process.hrtime.bigint()
    for (let i = 0; i < 500; i += 1) {
      await cache.peak('k' + i, async () => ({ result: { sources: [{ url: 'https://m.test/' + i }] }, backend: 'x', attempts: [] }))
    }
    metrics['cache.size500'] = { entries: cache.size(), fillMs: Number(process.hrtime.bigint() - t0) / 1e6, capped: cache.size() <= 50 }
  } else {
    notes.push('cache module absent (baseline) — cache.* metrics skipped')
  }

  const report = { node: process.version, platform: process.platform, metrics, notes }
  const rows = Object.entries(metrics).map(([name, m]) => {
    if (m.medianMs !== undefined) return name + ': median ' + m.medianMs.toFixed(3) + ' ms (' + m.runs + ' runs' + (m.pageBytes ? ', page ' + (m.pageBytes / 1024).toFixed(0) + 'KB' : '') + ')'
    if (m.wallMs !== undefined) return name + ': wall ' + m.wallMs.toFixed(1) + ' ms, engineCalls ' + m.engineCalls
    if (m.entries !== undefined) return name + ': entries=' + m.entries + ' (cap 50), fill ' + m.fillMs.toFixed(2) + ' ms'
    return name + ': ' + JSON.stringify(m)
  })
  console.log(rows.join('\n'))
  for (const note of notes) console.log('# ' + note)
  if (JSON_OUT) {
    const out = JSON_OUT.startsWith('bench/') ? join(ROOT, JSON_OUT) : JSON_OUT
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(report, null, 2))
    console.log('# wrote ' + out)
  }
  if (CHECK) {
    if (notes.some((n) => n.startsWith('EQUIVALENCE FAIL'))) process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
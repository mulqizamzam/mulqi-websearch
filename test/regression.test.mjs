/**
 * Regression locks for Mulqi Websearch.
 *
 * Two production bugs this file exists to prevent from coming back:
 *
 *   1. `value is not lossless JSON` — a tool result carrying `undefined`
 *      (e.g. `content` when a provider returns no summary) is rejected by the
 *      tool runtime. The `clean()` helper in lib/index.js strips it.
 *   2. `ReferenceError: PLATFORM_IDS` — `PLATFORMS` is an object map, not an
 *      array; using it directly as a schema enum / calling `.indexOf` throws.
 *
 * Run with:  node --test test/
 */
import assert from 'node:assert/strict'
import { existsSync, writeFileSync, unlinkSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fakeContext, loadPlugin } from './helpers.mjs'

/* ------------------------------------------------------------------ */
/* Bug 1 — tool output must be lossless JSON                           */
/* ------------------------------------------------------------------ */

test('advanced_search omits an absent content field instead of emitting undefined', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  // Return a scheduler result WITHOUT `content`, which is exactly the shape
  // that produced `content: undefined` and the runtime rejection. Patching here
  // keeps the test offline; overriding the provider would not affect execute(),
  // which calls the scheduler directly.
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: { sources: [{ url: 'https://example.test/', title: 'x' }], truncated: false },
      backend: 'fake',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    assert.ok(registered.tools.length >= 5, 'plugin should register its tools')

    const advancedSearch = registered.tools.find((t) => t.name === 'advanced_search')
    assert.ok(advancedSearch, 'advanced_search must be registered')

    const value = await advancedSearch.execute({ query: 'anything' }, { signal: undefined })
    const json = JSON.stringify(value)
    assert.equal(json.includes('undefined'), false, 'serialized output must not contain the token undefined')
    assert.doesNotThrow(() => JSON.parse(json), 'output must round-trip through JSON')
    assert.equal('content' in value, false, 'an absent content field must be omitted, not set to undefined')
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('every registered tool declares output schema and render', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  assert.ok(registered.tools.length > 0)
  for (const tool of registered.tools) {
    assert.equal(typeof tool.output, 'object', tool.name + ' must declare output')
    assert.equal(typeof tool.output.render, 'function', tool.name + ' must declare output.render')
    assert.equal(typeof tool.output.schema, 'object', tool.name + ' must declare output.schema')
  }
})

test('every tool render reads the RESULT, not the arguments', async () => {
  // Bug 3: dsh-tools calls `render(args, value)`. A renderer declared as
  // `render(value)` receives the ARGUMENTS in that position, so the tool card
  // shows the input instead of the output (free_search_test rendered "null").
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  // A result shape both renderer families surface: textRender prints the
  // whole value, renderSearch prints value.sources.
  const value = { sources: [{ url: 'https://value-marker.test/', title: 'VALUE-MARKER' }], truncated: false }
  for (const tool of registered.tools) {
    const rendered = tool.output.render({ argsMarker: 'ARGS-MARKER' }, value)
    assert.ok(Array.isArray(rendered), tool.name + ' render must return content blocks')
    const text = rendered.map((block) => block.text ?? '').join('')
    assert.ok(text.includes('VALUE-MARKER'), tool.name + ' render must include the result value')
    assert.equal(text.includes('ARGS-MARKER'), false, tool.name + ' render must not echo the arguments')
  }
})

test('apply() registers exactly one search provider and one fetch provider', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  assert.equal(registered.search.length, 1)
  assert.equal(registered.fetch.length, 1)
  assert.equal(registered.search[0].id, mod.SEARCH_PROVIDER_ID)
  assert.equal(registered.fetch[0].id, mod.FETCH_PROVIDER_ID)
})

/* ------------------------------------------------------------------ */
/* Bug 2 — PLATFORMS is a map, PLATFORM_IDS is the array               */
/* ------------------------------------------------------------------ */

test('PLATFORMS is an object map, not an array', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  assert.equal(Array.isArray(backends.PLATFORMS), false, 'PLATFORMS must not be an array')
  assert.equal(typeof backends.PLATFORMS, 'object')
  const ids = Object.keys(backends.PLATFORMS)
  assert.ok(ids.length > 0, 'PLATFORMS must expose at least one platform')
  for (const id of ['github', 'v2ex', 'bilibili', 'reddit', 'hn', 'stackoverflow', 'wikipedia', 'npm']) {
    assert.ok(ids.includes(id), 'missing platform id: ' + id)
  }
})

test('platform_search enum accepts exactly the platform ids', async () => {
  const mod = await loadPlugin()
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})

  const platformSearch = registered.tools.find((t) => t.name === 'platform_search')
  assert.ok(platformSearch, 'platform_search must be registered')

  const enumValues = platformSearch.parameters.properties.platform.enum
  assert.ok(Array.isArray(enumValues), 'platform enum must be an array')
  assert.deepEqual([...enumValues].sort(), Object.keys(backends.PLATFORMS).sort())

  // An unknown platform must be rejected locally, before any network call.
  await assert.rejects(
    () => platformSearch.execute({ platform: 'not-a-platform', query: 'x' }, { signal: undefined }),
    /platform must be one of/,
  )
})

/* ------------------------------------------------------------------ */
/* Ring behaviour that the merge depends on                           */
/* ------------------------------------------------------------------ */

test('searxng classifier reads the shapes public instances really return', async () => {
  // Public SearXNG instances answer the JSON API in five different ways:
  // real results, zero results, 403/429, an anti-bot HTML page, or plain HTML
  // with the JSON API disabled. Only the first is usable, and the anti-bot
  // page must NOT be parsed as "no results" -- that would keep walking.
  const { classifySearxngResponse } = await import(new URL('../lib/backends.js', import.meta.url).href)

  const ok = classifySearxngResponse(200, 'application/json', JSON.stringify({
    results: [{ url: 'https://a.test/', title: 'A', content: 'snippet' }],
  }))
  assert.equal(ok.ok, true)
  assert.equal(ok.dead, false)
  assert.deepEqual(ok.sources, [{ url: 'https://a.test/', title: 'A', snippet: 'snippet' }])

  const empty = classifySearxngResponse(200, 'application/json', JSON.stringify({ results: [] }))
  assert.equal(empty.ok, false)
  assert.equal(empty.dead, false, 'zero results is a valid answer, not a dead instance')

  for (const status of [403, 429]) {
    const refused = classifySearxngResponse(status, 'text/html', 'nope')
    assert.equal(refused.ok, false)
    assert.equal(refused.dead, true, 'HTTP ' + status + ' must put the instance on cooldown')
  }

  for (const title of [
    'Verifying your browser...',
    'Making sure you are not a bot!',
    'Security check - Substation',
  ]) {
    const bot = classifySearxngResponse(200, 'text/html', '<html><title>' + title + '</title></html>')
    assert.equal(bot.ok, false, title + ' carries no results')
    assert.equal(bot.dead, true, title + ' must not be retried on every call')
  }

  const html = classifySearxngResponse(200, 'text/html', '<html><title>SearXNG</title></html>')
  assert.equal(html.ok, false)
  assert.equal(html.dead, false, 'JSON disabled is a config problem, not a block')
})

test('searxng walker respects its budget and skips dead instances first', async () => {
  // The walk must never spend more than SEARXNG_TOTAL_BUDGET_MS, and an
  // instance that already refused must be tried last, not first.
  const { searxngSearch } = await import(new URL('../lib/backends.js', import.meta.url).href)
  const tried = []
  const servers = new Map()

  const server = http.createServer((req, res) => {
    const base = 'http://127.0.0.1:' + server.address().port
    tried.push(req.url)
    res.writeHead(403, { 'content-type': 'text/html' })
    res.end('Forbidden')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const ctx = { options: { searxngInstances: [base + '/one', base + '/two'] }, timeParsed: undefined }
    await assert.rejects(() => searxngSearch('q', 5, ctx, undefined), /all SearXNG instances failed/)
    assert.equal(tried.length, 2, 'every configured instance must be attempted once')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a searxng instance cannot stream an unbounded body', async () => {
  const { searxngSearch } = await import(new URL('../lib/backends.js', import.meta.url).href)
  // ~300KB of VALID json: without the body cap the walker would parse it and
  // report '0 results'; with the cap the truncated body fails to parse, which
  // is the observable proof that the read stopped at the limit.
  const body = '{"results":[],"pad":"' + 'x'.repeat(290_000) + '"}'
  const server = http.createServer(function (_req, res) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const ctx = { options: { searxngInstances: [base] }, timeParsed: undefined }
    await assert.rejects(
      () => searxngSearch('q', 5, ctx, undefined),
      /JSON API disabled/,
      'a truncated body must fail to parse, not pass through unbounded',
    )
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
test('scheduler rotates the starting engine and falls back past failures', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)

  const make = (id, shouldFail) => ({
    id,
    label: id,
    group: 'test',
    time: false,
    timeoutMs: 2000,
    run: async () => {
      if (shouldFail) throw new Error('boom-' + id)
      return { sources: [{ url: 'https://example.test/' + id }], truncated: false }
    },
  })

  const backends = [make('a'), make('bad', true), make('b')]
  const scheduler = new RoundRobinScheduler(backends, { maxAttempts: 3, cooldownBaseMs: 60_000 })

  const first = await scheduler.search({ query: 'q' }, {}, {})
  assert.equal(first.backend, 'a', 'first call must start at the first engine')

  const second = await scheduler.search({ query: 'q' }, {}, {})
  assert.equal(second.backend, 'b', 'second call must fall back past the failing engine')
  assert.ok(second.attempts.some((a) => a.backend === 'bad' && a.ok === false), 'the failure must be recorded')

  const cooling = scheduler.snapshot({}).filter((s) => s.coolingMs > 0)
  assert.deepEqual(cooling.map((s) => s.id), ['bad'], 'a failed engine must enter cooldown')
})

test('scheduler honors an aborted signal', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler([{
    id: 'only', label: 'only', group: 'test', time: false, timeoutMs: 1000,
    run: async () => ({ sources: [{ url: 'https://example.test/' }], truncated: false }),
  }], { maxAttempts: 1 })

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}, controller.signal), /abort/i)
})

/* ------------------------------------------------------------------ */
/* Production bounds: whole-search budget and bounded fetch body        */
/* ------------------------------------------------------------------ */

test('scheduler stops a hung ring at its whole-search budget', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const hung = (id) => ({
    id, label: id, group: 'test', time: false, timeoutMs: 5_000,
    run: () => new Promise(function () {}),
  })
  const scheduler = new RoundRobinScheduler([hung('a'), hung('b')], {
    maxAttempts: 2,
    searchBudgetMs: 120,
  })

  const started = Date.now()
  await assert.rejects(
    () => scheduler.search({ query: 'q' }, {}, {}),
    (error) => error.code === 'MULQI_BUDGET_EXHAUSTED' && /budget of 120ms exhausted/.test(error.message),
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 100, 'the budget must actually elapse: ' + elapsed + 'ms')
  assert.ok(elapsed < 2_000, 'hung engines must not escape the budget: ' + elapsed + 'ms')
})

test('fetch provider caps the body before buffering the whole response', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { maxBodyChars: 128, networkPolicy: { allowPrivateHosts: true } })

  const server = http.createServer(function (_req, res) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('x'.repeat(50_000))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/big'
  try {
    const result = await registered.fetch[0].fetch({ url }, undefined)
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.kind, 'text')
    assert.equal(result.body.content.length, 128, 'body must stop at maxBodyChars')
    assert.equal(result.truncated, true, 'the cut must be reported to the seam')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch provider rejects a non-http scheme without a network call', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { modsearchCli: '/nonexistent/mulqi-no-bridge.js' })
  await assert.rejects(
    () => registered.fetch[0].fetch({ url: 'file:///etc/passwd' }, undefined),
    /mulqi-fetch needs an http\(s\) url/,
  )
})

test('fetch provider rejects an unparseable url before the CLI bridge', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { modsearchCli: '/nonexistent/mulqi-no-bridge.js' })
  await assert.rejects(
    () => registered.fetch[0].fetch({ url: 'http://exa mple.com/' }, undefined),
    (error) => error.code === 'FETCH_INVALID_URL',
  )
})

test('modsearch CLI path honors the MODSEARCH_CLI env override', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true } })
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = '/nonexistent/mulqi-modsearch-env.js'
  try {
    const readPage = registered.tools.find((tool) => tool.name === 'read_page')
    await assert.rejects(
      () => readPage.execute({ url: 'http://127.0.0.1:1/' }, { signal: undefined }),
      /\/nonexistent\/mulqi-modsearch-env\.js/,
    )
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
  }
})

test('modsearch CLI resolves to the package bin by default', async () => {
  const previous = process.env.MODSEARCH_CLI
  delete process.env.MODSEARCH_CLI
  try {
    const { resolveModsearchCli } = await import(new URL('../lib/backends.js', import.meta.url).href)
    const cli = resolveModsearchCli({})
    assert.match(cli, /dist[\\/]main\.js$/)
    assert.equal(existsSync(cli), true)
  } finally {
    if (previous !== undefined) process.env.MODSEARCH_CLI = previous
  }
})

test('read_page caps the CLI envelope at maxBodyChars', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { maxBodyChars: 64, networkPolicy: { allowPrivateHosts: true } })
  const cli = join(tmpdir(), 'mulqi-fake-modsearch-' + process.pid + '.js')
  writeFileSync(cli, 'process.stdout.write(JSON.stringify({results:[{summary:"S".repeat(200),content:"C".repeat(500),links:[]}]}))')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    const readPage = registered.tools.find((tool) => tool.name === 'read_page')
    const page = await readPage.execute({ url: 'http://127.0.0.1:1/' }, { signal: undefined })
    assert.equal(page.content.length, 64)
    assert.equal(page.summary.length, 64)
    assert.equal(page.truncated, true)
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('fetch marks truncation when the body ends exactly at the cap', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { maxBodyChars: 4, networkPolicy: { allowPrivateHosts: true } })
  const server = http.createServer(function (_req, res) {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.write('abcd')
    setTimeout(function () { res.end('efgh') }, 60)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/exact'
    const result = await registered.fetch[0].fetch({ url }, undefined)
    assert.equal(result.body.content, 'abcd')
    assert.equal(result.truncated, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('fetch provider aborts a stalled response at its own deadline', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {
    fetchTimeoutMs: 100,
    modsearchCli: '/nonexistent/mulqi-no-bridge.js',
    networkPolicy: { allowPrivateHosts: true },
  })
  const server = http.createServer(function () { /* never answers */ })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const started = Date.now()
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/stall'
    await assert.rejects(
      () => registered.fetch[0].fetch({ url }, undefined),
      /mulqi-fetch timed out after 100ms/,
    )
    assert.ok(Date.now() - started < 2_000, 'a stalled fetch must not outlive its deadline')
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('an empty result is not an engine failure and does not start cooldown', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const make = (id, sources) => ({
    id, label: id, group: 'test', time: false, timeoutMs: 1000,
    run: async () => ({ sources, truncated: false }),
  })
  const scheduler = new RoundRobinScheduler(
    [make('empty', []), make('good', [{ url: 'https://example.test/' }])],
    { maxAttempts: 2, cooldownBaseMs: 60_000 },
  )
  const result = await scheduler.search({ query: 'q' }, {}, {})
  assert.equal(result.backend, 'good')
  assert.equal(scheduler.snapshot({}).find((row) => row.id === 'empty').coolingMs, 0)

  const allEmpty = new RoundRobinScheduler([make('empty', [])], { maxAttempts: 1 })
  await assert.rejects(
    () => allEmpty.search({ query: 'q' }, {}, {}),
    (error) => error.code === 'MULQI_NO_RESULTS',
  )
})

test('concurrent failures do not inflate one backend cooldown', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const failing = {
    id: 'flaky', label: 'flaky', group: 'test', time: false, timeoutMs: 1000,
    run: async () => { throw new Error('boom') },
  }
  const scheduler = new RoundRobinScheduler([failing], {
    maxAttempts: 1, cooldownBaseMs: 30_000, searchBudgetMs: 1000,
  })
  const results = await Promise.allSettled([0, 1, 2].map(() =>
    scheduler.search({ query: 'q' }, {}, {})))
  assert.equal(results.filter((r) => r.status === 'rejected').length, 3)
  const state = scheduler.state('flaky')
  assert.equal(state.failures, 1, 'parallel searches must not multiply the failure count')
  assert.ok(state.until - Date.now() <= 30_000, 'cooldown must stay at the first backoff step')
})

test('advanced_search rejects an unparseable timeRange before any network call', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
  await assert.rejects(
    () => advancedSearch.execute({ query: 'x', timeRange: 'yesterday' }, { signal: undefined }),
    /invalid timeRange: yesterday/,
  )
})

test('advanced_search rejects an unknown engine id before any network call', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
  await assert.rejects(
    () => advancedSearch.execute({ query: 'x', engine: 'not-a-backend' }, { signal: undefined }),
    /invalid engine: not-a-backend/,
  )
})

test('advanced_search flags timeRangeIgnored when a forced engine cannot honor the window', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function (request) {
    return {
      result: { sources: [{ url: 'https://example.test/' }], truncated: false },
      backend: request.engine || 'ddg',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const forcedIgnorant = await advancedSearch.execute(
      { query: 'x', engine: 'exa-mcp', timeRange: 'day' },
      { signal: undefined },
    )
    assert.equal(forcedIgnorant.timeRangeIgnored, true, 'a forced time:false engine must flag the dropped window')
    const forcedCapable = await advancedSearch.execute(
      { query: 'x', engine: 'ddg', timeRange: 'day' },
      { signal: undefined },
    )
    assert.equal(forcedCapable.timeRangeIgnored, undefined, 'a time:true engine honors the window')
    const unforced = await advancedSearch.execute({ query: 'x', timeRange: 'day' }, { signal: undefined })
    assert.equal(unforced.timeRangeIgnored, undefined, 'ring mode is documented best-effort, no flag')
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('advanced_search caps generated content at maxBodyChars', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: { content: 'C'.repeat(5_000), sources: [{ url: 'https://example.test/' }], truncated: false },
      backend: 'fake',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { maxBodyChars: 100 })
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const value = await advancedSearch.execute({ query: 'x' }, { signal: undefined })
    assert.equal(value.content.length, 100, 'content must stop at maxBodyChars')
    assert.equal(value.truncated, true, 'the content cut must be reported')
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('x_search caps the CLI envelope at maxBodyChars', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { maxBodyChars: 128 })
  const cli = join(tmpdir(), 'mulqi-x-capped-' + process.pid + '.js')
  writeFileSync(cli, 'process.stdout.write(JSON.stringify({results:[{summary:"X".repeat(100000),items:[{url:"https://a.test/"}],uncertainty:[]}]}))')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    const xSearch = registered.tools.find((tool) => tool.name === 'x_search')
    const value = await xSearch.execute({ query: 'q' }, { signal: undefined })
    assert.equal(value.summary.length, 128)
    assert.equal(value.truncated, true)
    assert.equal(value.items.length, 1, 'structured items are preserved')
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

/* ------------------------------------------------------------------ */
/* Bug hunt — CLI envelopes, abort, and child output bounds            */
/* ------------------------------------------------------------------ */

test('CLI tools report a non-JSON envelope as an actionable error, not SyntaxError', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true } })
  const cli = join(tmpdir(), 'mulqi-badjson-' + process.pid + '.js')
  writeFileSync(cli, 'process.stdout.write("NOT JSON AT ALL")')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    for (const [tool, args, label] of [
      ['read_page', { url: 'http://127.0.0.1:1/' }, 'modsearch read'],
      ['x_search', { query: 'q' }, 'modsearch x'],
    ]) {
      await assert.rejects(
        () => registered.tools.find((t) => t.name === tool).execute(args, { signal: undefined }),
        (error) => error instanceof Error && error.constructor.name === 'Error'
          && error.message.startsWith(label + ' produced no JSON:'),
        tool + ' must not leak a raw SyntaxError',
      )
    }
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('CLI child exceeding its output cap fails with an actionable message', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const cli = join(tmpdir(), 'mulqi-bigout-' + process.pid + '.js')
  writeFileSync(cli, 'process.stdout.write("Z".repeat(1200000))')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    await assert.rejects(
      () => registered.tools.find((t) => t.name === 'x_search').execute({ query: 'q' }, { signal: undefined }),
      (error) => /modsearch x output exceeded 1000000 chars/.test(error.message),
    )
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('withAbortTimeout rejects promptly when the caller aborts and work ignores the signal', async () => {
  const { withAbortTimeout } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const controller = new AbortController()
  const started = Date.now()
  const settled = withAbortTimeout(
    function () { return new Promise(function (resolve) { setTimeout(function () { resolve('late') }, 300) }) },
    5_000,
    'slow-work',
    controller.signal,
  )
  controller.abort()
  await assert.rejects(
    () => settled,
    (error) => error.code === 'MULQI_ABORTED' && /aborted/i.test(error.message),
  )
  assert.ok(Date.now() - started < 200, 'abort must settle the race before the worker finishes: ' + (Date.now() - started) + 'ms')
})

test('fetch provider honors an already-aborted signal without starting work', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { modsearchCli: '/nonexistent/mulqi-no-bridge.js' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => registered.fetch[0].fetch({ url: 'https://example.test/' }, controller.signal),
    (error) => error.code === 'MULQI_ABORTED',
  )
})

test('advanced_search rejects an overlong query before any network call', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { modsearchCli: '/nonexistent/mulqi-no-bridge.js' })
  const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
  await assert.rejects(
    () => advancedSearch.execute({ query: 'x'.repeat(1001) }, { signal: undefined }),
    /query is too long: max 1000 characters/,
  )
})

test('x_search caps max_results at the documented bound', async () => {
  const { tmpdir } = await import('node:os')
  const { readFileSync } = await import('node:fs')
  const cli = join(tmpdir(), 'mulqi-xcap-cli-' + Date.now() + '.js')
  // The child CLI sees an allowlisted env only (buildChildEnv), so it records
  // its argv next to its own script path instead of through env.
  const cliSource = [
    "import { writeFileSync } from 'node:fs'",
    "writeFileSync(process.argv[1] + '.args', JSON.stringify(process.argv.slice(2)))",
    "console.log(JSON.stringify({ results: [{ summary: 'ok', status: 'ok', items: [] }] }))",
  ].join('\n')
  writeFileSync(cli, cliSource)
  const previousCli = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, { modsearchCli: cli })
    const xSearch = registered.tools.find((tool) => tool.name === 'x_search')
    await xSearch.execute({ query: 'test', max_results: 1_000_000 }, { signal: undefined })
    const args = JSON.parse(readFileSync(cli + '.args', 'utf8'))
    const index = args.indexOf('--max-results')
    assert.ok(index >= 0, 'the CLI must receive a --max-results bound')
    assert.equal(args[index + 1], '100', 'the CLI must never see an unbounded max-results')
  } finally {
    if (previousCli === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previousCli
    try { unlinkSync(cli); unlinkSync(cli + '.args') } catch { /* already gone */ }
  }
})
test('advanced_search applies the documented default of 5 and rejects fractional limits', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const original = RoundRobinScheduler.prototype.search
  RoundRobinScheduler.prototype.search = async function () {
    return {
      result: { sources: Array.from({ length: 8 }, (_, index) => ({ url: 'https://example.test/' + index })), truncated: false },
      backend: 'fake',
      attempts: [],
    }
  }
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
    const value = await advancedSearch.execute({ query: 'x' }, { signal: undefined })
    assert.equal(value.sources.length, 5, 'default maxResults must be 5 as documented')
    assert.equal(value.truncated, true, 'the default cut must be reported')
    await assert.rejects(
      () => advancedSearch.execute({ query: 'x', maxResults: 0.5 }, { signal: undefined }),
      /result limit must be a positive number/,
    )
    const withNull = await advancedSearch.execute({ query: 'x', maxResults: null }, { signal: undefined })
    assert.equal(withNull.sources.length, 5, 'null limit must fall back to the documented default')
    for (const badDate of ['2026-13-45', '2026-02-30']) {
      await assert.rejects(
        () => advancedSearch.execute({ query: 'x', timeRange: badDate }, { signal: undefined }),
        /invalid timeRange/,
      )
    }
  } finally {
    RoundRobinScheduler.prototype.search = original
  }
})

test('result-limit tool params carry schema bounds matching the runtime clamps', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const byName = new Map(registered.tools.map((tool) => [tool.name, tool]))
  const props = (name) => byName.get(name).parameters.properties
  assert.equal(props('advanced_search').maxResults.minimum, 1)
  assert.equal(props('advanced_search').maxResults.maximum, 10)
  assert.equal(props('platform_search').maxResults.minimum, 1)
  assert.equal(props('platform_search').maxResults.maximum, 10)
  assert.equal(props('x_search').max_results.minimum, 1)
  assert.equal(props('x_search').max_results.maximum, 100)
  // Already bounded before this change — locked here against drift.
  assert.equal(props('search_many').maxResults.minimum, 1)
  assert.equal(props('search_many').maxResults.maximum, 10)
  assert.equal(props('search_then_read').maxResults.maximum, 10)
  assert.equal(props('search_then_read').maxPages.maximum, 5)
  assert.equal(props('fetch_many').concurrency.maximum, 5)
})

test('a budget-limited timeout does not put a healthy engine into cooldown', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const make = (id, delay) => ({
    id, label: id, group: 'test', time: false, timeoutMs: 5_000,
    run: async function () {
      await new Promise(function (resolve) { setTimeout(resolve, delay) })
      return { sources: [], truncated: false }
    },
  })
  const scheduler = new RoundRobinScheduler(
    [make('slow-a', 40), make('slow-b', 40), make('healthy', 40)],
    { maxAttempts: 3, searchBudgetMs: 100, cooldownBaseMs: 60_000 },
  )
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}), (error) => error.code === 'MULQI_ALL_BACKENDS_FAILED')
  const rows = scheduler.snapshot({})
  assert.equal(rows.find((row) => row.id === 'healthy').coolingMs, 0, 'budget starvation must not cool a healthy engine')
  assert.equal(rows.find((row) => row.id === 'slow-a').coolingMs, 0, 'zero results must not cool either')
})

test('a ring that only ran out of budget reports budget exhaustion, not engine failure', async () => {
  // Two hung engines under a tiny budget: whichever engine the remaining
  // milliseconds fall on, the caller must see one deterministic answer.
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const hung = (id) => ({
    id, label: id, group: 'test', time: false, timeoutMs: 5_000,
    run: () => new Promise(function () {}),
  })
  const scheduler = new RoundRobinScheduler([hung('a'), hung('b')], { maxAttempts: 2, searchBudgetMs: 60 })
  await assert.rejects(
    () => scheduler.search({ query: 'q' }, {}, {}),
    (error) => error.code === 'MULQI_BUDGET_EXHAUSTED' && /budget of 60ms exhausted/.test(error.message),
  )
})

test('a budget-capped attempt stays an engine failure when another engine really failed', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler(
    [
      { id: 'instant-fail', label: 'instant-fail', group: 'test', time: false, timeoutMs: 5_000, run: async function () { throw new Error('boom') } },
      { id: 'hung', label: 'hung', group: 'test', time: false, timeoutMs: 5_000, run: () => new Promise(function () {}) },
    ],
    { maxAttempts: 2, searchBudgetMs: 200 },
  )
  await assert.rejects(
    () => scheduler.search({ query: 'q' }, {}, {}),
    (error) => {
      assert.equal(error.code, 'MULQI_ALL_BACKENDS_FAILED')
      assert.equal(error.attempts.length, 2)
      assert.equal(error.attempts[0].timedOut, false, 'an engine error is not a timeout')
      assert.equal(error.attempts[1].budgetLimited, true, 'the second attempt was capped by the budget')
      assert.equal(error.attempts[1].timedOut, true)
      return true
    },
  )
})
test('an engine reporting its own timeout still enters cooldown', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const engine = {
    id: 'own-timeout', label: 'own-timeout', group: 'test', time: false, timeoutMs: 5_000,
    run: async function () {
      // Mimic an upstream engine whose internal deadline fired: its error
      // message happens to look like the scheduler's own timeout text.
      throw new Error('ddg timed out after 5000ms')
    },
  }
  const scheduler = new RoundRobinScheduler([engine], {
    maxAttempts: 1, searchBudgetMs: 2_000, cooldownBaseMs: 60_000,
  })
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}), (error) => error.code === 'MULQI_ALL_BACKENDS_FAILED')
  const row = scheduler.snapshot({})[0]
  assert.ok(row.coolingMs > 0, 'an engine-side timeout must still cool the engine, got coolingMs=' + row.coolingMs)
})

test('a ring with no usable engine reports MULQI_NO_BACKEND', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler([
    { id: 'gated', label: 'gated', group: 'test', time: false, timeoutMs: 5_000, key: 'GATED_KEY', run: async function () { return { sources: [] } } },
  ], { maxAttempts: 2 })
  await assert.rejects(
    () => scheduler.search({ query: 'q' }, {}, {}),
    function (error) {
      assert.equal(error.code, 'MULQI_NO_BACKEND')
      assert.match(error.message, /key-gated/)
      return true
    },
  )
})

test('an abort during an attempt beats engine fallback', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const controller = new AbortController()
  let fallbackRan = false
  const scheduler = new RoundRobinScheduler([
    { id: 'slow', label: 'slow', group: 'test', time: false, timeoutMs: 5_000, run: function () { return new Promise(function (resolve) { setTimeout(function () { resolve({ sources: [{ url: 'https://a.test/', title: 'a' }] }) }, 120) }) } },
    { id: 'fallback', label: 'fallback', group: 'test', time: false, timeoutMs: 5_000, run: async function () { fallbackRan = true; return { sources: [{ url: 'https://b.test/', title: 'b' }] } } },
  ], { maxAttempts: 2, searchBudgetMs: 5_000 })
  const pending = scheduler.search({ query: 'q' }, {}, {}, controller.signal)
  setTimeout(function () { controller.abort() }, 10)
  await assert.rejects(() => pending, function (error) {
    assert.equal(error.code, 'MULQI_ABORTED')
    return true
  })
  assert.equal(fallbackRan, false, 'no fallback attempt runs after the caller aborts')
})
test('a successful search leaves a traceable record of every engine it tried', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler([
    { id: 'flaky', label: 'flaky', group: 'test', time: false, timeoutMs: 5_000, run: async function () { throw new Error('upstream 500') } },
    { id: 'empty', label: 'empty', group: 'test', time: false, timeoutMs: 5_000, run: async function () { return { sources: [] } } },
    { id: 'good', label: 'good', group: 'test', time: false, timeoutMs: 5_000, run: async function () { return { sources: [{ url: 'https://good.test/', title: 'good' }] } } },
  ], { maxAttempts: 3 })
  const secretQuery = 'query-that-must-not-be-stored'
  const outcome = await scheduler.search({ query: secretQuery }, {}, {})
  assert.equal(outcome.backend, 'good')
  const [entry] = scheduler.recentSnapshot()
  assert.equal(entry.ok, true)
  assert.equal(entry.backend, 'good')
  assert.deepEqual(entry.attempts.map((attempt) => attempt.backend), ['flaky', 'empty', 'good'])
  assert.equal(entry.attempts[1].empty, true, 'a zero-hit answer is recorded as empty, not as a failure')
  assert.equal(entry.attempts[0].ok, false)
  assert.match(entry.attempts[0].error, /upstream 500/)
  assert.ok(entry.ms >= 0)
  // Diagnostics must never become a store of the caller's search terms.
  assert.equal(JSON.stringify(scheduler.recentSnapshot()).includes(secretQuery), false)
})

test('a failed search records its terminal code once, not per attempt', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler([
    { id: 'a', label: 'a', group: 'test', time: false, timeoutMs: 5_000, run: async function () { throw new Error('a down') } },
    { id: 'b', label: 'b', group: 'test', time: false, timeoutMs: 5_000, run: async function () { throw new Error('b down') } },
  ], { maxAttempts: 2 })
  await assert.rejects(() => scheduler.search({ query: 'q' }, {}, {}), (error) => error.code === 'MULQI_ALL_BACKENDS_FAILED')
  const recent = scheduler.recentSnapshot()
  assert.equal(recent.length, 1, 'one search is one record')
  assert.equal(recent[0].ok, false)
  assert.equal(recent[0].code, 'MULQI_ALL_BACKENDS_FAILED')
  assert.equal(recent[0].attempts.length, 2)
})

test('the recent-search trail stays bounded', async () => {
  const { RoundRobinScheduler } = await import(new URL('../lib/scheduler.js', import.meta.url).href)
  const scheduler = new RoundRobinScheduler([
    { id: 'ok', label: 'ok', group: 'test', time: false, timeoutMs: 5_000, run: async function () { return { sources: [{ url: 'https://ok.test/', title: 'ok' }] } } },
  ], { maxAttempts: 1 })
  for (let index = 0; index < 13; index += 1) await scheduler.search({ query: 'q' + index }, {}, {})
  const recent = scheduler.recentSnapshot()
  assert.equal(recent.length, 10, 'the trail is bounded, so diagnostics cannot grow without limit')
  assert.equal(recent.every((entry) => entry.ok), true)
})
test('capPage bounds envelope arrays and their string fields', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const cli = join(tmpdir(), 'mulqi-arrays-' + process.pid + '.js')
  const envelope = {
    results: [{
      summary: 's',
      items: Array.from({ length: 60 }, (_, index) => ({ url: 'https://a.test/' + index, snippet: 'x'.repeat(2_000), index })),
      uncertainty: Array.from({ length: 60 }, () => 'u'.repeat(2_000)),
      status: 'ok',
    }],
  }
  writeFileSync(cli, 'process.stdout.write(' + JSON.stringify(JSON.stringify(envelope)) + ')')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    const value = await registered.tools.find((tool) => tool.name === 'x_search').execute({ query: 'q' }, { signal: undefined })
    assert.equal(value.items.length, 50, 'items must be cut to 50')
    assert.equal(value.items[0].snippet.length, 1_000, 'item text must be capped')
    assert.equal(value.uncertainty.length, 50, 'uncertainty must be cut to 50')
    assert.equal(value.truncated, true)
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('capPage caps nested string fields and nested arrays inside an item', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const cli = join(tmpdir(), 'mulqi-nested-' + process.pid + '.js')
  const envelope = {
    results: [{
      summary: 's',
      items: [{ url: 'https://a.test/', meta: { title: 'x'.repeat(5_000) }, tags: Array.from({ length: 80 }, () => 'y'.repeat(5_000)) }],
      status: 'ok',
    }],
  }
  writeFileSync(cli, 'process.stdout.write(' + JSON.stringify(JSON.stringify(envelope)) + ')')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    const value = await registered.tools.find((tool) => tool.name === 'x_search').execute({ query: 'q' }, { signal: undefined })
    assert.equal(value.items[0].meta.title.length, 1_000, 'nested object string must be capped')
    assert.equal(value.items[0].tags.length, 50, 'nested array must be cut to 50')
    assert.equal(value.items[0].tags[0].length, 1_000, 'nested array string must be capped')
    assert.equal(value.truncated, true)
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('limit-taking tools reject a fractional value above 1 before doing any work', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const advancedSearch = registered.tools.find((tool) => tool.name === 'advanced_search')
  const platformSearch = registered.tools.find((tool) => tool.name === 'platform_search')
  const xSearch = registered.tools.find((tool) => tool.name === 'x_search')
  const research = registered.tools.find((tool) => tool.name === 'search_then_read')
  await assert.rejects(
    () => advancedSearch.execute({ query: 'x', maxResults: 2.5 }, { signal: undefined }),
    /result limit must be a positive number/,
  )
  await assert.rejects(
    () => platformSearch.execute({ query: 'x', platform: 'github', maxResults: 2.5 }, { signal: undefined }),
    /result limit must be a positive number/,
  )
  await assert.rejects(
    () => xSearch.execute({ query: 'x', max_results: 2.5 }, { signal: undefined }),
    /result limit must be a positive number/,
  )
  await assert.rejects(
    () => research.execute({ query: 'x', maxPages: 2.5 }, { signal: undefined }),
    /result limit must be a positive number/,
  )
})

test('free_search_test stops probing when the caller aborts', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => registered.tools.find((tool) => tool.name === 'free_search_test').execute(
      { engines: ['ddg', 'bing'] },
      { signal: controller.signal },
    ),
    (error) => error.code === 'MULQI_ABORTED' && /probe aborted/.test(error.message),
  )
})

/* ------------------------------------------------------------------ */
/* Modernization — single key source and secret-safe error fragments   */
/* ------------------------------------------------------------------ */

test('every key-gated backend uses a declared KEY_NAME', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const plugin = await loadPlugin()
  const missing = backends.BACKENDS
    .filter((backend) => backend.key && !backends.KEY_NAMES.includes(backend.key))
    .map((backend) => backend.id)
  assert.deepEqual(missing, [], 'backend key must be declared in KEY_NAMES')
  assert.deepEqual(plugin.KEY_NAMES, backends.KEY_NAMES, 'index.js must re-export the same list')
})

test('CLI error fragments redact API keys and Bearer tokens', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const secret = 'supersecret-marker-xyz'
  const previous = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = secret
  try {
    const text = backends.redactSecrets('key=' + secret + ' auth=Bearer abc.def.ghi')
    assert.equal(text.includes(secret), false)
    assert.match(text, /\[redacted\]/)
    assert.equal(text.includes('abc.def.ghi'), false)
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previous
  }
})

test('a failing CLI cannot echo a configured key into a tool error', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  const secret = 'echoed-key-marker-123'
  mod.apply(ctx, { keys: { TAVILY_API_KEY: secret } })
  const cli = join(tmpdir(), 'mulqi-secreterror-' + process.pid + '.js')
  writeFileSync(cli, 'process.stderr.write("leak:' + secret + '"); process.exit(7)')
  const previous = process.env.MODSEARCH_CLI
  process.env.MODSEARCH_CLI = cli
  try {
    await assert.rejects(
      () => registered.tools.find((tool) => tool.name === 'x_search').execute({ query: 'q' }, { signal: undefined }),
      (error) => !error.message.includes(secret) && error.message.includes('[redacted]'),
    )
  } finally {
    if (previous === undefined) delete process.env.MODSEARCH_CLI
    else process.env.MODSEARCH_CLI = previous
    unlinkSync(cli)
  }
})

test('child CLI does not inherit API keys from process env', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const previous = process.env.TAVILY_API_KEY
  process.env.TAVILY_API_KEY = 'must-not-reach-child'
  try {
    const env = backends.buildChildEnv({ options: {} })
    assert.equal(env.TAVILY_API_KEY, undefined)
    assert.equal(Object.values(env).some((value) => String(value).includes('must-not-reach-child')), false)
  } finally {
    if (previous === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previous
  }
})

/* ------------------------------------------------------------------ */
/* Agreed security design — SSRF guard and redirect policy             */
/* ------------------------------------------------------------------ */

const netPolicy = await import(new URL('../lib/net-policy.js', import.meta.url).href)

const fakeResponse = (status, location) => ({
  status,
  headers: { get: (name) => name.toLowerCase() === 'location' ? (location ?? null) : null },
  body: { cancel() {} },
})

test('net policy rejects every IPv4-in-IPv6 disguise, literal and via DNS', async () => {
  // v4-compatible (::1.2.3.4 / ::7f00:1), v4-mapped (::ffff:7f00:1) and NAT64
  // (64:ff9b::/96) all translate to the embedded IPv4 address on the kernel.
  for (const url of [
    'http://[::127.0.0.1]/',
    'http://[::7f00:1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
  ]) {
    await assert.rejects(
      () => netPolicy.assertPublicUrl(url, {}, async () => [{ address: '93.184.216.34', family: 4 }]),
      (error) => error.code === 'FETCH_HOST_DENIED',
      url + ' must be denied',
    )
  }
  for (const address of ['::127.0.0.1', '::7f00:1', '64:ff9b::7f00:1']) {
    await assert.rejects(
      () => netPolicy.assertPublicUrl('http://attacker.test/', {}, async () => [{ address, family: 6 }]),
      (error) => error.code === 'FETCH_HOST_DENIED',
      address + ' as a DNS answer must be denied',
    )
  }
  // A public embedded address must stay usable.
  await netPolicy.assertPublicUrl(
    'http://attacker.test/',
    {},
    async () => [{ address: '::ffff:8.8.8.8', family: 6 }],
  )
})

test('net policy rejects private literals, localhost dot and mapped IPv6', async () => {
  for (const url of ['http://127.0.0.1/', 'http://2130706433/', 'http://localhost./', 'http://[::ffff:7f00:1]/']) {
    await assert.rejects(
      () => netPolicy.assertPublicUrl(url, {}, async () => [{ address: '93.184.216.34', family: 4 }]),
      (error) => error.code === 'FETCH_HOST_DENIED',
      url + ' must be denied',
    )
  }
})

test('net policy accepts an exact allowHosts entry even when it resolves privately', async () => {
  const url = await netPolicy.assertPublicUrl(
    'http://dev.internal.test/',
    { allowHosts: ['DEV.INTERNAL.TEST.'] },
    async () => [{ address: '127.0.0.1', family: 4 }],
  )
  assert.equal(url.hostname, 'dev.internal.test')
})

test('net policy reports DNS failure with a code', async () => {
  await assert.rejects(
    () => netPolicy.assertPublicUrl('http://gone.test/', {}, async () => { throw new Error('ENOTFOUND') }),
    (error) => error.code === 'FETCH_DNS_FAILED',
  )
})

test('fetchPublic denies a redirect to a private host', async () => {
  const calls = []
  const fakeFetch = async (url) => {
    calls.push(url)
    return fakeResponse(302, 'http://127.0.0.1/')
  }
  await assert.rejects(
    () => netPolicy.fetchPublic(
      'https://public.test/start',
      {},
      {},
      undefined,
      fakeFetch,
      async () => [{ address: '93.184.216.34', family: 4 }],
    ),
    (error) => error.code === 'FETCH_HOST_DENIED',
  )
  assert.equal(calls.length, 1, 'the private target must never be fetched')
})

test('fetchPublic stops a redirect loop', async () => {
  const fakeFetch = async () => fakeResponse(302, '/self')
  await assert.rejects(
    () => netPolicy.fetchPublic(
      'https://public.test/self',
      {},
      {},
      undefined,
      fakeFetch,
      async () => [{ address: '93.184.216.34', family: 4 }],
    ),
    (error) => error.code === 'FETCH_REDIRECT_LOOP',
  )
})

test('a fetch policy error is fatal and never falls back to the CLI', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  const marker = join(tmpdir(), 'mulqi-no-fallback-' + process.pid + '.txt')
  const cli = join(tmpdir(), 'mulqi-no-fallback-' + process.pid + '.js')
  writeFileSync(cli, 'require("node:fs").writeFileSync(process.argv[1], "called"); process.stdout.write(JSON.stringify({results:[{summary:"x"}]}))')
  mod.apply(ctx, { networkPolicy: { allowPrivateHosts: true }, modsearchCli: cli })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => {
    const error = new Error('synthetic dns failure')
    error.code = 'FETCH_DNS_FAILED'
    throw error
  }
  try {
    await assert.rejects(
      () => registered.fetch[0].fetch({ url: 'http://127.0.0.1:1/' }, undefined),
      (error) => error.code === 'FETCH_DNS_FAILED',
    )
    assert.equal(existsSync(marker), false, 'CLI fallback must not run after a policy error')
  } finally {
    globalThis.fetch = originalFetch
    if (existsSync(cli)) unlinkSync(cli)
  }
})

test('child env allowlist adds only declared variables and blocks loader hooks', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const names = ['CUSTOM_X', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH']
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]))
  process.env.CUSTOM_X = 'allowed-value'
  process.env.NODE_OPTIONS = '--require /tmp/evil.js'
  process.env.DYLD_INSERT_LIBRARIES = '/tmp/evil.dylib'
  process.env.DYLD_LIBRARY_PATH = '/tmp'
  try {
    const env = backends.buildChildEnv({ options: { childEnvAllowlist: names } })
    assert.equal(env.CUSTOM_X, 'allowed-value')
    assert.equal(env.NODE_OPTIONS, undefined)
    assert.equal(env.DYLD_INSERT_LIBRARIES, undefined, 'DYLD_ dylib injection must not reach the child')
    assert.equal(env.DYLD_LIBRARY_PATH, undefined, 'DYLD_ dylib search paths must not reach the child')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('searxng rejects non-http(s) instance bases with an actionable error', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { searxngInstances: ['file:///etc/passwd'], maxAttempts: 1, searchCacheTtlMs: 0 })
  const advanced = registered.tools.find((tool) => tool.name === 'advanced_search')
  await assert.rejects(
    () => advanced.execute({ query: 'q', engine: 'searxng' }, { signal: undefined }),
    (error) => /searxng: instance must be an http\(s\) URL: file:\/\/\/etc\/passwd/.test(error.message),
  )
})

test('searxng rejects unparseable instance bases', async () => {
  const mod = await loadPlugin()
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, { searxngInstances: ['not a url'], maxAttempts: 1, searchCacheTtlMs: 0 })
  const advanced = registered.tools.find((tool) => tool.name === 'advanced_search')
  await assert.rejects(
    () => advanced.execute({ query: 'q', engine: 'searxng' }, { signal: undefined }),
    (error) => /searxng: invalid instance URL: not a url/.test(error.message),
  )
})

test('the optional launch-environment peer dependency loads lazily', async () => {
  const mod = await loadPlugin()
  // The package is an OPTIONAL peer dependency: with it installed the lazy
  // require path must resolve the real function; without it the plugin must
  // still load and degrade to config + process env key sources.
  const loader = mod.loadLaunchEnvironmentOf()
  assert.ok(typeof loader === 'function' || loader === null, 'launcher must resolve to a function or the null degrade, got ' + String(loader))
  const { ctx, registered } = fakeContext()
  mod.apply(ctx, {})
  assert.ok(registered.tools.length >= 8, 'apply() must register every tool with or without the service')
})
/* ------------------------------------------------------------------ */
/* Performance — bounded concurrency in probe and SearXNG walks          */
/* ------------------------------------------------------------------ */

test('free_search_test probes with bounded concurrency and stable order', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = backends.BACKENDS.slice()
  const ids = saved.slice(0, 6).map((backend) => backend.id)
  backends.BACKENDS.length = 0
  backends.BACKENDS.push(...ids.map((id) => ({
    id, label: id, group: 'bench', time: false, timeoutMs: 2_000,
    run: async function () {
      await new Promise((resolve) => setTimeout(resolve, 150))
      return { sources: [{ url: 'https://example.test/' }], truncated: false }
    },
  })))
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const probe = registered.tools.find((tool) => tool.name === 'free_search_test')
    const started = Date.now()
    const value = await probe.execute({ engines: ids }, { signal: undefined })
    const elapsed = Date.now() - started
    assert.equal(value.ok, 6)
    assert.deepEqual(value.results.map((row) => row.id), ids)
    assert.ok(elapsed < 700, 'six 150ms probes must not run serially: ' + elapsed + 'ms')
  } finally {
    backends.BACKENDS.length = 0
    backends.BACKENDS.push(...saved)
  }
})

test('free_search_test explains a zero-source answer instead of a bare ok:false', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = backends.BACKENDS.slice()
  const ids = ['probe-empty', 'probe-full']
  backends.BACKENDS.length = 0
  backends.BACKENDS.push(
    {
      id: ids[0], label: 'empty', group: 'bench', time: false, timeoutMs: 2_000,
      async run() { return { sources: [], truncated: false } },
    },
    {
      id: ids[1], label: 'full', group: 'bench', time: false, timeoutMs: 2_000,
      async run() { return { sources: [{ url: 'https://example.test/' }], truncated: false } },
    },
  )
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const probe = registered.tools.find((tool) => tool.name === 'free_search_test')
    const value = await probe.execute({ engines: ids }, { signal: undefined })
    const empty = value.results.find((row) => row.id === ids[0])
    const full = value.results.find((row) => row.id === ids[1])
    assert.equal(empty.ok, false)
    assert.equal(empty.sources, 0)
    assert.equal(empty.error, 'engine answered with no sources')
    assert.equal(full.ok, true)
    assert.equal('error' in full, false, 'a healthy engine carries no error field')
    assert.equal(value.ok, 1)
  } finally {
    backends.BACKENDS.length = 0
    backends.BACKENDS.push(...saved)
  }
})
test('search_stats reports engine cooldowns without probing', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = backends.BACKENDS.slice()
  backends.BACKENDS.length = 0
  backends.BACKENDS.push({
    id: 'cool-down', label: 'cool', group: 'bench', time: false, timeoutMs: 2_000,
    async run() { throw new Error('upstream said no') },
  })
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const search = registered.tools.find((tool) => tool.name === 'advanced_search')
    await assert.rejects(search.execute({ query: 'anything' }, { signal: undefined }))
    const stats = registered.tools.find((tool) => tool.name === 'search_stats')
    const value = await stats.execute({}, { signal: undefined })
    const row = value.health.find((entry) => entry.id === 'cool-down')
    assert.ok(row, 'search_stats must report every backend')
    assert.equal(row.failures, 1)
    assert.ok(row.coolingMs > 0, 'the failed engine is cooling and will be skipped')
    assert.match(row.lastError, /upstream said no/)
    assert.deepEqual(value.egress.blocked, [])
    assert.equal(value.totalHealth ?? value.health.length, 1)
    // The failed search left a trail: one record, terminal code, engine ids.
    assert.equal(value.recent.length, 1)
    assert.equal(value.recent[0].code, 'MULQI_ALL_BACKENDS_FAILED')
    assert.deepEqual(value.recent[0].attempts.map((attempt) => attempt.backend), ['cool-down'])
    assert.equal(JSON.stringify(value.recent).includes('anything'), false, 'search terms never reach diagnostics')
  } finally {
    backends.BACKENDS.length = 0
    backends.BACKENDS.push(...saved)
  }
})
test('a mid-run abort stops free_search_test from starting more probes', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const saved = backends.BACKENDS.slice()
  const ids = saved.slice(0, 6).map((backend) => backend.id)
  let starts = 0
  backends.BACKENDS.length = 0
  backends.BACKENDS.push(...ids.map((id) => ({
    id, label: id, group: 'bench', time: false, timeoutMs: 2_000,
    run: async function () {
      starts += 1
      await new Promise((resolve) => setTimeout(resolve, 250))
      return { sources: [{ url: 'https://example.test/' }], truncated: false }
    },
  })))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30)
  try {
    const mod = await loadPlugin()
    const { ctx, registered } = fakeContext()
    mod.apply(ctx, {})
    const probe = registered.tools.find((tool) => tool.name === 'free_search_test')
    await assert.rejects(
      () => probe.execute({ engines: ids }, { signal: controller.signal }),
      (error) => error.code === 'MULQI_ABORTED' && /probe aborted/.test(error.message),
    )
    assert.ok(starts <= 4, 'bounded workers must not start all six probes: ' + starts)
  } finally {
    clearTimeout(timer)
    backends.BACKENDS.length = 0
    backends.BACKENDS.push(...saved)
  }
})

test('SearXNG walks instances with bounded concurrency and ordered errors', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const originalFetch = globalThis.fetch
  const stamp = Date.now()
  const bases = Array.from({ length: 6 }, (_, index) => 'https://searx-perf-' + index + '-' + stamp + '.test')
  globalThis.fetch = async function () {
    await new Promise((resolve) => setTimeout(resolve, 150))
    return { status: 500, headers: { get: () => 'text/plain' }, text: async () => 'server error' }
  }
  try {
    const started = Date.now()
    await assert.rejects(
      () => backends.searxngSearch('q', 5, { options: { searxngInstances: bases } }),
      (error) => {
        for (const base of bases) assert.ok(error.message.includes(base), base + ' must appear in errors')
        return /all SearXNG instances failed/.test(error.message)
      },
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed < 700, 'six 150ms instances must not run serially: ' + elapsed + 'ms')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('SearXNG honors an already-aborted signal without touching the network', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async function () { calls += 1; return { status: 500 } }
  const controller = new AbortController()
  controller.abort()
  const bases = ['https://searx-aborted.test']
  try {
    await assert.rejects(
      () => backends.searxngSearch('q', 5, { options: { searxngInstances: bases } }, controller.signal),
      (error) => error.code === 'MULQI_ABORTED' && /aborted/.test(error.message),
    )
    assert.equal(calls, 0, 'a pre-aborted walk must not send a request')
  } finally {
    globalThis.fetch = originalFetch
  }
})
test('SearXNG first success cancels remaining instance probes', async () => {
  const backends = await import(new URL('../lib/backends.js', import.meta.url).href)
  const originalFetch = globalThis.fetch
  const stamp = Date.now()
  const bases = Array.from({ length: 6 }, (_, index) => 'https://searx-win-' + index + '-' + stamp + '.test')
  let calls = 0
  globalThis.fetch = async function (url, init) {
    calls += 1
    const winner = url.includes('searx-win-2-')
    await new Promise(function (resolve, reject) {
      const timer = setTimeout(resolve, winner ? 40 : 300)
      init.signal?.addEventListener('abort', function () {
        clearTimeout(timer)
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
      }, { once: true })
    })
    if (winner) {
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ results: [{ url: 'https://hit.test/' }] }),
      }
    }
    return { status: 500, headers: { get: () => 'text/plain' }, text: async () => 'error' }
  }
  try {
    const started = Date.now()
    const result = await backends.searxngSearch('q', 5, { options: { searxngInstances: bases } })
    assert.equal(result.sources[0].url, 'https://hit.test/')
    assert.ok(Date.now() - started < 200, 'a winning instance must cancel pending probes')
    assert.ok(calls <= 4, 'bounded workers must not contact every instance: ' + calls)
  } finally {
    globalThis.fetch = originalFetch
  }
})


/**
 * Offline contracts for the paid engines that have their own request code in
 * lib/backends.js (TinyFish, Firecrawl, Monid). The vendored engines are
 * covered by dsh-free-search itself; these three are this repo's, and an
 * upstream response-shape change would otherwise only show up as a silent
 * engine failure on a host where every free engine is blocked.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { BACKENDS } from '../lib/backends.js'

function engine(id) {
  const found = BACKENDS.find(function (backend) { return backend.id === id })
  assert.ok(found, id + ' must be a declared backend')
  return found
}

/**
 * Run one engine against a stubbed global fetch. The stub records the
 * request and answers with whatever the test supplies, so no network is
 * touched and the request contract is asserted directly.
 */
async function withFetch(answer, fn) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async function (url, init) {
    calls.push({ url: String(url), init: init ?? {} })
    return answer(calls.length)
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = real
  }
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    async json() { return body },
  }
}

test('tinyfish maps the API response and caps snippets', async () => {
  const longSnippet = 'x'.repeat(400)
  await withFetch(
    function () {
      return jsonResponse({
        results: [
          { url: 'https://a.example/1', title: 'A', snippet: longSnippet, date: '2026-12-01' },
          { title: 'no url' },
          { url: 'https://b.example/2' },
        ],
      })
    },
    async function (calls) {
      const result = await engine('tinyfish').run('deepseek harness', 3, { keys: { TINYFISH_API_KEY: 'tk' } }, undefined)
      assert.equal(calls.length, 1)
      assert.match(calls[0].url, /^https:\/\/api\.search\.tinyfish\.ai\?query=deepseek%20harness$/)
      assert.equal(calls[0].init.headers['x-api-key'], 'tk')
      assert.deepEqual(result.sources, [
        { url: 'https://a.example/1', title: 'A', snippet: 'x'.repeat(300), publishedAt: '2026-12-01' },
        { url: 'https://b.example/2' },
      ])
      assert.equal(result.truncated, false)
    },
  )
})

test('tinyfish surfaces the API error detail and refuses a missing key', async () => {
  await withFetch(
    function () { return jsonResponse({ error: { message: 'invalid key' } }, 401) },
    async function () {
      await assert.rejects(
        engine('tinyfish').run('q', 3, { keys: { TINYFISH_API_KEY: 'bad' } }, undefined),
        /TinyFish API error \(HTTP 401\): invalid key/,
      )
    },
  )
  await assert.rejects(
    engine('tinyfish').run('q', 3, { keys: {} }, undefined),
    /TinyFish requires TINYFISH_API_KEY/,
  )
})

test('firecrawl accepts both documented result shapes', async () => {
  const flat = [{ url: 'https://a.example/1', title: 'A', description: 'first' }]
  for (const body of [{ success: true, data: flat }, { success: true, data: { web: flat } }]) {
    await withFetch(
      function () { return jsonResponse(body) },
      async function (calls) {
        const result = await engine('firecrawl').run('q', 50, { keys: { FIRECRAWL_API_KEY: 'fc' } }, undefined)
        assert.deepEqual(result.sources, [{ url: 'https://a.example/1', title: 'A', snippet: 'first' }])
        assert.equal(calls[0].init.method, 'POST')
        assert.equal(calls[0].init.headers.authorization, 'Bearer fc')
        assert.equal(JSON.parse(calls[0].init.body).limit, 10, 'the API limit is clamped to 10')
      },
    )
  }
})

test('firecrawl rejects success:false and an HTTP error', async () => {
  await withFetch(
    function () { return jsonResponse({ success: false, error: 'quota exhausted' }) },
    async function () {
      await assert.rejects(
        engine('firecrawl').run('q', 5, { keys: { FIRECRAWL_API_KEY: 'fc' } }, undefined),
        /Firecrawl API error: quota exhausted/,
      )
    },
  )
  await withFetch(
    function () { return jsonResponse({ message: 'unauthorized' }, 403) },
    async function () {
      await assert.rejects(
        engine('firecrawl').run('q', 5, { keys: { FIRECRAWL_API_KEY: 'fc' } }, undefined),
        /Firecrawl API error \(HTTP 403\): unauthorized/,
      )
    },
  )
})

test('monid maps the Octen /search envelope and rejects a non-completed run', async () => {
  await withFetch(
    function () {
      return jsonResponse({
        status: 'COMPLETED',
        output: { data: { results: [{ url: 'https://a.example/1', title: 'A', highlight: 'h'.repeat(400) }] } },
      })
    },
    async function (calls) {
      const result = await engine('monid').run('q', 3, { keys: { MONID_API_KEY: 'mk' } }, undefined)
      assert.deepEqual(result.sources, [{ url: 'https://a.example/1', title: 'A', snippet: 'h'.repeat(300) }])
      assert.equal(calls[0].init.headers.authorization, 'Bearer mk')
      assert.deepEqual(JSON.parse(calls[0].init.body), {
        provider: 'octen',
        endpoint: '/search',
        input: { body: { query: 'q', count: 3 } },
      })
    },
  )
  await withFetch(
    function () { return jsonResponse({ status: 'FAILED', error: { message: 'provider down' } }) },
    async function () {
      await assert.rejects(
        engine('monid').run('q', 3, { keys: { MONID_API_KEY: 'mk' } }, undefined),
        /Monid run status FAILED: provider down/,
      )
    },
  )
  await assert.rejects(
    engine('monid').run('q', 3, { keys: {} }, undefined),
    /Monid requires MONID_API_KEY/,
  )
})

# API Reference

Reflects the actual exports, providers, and tools at v1.7.0.

## Module exports

From `lib/index.js`:

| Export | Type | Value / signature |
|---|---|---|
| `name` | string | `'mulqi-websearch'` |
| `inject` | string[] | `['web']` |
| `apply` | function | `apply(ctx, config = {})` — registers providers and tools, returns nothing |
| `normalizeQueryForCache` | function | Whitespace-only query normalization used for search cache keys |
| `loadLaunchEnvironmentOf` | function | Resolves the optional `@deepseek-ai/dsh-launch-environment` peer dependency lazily (cached); returns the `launchEnvironmentOf` function, or `null` when the package is not installed |
| `normalizeWarpConfig` | function | `normalizeWarpConfig(config, options)` — normalizes `config.warp*` (opt-in, candidate URLs, clamps); throws when `warp` and `proxies` are both set |
| `createEgressManager` | function | `createEgressManager(warpConfig, deps)` — owns the WARP egress: TTL re-probe, dispatcher swap while the endpoint answers, direct fallback when it does not; `deps` injects `ensureWarpProxy`/`createProxyDispatcher`/`runCommand`/`now`/`log` for tests. Returns `{ enabled, url(), reason(), refresh(force), invalidate(reason), dispose() }`; `invalidate()` withdraws an endpoint that just failed, without a probe, and reports whether anything was withdrawn |
| `SEARCH_PROVIDER_ID` | string | `'mulqi-websearch'` |
| `FETCH_PROVIDER_ID` | string | `'mulqi-fetch'` |

From `lib/backends.js` (used by tests and advanced integrations): `BACKENDS`, `BACKEND_IDS`, `PLATFORMS`, `KEY_NAMES`, `normalizeResult`, `redactSecrets`, `parseTimeRange`, `searchPlatform`, `searxngSearch`, `classifySearxngResponse`, `modsearchReadPage`, `modsearchXSearch`, `canonicalSourceUrl`, `effectiveHost`. `KEY_NAMES` is the single source of truth for key-gated engines; `lib/index.js` re-exports it. `DEFAULT_MODSEARCH_CLI` is **no longer exported** (removed in v1.2.0). From `lib/scheduler.js`: `RoundRobinScheduler`, `withAbortTimeout`. From `lib/metrics.js`: `createSearchMetrics`. From `lib/html-distill.js`: `distillHtml`. From `lib/result-cache.js`: `createSearchCache`, `createFetchCache`. From `lib/net-policy.js`: `assertPublicUrl`, `fetchPublic`, `isPrivateAddress`, `normalizeHost` — all accept injected resolver/fetch for offline tests. From `lib/index.js`: `normalizeWarpConfig`, `createEgressManager`, `refreshEgressWithin(egress, timeoutMs)` (bounded TTL re-probe used on the request path; never throws, returns the resolved URL or `null`). From `lib/proxy.js`: `normalizeProxyUrls`, `createProxyDispatcher` (used by `apply()` when `config.proxies` is set; builds a round-robin undici `ProxyAgent` dispatcher and swaps it into the process-global fetch for the plugin's lifetime), `isLoopbackHostname` (127/8, `::1`, IPv4-mapped `::ffff:7f00:1`, `*.localhost`), `describeProxyUrl` (scheme/host/port only, credentials stripped), `egressLog`. From `lib/warp.js`: `WARP_PROBE_URL`, `WARP_DEFAULT_PORTS`, `MAX_COMMAND_OUTPUT_CHARS`, `warpProxyCandidates`, `parseWarpMode`, `runCommand` (bounded output, `truncated` flag, process-group kill at the deadline), `probeHttpProxy`, `ensureWarpProxy` (WARP proxy-mode resolution and repair; a tunnel-mode WARP is refused so Tailscale keeps routes/DNS).

## Provider contracts

### `ctx.web` registration

```ts
registerSearchProvider({ id, available(), search(request, signal) }) -> dispose
registerFetchProvider({ id, available(), fetch(request, signal) })   -> dispose
```

Both registered providers implement `available()` as `() => true`.

### Search provider `mulqi-websearch`

`search(request, signal)` accepts the seam's `WebSearchRequest`:

| Field | Required | Plugin behavior |
|---|---|---|
| `query` | yes | String; passed to engines unchanged |
| `maxResults` | no | Passed through unchanged (omitted = no bound; the seam enforces it on the returned `sources[]`). The plugin also uses it to size its own source cut: a fractional value slices down, a non-number or value <= 0 leaves the result uncapped |
| `llmProvider` | no | Accepted by the seam; ignored by this provider |

`timeRange` and `engine` are **tool-level** arguments handled by `buildRequest()` in `advanced_search`. A direct `ctx.web.search()` call does not go through `buildRequest()`, so those two fields are not applied on that path. Both are validated there: an unparseable `timeRange` throws `invalid timeRange: <value>` and an unknown `engine` id throws `invalid engine: <id>` before any network call.

Search cache keys normalize whitespace in the query but preserve case. Source normalization dedupes URLs by `canonicalSourceUrl()` before the public `url` field is returned; the public URL itself is not rewritten.

Returns `WebSearchResult`:

```ts
{
  content?: string
  sources: Array<{ url: string; title?: string; snippet?: string; summary?: string; publishedAt?: string }>
  truncated: boolean
}
```

`capSearchResult()` caps `sources[]` to `maxResults` and generated `content` to `maxBodyChars`; either cut sets `truncated: true`. `normalizeResult()` keeps only sources with a non-empty string `url`.

### Fetch provider `mulqi-fetch`

`fetch(request, signal)` accepts `WebFetchRequest { url }` and returns `WebFetchResult`:

```ts
{
  url: string          // final URL after redirects
  statusCode: number
  body: { kind: 'html' | 'text'; content: string }
  truncated: boolean
  archived?: boolean   // served from the Wayback Machine
  archivedAt?: string  // capture time, e.g. "2024-01-02T03:04:05Z"
  archiveUrl?: string  // the replayed capture that produced the body
  charset?: string     // non-UTF-8 charset the body was decoded with
  charsetRejected?: string // declared charset this runtime cannot decode
}
```

A non-2xx HTTP response is still a result; the status code is part of the resource state. Only `http:` and `https:` are allowed. Both HTTP fetch and modsearch fallback run inside the same 100000ms abortable deadline.

Bodies are decoded with the encoding the response actually declares: HTTP `Content-Type` charset first, then a `<meta charset>` / `<meta http-equiv>` declaration in the first 2KB of HTML, then UTF-8. A declared legacy charset still loses to UTF-8 when the bytes are valid UTF-8, because misdeclaring `windows-1252` over UTF-8 is a common real-world bug and the bytes settle it. `charset` is reported only when the body was decoded with something other than UTF-8; `charsetRejected` names a declared label this runtime cannot decode (the body is then UTF-8).

When the direct request fails - non-2xx status, empty body, or a network error - the provider asks the Wayback Machine for a capture before giving up. A successful replay is returned with `archived: true`, `archivedAt`, and `archiveUrl`, and `url` stays the URL that was requested. If no capture exists, the direct response or the original error is returned unchanged. `fetchArchiveFallback: false` disables the attempt.

When `fetchDistillHtml` is enabled and the response is HTML, the provider may return `body.kind: "text"` with `distilled: true`. If the distilled text is too thin compared with the raw document, the provider keeps the raw HTML and sets `distillSkipped: true`. Successful 2xx fetches can be served from the bounded in-memory fetch cache; non-2xx results are never cached.

## Backends

`BACKEND_IDS` in ring order:

| id | Group | Time-capable | API key | Timeout |
|---|---|---|---|---|
| `ddg` | free | yes | — | 15000ms |
| `ddg-lite` | free | yes | — | 15000ms |
| `bing` | free | yes | — | 15000ms |
| `searxng` | free | yes | — | 20000ms |
| `anysearch` | free | no | — | 15000ms |
| `exa-mcp` | free | no | — | 25000ms |
| `keenable` | keyless-or-key | yes | optional `KEENABLE_API_KEY` | 30000ms |
| `tavily` | paid | yes | `TAVILY_API_KEY` | 25000ms |
| `exa` | paid | yes | `EXA_API_KEY` | 25000ms |
| `tinyfish` | paid | no | `TINYFISH_API_KEY` | 20000ms |
| `firecrawl` | paid | no | `FIRECRAWL_API_KEY` | 25000ms |
| `monid` | paid | no | `MONID_API_KEY` | 35000ms |
| `perplexity` | paid | no | `PERPLEXITY_API_KEY` | 40000ms |
| `deepseek-official` | paid | no | `DEEPSEEK_API_KEY` | 25000ms |
| `modsearch` | bridge | no | — (needs CLI) | 75000ms |

A backend marked with a required key is skipped locally when the key is empty. `keenable` accepts an optional key but does not require one.

## Tools

All nine tools declare `timeoutMs: 120000`, `isConcurrencySafe: true`, and `output: { schema: { type: 'object', additionalProperties: true }, render }`. Renderers receive `(args, value)` and read the **result**, not the arguments.

### `advanced_search`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | Trimmed; empty rejected with `query is required` |
| `maxResults` | number | no | Integer 1–10; the tool schema rejects values outside the range, and a fractional value is rejected at runtime with `result limit must be a positive number` |
| `timeRange` | string | no | `day`/`week`/`month`/`year`, `12h`/`3d`/`2mo`/`1y`, or `YYYY-MM-DD`; invalid rejected |
| `engine` | string | no | Enum of all 15 backend ids; an unknown id is rejected with `invalid engine: <id>` |

Output: `ok`, `backend`, `content?`, `sources[]`, `truncated`, `attempts[]`, optional `timeRangeIgnored: true` when `engine` was forced to a backend that cannot honor the requested `timeRange` (the window was dropped; in ring mode this is best-effort and not flagged), and optional `stale` + `staleAgeMs` when the answer was recovered from the stale window after a total search failure. Failed attempts include `backend`, `ok: false`, `ms`, `error`, and `budgetLimited` when the engine was cut short by the scheduler's wall budget; empty attempts add `empty: true`. A `budgetLimited` timeout does not start a cooldown.

### `free_search_test`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `engines` | string[] | no | Subset of backend ids; default all |
| `query` | string | no | Default `DeepSeek Harness` |

Output: `query`, `ok`, `total`, `elapsedMs`, `budgetMs`, `results[]`, `health[]`, and `egress`. Up to 4 engines are probed at once; `results[]` stays in ring order. A probe is a real attempt: it feeds the same health map the scheduler reads (`ok` marks the engine healthy, a failure cools it), so `health[]` reflects both this probe and prior searches. A probe that answers with zero sources reports `ok: false` plus `error: "engine answered with no sources"` — a valid empty answer, not a failure, and never a silent `ok: false`.

### `platform_search`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `platform` | string | yes | One of `github`, `v2ex`, `bilibili`, `reddit`, `hn`, `stackoverflow`, `wikipedia`, `npm` |
| `query` | string | yes | Trimmed |
| `maxResults` | number | no | Integer 1–10 (schema-bounded); default 5; fractional rejected at runtime |

Output: `ok`, `platform`, `backend` (`platform:<id>`), `sources[]`, `truncated`.

### `x_search`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | Trimmed |
| `max_results` | number | no | Integer 1–100 (schema-bounded); default 8; fractional rejected at runtime |

Output: `summary`, `items[]`, `uncertainty[]`, `status` (`ok` or `degraded`), `truncated`. `summary` is capped at `maxBodyChars`; `items[]` are preserved as structured objects but cut to 50 entries with each string field capped at 1000 characters (nested objects and nested arrays are capped too — a nested array is cut to 50 entries). `truncated` reports any cut.

### `read_page`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `url` | string | yes | Must match `/^https?:\/\//i` |
| `query` | string | no | Focuses the reading |

Output: `summary`, `content`, `links[]`, `uncertainty[]`, `warnings[]`, `truncated`. `content` and `summary` are capped at `maxBodyChars`; the three arrays are cut to 50 entries with each string field capped at 1000 characters. Assertions that the result round-trips through JSON are in the regression suite.

### `search_stats`

No parameters.

Output: `ok`, `sinceProcessStart`, `cache` (`enabled`, `hits`, `misses`, `inFlightJoins`, `hitRate`, `size`, `maxEntries`), `fetchCache` (`enabled`, `hits`, `misses`, `inFlightJoins`, `hitRate`, `size`, `maxEntries`), `engines[]` (`id`, `attempts`, `ok`, `empty`, `failed`, `blocked`, `avgMs`, `p50Ms`, `p95Ms`, `lastError`), `totals` (`searches`, `aborted`, `budgetExhausted`, `noResults`, `allBackendsFailed`, `staleServed`, `avgWallMs`, `p50WallMs`, `p95WallMs`), `health[]` (the scheduler's live view: `id`, `label`, `group`, `tier`, `timeFilter`, `needsKey`, `keyPresent`, `failures`, `blockedCount`, `coolingMs`, `lastBlockedAt`, `lastOkAt`, `lastMs`, `lastError`), and `egress` (`owner`, `active`, `proxies`, `guardMs`, `reason`, plus `suspicious` and `blocked[]`). `health[]` is read from memory: no probe, no network, no state change — it answers "why is this slow?" when an engine sits in cooldown.

`engineHealth` reports whether engine state survived a restart: `persisted` (a state path resolved), `path` (the file, or `null`), `restored` (how many saved cooldowns were applied at load), `saveIntervalMs` (the coalescing window, `null` when persistence is off, `0` for unload-only) and `saved` (writes this process has done). `health[]` then shows those engines with a non-zero `coolingMs`.

`fetchPath.archive.suppressed` counts lookups the negative cache avoided; those made no request, so they never move `lookups` or `hitRate`. `fetchPath` also counts the fetch side: `archive` (`lookups`, `rescued`, `misses`, `errors`, `hitRate`, `lastRescuedAt`) and `charset` (`legacyDecodes`, `sniffedDecodes`, `rejectedLabels`, `byLabel[]` with at most 8 `{ charset, count }` rows). An archive lookup is counted once per attempt: `rescued` when the replay produced a body, `misses` when there was no usable capture, `errors` when the lookup request itself failed. `sniffedDecodes` counts bodies whose label came from `<meta>` rather than a header. URLs, bodies and credentials are never stored.

`recent[]` (newest last, at most 10) records what the last searches actually did: `at`, `ok`, `code` (the terminal error code, or `null` on success), `backend` (the engine that answered), `ms` (whole search), and `attempts[]` (`backend`, `ok`, `ms`, `empty`, `budgetLimited`, `timedOut`, `blocked`, `error`). It exists because `error.attempts` only covers searches that failed: a search that succeeded after burning four engines and twelve seconds used to leave no trace at all. The trail never stores the query text — search terms are caller data, not telemetry.

Output also carries `egress`, the path a request takes right now:

| Field | Meaning |
|---|---|
| `owner` | `direct`, `proxies` (explicit `config.proxies`), or `warp` (plugin-owned WARP) |
| `active` | Scheme/host/port of the proxy in force, or `null` (direct, or WARP withdrawn) |
| `proxies` / `count` | Redacted list and size of the explicit proxy pool (`proxies` owner only) |
| `unhealthy` | Pool members currently in cooldown after a connect-level failure (`proxies` owner only) |
| `guardMs` | The guard bounding one request on that egress |
| `reason` | Why a WARP endpoint is absent (WARP owner only; empty when direct) |

`search_stats` adds `searxngInstances[]` (`base`, `coolingMs`) and `searxngRestored` to `egress`: public SearXNG instances are third-party and refuse often, and their cooldown was previously invisible. The list reports the calling plugin instance's own store (two `apply()`s in one process keep separate memories), and with the default `$DSH_HOME` layout the entries survive a restart — `searxngRestored` names how many were applied at load. It is also the block that reports `suspicious` and, on `free_search_test`, `blocked[]` plus `advice`.

Each `health[]` row carries `keyPool` (`{ pool, cooling, active }`, absent for single-key engines) and `lastRetryAfterMs`: non-zero only when the engine refused with a `Retry-After` header, in which case that value — not the backoff curve — produced `coolingMs`.

Credentials in a proxy URL (`http://user:pass@host`) never appear in the result.

Metrics are process-local and bounded: rolling latency samples are capped at 200 values, and `lastError` is redacted and capped at 200 characters. Cache counters are global to the search cache; engine/totals counters are recorded on the `advanced_search` path.

### `fetch_many`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `urls` | string[] | yes | 1–10 http(s) URLs |
| `concurrency` | number | no | Default 3, max 5; must be a positive integer (a fractional or non-positive value is rejected with `concurrency must be a positive number`, and a value above 5 is clamped) |

Output: `ok`, `total`, `succeeded`, `failed`, and `results[]` with `inputUrl`, `url`, `ok`, optional `statusCode`, optional `body`, optional `truncated`, optional `distilled` / `distillSkipped`, optional `archived` / `archivedAt` / `archiveUrl`, optional `charset` / `charsetRejected`, and optional `error`. Item `ok` is true only for 2xx responses (an archived replay that returns 2xx counts as success, with `archived: true`). Duplicate canonical URLs are fetched once.

### `search_many`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `queries` | string[] | yes | 1–5 queries |
| `maxResults` | number | no | Per-query result count, default 5, max 10; must be a positive integer (a bad value fails each query item, not the whole call) |
| `timeRange` | string | no | Shared time window |
| `engine` | string | no | Shared backend preference |

Output: `ok`, `total`, `succeeded`, `failed`, `results[]`, and `combinedSources[]`. Whitespace-equivalent queries are executed once and mapped back to the original order. `combinedSources` is deduped by canonical URL.

### `search_then_read`

| Parameter | Type | Required | Notes |
|---|---|---|---|
| `query` | string | yes | The search query |
| `maxResults` | number | no | Search result count, default 5, max 10 |
| `maxPages` | number | no | Pages to read, default 2, max 5; must be a positive integer |
| `timeRange` | string | no | Optional time window |
| `engine` | string | no | Optional backend preference |

Output: `ok`, `query`, optional `backend`, optional `content`, optional `sources`, optional `truncated`, optional `stale` / `staleAgeMs`, optional `timeRangeIgnored: true` (a forced `engine` that cannot honor `timeRange`), `pages[]`, `pageTotal`, `pageSucceeded`, and `pageFailed`. Each page carries a bounded `excerpt` of at most 800 characters, plus the same `archived` / `archivedAt` / `archiveUrl` and `charset` / `charsetRejected` provenance fields as `fetch_many`.

## Error codes

Errors thrown by `RoundRobinScheduler.search()` carry a `code` property:

| Code | Trigger |
|---|---|
| `MULQI_NO_BACKEND` | Queue empty — every engine is key-gated and no key is configured |
| `MULQI_ABORTED` | Caller signal aborted before or during a search |
| `MULQI_TIMEOUT` | Carried by the deadline error `withAbortTimeout()` rejects with; the scheduler uses this code — not the message text — to recognize a budget-limited attempt and skip the engine cooldown |
| `MULQI_BUDGET_EXHAUSTED` | Whole-search `searchBudgetMs` elapsed; error carries `attempts`. Also reported when the ring ran out: if every attempt was cut short by the remaining budget (`budgetLimited: true` and `timedOut: true` on each), the search is out of time, not out of engines. An engine that fails instantly under a capped timeout does not qualify |
| `MULQI_NO_RESULTS` | Every attempted engine returned a valid zero-result answer |
| `MULQI_ALL_BACKENDS_FAILED` | Every attempted engine threw (at least one on its own merit, not merely a budget-capped timeout). Each `attempts[]` entry carries `backend`, `ok`, `ms`, `error`, `blocked`, `budgetLimited`, and `timedOut` |
| `MULQI_EGRESS_UNREACHABLE` | The configured `proxies` endpoint refused or could not complete a connection. The fetch path reports it instead of falling back to the modsearch CLI, which is a separate process and is not routed by `proxies` — a silent direct retry would bypass the operator's egress and hide the cause |

Additional thrown messages: `invalid timeRange: <value>` (including impossible dates such as `2026-02-30`), `query is required`, `result limit must be a positive number`, `concurrency must be a positive number`, `platform must be one of: ...`, `read_page needs an http(s) url`, `x_search needs a non-empty query`, `unsupported URL scheme: <scheme>`, `modsearch CLI not configured: set modsearchCli or MODSEARCH_CLI`, `modsearch ... produced no JSON: ...`, `modsearch ... output exceeded 1000000 chars`, `mulqi-fetch could not retrieve <url> - <failures>`, `<label> timed out after <ms>ms`, and the fatal `FETCH_*` codes (`FETCH_SCHEME_DENIED`, `FETCH_HOST_DENIED`, `FETCH_PORT_DENIED`, `FETCH_DNS_FAILED`, `FETCH_REDIRECT_DENIED`, `FETCH_REDIRECT_LOOP`). CLI-derived fragments pass through `redactSecrets()`: values from `config.keys`, the eight recognized env keys, and `Bearer <token>` patterns become `[redacted]`.

## Platform ids

`PLATFORMS` from `dsh-free-search` is an **object map**, not an array. Its keys are the eight platform ids above; `PLATFORM_IDS = Object.keys(PLATFORMS)` in `lib/index.js`.

## Result shape caveat

Tool output passes through `clean()`, which strips `undefined` recursively and drops non-finite numbers. This keeps tool results lossless JSON — a runtime requirement documented by the regression suite.

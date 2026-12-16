# Architecture

Describes the implementation at v1.7.0. Every path and constant below is read from source.

## Components

| File | Responsibility |
|---|---|
| `lib/index.js` | Plugin entry: `apply(ctx, config)`, provider registration, tool registration, key resolution, HTTP fetch, output shaping |
| `lib/scheduler.js` | `RoundRobinScheduler`, ring ordering, cooldowns, wall budget, `withAbortTimeout()` |
| `lib/net-policy.js` | `assertPublicUrl()`, `fetchPublic()` — URL/DNS/redirect guard for model-supplied fetch targets |
| `lib/backends.js` | Backend descriptors (+ cost tier), locally implemented private engines, modsearch CLI bridge, SearXNG walker, result normalization |
| `lib/egress.js` | Failure taxonomy (`BLOCKED` vs `FAILED`), cost tiers, suspicious-egress ranking |
| `lib/result-cache.js` | Bounded single-flight TTL caches for search outcomes and successful fetch results |
| `lib/metrics.js` | Bounded process-start counters and rolling p50/p95 latency for `search_stats` |
| `lib/html-distill.js` | Conservative HTML-to-text distillation for fetch bodies |
| `lib/proxy.js` | `createProxyDispatcher()` — optional `config.proxies` egress routing through undici `ProxyAgent` (round-robin, global-dispatcher swap for the plugin's lifetime; loopback always bypasses the proxy, and every swap is logged to `$DSH_HOME/logs/mulqi-egress.log`) |
| `lib/warp.js` | WARP proxy-mode lifecycle: `warpProxyCandidates()`, `parseWarpMode()`, `probeHttpProxy()`, `ensureWarpProxy()` — detection, optional `warp-cli` repair, and a hard refusal to touch a tunnel-mode WARP (Tailscale keeps routes/DNS) |
| `cordis.patch.yml` | Bundle patch: inserts the plugin, pins `web.searchProvider` and `web.fetchProvider` |

The plugin declares `inject = ['web']`. Inside `apply()` it uses `ctx.inject(['tools'], ...)` to register nine tools. Provider registration returns a disposer from `ctx.effect()`, so disposal is handled by the host.

## Layering

```
Model / core web_search, web_fetch
        │
        ▼
ctx.web seam  (selected by searchProvider / fetchProvider)
        │
        ├── mulqi-websearch ──► RoundRobinScheduler ──► 15 backends
        │                                               ├── dsh-free-search (11 reused)
        │                                               ├── local engines (tinyfish, firecrawl, monid)
        │                                               └── modsearch CLI bridge
        │
        └── mulqi-fetch ──────► HTTP fetch ──► modsearchReadPage fallback
                                (both capped and abortable)
```

Ten search engines are reused from `dsh-free-search`: `searchBing`, `searchDdgHtml`, `searchDdgLite`, `searchAnysearch`, `searchExaMCP`, `searchExa`, `searchTavily`, `searchKeenable`, `searchPerplexity`, `searchDeepSeekOfficial`. Helpers reused from the same package: `searchPlatform`, `parseTimeRange`, `PLATFORMS`, `SEARXNG_INSTANCES`, `approximateTimeRange`, `resolveTimeRangeDays`, `uniqueSources`. `KEY_NAMES` lives in `lib/backends.js` next to the backend descriptors and is re-exported by `lib/index.js`; key resolution in `apply()` consumes that one list. CLI-derived error fragments pass through `redactSecrets()`, which replaces the values of those keys and `Bearer <token>` patterns with `[redacted]`.

## Search request lifecycle

1. A tool call or a direct `ctx.web.search()` produces a request with `query`, optional `maxResults`, `timeRange`, `engine`.
2. `buildRequest()` (`lib/index.js`) validates and trims `query`, validates `maxResults` as an integer 1–10 (a fractional or non-positive value throws `result limit must be a positive number`; above 10 is clamped), parses `timeRange` with `parseTimeRange()` and rejects an unparseable value with `invalid timeRange: <value>`, and accepts `engine` only when it is in `BACKEND_IDS`.
3. `RoundRobinScheduler.order()` (`lib/scheduler.js`) builds the attempt queue:
   - filter out unusable backends — a backend with `key` needs a non-empty key string;
   - rotate the ring by `cursor++`;
   - split into healthy and cooling;
   - order healthy engines by cost tier — `free-api` (0) → `scraper` (1) → `paid` (2) → `bridge` (3) — rotating inside each tier with its own cursor; when the egress looks blocked (`isEgressSuspicious()`), every `scraper` drops behind all other tiers;
   - explicit `engine` first, else time-capable engines first when `timeRange` is set, else the tier order;
   - deduplicate by id and cut at `maxAttempts`.
4. `RoundRobinScheduler.search()` (`lib/scheduler.js`) computes `deadline = Date.now() + searchBudgetMs`, then walks the queue. Each attempt is run through `withAbortTimeout()` with `min(backend.timeoutMs, remainingBudget)`.
5. `normalizeResult()` filters sources to those with a non-empty `url` string, maps `url`/`title`/`snippet`/`publishedAt`, dedupes by `canonicalSourceUrl()`, and includes `content` only when it is a non-empty trimmed string. The public `url` is preserved; canonicalization only drives dedupe.
6. A non-empty result marks the engine healthy and returns. An empty result is recorded as `empty: true`, does **not** start a cooldown, and the walk continues. A thrown error marks failure and starts cooldown, **except** when the attempt was cut short by the scheduler's remaining wall budget (`budgetLimited` and the `MULQI_TIMEOUT` code from `withAbortTimeout()`): that is a scheduler constraint, not an engine fault, so no cooldown is applied. The code — not the error message text — identifies the deadline, so an engine that reports its own "timed out after Nms" still enters cooldown.
7. `capSources()` applies the `maxResults` bound to `sources[]`; `capString()` caps generated `content` to `maxBodyChars`. Either cut sets `truncated: true`. The provider returns `WebSearchResult`.

The search cache key uses `normalizeQueryForCache()` — trim plus whitespace collapse, no case folding — so repeated queries that differ only in extra whitespace share one entry without changing the query sent to engines. `advanced_search` records bounded metrics in `lib/metrics.js`; the read-only `search_stats` tool exposes cache counters, fetch-cache counters, per-engine counters, rolling p50/p95 latency, `staleServed`, and redacted last-error strings.

When a total search failure occurs, an expired but still stale-candidate entry can be returned with `stale: true` and `staleAgeMs`. Stale service does not record fresh per-engine attempts. The fixed stale window is one hour.

The HTTP fetch path can distill HTML bodies into text with `lib/html-distill.js`. The result carries `distilled: true` on success and `distillSkipped: true` when the distilled text is too thin compared with the raw document. Successful 2xx fetches are cached in a bounded in-memory fetch cache keyed by `canonicalSourceUrl()`; non-2xx results are never cached.

Wave 3 adds three workflow tools on top of the same paths: `fetch_many`, `search_many`, and `search_then_read`. They share wall budgets, reuse the internal search/fetch helpers, and keep batch outputs bounded.

## Cooldown

`markFail()` classifies the failure first (`classifyEngineFailure()` in `lib/egress.js`).

- `FAILED` (network error, 5xx, timeout) increments `failures` and sets `until = now + min(cooldownBaseMs * 2 ** (failures - 1), cooldownMaxMs)`. Defaults: base 30000ms, max 600000ms, so 30s → 60s → 120s → 240s → 480s → 600s.
- `BLOCKED` (anti-bot 202, 403, 429, challenge page, `MULQI_BLOCKED`) increments `blockedCount` and sets `blockedUntil = now + min(blockedCooldownBaseMs * 2 ** (blockedCount - 1), blockedCooldownMaxMs)`. Defaults: base 30 min, max 6 h. A refusal is deterministic — the same egress is refused again a second later — so it must not be retried inside one call and must not be retried for minutes.

`markOk()` resets `failures`, `until`, `blockedUntil`, `blockedCount`, and `lastError`. Cooling engines (either window) are moved behind healthy ones, never removed. Health state is per-process in memory and, unless `persistEngineHealth` is `false` or no state directory exists (`$DSH_HOME` / an explicit `engineHealthStatePath`), it survives a restart: future-dated cooldowns are written by a coalesced persister (`engineHealthSaveIntervalMs`, default 5 s; 0 = unload-only) and re-imported on load, where expired entries and unknown engine ids are dropped. Error strings are never persisted — only ids and deadlines.

## Termination guarantees

| Bound | Value | Where |
|---|---|---|
| Ring attempts per search | `maxAttempts`, default `min(backends.length, 6)` = 6 | `lib/scheduler.js` (`RoundRobinScheduler` constructor option) |
| Whole search wall budget | `searchBudgetMs`, default 100000ms; plugin clamps configured values to <= 115000ms | `lib/scheduler.js` (`SEARCH_BUDGET_MS`), `lib/index.js` (scheduler option) |
| Per-attempt timeout | `min(backend.timeoutMs, remaining budget)` | `lib/scheduler.js` (`search()` loop) |
| Abort propagation | `withAbortTimeout()` aborts its internal `AbortController` on timeout or upstream abort | `lib/scheduler.js` (`withAbortTimeout`) |
| Tool deadline | 120000ms declared on every tool | `lib/index.js` (`TOOL_TIMEOUT_MS`) |
| Probe run | `TEST_BUDGET_MS` 90000ms, per-engine `min(timeoutMs, 25000ms, remaining)`, 4 concurrent workers; `results[]` keeps ring order | `lib/index.js` (`TEST_BUDGET_MS`, `TEST_TIMEOUT_MS`, `PROBE_CONCURRENCY`) |
| Fetch deadline | `fetchTimeoutMs`, default 100000ms, clamped <= 115000ms | `lib/index.js` (`fetchTimeoutMs` default) |
| Fetch body | `maxBodyChars`, default 200000 chars, stream cut at cap | `lib/index.js` (`maxBodyChars`, `readCapped`) |
| Search content / X summary | `maxBodyChars` via `capString()` | `lib/index.js` (`capString`) |
| Envelope arrays | 50 items, 1000 chars per string field | `lib/index.js` (`capEnvelopeArray`) |
| CLI child output | 1000000 chars per stdout/stderr; kill on exceed | `lib/backends.js` (`MAX_CHILD_CHARS`) |
| CLI child lifetime | `SIGKILL` after 70000ms | `lib/backends.js` (`runChild`) |

`withAbortTimeout()` matters: a bare `Promise.race` would let a timed-out engine keep its socket or child process alive while the ring moved on. The helper wires the caller's signal into a local controller, aborts on timeout, and also rejects immediately when the caller aborts — even if the worker ignores its signal.

## Fetch path

`mulqi-fetch.fetch()` wraps `retrievePage()` in `withAbortTimeout()`. `retrievePage()` tries `httpFetch()` first:

- `new URL(url)` guard rejects anything except `http:` / `https:` with `unsupported URL scheme: <scheme>`.
- `fetchPublic()` validates the URL and every manual redirect hop with `assertPublicUrl()`, sends a plugin user agent and accept header, passes the deadline signal, and cancels each redirect body. `FETCH_*` policy errors are fatal.
- `readCapped()` reads the response stream through `TextDecoder`, stops at `maxBodyChars`, cancels the reader when truncated, and sets `truncated: true`. It reads one chunk past an exact cap so "exactly at the limit" is not misreported as complete.
- `body.kind` is `html` when `content-type` matches `/html/i`, otherwise `text`.

If HTTP fails for a reason other than abort or a `FETCH_*` policy error, the modsearch CLI page reader is tried as fallback. `read_page` runs `assertPublicUrl()` before spawning the CLI. CLI children receive an allowlisted environment built by `buildChildEnv()`; no ambient API key reaches them. Both failures are joined into `mulqi-fetch could not retrieve <url> - http: ... | read_page: ...`.

## SearXNG walker

Public SearXNG instances commonly refuse the JSON API with `403`/`429`, an anti-bot HTML page, or `200 text/html` with JSON disabled. The dedicated walker (`lib/backends.js`, `searxngSearch` walker) bounds the whole attempt to 12000ms with 6000ms per instance and remembers instances that refused for 600000ms. It probes live instances first, then cooling ones, at most 4 at a time; the first success cancels pending requests. Outcome order in error reports stays deterministic. `classifySearxngResponse()` is exported and pure: it distinguishes real JSON results, zero results, `403`/`429`, anti-bot bodies (regex inside `classifySearxngResponse()`), and disabled JSON. Time windows are mapped through `resolveTimeRangeDays()` → `approximateTimeRange()` → `SEARXNG_TIME` (`day` <= 2 days, `week` <= 14, `month` <= 90, else `year`).

## Known limits

- Health state is persisted only when a state directory exists (`persistEngineHealth`, default true); without `$DSH_HOME` or an explicit path a restart resets it. The SearXNG instance store persists by the same rule.
- `free_search_test` probes engines directly and feeds the same health map the scheduler reads (`markOk()` / `markFail()`), so one probe warms the ring and its `egress` field lists engines currently quarantined as blocked. A zero-source probe result is not a failure and starts no cooldown.
- `engine` is a preference, not a hard pin: the ring still falls back to other engines on failure.
- `timeRange` is honored only by engines marked `time: true`; other engines are best effort.
- The `dsh-free-search` dependency is a local `link:` specifier. See [Installation](INSTALLATION.md).

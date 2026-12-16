# Mulqi Websearch

One DeepSeek Harness (DSH) `ctx.web` plugin that replaces four bundles: `dsh-free-search`, `@liustack/modsearch`, `dsh-web-monid`, and `dsh-web-monid-fallback`.

Those four each registered a provider with the same seam. The seam selects one id, so the rest sat idle. This plugin registers **one search provider** and **one fetch provider** that front every backend behind a round-robin ring with bounded fallback.

**Current version:** 1.7.0 · **License:** MIT · **Runtime:** Node `^24.22.3 || >=26.13.1` · **Package:** ESM

## Providers

| Provider id | Kind | Backends |
|---|---|---|
| `mulqi-websearch` | search | `ddg`, `ddg-lite`, `bing`, `searxng`, `anysearch`, `exa-mcp`, `keenable`, `tavily`, `exa`, `tinyfish`, `firecrawl`, `monid`, `perplexity`, `deepseek-official`, `modsearch` |
| `mulqi-fetch` | fetch | direct HTTP fetch, then the modsearch page reader |

The core `web_search` / `web_fetch` tools route through these providers once the seam is pinned to the two ids.

## Tools

| Tool | Purpose |
|---|---|
| `advanced_search` | Search through the ring; supports `timeRange`, `maxResults`, `engine` |
| `free_search_test` | Probe engines; report availability, timing, cooldowns, missing keys |
| `platform_search` | `github`, `v2ex`, `bilibili`, `reddit`, `hn`, `stackoverflow`, `wikipedia`, `npm` |
| `x_search` | X/Twitter posts through the modsearch bridge |
| `read_page` | Read one URL into summary, content, links, uncertainty, warnings |
| `search_stats` | Read bounded process-start cache and per-engine latency/failure metrics |
| `fetch_many` | Fetch multiple URLs in one bounded batch, reusing fetch cache and HTML distillation |
| `search_many` | Run multiple queries in one bounded batch, with dedupe and combined sources |
| `search_then_read` | Search, then fetch the top result pages and return bounded excerpts |

## Rotation in one paragraph

Every search starts at the next engine in the ring (`cursor++`). Healthy engines are tried before cooling ones, capped by `maxAttempts` (default 6). A failure puts an engine on exponential cooldown from 30s to 10min; a legitimate zero-result answer does not. An explicit `engine` is tried first but still falls back on failure. `timeRange` prioritizes engines that honor a window. Abort always wins. A whole search has a 100000ms wall budget. See [Architecture](docs/ARCHITECTURE.md).

## Egress-aware search (rate-limit survival)

A datacenter IP is refused by some engines *deterministically* (DuckDuckGo: HTTP 202 anti-bot in ~150 ms for every header set; Bing: 200 with a JS-only page; public SearXNG: 429, all measured on this host). Retrying those paths is pure waste, so the scheduler:

- classifies failures (`BLOCKED` vs `FAILED`) and never retries a refusal inside one call;
- quarantines a blocked engine for 30 min (doubling to 6 h), not 30 s;
- orders engines by cost tier — free quota API → IP-rate-limited scraper → paid key → CLI bridge — rotating inside a tier;
- marks the egress suspicious after 2 scraper refusals in 10 min and tries scrapers last;
- reports the state: `free_search_test` returns `egress.blocked` and `egress.advice`.

Measured on this blocked host: a refused engine costs **136 ms instead of 3.4 s** (25× cheaper), and a cold search lands on a working quota engine (exa-mcp 570 ms, keenable 500 ms) instead of walking every scraper. Engine IP rotation is deliberately not implemented: the host has no IPv6 and no proxy pool, and inventing a proxy layer without one would be untestable. When proxies exist, they plug in as an `egress.proxies[]` pool at the same health layer.

## Performance

- **Search result cache** — successful normalized outcomes are kept in a
  bounded in-memory cache (LRU 50 entries, default TTL 60s,
  `searchCacheTtlMs: 0` disables). Repeated identical searches — a common LLM
  pattern — hit the cache instead of re-running the network + parse pipeline.
  Concurrent identical calls share one in-flight attempt (single-flight).
  Failures are never cached; aborts bypass the cache.
- **Early-exit HTML parsing** — DuckDuckGo/Bing/DuckDuckGo-Lite result pages
  are scanned with `exec` and stop at the requested result cap instead of
  re-matching every block of a ~1MB page.
- **CLI path memo** — the modsearch manifest resolution runs once per process.
- **Conservative dedupe** — source URLs are deduped by a canonical form that ignores default ports, fragments, and known tracking params, without changing the public `url` field.
- **Whitespace-normalized cache keys** — repeated searches that differ only in extra whitespace share one cache entry; case is preserved.
- **Bounded `search_stats`** — process-start cache counters and per-engine p50/p95 latency are available without adding state outside the process.
- **Domain diversity** — search results are capped at two per host when the list is cut, then filled back from the original order if needed.
- **HTML→text fetch** — HTML fetches are distilled to readable text by default; `fetchDistillHtml: false` restores raw HTML.
- **Engine health across restarts** — cooldowns and egress blocks are saved to `$DSH_HOME/state/` as they change (coalesced, one write per 5s) and restored at load, so a restart does not rediscover a blocked engine; `persistEngineHealth: false` keeps it in memory.
- **Charset-aware decoding** — bodies are decoded with the encoding they declare (header, then `<meta>`, then UTF-8), so a Shift_JIS or windows-1252 page arrives as text instead of replacement characters.
- **Fetch cache** — successful 2xx fetches are cached briefly in memory; `fetchCacheTtlMs: 0` disables it.
- **Wayback fallback** — a 404/5xx, empty body, or unreachable host is retried once against the Wayback Machine and returned with `archived: true`; `fetchArchiveFallback: false` disables it.
- **Stale-if-error** — when every search backend fails, the last successful cached answer can be returned, always flagged `stale: true` with `staleAgeMs`.
- **Agent workflow batches** — `fetch_many`, `search_many`, and `search_then_read` reduce repeated tool round-trips while staying bounded by shared wall budgets and the existing cache/distillation pipeline.

Measured offline (`bench/bench.mjs`, 853KB fixture pages, median of 20 runs):

| Workload | v1.2.2 | v1.3.0 |
|---|---|---|
| DDG HTML parse | 2.81 ms | 0.39 ms (7.3×) |
| Bing HTML parse | 2.15 ms | 0.30 ms (7.1×) |
| 10 serial identical searches (150 ms engine) | 1505 ms / 10 calls | 151 ms / 1 call |
| 8 parallel identical searches | 8 engine calls | 1 engine call (single-flight) |
| fetch 200KB local page | 15.3–15.9 ms | 15.5–16.6 ms (no regression) |

Parser rewrites are gated by a differential check: `bench/bench.mjs --save`
records reference output with the old parser, `--check` fails if the new
parser's output differs.

## Documentation

| Document | Contents |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Components, request lifecycle, ring ordering, cooldown, bounds, SearXNG walker |
| [Installation](docs/INSTALLATION.md) | Bundle placement, module resolution, profile registration, provider pin, restart |
| [Quick Start](docs/QUICKSTART.md) | First search, engine probe, fetch, platform and X search |
| [API Reference](docs/API_REFERENCE.md) | Providers, tools, parameters, result shapes, error codes, exports |
| [Configuration](docs/CONFIGURATION.md) | Every config key, default, key resolution, clamping, dotenv sources |
| [Development Guide](docs/DEVELOPMENT.md) | Layout, scripts, test suite, local dev loop, release checklist |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Symptom-based diagnosis with exact error strings and checks |
| [Egress](docs/EGRESS.md) | Proxy/WARP dispatcher swap: loopback bypass, egress log, incident evidence, limits |

Internal working notes remain in [NOTES.md](NOTES.md).

## Verification status

As of 2026-12-16 (v1.7.0 line), `npm run verify` passes 230 tests, 0 failures, in about 12 seconds. Live probes on this host (v1.2.2): Exa MCP search returned 3 sources in 604ms; `example.com` fetch returned status 200 with a 500-character capped body and `truncated: true`; a 100000-character search summary and a 100000-character X summary were both capped to 500 characters with `truncated: true`. Run your own checks after installation — see [Quick Start](docs/QUICKSTART.md).

## Repository

- Source: `/home/administrator/workspace/mulqi-websearch` (git checkout; local commits are not pushed automatically)
- Upstream: `https://github.com/mulqizamzam/mulqi-websearch`
- Issues: `https://github.com/mulqizamzam/mulqi-websearch/issues`

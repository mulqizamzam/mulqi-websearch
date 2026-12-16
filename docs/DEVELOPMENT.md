# Development Guide

## Layout

```
lib/index.js             plugin entry, providers, tools, key resolution, HTTP fetch
lib/scheduler.js         ring, cooldown, wall budget, abort helper
lib/backends.js          descriptors, private engines, CLI bridge, SearXNG walker
lib/result-cache.js      bounded single-flight TTL cache for search outcomes
lib/metrics.js           bounded process-start search metrics for search_stats
lib/html-distill.js      conservative HTML-to-text distillation for fetch bodies
lib/archive.js           Wayback availability parsing and raw-capture URL rewriting
lib/charset.js           charset precedence, <meta> sniffing, UTF-8 validity checks
lib/fetch-metrics.js     process-local archive/charset counters for search_stats
lib/health-state.js      atomic engine-health file and its coalesced writer
lib/searxng-store.js     per-apply SearXNG instance-cooldown store (extension, pruning, persistence rows)
lib/net-policy.js        public-URL assertion, fetchPublic, stall/size guards
lib/proxy.js             operator proxy pool: undici ProxyAgent, round-robin, per-proxy cooldowns
lib/warp.js              Cloudflare WARP egress: endpoint probing, warp-cli repair, direct failover
lib/egress.js            egress-health classification (BLOCKED vs FAILED), tier ordering, Retry-After parsing
lib/egress-scope.js      AsyncLocalStorage scope so only this plugin's work rides the egress dispatcher
bench/bench.mjs          offline performance benchmark (fixture + mock-backend)
test/regression.test.mjs core Node built-in tests
test/perf-cache.test.mjs cache + parser performance regressions
test/egress.test.mjs     failure taxonomy, block quarantine, tier ordering
test/foundation.test.mjs cache normalization, canonical dedupe, cache stats, metrics
test/wave-b.test.mjs     domain diversity, HTML distill, fetch cache, stale-if-error
test/wave-c.test.mjs     fetch_many, search_many, search_then_read
test/archive.test.mjs    Wayback fallback: helpers, offline replay path, miss cache
test/charset.test.mjs    header/meta precedence, legacy decoding, misdeclared UTF-8, caps
test/engines.test.mjs    paid-engine request/parse contracts (TinyFish, Firecrawl, Monid)
test/fetch-metrics.test.mjs archive/charset counters and their search_stats surface
test/health-state.test.mjs  state-path rules, atomic round trip, coalesced saves, restart persistence
test/retry-after.test.mjs   Retry-After parsing, cooldown hints, SearXNG instance windows
test/key-pools.test.mjs       key-pool rotation, per-key cooldowns, position-only persistence
test/proxy.test.mjs         operator proxy pool: routing, round-robin, cooldowns, direct fallback
test/searxng-store.test.mjs   per-apply SearXNG store: extension semantics, isolation, restart persistence
test/warp.test.mjs          WARP egress: proxy-mode parsing, live-endpoint failover, repair guards
cordis.patch.yml         bundle patch
docs/                    this documentation
README.md                overview and navigation
NOTES.md                 internal working notes (Indonesian)
package.json             manifest, scripts, peer dependencies
```

`package.json` is ESM (`"type": "module"`), declares `engines.node ^24.22.3 || >=26.13.1` (plus `engines.dsh ^0.2.3-alpha.2`), and exports `.` → `lib/index.js` plus `./package.json`. This is a git working tree (remote: `github.com/mulqizamzam/mulqi-websearch`); publish from a git checkout, never by hand-editing an installed profile's `package.json` or `cordis.patch.yml`.

## Scripts

```bash
npm run check    # node --check on all lib files
npm test         # node --test test/*.test.mjs
npm run verify   # check + test
node bench/bench.mjs --save   # write fixture references (before a parser change)
node bench/bench.mjs --check  # verify parse output equals the saved references
```

Direct equivalents:

```bash
node --check lib/backends.js lib/scheduler.js lib/index.js
node --test test/regression.test.mjs
```

As of 2026-12-16 (v1.7.0 line) the suite reports 230 tests across 16 files (regression 70, warp 18, wave-c 19, archive 15, charset 15, wave-b 15, proxy 14, perf-cache 13, health-state 10, key-pools 6, searxng-store 5, retry-after 7, egress 7, foundation 7, engines 5, fetch-metrics 4), 0 failures, in about 12 seconds. The wall time is dominated by `test/proxy.test.mjs` (its stall-guard and cooldown fixtures); the other fifteen files finish in under 5 seconds combined.

## What the tests lock

| Group | Tests |
|---|---|
| Tool output | absent `content` is omitted, not `undefined`; every tool has `output.schema` and `output.render`; renderers read the result, not the arguments |
| Registration | exactly one search provider and one fetch provider, with the expected ids |
| Platform map | `PLATFORMS` is an object map; `platform_search` enum matches its keys |
| SearXNG | response classifier covers JSON, zero results, `403`/`429`, anti-bot HTML, disabled JSON; instance walk stays inside budget |
| Ring | starting engine rotates; failures fall back and enter cooldown; abort wins; hung ring stops at `searchBudgetMs` |
| Fetch | body capped before full buffering; exact-cap truncation reported; non-http scheme rejected; stalled fetch aborts at deadline |
| CLI / pages | `MODSEARCH_CLI` override honored; `read_page` caps CLI envelope |
| Semantics | empty result does not start cooldown; all-empty gives `MULQI_NO_RESULTS`; invalid `timeRange` rejected locally |
| Foundation | whitespace-only cache key normalization; conservative URL canonical dedupe; cache hit/miss/in-flight counters; bounded `search_stats` metrics and redacted last-error strings |
| Wave 2 | domain diversity cap; HTML distillation guard; fetch cache 2xx-only behavior; stale-if-error without inflating fresh engine metrics |
| Wave 3 | bounded `fetch_many`, `search_many`, and `search_then_read` workflows; shared batch budgets; renderer cards that do not dump full bodies |
| Archive | availability-payload validation; raw-capture URL rewriting; 404 and network-error rescue; unchanged 404 when no capture exists; opt-out honored; `FETCH_*` refusal never laundered through the archive |
| Persistence | path resolution needs a home; state round-trips atomically; expired and unknown-engine rows are dropped; a cooldown survives a second plugin load through a temporary `DSH_HOME`; nothing is written without one |
| Observability | archive counters separate rescue from miss and error; charset counters ignore UTF-8 and stay bounded to 8 labels; `search_stats` reports both after a real fetch |
| Charset | header charset wins; `<meta charset>` and `<meta http-equiv>` used only without a header; UTF-8 bytes override a misdeclared legacy label; unknown label falls back with `charsetRejected`; character cap still enforced on the buffered path |

## Local development loop

1. Edit files under `lib/` or `test/`.
2. Run `npm run verify`. Both syntax and behavior must pass before installing anywhere.
3. For real-network checks, import the plugin in a small ESM script with a fake Cordis context. Register providers through `ctx.web.registerSearchProvider` / `registerFetchProvider`, call `apply(ctx, config)`, then invoke `ctx._search.search(...)` or `ctx._fetch.fetch(...)`. This exercises the real code without a running DSH server.
4. Install into a profile and verify in the GUI only after the suite is green. Editing `node_modules/mulqi-websearch` under a running server does not reload it.

## Adding a backend

A backend is a plain descriptor:

```js
{
  id: 'example', label: 'Example', group: 'free', time: false,
  timeoutMs: 15_000,
  key: 'EXAMPLE_API_KEY',        // omit when keyless
  run: (query, maxResults, ctx, signal) => ({ sources: [...], truncated: false }),
}
```

- `run` must return a `WebSearchResult`-shaped object or throw; `normalizeResult()` handles field shaping.
- If a `key` is declared, add the name to `KEY_NAMES` in `lib/index.js` so key resolution can find it.
- `time: true` means the engine accepts the parsed range from `ctx.timeParsed`.
- Update the backend table in [API Reference](API_REFERENCE.md) and add a focused test.

## Release checklist

1. Bump `version` in `package.json`.
2. Keep `files` in sync with shipped content: `lib`, `test`, `docs`, `cordis.patch.yml`, `README.md`, `NOTES.md`, `LICENSE`.
3. Run `npm run verify`; record pass counts.
4. Run a real search and a real fetch; record latency and source counts.
5. Confirm `cordis.patch.yml` still pins both provider ids.
6. Publish from a git checkout. Install into the active profile and restart `dsh web`; verify with `free_search_test`.

## Dependency notes

`dsh-free-search` is a local `file:` dependency supplied by this host's checkout, and `@liustack/modsearch@^5.10.17` is a registry dependency used for `read_page`, `x_search`, and the fetch fallback. Ten search engines plus helpers are reused from dsh-free-search so upstream fixes land here. Three paid engines and the SearXNG walker are implemented locally. Peer ranges cover both the installed `0.2.1-rc.2` and the running `0.2.3-alpha.2` DSH prereleases; semver prerelease rules require an explicit `||` branch for each. Installation uses `plugin_manager install_bundle` with this package directory; do not hand-write the profile's `package.json` or `cordis.patch.yml`.

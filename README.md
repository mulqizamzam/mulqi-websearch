# Mulqi Websearch

One DeepSeek Harness (DSH) `ctx.web` plugin that replaces four bundles: `dsh-free-search`, `@liustack/modsearch`, `dsh-web-monid`, and `dsh-web-monid-fallback`.

Those four each registered a provider with the same seam. The seam selects one id, so the rest sat idle. This plugin registers **one search provider** and **one fetch provider** that front every backend behind a round-robin ring with bounded fallback.

**Current version:** 1.2.2 · **License:** MIT · **Runtime:** Node `^24.22.3 || >=26.13.1` · **Package:** ESM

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

## Rotation in one paragraph

Every search starts at the next engine in the ring (`cursor++`). Healthy engines are tried before cooling ones, capped by `maxAttempts` (default 6). A failure puts an engine on exponential cooldown from 30s to 10min; a legitimate zero-result answer does not. An explicit `engine` is tried first but still falls back on failure. `timeRange` prioritizes engines that honor a window. Abort always wins. A whole search has a 100000ms wall budget. See [Architecture](docs/ARCHITECTURE.md).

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

Internal working notes remain in [NOTES.md](NOTES.md).

## Verification status

At v1.2.2, `npm run verify` passed 45 tests, 0 failures, in about 2.1 seconds. Live probes on this host: Exa MCP search returned 3 sources in 604ms; `example.com` fetch returned status 200 with a 500-character capped body and `truncated: true`; a 100000-character search summary and a 100000-character X summary were both capped to 500 characters with `truncated: true`. Run your own checks after installation — see [Quick Start](docs/QUICKSTART.md).

## Repository

- Source: `/home/administrator/workspace/mulqi-websearch` (workspace copy; not a git checkout)
- Upstream: `https://github.com/mulqizamzam/mulqi-websearch`
- Issues: `https://github.com/mulqizamzam/mulqi-websearch/issues`

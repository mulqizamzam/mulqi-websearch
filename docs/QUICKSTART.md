# Quick Start

Assumes the bundle is installed and the seam is pinned. See [Installation](INSTALLATION.md).

## 1. Confirm the plugin is mounted

```
free_search_test
```

Expected tool output fields:

| Field | Meaning |
|---|---|
| `ok` / `total` | Engines that returned at least one source / engines probed |
| `elapsedMs` / `budgetMs` | Probe time against the 90000ms budget |
| `results[]` | Per-engine `id`, `ok`, `ms`, `sources`, or `error` |
| `health[]` | Snapshot from `scheduler.snapshot()`: `coolingMs`, `failures`, `lastMs`, `lastError`, `keyPresent` |

An entry reading `<KEY> is not configured` is expected for engines whose API key is absent. Search still works through the keyless engines.

## 2. Run your first search

```
advanced_search query:"DeepSeek Harness" maxResults:3
```

Result fields: `ok`, `backend`, optional `content`, `sources[]`, `truncated`, `attempts[]`. `backend` is the engine that answered. `attempts[]` records engines that failed or returned empty before the winner.

Verified example on this host: `ddg` returned 3 sources in 724ms, first URL `https://www.deepseek.com/en/harness/`.

## 3. Force an engine

```
advanced_search query:"DeepSeek Harness" engine:"bing"
```

`engine` must be one of the 15 ids in [API Reference](API_REFERENCE.md#backends). The named engine is tried first; the ring still falls back if it fails. This is a preference, not a hard pin.

## 4. Restrict a time window

```
advanced_search query:"model release" timeRange:"week" maxResults:5
```

Accepted values come from `parseTimeRange()`: `day`, `week`, `month`, `year`; relative forms like `12h`, `3d`, `2mo`, `1y`; an absolute date `YYYY-MM-DD`. An unparseable value is rejected locally with `invalid timeRange: <value>` before any network call. Only engines marked time-capable receive the window; others are best effort.

## 5. Fetch a page

```
read_page url:"https://example.com/"
read_page url:"https://example.com/" query:"what is this page about"
```

Returns `summary`, `content`, `links[]`, `uncertainty[]`, `warnings[]`, and `truncated`. `content` and `summary` are capped at `maxBodyChars` (default 200000). The same capability is available as core `web_fetch` through the pinned `mulqi-fetch` provider.

Verified example: `example.com` returned status 200, a 500-character body at `maxBodyChars: 500`, and `truncated: true`.

## 6. Search a specific platform

```
platform_search platform:"github" query:"deepseek harness" maxResults:3
```

Valid platforms: `github`, `v2ex`, `bilibili`, `reddit`, `hn`, `stackoverflow`, `wikipedia`, `npm`. Verified example: github returned 3 sources in 493ms.

## 7. Search X / Twitter

```
x_search query:"DeepSeek Harness" max_results:8
```

Uses the modsearch CLI bridge. Requires a resolvable modsearch CLI; see [Configuration](CONFIGURATION.md#modsearch-cli-resolution). Returns `summary`, `items[]`, `uncertainty[]`, `status` (`ok` or `degraded`), and `truncated`. `summary` is capped at `maxBodyChars`; `items[]` are preserved.

## Typical first-run outcome

On the host used for verification, three keys were present in `$DSH_HOME/.env`: `TINYFISH_API_KEY`, `MONID_API_KEY`, and `TAVILY_API_KEY`. The remaining paid engines reported `key is not configured`. That is normal. The keyless engines — `ddg`, `ddg-lite`, `bing`, `searxng`, `anysearch`, `exa-mcp`, `keenable`, `modsearch` — carry searches until more keys are added.

For failures and diagnostics, see [Troubleshooting](TROUBLESHOOTING.md).

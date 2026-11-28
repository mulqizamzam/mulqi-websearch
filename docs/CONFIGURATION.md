# Configuration

Every option below is read by `apply(ctx, config)` in `lib/index.js`. Config is passed by the host from the plugin's Cordis entry. A profile-level patch row for an id **replaces** that entry's whole config — restate every key you want to keep.

## Seam configuration vs plugin configuration

The `ctx.web` seam itself has only two config keys:

```yaml
- id: web
  config:
    searchProvider: mulqi-websearch
    fetchProvider: mulqi-fetch
```

`searchTimeoutMs` and `fetchTimeoutMs` on the **seam** do not exist in this version; `searchTimeoutMs` belongs to `tool-web`. The plugin has its own `fetchTimeoutMs` option, documented below. Provider ids can also be overridden by `DSH_WEB_SEARCH_PROVIDER` / `DSH_WEB_FETCH_PROVIDER` in the launcher environment.

## Plugin config reference

| Key | Type | Default | Effect |
|---|---|---|---|
| `maxAttempts` | number | `min(backends.length, 6)` = 6 | Maximum engines tried in one search |
| `searchBudgetMs` | number | 100000 | Whole-search wall budget; configured values are clamped to <= 115000 |
| `cooldownBaseMs` | number | 30000 | First failure cooldown; doubles per failure |
| `cooldownMaxMs` | number | 600000 | Cooldown ceiling |
| `fetchTimeoutMs` | number | 100000 | Fetch deadline; clamped to <= 115000 |
| `maxBodyChars` | number | 200000 | Character cap for HTTP body, search `content`, and modsearch page/X `summary` |
| `region` | string | unset | Forwarded to DuckDuckGo HTML |
| `lang` | string | unset | Forwarded to DuckDuckGo HTML, Bing, and `platform_search` |
| `bingMarket` | string | unset | Forwarded to Bing |
| `safeSearch` | string | unset | Forwarded to DuckDuckGo HTML / Lite and Bing |
| `searxngInstances` | string[] | unset | Base URLs for the SearXNG JSON API walker |
| `modsearchCli` | string | unset | Path to the modsearch CLI entry |
| `keys` | object | unset | API key overrides; see below |

Full example:

```yaml
- id: mulqi-websearch
  config:
    maxAttempts: 6
    searchBudgetMs: 100000
    cooldownBaseMs: 30000
    cooldownMaxMs: 600000
    fetchTimeoutMs: 100000
    maxBodyChars: 200000
    region: us-en
    bingMarket: en-US
    lang: en
    safeSearch: moderate
    modsearchCli: /path/to/modsearch/dist/main.js
    searxngInstances: ["https://your-searxng.example"]
    keys:
      TAVILY_API_KEY: "..."
```

## API keys

Recognized names are exported once as `KEY_NAMES` from `lib/backends.js` and re-exported by `lib/index.js`: `TINYFISH_API_KEY`, `FIRECRAWL_API_KEY`, `MONID_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `KEENABLE_API_KEY`, `PERPLEXITY_API_KEY`, `DEEPSEEK_API_KEY`. A regression test asserts every key-gated backend uses a declared name.

Resolution order, first non-nullish value wins:

1. `config.keys.<NAME>`
2. `process.env.<NAME>`
3. launch environment via `launchEnvironmentOf(ctx).get(NAME)?.value`
4. empty string

The launch environment has three layers in trust order: inherited process environment, `<invocation cwd>/.env`, and `$DSH_HOME/.env`. The snapshot is built at process start, so a `.env` edit requires a restart. This plugin does not read the DSH credential store.

A key-gated engine without a key is skipped locally: no network call, no cooldown. `free_search_test` reports it as `<NAME> is not configured`.

## Time range parsing

`parseTimeRange()` from `dsh-free-search` accepts:

- named values `day` (1 day), `week` (7), `month` (30), `year` (365);
- relative forms such as `12h`, `3d`, `2mo`, `1y`, with aliases `hour`/`hours`, `day`/`days`, `week`/`weeks`, `month`/`months`, `year`/`years`;
- absolute dates `YYYY-MM-DD`.

Invalid input returns `undefined`; `buildRequest()` rejects it with `invalid timeRange: <value>`. The upstream regex accepts any `YYYY-MM-DD` shape, so `isValidIsoDate()` additionally rejects impossible dates such as `2026-13-45` and `2026-02-30`. Engines marked `time: true` get the parsed range; others receive the query without a window. SearXNG maps days to `day` (<= 2), `week` (<= 14), `month` (<= 90), else `year`.

## Modsearch CLI resolution

`resolveModsearchCli()` (`lib/backends.js:52`) checks, in order:

1. `config.modsearchCli`
2. `process.env.MODSEARCH_CLI`
3. `require.resolve('@liustack/modsearch')` from this plugin's own module graph
4. `<package dir>/dist/main.js` from the resolved `@liustack/modsearch/package.json`

With none present, modsearch engines fail with `modsearch CLI not configured: set modsearchCli or MODSEARCH_CLI`. There is no hardcoded host path in v1.2.1. The CLI child is killed after 70000ms, or immediately if stdout/stderr exceeds 1000000 characters.

## SearXNG

Public instances mostly refuse the JSON API. Configure your own with `searxngInstances`. The walker uses a 6000ms per-instance timeout, a 12000ms total budget, and marks a refusing instance dead for 600000ms. A `403`, `429`, or anti-bot HTML body counts as refusal; zero JSON results does not.

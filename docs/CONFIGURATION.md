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
| `fetchDistillHtml` | boolean | `true` | Distill HTML fetch bodies into text; `false` keeps raw HTML |
| `fetchCacheTtlMs` | number | 300000 | In-memory TTL for successful 2xx fetches; `0` disables, values clamp to <= 3600000 |
| `fetchArchiveFallback` | boolean | `true` | Rescue a failed fetch (non-2xx, empty body, network error) from the Wayback Machine; never applied to a `FETCH_*` policy refusal |
| `fetchArchiveEndpoint` | string | `https://archive.org/wayback/available` | Availability-API endpoint; override it for a self-hosted archive proxy (the suite points it at a local server) |
| `fetchArchiveMissTtlMs` | number | 600000 | How long a page the archive has no capture for is remembered, so a repeat fetch does not pay another lookup; `0` disables, values clamp to <= 21600000 |
| `persistEngineHealth` | boolean | `true` | Save engine cooldowns and blocks to `$DSH_HOME/state/mulqi-websearch-health.json` on unload and restore them on load; `false` keeps health in memory only |
| `engineHealthStatePath` | string | unset | Explicit state-file path; overrides the `$DSH_HOME` location |
| `engineHealthSaveIntervalMs` | number | 5000 | Coalescing window for saving engine health; `0` writes only when the plugin unloads, values clamp to <= 600000 |
| `searchCacheTtlMs` | number | 60000 | In-memory TTL for successful search outcomes; `0` disables the cache, values clamp to <= 600000 |
| `blockedCooldownBaseMs` | number | 1800000 | Quarantine for an engine that refused the egress (anti-bot/403/429); doubles per consecutive refusal. An engine that sends `Retry-After` overrides this in both directions, clamped to 5s..`blockedCooldownMaxMs` |
| `blockedCooldownMaxMs` | number | 21600000 | Quarantine ceiling for refused engines |
| `suspicionWindowMs` | number | 600000 | Window in which scraper refusals count towards egress suspicion |
| `suspicionThreshold` | number | 2 | Scrapers refused inside the window that mark the egress suspicious |
| `maxBodyChars` | number | 200000 | Character cap for HTTP body, search `content`, and modsearch page/X `summary` |
| `region` | string | unset | Forwarded to DuckDuckGo HTML |
| `lang` | string | unset | Forwarded to DuckDuckGo HTML, Bing, and `platform_search` |
| `bingMarket` | string | unset | Forwarded to Bing |
| `safeSearch` | string | unset | Forwarded to DuckDuckGo HTML / Lite and Bing |
| `searxngInstances` | string[] | unset | Base URLs for the SearXNG JSON API walker; every entry must be a string `http(s)` URL, anything else fails the engine with an actionable error |
| `modsearchCli` | string | unset | Path to the modsearch CLI entry |
| `keys` | object | unset | API key overrides; see below |
| `networkPolicy` | object | `{}` | Public-host/DNS/redirect policy for fetch targets; see below |
| `childEnvAllowlist` | string[] | unset | Extra environment names passed to the modsearch CLI child; see below |
| `proxies` | string[] | unset | Operator egress proxies for every plugin-issued HTTP call; see below |
| `warp` | boolean \| `'auto'` | unset | Let the plugin own Cloudflare WARP egress: it finds a live WARP proxy endpoint (or repairs it), routes its HTTP calls through it and falls back to the direct path when it dies; see below |
| `warpProxyUrl` | string | unset | Explicit WARP proxy URL; overrides port probing |
| `warpPorts` | number[] | `[40001, 40000]` | Local ports probed for the WARP proxy when `warpProxyUrl` is not set |
| `warpRepair` | boolean | `false` | Allow the plugin to run `warp-cli` (proxy mode, port, connect) when the endpoint is down; needs the narrow sudoers rule documented below |
| `warpSudo` | boolean | `true` | Run repair commands as `sudo -n warp-cli` (set `false` only when warp-cli needs no elevation) |
| `warpProbeUrl` | string | `https://1.1.1.1/cdn-cgi/trace` | Endpoint probed through a candidate proxy to prove the tunnel carries traffic |
| `warpRetryMs` | number | `60000` | How long a probe result (alive or dead) is trusted before re-probing |
| `warpGuardMs` | number | `8000` | How long a request may sit on the WARP dispatcher before the attempt is aborted and retried on the direct path (clamp 1000-30000) |
| `proxyGuardMs` | number | `8000` | How long a request may sit on an explicit `proxies` entry before it fails with `MULQI_EGRESS_TIMEOUT` naming the proxy (clamp 1000-30000) |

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
    networkPolicy:
      allowPrivateHosts: false
      allowHosts: []
      allowPorts: []
      maxRedirects: 5
    childEnvAllowlist: []
    proxies: ["http://127.0.0.1:40000"]
    keys:
      TAVILY_API_KEY: "..."
```

## Egress health

Search engines are split into cost tiers (`lib/egress.js`), tried cheapest reliable capacity first:

| Tier | Engines | Why |
|---|---|---|
| `free-api` | anysearch, exa-mcp, keenable, (modsearch is `bridge`) | free quota; their limits are per key/quota, not per IP |
| `scraper` | ddg, ddg-lite, bing, searxng | free but rate-limited by the egress IP |
| `paid` | tavily, exa, tinyfish, firecrawl, monid, perplexity, deepseek-official | reliable, costs money per call |
| `bridge` | modsearch | free, but a slow CLI with its own internal fallback |

A refusal (`BLOCKED`: HTTP 202 anti-bot, 403, 429, challenge page) is treated as deterministic: it is never retried inside one call and quarantines the engine for `blockedCooldownBaseMs` (30 min), doubling per consecutive refusal up to `blockedCooldownMaxMs` (6 h). A transient failure keeps the 30s–10min backoff. After `suspicionThreshold` scrapers were refused within `suspicionWindowMs`, the egress is marked suspicious and every scraper is tried only after all other tiers.

`free_search_test` exposes this state: `egress.blocked` lists quarantined engines and `egress.advice` says what still works. From a datacenter IP the measured reality is: DuckDuckGo answers 202 for every header set (~150 ms), Bing returns a JS-only page, public SearXNG answers 429 — while anysearch, exa-mcp and keenable keep serving results. When a proxy IS available (the common case: Cloudflare WARP's `warp-proxy` on a datacenter host), `proxies` restores the blocked scraper capacity: see the proxy egress section below. Without one, the plugin prefers quota engines instead of pretending code can create capacity.

## Proxy egress (`proxies`)

This bundle ships the WARP proxy default in its own `cordis.patch.yml`
(`- id: mulqi-websearch` -> `config.proxies`), so the plugin carries its egress
setting instead of the profile. A profile-level row with the same id overrides
it (for example `proxies: []` on a host that must egress directly, or another
proxy URL); the plugin degrades to the direct path when `proxies` is empty.

`proxies` is a list of `http(s)` proxy URLs (validated at load; a bad entry
fails the whole plugin load with an actionable `config.proxies: ...` error).
When non-empty, every HTTP call the plugin issues — search engines,
SearXNG instances, and the `mulqi-fetch` provider — is routed through the
proxies in round-robin order via undici's `ProxyAgent` (undici is a declared
dependency; the swap happens through its global dispatcher while the plugin
is loaded and is restored on disposal). The URL-level SSRF guard in
`lib/net-policy.js` still applies to target URLs; proxy addresses themselves
are operator configuration and are not subject to it. With `proxies` unset
the code path is byte-identical to the proxy-free plugin (no dispatcher
swap, no undici load).

The typical motivation is a datacenter egress IP that scrapers refuse:

```yaml
# Cloudflare WARP (2026 client): proxy mode lives in the daemon.
#   sudo warp-cli --accept-tos registration new
#   sudo warp-cli --accept-tos mode proxy
#   sudo warp-cli --accept-tos proxy port 40001   # 40000 default; pick a free port
#   sudo warp-cli --accept-tos debug connectivity-check disable   # WSL only
#   sudo warp-cli --accept-tos connect
- id: mulqi-websearch
  config:
    proxies: ["http://127.0.0.1:40001"]
```

After the change, `free_search_test` shows the previously quarantined
scrapers recovering (their health map is fed by the same scheduler, so no
clearing is needed — their next attempt simply succeeds through the proxy).

Verified end to end on 2026-12-04 against a live WARP tunnel (WSL host): the
dispatcher swap moved the egress IP from `158.140.180.27` to
`104.28.245.128`, and the plugin's forced `ddg` engine returned 3 sources
in ~0.8 s through the proxy versus ~3 s on the direct path. WSL caveats
(iptables prerequisite, `debug connectivity-check disable`, proxy-port
collisions) are listed in docs/TROUBLESHOOTING.md.

A proxy that accepts the connection and then never answers is bounded by
`proxyGuardMs` (default 8000): the call is aborted and fails with
`MULQI_EGRESS_TIMEOUT` naming the proxy, instead of burning the whole fetch
timeout. An explicit proxy list is never bypassed automatically — a silent
fallback to the direct path would hide a broken tunnel and defeat the reason
the proxy was configured. Clear `proxies` to egress directly.

Routing is scoped to this plugin's own work (`lib/egress-scope.js`): other
plugins and DSH's control plane in the same process keep the dispatcher that
was installed before this one, even though undici's dispatcher is global.

With more than one proxy, a member that refuses or cannot complete a
connection is taken out of rotation for 30 s (`proxy-down` in the egress log;
`search_stats` shows it under `egress.unhealthy`). Rotation never refuses all
traffic: when every member is cooling, the next one is still attempted.

Limitations: the modsearch CLI child process is a separate process and is
NOT routed by `proxies`; point it at a proxy through its own `HTTP(S)_PROXY`
environment if needed. The dispatcher swap is process-wide for the duration
of the plugin's life, because Node's global fetch has no per-call dispatcher
slot. Loopback traffic always bypasses the proxy, so DSH's own control plane
is never tunneled (see docs/EGRESS.md).

## WARP egress owned by the plugin (`warp`)

`warp: true` hands WARP to the plugin instead of to the operator: on every
search/fetch the plugin re-resolves a WARP proxy endpoint (TTL
`warpRetryMs`), swaps the global dispatcher in while it answers and restores
it the moment it stops answering, so an engine call never fails just because
the tunnel died. `warp` and `proxies` are mutually exclusive — one egress
owner per process.

A re-probe runs `warp-cli` (plain, then `sudo -n`) and probes each candidate,
so it is never waited on for more than 5 s by the request that triggered it:
the call proceeds on the direct path while resolution continues in the
background, and the next call sees the result. A dead-but-dropping endpoint
therefore costs a probe cycle, not a stalled search.

```yaml
- id: mulqi-websearch
  config:
    warp: true
    warpRepair: true        # needs the sudoers rule below
    warpPorts: [40001, 40000]
```

Coexistence with Tailscale (the reason for the tunnel-mode guard): WARP
**proxy mode** owns no routes and no DNS — it only listens on
`127.0.0.1:<port>` (SOCKS5 + HTTP CONNECT) — so `tailscaled` keeps the
default route, MagicDNS and the Funnel. If `warp-cli settings` reports a
*tunnel* mode (`Warp`, `WarpWithDnsOverHttps`, `WarpWithDnsOverTls`,
`TunnelOnly`), the plugin refuses to touch WARP and falls back to the direct
path instead of hijacking the overlay.

Host prerequisites (verified on this WSL host, see docs/TROUBLESHOOTING.md):

1. `warp-cli --accept-tos mode proxy` + `proxy port <port>` + `connect`
   (proxy mode is MASQUE only; WireGuard is rejected by warp-svc).
2. Passwordless sudo for those exact subcommands — sudo refuses wildcards in
   command arguments, so ports are listed explicitly:

   ```sudoers
   Cmnd_Alias MULQI_WARP = \
     /usr/bin/warp-cli settings, \
     /usr/bin/warp-cli --accept-tos status, \
     /usr/bin/warp-cli --accept-tos mode proxy, \
     /usr/bin/warp-cli --accept-tos proxy port 40000, \
     /usr/bin/warp-cli --accept-tos proxy port 40001, \
     /usr/bin/warp-cli --accept-tos connect, \
     /usr/bin/warp-cli --accept-tos disconnect
   administrator ALL=(root) NOPASSWD: MULQI_WARP
   ```

   `mode warp` is deliberately absent: nothing (plugin or shell) can switch
   WARP into a tunnel mode without a real password.
3. On WSL NAT, `eth0` must be MTU ~1400: the default 1280 makes the MASQUE
   QUIC stream lose packets and idle-time out (the tunnel reports Connected
   while every proxied request hangs). A one-shot systemd unit setting the
   MTU at boot is the durable fix.

A tunnel that dies *inside* the `warpRetryMs` window would otherwise hang every
request until `fetchTimeoutMs` (default 100 s). Two guards prevent that: the
attempt is aborted after `warpGuardMs` and retried once on the restored direct
dispatcher, and a request that fails outright drops the endpoint immediately
(`invalidate()`, no extra probe). A failure from a *healthy* tunnel (engine
refusal, 429) is rethrown untouched, so retries never mask real errors.

Measured with `warp: true` on this host: plugin fetch egress
`2a09:bac5:3a23:18be::277:8` (Cloudflare WARP) versus direct
`158.140.180.27`, and a forced `ddg` search returning 3 sources through the
tunnel. With WARP disconnected first, `warpRepair: true` reconnected it
(`mode proxy` → `proxy port 40001` → `connect`) and the very next fetch
already left through WARP.
## Search result cache

Successful normalized search outcomes are kept in a bounded in-memory cache
(`lib/result-cache.js`) and served to repeated identical searches instead of
re-running the engine. The cache key covers query, maxResults, timeRange,
engine, the key-presence fingerprint, the localisation options
(lang/bingMarket/safeSearch/region/searxngInstances/modsearchCli), and the
proxy list — the egress IP changes which engines answer, so a proxy change
never reads another egress identity's cached result. Key **values** are never part of
the key — only presence — so no secret is embedded in the key material.

Bounds: LRU of 50 entries, per-entry TTL (`searchCacheTtlMs`, default 60s).
Concurrent identical searches share one in-flight attempt (single-flight).
Failures are never cached. An already-aborted caller signal bypasses the
cache so the scheduler's abort semantics are unchanged. Cached hits return
fresh clones; callers can never mutate the shared entry.

Set `searchCacheTtlMs: 0` to restore strict per-call engine execution.

## API keys

Recognized names are exported once as `KEY_NAMES` from `lib/backends.js` and re-exported by `lib/index.js`: `TINYFISH_API_KEY`, `FIRECRAWL_API_KEY`, `MONID_API_KEY`, `TAVILY_API_KEY`, `EXA_API_KEY`, `KEENABLE_API_KEY`, `PERPLEXITY_API_KEY`, `DEEPSEEK_API_KEY`. A regression test asserts every key-gated backend uses a declared name.

Resolution order, first non-nullish value wins:

1. `config.keys.<NAME>`
2. `process.env.<NAME>`
3. launch environment via `launchEnvironmentOf(ctx).get(NAME)?.value` (the `@deepseek-ai/dsh-launch-environment` peer dependency is optional: when it is not installed the plugin degrades to the two sources above)
4. empty string

The launch environment has three layers in trust order: inherited process environment, `<invocation cwd>/.env`, and `$DSH_HOME/.env`. The snapshot is built at process start, so a `.env` edit requires a restart. This plugin does not read the DSH credential store.

A key-gated engine without a key is skipped locally: no network call, no cooldown. `free_search_test` reports it as `<NAME> is not configured`.

A key value may be a **pool**: a comma-separated list or a JSON array (`TAVILY_API_KEY=k1,k2`, or `TAVILY_API_KEY: ["k1","k2"]` in `config.keys`). The engine rotates one key per attempt, and a key the API just refused is skipped for its own cooldown — 30 minutes for a quota 429, an hour for a 401/403 auth refusal, or the server's `Retry-After` when one is sent. While the whole pool is cooling the soonest-recovering key is re-proven, so a key that comes back is noticed at once. Refusals persist across restarts as **key positions, never as values**: the state file stays credential-free. A single key is a pool of one — no rotation, no bookkeeping.

## Time range parsing

`parseTimeRange()` from `dsh-free-search` accepts:

- named values `day` (1 day), `week` (7), `month` (30), `year` (365);
- relative forms such as `12h`, `3d`, `2mo`, `1y`, with aliases `hour`/`hours`, `day`/`days`, `week`/`weeks`, `month`/`months`, `year`/`years`;
- absolute dates `YYYY-MM-DD`.

Invalid input returns `undefined`; `buildRequest()` rejects it with `invalid timeRange: <value>`. The upstream regex accepts any `YYYY-MM-DD` shape, so `isValidIsoDate()` additionally rejects impossible dates such as `2026-13-45` and `2026-02-30`. Engines marked `time: true` get the parsed range; others receive the query without a window. SearXNG maps days to `day` (<= 2), `week` (<= 14), `month` (<= 90), else `year`.

## Network policy

`networkPolicy` applies to `mulqi-fetch` and `read_page`, not to search engines:

| Key | Default | Effect |
|---|---|---|
| `allowPrivateHosts` | `false` | When true, skip the public-host/port checks. Intended for local tests only. |
| `allowHosts` | `[]` | Exact host names (case- and trailing-dot-normalized) exempt from the private check. |
| `allowPorts` | `[]` | Extra ports allowed besides 80 and 443. |
| `maxRedirects` | `5` | Maximum validated manual redirect hops. |

Refusals carry `FETCH_INVALID_URL`, `FETCH_SCHEME_DENIED`, `FETCH_HOST_DENIED`, `FETCH_PORT_DENIED`, `FETCH_DNS_FAILED`, `FETCH_REDIRECT_DENIED`, or `FETCH_REDIRECT_LOOP`. These errors are fatal: no CLI fallback runs after one. The guard checks every DNS answer, and every IPv4-in-IPv6 disguise — v4-compatible (`::1.2.3.4`), v4-mapped (`::ffff:1.2.3.4`), and NAT64 (`64:ff9b::/96`) — by extracting the embedded IPv4 address. A non-http(s) or unparseable fetch URL is refused up front with `FETCH_INVALID_URL`, so the CLI bridge never burns its 70s deadline on garbage. Redirect handling is manual so a public URL cannot bounce to a private one. Redirects followed **inside** the modsearch CLI cannot be observed by the plugin.

## Child process environment

`buildChildEnv()` passes only `PATH`, `HOME`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, common proxy variables, and names listed in `childEnvAllowlist`. `NODE_OPTIONS`, `LD_PRELOAD`, `NODE_EXTRA_CA_CERTS`, and every `DYLD_*` variable (the macOS dylib-injection equivalent of `LD_PRELOAD`) are always rejected. No API key from `process.env` or `config.keys` reaches the CLI unless explicitly allowlisted. Error fragments from the CLI are still passed through `redactSecrets()`.

## Modsearch CLI resolution

`resolveModsearchCli()` (`lib/backends.js`) checks, in order:

1. `config.modsearchCli`
2. `process.env.MODSEARCH_CLI`
3. `require.resolve('@liustack/modsearch')` from this plugin's own module graph
4. `<package dir>/dist/main.js` from the resolved `@liustack/modsearch/package.json`

With none present, modsearch engines fail with `modsearch CLI not configured: set modsearchCli or MODSEARCH_CLI`. There is no hardcoded host path in v1.2.2. `@liustack/modsearch@^5.10.17` is installed in this package's `node_modules`, so `require.resolve()` normally finds `<pkg>/dsh/index.js` and the CLI at `<pkg>/dist/main.js`. The CLI child is killed after 70000ms, or immediately if stdout/stderr exceeds 1000000 characters.

## SearXNG

Public instances mostly refuse the JSON API. Configure your own with `searxngInstances`. The walker uses a 6000ms per-instance timeout, a 12000ms total budget, and marks a refusing instance dead for 600000ms. A `403`, `429`, or anti-bot HTML body counts as refusal; zero JSON results does not. Response bodies are capped at 256000 characters: instances are third-party, and a hostile or broken one must not stream an unbounded JSON body into process memory (a truncated body fails to parse and is reported, not buffered).

Each plugin instance owns its dead-instance memory: two `apply()`s in one process never share it. With the default `$DSH_HOME` layout the memory also survives a restart — `mulqi-websearch-searxng.json` next to the engine health file, coalesced on the same `engineHealthSaveIntervalMs` window. A restart restores only entries still inside their deadline; an explicit `engineHealthStatePath` (single-file setup) does not persist the SearXNG store.

Tool-level bounds that are not config keys: search queries are capped at 1000 characters (`advanced_search`, `search_many`, `search_then_read`, `platform_search`, `free_search_test`), result limits must be positive integers (a fractional value is rejected with `result limit must be a positive number`), and `x_search` `max_results` clamps to 100. The scraper HTML engines (DuckDuckGo, DuckDuckGo Lite, Bing) cap the fetched page at 2000000 characters before parsing.

## Diagnostics

Search cache keys are normalized by trimming and collapsing whitespace; case is preserved. Source dedupe uses `canonicalSourceUrl()` and does not rewrite the public `url` field. The read-only `search_stats` tool exposes process-start search-cache counters, fetch-cache counters, bounded per-engine metrics, and `staleServed`.

Wave 2 adds two configuration keys:
- `fetchDistillHtml` controls HTML-to-text distillation on the HTTP fetch path.
- `fetchCacheTtlMs` controls the bounded in-memory cache for successful 2xx fetch results.

Fetch decoding has no configuration key: the response charset is taken from the `Content-Type` header, then from a `<meta>` declaration, then UTF-8, with valid UTF-8 bytes overriding a misdeclared legacy label. Only an HTML body that declares no charset is buffered up to `maxBodyChars * 3 + 16` bytes so the encoding can be settled from `<meta>` or the bytes; every UTF-8 body keeps streaming without buffering.

Stale-if-error uses a fixed one-hour stale window when the normal search cache is enabled; it is not separately configurable.

The archive fallback adds two keys. `fetchArchiveFallback` (default `true`) makes a failed fetch ask the Wayback Machine for a capture: a non-2xx status, an empty body, or a network error triggers one lookup plus one replay fetch, each bounded by 5000ms. A `FETCH_*` policy refusal is never retried against the archive, because a blocked host must stay blocked, and neither is an egress-proxy failure. `fetchArchiveEndpoint` overrides the availability-API URL; it exists so a test or a self-hosted archive proxy can answer locally. The replay request goes through the same policy and egress pipeline as every other HTTP fetch, and asks for the raw capture (`id_`) so the archive's own banner is not distilled into the page. A miss is remembered for `fetchArchiveMissTtlMs` (10 minutes by default): the caller still receives the original response, but the availability API is not asked again about a page it just said it does not have. A rescue is never cached, and an archive outage is not treated as a miss, so a capture that appears later is still found.

Dimension caveat: the fallback costs one round trip on pages that are already dead, so an operator with a metered egress link can turn it off.

Engine health is persisted only when a state directory exists: with `DSH_HOME` set (or `engineHealthStatePath` given) the plugin writes `$DSH_HOME/state/mulqi-websearch-health.json` when it unloads and restores it at load. The file holds engine ids, failure counts and deadline timestamps only - no URLs, no error strings, no credentials - is capped at 64KB, is written atomically (temp file + rename) with owner-only permissions, and drops every entry that expired or names an engine that no longer exists. Without `DSH_HOME` nothing is written at all, which is why a plain library load or the test suite never touches the filesystem. Saves coalesce into one write per `engineHealthSaveIntervalMs` window, and the pending timer is unref'd, so a save never keeps DSH alive and a `kill -9` loses at most one window instead of the whole file. Set the interval to `0` to return to unload-only writes.

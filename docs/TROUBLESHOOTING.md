# Troubleshooting

Diagnoses below use exact strings from the code and verified behavior.

## Plugin tools do not appear in the GUI

Check the running server's profile first:

```bash
echo "$DSH_PROFILE_DIR"
```

Then confirm in that directory:

- `dsh.profile.bundles` in `package.json` contains `mulqi-websearch`;
- `cordis.patch.yml` has `- id: web` with both `searchProvider: mulqi-websearch` and `fetchProvider: mulqi-fetch`;
- `node_modules/mulqi-websearch` resolves to the intended source.

A profile-level `- id: web` row replaces the whole config. Omitting one provider id leaves the seam partially configured. Bundle membership and environment snapshots are read at startup; a restart is required after a change.

On the host used for verification, the active profile was `/home/administrator/.dsh/profiles/web` and did **not** contain this bundle, while an older copy existed under `/home/administrator/agent-workspace/.dsh/profiles/web`. Installing into the inactive path leaves the GUI unchanged.

## `<NAME> is not configured`

Expected for an engine whose `config.keys.<NAME>`, process env, or launch env value is absent. The engine is skipped locally — no network call, no cooldown. Add the key to `$DSH_HOME/.env` or `config.keys`, then restart `dsh web` because the launch environment is frozen at start.

To inspect key presence without exposing values:

```bash
F=/home/administrator/.dsh/.env
grep -oE '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=' "$F" | tr -d ' ='
```

`KEENABLE_API_KEY` is optional: `keenable` works without it.

## `MULQI_NO_BACKEND`

Every queued engine is key-gated and no key is configured. Add at least one key, or rely on the keyless engines by not filtering them out with `engines` in `free_search_test`.

## `MULQI_ALL_BACKENDS_FAILED`

Every attempted engine threw. Read the `attempts` array on the error or the `fell back past:` line in the tool card; each entry carries `backend`, `error`, `ms`, `blocked`, `budgetLimited`, and `timedOut`. Causes include network failure, invalid credentials, CLI missing, and upstream API errors. `free_search_test` isolates which engines are currently answering, and `search_stats` shows the same engines' cooldowns without touching the network.

## `MULQI_NO_RESULTS`

Every attempted engine returned a valid zero-result answer. This is not an engine failure and starts no cooldown. Try a broader query or a different time window.

## `MULQI_BUDGET_EXHAUSTED`

The whole-search `searchBudgetMs` elapsed before any engine answered (default 100000ms; configured values clamped to 115000ms). The error carries `attempts`. It is also the honest answer when every engine was cut short by the remaining budget — those attempts show `budgetLimited: true` and `timedOut: true`, and none of them was cooled. Check upstream latency with `free_search_test`; reduce `maxAttempts` if several slow engines are being tried in sequence.

## `MULQI_ABORTED`

The caller's signal was aborted. Core `web_search` carries `tool-web`'s 30s signal; the plugin stops immediately and runs no further fallback attempt. This is expected on long-running searches under the tool deadline.

## `invalid timeRange: <value>`

`parseTimeRange()` returned `undefined` for the value. Use `day`, `week`, `month`, `year`, a relative form like `12h` / `3d` / `2mo` / `1y`, or `YYYY-MM-DD`. The request is rejected before any network call.

## `modsearch CLI not configured: set modsearchCli or MODSEARCH_CLI`

None of the four resolution sources produced a CLI path. Set `config.modsearchCli` or the `MODSEARCH_CLI` environment variable, or install `@liustack/modsearch` where this plugin can resolve it. This affects `modsearch` search, `read_page`, `x_search`, and the fetch fallback.

## `unsupported URL scheme: <scheme>`

`httpFetch()` accepts only `http:` and `https:`. `read_page` independently requires `/^https?:\/\//i`.

## `mulqi-fetch timed out after <ms>ms` or stalled fetch

`fetchTimeoutMs` (default 100000ms, clamped to 115000ms) aborted the fetch and released the socket via `withAbortTimeout()`. Check the target host's responsiveness. If the intended deadline is longer than 115000ms, the cap must be changed in code — configuration cannot exceed it.

## Scraper engines are blocked on a datacenter IP (anti-bot 202/403/429)

`free_search_test` shows `egress.suspicious: true` and quarantined scrapers
(`ddg`, `ddg-lite`, `bing`, `searxng`): the host's egress IP is refused
outright, and the quarantine is intentional (retrying deepens the block).
Two fixes:

1. Configure API keys so the `paid` tier carries the load (`keys:
   TAVILY_API_KEY/EXA_API_KEY/...`), or
2. Give the plugin a residential-exit proxy — Cloudflare WARP is the common
   choice on a VPS:

   ```sh
   # Ubuntu/Debian: Cloudflare's own APT repo (verified 2026-12-04, WARP 2026.9)
   curl -fsSL https://pkg.cloudflareclient.com/pubkey.gpg | sudo gpg --yes --dearmor --output /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg
   echo "deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ $(. /etc/os-release; echo $VERSION_CODENAME) main" | sudo tee /etc/apt/sources.list.d/cloudflare-client.list
   sudo apt-get update && sudo apt-get install -y cloudflare-warp iptables
   # The 2026 client ships no warp-proxy binary: proxy mode lives in the daemon.
   sudo warp-cli --accept-tos registration new
   sudo warp-cli --accept-tos mode proxy          # hidden from `mode --help`
   sudo warp-cli --accept-tos proxy port 40001    # default 40000; pick a free port
   sudo warp-cli --accept-tos debug connectivity-check disable   # WSL only, see below
   sudo warp-cli --accept-tos connect
   curl -s -x http://127.0.0.1:40001 https://api.ipify.org      # must show a Cloudflare IP
   ```

   and add to the plugin config:

   ```yaml
   - id: mulqi-websearch
     config:
       proxies: ["http://127.0.0.1:40000"]
   ```

   Every plugin HTTP call then exits through WARP; the quarantined scrapers
   recover on their next attempt (or the quarantine expiry), no manual
   clearing. Verify with `free_search_test` — `ddg`/`bing` should report
   `ok: true` with low latency and `egress.suspicious: false`.

   Measured on the test host 2026-12-04: direct egress `158.140.180.27`,
   proxied egress `104.28.245.128`; the plugin's forced `ddg` engine returned
   3 sources in ~0.8 s through the proxy (~3 s direct).

   Plugin-owned variant (`warp: true`): the plugin probes
   `warpPorts` (`[40001, 40000]`) and swaps its egress dispatcher itself;
   `warpRepair: true` additionally runs `mode proxy` → `proxy port <p>` →
   `connect` through `sudo -n`, so the passwordless sudoers rule must list
   those exact subcommands (sudo rejects wildcards in command arguments).
   `mode warp` must stay out of that rule: only proxy mode is safe beside
   Tailscale.

   WSL NAT + MASQUE: proxy mode only supports MASQUE (QUIC over UDP);
   WireGuard is rejected with `Proxy mode only supports MASQUE`. On WSL NAT
   with the default `eth0` MTU 1280 the QUIC stream loses packets, reports
   `Connected` while every proxied request hangs (curl rc=28/35, warp-svc log
   `idle timeout expired` / `NoStreamState`). Raising the MTU to 1400 fixed
   it on this host (`systemd` unit: `ip link set dev eth0 mtu 1400`,
   enabled at boot).

   WSL failure modes (all hit while validating):
   - `Configuring initial firewall rules` hangs → `iptables` is not installed
     (the daemon shells out to it).
   - `ConnectivityCheckFailed(DNSLookupFailed)` → WARP's direct UDP DNS probe
     gets no reply under WSL NAT; `debug connectivity-check disable` unblocks it.
   - `Another process is bound to the proxy port` → the daemon's bind probe
     disagrees with `ss`; move to another port (`proxy port 40001`).
   - `status` may flip to `Disconnected / Manual Disconnection` on a WSL
     network flap: re-run `connect` and re-verify the egress IP.

## Model requests fail with `Connection error.` right after a search

A process-wide egress dispatcher (`proxies` or `warp: true`) is in force, and
the tunnel under it stopped answering. DSH's model gateway is loopback, and
before 2026-12-12 loopback was tunneled too: every model call then failed in
~1 ms with `Connection error.` / `TRANSPORT`, usage `0/0`, and **no line in the
gateway log** — the request never left the process. Only a restart cleared it.

Check the swap trail first:

```bash
tail -5 ~/.dsh/logs/mulqi-egress.log   # $DSH_HOME/logs when DSH_HOME is set
```

A `swap-in` with no later `swap-out` pins the incident on egress, not on the
provider. Loopback traffic now always bypasses the proxy, so a healthy plugin
can no longer break the control plane; other non-loopback egress in the same
process is still tunneled while the plugin is loaded.

```bash
curl -s -x http://127.0.0.1:40001 https://api.ipify.org  # evidence the tunnel itself is alive
```

If the tunnel hangs, set `warp: false` / `proxies: []` and reload the plugin:
the TTL probe restores the direct dispatcher, and `warpGuardMs` (default
10000) bounds the next request instead of waiting for the fetch timeout.
## `MULQI_EGRESS_TIMEOUT`

An egress guard aborted the attempt: the configured proxy accepted the
connection but never answered within `proxyGuardMs` (explicit `proxies`) or
`warpGuardMs` (`warp: true`).

- `proxies`: the error names a redacted proxy label (`http://127.0.0.1:40001`)
  and is final — explicit proxies are not bypassed automatically. Check the
  proxy with `curl -s -x <proxy> https://1.1.1.1/cdn-cgi/trace`, or clear
  `config.proxies` to egress directly.
- `warp: true`: the endpoint is withdrawn and the same call is retried once on
  the direct dispatcher; the next TTL window re-probes. If the retry also
  fails, the error is the engine's own, not the guard's.

Both guards bound one request, not the whole tool call: a search still walks
the ring within `searchBudgetMs`.
## `MULQI_EGRESS_UNREACHABLE`

A `config.proxies` endpoint refused the connection (or the tunnel could not be
opened), so the fetch provider stopped instead of falling back to the
modsearch CLI. That fallback is a separate process and is not routed by
`proxies`; using it would silently bypass the egress you configured and turn
the real cause into a guard timeout.

Checks:

```bash
curl -s -x http://127.0.0.1:40001 https://1.1.1.1/cdn-cgi/trace   # does the proxy answer?
tail -5 ~/.dsh/logs/mulqi-egress.log                              # swap/proxy-down trail
```

With a pool, the failed member is skipped for 30 s (`search_stats` →
`egress.unhealthy`). Clear `config.proxies` if this host must egress directly.
## SearXNG always fails

Public instances frequently return `403`, `429`, or anti-bot HTML. The walker marks those instances dead for 600000ms and tries live ones first. Point `searxngInstances` at an instance you control with the JSON API enabled. A `200 text/html` response means JSON is disabled on that instance; zero JSON results is a valid answer, not a refusal.

A quieted SearXNG instance stays quiet across a restart: with the default layout the store saves `mulqi-websearch-searxng.json` next to the engine health file, and only entries still inside their deadline come back (`searxngRestored` in `search_stats.egress` names how many). To start clean, delete that file or set `persistEngineHealth: false`. An explicit `engineHealthStatePath` is a single-file setup and does not persist the SearXNG store.

## Slow tool calls above the tool deadline

Every tool declares `timeoutMs: 120000`. `searchBudgetMs` and `fetchTimeoutMs` are both clamped to 115000ms to leave headroom. If a call still hits the tool deadline, inspect `attempts[]` and `elapsedMs`, and check whether an upstream engine is ignoring the abort signal.

## `value is not lossless JSON`

A tool result contained `undefined` or a non-finite number. `clean()` in `lib/index.js` strips these recursively; a regression test locks the behavior. If it reappears, an added tool must pass its output through `clean()` before returning.

## Tool card shows the input instead of the output

`dsh-tools` calls `render(args, value)`. A renderer declared as `render(value)` receives the arguments in that position. All five renderers in this plugin take `(_args, value)`; a regression test locks this.

## `FETCH_*` errors

`FETCH_HOST_DENIED`, `FETCH_PORT_DENIED`, `FETCH_SCHEME_DENIED`, `FETCH_DNS_FAILED`, `FETCH_REDIRECT_DENIED`, and `FETCH_REDIRECT_LOOP` come from `lib/net-policy.js`. The target is private, non-resolving, uses a disallowed port/scheme, or redirects to one of those. These errors are fatal: the CLI fallback is deliberately skipped. For local development, set `networkPolicy.allowPrivateHosts: true` or list the exact host in `networkPolicy.allowHosts`. Redirects followed inside the modsearch CLI cannot be validated by this plugin.

## A fetch returns `archived: true`

The direct request failed - non-2xx status, empty body, or a network error - so `mulqi-fetch` replayed the closest Wayback Machine capture and served that instead. `archiveUrl` names the capture and `archivedAt` its date, and `url` is still the URL you asked for. If the direct failure matters more than the content (for example you are auditing a 404), set `fetchArchiveFallback: false`. Policy refusals (`FETCH_*`) never reach the archive, and a capture older than the page you expected is exactly what the archive has: check `archivedAt` before trusting numbers or prices from it.

## A page with no archive capture is not re-checked immediately

That is the negative cache (`fetchArchiveMissTtlMs`, 10 minutes by default). The caller still receives the real response — a 404 stays a 404 — but the availability API is not asked again about a page it just answered "no capture" for. Waited long enough for a capture to appear? The entry expires, or set `fetchArchiveMissTtlMs: 0` to always ask.

## A quota engine came back sooner (or later) than the cooldown says

That is `Retry-After` working. A 429 or 503 that names its own retry time is honoured instead of the backoff curve: a quota API that answers `Retry-After: 60` is usable again in a minute rather than after the 30-minute anti-bot quarantine, and one that answers `Retry-After: 3600` is not hammered after thirty minutes. The hint is clamped to 5s..`blockedCooldownMaxMs`, so a hostile or broken header cannot bench an engine for days. `search_stats` shows the value in `health[].lastRetryAfterMs`.

## An engine is already cooling right after a restart

That is persisted health working: the plugin saved the cooldown when it unloaded and restored it at load, so an engine that refused the egress twenty minutes ago is not retried immediately. Entries only survive while they are still valid - an expired cooldown is dropped at load, and an entry for an engine that no longer exists is ignored. To start clean, delete `$DSH_HOME/state/mulqi-websearch-health.json` or set `persistEngineHealth: false`. Saves are coalesced into one write per 5s, so the file can trail the in-memory state by a few seconds; `engineHealthSaveIntervalMs: 0` restores unload-only writes.

## Garbled characters in a fetched body

A body is decoded with the charset it declares: HTTP header first, then a `<meta charset>` in the first 2KB, then UTF-8. If the text still looks wrong, the page is declaring nothing and serving a legacy encoding anyway (some sites omit both) - the body then decodes as UTF-8 with replacement characters. `charset` in the result names the non-UTF-8 encoding that was used; `charsetRejected` means the declared label is not one this runtime can decode, so UTF-8 was used instead. A declared legacy charset is overridden when the bytes are valid UTF-8, which is the common misconfiguration (header says `windows-1252`, body is UTF-8): that page renders correctly with no `charset` field.

## Truncation looks wrong

`truncated: true` means `sources[]` was cut to `maxResults`, generated `content` / a `summary` was cut to `maxBodyChars`, an envelope array exceeded 50 items or a field exceeded 1000 characters, or the HTTP body had more data after the cap. A body that ends exactly at the cap reports `truncated: false` because nothing was discarded. A 100000-character search or X summary at `maxBodyChars: 500` returns 500 characters with `truncated: true`.

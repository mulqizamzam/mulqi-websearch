# Egress dispatcher notes (mulqi-websearch)

## Why loopback never goes through a proxy

`createProxyDispatcher().activate()` installs a **process-wide** undici
dispatcher (`undici.setGlobalDispatcher`). It cannot be scoped to "search
traffic only": every `fetch` in the DSH process uses it, including DSH's own
control plane.

DSH's model gateway is `http://127.0.0.1:20127/v1` (9router-pro). With the
WARP proxy swapped in, that call is tunneled. When the tunnel stops answering,
every model request fails before it is sent:

- DSH records `Connection error.` / `TRANSPORT`, usage `0/0`, ~1 ms per attempt;
- the gateway logs **nothing** — the request never arrives;
- the retry policy burns all 5 attempts in the same window;
- only a process restart clears it.

Observed 2026-12-12 01:33:33–01:34:02 in `session-00f09c7d-…`, always right
after a `search_many` tool call (the search is what triggers the swap).

## Behaviour now

1. `dispatch()` checks the request host. Loopback (`127.0.0.0/8`, `::1`,
   `localhost`, `0.0.0.0`) always uses the previous dispatcher; if the previous
   dispatcher is this proxy itself, a private `Agent` is used instead, so a
   double activation cannot recurse.
2. Every swap appends one line to `$DSH_HOME/logs/mulqi-egress.log`
   (default `~/.dsh/logs/mulqi-egress.log`, rotated at 1 MiB):

   ```
   2026-12-11T18:58:17.503Z pid=2345963 swap-in http://127.0.0.1:40001/
   2026-12-11T18:58:17.503Z pid=2345963 swap-out http://127.0.0.1:40001/
   ```

   A model failure preceded by `swap-in` with no `swap-out` is this class of
   incident, not a provider outage.

## Differential test

With the global dispatcher pointed at a dead proxy (`127.0.0.1:59999`):

| build | `fetch http://127.0.0.1:20127/v1/models` | `fetch https://example.com` |
|---|---|---|
| before | `FAIL ECONNREFUSED` | `FAIL ECONNREFUSED` |
| after | `OK 200` | `FAIL ECONNREFUSED` (still proxied) |

The second column is the control: it proves the proxy is genuinely in force and
the bypass is selective, not a disabled egress path.

## Limits (by design, measured)

The swap is still process-wide for **non-loopback** traffic, so a dead tunnel
affects other internet calls made by other plugins until the next TTL probe
(or `warpGuardMs`) restores the direct dispatcher.

An explicit `proxies` entry has no TTL and is never withdrawn automatically
(a direct fallback would hide a broken tunnel and defeat the reason it was
configured). It is bounded instead: `proxyGuardMs` (default 8000) aborts the
request with `MULQI_EGRESS_TIMEOUT` naming the proxy, so a black-holed proxy
costs one bounded error per call instead of the whole fetch timeout.

Per-request scoping (`dispatcher` in each `fetch` option) cannot replace it:
the reused engines in `vendor/dsh-free-search` call the global `fetch`, and
they are the main search path (`ddg`, `bing`, `searxng`, ...). Routing them at
all therefore requires the global dispatcher. Only the modsearch CLI is out of
reach for a different reason — it is a child process and uses its own
`HTTP(S)_PROXY` environment.

## Scope: only this plugin's work is routed

undici's dispatcher is process-wide, so installing one affects every request
in the process. The plugin therefore marks its own async work with
`AsyncLocalStorage` (`lib/egress-scope.js`) and the dispatcher routes **only**
that work:

- `ctx.web.registerSearchProvider` / `registerFetchProvider` and every
  `tools.register` entry run inside the scope, so engines, distillation and
  the modsearch bridge inherit it;
- anything else — DSH's model gateway, other plugins, operator code in the same
  process — reaches the dispatcher without the marker and is forwarded to the
  dispatcher that was installed before this one.

Loopback bypass stays as defence in depth: a scoped request to `127/8`, `::1`
or `*.localhost` still never tunnels.

## Proxy pools

`proxies` accepts a list, tried round-robin. A member that fails at the
connection level (refused, reset, unreachable, connect timeout — including
the wrapped `TypeError: fetch failed` form Node's fetch produces) is marked
`down` for 30 s and skipped. Aborts never mark a member down: a caller abort
or the request guard is not evidence about the proxy. When every member is
cooling, the next one is still attempted — a pool is capacity, never a gate.

An unreachable member surfaces as `MULQI_EGRESS_UNREACHABLE` instead of a
guard timeout, and the fetch path does not fall back to the modsearch CLI:
that child process is not routed by `proxies`, so using it would bypass the
configured egress silently.

## Live validation (2026-12-12, this host)

WARP 2026 client, `Mode: WarpProxy on port 40001`, `Status: Connected`; the
DSH profile `web` links this checkout. Each row is a separate process, so the
dispatcher swap never touched the running GUI.

| Scenario | Result | Time |
|---|---|---|
| direct egress (`curl`) | `ip=158.140.182.0 warp=off` | — |
| `proxies: ["http://127.0.0.1:40001"]` via the plugin fetch provider | `ip=104.28.204.79 warp=on` | 112 ms |
| `warp: true` (plugin resolves + repairs the endpoint) | `ip=104.28.204.79 warp=on`, egress owner `warp`, active `http://127.0.0.1:40001` | 184 ms |
| pool `[dead, 40001]`, call 1 | `MULQI_EGRESS_UNREACHABLE`, dead member listed in `egress.unhealthy` | 14 ms |
| pool `[dead, 40001]`, calls 2–3 | skipped the cooling member, `ip=104.28.204.79 warp=on` | ~200 ms |
| same process, `fetch()` outside the plugin scope while `proxies` is active | `ip=158.140.182.0 warp=off` (direct, never tunneled) | 76 ms |

Call 1 of the pool scenario is the honest cost of a refused member: one fast
error, then the pool routes around it. No guard timeout, and no CLI fallback
that would have egressed directly behind the operator's back.

## Tests that lock this

`test/proxy.test.mjs` (all hermetic, no network): routing through a CONNECT
fixture to an unroutable public literal (`192.0.2.10` — a 200 can only come
through the tunnel), loopback bypass while the proxy is installed, double
activation not re-installing disposed pools, the egress-log trail, the
loopback host-form matrix (127/8, `::1`, expanded `::1`, `::ffff:7f00:1`,
`*.localhost`), pool failover after a refused member, all-members-cooling
still attempting, and cooldown expiry with an injected clock.

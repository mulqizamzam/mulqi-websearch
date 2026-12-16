# EVOLUTION LOG — mulqi-websearch

20× iterative feature evolution. One coherent, verified change per iteration.
Branch `evolution/auto` from `main` @ `6aabafa`; safety tag `pre-evolution` at the same commit.
The untracked `AGENTS.md` (user file) is never touched.

## Pre-flight (2026-12-16, Asia/Bangkok)

- Stack: ESM Node plugin, no build step. Node v26.14.0 (engines `^24.22.3 || >=26.13.1`).
- Gates: `npm run check` (syntax), `npm test` (222 tests / 16 files), `node bench/bench.mjs --check` (parser equivalence).
- Baseline: **GREEN** — 222/222 pass in ~12 s, check green, bench gate green.
- Candidate sources: no TODO/FIXME in code; AGENTS.md "Doc staleness" section; `.telaah/state.yaml` deferred_candidates; API/UX rough edges found by reading `lib/index.js` tool registrations.

## Candidate pool (initial, evidence-linked)

| # | Candidate | Evidence | Class |
|---|-----------|----------|-------|
| C1 | `advanced_search`/`platform_search` `maxResults` and `x_search` `max_results` carry no schema `minimum`/`maximum`, while the runtime clamps (`positiveLimit` max 10, x_search 100) and `search_many` already declares bounds — out-of-range input is silently clamped, invisible to the caller | lib/index.js:1472, 1630, 1666 vs 1852 | API/UX |
| C2 | `free_search_test` silently drops unknown engine ids from `engines`: the filter `BACKENDS.filter(wanted.indexOf(backend.id) >= 0)` makes a typo probe fewer engines with no signal | lib/index.js:1521-1526 | Observability |
| C3 | `buildRequest` silently ignores an unknown `engine` id (`BACKEND_IDS.indexOf >= 0` guard at lib/index.js:1141): a caller believes a backend was forced when it was not | Rough edge, low urgency (tool schemas carry `enum`) | Correctness |
| C4 | docs/DEVELOPMENT.md layout table omits lib/warp.js, lib/proxy.js, lib/egress.js, lib/egress-scope.js, lib/net-policy.js and test files engines/proxy/warp | AGENTS.md "Doc staleness"; `ls lib/ test/` | Docs (broken) |
| C5 | docs/DEVELOPMENT.md claims `engines.node >= 20` and "workspace copy has no .git directory" | line 38 vs package.json and `ls -la` | Docs (broken) |
| C6 | docs/DEVELOPMENT.md suite line: 221 tests / wave-b 14 | measured 222 / wave-b 15 (distill fast-path commit) | Docs (broken) |
| C7 | README.md line 103: "passes 159 tests … in about 2.1 seconds" | measured 222 tests, ~12 s | Docs (broken) |
| C8 | `.telaah/state.yaml` stale: head c852585, tests 221, updated 2026-12-13 | `git log`, test run | State record |
| C9 | API_REFERENCE.md `x_search` row says only "Default 8" — omits the 1–100 clamp | docs/API_REFERENCE.md:149 | Docs (broken) |

Rejected for this run (high risk / user decision needed): statistical charset
detection (no dependency allowed to build it reliably); 198.18.0.0/15
net-policy block (Clash/mihomo fake-IP range — needs opt-out design,
`.telaah` deferral stands); new optional tools `mulqi_cache`/`mulqi_diagnose`/
`mulqi_keys` (architecture, user decision).

## Iteration log

## Iteration 1 — schema bounds for result-limit params
- Feature/Change: `advanced_search.maxResults`, `platform_search.maxResults` (min 1 / max 10) and `x_search.max_results` (min 1 / max 100) now declare JSON-schema bounds matching the runtime clamp (`positiveLimit`); `search_many`, `search_then_read`, `fetch_many` already bounded (locked by test against drift).
- Rationale: out-of-range input used to be silently clamped — a caller asking for 999 results got 10 with no signal. The schema now rejects it with a validation error, consistent with the sibling tools.
- Files touched: lib/index.js, test/regression.test.mjs, EVOLUTION_LOG.md
- Approach: added `minimum`/`maximum` to the three unbounded properties; new test asserts the bounds on the registered tool definitions (via `withEgressScope`'s spread, `parameters` survive intact).
- Verification:
  - test: PASS — 223/223 (was 222, +1 new)
  - lint: PASS — `npm run check` (repo has no separate linter; check is the gate)
  - build/typecheck: N/A (no build step); `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: API_REFERENCE.md line 149 still says x_search "Default 8" without the 1–100 clamp — folded into C9.
- Candidate rejected this round: C3 (buildRequest silent engine-ignore) — the tool schemas already carry `enum: BACKEND_IDS`, so the silent ignore is reachable only from library use; low urgency, kept in pool.

## Iteration 2 — fetchCache.hitRate in search_stats
- Feature/Change: `search_stats.fetchCache` now reports `hitRate` (hits / (hits+misses), 0 when no traffic), symmetric with `search_stats.cache.hitRate` which existed since the search cache.
- Rationale: operators could read search-cache effectiveness directly but had to do the arithmetic for the fetch cache; the asymmetry was an observability gap, not a design choice.
- Files touched: lib/index.js, test/wave-b.test.mjs, EVOLUTION_LOG.md
- Approach: added `fetchTotals` next to `searchTotals` and the `hitRate` field to the `fetchCache` object; extended the existing canonical-URL fetch-cache test (1 hit / 1 miss) to assert `hitRate === 0.5`.
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: C2 (free_search_test silent unknown-engine drop) — the tool schema already declares `items: { enum: BACKEND_IDS }`, so unknown ids are rejected at validation; the filter is defense-in-depth only. C3 (buildRequest silent engine-ignore) is the same story. Both remain in the pool for library-surface hardening, low urgency.

## Iteration 3 — DEVELOPMENT.md layout table catches up
- Feature/Change: the layout table now lists all 16 lib modules and all 16 test files. Added lib/net-policy.js, lib/proxy.js, lib/warp.js, lib/egress.js, lib/egress-scope.js and test/engines.test.mjs, test/proxy.test.mjs, test/warp.test.mjs, with one-line descriptions taken from each file's header.
- Rationale: AGENTS.md "Doc staleness" names exactly this gap; an onboarding reader following the table would not know five modules exist, and three test suites are invisible to anyone mapping coverage.
- Files touched: docs/DEVELOPMENT.md, EVOLUTION_LOG.md
- Approach: inserted the missing lines at their alphabetical positions inside the existing table; no reordering of existing rows.
- Verification:
  - test: PASS — 223/223 (docs-only change; suite untouched)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: C5 (engines.node / .git claims) and C6 (suite counts) in the same file are separate iterations to keep one logical change each.
- Candidate rejected this round: none.


## Iteration 4 — DEVELOPMENT.md engines + .git claims corrected
- Feature/Change: line 46 now states the real `engines.node ^24.22.3 || >=26.13.1` (and `engines.dsh ^0.2.3-alpha.2`), and replaces the false "workspace copy has no `.git` directory" with the fact that this is a git working tree (remote github.com/mulqizamzam/mulqi-websearch), keeping the "publish from a git checkout" guidance.
- Rationale: both claims contradicted the manifest and the filesystem; a developer following the doc would assume an older Node range and a non-git workspace.
- Files touched: docs/DEVELOPMENT.md, EVOLUTION_LOG.md
- Approach: single-line factual rewrite; grep confirmed no other doc repeats either claim.
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: C6 (suite counts) is the next iteration.
- Candidate rejected this round: none.

## Iteration 5 — DEVELOPMENT.md suite counts refreshed
- Feature/Change: the suite sentence now reports the measured 223 tests / 16 files with regression 66 and wave-b 15, dated 2026-12-16; wall time stated as ~12s and the residual files "under 5 seconds combined".
- Rationale: the line was already stale before this run (221 / wave-b 14) and would stay wrong as the new tests land; the per-file list is the file's own coverage map.
- Files touched: docs/DEVELOPMENT.md, EVOLUTION_LOG.md
- Approach: recounted every file with `node --test <file>` (sum 223 matching the full run) and timed per-file wall time (proxy 10.84s dominant, regression 2.1s, warp 1.0s, wave-c 0.53s) before rewriting the sentence.
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 6 — README test-count claim corrected
- Feature/Change: the README status line now reports 223 tests in ~12 seconds, dated 2026-12-16, instead of "159 tests … about 2.1 seconds" dated 2026-12-12.
- Rationale: the README is the first page a user reads; its number was off by 64 tests and 10 seconds against the measured `npm run verify` (12.5 s wall, 223 pass).
- Files touched: README.md, EVOLUTION_LOG.md
- Approach: re-ran `time npm run verify`, then replaced the sentence; left the historical live-probe sentence untouched (it is explicitly labelled v1.2.2).
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 7 — API_REFERENCE limit rows + fetchCache.hitRate synced
- Feature/Change: API_REFERENCE.md now documents the tool-schema bounds (`advanced_search`/`platform_search` maxResults 1–10, `x_search` max_results 1–100) and lists `hitRate` among `search_stats.fetchCache` fields. `x_search` previously said only "Default 8".
- Rationale: iteration 1 tightened the schemas and iteration 2 added the metric; the reference still described the old "clamped" behavior and omitted the x_search range and the new field.
- Files touched: docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: four targeted text replacements inside existing rows; no structural edits.
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 8 — .telaah/state.yaml refreshed to current state
- Feature/Change: the persistent improvement-state record now reflects the live repo: branch `evolution/auto`, base `main@6aabafa`, safety tag `pre-evolution`, head `dff4b24` (pre-commit), suite 223/16, the commits shipped since c852585 (including the distill fast path and evolve 1–7), the current tree id and progress, and the buildRequest candidate under deferred.
- Rationale: the record was three days and ten commits stale (head c852585, tests 221); any agent reading it first would start from the wrong baseline.
- Files touched: .telaah/state.yaml, EVOLUTION_LOG.md
- Approach: edited only the stale scalar fields and appended the new shipped entries; constraints and the deferred list retained, with the new candidate added.
- Verification:
  - test: PASS — 223/223
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: head is recorded pre-commit by design (the commit that carries this file is the next SHA).
- Candidate rejected this round: none.

## Iteration 9 — unknown engine id rejected, not silently ignored
- Feature/Change: `buildRequest()` now throws `invalid engine: <id> (expected one of …)` when the tool receives a non-empty engine string that is not in `BACKEND_IDS`. Previously the condition silently skipped the assignment, so the search ran unforced while the caller believed a backend was pinned. Empty/absent engine still means "no preference".
- Rationale: mirrors the existing `timeRange` rejection; the tool schemas carry `enum: BACKEND_IDS` so normal validation already blocks bad ids, but the library `execute()` surface did not — a silent behavior change is the worst failure mode for a "force one backend" flag.
- Files touched: lib/index.js, test/regression.test.mjs, docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: replaced the guarded assignment with an explicit membership check + descriptive Error; added regression test that no network call happens; documented the rejection on the engine table row and the buildRequest paragraph.
- Verification:
  - test: PASS — 224/224 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 10 — timeRangeIgnored flag on forced non-time engines
- Feature/Change: `advanced_search` (and `search_many`/`search_then_read`, which share `runAdvancedSearchInternal`) now adds `timeRangeIgnored: true` to a successful result when the caller passed `timeRange` AND forced an `engine` whose backend descriptor lacks `time: true`. Ring mode is unchanged (documented best-effort, no flag); forcing a time-capable engine adds nothing.
- Rationale: the scheduler's ring path is documented as "other engines are best effort", but an explicit `engine` pins the search to an engine that structurally ignores `ctx.timeParsed` — the caller received unwindowed results with no signal. Additive field, no existing key changed.
- Files touched: lib/index.js, test/regression.test.mjs, docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: module-level `TIME_CAPABLE_BACKEND_IDS` Set derived from `BACKENDS` (`time === true`); the flag is computed in the success branch of `runAdvancedSearchInternal` and spread only when true (so `clean()`/JSON output stays unchanged otherwise).
- Verification:
  - test: PASS — 225/225 (+1 new, covering forced-ignorant, forced-capable, unforced)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 11 — envelope cap is recursive (nested strings and arrays bounded)
- Feature/Change: `capEnvelopeValue()` replaces the shallow `capEnvelopeArray()` body: every string at any depth is cut to 1000 chars, nested arrays are cut to 50 entries, and `truncated` is OR-ed across the whole tree. `capPage`/`x_search`/`read_page` inherit the fix unchanged.
- Rationale: docs promise "each string field capped at 1000 characters" but modsearch `items[]` objects pass through unfiltered; an item with a nested `meta.title` or `tags[]` could carry arbitrarily large data into the tool result and context, defeating the envelope bound.
- Files touched: lib/index.js, test/regression.test.mjs, docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: single recursive helper (string → cap, array → slice 50 + recurse, object → recurse per key, primitives pass through); wrapper keeps the existing `{ value, truncated }` contract. Added CLI-envelope regression test with nested object + 80-entry nested array.
- Verification:
  - test: PASS — 226/226 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 12 — provider-path maxResults doc tells the truth
- Feature/Change: the `mulqi-websearch` provider table row for `maxResults` now says it is passed through unchanged (omitted = no bound; the seam enforces it) and that the plugin uses it only to size its own source cut, where a non-number or value <= 0 leaves the result uncapped.
- Rationale: the old row claimed "Defaults to 5; capped to 10; fractional or zero rejected with `result limit must be a positive number`" — that is `advanced_search`'s `buildRequest()` behavior, not the provider's. Direct probe with a 30-source fake scheduler showed: undefined -> 30, 0 -> 30, 2.5 -> 2, -1 -> 30, 'x' -> 30, 99 -> 30; the DSH seam type says `maxResults` is "passed through unchanged and enforced on the way back by the seam" (omitted = no bound), so the provider's pass-through is the contract, not a bug to "fix".
- Files touched: docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: replaced the inaccurate row with the measured behavior; verified against `packages/web/web/src/types.ts` and `index.ts` seam code.
- Verification:
  - test: PASS — 226/226
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: `search_then_read` does not forward `timeRangeIgnored` (new field from iteration 10) — candidate for the next iteration.
- Candidate rejected this round: changing provider behavior to reject fractional/zero — would break the seam's "passed through unchanged" contract.

## Iteration 13 — search_then_read forwards timeRangeIgnored
- Feature/Change: `search_then_read` now passes the search step's `timeRangeIgnored: true` (added in iteration 10) into its output; `search_many` already forwarded it via its result spread. Added a wave-c test: forced `exa-mcp` + `timeRange: day` yields the flag, forced `ddg` + window does not.
- Rationale: the workflow tool shares `runAdvancedSearchInternal`, but it rebuilds the output field-by-field and silently dropped the new signal — a caller of the composite tool got unwindowed results with no marker while the same call through `advanced_search` was flagged.
- Files touched: lib/index.js, test/wave-c.test.mjs, docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: one conditional spread next to the existing `stale` spread; doc output list updated.
- Verification:
  - test: PASS — 227/227 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 14 — renderers surface timeRangeIgnored
- Feature/Change: `renderSearch` (used by `advanced_search` / `platform_search`), `renderSearchMany`, and `renderSearchThenRead` now print a `(time window ignored: this engine cannot honor it)` / `(time window ignored)` marker when the result carries `timeRangeIgnored: true`.
- Rationale: the flag added in iterations 10/13 exists only in the JSON payload; the tool card is what the model/user actually reads, and it still showed unwindowed results with no hint.
- Files touched: lib/index.js, test/wave-c.test.mjs, EVOLUTION_LOG.md
- Approach: one `lines.push` per renderer next to the existing `(truncated)` / `(stale)` markers; new test renders all three tool cards with the flag and asserts the marker text.
- Verification:
  - test: PASS — 228/228 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: `read_page` query focus silently truncates (`slice(0, QUERY_MAX_CHARS)`) instead of throwing like `boundedQuery` — noted, low impact, still in pool.

## Iteration 15 — ARCHITECTURE health-persistence claims corrected
- Feature/Change: the Cooldown section now describes the real persistence: health survives a restart unless `persistEngineHealth` is false or no state directory exists; future-dated cooldowns are written by the coalesced persister (`engineHealthSaveIntervalMs`, default 5 s, 0 = unload-only) and re-imported on load with expired/unknown rows dropped; error strings are never persisted. The Known-limits bullet no longer says "process-local, not persisted"; it now states the `$DSH_HOME`/explicit-path rule and notes the SearXNG store follows the same rule.
- Rationale: the file contradicted CONFIGURATION.md (`persistEngineHealth` default true) and the shipped health-state/searxng-store code — a reader would conclude cooldowns never survive restarts.
- Files touched: docs/ARCHITECTURE.md, EVOLUTION_LOG.md
- Approach: two targeted paragraph/bullet rewrites grounded in `lib/index.js` (`enabled: config.persistEngineHealth !== false`) and `lib/health-state.js` (`HEALTH_SAVE_INTERVAL_MS = 5_000`).
- Verification:
  - test: PASS — 228/228
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: ARCHITECTURE.md still carries ~19 stale `file:line` references (e.g. `lib/index.js:236` now points at a reader.read() line); next iteration replaces them with symbol names.
- Candidate rejected this round: none.

## Iteration 16 — replace stale file:line citations with symbol names
- Feature/Change: every `lib/<file>.js:<line>` citation in docs (19 in ARCHITECTURE.md, 1 in CONFIGURATION.md) is gone; each now names the file plus the symbol/section that defines the value or behavior (`buildRequest()`, `RoundRobinScheduler.order()`, `SEARCH_BUDGET_MS`, `TOOL_TIMEOUT_MS`, `TEST_BUDGET_MS`/`TEST_TIMEOUT_MS`/`PROBE_CONCURRENCY`, `readCapped()`, `capString()`, `capEnvelopeArray()`, `MAX_CHILD_CHARS`, `runChild()`, `searxngSearch` walker, `classifySearxngResponse()`, `resolveModsearchCli()`).
- Rationale: sampled citations were already wrong after months of edits (`lib/index.js:236` pointed at a `reader.read()` line, `lib/scheduler.js:163` at an attempt object) — a reader following them lands on unrelated code and loses trust in the table.
- Files touched: docs/ARCHITECTURE.md, docs/CONFIGURATION.md, EVOLUTION_LOG.md
- Approach: symbol-name citations are stable across both functions moving and line insertions; verified each named symbol exists with grep before replacing.
- Verification:
  - test: PASS — 228/228
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
  - grep confirms 0 remaining `lib/*.js:<line>` refs in docs
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 17 — fractional result limits are rejected as documented
- Feature/Change: `positiveLimit()` now requires `Number.isInteger(value)` (plus finite and >= 1), so `maxResults: 2.5`, `max_results: 1.5`, `maxPages: 2.5` throw `result limit must be a positive number` instead of being silently floored. Values above the cap still clamp (`11` -> `10`).
- Rationale: the function's own comment, the existing regression test title ("rejects fractional limits") and the API docs promised rejection of fractional values — but only 0.5 was tested, and it was rejected for being < 1. A true fraction like 2.5 was silently floored (probe: accepted, floored to 2; 0, -1, NaN, 'x' threw). Same for every caller: advanced_search/platform_search `maxResults`, x_search `max_results`, search_then_read `maxPages`.
- Files touched: lib/index.js, test/regression.test.mjs, docs/API_REFERENCE.md, docs/ARCHITECTURE.md, docs/CONFIGURATION.md, EVOLUTION_LOG.md
- Approach: `!Number.isInteger(value)` in the guard, drop the now-redundant `Math.floor` in the clamp; new regression test asserts 2.5 is rejected by all four limit-taking tools before any network work.
- Verification:
  - test: PASS — 229/229 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: `fetch_many` `concurrency` still floors a fractional value via its own Math.floor (schema min1 max5) — not part of this change; candidate.
- Candidate rejected this round: none.

## Iteration 18 — fetch_many concurrency rejects fractional/non-positive values
- Feature/Change: `fetchManyInternal()` now validates `concurrency` as a positive integer (undefined/null still falls back to 3, values above 5 still clamp to 5) and throws `concurrency must be a positive number` instead of silently flooring 2.5 -> 2 or treating 0/-1 as the default. Docs `API_REFERENCE` row + thrown-messages list updated.
- Rationale: same class as iteration 17 — the schema says 1–5 but accepts a fraction (type `number`), and the runtime call `Math.floor` made `concurrency: 2.5` mean 2 without telling anyone. Direct library calls could pass 0 and silently get 3.
- Files touched: lib/index.js, test/wave-c.test.mjs, docs/API_REFERENCE.md, EVOLUTION_LOG.md
- Approach: validate `requestedConcurrency` before computing `workerCount`, drop the Math.floor; new wave-c test rejects 2.5, 0, -1, 'two' before any fetch.
- Verification:
  - test: PASS — 230/230 (+1 new)
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

## Iteration 19 — refresh measured suite counts in DEVELOPMENT.md and README.md
- Feature/Change: DEVELOPMENT.md's suite line now reports 230 tests (regression 70, wave-c 19; the other 14 file counts unchanged), 0 failures, ~12s; README.md's verify line now reports 230 tests.
- Rationale: iterations 9–18 added 8 regression/wave-c tests, so both user-facing docs still quoted 223 — a stale claim of exactly the kind fixed in iterations 5–6. Measured with per-file `node --test` runs, not estimated.
- Files touched: docs/DEVELOPMENT.md, README.md, EVOLUTION_LOG.md
- Approach: replace the measured counts only; the per-file sum 230 equals the full-suite `ℹ tests 230`.
- Verification:
  - test: PASS — 230/230
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: `.telaah/state.yaml` still shows head dff4b24, progress 8/20, suite 223 and a shipped list ending at evolve 7 — next iteration refreshes that record.
- Candidate rejected this round: none.

## Iteration 20 — .telaah state record refreshed to the final evolution state
- Feature/Change: `.telaah/state.yaml` now records `updated: 2026-12-17T00:05+07:00`, `head: e0eb52b` (the commit before this record's commit), suite 230/16/0, timeline progress 20/20, shipped_this_session extended with evolve 8–19, and deferred_candidates updated: the fixed `buildRequest` unknown-engine item is removed and two remaining low-priority library-surface items are recorded (`free_search_test` unknown engine ids silently dropped on direct call; `read_page` focus query silently sliced at 1000 chars).
- Rationale: the record still pointed at head `dff4b24` and progress `8/20`, and listed an already-fixed candidate as deferred — future sessions reading it would act on stale state.
- Files touched: .telaah/state.yaml, EVOLUTION_LOG.md
- Approach: hand-updated against `git log --oneline -14` and the measured suite output.
- Verification:
  - test: PASS — 230/230
  - lint: PASS — `npm run check`
  - build/typecheck: N/A; `node bench/bench.mjs --check` PASS
- Status: DONE
- Follow-up: none.
- Candidate rejected this round: none.

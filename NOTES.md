# NOTES — Mulqi Websearch

Catatan fakta kerja. Ditulis sekali setelah riset awal; semua langkah
berikutnya merujuk ke sini, bukan mengulang `sed -n` pada sumber yang sama.

## Kontrak seam `ctx.web`

```
registerSearchProvider({ id, available(), search(request, signal) }) -> dispose
registerFetchProvider({ id, available(), fetch(request, signal) })   -> dispose
```

- `available()` wajib murah, tanpa jaringan.
- Id duplikat ditolak (`WEB_DUPLICATE_PROVIDER`).
- Seleksi: id terkonfigurasi menang; tanpa id, tepat satu provider usable
  dipilih; lebih dari satu -> `WEB_PROVIDER_AMBIGUOUS`.
- Config seam hanya punya dua kunci: `searchProvider`, `fetchProvider`.
  Bisa dioverride env `DSH_WEB_SEARCH_PROVIDER` / `DSH_WEB_FETCH_PROVIDER`.
  `searchTimeoutMs` milik `tool-web`, bukan seam ini.

### Bentuk hasil

```
WebSearchResult { content?, sources: [{ url, title?, snippet?, publishedAt? }], truncated }
WebFetchResult  { url, statusCode, body: { kind: 'html'|'text', content }, truncated }
```

## Semantik patch cordis

- Satu baris patch pada sebuah id **mengganti seluruh config** baris itu.
  Bukan merge per kunci.
- Urutan lapisan: patch bundle dulu, patch profil terakhir. Karena itu baris
  `- id: web` di profil selalu menang dan menghapus `searchProvider` yang
  dipasang bundle.

## Lokasi penting

| Apa | Path |
|---|---|
| plugin | `/home/administrator/agent-workspace/dsh-custom/plugins/mulqi-websearch` |
| profil | `/home/administrator/agent-workspace/.dsh/profiles/web` |
| paket engine (library) | `dsh-custom/plugins/dsh-free-search-chain` (alias paket `dsh-free-search`) |
| modsearch CLI | `profiles/web/node_modules/@liustack/modsearch/dist/main.js` |
| paket monid | `project/dsh-monid-search/dsh-web-monid` |
| backup profil | `profiles/web/*.bak-mulqi-websearch` |

## Ekspor `dsh-free-search` yang dipakai

Tersedia: `searchBing`, `searchDdgHtml`, `searchDdgLite`, `searchSearxng`,
`searchAnysearch`, `searchExa`, `searchExaMCP`, `searchTavily`,
`searchKeenable`, `searchPerplexity`, `searchDeepSeekOfficial`,
`searchPlatform`, `parseTimeRange`, `PLATFORMS`, `ALL_ENGINES`.

**Tidak** diekspor (diimplementasikan lokal di `lib/backends.js`):
`searchTinyFish`, `searchFirecrawl`, `searchMonid`.

`PLATFORMS` adalah **objek peta** id -> `{ name }`, bukan array.
Gunakan `Object.keys(PLATFORMS)`.

## Batas produksi (v1.2)

- `searchBudgetMs` (default 100000, opsi scheduler) membatasi satu keseluruhan
  `search()`: deadline dihitung sebelum loop, tiap attempt memakai
  `min(backend.timeoutMs, sisa budget)`. Habis → error `MULQI_BUDGET_EXHAUSTED`,
  bukan "all backends failed". Opsi lama `respectCooldown` dihapus (tidak pernah
  dipakai).
- `readCapped()` di `lib/index.js` memotong stream body pada `maxBodyChars`
  sebelum akumulasi penuh, membatalkan reader saat cap tercapai, dan
  mengembalikan `truncated: true` bila masih ada data setelah cap. Bila isi
  berhenti tepat di cap, `truncated: false` — tidak ada yang dibuang. Satu
  chunk tambahan dibaca untuk membedakan kedua kasus itu.
  Fallback `body.text()` hanya dipakai bila tidak ada `getReader`, dan kini
  mengecek abort setelah selesai.
- `withAbortTimeout()` di `lib/scheduler.js` dipakai scheduler, probe, dan
  `mulqi-fetch`: timeout meng-abort kerja, bukan hanya `Promise.race`, jadi
  socket/child tidak yatim. `fetchTimeoutMs` default 100000, di-clamp ke 115000.
- `capPage()` memotong `content`/`summary` envelope modsearch di `read_page`.
- `normalizeResult()` tidak lagi melempar pada `sources: []`; scheduler mencatat
  attempt kosong tanpa cooldown dan lanjut ke engine lain. Habis semua kosong →
  `MULQI_NO_RESULTS`.
- `parseTimeRange()` yang gagal ditolak di `buildRequest` dengan
  `invalid timeRange: <nilai>`, bukan diabaikan.
- `runChild()` membatasi stdout/stderr 1.000.000 char per stream dan membunuh
  child bila terlampaui.
- Path CLI modsearch sekarang di-resolve lewat `createRequire` dari graph modul
  plugin; konstanta hardcoded host dihapus. Urutan: `config.modsearchCli`,
  `MODSEARCH_CLI` env, `require.resolve('@liustack/modsearch')`, manifest paket.
- `package.json` menyatakan peer `@deepseek-ai/dsh-launch-environment` karena
  `lib/index.js` mengimpornya.
- `tool-web` membatasi `web_search` 30s lewat sinyal abort; plugin menghormati
  sinyal itu. Tool plugin sendiri punya `timeoutMs` 120s, jadi budget internal
  100s memberi ruang sebelum deadline tool.

## Security design v1.2.2

- `lib/net-policy.js`: `assertPublicUrl()` menolak scheme/userinfo, host privat,
  `localhost` / `localhost.`, IPv4-mapped (`::ffff:7f00:1`), dan hostname yang
  salah satu jawaban DNS-nya privat. `fetchPublic()` memakai `redirect:'manual'`,
  validasi tiap hop, `seen` Set untuk loop, dan membatalkan bodyredirect.
  Resolver/fetch injectable untuk test tanpa jaringan.
- `retrievePage()` melempar ulang semua error `FETCH_*`; tidak ada fallback CLI
  setelah penolakan kebijakan. `read_page` memvalidasi URL sebelum spawn CLI.
- `buildChildEnv()` mengirim child hanya env allowlist + proxy + opsi eksplisit.
  `NODE_OPTIONS`, `LD_PRELOAD`, `NODE_EXTRA_CA_CERTS` diblokir absolut. Tidak ada
  API key dari `process.env` / `config.keys` yang masuk child.
-`redactSecrets()` kini menerima nilai `config.keys` lewat `ctx.keys`.
- Residu: DNS rebinding tanpa pin IP, dan redirect internal di dalam CLI modsearch.

## Deployment aktif (v1.2.2)

- Dipasang ke profil aktif `/home/administrator/.dsh/profiles/web` lewat
  `plugin_manager install_bundle` dengan direktori paket ini. Baris
  `include:mulqi-websearch` aktif; profil tidak diedit manual.
- `ctx.web` dipin ke `searchProvider: mulqi-websearch` dan
  `fetchProvider: mulqi-fetch` oleh `cordis.patch.yml` paket ini.
- `TAVILY_API_KEY`, `TINYFISH_API_KEY`, `MONID_API_KEY` terbaca dari
  `/home/administrator/.dsh/.env`; ketiga engine lolos `free_search_test`.
- `@liustack/modsearch@5.10.17` dipasang di `node_modules` paket ini supaya
  `read_page`, `x_search`, dan fallback CLI berfungsi. `read_page` dan
  `x_search` diuji langsung dengan hasil nyata.
- `web_fetch` menolak `http://127.0.0.1/` dengan `FETCH_HOST_DENIED` — bukti
  `mulqi-fetch` terpilih di seam.

## Modernisasi v1.2.1 (sudah di-commit 118947c)

- Peer dependency DSH tidak lagi memakai `>=0.1.x-rc` yang ditolak semver untuk
  prerelease 0.2.x. Range `^0.2.1-rc.2 || ^0.2.3-alpha.2` mencakup profil
  (0.2.1-rc.2) dan runtime GUI (0.2.3-alpha.2). `npm ls` tidak lagi `invalid`.
- `dsh-free-search` jadi dependency lokal `file:` dan `@liustack/modsearch`
  jadi registry dependency; keduanya terpasang di `node_modules` paket.
- `KEY_NAMES` pindah ke `lib/backends.js` sebagai satu sumber; `lib/index.js`
  re-export. Test menjaga tidak ada backend key-gated yang nama key-nya hilang.
- `redactSecrets()` menyaring nilai 8 key dan pola `Bearer <token>` dari
  fragmen error CLI. Test: CLI yang menulis key ke stderr tidak membocorkannya.
- Script: `check` → `node --check lib/*.js`, `test` → `node --test`.

## Bug hunt v1.2.1 (belum di-commit)

- `parseCliJson()` dipakai ketiga jalur CLI; envelope bukan JSON kini error
  `modsearch ... produced no JSON: ...`, bukan `SyntaxError` mentah.
- `childFailure()` menangani kill karena output > 1.000.000 char dengan pesan
  `... output exceeded 1000000 chars`, bukan `exit null` + fragmen stdout.
- `withAbortTimeout()` kini menolak segera saat sinyal caller abort, bahkan bila
  worker mengabaikan sinyal; test terukur < 200ms vs worker 300ms.
- `positiveLimit()` menyatukan 3 call site: default `advanced_search` 5 sesuai
  dokumentasi, `null` → default, pecahan ditolak.
- `isValidIsoDate()` menolak `2026-13-45` / `2026-02-30` yang diterima regex
  upstream `parseTimeRange`.
- `capPage()` membatasi array envelope (`items`, `links`, `uncertainty`,
  `warnings`) ke 50 entri dan field string ke 1000 char.
- Timeout akibat sisa `searchBudgetMs` tidak lagi memicu cooldown engine sehat
  (`budgetLimited && timedOut` → lewati `markFail`).
- `free_search_test` berhenti lebih awal saat caller abort.

## Optimasi v1.2.1

- `capString()` membatasi satu string ke `maxBodyChars`; dipakai ulang oleh
  `capPage()` dan `capSearchResult()`. `advanced_search` tidak lagi loloskan
  `content` besar; `x_search` menyertakan `truncated`. Terukur: 100000 char →
  500 char pada `maxBodyChars: 500`.
- Test pertama tidak lagi menyentuh jaringan: patch
  `RoundRobinScheduler.prototype.search`, bukan provider. Override provider
  tidak berpengaruh karena `execute()` memanggil scheduler langsung. Durasi
  suite 15.7s → 0.94s (21 test).

## Optimasi performa terukur (v1.2.2)

Dua bottleneck sudah dibuktikan dengan benchmark offline, bukan dugaan:

- `free_search_test` dulu menjalankan engine satu per satu: 8 engine x 120ms
  = 966ms. Worker pool 4 konkuren menghasilkan 243ms dengan urutan `results[]`
  tetap sama. Anggaran 90s tidak berubah; abort saat jalan menghentikan worker
  sebelum memulai engine berikutnya.
- Walker SearXNG dulu menanyai instance satu per satu: 6 x 200ms = 1205ms.
  Probe dua fase (live lalu cooling) dengan 4 konkuren menghasilkan 403ms;
  keenam error tetap lengkap dan terurut, dan sukses pertama membatalkan
  request lain.
- Kandidat yang diukur tapi **tidak** diubah: konkatenasi string 5000 chunk
  0.40ms (vs `join()` 0.72ms), jadi V8 rope sudah cukup; `readCapped()` 51ms
  vs `text()` mentah 12ms untuk 200KB — selisihnya kecil dibanding latency
  jaringan. Mengubah keduanya menambah kompleksitas tanpa dampak nyata.
- `npm run verify`: 40 test 1617ms sebelum, 45 test 2120ms sesudah (5 test
  baru mengunci konkurensi, urutan, abort saat jalan, dan abort sebelum jalan).


## Aturan operasional

- Node menyelesaikan modul dari **realpath**, jadi direktori plugin butuh
  `node_modules` sendiri berisi symlink ke `dsh-free-search`, `dsh-web-monid`,
  dan paket `@deepseek-ai/*` yang dipakai.
- Perubahan `dsh.profile.bundles` / `cordis.patch.yml` baru berlaku setelah
  `dsh web` di-restart.
- Jangan menguji tool plugin yang sedang dibangun sebelum proses host memuat
  kode baru; hasilnya berasal dari plugin lama.

## Perintah uji

```
node --check lib/*.js vendor/dsh-free-search/lib/index.js
node --test test/                       # 115 tests
node bench/bench.mjs --check            # gate kesetaraan parser vs referensi
```

## Performa v1.3.0 (2026-12-02)

- `lib/result-cache.js`: cache outcome pencarian ternormalisasi — LRU 50 entri,
  TTL default 60s (`searchCacheTtlMs`; `0` menonaktifkan, clamp 10 menit).
  Single-flight: panggilan identik paralel berbagi satu attempt. Kegagalan tak
  pernah di-cache; signal abort mem-bypass cache (semantik scheduler utuh).
  Key cache memakai presence key (bukan nilai secret) + opsi lokal
  (lang/bingMarket/safeSearch/region/searxngInstances/modsearchCli).
- Parser HTML ddg/ddg-lite/bing di `vendor/dsh-free-search/lib/index.js`:
  scan `exec` + early exit di cap hasil (halaman ~1MB tak di-parse penuh);
  regex fused url+title untuk DDG. Gate kesetaraan diferensial:
  `node bench/bench.mjs --save` (parser lama) lalu `--check` (parser baru);
  referensi di `bench/results/fixture-*.json`.
- `resolveModsearchCli()` memo path manifest per proses.
- Angka offline (median 20 run, fixture 853KB): parse ddg 2.81→0.39 ms (7.3×),
  bing 2.15→0.30 ms (7.1×), ddg-lite 0.51→0.43 ms (netral). 10 query identik
  serial: 1505 ms/10 call → 151 ms/1 call. 8 query identik paralel: 8 call →
  1 call. Fetch lokal 200KB: 15.3→16.6 ms tanpa regres (A/B sekuensial; kode
  fetch tak tersentuh).
- `bench/bench.mjs` (harness offline) + `test/perf-cache.test.mjs` (10 test);
  suite 47 → 57, 0 kegagalan.
- Batas: cache in-memory per proses (lupa saat restart DSH); spawn CLI
  modsearch tetap per-call — warm child pool opsi berikutnya, belum dikerjakan.

## Egress health v1.4.0 (2026-12-02)

Fakta terukur (live, IP host ini): ddg & ddg-lite membalas HTTP 202 anti-bot
dalam ~150 ms untuk SEMUA variasi header (UA/sec-fetch/cookie) — blokir
berbasis IP/ASN, bukan fingerprint; bing 200 tapi halaman JS tanpa `b_algo`;
searxng publik 429. Yang hidup: anysearch (~2 s), exa-mcp (~0,45 s),
keenable (~0,5 s), modsearch (~3,7 s). Tidak ada IPv6 global, tidak ada
proxy env → rotasi IP lokal mustahil, dan itu bukan yang dibutuhkan.

- `lib/egress.js`: `classifyEngineFailure()` memisahkan `BLOCKED`
  (MULQI_BLOCKED/anti-bot/HTTP 403/429/challenge) dari `FAILED` (network/5xx).
  Tier biaya: `free-api`(0) → `scraper`(1) → `paid`(2) → `bridge`(3); kalau
  egress dicurigai, scraper turun ke rank 4.
- `lib/scheduler.js`: `markFail()` memakai jendela karantina terpisah — blokir
  30 menit (dobel tiap blokir beruntun, maks 6 jam), gagal transien tetap
  30 s–10 mnt. `order()` mengurutkan per tier dengan kursor rotasi per tier
  (bukan per ring), `isEgressSuspicious()` = ≥2 scraper diblokir dalam 10 mnt.
  Snapshot menambah `tier`, `blockedCount`, `lastBlockedAt`; attempts ditandai
  `blocked: true`.
- `vendor/dsh-free-search`: halaman anti-bot 202 melempar error dengan
  `code = MULQI_BLOCKED` dan `fetchHtmlWithRetry()` TIDAK me-retry-nya.
  Terukur: percobaan ddg 3461 ms → 136 ms (25×) — 202 datang 150 ms, sisanya
  dulu 3 request + 2× tidur 1,5 s.
- `lib/index.js`: cache tetap; `free_search_test` kini memberi makan health
  map yang sama (`markOk`/`markFail`) dan mengembalikan `egress`
  (`suspicious`, `blocked[]`, `advice`).
- Hasil live: cold search dari IP terblokir mendarat di engine kuota
  (exa-mcp 570 ms / keenable 500 ms) tanpa menyentuh scraper sama sekali;
  rotasi dalam tier: anysearch → exa-mcp → keenable. `engine: 'ddg'` paksa =
  136 ms blokir lalu fallback anysearch (total 1,7 s vs dulu 3,4 s+).
- Suite 57 → 64 test (7 egress), 0 gagal. `bench/bench.mjs` tetap gate parser.
- Sengaja TIDAK dibuat: pool proxy (tak ada proxy untuk diuji; kontraknya
  `egress.proxies[]` di lapisan health yang sama saat proxy tersedia), dan
  persistensi health lintas restart (probe/202 pertama cukup 150 ms).

## Wave A v1.5.0

- Cache key search dinormalisasi whitespace-only: trim + collapse. Case sengaja
dipertahankan agar query teknis tidak tercampur. Fungsi: `normalizeQueryForCache()`
 di `lib/index.js`.
- `normalizeResult()` kini dedupe source lewat `canonicalSourceUrl()`: host
dibuat lowercase, default port dihapus, fragment dihapus, tracking param known-list
dihapus. Public `url` tidak ditulis ulang. Trailing slash sengaja TIDAK dihapus
untuk menghindari over-dedupe.
- `lib/result-cache.js` memaparkan counter `hits`, `misses`, `inFlightJoins`,
`size`, `maxEntries` lewat `stats()`.
- `lib/metrics.js` menyimpan metrik bounded process-start: rolling 200 sample,
counter per-engine, last error redacted + slice 200 char. Tool baru `search_stats`
 read-only.
- Suite 64 → 71 test (7 foundation), 0 gagal. Tidak ada dependency baru.

## Wave 2 v1.6.0

- Domain diversity: saat `sources.length > maxResults`, maksimal 2 hasil per
`effectiveHost`; jika diversity kurang, fill-back dari urutan asli. Field publik
`url` tidak diubah.
- HTML fetch distill: `lib/html-distill.js` membuang script/style/noscript/template/svg/comment,
mengganti tag jadi teks, decode entity umum. Jika hasil <120 char dan raw >5000
char, raw dipertahankan + `distillSkipped: true`. Config `fetchDistillHtml`
default true.
- Fetch cache: `createFetchCache()` LRU 20, TTL default 300000, single-flight,
hanya statusCode 2xx yang disimpan. Key memakai `canonicalSourceUrl(url)`. Abort
caller bypass cache. Config `fetchCacheTtlMs`, 0 disable, clamp 3600000.
- Stale-if-error: search cache menyimpan `staleExpiresAt` 1 jam. Jika error
`MULQI_ALL_BACKENDS_FAILED`, `MULQI_NO_RESULTS`, atau `MULQI_BUDGET_EXHAUSTED`
dan caller tidak abort, hasil lama boleh dikembalikan dengan `stale: true` +
`staleAgeMs`. Stale tidak mencatat per-engine attempts sebagai fresh; hanya
menambah `totals.staleServed`.
- `search_stats` sekarang juga memuat `fetchCache` dan `totals.staleServed`.
- Suite 71 → 85 test (14 Wave 2), 0 gagal. Benchmark distill HTML median
±7.5 ms pada fixture 853KB, masih di bawah stop rule 10 ms.

## Wave 3 v1.7.0

- Tool baru workflow agent:
  - `fetch_many`: batch URL, dedupe canonical, concurrency 3 default/5 max,
    budget 110s, success hanya 2xx, reuse fetch cache + HTML distill.
  - `search_many`: batch query max 5, dedupe whitespace, concurrency 2,
    budget 110s, combinedSources dedupe canonical, metrics hanya untuk query unik.
  - `search_then_read`: search budget 60s + read budget 50s, maxPages 5,
    excerpt 800 char, propagasi stale dari search ke output workflow.
- Refactor internal: `runAdvancedSearchInternal` dan `fetchManyInternal`
  agar `advanced_search`, `search_many`, dan `search_then_read` memakai jalur
  metrics/cache yang sama.
- Renderer baru untuk 3 tool agar tool card tidak membongkar body penuh.
- Suite 85 → 101 test (16 Wave 3), 0 gagal. Tidak ada config baru dan tidak
ada dependency baru.

## Hardening + audit performa (2026-12-03, pasca v1.7.0)

- Scheduler mendeteksi deadline `withAbortTimeout()` lewat error code
  `MULQI_TIMEOUT`, bukan regex pada teks pesan (`/ timed out after \d+ms$/`).
  Dampak lama: engine yang error-nya kebetulan berakhiran "timed out after
  Nms" (format natural upstream) saat `budgetLimited` lolos dari cooldown —
  engine rusak tak pernah dicool dan membakar budget tiap call. Test baru:
  `an engine reporting its own timeout still enters cooldown`.
- Helper test `fakeContext`/`loadPlugin`/`startServer`/`closeServer` yang
duplikat di 5 file dikonsolidasi ke `test/helpers.mjs` (~90 baris hilang);
  `loadPlugin` kini pakai cache-buster `?t=` + `Math.random()`. Runner
  menghitung file helper sebagai 1 test lolos, sehingga suite 107 → 108.
- `TIER` di `lib/egress.js` dihapus: konstanta export tak dipakai
  (tier string hidup di `BACKENDS`; yang dipakai hanya `TIER_RANK`).
- Diukur dan TIDAK diubah (dokumentasi keputusan): (a) `readCapped` vs
  `readCappedBody` dua reader capped-body — selisih sudah diukur v1.2.2,
  semantics abort berbeda; (b) worker-pool pattern tripel (probe,
  `fetch_many`, `search_many`) — semantik abort/budget per-callsite beda,
  unifikasi berisiko; (c) warm pool child CLI modsearch — mustahil tanpa
  ubah paket upstream (CLI one-shot argv, tak ada mode stdin/serve); catatan
  v1.3 "warm child pool opsi berikutnya" hanya valid bila CLI menambah mode
  persistent. (d) `metrics.js` array shift O(n) dengan n=200 — noise.
- Verifikasi: 108/108 test, bench equivalence gate pass, distill.html
  median 6.9 ms (fixture 853KB).

## Production hardening (2026-12-03, pasca commit 1a51b22)

Audit lintas kategori (architecture, security, error handling, reliability,
performance, dependency, testing, build, runtime, backward compatibility). Semua
garis kode lib sudah di-audit; temuan nyata yang diperbaiki:

1. **Dependensi peer opsional di-import statis** (high). `lib/index.js`
   meng-import `@deepseek-ai/dsh-launch-environment` statis, padahal
   `peerDependenciesMeta` mendeklarasikannya optional — paket tak ada = seluruh
   plugin gagal load (semua provider + tool mati, bukan hanya sumber key
   ketiga). Paket ESM-only, jadi diganti resolve lazy via `createRequire`
   (Node >= 24 bisa `require(esm)` sinkron; engines field menjamin), cached
   sekali, gagal = degrade ke config + process env sesuai desain yang
   terdokumentasi. Export baru `loadLaunchEnvironmentOf()` untuk test.
2. **`DYLD_*` lolos allowlist child env** (medium, macOS). `DYLD_INSERT_LIBRARIES`
   / `DYLD_LIBRARY_PATH` = vektur injeksi dylib setara `LD_PRELOAD`, tak ada di
   `CHILD_ENV_DENY`. Kini seluruh prefix `DYLD_` ditolak absolut.
3. **`searxngInstances` tanpa validasi** (medium). Base URL operator masuk
   `fetch()` mentah (tanpa net-policy — benar, instance self-hosted boleh
   privat); scheme non-http(s) atau string rusak dulu jadi error fetch opake.
   Kini diverifikasi di depan: `searxng: instance must be an http(s) URL: ...`.
4. **`npm run check` hanya mem-check file pertama** (build, terukur). 
   `node --check A B` memeriksa A saja; B jadi argv script. `node --check
   lib/*.js` diam-diam melewati 7 dari 8 file lib. Script kini loop per file
   (lib + vendor) — dibuktikan: file rusak → exit 1, tree bersih → exit 0.

Sisa residu yang DOKUMENTASI, bukan bug baru (tak diubah): TOCTOU DNS
rebinding antar `assertPublicUrl` dan fetch (memerlukan IP pinning/
dispatcher custom), redirect internal di dalam CLI modsearch (hanya bisa
ditutup upstream), dan `2001:db8::/32` (IPv6 documentation space, tak
routable, dampak nol).

- Test baru: DYLD diblokir, validasi searxng (file:// + string rusak),
  launch-env lazy load. Suite 108 → 111, 0 gagal. `npm run verify` +
  bench equivalence gate pass.

## Proxy egress v1.7.x (2026-12-03)

- `config.proxies` (string[], default kosong): semua HTTP keluar plugin
  (engine search, SearXNG, provider `mulqi-fetch`) di-rute lewat proxy
  round-robin via undici `ProxyAgent`. Validasi di `apply()` (entry wajib
  URL http(s); salah = load gagal dengan error actionable).
- Implementasi `lib/proxy.js`: undici di-`createRequire` lazy (jalur tanpa
  proxy tak membeuat undici sama sekali); dispatcher global di-swap saat
  load, di-restore saat disposal (`ctx.effect` cleanup). Tanpa `proxies`
  perilaku byte-identik dengan sebelumnya (teruji: test dispatcher-identity
  + proxy-log kosong).
- Cache key search kini memuat fingerprint daftar proxy (egress IP mengubah
  engine yang menjawab; pergantian proxy tak boleh membaca cache egress lain).
- undici jadi dependency eksplisit (`^7.30.2`, sama dengan versi yang sudah
  ter-hoist dari @liustack/modsearch) — tidak lagi mengandalkan hoisting.
- Batasan terdokumentasi: child CLI modsearch TIDAK di-rute (proses
  terpisah; pakai HTTP(S)_PROXY env-nya sendiri); swap dispatcher
  process-wide selama plugin hidup (Node global fetch tak punya slot
  dispatcher per-panggilan). Konsekuensinya: egress plugin LAIN di proses
  yang sama juga ikut lewat tunnel selama plugin ini hidup.
- Kasus nyata: IP datacenter host ini memblokir scraper (ddg/bing/searxng
  = anti-bot deterministik, m2630). Cloudflare WARP `warp-proxy` di
  127.0.0.1:40000 = kandidat proxy; resep lengkap di
  docs/TROUBLESHOOTING.md. Validasi live WARP BELUM bisa di host ini
  (warp-cli belum terpasang, sudo butuh password) — test suite memakai
  fixture CONNECT-proxy lokal yang deterministik; bukti routing = log
  `CONNECT <target>` di fixture.
- Suite 111 → 115 test (4 proxy: routing, no-proxy invariance, validasi,
  restore-on-dispose), 0 gagal. Bench gate pass.
- **Loopback tidak pernah di-proxy (2026-12-12).** `dispatch()` memeriksa
  host request; `127.0.0.0/8`, `::1`, `localhost`, `0.0.0.0` selalu lewat
  dispatcher sebelumnya (atau `Agent` privat bila dispatcher sebelumnya
  adalah proxy ini sendiri, supaya aktivasi ganda tak rekursi). Alasan:
  swap bersifat process-wide, jadi gateway model DSH (`127.0.0.1:20127`)
  ikut masuk tunnel; saat tunnel berhenti menjawab, SEMUA request model
  gagal `Connection error.` ~1 ms tanpa satu pun log di gateway, dan hanya
  restart proses yang memulihkan. Bukti + tabel diferensial:
  `docs/EGRESS.md`.
- Setiap swap menulis satu baris ke `$DSH_HOME/logs/mulqi-egress.log`
  (default `~/.dsh/logs/`, rotasi 1 MiB): `swap-in`/`swap-out` + daftar
  proxy. Kegagalan provider yang didahului `swap-in` tanpa `swap-out` =
  insiden egress, bukan outage provider. Logging best-effort: home
  read-only tidak boleh menggagalkan wiring.
- Aktivasi ulang tidak lagi menangkap dispatcher sendiri sebagai
  "previous" (restore setelah dispose dulu bisa memasang ulang pool yang
  sudah ditutup); restore hanya berjalan bila dispatcher global masih
  milik proxy ini. Test: routing lewat tunnel ke alamat publik TEST-NET-1
  (192.0.2.10 — hanya tunnel yang bisa mengantar body), bypass loopback,
  aktivasi ganda, jejak log. Suite 128 → 131 test, 0 gagal.
- **Proxy eksplisit gagal cepat (2026-12-12).** Sebelumnya `config.proxies`
  tanpa health check: proxy yang menerima koneksi lalu diam membuat SETIAP
  request menggantung sampai `fetchTimeoutMs` (100 s). Sekarang
  `proxyGuardMs` (default 8000, clamp 1000-30000) membatalkan attempt dan
  melempar `MULQI_EGRESS_TIMEOUT` dengan label proxy ter-redaksi
  (`describeProxyUrl` membuang kredensial). Proxy eksplisit TIDAK pernah
  di-bypass otomatis (fallback diam-diam menyembunyikan tunnel rusak);
  kosongkan `proxies` untuk egress langsung. WARP tetap punya perilaku lama:
  endpoint ditarik lalu retry direct. Test: proxy blackhole → error < 5 s,
  pesan menyebut proxy. Suite 131 → 133.
- **runCommand diikat kontraknya (2026-12-12).** Jalur repair WARP berjalan
  lewat proses nyata, tapi tidak punya test maupun batas output. Sekarang:
  output per stream dipotong di `MAX_COMMAND_OUTPUT_CHARS` (64 KiB) dan hasil
  menandai `truncated: true`; timeout mematikan process group (`detached` +
  `process.kill(-pid)`) supaya `sudo`/wrapper tidak jadi orphan. Test memakai
  child `node -e` (tanpa binary eksternal): exit code + stdout/stderr,
  deadline 300 ms, binary hilang (ENOENT), output 114 KB → 64 KiB. Suite
  139 → 143.
- **Re-probe egress dibatasi 5 s (2026-12-12).** `refreshEgress()` dulu
  menunggu `egress.refresh()` tanpa batas: satu TTL probe menjalankan
  `warp-cli settings` (plain + `sudo -n`, masing-masing sampai 10 s) lalu
  probe tiap kandidat (4 s) — dan seluruh biaya itu dibayar oleh search yang
  memicunya, SEBELUM budget search mulai. `refreshEgressWithin(egress, 5_000)`
  (export dari `lib/index.js`) me-race resolusi dengan timer; request lanjut
  di jalur langsung, resolusi selesai di background dan dipakai panggilan
  berikutnya (inflight dibagi, tidak ada probe ganda). Test: refresh
  menggantung → `null` < 1.5 s, refresh cepat → URL, refresh gagal → `null`,
  egress nonaktif → tidak memanggil refresh. Suite 143 → 145.
- **Budget habis ≠ engine gagal (2026-12-12).** Ditemukan lewat flake: test
  "scheduler stops a hung ring at its whole-search budget" sesekali gagal
  karena loop bisa keluar dengan `MULQI_ALL_BACKENDS_FAILED` ketika timeout
  terakhir menyisakan 1-2 ms — kode error bergantung pada jitter. Sekarang
  `search()` menghitung `budgetOnly`: true hanya bila SETIAP attempt
  dipotong budget (`budgetLimited` + `timedOut`), lalu melempar
  `MULQI_BUDGET_EXHAUSTED` dengan pesan "budget of Nms exhausted". Engine
  yang gagal instan di bawah timeout terbatas tetap `ALL_BACKENDS_FAILED`
  (ada test-nya). `attempts[]` kini juga memuat `timedOut`. Suite 146 → 149.
- **Pool proxy dengan cooldown (2026-12-12).** Sebelumnya round-robin tetap
  menabrak anggota mati tiap giliran. Sekarang `dispatch()` memilih anggota
  sehat pertama dari kursor; kegagalan level-koneksi
  (ECONNREFUSED/ECONNRESET/ENOTFOUND/EAI_AGAIN/EHOSTUNREACH/ENETUNREACH/ETIMEDOUT/
  UND_ERR_*) menandai anggota `down` 30 s (log `proxy-down`, `egress.unhealthy`
  di `search_stats`). Abort tidak pernah menurunkan anggota. Semua anggota
  cooling → tetap dicoba (pool = kapasitas, bukan gerbang). Error dibaca dari
  rantai `cause` karena Node fetch membungkusnya jadi `TypeError: fetch failed`.
- **Temuan saat implementasi:** handler Node fetch memakai `onResponseError(controller, err)`,
  bukan `onError(err)`. Tap awal cuma menangkap `onError` → anggota tak pernah
  ditandai down; tap juga harus meneruskan seluruh argumen (bukan hanya error)
  supaya error tetap sampai ke fetch.
- **CLI fallback = bypass proxy (bug).** Saat proxy menolak koneksi,
  `retrievePage()` jatuh ke `modsearchReadPage` (child process, TIDAK dirutekan
  `proxies`) dan request menggantung sampai guard → dilaporkan sebagai
  `MULQI_EGRESS_TIMEOUT`. Sekarang kegagalan proxy langsung menjadi
  `MULQI_EGRESS_UNREACHABLE` (14 ms di reproduksi) tanpa fallback CLI. Suite
  149 → 152.

### Peringatan operasional (2026-12-03)

- `npm install` MEMBERSILKAN entry node_modules di luar dependency graph:
  symlink manual `node_modules/@deepseek-ai/*` hilang (sebab "removed 6
  packages"). Pulihkan: `ln -sfn /home/administrator/deepseek-harness/packages/util/launch-environment node_modules/@deepseek-ai/dsh-launch-environment`
  (atau dari `/home/administrator/.dsh/profiles/web/node_modules/...`).
  Plugin tetap jalan tanpa paket itu (lazy-require degrade, e52cd72), tapi
  sumber key ketiga (launch env) hilang. Ulangi relink tiap `npm install`.
- Perintah uji kini: `npm test` (atau `npm run verify`) — 115 tests.

### Validasi live proxy egress: WARP (2026-12-04)

WARP 2026.9 (cloudflare-warp) terpasang via APT repo resmi, lalu proxy
mode diaktifkan di daemon (paket 2026 tidak lagi punya binary warp-proxy):
registration new -> mode proxy -> proxy port 40001 -> debug
connectivity-check disable (wajib di WSL) -> connect.

- Egress: direct 158.140.180.27 vs via proxy 104.28.245.128 (Cloudflare).
  Bukti: curl -x http://127.0.0.1:40001 https://api.ipify.org.
- Kode plugin (f10df8c) diuji terhadap endpoint nyata: apply(ctx,
  { proxies: ['http://127.0.0.1:40001'] }) lalu provider search(
  { query, engine: 'ddg' }) -> 3 sources, ~0.8 s (direct ~3 s). Engine
  ddg-lite juga 3 sources; bing tetap MULQI_ALL_BACKENDS_FAILED pada run
  itu (anti-bot Bing, bukan masalah proxy).
- Kendala WSL yang terdokumentasi di TROUBLESHOOTING: iptables wajib ada
  (langkah firewall daemon menggantung tanpa itu), UDP DNS balik tak masuk
  sehingga connectivity check harus dimatikan, port 40000 dianggap terikat
  padahal ss bersih (pindah ke 40001), dan tunnel pernah putus 'Manual
  Disconnection' saat WSL flap jaringan (pulih dengan connect ulang).

### WARP egress dipindah ke bundle patch plugin (2026-12-04)

Entry `- id: mulqi-websearch config: proxies` keluar dari profile patch
(`/home/administrator/.dsh/profiles/web/cordis.patch.yml`) dan masuk ke
`cordis.patch.yml` repo ini, jadi plugin membawa default egress-nya sendiri.
Profile tetap bisa override dengan baris ber-id sama (mis. `proxies: []`).

Bukti komposisi: profile probe minimal (`bundles: [mulqi-websearch]`)
menghasilkan `- id: mulqi-websearch ... config: proxies: [http://127.0.0.1:40001]`.

Temuan penting saat verifikasi: bundle `mulqi-websearch` TIDAK ada lagi di
`dsh.profile.bundles` profile web (package.json dimutakhirkan 2026-12-04
09:54, bukan oleh sesi ini), sehingga `dsh --profile web --dump-config`
tidak memuat layer ini. GUI yang sedang berjalan masih memakai plugin
(boot sebelumnya); setelah restart mulqi hilang kecuali bundle diaktifkan
ulang. Baris WARP di atas baru berefek setelah bundle dimount lagi.

### WARP milik plugin (`warp: true`) — 2026-12-04

`lib/warp.js` baru: `warpProxyCandidates()`, `parseWarpMode()`,
`probeHttpProxy()`, `ensureWarpProxy()`, `runCommand()`. `lib/index.js`
menambah `normalizeWarpConfig()` + `createEgressManager()`: egress WARP
diselesaikan ulang per TTL (`warpRetryMs`, default 60 s), dispatcher global
ditukar hanya saat endpoint menjawab, dan dikembalikan saat mati sehingga
panggilan jatuh ke jalur langsung, bukan gagal. `warp` + `proxies` = tolak
(satu pemilik egress). Cache key ikut memuat URL egress.

Guard Tailscale: `parseWarpMode()` membaca baris `Mode:` dari `warp-cli
settings`. Mode tunnel (`Warp`, `WarpWithDnsOverHttps`, `WarpWithDnsOverTls`,
`TunnelOnly`) → plugin MENOLAK menyentuh WARP (fallback direct). Hanya mode
`WarpProxy` yang dipakai/repair, jadi route/DNS/MagicDNS/Funnel Tailscale
tidak tersentuh.

Repair: `mode proxy` → `proxy port <port>` → `connect` lewat `sudo -n`
(sudoers sempit `/etc/sudoers.d/mulqi-warp`; `mode warp` sengaja TIDAK
diizinkan, sudo menolak wildcard argumen jadi port 40000/40001 ditulis
eksplisit). Setelah repair, probe diulang 3× (1,5 s) karena tunnel butuh
beberapa detik sebelum membawa trafik.

Kendala host yang ditemukan saat validasi live (WSL NAT):
- Proxy mode HANYA MASQUE; WireGuard ditolak warp-svc
  (`InvalidKey("Proxy mode only supports MASQUE")`).
- `eth0` MTU default 1280 → QUIC loss, tunnel `Connected` tapi semua request
  proxy menggantung (curl rc=28/35, log `idle timeout expired`,
  `NoStreamState`). MTU 1400 menyelesaikannya; dipersist lewat unit
  `wsl-mtu.service` (`ip link set dev eth0 mtu 1400`, enabled).
- Probe default `https://1.1.1.1/cdn-cgi/trace` (200 di ~70 ms); ipify
  dihindari karena 429 terlihat seperti proxy mati.

Bukti live: fetch plugin via WARP = `2a09:bac5:3a23:18be::277:8` vs direct
`158.140.180.27`; `ddg` 3 sumber lewat tunnel. Dengan WARP dimatikan dulu,
`warpRepair: true` menyalakannya lagi dan fetch berikutnya langsung lewat
WARP. Suite 115 → 125 tes (10 tes WARP: parse mode, kandidat, mutual
exclusive, TTL manager, probe tunnel nyata, guard tunnel-mode, urutan repair,
repair gagal, E2E fetch lewat endpoint). Bench gate hijau.

### Verifikasi live + 2 bug nyata (Node v26.14.0, WARP aktif) — 2026-12-04

Diverifikasi di server yang sedang jalan (PID 63166, node nvm v26.14.0,
plugin di-resolve via symlink ke repo ini):
- `web_fetch` lewat plugin → `1.1.1.1/cdn-cgi/trace`: `ip=104.28.245.124
  warp=on colo=SIN`; host langsung `158.140.182.0 warp=off`; WARP proxy
  langsung `104.28.245.124 warp=on`. Jadi egress plugin = jalur WARP.
- `web_search` lewat plugin: 10 sumber, normal.

Uji WARP dimatikan di tengah TTL menemukan dua bug:
1. Request menggantung sampai `fetchTimeoutMs` (default 100 s) karena failover
   hanya terjadi *setelah* request gagal. Perbaikan: `warpGuardMs` (default
   8 s) membatalkan attempt lewat AbortController, `invalidate()` menarik
   endpoint tanpa probe tambahan, lalu satu retry di jalur langsung (+50 ms
   settle agar socket tunnel lepas lebih dulu). Error dari tunnel SEHAT
   (engine menolak, 429) tetap dilempar apa adanya.
2. `apply()` memasang dispatcher proxy SEBELUM memvalidasi `warp`+`proxies`
   (mutual exclusion) → config ditolak tapi dispatcher tetap terpasang
   (bocor proses-wide). Perbaikan: `normalizeWarpConfig()` dipanggil sebelum
   wiring apa pun; test menegaskan dispatcher & daftar cleanup tidak berubah
   saat config ditolak.

Tes: 125 → 127 (tambah `invalidate()` tanpa probe dan failover tunnel-mati
dalam TTL: 200 dalam ~1,1 s, tanpa CONNECT tambahan). Bench gate hijau.

### Overhead pass (2026-12-04, pasca v1.7.0)

Diukur dulu, bukan ditebak. Profil CPU 40k pencarian (mock, 10 sumber) di
`lib/backends.js` + `lib/index.js` menunjukkan biaya terbesar di jalur
non-jaringan: `canonicalSourceUrl` ~26 µs per 10 URL, `normalizeResult`
~28 µs, `diversifySources` 6,7%, `searchCacheKey` 3,5%, klon ganda di cache,
dan `order()` yang membangun Set/array tiap panggilan.

Yang diubah:
- `canonicalSourceUrl`: tulis komponen URL hanya bila berubah, dan filter
  parameter tracking pada `URLSearchParams` terpisah (satu re-serialisasi,
  bukan satu per parameter). Output identik (fuzz 3000 payload + 21 URL).
- `normalizeResult`: satu lintasan (validasi + dedupe kanonik + bangun objek),
  bukan filter/map/filter dengan spread kondisional. JSON identik.
- `searchCacheKey`: fingerprint key/opsi dihitung sekali saat load; per
  pencarian hanya query + limit + window + engine + URL egress.
- Cache menyimpan hasil yang sudah di-cap: key sudah memuat `maxResults`, jadi
  hit tidak mem-parse ulang semua host untuk cap yang sama, dan entri cache
  lebih kecil.
- `createSearchCache`: miss mengklon sekali (salinan untuk cache), bukan dua.
- `fetch_many`: kanonikalisasi tiap URL sekali, bukan dua kali.
- `order()`: hapus Set/array `healthyIds` yang redundan (ring = rotasi usable).

Hasil A/B (7 ronde bergantian, median, Node v26.14.0):
- 40k pencarian unik: 1841 ms → 1073 ms (−42% CPU per pencarian).
- 40k cache hit: 652 ms → 281 ms (−57%).
- Micro: canonical −33% (URL ber-query), −65% (tanpa query); normalize −34%.
- `bench.mjs` pipeline.search 0,173 → 0,160 ms (noise ±0,03), gate ekuivalensi
  parser hijau; `parse.ddg` sebagai kontrol tidak berubah.

Dievaluasi lalu DITOLAK karena tidak terbukti:
- Menggabung 6 regex removal `distillHtml` jadi satu alternation: output
  identik, tapi tidak lebih cepat (pass entity/whitespace yang dominan).
- Fast path regex `effectiveHost`: hanya ~2,7 µs/pencarian dan parser WHATWG
  menolak host seperti `contoh.29`; guard tambahannya berisiko tanpa manfaat.
- Lazy `clean()` tanpa salinan: menembus isolasi cache dari mutasi pemanggil.

Batasan: angka CPU sintetis (mock backend, tanpa jaringan), bukan latensi
wall-clock end-to-end; host pengukuran bervariasi (baseline 1,5–2,4 s per
ronde). Suite 127 → 128 tes (cache menyimpan hasil ter-cap), verify hijau.

## Wayback fallback + uji ekstraksi (2026-12-12)

- Sebelum menambah dependensi, diukur dulu: 14 URL nyata, `distillHtml` vs
  `@mozilla/readability` + `linkedom` (dipasang di `/tmp`, tidak masuk repo).
  Hasil: distill rata-rata 21.860 char vs readability 18.529 char, noise-line
  2,5% vs 9,0%, waktu 0-6 ms vs 6-182 ms. Readability menyertakan CSS inline
  di MDN (20.242 char, isinya `al-align:middle}.button{...}`), jadi angka
  besarnya bukan konten. Gate "teks berguna naik >=20%" GAGAL, dependensi
  tidak ditambahkan; `lib/html-distill.js` tetap dipakai.
- `lib/archive.js`: `archiveLookupUrl`, `pickArchivedSnapshot`,
  `archiveRawUrl` (modifier `id_` mengambil capture mentah, bukan halaman
  replay ber-banner), `formatArchiveTimestamp` (tolak tanggal mustahil).
- `retrievePage`: non-2xx, body kosong, atau error jaringan memicu satu lookup
  + satu replay, masing-masing dibatasi 5000 ms. `FETCH_*` dan kegagalan proxy
  egress TIDAK pernah dicuci lewat arsip (host terblokir tetap terblokir).
  Tanpa capture, respons 404 asli dikembalikan apa adanya (perilaku lama).
- Config baru: `fetchArchiveFallback` (default true) dan
  `fetchArchiveEndpoint` (seam test/self-hosted archive proxy).
- Suite 159 -> 168 (9 test archive), 0 gagal. Test non-2xx lama diberi
  `fetchArchiveFallback: false` agar tetap offline dan deterministik.
- Validasi live (12 Des 2026, WARP off, endpoint archive.org asli):
  `google.com/reader/about/` (404) -> `archived: true`, 200, 955 char,
  `archivedAt` 2021-05-03T14:00:21Z, 5,4 s; `blog.twitter.com/2015/
  introducing-twitter-polls` (403) -> 3927 char, 4,5 s. URL mati tanpa
  capture (`w3.org/TR/this-page-does-not-exist-9f2b`) -> 404 asli,
  `archived: false`, +1,2 s untuk lookup.

## Charset-aware fetch decoding (2026-12-12)

- `new TextDecoder()` selalu UTF-8: halaman yang menyatakan windows-1252,
  Shift_JIS, GBK, atau windows-1251 sebelumnya tiba sebagai karakter pengganti
  (U+FFFD). Fetch tetap "sukses" dan model menerima teks rusak tanpa error.
- Urutan (mengikuti standar HTML): charset header Content-Type, lalu
  `<meta charset>` / `<meta http-equiv>` pada 2KB pertama, lalu UTF-8. Charset
  legacy yang dideklarasikan TETAP kalah bila byte-nya UTF-8 valid
  (`isUtf8Prefix`), karena header windows-1252 di atas byte UTF-8 adalah salah
  konfigurasi yang sangat umum; byte yang menentukan, bukan header.
- `lib/charset.js`: `charsetFromContentType`, `sniffHtmlCharset`,
  `isUtf8Prefix`, `decoderFor`. `readCapped` dipecah: jalur streaming UTF-8
  tanpa buffer (default), dan jalur buffer untuk HTML tanpa charset atau
  charset legacy, dibatasi `maxBodyChars * 3 + 16` byte.
- Field baru hasil fetch: `charset` (hanya bila bukan UTF-8) dan
  `charsetRejected` (label tak dikenal, jatuh ke UTF-8).
- Suite 168 -> 182 (14 test charset), 0 gagal; bench gate hijau.
- Validasi live: soumu.go.jp (Shift_JIS hanya di `<meta>`, header tanpa
  charset) 5178 karakter pengganti -> 0, teks Jepang benar,
  `charset: shift_jis`, 643 ms; w3.org/TR/1999/REC-html401 (header
  iso-8859-1, byte UTF-8) -> UTF-8 tanpa field `charset`; dpr.go.id (UTF-8)
  tidak berubah.
- Tidak diubah: `readCappedBody` di `lib/backends.js` (SearXNG JSON) tetap
  UTF-8; JSON wajib UTF-8 (RFC 8259), sniffing di sana hanya menambah risiko.

## Tiga siklus pasca-charset (2026-12-12)

1. **Provenance lewat tool batch** (`9bc88c2`). `fetch_many` dan
   `search_then_read` menyusun item dari daftar field tetap, jadi halaman
   hasil arsip atau charset legacy terlihat identik dengan halaman UTF-8
   segar - cara capture 2017 dikutip sebagai kondisi sekarang. Item sekarang
   membawa `archived`, `archivedAt`, `archiveUrl`, `charset`,
   `charsetRejected`; renderer menandai `[archive <tanggal>]`. 3 test baru.
2. **Counter fetch di `search_stats`** (`4b917cc`). `lib/fetch-metrics.js`:
   `archive.lookups/rescued/misses/errors/hitRate/lastRescuedAt` dan
   `charset.legacyDecodes/sniffedDecodes/rejectedLabels/byLabel` (maks 8
   label). Satu percobaan arsip = satu hitungan; opt-out tidak dihitung miss.
   Tidak menyimpan URL/body/kredensial. 4 test baru.
3. **Health engine bertahan restart** (`29599c8`). Tanpa ini, setiap restart
   lupa bahwa ddg diblokir 20 menit lalu dan membakar attempt pertama untuk
   mengetahuinya lagi. `scheduler.exportHealth/importHealth` (hanya state masa
   depan; string error tidak ikut), `lib/health-state.js` (path lewat
   `$DSH_HOME`, tulis atomik tmp+rename, mode 0600, maks 64KB), tulisan saat
   unload lewat `ctx.effect`. Tanpa `DSH_HOME` tidak ada tulisan sama sekali,
   jadi load library dan test tidak menyentuh filesystem. Config:
   `persistEngineHealth` (default true), `engineHealthStatePath`.
   `search_stats.engineHealth` melaporkan `persisted`, `path`, `restored`.
   5 test baru.

Suite: 182 -> 194 test, 0 gagal; bench gate hijau di setiap siklus.

## Tiga siklus lanjutan (2026-12-12, 11:10-11:25)

1. **Health bertahan crash** (`2df0f8d`). Siklus sebelumnya hanya menulis saat
   unload, jadi `kill -9` menghapus seluruh file dan engine yang diblokir
   ditemukan ulang. `createHealthPersister` menggabungkan perubahan ke satu
   tulisan per jendela (default 5s), timer `unref` agar tidak menahan proses,
   `dispose()` men-flush. `scheduler.onHealthChange` hanya menyala saat ada
   transisi nyata. Config `engineHealthSaveIntervalMs` (0 = hanya unload).
   5 test baru.
2. **Retry-After menentukan cooldown** (`06aea4e`). Dua kurva tetap (30 menit
   untuk blokir, 30 detik berlipat untuk transient) salah di dua arah: API
   kuota yang menjawab `Retry-After: 60` diparkir 30 menit, yang meminta satu
   jam dipukul lagi setelah 30 menit. `parseRetryAfterMs` (detik atau
   HTTP-date, dibatasi 1 hari); TinyFish/Firecrawl/Monid melampirkan header ke
   error; scheduler memakai hint, di-clamp 5s..maksimum. Instance SearXNG juga
   memakai Retry-After sendiri (30s..1j) alih-alih 10 menit tetap.
   `search_stats.health[].lastRetryAfterMs` + `egress.searxngInstances`.
   7 test baru.
3. **Negative cache arsip** (`61120a0`). Setiap fetch halaman tanpa capture
   membayar lookup availability API lagi (~1.2s). Cache miss berbatas 100
   entri dan kedaluwarsa 10 menit; rescue tidak pernah di-cache dan gangguan
   arsip bukan miss. Config `fetchArchiveMissTtlMs` (0 = selalu tanya).
   Sekalian memperbaiki bug hitungan yang sudah ada: jalur 'tanpa capture'
   `return` sebelum `finally` yang mencatat, jadi `misses` tidak pernah naik.
   4 test baru.

Bukti live: fetch `https://example.com/mulqi-dead-page-<ts>` 404 = 1336ms
(lookup arsip ikut jalan), fetch kedua 404 = 39ms dengan `lookups: 1`,
`misses: 1`, `suppressed: 1`.

Suite: 210 test / 14 file, 0 gagal; bench gate hijau.

## Dua siklus kunci dan instance (2026-12-13)

1. **Rotasi pool kunci** (`c60b488`). Satu kredensial per engine berarti
   satu 429 mengeluarkan engine utuh selama cooldown. Nilai kunci kini boleh
   pool (koma atau array JSON, `config.keys` atau env): scheduler memutar
   satu slot per attempt; slot yang baru ditolak dilewati (kuota 30 menit,
   401/403 satu jam, hint Retry-After dipatuhi); pool penuh dingin
   memverifikasi ulang kunci yang pulih paling dulu, bukan deadlock. Persist
   hanya posisi slot, bukan nilai; anggota pool ikut masuk set redaksi.
   `search_stats.health[].keyPool { pool, cooling, active }`. 6 test baru.
2. **Store SearXNG per-instance + persist** (`c852585`). `searxngDead` yang
   module-level membuat dua instance plugin dalam satu proses saling
   mewarisi memori mati. `lib/searxng-store.js`: store per-apply (penolakan
   hanya memperpanjang, tak pernah memendekkan; baca mem-prune sendiri),
   default store untuk pemakaian library, file `mulqi-websearch-searxng.json`
   (coalesced 5s seperti health, hanya base+until, baris kedaluwarsa atau
   non-http dibuang saat restore). `egress.searxngInstances` + `searxngRestored`
   kini milik apply, bukan modul. 5 test baru.

Suite: 216 -> 221 test / 16 file, 0 gagal; bench gate hijau (exit 0).
## Siklus distilasi markup (2026-12-13)

**distillHtml: 18 pindai regex menjadi 13 + jalan cepat tubuh polos.**
Pindai blok noise (script/style/noscript/template/svg/komentar) tetap
terpisah: gabungan satu-alternatif terbukti mengubah hasil di blok
malformed bertumpang-tindih (mis. `<!-- <script> a --> </script>` dan
`<style> a <script> b </style> c </script>` — region yang dihapus beda).
Ganti: (1) br + blok-close satu pindai (marker start `</` vs `<b` tidak
saling menutupi, penggantian konstan `\n`, byte-identik dengan pasangan
sekuensial); (2) entitas 6 pindai jadi 2 — `&nbsp;|&amp;` lalu
`&lt;|&gt;|&quot;|&#39;`; pemisahan menjaga `&` hasil pindai 1 tetap
terlihat pindai 2, persis perilaku sekuensial amp-lalu-lt (double-decode
`&amp;lt;` tetap jadi `<`); (3) tubuh tanpa `<` lewati semua pindai
markup, tanpa `&` lewati pindai entitas (tubuh JSON/teks polos dulu
membayar 11 pindai tanpa-match).
Bukti: korpus differential 15 kasus lama-vs-baru byte-identik (fuzz
20k token dari 30 fragmen markup/entitas, kasus nested/overlap/cross,
entitas ganda, halaman ddg 872KB dan 14.5MB); suite 222/222; bench
equivalence gate hijau.
Ukur (median 20, node v24.22.3): distill.html fixture 853KB
5.733 → 4.059 ms; teks polos 527KB 13.83 → 5.80 ms (2.4x); JSON 200KB
1.07 → 0.10 ms (10.5x). Bench +1 metrik `distill.plain`; stop-rule
10 ms tetap jauh di atas. 1 test baru (fast-path tanpa tag).

Suite: 221 -> 222 test / 16 file, 0 gagal; bench gate hijau (exit 0).

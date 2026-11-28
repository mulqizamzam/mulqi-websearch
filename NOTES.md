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
  mengembalikan `truncated: true` — termasuk saat isi berhenti tepat di cap
  (satu chunk tambahan dibaca untuk membedakan "habis" dari "dipotong").
  Fallback `body.text()` hanya dipakai bila tidak ada `getReader`.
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
node --check lib/backends.js lib/scheduler.js lib/index.js
node --test test/regression.test.mjs    # 19 tests
```

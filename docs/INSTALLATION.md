# Installation

`mulqi-websearch` is a DSH **bundle**, not a plain npm dependency. DSH reads `dsh.profile.bundles` at startup, so a restart is required after wiring it in. Install into the profile the running server actually uses.

## Determine the active profile

```bash
echo "$DSH_PROFILE_DIR"
```

The launcher also sets `DSH_PROFILE` (profile name) and `DSH_HOME`. A second profile directory may exist on the same host but be inactive. On the host where this documentation was verified, the active value was `/home/administrator/.dsh/profiles/web`, while an older copy existed under `/home/administrator/agent-workspace/.dsh/profiles/web`.

## 1. Place the plugin

```bash
git clone https://github.com/mulqizamzam/mulqi-websearch.git \
  /path/to/dsh-custom/plugins/mulqi-websearch
```

The repository is private; the clone needs credentials with read access.

## 2. Give the plugin its own module resolution

Node resolves bare specifiers from the **real path** of the importing file, not from a symlink inside the profile. The plugin needs its own `node_modules` pointing at the packages it imports.

```bash
cd /path/to/dsh-custom/plugins/mulqi-websearch
mkdir -p node_modules/@deepseek-ai

PROFILE=/path/to/<active-profile>/node_modules

# engine library: the reused search functions come from here
ln -sfn /path/to/dsh-custom/plugins/dsh-free-search-chain node_modules/dsh-free-search

# DSH core packages used by the plugin
for p in dsh-launch-environment dsh-tools schemastery dsh-web cordis; do
  ln -sfn "$PROFILE/@deepseek-ai/$p" "node_modules/@deepseek-ai/$p"
done
```

`dsh-free-search` is declared as a local `file:../../agent-workspace/dsh-custom/plugins/dsh-free-search-chain` dependency, and `@liustack/modsearch` as a registry dependency (`^5.10.17`). Both are installed into this package's `node_modules`; the active DSH profile only needs the `mulqi-websearch` bundle link. Change the local path before using this layout on another host. The modsearch CLI is resolved separately — see [Configuration](CONFIGURATION.md#modsearch-cli-resolution).

## 3. Register the bundle in the profile

In `<active-profile>/package.json`:

```json
{
  "dependencies": {
    "mulqi-websearch": "link:/path/to/dsh-custom/plugins/mulqi-websearch"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "mulqi-websearch"]
    }
  }
}
```

Remove bundles this plugin replaces: `dsh-free-search`, `@liustack/modsearch`, `dsh-web-monid`, `dsh-web-monid-fallback`.

Make the package resolvable from the profile:

```bash
cd <active-profile>
ln -sfn /path/to/dsh-custom/plugins/mulqi-websearch node_modules/mulqi-websearch
```

## 4. Pin the providers

In `<active-profile>/cordis.patch.yml`. A profile-level row **replaces the whole config** of that entry, so state both keys explicitly:

```yaml
- id: web
  config:
    searchProvider: mulqi-websearch
    fetchProvider: mulqi-fetch
  disabled: false
```

Without both keys, the seam either stays on another provider or reports ambiguity when multiple providers are usable.

## 5. Provide API keys (optional)

Keys are resolved per call in this order: `config.keys`, process environment, launch environment. The launch environment includes the inherited process env, `<invocation cwd>/.env`, and `$DSH_HOME/.env`; its snapshot is frozen at process start.

To set keys at the user level, create or edit `$DSH_HOME/.env`:

```env
TAVILY_API_KEY=...
TINYFISH_API_KEY=...
MONID_API_KEY=...
```

Keys may be left unset. A key-gated engine without its key is skipped locally: no network call and no cooldown penalty. See [Configuration](CONFIGURATION.md#api-keys).

## 6. Restart

```bash
# stop the running server, then
pnpm dsh web --no-open
```

Bundle registration and environment snapshots are read at startup. Editing files under `node_modules/mulqi-websearch` alone does not reload the running process; recompose through the plugin manager if the host supports it, otherwise restart. Check the host's reported outcome rather than assuming hot reload.

## Verify installation

Confirm the bundle and pins are in the active profile, then verify in the GUI:

```
free_search_test
advanced_search query:"DeepSeek Harness" engine:"bing"
web_search query:"DeepSeek Harness"
```

`free_search_test` reports per-engine `ok`, timing, `ok/total`, and a health snapshot. An engine answering `key is not configured` is skipped by design. A keyless engine failing is a real defect. Continue with [Quick Start](QUICKSTART.md).

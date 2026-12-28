# dsh-web-search-free

[中文](https://github.com/MochiNek0/dsh-web-search-free/blob/main/README.md) | English

A free web search / page fetching plugin for [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness). It replaces dsh's default `deepseek-official` channel with **multi-engine + automatic fallback**: engines with a key are tried in the order you set, and a failure or exhausted quota moves on to the next. One engine can hold several keys: when one fails or runs out of quota, the next is used.

- **No model tokens**: calls each engine's retrieval endpoint directly, no LLM involved.
- **Takes over on install, falls back on removal**: installed as a dsh bundle layer, no manual profile edits.
- **Built-in configuration card**: reorder by dragging, add and test keys, view usage; follows dsh's language setting.
- **Requests leave from the host process only**: the browser side is just the card and contacts no outside service.

## Why "free"

Every search on the official `deepseek-official` channel is a **full model call** (with the server-side `web_search` tool), so both the search request and the sources injected back into the context cost tokens from your `DEEPSEEK_API_KEY` balance.

|                | Official `deepseek-official`                         | This plugin `web-search-free`                    |
| -------------- | ---------------------------------------------------- | ------------------------------------------------ |
| How it queries | LLM call + server-side search tool                   | Engine retrieval endpoints directly              |
| Model tokens   | Spent on every search                                | **0**                                            |
| Billed to      | DeepSeek API balance                                 | Each search API's own quota (most have free tiers) |
| Credentials    | **Requires** `DEEPSEEK_API_KEY`                      | Each engine's own key                            |
| Results        | Sources only; results the model did not quote have no snippet | Sources + snippets; Tavily adds a direct answer |

> If your chat model runs through a third party and `DEEPSEEK_API_KEY` is not set, dsh still selects the official channel and only fails with `WEB_PROVIDER_CREDENTIAL_MISSING` once the model actually calls `web_search`. This plugin needs no LLM credential.

## Supported engines

| Engine              | Search | Fetch | Result date | Free tier                                     | Get an API key                                           |
| ------------------- | :----: | :---: | :---------: | --------------------------------------------- | -------------------------------------------------------- |
| TinyFish            |   ✓    |   ✓   |   partial   | Free, rate-limited only                       | <https://www.tinyfish.ai/pricing>                        |
| SearXNG             |   ✓    |   ✗   |   partial   | Self-hosted, unlimited ("key" = instance URL) | <https://docs.searxng.org/admin/installation.html>       |
| AnySearch           |   ✓    |   ✓   |      ✗      | 1,000 calls/day                               | <https://anysearch.com/pricing>                          |
| Baidu Qianfan       |   ✓    |   ✗   |   partial   | Daily free quota (see the console)            | <https://console.bce.baidu.com/iam/#/iam/apikey/list>    |
| Tavily              |   ✓    |   ✓   |      ✗      | 1,000 credits/month                           | <https://app.tavily.com/>                                |
| Brave Search        |   ✓    |   ✗   |  **most**   | $5 credit/month (card required, not charged)  | <https://api-dashboard.search.brave.com/register>        |
| Exa (Metaphor)      |   ✓    |   ✓   |   partial   | $20 on signup + $10/month (rolls over)        | <https://dashboard.exa.ai/>                              |
| Firecrawl           |   ✓    |   ✓   |      ✗      | 1,000 credits/month (2 per 10 search results) | <https://www.firecrawl.dev/>                             |
| Volcengine (Doubao) |   ✓    |   ✗   |   partial   | 500 calls/month                               | <https://console.volcengine.com/search-infinity/api-key> |
| SerpApi             |   ✓    |   ✗   |    weak     | 250 calls/month                               | <https://serpapi.com/users/sign_up>                      |
| Jina AI             |   ✓    |   ✓   |   partial   | 10M tokens on a new key (one-time)            | <https://jina.ai/api-key>                                |
| Serping API         |   ✓    |   ✗   |   partial   | 1,000 per account (one-time, no card)         | <https://serpingapi.com/signup?ref=dsh-web-search-free>  |
| Keenable            |   ✓    |   ✓   |   partial   | 100,000 calls/month (API key)                 | <https://app.keenable.ai/console/api-keys>               |

The table order is the default call order: most sustainable free calls first (unlimited > daily reset > monthly reset > one-time), with lower signup friction breaking ties.

- **Keenable** is opt-in: it only runs once you save a key, and it sits last in the default order. On its default data policy, Keenable logs the query, results, IP and user agent, with or without a key, and sets no fixed retention period ([data and privacy](https://docs.keenable.ai/data-privacy)).
- **Fetching**: search-only engines (✗) never fetch. With no fetch-capable engine available, `web_fetch` falls back to keyless Jina Reader and dsh's local fetcher (see [Advanced settings](#advanced-settings)).
- **Result dates** let the model judge recency. Brave is the most complete (18/20 measured); Tavily returns no date for general search, and Firecrawl and AnySearch have no such field. Move Brave up if recency matters.

<details>
<summary>Per-engine notes</summary>

- **Jina**: `s.jina.ai` charges 10k tokens per search (≈1,000 searches); never resets.
- **Exa**: the balance never zeroes (≈1,400 basic searches).
- **TinyFish**: free tier is Search 30 req/min, Fetch 150 URLs/min.
- **SearXNG**: put instance URLs in the "key" box (e.g. `https://searx.example.com`); several can be added. The instance must list `json` in `search.formats` in its `settings.yml`, or it answers 403.
- **Baidu Qianfan**: create the key on Baidu AI Cloud's API Key (V2) page; legacy AK/SK pairs do not work. Chinese web only.
- **Volcengine**: the key comes from "API Key management" in the web-search console; Ark keys do not work. Resets on the 1st; Chinese web only.

</details>

## Installation

Requires **dsh ≥ 0.2.2-rc.2** and `pnpm` on `PATH`. For older dsh releases, use plugin 1.10.x.

**From the dsh app**: sidebar "Plugins" → "Add plugin" (top right) → enter `dsh-web-search-free` → "Install".

![Adding the plugin in dsh](https://raw.githubusercontent.com/MochiNek0/dsh-web-search-free/main/docs/download.png)

**Or from the command line.** The card only appears in the Web UI, so install into the `web` profile:

```sh
dsh plugin --profile web add dsh-web-search-free
```

dsh then reconciles `dsh.profile.bundles` and the plugin takes over web search and fetch.

> **Exception**: if the profile's `cordis.patch.yml` already has a `- id: web` entry (dsh's "Plugins → Web Search → new Web Search API" switch writes one), it overrides the plugin and the plugin is never called. The plugin flags this in the log and at the top of its card; see [Plugin not handling search](#plugin-not-handling-search).

<details>
<summary>Installing from local source</summary>

```sh
pnpm install
pnpm build                          # produces dist/ (gitignored)
dsh plugin --profile web add .
```

Local directories are linked, so a later `pnpm build` applies right away; after changing client code, refresh the browser.

</details>

## Configuration

Run `dsh web` and find the card:

| dsh version    | Where the card is                                                                      |
| -------------- | ------------------------------------------------------------------------------------- |
| ≥ 0.2.2-rc.2   | Sidebar **Web Search Free** row (unpin from the row; re-pin from the **More** menu)     |

Since 0.2.2-rc.2, the sidebar's **More** menu lists unpinned panels and can pin them back; unpin a panel from its row.

There are two closer ways in, both opening the same form:

- **The "Web Search Free" icon in the sidebar** (≥ 0.2.2-rc.2): the whole form as a page. Hover the row and press the pin to unpin it (for the current run only; it comes back when dsh restarts). To hide it for good, turn off "Show the entry in the sidebar" at the top of the form (below the web_fetch switch) and Save (the `showSidebarPanel: false` config field, stored in the profile's `cordis.patch.yml`); the entry then moves into Settings.
- **The globe icon in the session header**: opens a "Quick setup" dialog; a dot marks it while no engine is configured. To hide it, turn off "Show the shortcut in the session header" at the bottom of Advanced (this browser only).

1. **Click an engine row** and paste a key, then press Enter to add it. Add as many as you like (pasting several lines works), reorder with `↑`, and show or remove each one separately. "Get an API key ↗" links to the signup page.
2. **Drag the `⋮⋮` handle** to set the call order: higher rows go first, failing through in order.
3. The **"Enable web_fetch"** switch at the top: when off, `web_fetch` calls return a clear error.
4. Click **Save**; it applies from the next search, no restart.

Configure at least one engine, or enable and save **Keyless Parallel search fallback** under Advanced.

The card also offers (hidden when the host does not serve the plugin routes):

- **Test keys**: one small search per key, showing success, result count, latency or the raw error. Uses one search of quota per key.
- **Usage**: calls, success rate, average latency, last error, cooldown state and cache hits per engine and key. In memory only; resets on restart.
- **Check for updates**: the host process asks the npm registry and shows the upgrade command if a newer version exists.

### Advanced settings

The "Advanced" section at the bottom is collapsed by default and works untouched. **Presets** at its top (Save quota / Fastest / Best quality / Chinese first / Reset to defaults) combine and apply on Save.

| Setting               | Field                 | Description                                                                                                                                   |
| --------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Search strategy       | `searchStrategy`      | `fallback` (default) tries one at a time; weak results keep searching and are only a last resort. `race` queries the first N and takes the fastest strong result. `merge` fuses the first N and fills partial/weak merges from the rest. The parallel modes can use more than N engines' quota |
| Engines at once       | `parallelEngines`     | 2–4, default 2; `race` / `merge` only                                                                                                         |
| Region / language     | `region` / `language` | Default `auto`. Brave, SerpApi, Serping API, TinyFish and AnySearch take both; Tavily and Exa region only; SearXNG language only; the rest neither |
| Time range            | `freshness`           | `any` (default) / `day` / `week` / `month` / `year`. AnySearch and Jina lack the filter and are skipped when another engine is available; Baidu treats `day` as a week. The host drops dated results outside the window and keeps undated results |
| Blocked domains       | `blockedDomains`      | One per line, subdomains included                                                                                                             |
| Preferred domains     | `preferredDomains`    | One per line; results from them move to the top                                                                                               |
| Snippet length        | `snippetLength`       | 100–1000, default 300; favors text near query terms                                                                                  |
| Tavily search depth   | `tavilySearchDepth`   | `basic` (default, 1 credit) / `advanced` (2 credits)                                                                                          |
| Parallel search fallback | `keylessParallelSearch` | Off by default. Tries one keyless search when configured engines return no usable results. |
| Fetch source          | `fetchSource`         | `providers` (default): keyed engines → keyless Jina when enabled → dsh's local fetcher; `dsh`: local only (free, no third party, no JS rendering) |
| Keyless fetch fallback | `keylessJinaFetch`   | On by default: when every keyed fetch fails, use Jina Reader without a key (20 req/min; the URL is sent to Jina)                              |
| Cache                 | `cacheMinutes`        | 0–60 minutes, default 10; identical requests are served from cache without using quota. 0 turns it off                                        |

Each (engine, key) attempt has its own time limit (10 s search, 20 s fetch). A key that returns 401/402/403/429 (or Tavily's 432/433) or reports exhausted quota moves to the back of the chain for a while (429 follows `Retry-After` up to 30 minutes, or 2 minutes without one; 30 minutes otherwise). A single page that cannot be fetched never benches the key. When everything fails, the error lists each attempt's reason with keys masked.

Every strategy shares one final pass: HTTP(S) URL validation, normalized de-duplication, blocked-domain filtering, dropping results outside the time range, and truncation to the requested result count. Results keep the engine's (or the merge's) order, except that preferred domains move to the front. Dates are normalized to ISO-8601, with relative strings such as "5 days ago", "3天前" or "昨天" resolved when the response arrives; Baidu timestamps are read as Beijing time.

When enabled, Parallel runs only after the normal `fallback`, `race`, or `merge` flow has no usable answer. A weak result that the normal flow can still return is enough. Parallel can also run with no other engines configured. Keyless access is free and rate-limited; a 429 defers retries by its `Retry-After` when there is one, never for longer than 30 minutes. The keyless endpoint uses Parallel's default region and language. The host still applies blocked-domain and time-range filters.

When the fallback runs, the dsh host sends the search query to `mcp.parallel.ai` with a fixed User-Agent identifying this plugin. Parallel sees the host's public IP address. Avoid sending sensitive searches to this service. See the [Parallel Privacy Policy](https://parallel.ai/privacy-policy) and [Customer Terms](https://parallel.ai/customer-terms).

### Quality-first example

```yaml
- id: web-search-free
  config:
    providerOrder: [serpingapi, brave, exa, tavily]
    searchStrategy: merge
    parallelEngines: 2
    tavilySearchDepth: advanced
    snippetLength: 500
```

For mainland Chinese sources, replace `serpingapi` with `baidu` or `volcengine`. For news, add `freshness: week` and a shorter `cacheMinutes`. Avoid merging `serpapi` with `serpingapi`: both primarily use Google's index and can create false multi-source consensus.

### Manual configuration

If the card does not show up (the browser console prints `[web-search-free] no settings card mounted: …` — please paste it into an issue), edit `~/.dsh/profiles/web/cordis.patch.yml` directly. The install already inserted the `web-search-free` row, so **override its config by id** — do not add another `insert`:

```yaml
- id: web-search-free
  config:
    tavilyApiKey: tvly-xxxxxxxx
    exaApiKey: |-
      key-1
      key-2
    providerOrder: [tavily, exa, tinyfish]
    searchStrategy: merge
```

Field names follow `Config` in `src/index.ts`: `<engine>ApiKey` (a string for one key, a YAML list for several; the multi-line string used up to 1.11.1 is still read, and becomes a list the next time you save from the card), `enableFetch`, `providerOrder`, plus the fields above. Restart dsh to apply. On dsh ≥ 0.1.7 the card writes this same file, so saving from the card overwrites matching fields.

### Keys gone after upgrading to dsh 0.1.7

dsh 0.1.7 migrates settings from `~/.dsh/settings.yaml` into the profile's `cordis.patch.yml`, once. If the plugin could not start at that moment (1.5.x stops the Web UI at "Failed to load plugins" on 0.1.7), the keys stay in `~/.dsh/settings.yaml.imported`. When the plugin detects this, it says so in the log and on the card. Re-enter the keys in the card, or hand this to dsh:

> Move every field of the web-search-free section in settings.yaml.imported (under the dsh home, ~/.dsh by default) into the current profile's cordis.patch.yml, as the config of the entry with id web-search-free; add that entry if it is missing. Preserve the file's existing comments and formatting, and back it up first.

### Plugin not handling search

dsh layers its configuration: each bundle's patch → the profile's `cordis.patch.yml` → `--patch`; entries with the same id replace `config` wholesale and later layers win. This plugin's bundle patch points `web` at `web-search-free`, but if the profile's `cordis.patch.yml` already contains:

```yaml
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: deepseek-search-api
    fetchProvider: deepseek-fetch-api
```

the plugin's layer is overridden. Change both values to `web-search-free`, or delete the entry; it applies on save.

## Updating and uninstalling

```sh
dsh plugin --profile web update dsh-web-search-free
dsh plugin --profile web remove dsh-web-search-free
```

After removal, web search/fetch falls back to `deepseek-official`. Note:

- **Click "Clear all settings" on the card before uninstalling**, or your keys stay in dsh's config files.
- **Restart dsh after uninstalling**, or search fails with `WEB_PROVIDER_CONFIGURED_MISSING`.

## How it works

The plugin is a dsh bundle layer: `cordis.patch.yml` inserts a `web-search-free` row and points the `web` row's `searchProvider` / `fetchProvider` at it. The host half (`src/index.ts`) registers the search and fetch providers and walks `providerOrder`; the client half (`src/client.tsx`) provides the card. See source comments for details.

Development note: no `@deepseek-ai/*` package may go into `dependencies` or a non-optional `peerDependencies`, or a private copy lands in the user's profile and shadows the host's instance. Run `pnpm run check` after touching `package.json` (it also runs before publishing).

## Also by the author: dsh desktop

[dsh desktop](https://github.com/MochiNek0/dsh-desktop) is a lightweight desktop client for dsh web, and pairs well with this plugin:

- **A few-MB installer** (Windows 2.5 MB, macOS 6.3 MB, Debian 4.1 MB) that runs dsh in a native window, with no terminal and no ports to manage. Sessions and config are shared with the dsh CLI.
- **Use it from your phone**: scan a QR code and your phone's browser shows the dsh on your computer, over LAN, Tailscale or Cloudflare.
- **Tray and notifications**: a system notification when a turn finishes or needs your approval, running sessions in the tray, and a hotkey for quick questions.
- **Plugin panel**: manage dsh plugins visually. This plugin is in the panel's preset list and installs in one click.

Download: [website](https://dsh-desktop.cc.cd/en/) · [GitHub Releases](https://github.com/MochiNek0/dsh-desktop/releases/latest)

## Feedback

dsh is still moving fast and this plugin may lag behind at times. Please [open an issue](https://github.com/MochiNek0/dsh-web-search-free/issues) with your dsh version and the error.

## License

[MIT](https://github.com/MochiNek0/dsh-web-search-free/blob/main/LICENSE)

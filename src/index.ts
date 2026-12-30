import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { availableProviders } from './providers/index.js'
import { PageError, ProviderError } from './providers/fields.js'
import { parallelProvider } from './providers/parallel.js'
import { WebSearchProvider as MyProvider, SearchOptions, SearchResult } from './types.js'
import { FRESHNESS_MS, finalizeSearch } from './postprocess.js'
import { matchesDomain, mergeResults, parseDomains } from './results.js'
import { TtlCache } from './cache.js'
import { UsageStats } from './usage.js'

export const name = 'web-search-free'
export const inject = ['web']

/**
 * Settings namespace this plugin owns. The browser card in `./client` binds its
 * settings scope to this string, so the two halves must spell it identically.
 * (Which SLOT that card occupies is a separate, dsh-version-dependent matter —
 * see `SLOT_CANDIDATES` there; only on dsh <= 0.1.5 was the slot key this
 * namespace.)
 */
export const SETTINGS_NAMESPACE = 'web-search-free'

/**
 * An engine's stored key(s): a plain string for one, a list for several. Up to
 * 1.11.1 several keys were one newline-separated string; {@link parseKeyField}
 * still reads that form.
 */
export type KeyField = string | string[]

/** The keys in a stored key field, in order: trimmed, blanks and repeats dropped. */
export function parseKeyField(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : [raw]
  const keys = items.flatMap((item) => (typeof item === 'string' ? item.split(/\r?\n/) : []))
  return [...new Set(keys.map((key) => key.trim()).filter(Boolean))]
}

export interface Config {
  jinaApiKey?: KeyField
  exaApiKey?: KeyField
  tavilyApiKey?: KeyField
  firecrawlApiKey?: KeyField
  braveApiKey?: KeyField
  anysearchApiKey?: KeyField
  tinyfishApiKey?: KeyField
  serpapiApiKey?: KeyField
  serpingapiApiKey?: KeyField
  keenableApiKey?: KeyField
  /** SearXNG instance base URL(s) — the "key" of a keyless engine. */
  searxngApiKey?: KeyField
  baiduApiKey?: KeyField
  volcengineApiKey?: KeyField
  /**
   * Whether the model may use `web_fetch` at all. Search is always on.
   *
   * Since dsh 0.1.5 the tool itself is mounted by the composition — dsh-base's
   * `tool-web` row on TUI/headless, per-preset `tool-web` rows on the Web
   * surface — so this gates the fetch PROVIDER's availability instead of the
   * tool's registration: off, `web_fetch` stays listed and every call fails
   * with the seam's structured WEB_PROVIDER_CONFIGURED_UNAVAILABLE error.
   * Read live at execution time, so the switch needs no restart.
   */
  enableFetch?: boolean
  /** Who serves `web_fetch`; see `FETCH_SOURCES`. Only consulted while `enableFetch` is on. */
  fetchSource?: FetchSource
  providerOrder: string[]
  /** How the search chain is walked; see `SEARCH_STRATEGIES`. */
  searchStrategy?: SearchStrategy
  /** Engines queried at once under `race` / `merge`. */
  parallelEngines?: number
  /** Result region as an ISO 3166 alpha-2 code, or `auto` for each engine's default. */
  region?: string
  /** Result language as a BCP 47 tag from `LANGUAGES`, or `auto`. */
  language?: string
  /** Default recency window from `FRESHNESS`, or `any`. */
  freshness?: Freshness
  /** Domains never returned, one per line. */
  blockedDomains?: string
  /** Domains moved to the front of the results, one per line. */
  preferredDomains?: string
  /** Snippet length per source, in characters. */
  snippetLength?: number
  /** Tavily `search_depth`: `advanced` costs 2 credits instead of 1. */
  tavilySearchDepth?: 'basic' | 'advanced'
  /** Fall back to Jina Reader without a key (rate-limited) when every keyed fetch fails. */
  keylessJinaFetch?: boolean
  /** Try Parallel without credentials when no configured search returns usable results. */
  keylessParallelSearch?: boolean
  /** Minutes an identical search or fetch is answered from memory; 0 turns caching off. */
  cacheMinutes?: number
  /**
   * Whether the client half puts a "Web Search Free" row in dsh's sidebar.
   * Off, the form moves into Settings. A Config field rather than a browser
   * preference so it lives in the profile's cordis.patch.yml and survives
   * restarts — dsh's own pin control only unpins for the current run (#16).
   */
  showSidebarPanel?: boolean
}

/**
 * - `fallback`: one engine at a time, next only on failure or a weak result.
 *   Cheapest.
 * - `race`: the first `parallelEngines` engines at once, fastest strong answer
 *   wins; a weak answer waits for the other leads.
 * - `merge`: the first `parallelEngines` engines at once, results fused and
 *   de-duplicated. Partial/weak merges continue through the remaining chain.
 *   Best recall; quota use can exceed N engines.
 */
export const SEARCH_STRATEGIES = ['fallback', 'race', 'merge'] as const
export type SearchStrategy = typeof SEARCH_STRATEGIES[number]

/**
 * - `providers`: the keyed engines in call order, then keyless Jina when
 *   enabled, then dsh's own local fetcher when all of those are missing or
 *   failed.
 * - `dsh`: straight to dsh's own local fetcher (`@deepseek-ai/dsh-web-fetch-http`,
 *   the `http` provider dsh-base ships) — free, no URL leaves the machine for
 *   a third party, but no JS rendering.
 */
export const FETCH_SOURCES = ['providers', 'dsh'] as const
export type FetchSource = typeof FETCH_SOURCES[number]

/** The id `@deepseek-ai/dsh-web-fetch-http` registers its provider under. */
const DSH_FETCH_PROVIDER_ID = 'http'

export const REGIONS =['auto', 'CN', 'HK', 'TW', 'SG', 'JP', 'KR', 'US', 'GB'] as const
export const LANGUAGES = ['auto', 'zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const
export const FRESHNESS = ['any', 'day', 'week', 'month', 'year'] as const
export type Freshness = typeof FRESHNESS[number]

/** Schema of a {@link KeyField}. */
const keyField = () => Schema.union([Schema.string(), Schema.array(Schema.string())])

/**
 * The Config fields, as a factory so two schemas can be derived from one table.
 *
 * The two dsh generations disagree about where a plugin's editable values live,
 * and the disagreement is not bridgeable by a runtime check: a Config schema is
 * built at module load, long before any `ctx` exists to ask which host this is.
 *
 * - dsh >= 0.1.7 deleted the settings-namespace registry. A plugin entry's own
 *   Config IS its settings section, and `dsh-settings` projects the form from
 *   the fields marked `.volatile()`. Its `volatileForm()` returns undefined
 *   when NO field is marked, and an entry without a form never reaches the
 *   browser's describe mirror — so without these marks the card would read
 *   `unavailable` forever. They are mandatory, not an optimization.
 * - dsh <= 0.1.6 has no volatile machinery and is handed a schema of its own
 *   through `settings.register`. It must get the PLAIN one: the wrapping is
 *   done by schemastery at parse time, not by the host, so a volatile schema
 *   there would surface `{}` for every field.
 */
const configFields = () => ({
  jinaApiKey: keyField().description('API key(s) for Jina AI. One key, or a list of keys tried in order.'),
  exaApiKey: keyField().description('API key(s) for Exa (Metaphor). One key, or a list of keys tried in order.'),
  tavilyApiKey: keyField().description('API key(s) for Tavily. One key, or a list of keys tried in order.'),
  firecrawlApiKey: keyField().description('API key(s) for Firecrawl. One key, or a list of keys tried in order.'),
  braveApiKey: keyField().description('API key(s) for Brave Search. One key, or a list of keys tried in order.'),
  anysearchApiKey: keyField().description('API key(s) for AnySearch. One key, or a list of keys tried in order.'),
  tinyfishApiKey: keyField().description('API key(s) for TinyFish. One key, or a list of keys tried in order.'),
  serpapiApiKey: keyField().description('API key(s) for SerpApi. One key, or a list of keys tried in order.'),
  serpingapiApiKey: keyField().description('API key(s) for Serping API. One key, or a list of keys tried in order.'),
  keenableApiKey: keyField().description('API key(s) for Keenable. One key, or a list of keys tried in order.'),
  searxngApiKey: keyField().description('SearXNG instance URL(s), e.g. https://searx.example.com. One URL, or a list tried in order. The instance must enable the JSON format.'),
  baiduApiKey: keyField().description('API key(s) for Baidu Qianfan AI Search (Qianfan V2 console). One key, or a list of keys tried in order.'),
  volcengineApiKey: keyField().description('API key(s) for Volcengine web search (from the web-search console; Ark keys do not work). One key, or a list of keys tried in order.'),
  enableFetch: Schema.boolean().default(true).description('是否允许模型调用 web_fetch（URL 内容抓取）。web_fetch 工具由 dsh 统一挂载，关闭后调用会返回明确的错误提示，而不是从工具表移除；切换即时生效，无需重启。'),
  fetchSource: Schema.union([...FETCH_SOURCES]).default('providers')
    .description('web_fetch 由谁抓取：providers 用填了 Key 的引擎，再按开关决定是否用无 Key Jina，最后退回 dsh 自带的本地抓取；dsh 直接用 dsh 自带的本地抓取（免费，不经第三方，但不渲染 JS）。'),
  providerOrder: Schema.array(Schema.union(['jina', 'exa', 'tavily', 'firecrawl', 'brave', 'anysearch', 'tinyfish', 'serpapi', 'serpingapi', 'keenable', 'searxng', 'baidu', 'volcengine']))
    .default(['tinyfish', 'searxng', 'anysearch', 'baidu', 'tavily', 'brave', 'exa', 'firecrawl', 'volcengine', 'serpapi', 'jina', 'serpingapi', 'keenable'])
    .description('定义 Provider 的调用顺序。排在前面的服务会优先执行，如果请求失败（或额度用尽），会自动按照该顺序 fallback 到下一个可用服务。'),
  searchStrategy: Schema.union([...SEARCH_STRATEGIES]).default('fallback')
    .description('搜索策略：fallback 逐个尝试，弱结果只作为最后兜底（最省额度）；race 同时调用前 N 个引擎、取最快有效结果；merge 同时调用前 N 个引擎并合并去重，部分引擎失败或结果过弱时继续补位（召回最好）。'),
  parallelEngines: Schema.natural().min(2).max(4).default(2)
    .description('race / merge 策略同时调用的引擎数。'),
  region: Schema.union([...REGIONS]).default('auto')
    .description('结果地区（ISO 3166 两位代码）。auto 使用各引擎默认值。'),
  language: Schema.union([...LANGUAGES]).default('auto')
    .description('结果语言。auto 使用各引擎默认值。'),
  freshness: Schema.union([...FRESHNESS]).default('any')
    .description('默认时间范围。支持时间过滤的引擎会在上游过滤；宿主还会丢弃能解析且超出范围的过期结果。无日期结果保留。'),
  blockedDomains: Schema.string().default('')
    .description('屏蔽的域名，每行一个，子域名一并屏蔽。'),
  preferredDomains: Schema.string().default('')
    .description('优先的域名，每行一个：结果中来自这些域名的条目排到前面。'),
  snippetLength: Schema.natural().min(100).max(1000).default(300)
    .description('每条结果的摘要长度（字符）。宿主会优先截取查询词附近的片段。越长上下文越多，也越费模型 token。'),
  tavilySearchDepth: Schema.union(['basic', 'advanced']).default('basic')
    .description('Tavily 搜索深度：advanced 结果更相关，但每次消耗 2 credits。'),
  keylessJinaFetch: Schema.boolean().default(true)
    .description('所有带 Key 的抓取都失败时，用不带 Key 的 Jina Reader 兜底（有速率限制）；Jina 也失败时仍会尝试 dsh 本地抓取。'),
  keylessParallelSearch: Schema.boolean().default(false)
    .description('开启后，已配置的引擎都没有可用搜索结果时，将查询发给 Parallel 免 Key 搜索（有速率限制）。未配置其他引擎时，每次未命中缓存的查询都会发给 Parallel。'),
  cacheMinutes: Schema.natural().max(60).default(10)
    .description('相同的搜索或抓取在这么多分钟内直接返回缓存，不再消耗额度。0 为关闭。缓存只在内存里，重启即清空。'),
  showSidebarPanel: Schema.boolean().default(true)
    .description('是否在 dsh 左侧栏显示「免费网页搜索」入口。关闭后入口移到「设置」里；保存在 profile 的 cordis.patch.yml，重启后保留。'),
})

/**
 * The entry's own Config, every field live-editable. On dsh >= 0.1.7 this is
 * what the settings form is projected from; on <= 0.1.6 the volatile marks are
 * inert meta the host ignores, and `liveConfig` below unwraps what schemastery
 * wrapped so the rest of the plugin never sees the difference.
 */
export const Config = Schema.object(
  (() => {
    const marked: Record<string, any> = {}
    for (const [key, schema] of Object.entries(configFields())) {
      marked[key] = (schema as any).volatile()
    }
    return marked
  })(),
)

/** The same fields unmarked, for dsh <= 0.1.6's `settings.register`. */
const SettingsConfig = Schema.object(configFields())

/**
 * One Config field as the host hands it over: a plain value on dsh <= 0.1.6, a
 * volatile reference on >= 0.1.7.
 */
type Live<T> = T | { get(): T }

/** The apply-time config shape, before {@link liveConfig} flattens it. */
type RawConfig = { [K in keyof Config]: Live<Config[K]> }

/** Read one field, whichever of the two forms the host supplied. */
function readLive<T>(value: Live<T>): T {
  return value !== null &&
    typeof value === 'object' &&
    typeof (value as { get?: unknown }).get === 'function'
    ? (value as { get(): T }).get()
    : (value as T)
}

/**
 * Flatten the entry config to plain values, read fresh at each call.
 *
 * On dsh >= 0.1.7 every read goes through the volatile reference, so a key
 * saved in the settings form reaches the next search without a restart — the
 * job `settings.register`'s scope did on older hosts.
 */
function liveConfig(raw: RawConfig): Config {
  const out: Partial<Config> = {}
  const sink = out as Record<string, unknown>
  for (const [key, value] of Object.entries(raw ?? {})) sink[key] = readLive(value)
  return out as Config
}

/**
 * One-line instruction the user can hand to dsh to move a stranded legacy
 * section across. Kept next to the card's copy of the same text.
 */
export const LEGACY_MIGRATION_PROMPT =
  '把 dsh 主目录（默认 ~/.dsh）下 settings.yaml.imported 里 web-search-free 段的所有字段，' +
  '原样写进当前 profile 的 cordis.patch.yml，作为 id 为 web-search-free 的 entry 的 config；' +
  '该 entry 不存在就新增。保留原文件的注释和格式，改动前先备份。'

/**
 * Point at settings dsh's one-shot legacy import left behind, once, at startup.
 *
 * dsh >= 0.1.7 renames `settings.yaml` to `settings.yaml.imported` and writes
 * each section into the entry of the same id — but only for sections the
 * RUNNING composition accepts, and only that once. A plugin that was broken or
 * uninstalled at upgrade time (every 1.5.x install, which could not boot the
 * 0.1.7 web UI at all) therefore misses its turn, and the keys stay in the
 * renamed file with nothing pointing at them.
 *
 * This only ever prints. Writing the section back is deliberately NOT done
 * here: the destination is the profile's Cordis patch, a file that carries the
 * user's own comments and `!!js` expressions, and the supported way in is
 * `settings.mutate` — a migration worth doing properly, not as a startup side
 * effect nobody asked for.
 *
 * @param settings - the host settings service, used only to read whether this
 * plugin's section already has a user layer.
 * @param logger - the plugin logger.
 */
function hintLegacySettings(settings: any, logger: any): void {
  let descriptor: any
  try {
    descriptor = settings.describe?.()?.find((d: any) => d?.ns === SETTINGS_NAMESPACE)
  } catch {
    return
  }
  // Anything configured here already — migrated, or typed in since — needs no hint.
  const user = descriptor?.user
  if (user !== null && typeof user === 'object' && Object.keys(user).length > 0) return

  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  for (const name of ['settings.yaml', 'settings.yaml.imported']) {
    const file = join(home, name)
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    // A hint needs the section's PRESENCE, nothing more — so this never parses
    // YAML, which would drag a whole runtime dependency into every profile for
    // the sake of one message.
    if (!new RegExp(`^${SETTINGS_NAMESPACE}:`, 'm').test(text)) continue
    logger.warn(
      `找到一份未迁移的旧配置：${file} 里还有 ${SETTINGS_NAMESPACE} 段，而本插件当前没有任何已保存的设置。\n` +
        `dsh 0.1.7 起配置改存到 profile 的 cordis.patch.yml，它的一次性导入会跳过当时不在运行组合里的插件——升级时本插件起不来的话正好会被跳过。\n` +
        `把下面这段话发给 dsh，它就会帮你搬过去：\n${LEGACY_MIGRATION_PROMPT}`,
    )
    return
  }
}

/** The id this plugin registers its search and fetch providers under. */
const PROVIDER_ID = 'web-search-free'

/** A web capability the seam routes somewhere other than this plugin. */
type RouteOverride = { capability: 'search' | 'fetch'; provider: string }

/**
 * Which capabilities the web seam currently routes AWAY from this plugin.
 *
 * The bundle patch points the `web` row at `web-search-free`, but it is only
 * one layer: the profile's own `cordis.patch.yml` is applied after every
 * bundle, and an entry with the same id replaces `config` wholesale. dsh's
 * "启用新版 Web 搜索 API" switch writes exactly such a `- id: web` entry, so
 * once it has been saved this plugin installs fine and is silently never
 * called (issue #9). This reads the value the seam actually resolves with —
 * its config field, else the `$DSH_WEB_*_PROVIDER` env it falls back to — the
 * same order `WebRuntime.search` / `.fetch` use.
 *
 * Reads the runtime's `config` field, which is not public API: anything
 * unexpected yields `[]` (no warning) rather than a false alarm. An unset id
 * also yields nothing — the seam then picks the single usable provider, and
 * whether that is us depends on what else is registered, not on a pin.
 *
 * @param web - the `web` service (`WebRuntime`), possibly absent.
 * @returns the overridden capabilities, empty when all route here or unknown.
 */
function routeOverrides(web: any): RouteOverride[] {
  const config = web?.config
  if (config === null || typeof config !== 'object') return []
  const out: RouteOverride[] = []
  const pins = [
    ['search', config.searchProvider, process.env.DSH_WEB_SEARCH_PROVIDER],
    ['fetch', config.fetchProvider, process.env.DSH_WEB_FETCH_PROVIDER],
  ] as const
  for (const [capability, field, env] of pins) {
    let provider: unknown
    try {
      provider = readLive<unknown>(field) ?? env
    } catch {
      continue
    }
    if (typeof provider === 'string' && provider !== '' && provider !== PROVIDER_ID) {
      out.push({ capability, provider })
    }
  }
  return out
}

/** The log line for {@link routeOverrides}; one message covers both capabilities. */
function routeOverrideWarning(overrides: RouteOverride[]): string {
  const list = overrides.map((o) => `web_${o.capability} → ${o.provider}`).join('、')
  return (
    `本插件没有接管网页搜索：dsh 的 web 路由当前是 ${list}，不是 ${PROVIDER_ID}。\n` +
    `通常是 profile 的 cordis.patch.yml 里已有一条 \`- id: web\`（打开过 dsh「启用新版 Web 搜索 API」开关就会写入），` +
    `它排在插件的 bundle patch 之后、整段覆盖了插件的设置。\n` +
    `修复：把那条 web 条目的 searchProvider / fetchProvider 改成 ${PROVIDER_ID}，或整条删掉，保存后立即生效。`
  )
}

/** Short, non-leaking token for log lines so a failing key is identifiable without printing it. */
function maskKey(key: string): string {
  if (!key) return '***'
  // A SearXNG "key" is an instance URL, not a secret: its host tells the
  // instances apart, and dropping the rest leaves out any user:pass@ part.
  if (/^https?:\/\//i.test(key)) {
    try {
      return new URL(key).host
    } catch {
      return '***'
    }
  }
  if (key.length <= 8) return '***'
  return `${key.slice(0, 4)}…${key.slice(-3)}`
}

/**
 * Budget for ONE (engine, key) attempt. Without it a hung engine spends the
 * whole tool-call budget dsh grants `web_search` / `web_fetch`, and the
 * fallback never gets to run. Fetch gets longer because scrapers render pages.
 */
const ATTEMPT_TIMEOUT_MS = { search: 10_000, fetch: 20_000 } as const

/**
 * A fetched body shorter than this is suspect — typically a JS-only shell
 * ("You need to enable JavaScript…") or a bot wall. It is kept as a last
 * resort while the remaining engines get a turn, so a genuinely short page
 * still comes back, just after the chain has tried for a better copy.
 */
const MIN_FETCH_CHARS = 100

/**
 * How long to bench a key after a failure that will keep failing. Benched keys
 * are not dropped: they move to the back of the chain, so a search still runs
 * when every key is benched — it just stops paying a dead round trip first.
 */
const COOLDOWN_MS = {
  /** 401 (and 403 on search): bad or revoked key. Long, but not until restart — the user may fix it on the provider's side. */
  auth: 30 * 60_000,
  /** 402, or a body that says the quota/credits are spent. */
  quota: 30 * 60_000,
  /** 429: may be a rate limit rather than a spent quota, so retry soon. */
  rate: 2 * 60_000,
} as const

const QUOTA_MESSAGE = /quota|credits?\b|run out of|insufficient|balance|(?:usage|plan|monthly|daily|search(?:es)?) limit/i
const RATE_MESSAGE = /(?:rate|request)[\s_-]?limit|too many requests/i

/**
 * Decide how long a failure benches its key, or `undefined` for a transient
 * failure (network, 5xx, timeout, empty result) that should not.
 *
 * A 403 on FETCH is left alone: it is as likely to be the target site refusing
 * the scraper as the key being bad, and benching a key for one site's wall
 * would cost every other URL.
 *
 * A `Retry-After` is read on 429 only, and never past `COOLDOWN_MS.quota`: it
 * answers "when may I retry this rate limit", which is neither a question a
 * 401 is asking nor a licence for a far-future date to bench a working key
 * for hours.
 */
function cooldownFor(err: unknown, kind: 'search' | 'fetch'): number | undefined {
  if (err instanceof PageError) return undefined
  const status = err instanceof ProviderError ? err.status : undefined
  if (status === 401 || (status === 403 && kind === 'search')) return COOLDOWN_MS.auth
  // 432 / 433 are Tavily's own: key or plan limit, and pay-as-you-go limit.
  if (status === 402 || status === 432 || status === 433) return COOLDOWN_MS.quota
  if (status === 429) {
    const retryAfter = err instanceof ProviderError ? err.retryAfterMs : undefined
    if (retryAfter !== undefined) return Math.min(retryAfter, COOLDOWN_MS.quota)
    return QUOTA_MESSAGE.test(String((err as Error).message)) ? COOLDOWN_MS.quota : COOLDOWN_MS.rate
  }
  // Envelope-style errors (AnySearch `code`, SerpApi `error`) arrive on a 200.
  if (status === undefined && err instanceof ProviderError) {
    if (QUOTA_MESSAGE.test(err.message)) return COOLDOWN_MS.quota
    if (RATE_MESSAGE.test(err.message)) return COOLDOWN_MS.rate
  }
  return undefined
}

/**
 * An attempt's failure as one line for logs, stats and the card. Adds the
 * network cause Node hides behind a bare "fetch failed" (ENOTFOUND,
 * ECONNREFUSED…), and masks the key in case the API echoed it back.
 */
function describeError(err: any, key: string): string {
  const message = String(err?.message ?? err)
  const cause = err?.cause?.code ?? err?.cause?.message
  const full = cause && !message.includes(String(cause)) ? `${message} (${cause})` : message
  return key ? full.replaceAll(key, maskKey(key)) : full
}

/** An engine's direct answer with no links behind it. */
const isAnswerOnly = (result: unknown) => (result as SearchResult | undefined)?.sources?.length === 0

/** A cooldown for a log line. Sub-minute benches read in seconds, not as `0 min`. */
function formatCooldown(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`
}

/**
 * A signal that fires when the caller's does or after `ms`, whichever is
 * first; without `ms`, only when the caller's does or on `abort`. Hand-rolled rather than `AbortSignal.any` so the plugin still loads
 * on the Node 18 floor its typings target. `abort` cancels it early (a won
 * race cancelling its losers). Call `dispose` when the attempt settles so the
 * timer and listener do not outlive it.
 */
function attemptSignal(parent: AbortSignal | undefined, ms: number | undefined, label: string) {
  const controller = new AbortController()
  const timer = ms === undefined
    ? undefined
    : setTimeout(() => controller.abort(new ProviderError(`${label} timed out after ${ms}ms`)), ms)
  const onAbort = () => controller.abort(parent?.reason)
  if (parent?.aborted) onAbort()
  else parent?.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    abort() {
      controller.abort(new ProviderError(`${label} cancelled`))
    },
    dispose() {
      clearTimeout(timer)
      parent?.removeEventListener('abort', onAbort)
    },
  }
}

/** At most this many per-attempt reasons go into an all-failed error. */
const MAX_REPORTED_FAILURES = 6

class ChainFailure extends Error {}

/**
 * The error thrown when every attempt failed. It lists each attempt's reason
 * rather than only the last one: "tavily: 429, exa: timeout, brave: 401"
 * tells the user which key to look at, where the last error alone points at
 * whichever engine happened to be tried last.
 */
function chainFailure(kind: 'search' | 'fetch', trail: readonly string[]): Error {
  if (trail.length === 0) return new ChainFailure(`All configured ${kind} providers failed.`)
  const shown = trail.slice(0, MAX_REPORTED_FAILURES)
  const more = trail.length - shown.length
  return new ChainFailure(
    `All configured ${kind} providers failed (${trail.length} attempt${trail.length === 1 ? '' : 's'}): ` +
      shown.join('; ') +
      (more > 0 ? `; and ${more} more` : ''),
  )
}

/** Cache capacities: search results are small; fetched pages can run to 200k characters each. */
const SEARCH_CACHE_ENTRIES = 200
const FETCH_CACHE_ENTRIES = 30

/**
 * Routes the settings card calls, on dsh's shared `/api` channel. Registered
 * through `ctx.connection.fetch`, so every request has already passed the
 * Host/Origin fence and browser-cookie authentication before it reaches a
 * handler: a page on another site cannot read the stats or spend quota on
 * key tests.
 */
export const STATS_ROUTE = '/api/web-search-free/stats'
export const TEST_ROUTE = '/api/web-search-free/test-keys'
export const UPDATE_ROUTE = '/api/web-search-free/check-update'

/**
 * This build's version, read from the shipped package.json (one level above
 * `dist/`). Empty when unreadable, which only hides the version line.
 */
const PLUGIN_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? ''
  } catch {
    return ''
  }
})()

/** Where the update check asks for the latest published version. */
const REGISTRY_LATEST_URL = 'https://registry.npmjs.org/dsh-web-search-free/latest'

/** Whether dotted version `a` is newer than `b`, comparing the numeric x.y.z part only. */
function isNewer(a: string, b: string): boolean {
  const parse = (v: string) => v.split('-')[0].split('.').map((n) => Number(n) || 0)
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0)
  }
  return false
}

/** Query a key test runs. Neutral and certain to return results everywhere. */
const TEST_QUERY = 'DeepSeek'

/** Keys one test request may carry; each costs one search. */
const MAX_TEST_KEYS = 10

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })

declare module '@deepseek-ai/cordis' {
  interface Context {
    web: any
    settings: any
    connection: any
  }
}

/**
 * NOT mounting `@deepseek-ai/dsh-tool-web` here, deliberately.
 *
 * Up to dsh 0.1.2 this plugin mounted tool-web itself to own `web_fetch`'s
 * registration. Since 0.1.5 the composition mounts it everywhere — dsh-base's
 * `tool-web` row ships `fetch: true` (TUI/headless) and every shipped agent
 * preset mounts its own scoped row with `fetch: true` (the Web surface
 * disables the host row and composes per session) — so a global self-mount
 * would duplicate-register `web_fetch` against each of them, and a per-agent
 * scope SHADOWS a global registration, which means an unmount here could no
 * longer remove what a preset's row registered. The tool belongs to the
 * composition; this plugin only backs it through the seam, and `enableFetch`
 * gates the fetch PROVIDER's availability instead of the tool's registration.
 */
export function apply(ctx: Context, config: RawConfig) {
  const logger = ctx.logger?.('web-search-free') || console

  // Where the live values come from. The entry config already is the answer on
  // dsh >= 0.1.7; on <= 0.1.6 the settings scope below takes over.
  let resolved: () => Config = () => liveConfig(config)

  ctx.inject(['settings'], (sctx) => {
    // dsh >= 0.1.7 has no namespace registry: `SettingsForms` keys forms by
    // profile entry id and projects them from the entry's own volatile Config,
    // so there is nothing to register and `resolved` already reads live. It is
    // also the only generation whose one-shot import can strand a section.
    if (typeof sctx.settings?.register !== 'function') {
      hintLegacySettings(sctx.settings, logger)
      return
    }

    // dsh <= 0.1.6: register the namespace so the user layer (written by the
    // settings card) exists at all — a namespace the Host does not serve is
    // never dispatched to a card. Each `scope.get()` projects the section
    // fresh, so a key saved in the UI reaches the next search without a
    // restart.
    const scope = sctx.settings.register(SETTINGS_NAMESPACE, SettingsConfig, {
      base: liveConfig(config),
    })
    resolved = () => scope.get()
    sctx.effect(() => () => {
      resolved = () => liveConfig(config)
    })
  })

  const getActiveProviders = (capability?: 'search' | 'fetch') => {
    const current = resolved()
    const activeProviders: { provider: MyProvider; keys: string[] }[] = []

    const orderedNames = Array.from(new Set([
      ...(current.providerOrder || []),
      ...Object.keys(availableProviders)
    ]))

    for (const name of orderedNames) {
      const provider = availableProviders[name]
      if (!provider) continue
      // Brave (and any future search-only provider) declares
      // `supportsFetch: false`; keep it in the search chain but skip it for
      // fetch so the fetch fallback chain never wastes a round on a node that
      // can only throw.
      if (capability === 'fetch' && provider.supportsFetch === false) continue

      const configKey = `${name}ApiKey` as keyof Config
      const keys = parseKeyField(current[configKey])
      if (keys.length > 0) activeProviders.push({ provider, keys })
    }
    return activeProviders
  }

  /**
   * A bench: when it was imposed, and when it ends. The first half is what
   * makes a success safe to act on — a result that was already in flight when
   * a concurrent attempt was benched must not clear that newer bench, while a
   * revived key benched before the attempt started still gets freed.
   */
  type Bench = { setAt: number; until: number }

  /** `${engine}:${key}` → that key's bench, while it has one. */
  const benches = new Map<string, Bench>()

  /** Epoch ms until which `${engine}:${key}` is benched; 0 when it is ready. */
  const benchedUntil = (id: string) => benches.get(id)?.until ?? 0

  /** One (engine, key) pair to try. An empty `key` is a keyless call. */
  type Attempt = { provider: MyProvider; key: string }
  const parallelSearchAttempt: Attempt = { provider: parallelProvider, key: '' }
  const parallelSearchBenchKey = `${parallelProvider.name}:`

  /**
   * Every configured (engine, key) pair for `kind`, in call order, with keys
   * benched by {@link cooldownFor} moved to the back rather than out — so a
   * fully benched chain still gets tried.
   */
  function orderedAttempts(kind: 'search' | 'fetch'): Attempt[] {
    const now = Date.now()
    const ready: Attempt[] = []
    const benched: Attempt[] = []
    for (const { provider, keys } of getActiveProviders(kind)) {
      for (const key of keys) {
        const until = benchedUntil(`${provider.name}:${key}`)
        ;(until > now ? benched : ready).push({ provider, key })
      }
    }
    return [...ready, ...benched]
  }

  /**
   * The keyless Jina Reader attempt that ends the fetch chain, when enabled.
   * It reuses Jina's provider, so its failures log like any other Jina
   * failure, and a 429 once the anonymous rate limit is hit benches it under
   * the empty key like any other key.
   */
  function keylessFetchAttempt(current: Config): Attempt[] {
    return current.keylessJinaFetch === false ? [] : [{ provider: availableProviders.jina, key: '' }]
  }

  /**
   * Run one attempt under its own timeout. A failure benches the key when
   * {@link cooldownFor} says so, is logged, is added to `trail` for the
   * all-failed error, and is rethrown — except when
   * `signal` was aborted (the caller, or a won race, giving up), which is
   * rethrown quietly, neither logged nor benched.
   */
  async function tryAttempt<T>(
    kind: 'search' | 'fetch',
    { provider, key }: Attempt,
    signal: AbortSignal | undefined,
    attempt: (provider: MyProvider, key: string, signal: AbortSignal) => Promise<T>,
    trail?: string[],
  ): Promise<T> {
    if (signal?.aborted) throw signal.reason ?? new Error(`web ${kind} aborted`)
    const scoped = attemptSignal(signal, ATTEMPT_TIMEOUT_MS[kind], `${provider.name} ${kind}`)
    const benchKey = `${provider.name}:${key}`
    const who = `Provider ${provider.name} (${key ? `key ${maskKey(key)}` : 'keyless'})`
    const started = Date.now()
    try {
      const result = await attempt(provider, key, scoped.signal)
      // A provider can still resolve after cancellation. Don't count it as a success or clear a bench.
      scoped.signal.throwIfAborted()
      // This success says the key worked, as of when the attempt started. A
      // bench imposed since then came from a newer failure and stands.
      if ((benches.get(benchKey)?.setAt ?? 0) <= started) benches.delete(benchKey)
      usage.record(provider.name, key, kind, Date.now() - started)
      return result
    } catch (err: any) {
      if (signal?.aborted) throw err
      const described = describeError(err, key)
      usage.record(provider.name, key, kind, Date.now() - started, described)
      const cooldown = cooldownFor(err, kind)
      if (cooldown !== undefined) {
        // Never shorten a bench a concurrent failure asked for more of.
        const now = Date.now()
        benches.set(benchKey, { setAt: now, until: Math.max(benchedUntil(benchKey), now + cooldown) })
      }
      const benchNote = cooldown !== undefined ? ` Benched for ${formatCooldown(cooldown)}.` : ''
      const reason = described.replace(/\.$/, '')
      logger.warn?.(`${who} ${kind} failed: ${reason}.${benchNote}`)
      trail?.push(`${provider.name} (${key ? maskKey(key) : 'keyless'}): ${reason}`)
      throw err
    } finally {
      scoped.dispose()
    }
  }

  /**
   * Walk `attempts` one at a time until one succeeds. A caller abort ends the
   * walk at once instead of cycling every remaining engine on a dead signal.
   *
   * @param weak - optional: returns true for a result that is usable but
   *   suspect. A weak result does not end the walk; the first one is
   *   returned only if no later attempt produces a non-weak result.
   * @param trail - failure reasons collected so far (a parallel search's
   *   leads); this walk appends to it.
   */
  async function runChain<T>(
    kind: 'search' | 'fetch',
    attempts: readonly Attempt[],
    signal: AbortSignal | undefined,
    attempt: (provider: MyProvider, key: string, signal: AbortSignal) => Promise<T>,
    weak?: (result: T) => boolean,
    trail: string[] = [],
  ): Promise<T> {
    let fallback: T | undefined
    for (const a of attempts) {
      let result: T
      try {
        result = await tryAttempt(kind, a, signal, attempt, trail)
      } catch (err) {
        if (signal?.aborted) throw err
        continue
      }
      if (!weak?.(result)) return result
      // The first weak result wins, but links beat a bare answer.
      if (fallback === undefined || (isAnswerOnly(fallback) && !isAnswerOnly(result))) fallback = result
      logger.warn?.(`Provider ${a.provider.name} ${kind} returned a suspiciously short result. Trying next key/provider...`)
    }
    if (fallback !== undefined) return fallback
    throw chainFailure(kind, trail)
  }

  /**
   * `race` / `merge`: query the first key of the first `width` distinct
   * engines at once. `race` returns the first strong success and cancels the
   * rest; `merge` waits for all and fuses what succeeded. If every lead fails,
   * or a merge is partial/weak, the remaining attempts (other engines, and the
   * leads' other keys) are walked one at a time as under `fallback`.
   */
  async function runParallel(
    mode: 'race' | 'merge',
    width: number,
    attempts: readonly Attempt[],
    signal: AbortSignal | undefined,
    attempt: (provider: MyProvider, key: string, signal: AbortSignal) => Promise<SearchResult>,
    weak?: (result: SearchResult) => boolean,
    trail: string[] = [],
  ): Promise<SearchResult> {
    const leads: Attempt[] = []
    const rest: Attempt[] = []
    for (const a of attempts) {
      if (leads.length < width && !leads.some((l) => l.provider === a.provider)) leads.push(a)
      else rest.push(a)
    }
    // A child of the caller's signal: aborting it cancels a race's losers
    // without touching the caller, and a caller abort still reaches them all.
    // It has no timeout of its own: each lead has one, and a group timer would
    // fire first and pass a hung engine off as a silent cancellation.
    const group = attemptSignal(signal, undefined, 'parallel search')
    type Settled = { status: 'fulfilled'; value: SearchResult } | { status: 'rejected'; error: unknown }
    const runs = leads.map((a): Promise<Settled> =>
      tryAttempt('search', a, group.signal, attempt, trail).then(
        (value): Settled => ({ status: 'fulfilled', value }),
        (error): Settled => ({ status: 'rejected', error }),
      ),
    )
    const usable: SearchResult[] = []
    try {
      if (mode === 'race') {
        // Promise.any would accept the first fulfilled lead, weak or not. A
        // suspiciously short result must not beat a better lead still in
        // flight, so take outcomes as they settle until one is strong.
        const pending = new Map(runs.map((run, index) => [index, run.then((settled) => ({ index, settled }))]))
        while (pending.size > 0) {
          const { index, settled } = await Promise.race(pending.values())
          pending.delete(index)
          if (settled.status !== 'fulfilled') continue
          if (!weak?.(settled.value)) return settled.value
          usable.push(settled.value)
        }
      } else {
        const settled = await Promise.all(runs)
        const ok = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
        usable.push(...ok)
        if (ok.length > 0) {
          // If only some leads answered strongly, top up from the remaining
          // chain. Compare against the leads actually started: with fewer
          // distinct engines than `width`, the rest are only the same
          // engines' other keys, and re-querying them adds nothing.
          const strong = ok.filter((result) => !weak?.(result))
          if (strong.length >= leads.length) return mergeResults(ok)
          logger.warn?.(`Only ${strong.length}/${leads.length} parallel search engines returned usable results. Trying remaining engines...`)
        }
      }
    } finally {
      // Cancel a race's losers now rather than when their timers fire.
      group.abort()
      group.dispose()
      for (const run of runs) run.catch(() => {})
    }
    if (signal?.aborted) throw signal.reason ?? new Error('web search aborted')

    try {
      const extra = await runChain('search', rest, signal, attempt, weak, trail)
      return mergeResults([...usable, extra])
    } catch (err: any) {
      // Nothing more answered: keep every lead that did, not just the first.
      if (usable.length === 0 || signal?.aborted) throw err
      return mergeResults(usable)
    }
  }

  /** Per-(engine, key) call counts since this plugin instance started, for the card. */
  const usage = new UsageStats()

  /**
   * A non-empty result is not automatically a good result. Keep these signals
   * deliberately soft: one short answer can be correct, so a weak result is a
   * fallback candidate rather than an error and is returned if nothing better
   * answers.
   */
  function isWeakSearch(result: SearchResult, target: number, freshness: SearchOptions['freshness']): boolean {
    const sources = result.sources ?? []
    if (sources.length < Math.min(3, target)) return true
    // Some engines (SerpApi, Serping) omit snippets on individual results; only
    // a mostly snippet-less page is weak, or fallback would walk every engine.
    const snippetless = sources.filter((source) => !source.snippet?.trim()).length
    if (snippetless * 2 > sources.length) return true
    if (freshness) {
      const cutoff = Date.now() - FRESHNESS_MS[freshness]
      if (sources.every((source) => {
        const time = source.publishedAt ? Date.parse(source.publishedAt) : NaN
        return !Number.isNaN(time) && time < cutoff
      })) return true
    }
    return false
  }

  const searchCache = new TtlCache<{ content: string; sources: SearchResult['sources'] }>(SEARCH_CACHE_ENTRIES)
  const fetchCache = new TtlCache<{ content: string; truncated: boolean }>(FETCH_CACHE_ENTRIES)
  const cacheTtl = (current: Config) => Math.max(0, current.cacheMinutes ?? 10) * 60_000

  /** The per-search options every provider gets, from the live config. */
  function searchOptions(current: Config, maxResults: number | undefined): SearchOptions {
    const pick = (value: string | undefined, none: string) => (value && value !== none ? value : undefined)
    return {
      maxResults,
      region: pick(current.region, 'auto'),
      language: pick(current.language, 'auto'),
      freshness: pick(current.freshness, 'any') as SearchOptions['freshness'],
      excludeDomains: parseDomains(current.blockedDomains),
      searchDepth: current.tavilySearchDepth === 'advanced' ? 'advanced' : 'basic',
    }
  }

  // Register into the seam. dsh-web's register* returns a disposer; wiring it
  // as an effect means disabling or HMR-reloading this plugin removes its
  // providers instead of tripping WEB_DUPLICATE_PROVIDER on the next apply.
  // The seam reads `available()` at execution time, so every setting below is
  // honored live — no watch/re-sync wiring is needed.
  // Say so once at startup when the seam routes elsewhere — otherwise the
  // only symptom is that searches quietly hit some other backend (issue #9).
  // The card repeats this live, via the stats route.
  {
    const overrides = routeOverrides(ctx.web)
    if (overrides.length > 0) logger.warn(routeOverrideWarning(overrides))
  }

  ctx.effect(() => ctx.web?.registerSearchProvider({
    id: 'web-search-free',
    available: () => getActiveProviders('search').length > 0 || resolved().keylessParallelSearch === true,
    async search(request: any, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const current = resolved()
      const attempts = orderedAttempts('search')
      const parallelEnabled = current.keylessParallelSearch === true
      if (attempts.length === 0 && !parallelEnabled) {
        throw new Error('No web search providers configured. Please set at least one API key in config.')
      }
      const options = searchOptions(current, request.maxResults)
      const targetResults = typeof request.maxResults === 'number' && Number.isFinite(request.maxResults)
        ? Math.max(1, Math.floor(request.maxResults))
        : 10
      const blocked = options.excludeDomains ?? []
      const strategy = current.searchStrategy ?? 'fallback'
      const width = Math.min(4, Math.max(2, current.parallelEngines ?? 2))
      const preferred = parseDomains(current.preferredDomains)
      const snippetLength = current.snippetLength ?? 300

      // Everything that shapes the answer is in the key, so changing a
      // setting never serves a result produced under the old one. Engines go
      // in by configured order, not by `attempts`, whose order shifts as keys
      // are benched.
      const cacheKey = JSON.stringify([
        request.query, getActiveProviders('search').map((a) => a.provider.name),
        strategy, width, options, preferred, snippetLength, parallelEnabled,
      ])
      const cached = searchCache.get(cacheKey)
      if (cached) usage.cacheHit('search')
      if (cached) return { content: cached.content, sources: [...(cached.sources ?? [])], truncated: false }

      // A provider that supports the requested freshness can enforce it at the
      // source. AnySearch and Jina do not, so they move to the end of the
      // chain rather than out of it: they still answer when every
      // time-filtering engine fails, and the dated-result post-filter does
      // what it can with their results.
      const noFreshness = (a: Attempt) => a.provider.name === 'anysearch' || a.provider.name === 'jina'
      const searchAttempts = options.freshness
        ? [...attempts.filter((a) => !noFreshness(a)), ...attempts.filter(noFreshness)]
        : attempts

      const finalize = (result: SearchResult) => finalizeSearch(result, {
        query: request.query,
        freshness: options.freshness,
        blocked,
        preferred,
        snippetLength,
        maxResults: targetResults,
      })

      // Blocked domains are filtered per attempt, not after the fact: an
      // engine whose every hit was blocked has found nothing, and under
      // `fallback` that must hand over to the next engine.
      const attempt = async (provider: MyProvider, key: string, scoped: AbortSignal): Promise<SearchResult> => {
        const result = await provider.search(request.query, key, scoped, options)
        const found = result.sources ?? []
        const sources = found.filter((s) => !matchesDomain(s.url, blocked))
        // A direct answer with no links (SerpApi's answer box) is still an answer.
        const answerOnly = found.length === 0 && !!result.content?.trim()
        if (sources.length === 0 && !answerOnly) {
          throw new ProviderError(`${provider.name} search returned no results outside the blocked domains.`)
        }
        return { ...result, sources }
      }

      const weak = (result: SearchResult) => isWeakSearch(result, targetResults, options.freshness)
      const trail: string[] = []

      /**
       * Whether the user still consents to the keyless fallback — read again
       * because they may have switched it off while the engines were running.
       *
       * Nothing above this point knows about the switch: how the configured
       * chain is walked, and how much of each engine's quota that costs, is
       * the same whether Parallel is on or off.
       */
      const parallelAllowed = () => parallelEnabled && resolved().keylessParallelSearch === true

      /** And whether it may be asked right now, rather than cooling down. */
      const parallelReady = () => parallelAllowed() && benchedUntil(parallelSearchBenchKey) <= Date.now()

      const searchParallel = () =>
        runChain('search', [parallelSearchAttempt], signal, attempt, undefined, trail)

      let result: SearchResult
      let fromParallel = false
      try {
        result = searchAttempts.length > 0 && (strategy === 'race' || strategy === 'merge')
          ? await runParallel(strategy, width, searchAttempts, signal, attempt, weak, trail)
          : await runChain('search', searchAttempts, signal, attempt, weak, trail)
      } catch (err) {
        // Only an exhausted chain can send the query to Parallel.
        if (signal?.aborted) throw signal.reason ?? err
        if (!(err instanceof ChainFailure)) throw err
        if (!parallelAllowed()) throw err
        if (benchedUntil(parallelSearchBenchKey) > Date.now()) {
          throw new Error(`${err.message} Parallel search is cooling down.`)
        }
        result = await searchParallel()
        fromParallel = true
      }

      let finalized = finalize(result)
      // The chain answered, but post-processing (freshness, invalid URLs,
      // de-duplication) left nothing to hand over — which is the same dead end
      // as a chain that failed outright, only visible one step later.
      //
      // When the fallback the user asked for never got to run — Parallel is
      // cooling down, or it failed in a way it can recover from — the empty
      // answer says nothing about the query, only about this moment. Caching
      // it would hold that dead end under the `parallelEnabled: true` key for
      // `cacheMinutes`, long past the point where a retry would have worked.
      let cacheable = true
      if (!fromParallel && !finalized.content?.trim() && !finalized.sources?.length && parallelAllowed()) {
        if (!parallelReady()) {
          cacheable = false
        } else {
          try {
            finalized = finalize(await searchParallel())
          } catch (err) {
            if (signal?.aborted) throw signal.reason ?? err
            // Parallel is a bonus here, not a requirement: the empty answer the
            // configured chain produced stands, exactly as it would without it.
            cacheable = false
          }
        }
      }
      // The caller may have cancelled between the last attempt and this continuation.
      signal?.throwIfAborted()
      const answer = { content: finalized.content ?? '', sources: finalized.sources ?? [] }
      if (cacheable) searchCache.set(cacheKey, answer, cacheTtl(current))
      return { ...answer, sources: [...answer.sources], truncated: false }
    }
  }))

  /**
   * dsh's own local fetcher, when the composition registered it and it is
   * usable. The bundle patch pins `fetchProvider` to this plugin, so that
   * provider is never selected by the seam itself; this plugin hands URLs to
   * it instead. The seam offers no public lookup by id, so this reads its
   * registry — a plain `Map` field on `WebRuntime` — and treats anything else
   * as "not there", which only costs the fallback, never the plugin.
   */
  function dshFetchProvider(): { available(): boolean; fetch(request: any, signal?: AbortSignal): Promise<any> } | undefined {
    const registry = (ctx.web as any)?.fetchProviders
    const provider = registry instanceof Map ? registry.get(DSH_FETCH_PROVIDER_ID) : undefined
    if (!provider || typeof provider.fetch !== 'function') return undefined
    try {
      return provider.available?.() === false ? undefined : provider
    } catch {
      return undefined
    }
  }

  ctx.effect(() => ctx.web?.registerFetchProvider({
    id: 'web-search-free',
    // The single `enableFetch` switch, read at execution time: the tool itself
    // is mounted by the composition and stays registered, so "off" means the
    // seam answers WEB_PROVIDER_CONFIGURED_UNAVAILABLE — a structured error
    // naming this provider — rather than the tool vanishing from the model.
    available: () => {
      const current = resolved()
      if (current.enableFetch === false) return false
      if (current.fetchSource === 'dsh') return dshFetchProvider() !== undefined
      return getActiveProviders('fetch').length > 0 ||
        keylessFetchAttempt(current).length > 0 ||
        dshFetchProvider() !== undefined
    },
    async fetch(request: any, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const current = resolved()
      const local = dshFetchProvider()
      // Passed through untouched, so dsh's own WebError codes
      // (WEB_FETCH_TIMEOUT, WEB_REDIRECT_BLOCKED, …) reach the tool as-is.
      if (current.fetchSource === 'dsh') {
        if (!local) throw new Error(`dsh's local fetch provider "${DSH_FETCH_PROVIDER_ID}" is not registered in this composition.`)
        return local.fetch(request, signal)
      }
      const attempts = [...orderedAttempts('fetch'), ...keylessFetchAttempt(current)]
      if (attempts.length === 0) {
        if (local) return local.fetch(request, signal)
        throw new Error('No web fetch providers configured. Please set at least one API key in config.')
      }
      const weak = (r: { content: string }) => r.content.trim().length < MIN_FETCH_CHARS
      const hit = fetchCache.get(request.url)
      if (hit) usage.cacheHit('fetch')
      let result: { content: string; truncated: boolean }
      try {
        result = hit ?? await runChain(
          'fetch',
          attempts,
          signal,
          (provider, key, scoped) => provider.fetch(request.url, key, scoped),
          weak,
        )
      } catch (err: any) {
        if (!local || signal?.aborted) throw err
        logger.warn?.(`Every fetch engine failed; falling back to dsh's local fetch. ${String(err?.message)}`)
        try {
          return await local.fetch(request, signal)
        } catch (localErr: any) {
          throw new Error(`${String(err?.message).replace(/\.$/, '')}; dsh local fetch: ${String(localErr?.message)}`)
        }
      }
      signal?.throwIfAborted()
      // A weak result is the chain's last resort, not a good copy: leave it
      // out so the next fetch of this URL tries again. A hit is not stored
      // again either, or a page read often enough would never expire.
      if (!hit && !weak(result)) fetchCache.set(request.url, result, cacheTtl(current))
      // Propagate the provider-reported truncation instead of a hardcoded
      // false: the official `dsh-tool-web` seam ORs this with its own
      // `fetchMaxOutputChars` cap and any source-character cut, so the
      // provider's own cap (e.g. Exa's 10000-char text limit, Firecrawl's
      // truncation warning) must be reflected here to be honest.
      return {
        url: request.url,
        statusCode: 200,
        body: { kind: 'text', content: result.content },
        truncated: result.truncated,
      }
    }
  }))

  /**
   * The card's view of usage: one row per configured (engine, key), keys
   * masked, plus keyless fallbacks once used. Engines in
   * configured order, so the table reads like the call order above it.
   */
  function statsSnapshot() {
    const now = Date.now()
    const rows: unknown[] = []
    const seen = new Set<string>()
    const row = (provider: MyProvider, key: string) => {
      const id = `${provider.name}:${key}`
      if (seen.has(id)) return
      seen.add(id)
      const until = benchedUntil(id)
      rows.push({
        engine: provider.name,
        key: key ? maskKey(key) : null,
        ...usage.tallies(provider.name, key),
        benchedForMs: until > now ? until - now : 0,
      })
    }
    for (const { provider, keys } of getActiveProviders('search')) for (const key of keys) row(provider, key)
    if (usage.has('jina', '')) row(availableProviders.jina, '')
    if (usage.has(parallelProvider.name, '')) row(parallelProvider, '')
    return {
      since: usage.since,
      cacheHits: usage.cacheHits,
      rows,
      version: PLUGIN_VERSION,
      // Read live: the profile patch is volatile, so a fix shows on the next refresh.
      routeOverrides: routeOverrides(ctx.web),
    }
  }

  /**
   * Run one small search per key and report each outcome. Keys come from the
   * request (a key typed in the card but not saved yet) or, when none are
   * sent, from the stored config. Goes through `tryAttempt`, so a test also
   * benches a dead key and clears the bench of a revived one — and never
   * touches the cache.
   */
  async function testKeys(engine: string, requested: unknown) {
    const provider = availableProviders[engine]
    if (!provider) return jsonResponse(400, { error: `unknown engine ${JSON.stringify(engine)}` })
    const fromRequest = Array.isArray(requested)
      ? requested.filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean)
      : []
    const stored = getActiveProviders('search').find((a) => a.provider === provider)?.keys ?? []
    const keys = (fromRequest.length > 0 ? fromRequest : stored).slice(0, MAX_TEST_KEYS)
    if (keys.length === 0) return jsonResponse(400, { error: 'no keys to test' })

    const results = await Promise.all(keys.map(async (key) => {
      const started = Date.now()
      try {
        const result = await tryAttempt('search', { provider, key }, undefined, (p, k, sig) =>
          p.search(TEST_QUERY, k, sig, { maxResults: 3 }),
        )
        return { key: maskKey(key), ok: true, ms: Date.now() - started, results: result.sources?.length ?? 0 }
      } catch (err: any) {
        return { key: maskKey(key), ok: false, ms: Date.now() - started, error: describeError(err, key) }
      }
    }))
    return jsonResponse(200, { engine, results })
  }

  // The card's routes. Optional: a dsh without `connection.fetch` (older
  // than its exact-route registry) simply has no stats or key tests, and the
  // card hides both. Waited for in a child fiber, never in the top-level
  // `inject` — a missing service there would keep this entry pending forever
  // and fail the whole web boot (see the README's implementation notes).
  ctx.inject(['connection'], (cctx) => {
    const register = cctx.connection?.fetch?.register
    if (typeof register !== 'function') return
    cctx.effect(() => cctx.connection.fetch.register({
      path: STATS_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => jsonResponse(200, statsSnapshot()),
    }), 'web-search-free: stats route')
    cctx.effect(() => cctx.connection.fetch.register({
      path: TEST_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        let body: any
        try {
          body = await request.json()
        } catch {
          return jsonResponse(400, { error: 'expected a JSON body' })
        }
        return testKeys(String(body?.engine ?? ''), body?.keys)
      },
    }), 'web-search-free: key test route')
    // Asked from the Host rather than the browser, so the card itself still
    // sends no request beyond dsh's own origin. Only on demand — a click.
    cctx.effect(() => cctx.connection.fetch.register({
      path: UPDATE_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const res = await fetch(REGISTRY_LATEST_URL, { signal: AbortSignal.timeout(8_000) })
          if (!res.ok) throw new Error(`npm registry: ${res.status} ${res.statusText}`)
          const latest = String((await res.json())?.version ?? '')
          return jsonResponse(200, { current: PLUGIN_VERSION, latest, updateAvailable: isNewer(latest, PLUGIN_VERSION) })
        } catch (err: any) {
          return jsonResponse(502, { error: String(err?.message ?? err) })
        }
      },
    }), 'web-search-free: update check route')
  })
}

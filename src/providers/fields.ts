/**
 * A provider failure carrying the HTTP status when there was one. The fallback
 * loop reads `status` to decide how long to bench the key: an auth or quota
 * failure will keep failing for a while, a network blip or 5xx will not.
 */
export class ProviderError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'ProviderError';
  }
}

/**
 * The engine answered, but could not read this one URL (target site down, login
 * wall, render timeout). Says nothing about the key, so it never benches it —
 * whatever words or status the engine relays from the target site.
 */
export class PageError extends ProviderError {}

/** `Retry-After` as a delay in ms, from either its seconds or its date form. */
export function retryAfterMs(res: Response): number | undefined {
  const header = res.headers.get('retry-after')?.trim();
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** Longest excerpt of an API's own error text that goes into a message. */
const ERROR_DETAIL_CHARS = 200;

/** The API's own explanation from an error body, under the names the engines use for it. */
async function errorDetail(res: Response): Promise<string | undefined> {
  let body: any;
  try {
    body = JSON.parse(await res.text());
  } catch {
    // Unreadable or not JSON (an HTML error page): the status line is enough.
    return undefined;
  }
  const candidates = [
    body?.message, body?.error?.message, body?.detail?.error, body?.error?.detail,
    body?.error, body?.detail, body?.error_msg, body?.readableMessage,
  ];
  return toSnippet(candidates.find((c) => typeof c === 'string' && c.trim() !== ''), ERROR_DETAIL_CHARS);
}

/**
 * Throw a {@link ProviderError} for a non-2xx response, labelled with the
 * operation and carrying the API's own reason and `Retry-After` when given.
 */
export async function assertOk(res: Response, label: string): Promise<void> {
  if (res.ok) return;
  const status = [res.status, res.statusText].filter(Boolean).join(' ');
  const detail = await errorDetail(res);
  throw new ProviderError(`${label} failed: ${status}${detail ? `: ${detail}` : ''}`, res.status, retryAfterMs(res));
}

/**
 * Clamp the seam's `maxResults` to what a provider's count parameter accepts.
 * Returns `undefined` when the seam set no bound, so the caller can omit the
 * parameter and keep the provider's own default.
 */
export function clampCount(maxResults: number | undefined, max: number): number | undefined {
  if (typeof maxResults !== 'number' || !Number.isFinite(maxResults) || maxResults <= 0) return undefined;
  return Math.min(Math.floor(maxResults), max);
}

type Freshness = 'day' | 'week' | 'month' | 'year';

/** Window length per freshness setting, for engines that take a start date or minutes. */
const FRESHNESS_DAYS: Record<Freshness, number> = { day: 1, week: 7, month: 31, year: 365 };

/** ISO-8601 instant `freshness` reaches back to, or `undefined` for no limit. */
export function freshnessSince(freshness: Freshness | undefined, now = Date.now()): string | undefined {
  return freshness ? new Date(now - FRESHNESS_DAYS[freshness] * 86_400_000).toISOString() : undefined;
}

/** The same window in minutes (TinyFish's `recency_minutes`). */
export function freshnessMinutes(freshness: Freshness | undefined): number | undefined {
  return freshness ? FRESHNESS_DAYS[freshness] * 24 * 60 : undefined;
}

/** Google's `tbs` recency filter, as SerpApi, Serping API and Firecrawl pass it through. */
export function googleTbs(freshness: Freshness | undefined): string | undefined {
  return freshness ? `qdr:${freshness[0]}` : undefined;
}

/**
 * Google's `gl`: lower-case ISO 3166 alpha-2, except the United Kingdom,
 * which Google spells `uk`.
 */
export function googleCountry(region: string | undefined): string | undefined {
  if (!region) return undefined;
  return region === 'GB' ? 'uk' : region.toLowerCase();
}

/** Google's `hl`: Chinese keeps its script region (`zh-cn` / `zh-tw`), the rest are bare codes. */
export function googleLanguage(language: string | undefined): string | undefined {
  return language?.toLowerCase();
}

/**
 * Whether a response is the API rejecting a parameter value — the cue for an
 * engine whose locale mapping is not fully documented to retry once without
 * it, rather than fail every search for users who set a region or language.
 */
export function isParamRejection(res: Response): boolean {
  return res.status === 400 || res.status === 422;
}

/**
 * Upper bound for a provider-side snippet: the top of the user's
 * `snippetLength` range. The Host half trims every source again to the
 * configured length, so providers only need to keep within this.
 */
export const SNIPPET_MAX_CHARS = 1000;

/**
 * Trim a provider-supplied content blob down to a snippet suitable for the
 * `sources[]` list. The official `web_search` renderer appends every snippet
 * after its source URL verbatim, so a provider that hands back full page text
 * (Exa's `text`, Firecrawl's `markdown`, Jina's `content`) would put whole
 * pages into the model's context for a single search. A short excerpt is
 * enough for the model to pick a result and `web_fetch` it.
 */
export function toSnippet(content: unknown, max = SNIPPET_MAX_CHARS): string | undefined {
  if (typeof content !== 'string' || content.length === 0) return undefined;
  const text = content.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return undefined;
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * Pick the first parseable date from a provider's candidate fields and
 * normalize it to ISO-8601. Every backend names it differently and most omit
 * it for results whose date they could not determine, so a miss is normal.
 */
export function toPublishedAt(...values: unknown[]): string | undefined {
  for (const value of values) {
    const parsed = parsePublishedAt(value)
    if (parsed) return parsed
  }
  return undefined;
}

/**
 * Normalize the date shapes search APIs actually return: epoch seconds/millis,
 * ISO timestamps (including Baidu's space-separated form) and display strings
 * such as "5 days ago" or "May 2, 2022". An unparseable value is omitted so a
 * relative or invalid string cannot silently break freshness filtering.
 */
export function parsePublishedAt(value: unknown, now = Date.now()): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Epoch seconds have 10 digits today; milliseconds have 13. Scale smaller
    // values conservatively so neither unit renders as a date in 1970.
    const ms = Math.abs(value) < 1e12 ? value * 1000 : value
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
  }
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined

  // Relative display dates are common in Google/Baidu SERPs. Match the number
  // and unit separately so "2 weeks ago" and "a day ago" behave identically.
  const relative = text.match(/^(\d+|a|an)\s*(second|minute|hour|day|week|month|year)s?\s+ago$/i)
  if (relative) {
    const amount = /^[a-z]/i.test(relative[1]) ? 1 : Number(relative[1])
    const unitMs: Record<string, number> = {
      second: 1000,
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
      week: 7 * 86_400_000,
      month: 31 * 86_400_000,
      year: 365 * 86_400_000,
    }
    return new Date(now - amount * unitMs[relative[2].toLowerCase()]).toISOString()
  }

  // Chinese SERPs (Baidu, Google with hl=zh) use "3天前", "5 小时前", "昨天".
  const zhRelative = text.match(/^(\d+)\s*(秒|分钟|小时|天|周|个月|月|年)前$/)
  if (zhRelative) {
    const unitMs: Record<string, number> = {
      秒: 1000, 分钟: 60_000, 小时: 3_600_000, 天: 86_400_000, 周: 7 * 86_400_000,
      个月: 31 * 86_400_000, 月: 31 * 86_400_000, 年: 365 * 86_400_000,
    }
    return new Date(now - Number(zhRelative[1]) * unitMs[zhRelative[2]]).toISOString()
  }
  const dayWords: Record<string, number> = { '刚刚': 0, 'just now': 0, '今天': 0, today: 0, '昨天': 1, yesterday: 1, '前天': 2 }
  const days = dayWords[text.toLowerCase()]
  if (days !== undefined) return new Date(now - days * 86_400_000).toISOString()

  // "2025-04-27 18:02:00" is not accepted by every JS runtime as ISO. A bare
  // YYYY-MM-DD is deliberately treated as UTC rather than local midnight.
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(text)
    ? `${text}T00:00:00.000Z`
    : text.replace(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/, '$1T$2Z')
  const date = new Date(normalized)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

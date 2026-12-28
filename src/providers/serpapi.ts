import { WebSearchProvider, SearchResult, FetchResult, SearchOptions } from '../types.js';
import { ProviderError, assertOk, googleCountry, googleLanguage, googleTbs, toPublishedAt } from './fields.js';

export const serpapiProvider: WebSearchProvider = {
  name: 'serpapi',
  // SerpApi is a SERP scraper only; it has no URL extract/reader endpoint, so
  // it must stay out of the fetch fallback chain. `fetch` is kept for
  // interface completeness and throws if ever reached directly.
  supportsFetch: false,

  /**
   * SerpApi authenticates with `?api_key=` — their docs are explicit that the
   * key "should not be in HTTP headers, form data, or anywhere else." So no
   * `Authorization` header here.
   *
   * Results live under `organic_results[]`, and the URL field is `link` — not
   * `url` as every other provider uses. `snippet` is genuinely optional, and
   * `date` (when present) is a display string like "5 days ago" rather than
   * ISO-8601; `toPublishedAt` normalizes it to an ISO timestamp so freshness
   * filtering and cross-engine date comparisons work consistently.
   */
  async search(query: string, apiKey: string, signal?: AbortSignal, options?: SearchOptions): Promise<SearchResult> {
    const url = new URL('https://serpapi.com/search');
    url.searchParams.set('engine', 'google');
    url.searchParams.set('q', query);
    url.searchParams.set('api_key', apiKey);
    // Google's own parameters, passed through by SerpApi. No result count:
    // Google dropped `num`, so the seam's cap is applied after the fact.
    const gl = googleCountry(options?.region);
    const hl = googleLanguage(options?.language);
    const tbs = googleTbs(options?.freshness);
    if (gl) url.searchParams.set('gl', gl);
    if (hl) url.searchParams.set('hl', hl);
    if (tbs) url.searchParams.set('tbs', tbs);
    // `num` is unreliable now (Google removed &num=100 support and SerpApi's
    // own Light Fast workaround was capped), so it is not set. The default page
    // size is what Google returns, which is enough for a search.
    const res = await fetch(url, { method: 'GET', signal });
    await assertOk(res, 'SerpApi search');
    const data = await res.json();
    // A top-level `error` string can appear even on 200; SerpApi's async path
    // also reports status through `search_metadata.status`.
    if (typeof data?.error === 'string' && data.error.length > 0) {
      throw new ProviderError(`SerpApi search failed: ${data.error}`);
    }
    const entries: any[] = Array.isArray(data?.organic_results) ? data.organic_results : [];
    if (entries.length === 0 && !data?.answer_box) throw new ProviderError('SerpApi search returned no results.');

    const sources = entries
      .map((r: any) => {
        const link = typeof r?.link === 'string' ? r.link : '';
        if (!link) return undefined;
        return {
          url: link,
          title: typeof r?.title === 'string' && r.title.length > 0 ? r.title : link,
          snippet: typeof r?.snippet === 'string' && r.snippet.length > 0 ? r.snippet : undefined,
          // A display string ("May 2, 2022", "5 days ago"), normalized to
          // ISO-8601. Often absent — a miss is normal.
          publishedAt: toPublishedAt(r?.date),
        };
      })
      .filter((s): s is NonNullable<typeof s> => s !== undefined);

    if (sources.length === 0 && !data?.answer_box) throw new ProviderError('SerpApi search returned no parsable results.');
    // SerpApi's fields are snake_case (`answer_box`), unlike Serping's `answerBox`.
    const answerBox = data?.answer_box;
    const content =
      typeof answerBox?.answer === 'string' ? answerBox.answer
      : typeof answerBox?.snippet === 'string' ? answerBox.snippet
      : typeof answerBox?.description === 'string' ? answerBox.description
      : '';
    return { content, sources };
  },

  async fetch(url: string, apiKey: string, signal?: AbortSignal): Promise<FetchResult> {
    // Unreachable in the fetch chain because supportsFetch is false; kept for
    // interface completeness and direct callers.
    throw new Error('SerpApi does not support direct URL fetching/extracting.');
  },
};

import type { WebSearchProvider } from '../types.js';
import { ProviderError, toPublishedAt, toSnippet } from './fields.js';

const ENDPOINT = 'https://mcp.parallel.ai/mcp?tools=web_search';
const USER_AGENT = 'dsh-web-search-free (+https://github.com/MochiNek0/dsh-web-search-free)';
const CALL_ID = 1;

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function searchResponse(text: string, eventStream: boolean) {
  if (!eventStream) return parseJson(text);
  // SSE may deliver notifications before the reply, and use several data
  // lines for a single message.
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    const message = parseJson(data);
    if (message?.id === CALL_ID) return message;
  }
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** Keyless search only. This provider is called after the configured chain. */
export const parallelProvider: WebSearchProvider = {
  name: 'parallel',
  supportsFetch: false,

  async search(query, _apiKey, signal) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: CALL_ID,
        method: 'tools/call',
        params: {
          name: 'web_search',
          arguments: {
            objective: 'Find web sources that directly address the search query.',
            search_queries: [query],
          },
        },
      }),
      redirect: 'error',
      signal,
    });
    if (!res.ok) {
      // A broken response stream must not hide the status or Retry-After.
      void res.body?.cancel().catch(() => {});
      throw new ProviderError(`Parallel search failed: HTTP ${res.status}`, res.status, retryAfterMs(res));
    }

    // The attempt's signal remains active through the body read.
    const rpc = searchResponse(await res.text(), res.headers.get('content-type')?.includes('text/event-stream') === true);
    if (rpc?.id !== CALL_ID || (!rpc.error && !rpc.result)) {
      throw new ProviderError('Parallel search returned an invalid MCP response.');
    }
    const blocks: unknown[] = Array.isArray(rpc.result?.content) ? rpc.result.content : [];
    const texts = blocks.flatMap((block: any): string[] =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []);
    if (rpc.error || rpc.result?.isError) {
      const rateLimited = rpc.error?.code === 429 ||
        [rpc.error?.message, ...texts].some((message) =>
          typeof message === 'string' && /\b(429|rate[_ -]?limit(?:ed)?|too many requests|quota)\b/i.test(message));
      // Tool errors can echo the query. Keep it out of logs and usage stats.
      if (rateLimited) throw new ProviderError('Parallel search rate limited.', 429, retryAfterMs(res));
      throw new ProviderError('Parallel search MCP tool call failed.');
    }

    const structured = rpc.result.structuredContent;
    const entries: unknown[] = Array.isArray(structured?.results) ? structured.results
      : texts.map(parseJson).find((data) => Array.isArray(data?.results))?.results ?? [];
    const sources = entries.flatMap((entry: any) => {
      const url = typeof entry?.url === 'string' ? entry.url.trim() : '';
      if (!url) return [];
      const excerpts: unknown[] = Array.isArray(entry.excerpts) ? entry.excerpts : [];
      return [{
        url,
        title: typeof entry.title === 'string' ? entry.title : url,
        snippet: excerpts.map((excerpt) => toSnippet(excerpt)).find(Boolean),
        publishedAt: toPublishedAt(entry.publish_date),
      }];
    });
    if (sources.length === 0) throw new ProviderError('Parallel search returned no parsable results.');
    return { sources };
  },

  async fetch() {
    throw new ProviderError('Parallel supports search only.');
  },
};

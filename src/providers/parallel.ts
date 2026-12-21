import type { WebSearchProvider } from '../types.js';
import { ProviderError, toPublishedAt, toSnippet } from './fields.js';

const ENDPOINT = 'https://mcp.parallel.ai/mcp?tools=web_search';
const USER_AGENT = 'dsh-web-search-free (+https://github.com/MochiNek0/dsh-web-search-free)';

/**
 * The MCP revision this client speaks. It goes into `initialize`'s params and
 * into the `MCP-Protocol-Version` header the Streamable HTTP transport wants
 * on every request; a server that negotiates a different revision has its
 * answer echoed back instead, so talking to an older deployment still works.
 */
const PROTOCOL_VERSION = '2025-06-18';

/** Who we say we are in the handshake. The version is this client's, not the plugin's. */
const CLIENT_INFO = { name: 'dsh-web-search-free', version: '1.0.0' } as const;

const INIT_ID = 0;
const CALL_ID = 1;

function parseJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The JSON-RPC reply to request `id`, from a plain JSON or an SSE body. */
function rpcResponse(text: string, eventStream: boolean, id: number) {
  if (!eventStream) return parseJson(text);
  // SSE may deliver notifications before the reply, and use several data
  // lines for a single message.
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const data = frame.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    const message = parseJson(data);
    if (message?.id === id) return message;
  }
}

function isEventStream(response: Response): boolean {
  return response.headers.get('content-type')?.includes('text/event-stream') === true;
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after')?.trim();
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

/** A body nobody is going to read; dropping it must not hide the status. */
function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

/** What an opened MCP session makes every later request carry. */
interface Session {
  /** The revision the server negotiated, for the `MCP-Protocol-Version` header. */
  protocolVersion: string;
  /** `Mcp-Session-Id`, absent when the server answers statelessly. */
  id?: string;
}

/**
 * The session reused across searches, so a search costs one round trip rather
 * than three. `mcp.parallel.ai` currently answers statelessly, in which case
 * this only remembers the negotiated revision.
 *
 * Two first searches at once each open one and the last wins; that is a
 * duplicate handshake, not a leak, and the loser's session is never used
 * again. A failed handshake leaves it unset, so the next search retries.
 */
let session: Session | undefined;

/** Forget the cached session, so the next search opens a fresh one. For tests. */
export function resetParallelSession(): void {
  session = undefined;
}

function post(body: unknown, active: Session | undefined, signal: AbortSignal | undefined): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'MCP-Protocol-Version': active?.protocolVersion ?? PROTOCOL_VERSION,
    'User-Agent': USER_AGENT,
  };
  if (active?.id) headers['Mcp-Session-Id'] = active.id;
  return fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal });
}

/**
 * The Streamable HTTP handshake: `initialize`, then the
 * `notifications/initialized` the spec requires before any other request.
 * A server that hands out a session id does so on the `initialize` response.
 */
async function openSession(signal: AbortSignal | undefined): Promise<Session> {
  const res = await post({
    jsonrpc: '2.0',
    id: INIT_ID,
    method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  }, undefined, signal);
  if (!res.ok) {
    discard(res);
    throw new ProviderError(`Parallel initialize failed: HTTP ${res.status}`, res.status, retryAfterMs(res));
  }
  const rpc = rpcResponse(await res.text(), isEventStream(res), INIT_ID);
  if (rpc?.error || !rpc?.result) {
    throw new ProviderError('Parallel MCP initialize returned an invalid response.');
  }
  const negotiated = rpc.result.protocolVersion;
  const opened: Session = {
    protocolVersion: typeof negotiated === 'string' && negotiated ? negotiated : PROTOCOL_VERSION,
    id: res.headers.get('mcp-session-id')?.trim() || undefined,
  };
  // A rejected notification means the session was never opened, so it must
  // not be cached nor carry a tool call: the server would answer a handshake
  // it never completed. Its status and Retry-After bench Parallel like any
  // other handshake failure.
  const notifRes = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, opened, signal);
  discard(notifRes);
  if (!notifRes.ok) {
    throw new ProviderError(
      `Parallel notifications/initialized failed: HTTP ${notifRes.status}`,
      notifRes.status,
      retryAfterMs(notifRes),
    );
  }
  return opened;
}

/** Keyless search only. This provider is called after the configured chain. */
export const parallelProvider: WebSearchProvider = {
  name: 'parallel',
  supportsFetch: false,

  async search(query, _apiKey, signal) {
    const call = {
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
    };
    let active = session;
    if (!active) session = active = await openSession(signal);
    let res = await post(call, active, signal);
    // 404 to a request carrying a session id is how the spec spells "that
    // session is gone". Open a new one and retry once, rather than failing a
    // search over an expired handshake.
    if (res.status === 404 && active.id) {
      discard(res);
      session = active = await openSession(signal);
      res = await post(call, active, signal);
    }
    if (!res.ok) {
      // A broken response stream must not hide the status or Retry-After.
      discard(res);
      throw new ProviderError(`Parallel search failed: HTTP ${res.status}`, res.status, retryAfterMs(res));
    }

    // The attempt's signal remains active through the body read.
    const rpc = rpcResponse(await res.text(), isEventStream(res), CALL_ID);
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

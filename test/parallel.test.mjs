import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../dist/index.js'
import { tavilyProvider } from '../dist/providers/tavily.js'
import { resetParallelSession } from '../dist/providers/parallel.js'

const parallelHost = 'mcp.parallel.ai'
const tavilyHost = 'api.tavily.com'
const exaHost = 'api.exa.ai'
const query = 'Node.js URL documentation'
const strategies = ['fallback', 'race', 'merge']
const userAgent = 'dsh-web-search-free (+https://github.com/MochiNek0/dsh-web-search-free)'
const protocolVersion = '2025-06-18'
const sessionId = 'test-session'

function register(config, warnings = []) {
  let search
  apply({
    logger: () => ({ warn(message) { warnings.push(String(message)) } }),
    inject() {},
    effect(run) { run() },
    web: {
      searchProviderId: 'web-search-free',
      fetchProviderId: 'web-search-free',
      registerSearchProvider(provider) { search = provider },
      registerFetchProvider() {},
    },
  }, { cacheMinutes: 0, ...config })
  return search
}

/** An `initialize` reply in the SSE shape the real server answers with. */
function initResponse({ session = sessionId, version = protocolVersion } = {}) {
  const headers = { 'Content-Type': 'text/event-stream' }
  if (session) headers['Mcp-Session-Id'] = session
  const message = { jsonrpc: '2.0', id: 0, result: { protocolVersion: version, capabilities: {} } }
  return new Response(`event: message\r\ndata: ${JSON.stringify(message)}\r\n\r\n`, { headers })
}

/**
 * Swap in a fetch stub for one test, starting from a closed MCP session.
 *
 * The handshake is answered here and left out of the recorded hosts, so a test
 * about search behaviour sees only the `tools/call` requests. Tests about the
 * handshake itself pass `handshake: false` and answer everything themselves.
 */
function mockFetch(t, respond, { handshake = true } = {}) {
  const original = globalThis.fetch
  const hosts = []
  resetParallelSession()
  t.after(() => {
    globalThis.fetch = original
    resetParallelSession()
  })
  globalThis.fetch = async (url, init) => {
    const host = new URL(url).hostname
    if (handshake && host === parallelHost) {
      const { method } = JSON.parse(init.body)
      if (method === 'initialize') return initResponse()
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
    }
    hosts.push(host)
    return respond(host, init, url)
  }
  return hosts
}

function hits(domain, count = 3) {
  return Array.from({ length: count }, (_, index) => ({
    title: `Result ${index}`,
    url: `https://${domain}/${index}`,
    content: 'Node.js URL documentation',
  }))
}

function mcpResponse(results) {
  return Response.json({ jsonrpc: '2.0', id: 1, result: {
    structuredContent: { results },
  } })
}

test('Parallel is unavailable by default and disabled on primary failure', async (t) => {
  const hosts = mockFetch(t, () => new Response(null, { status: 503 }))
  assert.equal(register({}).available(), false)
  assert.equal(register({ keylessParallelSearch: false }).available(), false)
  const search = register({ tavilyApiKey: 'test-key' })
  await assert.rejects(search.search({ query }), /tavily.*503/)
  assert.deepEqual(hosts, [tavilyHost])
})

for (const searchStrategy of strategies) {
  test(`${searchStrategy}: waits for configured engines before sending to Parallel`, async (t) => {
    let failPrimary
    const primary = new Promise((resolve) => { failPrimary = resolve })
    const hosts = mockFetch(t, (host, init, url) => {
      if (host === tavilyHost) return primary
      assert.equal(host, parallelHost)
      assert.equal(url, 'https://mcp.parallel.ai/mcp?tools=web_search')
      assert.equal(init.method, 'POST')
      assert.equal(init.redirect, 'error')
      assert.deepEqual(init.headers, {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersion,
        'Mcp-Session-Id': sessionId,
        'User-Agent': userAgent,
      })
      assert.deepEqual(JSON.parse(init.body), {
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: {
          name: 'web_search',
          arguments: {
            objective: 'Find web sources that directly address the search query.',
            search_queries: [query],
          },
        },
      })
      return mcpResponse([
        { url: 'https://blocked.example/0', title: 'Blocked' },
        { url: 'https://old.example/0', title: 'Old', publish_date: '2000-01-01' },
        { url: 'https://nodejs.org/api/url.html', title: 'URL | Node.js', excerpts: ['   ', 'Node.js URL\n documentation'] },
      ])
    })
    const search = register({
      tavilyApiKey: 'test-key', searchStrategy, keylessParallelSearch: true,
      blockedDomains: 'blocked.example', freshness: 'day', region: 'CN',
    })
    const result = search.search({ query, maxResults: 1 })
    assert.deepEqual(hosts, [tavilyHost])
    failPrimary(new Response(null, { status: 503 }))
    assert.deepEqual((await result).sources.map(({ url, snippet }) => ({ url, snippet })), [
      { url: 'https://nodejs.org/api/url.html', snippet: 'Node.js URL documentation' },
    ])
    assert.deepEqual(hosts, [tavilyHost, parallelHost])
  })

  test(`${searchStrategy}: strong and weak usable results both suppress Parallel`, async (t) => {
    let count = 3
    const hosts = mockFetch(t, (host, init) => {
      assert.ok(!new Headers(init.headers).has('User-Agent'))
      if (host === tavilyHost) return Response.json({ results: hits('primary.example', count) })
      assert.equal(host, exaHost)
      return new Response(null, { status: 503 })
    })
    const search = register({
      tavilyApiKey: 'tavily-test', exaApiKey: 'exa-test', providerOrder: ['tavily', 'exa'],
      searchStrategy, keylessParallelSearch: true,
    })
    assert.equal((await search.search({ query })).sources.length, 3)
    count = 1
    assert.equal((await search.search({ query })).sources.length, 1)
    assert.ok(hosts.includes(exaHost))
    assert.ok(!hosts.includes(parallelHost))
  })
}

test('unusable results give the rest of the configured chain a chance in merge mode', async (t) => {
  const hosts = mockFetch(t, (host, init) => {
    if (host === tavilyHost) {
      const key = init.headers.Authorization.replace('Bearer ', '')
      return Response.json({ results: key === 'second'
        ? hits('primary.example')
        : hits('invalid.example').map((source) => ({ ...source, url: source.url.replace('https:', 'ftp:') })) })
    }
    assert.equal(host, exaHost)
    return new Response(null, { status: 503 })
  })
  const search = register({
    tavilyApiKey: 'first\nsecond', exaApiKey: 'exa-test', providerOrder: ['tavily', 'exa'],
    searchStrategy: 'merge', keylessParallelSearch: true,
  })
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(hosts, [tavilyHost, exaHost, tavilyHost])
})

// The two halves of one promise: enabling Parallel must not change how the
// configured chain is walked, only what happens once it has finished.
const postFilterChain = (host) => {
  if (host === tavilyHost) {
    return Response.json({ results: hits('invalid.example').map((source) => ({ ...source, url: source.url.replace('https:', 'ftp:') })) })
  }
  assert.equal(host, parallelHost)
  return mcpResponse(hits('parallel.example'))
}

test('an answer emptied by post-filtering reaches Parallel without re-running the chain', async (t) => {
  const hosts = mockFetch(t, postFilterChain)
  const search = register({
    tavilyApiKey: 'tavily-test', exaApiKey: 'exa-test', providerOrder: ['tavily', 'exa'],
    keylessParallelSearch: true,
  })
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(hosts, [tavilyHost, parallelHost])
})

test('the same chain costs the same engines with Parallel off, and answers empty', async (t) => {
  const hosts = mockFetch(t, postFilterChain)
  const search = register({
    tavilyApiKey: 'tavily-test', exaApiKey: 'exa-test', providerOrder: ['tavily', 'exa'],
  })
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual(hosts, [tavilyHost])
})

/** Hits whose every URL is dropped by post-filtering, emptying the answer. */
const unusableHits = () =>
  hits('invalid.example').map((source) => ({ ...source, url: source.url.replace('https:', 'ftp:') }))

test('an empty post-filtered answer is still cached when Parallel is off', async (t) => {
  const hosts = mockFetch(t, () => Response.json({ results: unusableHits() }))
  const search = register({ tavilyApiKey: 'tavily-test', cacheMinutes: 10 })
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual(hosts, [tavilyHost])
})

test('an empty post-filtered answer is not cached while Parallel is cooling down', async (t) => {
  let parallelCalls = 0
  const hosts = mockFetch(t, (host) => {
    if (host === tavilyHost) return Response.json({ results: unusableHits() })
    parallelCalls += 1
    return new Response(null, { status: 429, headers: { 'Retry-After': '600' } })
  })
  const search = register({ tavilyApiKey: 'tavily-test', cacheMinutes: 10, keylessParallelSearch: true })
  // Bench Parallel on an unrelated query, so the query under test is only
  // ever answered with the cooldown already running.
  assert.deepEqual((await search.search({ query: 'warm-up' })).sources, [])
  hosts.length = 0
  assert.deepEqual((await search.search({ query })).sources, [])
  // A cached empty answer would have skipped the chain here, and gone on
  // skipping it for `cacheMinutes` — well past the end of the cooldown.
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual(hosts, [tavilyHost, tavilyHost])
  assert.equal(parallelCalls, 1)
})

test('an empty post-filtered answer is not cached when the Parallel fallback fails', async (t) => {
  const hosts = mockFetch(t, (host) => host === tavilyHost
    ? Response.json({ results: unusableHits() })
    : new Response(null, { status: 503 }))
  const search = register({ tavilyApiKey: 'tavily-test', cacheMinutes: 10, keylessParallelSearch: true })
  assert.deepEqual((await search.search({ query })).sources, [])
  // A 503 benches nothing, so the retry is worth making at once.
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual(hosts, [tavilyHost, parallelHost, tavilyHost, parallelHost])
})

test('an answer Parallel itself empties is cached like any other answer', async (t) => {
  const hosts = mockFetch(t, (host) => host === tavilyHost
    ? Response.json({ results: unusableHits() })
    : mcpResponse(unusableHits()))
  const search = register({ tavilyApiKey: 'tavily-test', cacheMinutes: 10, keylessParallelSearch: true })
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual((await search.search({ query })).sources, [])
  assert.deepEqual(hosts, [tavilyHost, parallelHost])
})

test('Parallel opens an MCP session before the tool call and reuses it', async (t) => {
  const seen = []
  mockFetch(t, (host, init) => {
    const message = JSON.parse(init.body)
    seen.push({ method: message.method, headers: init.headers })
    assert.equal(init.redirect, 'error')
    if (message.method === 'initialize') {
      assert.equal(message.id, 0)
      assert.deepEqual(message.params, {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: 'dsh-web-search-free', version: '1.0.0' },
      })
      return initResponse()
    }
    if (message.method === 'notifications/initialized') {
      assert.equal(message.id, undefined)
      return new Response(null, { status: 202 })
    }
    return mcpResponse(hits('parallel.example'))
  }, { handshake: false })
  const search = register({ keylessParallelSearch: true })
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.equal((await search.search({ query: 'another query' })).sources.length, 3)
  assert.deepEqual(seen.map((r) => r.method), [
    'initialize', 'notifications/initialized', 'tools/call', 'tools/call',
  ])
  // The handshake itself carries no session, everything after it does, and
  // the custom User-Agent is on all of them.
  assert.equal(seen[0].headers['Mcp-Session-Id'], undefined)
  for (const { headers } of seen) {
    assert.equal(headers['MCP-Protocol-Version'], protocolVersion)
    assert.equal(headers['User-Agent'], userAgent)
  }
  for (const { headers } of seen.slice(1)) assert.equal(headers['Mcp-Session-Id'], sessionId)
})

test('a stateless server gets no session header, and its negotiated version back', async (t) => {
  const seen = []
  mockFetch(t, (host, init) => {
    const message = JSON.parse(init.body)
    seen.push({ method: message.method, headers: init.headers })
    if (message.method === 'initialize') return initResponse({ session: null, version: '2025-03-26' })
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    return mcpResponse(hits('parallel.example'))
  }, { handshake: false })
  const search = register({ keylessParallelSearch: true })
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(seen.map((r) => r.method), ['initialize', 'notifications/initialized', 'tools/call'])
  for (const { headers } of seen) assert.ok(!('Mcp-Session-Id' in headers))
  assert.equal(seen[0].headers['MCP-Protocol-Version'], protocolVersion)
  assert.equal(seen[2].headers['MCP-Protocol-Version'], '2025-03-26')
})

test('an expired session is reopened once and the tool call retried', async (t) => {
  const seen = []
  let sessions = 0
  mockFetch(t, (host, init) => {
    const message = JSON.parse(init.body)
    seen.push({ method: message.method, session: init.headers['Mcp-Session-Id'] })
    if (message.method === 'initialize') return initResponse({ session: `session-${++sessions}` })
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    return init.headers['Mcp-Session-Id'] === 'session-1'
      ? new Response(null, { status: 404 })
      : mcpResponse(hits('parallel.example'))
  }, { handshake: false })
  const search = register({ keylessParallelSearch: true })
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(seen.map((r) => r.method), [
    'initialize', 'notifications/initialized', 'tools/call',
    'initialize', 'notifications/initialized', 'tools/call',
  ])
  assert.equal(seen[5].session, 'session-2')
})

test('a 404 without a session id is reported rather than reopened', async (t) => {
  const methods = []
  mockFetch(t, (host, init) => {
    const message = JSON.parse(init.body)
    methods.push(message.method)
    if (message.method === 'initialize') return initResponse({ session: null })
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
    return new Response(null, { status: 404 })
  }, { handshake: false })
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /HTTP 404/)
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/call'])
})

test('a rate-limited handshake fails the search and benches Parallel', async (t) => {
  const hosts = mockFetch(
    t,
    () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } }),
    { handshake: false },
  )
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /Parallel initialize failed: HTTP 429/)
  await assert.rejects(search.search({ query }), /cooling down/)
  assert.deepEqual(hosts, [parallelHost])
})

test('a rejected notifications/initialized fails the handshake and keeps no session', async (t) => {
  const original = Date.now
  t.after(() => { Date.now = original })
  let now = Date.parse('2026-12-21T20:00:00Z')
  Date.now = () => now
  const methods = []
  let notifications = 0
  mockFetch(t, (host, init) => {
    const message = JSON.parse(init.body)
    methods.push(message.method)
    if (message.method === 'initialize') return initResponse()
    if (message.method === 'notifications/initialized') {
      return ++notifications === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': '15' } })
        : new Response(null, { status: 202 })
    }
    return mcpResponse(hits('parallel.example'))
  }, { handshake: false })
  const warnings = []
  const search = register({ keylessParallelSearch: true }, warnings)

  // The tool call never runs on a session the server refused to open…
  await assert.rejects(search.search({ query }), /Parallel notifications\/initialized failed: HTTP 429/)
  assert.deepEqual(methods, ['initialize', 'notifications/initialized'])
  assert.ok(warnings.some((line) => line.includes('Benched for 15 s')), warnings.join('\n'))

  // …and the half-open session is not kept, so the next search handshakes again.
  now += 15_000
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(methods, [
    'initialize', 'notifications/initialized',
    'initialize', 'notifications/initialized', 'tools/call',
  ])
})

test('Parallel alone parses multiline SSE and ignores notifications, using the JSON text fallback', async (t) => {
  const hosts = mockFetch(t, () => {
    const payload = JSON.stringify({ results: [
      { url: 'https://nodejs.org/api/url.html', excerpts: ['URL documentation'], publish_date: '2026-10-01' },
    ] })
    return new Response([
      'data: {"jsonrpc":"2.0","method":"notifications/progress"}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0",',
      `data: "id":1,"result":{"content":[{"type":"text","text":${JSON.stringify(payload)}}]}}`,
      '',
      '',
    ].join('\r\n'), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const search = register({ keylessParallelSearch: true, searchStrategy: 'race' })
  assert.equal(search.available(), true)
  const [source] = (await search.search({ query })).sources
  assert.equal(source.title, source.url)
  assert.equal(source.publishedAt, '2026-10-01T00:00:00.000Z')
  assert.deepEqual(hosts, [parallelHost])
})

test('Parallel cooldown skips requests until Retry-After expires (seconds or date)', async (t) => {
  const original = Date.now
  t.after(() => { Date.now = original })
  let now = Date.parse('2026-12-17T20:00:00Z')
  Date.now = () => now
  const hosts = mockFetch(t, () => {
    if (hosts.length <= 2) {
      const retryAfter = hosts.length === 1 ? '15' : new Date(now + 30_000).toUTCString()
      return new Response(null, { status: 429, headers: { 'Retry-After': retryAfter } })
    }
    return mcpResponse(hits('parallel.example'))
  })
  const search = register({ keylessParallelSearch: true })
  for (const seconds of [15, 30]) {
    await assert.rejects(search.search({ query }), /parallel.*429/)
    const calls = hosts.length
    now += seconds * 1000 - 1
    await assert.rejects(search.search({ query }), /Parallel.*cooling down/)
    assert.equal(hosts.length, calls)
    now += 1
  }
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(hosts, [parallelHost, parallelHost, parallelHost])
})

test('a short Retry-After is logged in seconds, not as 0 min', async (t) => {
  const warnings = []
  mockFetch(t, () => new Response(null, { status: 429, headers: { 'Retry-After': '15' } }))
  const search = register({ keylessParallelSearch: true }, warnings)
  await assert.rejects(search.search({ query }), /429/)
  assert.ok(warnings.some((line) => line.includes('Benched for 15 s')), warnings.join('\n'))
})

test('a huge Retry-After is capped at the quota cooldown', async (t) => {
  const originalNow = Date.now
  t.after(() => { Date.now = originalNow })
  let now = Date.parse('2026-12-17T20:00:00Z')
  Date.now = () => now
  const warnings = []
  const hosts = mockFetch(t, () => hosts.length === 1
    ? new Response(null, { status: 429, headers: { 'Retry-After': '86400' } })
    : mcpResponse(hits('parallel.example')))
  const search = register({ keylessParallelSearch: true }, warnings)
  await assert.rejects(search.search({ query }), /429/)
  assert.ok(warnings.some((line) => line.includes('Benched for 30 min')), warnings.join('\n'))
  now += 30 * 60_000 - 1
  await assert.rejects(search.search({ query }), /cooling down/)
  now += 1
  assert.equal((await search.search({ query })).sources.length, 3)
  assert.deepEqual(hosts, [parallelHost, parallelHost])
})

test('an auth failure keeps its own cooldown even when Retry-After is short', async (t) => {
  const warnings = []
  const hosts = mockFetch(t, () => new Response(null, { status: 401, headers: { 'Retry-After': '1' } }))
  const search = register({ keylessParallelSearch: true }, warnings)
  await assert.rejects(search.search({ query }), /HTTP 401/)
  assert.ok(warnings.some((line) => line.includes('Benched for 30 min')), warnings.join('\n'))
  await assert.rejects(search.search({ query }), /cooling down/)
  assert.deepEqual(hosts, [parallelHost])
})

test('Retry-After on a transient failure benches nothing', async (t) => {
  const hosts = mockFetch(t, () => new Response(null, { status: 503, headers: { 'Retry-After': '600' } }))
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /HTTP 503/)
  await assert.rejects(search.search({ query }), /HTTP 503/)
  assert.deepEqual(hosts, [parallelHost, parallelHost])
})

test('a success already in flight leaves a cooldown set meanwhile in place', async (t) => {
  const original = Date.now
  t.after(() => { Date.now = original })
  let now = Date.parse('2026-12-17T20:00:00Z')
  // Every reading moves the clock on, so "set after this attempt started" is
  // decided by the order of events rather than by how fast the test runs.
  Date.now = () => (now += 1)
  let reachedTool
  const inFlight = new Promise((resolve) => { reachedTool = resolve })
  let answerSlow
  const slow = new Promise((resolve) => { answerSlow = resolve })
  const hosts = mockFetch(t, () => {
    if (hosts.length > 1) return new Response(null, { status: 429, headers: { 'Retry-After': '30' } })
    reachedTool()
    return slow
  })
  const search = register({ keylessParallelSearch: true })
  const first = search.search({ query })
  await inFlight
  await assert.rejects(search.search({ query }), /429/)
  answerSlow(mcpResponse(hits('parallel.example')))
  assert.equal((await first).sources.length, 3)
  await assert.rejects(search.search({ query }), /cooling down/)
  assert.deepEqual(hosts, [parallelHost, parallelHost])
})

test('MCP tool errors redact the message and rate limits cool down without Retry-After', async (t) => {
  const hosts = mockFetch(t, () => Response.json({ jsonrpc: '2.0', id: 1, result: {
    isError: true, content: [{ type: 'text', text: `429 Too Many Requests for ${query}` }],
  } }))
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), (error) =>
    /rate limited/.test(error.message) && !error.message.includes(query))
  await assert.rejects(search.search({ query }), /cooling down/)
  assert.deepEqual(hosts, [parallelHost])
})

test('empty Parallel results are reported as a failure', async (t) => {
  mockFetch(t, () => mcpResponse([]))
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /Parallel search returned no parsable results/)
})

test('turning Parallel off excludes cached answers returned under opt-in', async (t) => {
  let enabled = true
  const hosts = mockFetch(t, (host) => host === parallelHost
    ? mcpResponse(hits('parallel.example'))
    : new Response(null, { status: 503 }))
  const search = register({
    tavilyApiKey: 'test-key', cacheMinutes: 10, keylessParallelSearch: { get: () => enabled },
  })
  await search.search({ query })
  await search.search({ query })
  enabled = false
  await assert.rejects(search.search({ query }), /tavily.*503/)
  assert.deepEqual(hosts, [tavilyHost, parallelHost, tavilyHost])
})

test('turning Parallel off during the configured chain stops an upcoming fallback', async (t) => {
  let enabled = true
  const hosts = mockFetch(t, () => {
    enabled = false
    return new Response(null, { status: 503 })
  })
  const search = register({
    tavilyApiKey: 'test-key', keylessParallelSearch: { get: () => enabled },
  })
  await assert.rejects(search.search({ query }), /tavily.*503/)
  assert.deepEqual(hosts, [tavilyHost])
})

test('caller cancellation in a race prevents the Parallel request', async (t) => {
  const controller = new AbortController()
  const hosts = mockFetch(t, (_host, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const search = register({
    tavilyApiKey: 'test-key', keylessParallelSearch: true, searchStrategy: 'race',
  })
  const pending = search.search({ query }, controller.signal)
  controller.abort(new Error('cancelled by caller'))
  await assert.rejects(pending, /cancelled by caller/)
  assert.deepEqual(hosts, [tavilyHost])
})

test('Parallel caller cancellation reaches the body after the headers arrive', async (t) => {
  const controller = new AbortController()
  let ready
  const reading = new Promise((resolve) => { ready = resolve })
  mockFetch(t, (_host, { signal }) => new Response(new ReadableStream({
    start(stream) {
      signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
    },
    pull() { ready() },
  })))
  const search = register({ keylessParallelSearch: true })
  const pending = search.search({ query }, controller.signal)
  await reading
  controller.abort(new Error('cancelled while reading'))
  await assert.rejects(pending, /cancelled while reading/)
})

test('Parallel attempt timeout covers a stalled body read', async (t) => {
  const original = globalThis.setTimeout
  globalThis.setTimeout = (callback, delay, ...args) =>
    original(callback, delay === 10_000 ? 10 : delay, ...args)
  t.after(() => { globalThis.setTimeout = original })
  mockFetch(t, (_host, { signal }) => new Response(new ReadableStream({
    start(stream) {
      signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
    },
  })))
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /parallel search timed out after 10000ms/)
})

test('an unexpected error evaluating a result never sends the query to Parallel', async (t) => {
  const hosts = mockFetch(t, () => mcpResponse(hits('parallel.example')))
  const original = tavilyProvider.search
  t.after(() => { tavilyProvider.search = original })
  tavilyProvider.search = async () => ({
    sources: hits('primary.example').map((hit) => ({ ...hit, snippet: 42 })),
  })
  for (const searchStrategy of strategies) {
    const search = register({ tavilyApiKey: 'test', keylessParallelSearch: true, searchStrategy })
    await assert.rejects(search.search({ query }), TypeError)
  }
  assert.deepEqual(hosts, [])
})

test('a broken error body still honors Retry-After across searches', async (t) => {
  const hosts = mockFetch(t, () => new Response(new ReadableStream({
    cancel() { throw new Error('connection reset') },
  }), { status: 429, headers: { 'Retry-After': '60' } }))
  const search = register({ keylessParallelSearch: true })
  await assert.rejects(search.search({ query }), /HTTP 429/)
  await assert.rejects(search.search({ query }), /cooling down/)
  assert.deepEqual(hosts, [parallelHost])
})

test('an already cancelled keyless-only search preserves the caller reason', async (t) => {
  const hosts = mockFetch(t, () => mcpResponse(hits('parallel.example')))
  const search = register({ keylessParallelSearch: true })
  const reason = new Error('cancelled before search')
  await assert.rejects(search.search({ query }, AbortSignal.abort(reason)), (error) => error === reason)
  assert.deepEqual(hosts, [])
})

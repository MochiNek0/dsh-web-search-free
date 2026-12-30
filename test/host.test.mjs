// Behaviour of the host half as a whole: cooldowns, caches, timeouts and the
// stored key shapes, driven through `apply` with a stubbed network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config, parseKeyField } from '../dist/index.js'
import { excerptAroundQuery } from '../dist/postprocess.js'

const KEY = 'tvly-1234567890'

function setup(t, respond, config) {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ host: new URL(url).hostname, init })
    return respond(new URL(url).hostname, init)
  }
  const warnings = []
  const routes = {}
  let search, fetcher
  apply({
    logger: () => ({ warn: (message) => warnings.push(String(message)) }),
    effect(run) { run() },
    inject([name], run) {
      if (name !== 'connection') return
      run({ effect(inner) { inner() }, connection: { fetch: { register(route) { routes[route.path] = route } } } })
    },
    web: {
      registerSearchProvider(provider) { search = provider },
      registerFetchProvider(provider) { fetcher = provider },
    },
  }, { keylessJinaFetch: false, cacheMinutes: 0, ...config })
  const stats = async () => (await routes['/api/web-search-free/stats'].fetch()).json()
  return {
    calls, warnings, stats,
    search: (r, signal) => search.search({ query: 'q', ...r }, signal),
    fetch: (signal) => fetcher.fetch({ url: 'https://a.example' }, signal),
  }
}

const hits = (count) => Array.from({ length: count }, (_, i) => ({ title: 't', url: `https://a.example/${i}`, content: 'text' }))

test('stored keys: string, list and the old newline-separated string all read the same', () => {
  assert.deepEqual(parseKeyField('one'), ['one'])
  assert.deepEqual(parseKeyField([' one ', 'two', '', 'one']), ['one', 'two'])
  assert.deepEqual(parseKeyField('one\r\n\n two '), ['one', 'two'])
  assert.deepEqual(parseKeyField(undefined), [])
  for (const value of ['one', 'one\ntwo', ['one', 'two']]) {
    assert.deepEqual(Config({ tavilyApiKey: value }).tavilyApiKey.get(), value)
  }
})

test('a list of keys is walked in order', async (t) => {
  const h = setup(t, (_, init) => init.headers.Authorization === 'Bearer second'
    ? Response.json({ results: hits(3) })
    : new Response(null, { status: 401 }), { tavilyApiKey: ['first', 'second'] })
  assert.equal((await h.search()).sources.length, 3)
  assert.deepEqual(h.calls.map((c) => c.init.headers.Authorization), ['Bearer first', 'Bearer second'])
})

for (const searchStrategy of ['fallback', 'race', 'merge']) {
  test(`${searchStrategy}: a hung engine is reported and counted as a timeout`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const h = setup(t, (_, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    }), { searchStrategy, tavilyApiKey: KEY, exaApiKey: 'exa-1234567890' })
    const failed = assert.rejects(h.search(), /tavily search timed out.*exa search timed out/)
    for (let i = 0; i < 2; i++) {
      await new Promise(setImmediate)
      t.mock.timers.tick(10_000)
    }
    await failed
    assert.equal(h.warnings.length, 2)
    assert.deepEqual((await h.stats()).rows.map((row) => row.search.failed), [1, 1])
  })
}

for (const kind of ['search', 'fetch']) {
  test(`${kind}: a cancelled request neither fills nor hits the cache`, async (t) => {
    // The stub still answers after cancellation, as a provider finishing a response can.
    const results = kind === 'search' ? hits(3) : [{ raw_content: 'x'.repeat(300) }]
    const h = setup(t, () => Response.json({ results }), { tavilyApiKey: KEY, cacheMinutes: 1 })
    const request = (signal) => kind === 'search' ? h.search({}, signal) : h.fetch(signal)
    const controller = new AbortController()
    const reason = new Error('cancelled by caller')
    const pending = request(controller.signal)
    assert.equal(h.calls.length, 1)
    controller.abort(reason)
    await assert.rejects(pending, (error) => error === reason)
    assert.equal((await h.stats()).rows[0][kind].calls, 0)

    await request()
    assert.equal(h.calls.length, 2)
    await assert.rejects(request(controller.signal), (error) => error === reason)
    assert.equal((await h.stats()).cacheHits[kind], 0)
    await request()
    assert.equal(h.calls.length, 2)
  })
}

test('a cached page expires on schedule however often it is read', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const h = setup(t, () => Response.json({ results: [{ raw_content: 'x'.repeat(300) }] }), { tavilyApiKey: KEY, cacheMinutes: 1 })
  await h.fetch()
  t.mock.timers.tick(40_000)
  await h.fetch()
  assert.equal(h.calls.length, 1)
  t.mock.timers.tick(40_000)
  await h.fetch()
  assert.equal(h.calls.length, 2)
})

test('one unreadable page never benches the key', async (t) => {
  const tavily = setup(t, () => Response.json({ results: [], failed_results: [{ error: 'Timeout 30000ms exceeded, quota' }] }), { tavilyApiKey: KEY })
  await assert.rejects(tavily.fetch())
  const keenable = setup(t, () => Response.json({ results: [{ error: { status: 401, message: 'login required' } }] }), { keenableApiKey: KEY })
  await assert.rejects(keenable.fetch())
  for (const h of [tavily, keenable]) assert.equal((await h.stats()).rows[0].benchedForMs, 0)
})

const benchMinutes = async (h) => Math.round((await h.stats()).rows[0].benchedForMs / 60_000)

for (const [name, status, body, headers, minutes] of [
  ['Tavily plan limit', 432, {}, {}, 30],
  ['Tavily pay-as-you-go limit', 433, {}, {}, 30],
  ['429 with Retry-After', 429, {}, { 'Retry-After': '300' }, 5],
  ['429 rate limit', 429, { message: 'Rate limit exceeded' }, {}, 2],
  ['429 spent quota', 429, { error: { message: 'Monthly quota exceeded' } }, {}, 30],
  ['server error', 500, { message: 'quota service down' }, {}, 0],
]) {
  test(`cooldown: ${name} → ${minutes} min`, async (t) => {
    const h = setup(t, () => Response.json(body, { status, headers }), { tavilyApiKey: KEY })
    await assert.rejects(h.search())
    assert.equal(await benchMinutes(h), minutes)
  })
}

test('errors carry the API reason and the network cause, and never the key', async (t) => {
  const api = setup(t, () => Response.json({ detail: { error: `bad key ${KEY}` } }, { status: 401 }), { tavilyApiKey: KEY })
  await assert.rejects(api.search(), (err) => /401: bad key tvly…890/.test(err.message) && !err.message.includes(KEY))
  assert.ok(!JSON.stringify([api.warnings, await api.stats()]).includes(KEY))
  const net = setup(t, () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }) }, { tavilyApiKey: KEY })
  await assert.rejects(net.search(), /fetch failed \(ENOTFOUND\)/)
})

test('an answer without links is returned, unless a later engine has links', async (t) => {
  const answer = { answer_box: { answer: '42' }, organic_results: [] }
  const alone = setup(t, () => Response.json(answer), { serpapiApiKey: KEY })
  assert.deepEqual(await alone.search(), { content: '42', sources: [], truncated: false })
  const both = setup(t, (host) => Response.json(host === 'serpapi.com' ? answer : { results: hits(1) }), {
    serpapiApiKey: KEY, tavilyApiKey: KEY, providerOrder: ['serpapi', 'tavily'],
  })
  assert.equal((await both.search()).sources.length, 1)
})

test('excerptAroundQuery finds an unspaced Chinese query, and the densest passage', () => {
  const filler = '无关内容。'.repeat(80)
  const zh = `${filler}配置代理服务器的步骤如下${filler}`
  assert.ok(excerptAroundQuery(zh, '如何配置代理服务器', 100).includes('配置代理服务器'))
  const en = `rust ${'x '.repeat(200)}rust async runtime ${'y '.repeat(200)}`
  assert.ok(excerptAroundQuery(en, 'rust async runtime', 100).includes('rust async runtime'))
})

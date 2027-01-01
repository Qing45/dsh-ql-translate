import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { __test } from '../index.js'

const {
  FREE_PROVIDERS,
  normalizeProvider,
  normalizeTargetLanguage,
  normalizeSourceLanguage,
  languageFor,
  buildProviderRequest,
  buildBatchProviderRequest,
  parseProviderResponse,
  parseBatchProviderResponse,
  metaFor,
  handleBatchRequest,
  fetchAnonymousBatch,
  MAX_BATCH_ITEMS,
  MAX_BATCH_CHARS,
} = __test

test('host accepts only the two anonymous free providers', () => {
  assert.deepEqual(FREE_PROVIDERS, ['bing', 'google'])
  assert.equal(normalizeProvider('llm'), 'bing')
  assert.equal(normalizeProvider('google'), 'google')
  assert.equal(normalizeProvider('bing'), 'bing')
})

test('target language validation keeps BCP 47 style tags and rejects junk', () => {
  assert.equal(normalizeTargetLanguage('zh-CN'), 'zh-CN')
  assert.equal(normalizeTargetLanguage('en'), 'en')
  assert.equal(normalizeTargetLanguage('zh-CN; model=llm'), 'zh-CN')
  assert.equal(normalizeTargetLanguage(''), 'zh-CN')
})

test('source language defaults to auto and rejects junk', () => {
  assert.equal(normalizeSourceLanguage(undefined), 'auto')
  assert.equal(normalizeSourceLanguage('auto'), 'auto')
  assert.equal(normalizeSourceLanguage('en'), 'en')
  assert.throws(() => normalizeSourceLanguage('en;llm'), (error) => error.code === 'TRANSLATION_INVALID_LANGUAGE')
})

test('Chinese locale tags map to each provider spelling', () => {
  assert.equal(languageFor('zh', 'google'), 'zh-CN')
  assert.equal(languageFor('zh-Hans', 'google'), 'zh-CN')
  assert.equal(languageFor('zh', 'bing'), 'zh-Hans')
  assert.equal(languageFor('zh-TW', 'bing'), 'zh-Hant')
  assert.equal(languageFor('zh-HK', 'google'), 'zh-TW')
  assert.equal(languageFor('fr', 'google'), 'fr')
})

test('provider requests are keyless, credential-less POSTs to the expected endpoints', () => {
  const bing = buildProviderRequest({ provider: 'bing', text: 'Hello', sourceLanguage: 'auto', targetLanguage: 'zh-CN' })
  assert.equal(bing.url.origin + bing.url.pathname, 'https://edge.microsoft.com/translate/translatetext')
  assert.equal(bing.url.searchParams.get('to'), 'zh-Hans')
  assert.equal(bing.url.searchParams.get('from'), null)
  assert.equal(bing.url.searchParams.get('isEnterpriseClient'), 'false')
  assert.equal(bing.init.method, 'POST')
  assert.deepEqual(JSON.parse(bing.init.body), ['Hello'])

  const google = buildProviderRequest({ provider: 'google', text: 'Hello', sourceLanguage: 'en', targetLanguage: 'zh-CN' })
  assert.equal(google.url.origin + google.url.pathname, 'https://translate.googleapis.com/translate_a/single')
  assert.equal(google.init.method, 'POST')
  const form = new URLSearchParams(google.init.body)
  assert.equal(form.get('client'), 'gtx')
  assert.equal(form.get('sl'), 'en')
  assert.equal(form.get('tl'), 'zh-CN')
  assert.equal(form.get('dt'), 't')
  assert.equal(form.get('q'), 'Hello')
  assert.equal(google.url.searchParams.has('key'), false)
  assert.equal(bing.url.searchParams.has('key'), false)
})

test('provider responses are parsed strictly', () => {
  assert.equal(parseProviderResponse([[['你好', 'Hello']]], 'google'), '你好')
  assert.equal(parseProviderResponse([{ translations: [{ text: '你好' }] }], 'bing'), '你好')
  assert.throws(() => parseProviderResponse([], 'google'), (error) => error.code === 'TRANSLATION_INVALID_RESPONSE')
  assert.throws(() => parseProviderResponse([{ translations: [{}] }], 'bing'), (error) => error.code === 'TRANSLATION_INVALID_RESPONSE')
})

test('meta reports only free providers and no model usage', () => {
  const withoutTranslator = { get: () => undefined }
  const meta = metaFor(withoutTranslator, { provider: 'bing', targetLanguage: 'zh-CN' })
  assert.deepEqual(meta.providers, ['bing', 'google'])
  assert.equal(meta.free, true)
  assert.equal(meta.usesModel, false)
  assert.equal(meta.maxTextChars, 4000)
  assert.equal(meta.maxBatchItems, 200)
  assert.equal(meta.maxBatchChars, 24000)
  assert.deepEqual(meta.batchProviders, ['bing'])
  assert.equal(MAX_BATCH_ITEMS, 200)
  assert.equal(MAX_BATCH_CHARS, 24000)
  assert.equal(meta.engineSource, 'builtin')

  const withTranslator = { get: (name) => name === 'translator'
    ? { maxTextChars: 4000, resolve() {}, translate() {} }
    : undefined }
  const meta2 = metaFor(withTranslator, { provider: 'google', targetLanguage: 'zh-CN' })
  assert.equal(meta2.engineSource, 'translator-service')
  assert.equal(meta2.defaultProvider, 'google')
})

test('batch provider requests send one Bing array and reject Google', () => {
  const bing = buildBatchProviderRequest({
    provider: 'bing',
    texts: ['Hello', 'World'],
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
  })
  assert.equal(bing.url.origin + bing.url.pathname, 'https://edge.microsoft.com/translate/translatetext')
  assert.equal(bing.url.searchParams.get('to'), 'zh-Hans')
  assert.equal(bing.url.searchParams.get('isEnterpriseClient'), 'false')
  assert.equal(bing.url.searchParams.has('key'), false)
  assert.deepEqual(JSON.parse(bing.init.body), ['Hello', 'World'])
  assert.throws(
    () => buildBatchProviderRequest({ provider: 'google', texts: ['Hello'] }),
    (error) => error.code === 'TRANSLATION_BATCH_UNSUPPORTED',
  )
  assert.throws(
    () => buildBatchProviderRequest({ provider: 'bing', texts: ['Hello', 42] }),
    (error) => error.code === 'BAD_REQUEST',
  )
})

test('batch responses keep order and reject missing or malformed blocks', () => {
  const blocks = [
    { translations: [{ text: '你好' }] },
    { translations: [{ text: '世界' }] },
  ]
  assert.deepEqual(parseBatchProviderResponse(blocks, 'bing', 2), ['你好', '世界'])
  assert.throws(
    () => parseBatchProviderResponse(blocks.slice(0, 1), 'bing', 2),
    (error) => error.code === 'TRANSLATION_INVALID_RESPONSE',
  )
  assert.throws(
    () => parseBatchProviderResponse([{}, {}], 'bing', 2),
    (error) => error.code === 'TRANSLATION_INVALID_RESPONSE',
  )
  assert.throws(
    () => parseBatchProviderResponse([{ translations: [{}] }], 'bing', 1),
    (error) => error.code === 'TRANSLATION_INVALID_RESPONSE',
  )
  assert.throws(
    () => parseBatchProviderResponse('not-an-array', 'bing', 1),
    (error) => error.code === 'TRANSLATION_INVALID_RESPONSE',
  )
  assert.throws(
    () => parseBatchProviderResponse(blocks, 'google', 2),
    (error) => error.code === 'TRANSLATION_BATCH_UNSUPPORTED',
  )
})

test('batch bridge sends a keyless request and returns translations in input order', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return new Response(JSON.stringify([
      { translations: [{ text: '第一段' }] },
      { translations: [{ text: '第二段' }] },
    ]), { status: 200 })
  }
  try {
    const values = await fetchAnonymousBatch({
      provider: 'bing',
      texts: ['First', 'Second'],
      sourceLanguage: 'auto',
      targetLanguage: 'zh-CN',
    })
    assert.deepEqual(values, ['第一段', '第二段'])
    assert.deepEqual(JSON.parse(captured.init.body), ['First', 'Second'])
    assert.equal(captured.init.method, 'POST')
    assert.equal(captured.init.redirect, 'error')
    assert.equal(captured.init.credentials, 'omit')
    assert.equal(Boolean(captured.init.headers?.authorization), false)
    assert.equal(new URL(captured.url).searchParams.has('key'), false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('batch bridge rejects invalid or oversized batches before any network request', async () => {
  const originalFetch = globalThis.fetch
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    throw new Error('must not request')
  }
  try {
    await assert.rejects(
      fetchAnonymousBatch({ provider: 'bing', texts: 'Hello', sourceLanguage: 'auto', targetLanguage: 'zh-CN' }),
      (error) => error.code === 'BAD_REQUEST',
    )
    await assert.rejects(
      fetchAnonymousBatch({
        provider: 'bing',
        texts: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => 'x'),
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
      }),
      (error) => error.code === 'TRANSLATION_TEXT_LIMIT',
    )
    await assert.rejects(
      fetchAnonymousBatch({
        provider: 'bing',
        texts: Array.from({ length: 7 }, () => 'x'.repeat(4000)),
        sourceLanguage: 'auto',
        targetLanguage: 'zh-CN',
      }),
      (error) => error.code === 'TRANSLATION_TEXT_LIMIT',
    )
    assert.equal(called, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('batch route rejects Google and returns one JSON value for Bing', async () => {
  const originalFetch = globalThis.fetch
  let captured
  globalThis.fetch = async (_url, init) => {
    captured = JSON.parse(init.body)
    return new Response(JSON.stringify([
      { translations: [{ text: '你好' }] },
      { translations: [{ text: '世界' }] },
    ]), { status: 200 })
  }
  const makeExchange = () => {
    const req = new EventEmitter()
    const res = new EventEmitter()
    res.statusCode = 0
    res.headersSent = false
    res.writableEnded = false
    res.headers = {}
    res.setHeader = (name, value) => { res.headers[name] = value }
    res.end = (body) => {
      res.writableEnded = true
      res.body = body
    }
    return { req, res }
  }
  const ctx = { get: () => undefined }
  const defaults = { provider: 'bing', targetLanguage: 'zh-CN' }
  try {
    const google = makeExchange()
    await handleBatchRequest(google.req, google.res, {
      provider: 'google', texts: ['Hello'], targetLanguage: 'zh-CN', sourceLanguage: 'auto',
    }, ctx, defaults)
    assert.equal(google.res.statusCode, 400)
    assert.equal(JSON.parse(google.res.body).error.code, 'TRANSLATION_BATCH_UNSUPPORTED')

    const bing = makeExchange()
    await handleBatchRequest(bing.req, bing.res, {
      provider: 'bing', texts: ['Hello', 'World'], targetLanguage: 'zh-CN', sourceLanguage: 'auto',
    }, ctx, defaults)
    assert.equal(bing.res.statusCode, 200)
    assert.deepEqual(captured, ['Hello', 'World'])
    assert.deepEqual(JSON.parse(bing.res.body), { ok: true, value: ['你好', '世界'] })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('no code path references an LLM provider in the host bridge', async () => {
  const { readFile } = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const here = dirname(fileURLToPath(import.meta.url))
  const host = await readFile(join(here, '..', 'index.js'), 'utf8')
  assert.equal(/['"]llm['"]/.test(host), false)
  assert.equal(/translateWithAuxiliaryModel|auxiliary/.test(host), false)
  const client = await readFile(join(here, '..', 'client.js'), 'utf8')
  assert.equal(/['"]llm['"]/.test(client), false)
})

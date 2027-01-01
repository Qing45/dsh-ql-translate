/** Host half of dsh-ql-translate: an authenticated local bridge to anonymous Bing / Google only; no model provider is accepted. */
export const name = 'dsh-ql-translate'
export const inject = ['webServer']
const DEFAULT_PROVIDER = 'bing'
const DEFAULT_TARGET_LANGUAGE = 'zh-CN'
const FREE_PROVIDERS = ['bing', 'google']
const TIMEOUT_MS = 10_000
const MAX_TEXT_CHARS = 4_000
const MAX_BATCH_ITEMS = 200
const MAX_BATCH_CHARS = 24_000
const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_REQUEST_BYTES = 256 * 1024
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const GOOGLE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single'
const BING_ENDPOINT = 'https://edge.microsoft.com/translate/translatetext'
const PUBLIC_MESSAGES = {
  TRANSLATION_TIMEOUT: 'The free translation service timed out.',
  TRANSLATION_HTTP_ERROR: 'The free translation service returned an error.',
  TRANSLATION_INVALID_RESPONSE: 'The free translation service returned an invalid response.',
  TRANSLATION_RESPONSE_LIMIT: 'The free translation response was too large.',
  TRANSLATION_REQUEST_FAILED: 'The free translation request failed.',
  TRANSLATION_TEXT_LIMIT: 'The text is too long for one free translation request.',
  TRANSLATION_BATCH_UNSUPPORTED: 'This free provider does not support batch translation.',
  TRANSLATION_INVALID_PROVIDER: 'Only Bing and Google free translation are allowed.',
  TRANSLATION_INVALID_LANGUAGE: 'Unsupported language tag.',
  TRANSLATION_CANCELLED: 'Translation was cancelled.',
}

class QlError extends Error {
  constructor(code, message = PUBLIC_MESSAGES[code] || 'Translation failed.') {
    super(message)
    this.name = 'QlError'
    this.code = code
  }
}
const KNOWN_CODES = new Set(Object.keys(PUBLIC_MESSAGES))
function publicError(code) {
  const normalized = KNOWN_CODES.has(code) ? code : 'TRANSLATION_REQUEST_FAILED'
  return new QlError(normalized, PUBLIC_MESSAGES[normalized])
}
function normalizeProvider(value, fallback = DEFAULT_PROVIDER) {
  return FREE_PROVIDERS.includes(value) ? value : fallback
}
function normalizeTargetLanguage(value, fallback = DEFAULT_TARGET_LANGUAGE) {
  return typeof value === 'string' && LANGUAGE_PATTERN.test(value) ? value : fallback
}
function normalizeSourceLanguage(value) {
  if (value === undefined || value === null || value === '' || value === 'auto') return 'auto'
  if (typeof value !== 'string' || !LANGUAGE_PATTERN.test(value)) throw new QlError('TRANSLATION_INVALID_LANGUAGE')
  return value
}
function languageFor(tag, provider) {
  const lower = String(tag).toLowerCase()
  if (['zh', 'zh-cn', 'zh-sg', 'zh-hans'].includes(lower)) return provider === 'google' ? 'zh-CN' : 'zh-Hans'
  if (['zh-tw', 'zh-hk', 'zh-mo', 'zh-hant'].includes(lower)) return provider === 'google' ? 'zh-TW' : 'zh-Hant'
  return tag
}
function buildBingRequest(spec, texts) {
  const source = languageFor(spec.sourceLanguage, spec.provider)
  const target = languageFor(spec.targetLanguage, spec.provider)
  const url = new URL(BING_ENDPOINT)
  if (source !== 'auto') url.searchParams.set('from', source)
  else url.searchParams.delete('from')
  url.searchParams.set('to', target)
  url.searchParams.set('isEnterpriseClient', 'false')
  return {
    url,
    init: {
      method: 'POST',
      body: JSON.stringify(texts),
      headers: { 'content-type': 'application/json' },
    },
  }
}
function buildProviderRequest(spec) {
  if (spec.provider === 'google') {
    const source = languageFor(spec.sourceLanguage, spec.provider)
    const target = languageFor(spec.targetLanguage, spec.provider)
    const url = new URL(GOOGLE_ENDPOINT)
    const form = new URLSearchParams({ client: 'gtx', sl: source, tl: target, dt: 't', q: spec.text })
    for (const key of form.keys()) url.searchParams.delete(key)
    return {
      url,
      init: {
        method: 'POST',
        body: form.toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      },
    }
  }
  return buildBingRequest(spec, [spec.text])
}
function buildBatchProviderRequest(spec) {
  if (spec.provider !== 'bing') throw new QlError('TRANSLATION_BATCH_UNSUPPORTED')
  if (!Array.isArray(spec.texts) || spec.texts.some(text => typeof text !== 'string')) throw new QlError('BAD_REQUEST', 'texts must be an array of strings.')
  return buildBingRequest(spec, spec.texts)
}
function parseBingTexts(payload, expectedCount) {
  if (!Array.isArray(payload) || payload.length !== expectedCount) throw new QlError('TRANSLATION_INVALID_RESPONSE')
  return payload.map((item) => {
    if (typeof item !== 'object' || item === null || !Array.isArray(item.translations)) throw new QlError('TRANSLATION_INVALID_RESPONSE')
    const translated = item.translations[0]
    if (typeof translated !== 'object' || translated === null || typeof translated.text !== 'string') throw new QlError('TRANSLATION_INVALID_RESPONSE')
    return translated.text
  })
}
function parseProviderResponse(payload, provider) {
  if (!Array.isArray(payload)) throw new QlError('TRANSLATION_INVALID_RESPONSE')
  const first = payload[0]
  if (provider === 'google') {
    if (!Array.isArray(first) || first.length === 0) throw new QlError('TRANSLATION_INVALID_RESPONSE')
    return first.map((segment) => {
      if (!Array.isArray(segment) || typeof segment[0] !== 'string') throw new QlError('TRANSLATION_INVALID_RESPONSE')
      return segment[0]
    }).join('')
  }
  return parseBingTexts(payload, 1)[0]
}
function parseBatchProviderResponse(payload, provider, expectedCount) {
  if (provider !== 'bing') throw new QlError('TRANSLATION_BATCH_UNSUPPORTED')
  return parseBingTexts(payload, expectedCount)
}
async function readLimitedJson(response, maxBytes, signal) {
  if (response.body === null) throw new QlError('TRANSLATION_INVALID_RESPONSE')
  const reader = response.body.getReader()
  const chunks = []
  let bytes = 0
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason instanceof QlError ? signal.reason : new QlError('TRANSLATION_CANCELLED')
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new QlError('TRANSLATION_RESPONSE_LIMIT')
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new QlError('TRANSLATION_INVALID_RESPONSE')
  }
}
async function fetchProviderJson(build, parse, signal) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new QlError('TRANSLATION_TIMEOUT'))
  }, TIMEOUT_MS)
  const onAbort = () => controller.abort(new QlError('TRANSLATION_CANCELLED'))
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(new QlError('TRANSLATION_CANCELLED'))
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    controller.signal.throwIfAborted()
    const { url, init } = build()
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      credentials: 'omit',
      signal: controller.signal,
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new QlError('TRANSLATION_HTTP_ERROR')
    }
    const payload = await readLimitedJson(response, MAX_RESPONSE_BYTES, controller.signal)
    controller.signal.throwIfAborted()
    return parse(payload)
  } catch (error) {
    if (timedOut) throw new QlError('TRANSLATION_TIMEOUT')
    if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
    if (error instanceof QlError) throw error
    throw new QlError('TRANSLATION_REQUEST_FAILED')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
async function fetchAnonymous(spec, signal) {
  if (spec.text === '') {
    if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
    return ''
  }
  return fetchProviderJson(() => buildProviderRequest(spec), payload => parseProviderResponse(payload, spec.provider), signal)
}
async function fetchAnonymousBatch(spec, signal) {
  if (!Array.isArray(spec.texts) || spec.texts.some(text => typeof text !== 'string')) throw new QlError('BAD_REQUEST', 'texts must be an array of strings.')
  if (spec.texts.length === 0) return []
  if (spec.texts.length > MAX_BATCH_ITEMS) throw new QlError('TRANSLATION_TEXT_LIMIT')
  const total = spec.texts.reduce((sum, text) => sum + text.length, 0)
  if (total > MAX_BATCH_CHARS) throw new QlError('TRANSLATION_TEXT_LIMIT')
  return fetchProviderJson(
    () => buildBatchProviderRequest(spec),
    payload => parseBatchProviderResponse(payload, spec.provider, spec.texts.length),
    signal,
  )
}
async function translateThroughService(translator, spec, signal) {
  try {
    const resolved = await translator.resolve({
      text: spec.text,
      provider: spec.provider,
      targetLanguage: spec.targetLanguage,
      sourceLanguage: spec.sourceLanguage,
    })
    const translated = await translator.translate(resolved, signal)
    if (typeof translated !== 'string') throw new QlError('TRANSLATION_INVALID_RESPONSE')
    return translated
  } catch (error) {
    if (error instanceof QlError) throw error
    if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
    if (typeof error?.code === 'string' && KNOWN_CODES.has(error.code)) throw publicError(error.code)
    throw new QlError('TRANSLATION_REQUEST_FAILED')
  }
}
function usableTranslator(ctx) {
  try {
    const translator = ctx.get('translator')
    if (translator !== undefined && typeof translator.resolve === 'function' && typeof translator.translate === 'function') return translator
  } catch {
    // Without an optional translator service the built-in anonymous bridge is used.
  }
  return undefined
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0
    let rejected = false
    const chunks = []
    req.on('data', (chunk) => {
      if (rejected) return
      bytes += chunk.length
      if (bytes > MAX_REQUEST_BYTES) {
        rejected = true
        reject(new QlError('BAD_REQUEST', 'Request body is too large.'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (rejected) return
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'))
      } catch {
        reject(new QlError('BAD_REQUEST', 'Invalid JSON body.'))
      }
    })
    req.on('error', () => reject(new QlError('BAD_REQUEST', 'Could not read request body.')))
  })
}
function sendJson(res, status, payload) {
  if (res.headersSent) return
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(body)
}
function fail(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } })
}
function metaFor(ctx, defaults) {
  const translator = usableTranslator(ctx)
  let maxTextChars = MAX_TEXT_CHARS
  if (translator !== undefined) {
    try {
      if (typeof translator.maxTextChars === 'number' && translator.maxTextChars > 0) maxTextChars = translator.maxTextChars
    } catch {
      // Use the documented default when the optional service cannot report a limit.
    }
  }
  return {
    free: true,
    usesModel: false,
    providers: [...FREE_PROVIDERS],
    defaultProvider: defaults.provider,
    defaultTargetLanguage: defaults.targetLanguage,
    maxTextChars,
    maxBatchItems: MAX_BATCH_ITEMS,
    maxBatchChars: MAX_BATCH_CHARS,
    batchProviders: ['bing'],
    engineSource: translator === undefined ? 'builtin' : 'translator-service',
  }
}
async function handleBatchRequest(req, res, body, ctx, defaults) {
  const provider = body.provider ?? defaults.provider
  if (!FREE_PROVIDERS.includes(provider)) {
    fail(res, 400, 'TRANSLATION_INVALID_PROVIDER', PUBLIC_MESSAGES.TRANSLATION_INVALID_PROVIDER)
    return
  }
  if (provider !== 'bing') {
    fail(res, 400, 'TRANSLATION_BATCH_UNSUPPORTED', PUBLIC_MESSAGES.TRANSLATION_BATCH_UNSUPPORTED)
    return
  }
  if (!Array.isArray(body.texts)) {
    fail(res, 400, 'BAD_REQUEST', 'texts must be an array of strings.')
    return
  }
  if (body.texts.length > MAX_BATCH_ITEMS) {
    fail(res, 413, 'TRANSLATION_TEXT_LIMIT', PUBLIC_MESSAGES.TRANSLATION_TEXT_LIMIT)
    return
  }
  const maxTextChars = metaFor(ctx, defaults).maxTextChars
  let total = 0
  for (const text of body.texts) {
    if (typeof text !== 'string' || text === '') {
      fail(res, 400, 'BAD_REQUEST', 'Each batch text must be a non-empty string.')
      return
    }
    if (text.length > maxTextChars) {
      fail(res, 413, 'TRANSLATION_TEXT_LIMIT', PUBLIC_MESSAGES.TRANSLATION_TEXT_LIMIT)
      return
    }
    total += text.length
  }
  if (total > MAX_BATCH_CHARS) {
    fail(res, 413, 'TRANSLATION_TEXT_LIMIT', PUBLIC_MESSAGES.TRANSLATION_TEXT_LIMIT)
    return
  }
  let targetLanguage
  let sourceLanguage
  try {
    targetLanguage = normalizeTargetLanguage(body.targetLanguage, defaults.targetLanguage)
    sourceLanguage = normalizeSourceLanguage(body.sourceLanguage)
  } catch (error) {
    const code = error instanceof QlError ? error.code : 'TRANSLATION_INVALID_LANGUAGE'
    fail(res, 400, code, error instanceof Error ? error.message : PUBLIC_MESSAGES[code])
    return
  }
  const abort = new AbortController()
  const onAborted = () => abort.abort(new QlError('TRANSLATION_CANCELLED'))
  req.on('aborted', onAborted)
  res.on('close', () => { if (!res.writableEnded) onAborted() })
  try {
    const values = await fetchAnonymousBatch({
      texts: body.texts,
      provider,
      targetLanguage,
      sourceLanguage,
    }, abort.signal)
    sendJson(res, 200, { ok: true, value: values })
  } catch (error) {
    const ql = error instanceof QlError ? error : new QlError('TRANSLATION_REQUEST_FAILED')
    const status = ql.code === 'TRANSLATION_TEXT_LIMIT' ? 413 : ql.code === 'TRANSLATION_CANCELLED' ? 499 : 502
    if (ql.code !== 'TRANSLATION_CANCELLED') fail(res, status, ql.code, ql.message)
  } finally {
    req.removeListener('aborted', onAborted)
  }
}
async function handleRequest(req, res, ctx, defaults) {
  if (req.method !== 'POST') {
    fail(res, 405, 'METHOD_NOT_ALLOWED', 'Use POST.')
    return
  }
  let body
  try {
    body = await readBody(req)
  } catch (error) {
    fail(res, 400, error.code || 'BAD_REQUEST', error.message)
    return
  }
  if (body === null || typeof body !== 'object' || typeof body.action !== 'string') {
    fail(res, 400, 'BAD_REQUEST', 'Missing action.')
    return
  }
  if (body.action === 'meta') {
    sendJson(res, 200, { ok: true, value: metaFor(ctx, defaults) })
    return
  }
  if (body.action === 'translateBatch') {
    await handleBatchRequest(req, res, body, ctx, defaults)
    return
  }
  if (body.action !== 'translate') {
    fail(res, 400, 'BAD_REQUEST', 'Unknown action.')
    return
  }
  const abort = new AbortController()
  const onAborted = () => abort.abort(new QlError('TRANSLATION_CANCELLED'))
  req.on('aborted', onAborted)
  res.on('close', () => { if (!res.writableEnded) onAborted() })
  try {
    if (typeof body.text !== 'string') {
      fail(res, 400, 'BAD_REQUEST', 'Text must be a string.')
      return
    }
    if (!FREE_PROVIDERS.includes(body.provider ?? defaults.provider)) {
      fail(res, 400, 'TRANSLATION_INVALID_PROVIDER', 'Only Bing and Google free translation are allowed.')
      return
    }
    const provider = body.provider ?? defaults.provider
    const targetLanguage = normalizeTargetLanguage(body.targetLanguage, defaults.targetLanguage)
    const sourceLanguage = normalizeSourceLanguage(body.sourceLanguage)
    const translator = usableTranslator(ctx)
    const maxTextChars = metaFor(ctx, defaults).maxTextChars
    if (body.text.length > maxTextChars) {
      fail(res, 413, 'TRANSLATION_TEXT_LIMIT', PUBLIC_MESSAGES.TRANSLATION_TEXT_LIMIT)
      return
    }
    const spec = { text: body.text, provider, targetLanguage, sourceLanguage }
    const translated = body.text === ''
      ? ''
      : translator === undefined
        ? await fetchAnonymous(spec, abort.signal)
        : await translateThroughService(translator, spec, abort.signal)
    sendJson(res, 200, { ok: true, value: translated })
  } catch (error) {
    const ql = error instanceof QlError ? error : new QlError('TRANSLATION_REQUEST_FAILED')
    const status = ql.code === 'TRANSLATION_TEXT_LIMIT' ? 413 : ql.code === 'TRANSLATION_CANCELLED' ? 499 : 502
    if (ql.code !== 'TRANSLATION_CANCELLED') fail(res, status, ql.code, ql.message)
  } finally {
    req.removeListener('aborted', onAborted)
  }
}
// Mount the authenticated local bridge (`ctx.webServer`; optional config provider/targetLanguage).
export function apply(ctx, config) {
  const defaults = {
    provider: normalizeProvider(config?.provider, DEFAULT_PROVIDER),
    targetLanguage: normalizeTargetLanguage(config?.targetLanguage, DEFAULT_TARGET_LANGUAGE),
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/ql-translate/api',
    handler: (req, res) => handleRequest(req, res, ctx, defaults),
  }), 'dsh-ql-translate: host api route')
}

export const __test = {
  QlError,
  FREE_PROVIDERS,
  DEFAULT_PROVIDER,
  DEFAULT_TARGET_LANGUAGE,
  normalizeProvider,
  normalizeTargetLanguage,
  normalizeSourceLanguage,
  languageFor,
  buildProviderRequest,
  buildBatchProviderRequest,
  parseProviderResponse,
  parseBatchProviderResponse,
  publicError,
  metaFor,
  handleRequest,
  handleBatchRequest,
  fetchAnonymous,
  fetchAnonymousBatch,
  MAX_BATCH_ITEMS,
  MAX_BATCH_CHARS,
}

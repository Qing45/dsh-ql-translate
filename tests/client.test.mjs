import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

let captured
globalThis.window = {
  __ModuleLoader__: {
    load(spec) { captured = spec },
  },
}

await import('../client.js')
const module = captured.factory((name) => {
  if (name === 'react') {
    return {
      createElement() {},
      useState() {},
      useEffect() {},
      useRef() {},
      useCallback() {},
      Fragment: Symbol('Fragment'),
    }
  }
  throw new Error(`unexpected runtime require: ${name}`)
})
const core = module.__test

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function fakeResponse(value) {
  return Promise.resolve({
    ok: true,
    json: async () => ({ ok: true, value }),
  })
}

function memoryAdapter(blocks) {
  const adapter = {
    mode: 'original',
    applied: [],
    originalCalls: 0,
    translatedCalls: 0,
    async collect() { return blocks },
    async apply(block, translated) {
      adapter.mode = 'translated'
      adapter.applied.push([block.core, translated])
    },
    async showOriginal() {
      adapter.mode = 'original'
      adapter.originalCalls += 1
    },
    async showTranslated() {
      adapter.mode = 'translated'
      adapter.translatedCalls += 1
    },
  }
  return adapter
}

function configureRuntime(overrides = {}) {
  Object.assign(core.runtime, {
    provider: 'bing',
    targetLanguage: 'zh-CN',
    maxTextChars: 4000,
    maxBatchItems: 200,
    maxBatchChars: 24000,
    batchProviders: [],
    batchConcurrency: 3,
    singleConcurrency: 1,
  }, overrides)
}

test('package metadata has a unique short name and a DSH 0.4 range', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-ql-translate')
  assert.equal(pkg.engines.dsh, '^0.4.0-rc.2')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.exports['./client'])
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('icon.svg'))
  for (const locale of ['zh', 'en']) {
    const data = JSON.parse(readFileSync(join(root, 'locale', `${locale}.json`), 'utf8'))
    assert.ok(data.meta.title)
    assert.match(data.meta.description, /Bing|Google/)
    assert.match(data.meta.description, /不消耗|no model quota/i)
  }
})

test('only Bing and Google are accepted providers', () => {
  core.runtime.stored = 'bing'
  core.setProvider('llm')
  assert.equal(core.getProvider(), 'bing')
  core.setProvider('google')
  assert.equal(core.getProvider(), 'google')
  core.setProvider('bing')
  assert.equal(core.getProvider(), 'bing')
})

test('splitText keeps short text intact and recombines long text exactly', () => {
  assert.deepEqual(core.splitText('Hello world', 4000), [{ text: 'Hello world', suffix: '' }])
  const original = `${'alpha beta gamma delta '.repeat(420)}tail`
  const parts = core.splitText(original, 4000)
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.ok(part.text.length <= 4000)
    assert.notEqual(part.text, '')
  }
  assert.equal(parts.map(part => part.text + part.suffix).join(''), original)
})

test('splitText never cuts a surrogate pair in half', () => {
  const original = '😀'.repeat(6000)
  const parts = core.splitText(original, 1001)
  assert.ok(parts.length > 1)
  for (const part of parts) {
    assert.ok(part.text.length <= 1001)
    assert.equal(part.text, part.text.toWellFormed())
  }
  assert.equal(parts.map(part => part.text + part.suffix).join(''), original)
})

test('trimmedWhitespace separates edges and preserves the core', () => {
  assert.deepEqual(core.trimmedWhitespace('  Hello world  '), { lead: '  ', core: 'Hello world', trail: '  ' })
  assert.deepEqual(core.trimmedWhitespace('   '), { lead: '   ', core: '', trail: '' })
})

test('comparison of page languages hides Chinese pages without hiding English pages', () => {
  assert.equal(core.classifyPageLanguage({ lang: 'zh-CN', sample: 'Hello world' }), 'target')
  assert.equal(core.classifyPageLanguage({ lang: '', sample: '这是一个中文页面，用来测试语言识别是否正常显示按钮。' }), 'target')
  assert.equal(core.classifyPageLanguage({ lang: 'en', sample: 'This is an English documentation page about translation.' }), 'foreign')
  assert.equal(core.classifyPageLanguage(null), 'unknown')
})

test('TranslationRun translates once, reuses duplicate text and restores the original', async () => {
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.text)
    return fakeResponse(`译:${body.text}`)
  }
  configureRuntime()
  const blocks = [
    { lead: ' ', core: 'Hello', trail: ' ', original: ' Hello ' },
    { lead: '', core: 'Hello', trail: '', original: 'Hello' },
    { lead: '', core: 'World', trail: '', original: 'World' },
  ]
  const adapter = memoryAdapter(blocks)
  const states = []
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: s => states.push(s) })
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 3)
  assert.equal(run.snapshot().total, 3)
  assert.deepEqual(calls, ['Hello', 'World'])
  assert.deepEqual(blocks.map(b => b.translated), [' 译:Hello ', '译:Hello', '译:World'])
  assert.equal(adapter.mode, 'translated')
  await run.toggleView()
  assert.equal(run.snapshot().view, 'original')
  assert.equal(adapter.mode, 'original')
  await run.toggleView()
  assert.equal(run.snapshot().view, 'translated')
  assert.equal(adapter.mode, 'translated')
  assert.equal(calls.length, 2)
})

test('failed block keeps the original and retry only requests unfinished blocks', async () => {
  let failWorld = true
  const calls = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.text)
    if (body.text === 'World' && failWorld) {
      return { ok: false, json: async () => ({ ok: false, error: { code: 'TRANSLATION_HTTP_ERROR' } }) }
    }
    return fakeResponse(`译:${body.text}`)
  }
  configureRuntime()
  const blocks = [
    { lead: '', core: 'Hello', trail: '', original: 'Hello' },
    { lead: '', core: 'World', trail: '', original: 'World' },
  ]
  const adapter = memoryAdapter(blocks)
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'failed')
  assert.equal(run.snapshot().errorCode, 'TRANSLATION_HTTP_ERROR')
  assert.equal(run.snapshot().view, 'original')
  assert.equal(adapter.mode, 'original')
  assert.equal(adapter.originalCalls, 1)
  assert.deepEqual(calls, ['Hello', 'World'])
  failWorld = false
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(adapter.mode, 'translated')
  assert.deepEqual(calls, ['Hello', 'World', 'World'])
})

test('cancel aborts requests, keeps partial results and can resume', async () => {
  const gate = deferred()
  const started = deferred()
  let callCount = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    callCount += 1
    if (body.text === 'Second') {
      started.resolve()
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        gate.promise.then(() => resolve({ ok: true, json: async () => ({ ok: true, value: '译:Second' }) }))
      })
    }
    return fakeResponse(`译:${body.text}`)
  }
  configureRuntime()
  const blocks = [
    { lead: '', core: 'First', trail: '', original: 'First' },
    { lead: '', core: 'Second', trail: '', original: 'Second' },
    { lead: '', core: 'Third', trail: '', original: 'Third' },
  ]
  const adapter = memoryAdapter(blocks)
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: () => {} })
  const running = run.start()
  await started.promise
  run.cancel()
  await running
  assert.equal(run.snapshot().status, 'cancelled')
  assert.equal(run.snapshot().done, 1)
  assert.equal(blocks[0].translated, '译:First')
  assert.equal(blocks[1].translated, undefined)
  gate.resolve()
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    callCount += 1
    return fakeResponse(`译:${body.text}`)
  }
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 3)
  assert.equal(callCount, 4)
})

test('numbers-only or punctuation-only blocks are not requested', async () => {
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push(JSON.parse(init.body).text)
    return fakeResponse('x')
  }
  configureRuntime()
  const blocks = [
    { lead: '', core: '12345', trail: '', original: '12345' },
    { lead: '', core: '!!!', trail: '', original: '!!!' },
    { lead: '', core: 'Hello', trail: '', original: 'Hello' },
  ]
  const adapter = memoryAdapter(blocks)
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().total, 1)
  assert.deepEqual(calls, ['Hello'])
})

test('better-sidebar adapter registers only a Markdown tab action and cleans up', async () => {
  let dependencies
  let injectCallback
  let effectCleanup
  let seatDisposed = 0
  let actionDisposed = 0
  let descriptor
  const bsb = {
    registerTabAction(value) {
      descriptor = value
      return () => { actionDisposed += 1 }
    },
  }
  const ctx = {
    inject(list, callback) {
      dependencies = list
      injectCallback = callback
      return { dispose() { seatDisposed += 1 } }
    },
    effect(fn) { effectCleanup = fn() },
  }
  core.registerBetterSidebarAdapter(ctx)
  assert.deepEqual(dependencies, ['betterSidebar'])
  assert.equal(typeof injectCallback, 'function')
  const cleanup = injectCallback({ get: name => name === 'betterSidebar' ? bsb : undefined })
  assert.equal(descriptor.id, 'dsh-ql-translate:better-sidebar')
  assert.equal(descriptor.label, '翻译')
  assert.equal(descriptor.when({ path: '/tmp/note.md', isDir: false }), true)
  assert.equal(descriptor.when({ path: '/tmp/note.markdown', isDir: false }), true)
  assert.equal(descriptor.when({ path: '/tmp/note.pdf', isDir: false }), false)
  assert.equal(descriptor.when({ path: '/tmp/note.md', isDir: true }), false)
  let failure = null
  await descriptor.run({ path: '/tmp/note.md', isDir: false, fail(message) { failure = message } })
  assert.match(failure, /找不到当前 Markdown 编辑器/)
  cleanup()
  assert.equal(actionDisposed, 1)
  effectCleanup()
  assert.equal(seatDisposed, 1)
})

test('BSB surface matching accepts the exact title and rejects other files', () => {
  const surface = {
    querySelectorAll(selector) {
      assert.equal(selector, 'input')
      return [{
        value: 'docs/note.md',
        getAttribute(name) { return name === 'title' ? '/workspace/docs/note.md' : null },
      }]
    },
  }
  assert.equal(core.bsbSurfaceMatchesPath(surface, '/workspace/docs/note.md'), true)
  assert.equal(core.bsbSurfaceMatchesPath(surface, '/other/docs/note.md'), true)
  assert.equal(core.bsbSurfaceMatchesPath(surface, '/workspace/docs/other.md'), false)
  assert.equal(core.bsbSurfaceMatchesPath(surface, '/workspace/docs/note.pdf'), false)
})

test('BSB header action label follows run state and current view', () => {
  const withState = (status, view = 'original', done = 0) => ({ state: { status, view, done } })
  assert.equal(core.bsbViewLabel(withState('idle')), '翻译')
  assert.equal(core.bsbViewLabel(withState('running', 'translated')), '查看原文')
  assert.equal(core.bsbViewLabel(withState('done', 'translated')), '查看原文')
  assert.equal(core.bsbViewLabel(withState('done', 'original')), '查看译文')
  assert.equal(core.bsbViewLabel(withState('failed')), '重试翻译')
  assert.equal(core.bsbViewLabel(withState('cancelled', 'translated', 2)), '继续翻译')
})

function makePersistentDom(texts) {
  const state = {
    texts: [...texts],
    applied: [],
    originalCalls: 0,
    translatedCalls: 0,
    adapter: null,
  }
  state.adapter = {
    async collect() {
      return texts.map((text, index) => {
        const { lead, core: body, trail } = core.trimmedWhitespace(text)
        return { kind: 'test-text', id: index, original: text, lead, core: body, trail }
      })
    },
    async apply(block, translated) {
      block.translated = translated
      state.texts[block.id] = translated
      state.applied.push([block.core, translated])
    },
    async showOriginal(blocks) {
      state.originalCalls += 1
      for (const block of blocks) state.texts[block.id] = block.original
    },
    async showTranslated(blocks) {
      state.translatedCalls += 1
      for (const block of blocks) state.texts[block.id] = block.translated ?? block.original
    },
  }
  return state
}

function persistentIdentity(name) {
  return { key: name, sessionId: 'session-1', tabId: 'tab-1', hostId: '', path: '/tmp/note.md' }
}

test('document run keeps its translations after detach and reattach', async () => {
  configureRuntime()
  globalThis.fetch = async (_url, init) => fakeResponse(`译:${JSON.parse(init.body).text}`)
  const identity = persistentIdentity('doc-persist-1')
  const record = core.createDocumentRun(identity, 'bing')
  const domA = makePersistentDom(['Hello', 'World'])
  const attachmentA = await record.adapter.attach(domA.adapter)
  assert.equal(attachmentA.mapped, 0)
  await record.controller.start()
  assert.equal(record.state.status, 'done')
  assert.deepEqual(domA.texts, ['译:Hello', '译:World'])
  record.adapter.detach(attachmentA.attachment)

  const domB = makePersistentDom(['Hello', 'World'])
  const attachmentB = await record.adapter.attach(domB.adapter)
  assert.equal(attachmentB.mapped, 2)
  assert.deepEqual(domB.texts, ['译:Hello', '译:World'])
  await record.controller.toggleView()
  assert.equal(record.state.view, 'original')
  assert.deepEqual(domB.texts, ['Hello', 'World'])
  await record.controller.toggleView()
  assert.equal(record.state.view, 'translated')
  assert.deepEqual(domB.texts, ['译:Hello', '译:World'])
  core.disposeDocumentRun(record, true)
  assert.equal(core.documentRuns.has(identity.key), false)
})

test('document translation continues while detached and reaches the reattached DOM', async () => {
  configureRuntime()
  const started = deferred()
  const gate = deferred()
  globalThis.fetch = async (_url, init) => {
    const text = JSON.parse(init.body).text
    if (text === 'World') {
      started.resolve()
      return new Promise((resolve) => {
        gate.promise.then(() => resolve({
          ok: true,
          json: async () => ({ ok: true, value: '译:World' }),
        }))
      })
    }
    return fakeResponse(`译:${text}`)
  }
  const identity = persistentIdentity('doc-persist-2')
  const record = core.createDocumentRun(identity, 'bing')
  const domA = makePersistentDom(['Hello', 'World'])
  const attachmentA = await record.adapter.attach(domA.adapter)
  const running = record.controller.start()
  await started.promise
  record.adapter.detach(attachmentA.attachment)
  assert.equal(record.state.status, 'running')

  const domB = makePersistentDom(['Hello', 'World'])
  await record.adapter.attach(domB.adapter)
  gate.resolve()
  await running
  assert.equal(record.state.status, 'done')
  assert.deepEqual(domB.texts, ['译:Hello', '译:World'])
  core.disposeDocumentRun(record, true)
})

test('logical-to-DOM mapping keeps duplicate occurrences distinct', () => {
  const logical = [{ core: 'A' }, { core: 'A' }, { core: 'B' }]
  const dom = [{ core: 'A' }, { core: 'B' }, { core: 'A' }]
  const mapping = core.mapLogicalToDom(logical, dom)
  assert.equal(mapping.get(logical[0]), dom[0])
  assert.equal(mapping.get(logical[1]), dom[2])
  assert.equal(mapping.get(logical[2]), dom[1])
})

test('reattaching to different document text marks the old run as stale', async () => {
  configureRuntime()
  globalThis.fetch = async (_url, init) => fakeResponse(`译:${JSON.parse(init.body).text}`)
  const identity = persistentIdentity('doc-persist-stale')
  const record = core.createDocumentRun(identity, 'bing')
  const domA = makePersistentDom(['Hello'])
  const attachmentA = await record.adapter.attach(domA.adapter)
  await record.controller.start()
  record.adapter.detach(attachmentA.attachment)
  const domB = makePersistentDom(['Completely different content'])
  const result = await record.adapter.attach(domB.adapter)
  assert.equal(result.stale, true)
  assert.equal(result.mapped, 0)
  assert.deepEqual(domB.texts, ['Completely different content'])
  core.disposeDocumentRun(record, true)
})

test('Bing batch request translates many blocks in one call and reuses duplicates', async () => {
  configureRuntime({ batchProviders: ['bing'], singleConcurrency: 1 })
  const requests = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    if (body.action !== 'translateBatch') throw new Error('unexpected single request')
    return fakeResponse(body.texts.map(text => `译:${text}`))
  }
  const blocks = ['Hello', 'World', 'Hello', 'Again'].map(core => ({
    lead: '', core, trail: '', original: core,
  }))
  const adapter = memoryAdapter(blocks)
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 4)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].action, 'translateBatch')
  assert.equal(requests[0].provider, 'bing')
  assert.deepEqual(requests[0].texts, ['Hello', 'World', 'Again'])
  assert.deepEqual(blocks.map(block => block.translated), ['译:Hello', '译:World', '译:Hello', '译:Again'])
})

test('batch splitting honors both the item and character limits', async () => {
  const sizes = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    sizes.push(body.texts.length)
    return fakeResponse(body.texts.map(text => `译:${text}`))
  }
  const makeBlocks = texts => texts.map(core => ({ lead: '', core, trail: '', original: core }))

  configureRuntime({ batchProviders: ['bing'], maxBatchItems: 2, maxBatchChars: 100, batchConcurrency: 1 })
  const byItems = makeBlocks(['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'])
  const runItems = new core.TranslationRun({ adapter: memoryAdapter(byItems), provider: 'bing', onState: () => {} })
  await runItems.start()
  assert.deepEqual(sizes, [2, 2, 1])
  assert.equal(runItems.snapshot().status, 'done')

  sizes.length = 0
  configureRuntime({ batchProviders: ['bing'], maxBatchItems: 30, maxBatchChars: 13, batchConcurrency: 1 })
  const byChars = makeBlocks(['AAAAAA', 'BBBBBB', 'CCCCCC', 'DDDDDD'])
  const runChars = new core.TranslationRun({ adapter: memoryAdapter(byChars), provider: 'bing', onState: () => {} })
  await runChars.start()
  assert.deepEqual(sizes, [2, 2])
  assert.equal(runChars.snapshot().status, 'done')
})

test('batch requests never exceed the configured concurrency', async () => {
  configureRuntime({ batchProviders: ['bing'], batchConcurrency: 3, singleConcurrency: 1 })
  let active = 0
  let peak = 0
  let requests = 0
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests += 1
    active += 1
    peak = Math.max(peak, active)
    await new Promise(resolve => setTimeout(resolve, 20))
    active -= 1
    return fakeResponse(body.texts.map(text => `译:${text}`))
  }
  const blocks = Array.from({ length: 8 }, (_, index) => ({
    lead: '', core: `Sentence ${index}`, trail: '', original: `Sentence ${index}`,
  }))
  const run = new core.TranslationRun({ adapter: memoryAdapter(blocks), provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 8)
  assert.equal(requests, 1)
  assert.equal(peak, 1)

  configureRuntime({ batchProviders: ['bing'], maxBatchItems: 1, batchConcurrency: 3, singleConcurrency: 1 })
  active = 0
  peak = 0
  requests = 0
  const moreBlocks = Array.from({ length: 8 }, (_, index) => ({
    lead: '', core: `Sentence ${index}`, trail: '', original: `Sentence ${index}`,
  }))
  const runMany = new core.TranslationRun({ adapter: memoryAdapter(moreBlocks), provider: 'bing', onState: () => {} })
  await runMany.start()
  assert.equal(runMany.snapshot().status, 'done')
  assert.equal(requests, 8)
  assert.equal(peak, 3)
})

test('batch progress is reported once per batch instead of once per block', async () => {
  configureRuntime({ batchProviders: ['bing'], maxBatchItems: 2, batchConcurrency: 1 })
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    return fakeResponse(body.texts.map(text => `译:${text}`))
  }
  const blocks = ['One', 'Two', 'Three', 'Four', 'Five'].map(core => ({
    lead: '', core, trail: '', original: core,
  }))
  const states = []
  const run = new core.TranslationRun({
    adapter: memoryAdapter(blocks),
    provider: 'bing',
    onState: state => states.push(state),
  })
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 5)
  assert.equal(states.filter(state => state.status === 'running').length, 4)
  assert.equal(states.at(-1).status, 'done')
})

test('web adapter batches per-block applies into shared injection calls', async () => {
  const calls = []
  const webview = {
    async executeJavaScript(code) {
      calls.push(code)
      return true
    },
  }
  const adapter = core.createWebAdapter(webview)

  await adapter.apply({ id: 3 }, '译文三')
  await adapter.apply({ id: 9 }, '译文九')
  await new Promise(resolve => setTimeout(resolve, 35))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('applyMany'))
  assert.ok(calls[0].includes('译文三'))
  assert.ok(calls[0].includes('译文九'))

  calls.length = 0
  await adapter.apply({ id: 1 }, '译文一')
  await adapter.showTranslated()
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('applyMany'))
  assert.ok(calls[0].includes('show("translated")'))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls.length, 1)

  calls.length = 0
  await adapter.apply({ id: 2 }, '译文二')
  await adapter.showOriginal()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('show("original")'))
  assert.equal(calls[0].includes('applyMany'), false)
})

test('malformed batch response falls back to individual requests', async () => {
  configureRuntime({ batchProviders: ['bing'], singleConcurrency: 1 })
  const actions = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    actions.push(body.action)
    if (body.action === 'translateBatch') return fakeResponse(['only-one-value'])
    if (body.action === 'translate') return fakeResponse(`译:${body.text}`)
    throw new Error('unexpected action')
  }
  const blocks = ['Hello', 'World'].map(core => ({ lead: '', core, trail: '', original: core }))
  const run = new core.TranslationRun({ adapter: memoryAdapter(blocks), provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 2)
  assert.deepEqual(actions, ['translateBatch', 'translate', 'translate'])
  assert.deepEqual(blocks.map(block => block.translated), ['译:Hello', '译:World'])
})

test('batch timeout fails without fanning out into individual requests', async () => {
  configureRuntime({ batchProviders: ['bing'], singleConcurrency: 1 })
  const actions = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    actions.push(body.action)
    return { ok: false, json: async () => ({ ok: false, error: { code: 'TRANSLATION_TIMEOUT' } }) }
  }
  const blocks = ['Hello', 'World'].map(core => ({ lead: '', core, trail: '', original: core }))
  const adapter = memoryAdapter(blocks)
  const run = new core.TranslationRun({ adapter, provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'failed')
  assert.equal(run.snapshot().errorCode, 'TRANSLATION_TIMEOUT')
  assert.deepEqual(actions, ['translateBatch'])
  assert.equal(adapter.mode, 'original')
  assert.equal(blocks.every(block => block.translated === undefined), true)
})

test('retrying a failed batch keeps completed batches and only resends the rest', async () => {
  configureRuntime({ batchProviders: ['bing'], maxBatchItems: 2, batchConcurrency: 1, singleConcurrency: 1 })
  let failSecond = true
  const batches = []
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    batches.push(body.texts)
    if (failSecond && body.texts.includes('Charlie')) {
      return { ok: false, json: async () => ({ ok: false, error: { code: 'TRANSLATION_TIMEOUT' } }) }
    }
    return fakeResponse(body.texts.map(text => `译:${text}`))
  }
  const blocks = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map(core => ({
    lead: '', core, trail: '', original: core,
  }))
  const run = new core.TranslationRun({ adapter: memoryAdapter(blocks), provider: 'bing', onState: () => {} })
  await run.start()
  assert.equal(run.snapshot().status, 'failed')
  assert.equal(run.snapshot().done, 2)
  assert.equal(blocks[0].translated, '译:Alpha')
  assert.equal(blocks[1].translated, '译:Bravo')
  assert.equal(blocks[2].translated, undefined)
  assert.equal(blocks[3].translated, undefined)

  failSecond = false
  await run.start()
  assert.equal(run.snapshot().status, 'done')
  assert.equal(run.snapshot().done, 4)
  assert.deepEqual(batches, [['Alpha', 'Bravo'], ['Charlie', 'Delta'], ['Charlie', 'Delta']])
})

test('client meta enables Bing batching and applies the host limits', async () => {
  core.resetMetaForTest()
  configureRuntime({ batchProviders: [] })
  core.runtime.stored = undefined
  const originalFetch = globalThis.fetch
  let action
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    action = body.action
    return fakeResponse({
      defaultProvider: 'bing',
      defaultTargetLanguage: 'zh-CN',
      maxTextChars: 4000,
      maxBatchItems: 75,
      maxBatchChars: 18000,
      batchProviders: ['bing', 'llm'],
    })
  }
  try {
    await core.loadMeta()
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(action, 'meta')
  assert.deepEqual(core.runtime.batchProviders, ['bing'])
  assert.equal(core.runtime.maxBatchItems, 75)
  assert.equal(core.runtime.maxBatchChars, 18000)
})

test('browser toolbar control sits left of the external button and reserves address space', () => {
  const inputRect = { top: 38, bottom: 66, left: 96, right: 610, width: 514, height: 28 }
  const actionRect = { top: 38, bottom: 66, left: 614, right: 642, width: 28, height: 28 }
  const layout = core.browserControlLayout({ inputRect, actionRect, windowWidth: 648 })
  assert.equal(layout.inToolbar, true)
  assert.equal(layout.height, 28)
  assert.equal(layout.top, 38)
  assert.equal(layout.right, 38)
  assert.equal(layout.reserve, 46)
  assert.equal(core.BROWSER_TOOLBAR_CONTROL_WIDTH, 42)
  assert.equal(core.BROWSER_ADDRESS_RESERVE, 46)

  const controlLeft = 648 - layout.right - core.BROWSER_TOOLBAR_CONTROL_WIDTH
  const addressBoxRight = actionRect.left - layout.reserve - 4
  assert.equal(controlLeft, 568)
  assert.equal(addressBoxRight, 564)
  assert.equal(controlLeft - addressBoxRight, 4)
  assert.equal(actionRect.left - (controlLeft + core.BROWSER_TOOLBAR_CONTROL_WIDTH), 4)
})

test('browser control keeps the old in-address position when no external button exists', () => {
  const inputRect = { top: 38, bottom: 66, left: 96, right: 610, width: 514, height: 28 }
  const layout = core.browserControlLayout({ inputRect, actionRect: null, windowWidth: 648 })
  assert.equal(layout.inToolbar, false)
  assert.equal(layout.height, 22)
  assert.equal(layout.top, 41)
  assert.equal(layout.left, 572)
  assert.equal(layout.reserve, 0)
})

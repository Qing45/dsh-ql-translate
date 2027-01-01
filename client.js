/** Client half of dsh-ql-translate: native sidebar document action, browser toolbar control, and better-sidebar adapter. */
// Client HMR probe: re-applied when the plugin is recomposed.
window.__ModuleLoader__.load({
  id: 'dsh-ql-translate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const useLayoutEffect = React.useLayoutEffect || React.useEffect
    const STORAGE_KEY = 'dsh-ql-translate.provider'
    const PROVIDERS = ['bing', 'google']
    const PROVIDER_LABEL = { bing: 'Bing', google: 'Google' }
    const LETTER_RE = /\p{L}/u
    const CJK_RE = /[\u3400-\u9fff]/g
    const LATIN_RE = /[A-Za-z]/g
    const SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK',
      'PRE', 'CODE', 'KBD', 'SAMP', 'VAR', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
      'BUTTON', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO',
    ])
    const ERROR_TEXT = {
      NO_TEXT: '没有可翻译的文字（可能是扫描版，或文档仍在加载）',
      UNSUPPORTED_DOCUMENT: '当前格式暂不支持翻译',
      WEB_INJECT_UNAVAILABLE: '无法访问侧边栏网页内容',
      HOST_UNAVAILABLE: '无法连接翻译服务，请确认插件已启用',
      BAD_RESPONSE: '翻译服务返回了无法识别的结果',
      TRANSLATION_TIMEOUT: '翻译超时，请重试',
      TRANSLATION_HTTP_ERROR: '免费机翻服务暂时不可用，请重试或换用另一个引擎',
      TRANSLATION_INVALID_RESPONSE: '免费机翻返回异常，请重试',
      TRANSLATION_RESPONSE_LIMIT: '机翻返回内容过大',
      TRANSLATION_REQUEST_FAILED: '网络请求失败，请检查网络后重试',
      TRANSLATION_TEXT_LIMIT: '内容超出单次翻译长度上限',
      TRANSLATION_BATCH_UNSUPPORTED: '当前免费引擎不支持批量翻译',
      TRANSLATION_INVALID_PROVIDER: '只允许 Bing 或 Google 免费机翻',
      TRANSLATION_INVALID_LANGUAGE: '不支持的目标语言',
      TRANSLATION_CANCELLED: '已取消翻译',
      METHOD_NOT_ALLOWED: '请求方式不正确',
      BAD_REQUEST: '请求无效',
    }
    const IDLE_STATE = Object.freeze({
      status: 'idle', view: 'original', done: 0, total: 0, errorCode: null, provider: 'bing',
    })
    const BATCH_FALLBACK_CODES = new Set([
      'TRANSLATION_INVALID_RESPONSE',
      'TRANSLATION_HTTP_ERROR',
      'TRANSLATION_TEXT_LIMIT',
      'TRANSLATION_BATCH_UNSUPPORTED',
      'BAD_RESPONSE',
    ])
    function trimmedWhitespace(text) {
      const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)
      if (m === null) return { lead: '', core: text, trail: '' }
      return { lead: m[1], core: m[2], trail: m[3] }
    }
    const hasWord = text => LETTER_RE.test(text)
    // Split to the per-request bound, preserving whitespace separators and UTF-16 surrogate pairs.
    function splitText(text, maxChars) {
      const limit = Number.isFinite(maxChars) && maxChars >= 2 ? maxChars : 4000
      const parts = []
      let rest = text
      while (rest.length > limit) {
        let cut = limit
        if (/[\uD800-\uDBFF]/.test(rest.charAt(cut - 1))) cut -= 1
        if (cut < 1) cut = limit
        const whitespace = rest.slice(0, cut).search(/\s+\S*$/)
        if (whitespace > 0) cut = whitespace
        const source = rest.slice(0, cut)
        rest = rest.slice(cut)
        const suffix = rest.match(/^\s+/)?.[0] ?? ''
        rest = rest.slice(suffix.length)
        parts.push({ text: source, suffix })
      }
      parts.push({ text: rest, suffix: '' })
      return parts
    }
    function extractExtension(path) {
      const m = /\.([A-Za-z0-9]+)$/.exec(String(path || ''))
      return m === null ? '' : m[1].toLowerCase()
    }
    const isSupportedDocumentPath = path => ['md', 'markdown', 'pdf', 'docx'].includes(extractExtension(path))
    const isMarkdownPath = path => ['md', 'markdown'].includes(extractExtension(path))
    class QlError extends Error {
      constructor(code) {
        super(ERROR_TEXT[code] || '翻译失败')
        this.name = 'QlError'
        this.code = code
      }
    }
    function errorCodeOf(error) {
      if (error instanceof QlError) return error.code
      if (error && typeof error.code === 'string' && ERROR_TEXT[error.code]) return error.code
      if (error && error.name === 'AbortError') return 'TRANSLATION_CANCELLED'
      return 'TRANSLATION_REQUEST_FAILED'
    }
    const errorMessage = code => ERROR_TEXT[code] || '翻译失败'

    // Runtime settings and authenticated host bridge
    function readStoredProvider() {
      try {
        const value = globalThis.localStorage?.getItem(STORAGE_KEY)
        if (PROVIDERS.includes(value)) return value
      } catch {
        // Storage can be unavailable in private or deserialized contexts.
      }
      return undefined
    }
    const runtime = {
      provider: readStoredProvider() || 'bing',
      stored: readStoredProvider(),
      defaultProvider: 'bing',
      targetLanguage: 'zh-CN',
      maxTextChars: 4000,
      maxBatchItems: 200,
      maxBatchChars: 24000,
      batchProviders: [],
      batchConcurrency: 3,
      singleConcurrency: 2,
      metaLoaded: false,
    }
    const providerListeners = new Set()
    let metaPromise
    function notifyProvider() {
      for (const listener of Array.from(providerListeners)) {
        try { listener() } catch { /* a listener cannot break the runtime */ }
      }
    }
    function setProvider(provider) {
      if (!PROVIDERS.includes(provider) || runtime.provider === provider) return
      runtime.provider = provider
      runtime.stored = provider
      try { globalThis.localStorage?.setItem(STORAGE_KEY, provider) } catch { /* non-persistent */ }
      notifyProvider()
    }
    function apiUrl(path) {
      try {
        return new URL(path, globalThis.document?.baseURI || globalThis.location?.href || 'http://localhost/').href
      } catch {
        return path
      }
    }
    function combineSignals(signal, timeoutMs) {
      const timeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined
      if (signal !== undefined && timeout !== undefined && typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
      return signal || timeout
    }
    async function rpc(payload, signal) {
      let response
      try {
        response = await fetch(apiUrl('ql-translate/api'), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: combineSignals(signal, 20_000),
        })
      } catch (error) {
        if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
        throw new QlError('HOST_UNAVAILABLE')
      }
      let body
      try {
        body = await response.json()
      } catch {
        throw new QlError('BAD_RESPONSE')
      }
      if (!response.ok || body?.ok !== true) {
        const code = typeof body?.error?.code === 'string' && ERROR_TEXT[body.error.code]
          ? body.error.code
          : 'TRANSLATION_REQUEST_FAILED'
        throw new QlError(code)
      }
      return body.value
    }
    function loadMeta() {
      if (metaPromise === undefined) {
        metaPromise = rpc({ action: 'meta' }).then((value) => {
          if (value && typeof value === 'object') {
            runtime.defaultProvider = value.defaultProvider === 'google' ? 'google' : 'bing'
            runtime.targetLanguage = typeof value.defaultTargetLanguage === 'string' && value.defaultTargetLanguage
              ? value.defaultTargetLanguage
              : 'zh-CN'
            runtime.maxTextChars = Number.isFinite(value.maxTextChars) && value.maxTextChars >= 2
              ? value.maxTextChars
              : 4000
            runtime.maxBatchItems = Number.isFinite(value.maxBatchItems) && value.maxBatchItems >= 1
              ? Math.floor(value.maxBatchItems)
              : 200
            runtime.maxBatchChars = Number.isFinite(value.maxBatchChars) && value.maxBatchChars >= 2
              ? Math.floor(value.maxBatchChars)
              : 24000
            runtime.batchProviders = Array.isArray(value.batchProviders)
              ? value.batchProviders.filter(entry => PROVIDERS.includes(entry))
              : []
            if (runtime.stored === undefined) runtime.provider = runtime.defaultProvider
          }
          runtime.metaLoaded = true
          notifyProvider()
          return runtime
        }).catch((error) => {
          runtime.metaLoaded = true
          metaPromise = undefined
          throw error
        })
      }
      return metaPromise
    }
    function useProvider() {
      const [provider, setProviderState] = useState(runtime.provider)
      useEffect(() => {
        const update = () => setProviderState(runtime.provider)
        providerListeners.add(update)
        update()
        return () => { providerListeners.delete(update) }
      }, [])
      return provider
    }

    // Translation run: one controller per open document or browser page
    class TranslationRun {
      constructor({ adapter, provider, onState }) {
        this.adapter = adapter
        this.provider = provider
        this.onState = onState
        this.blocks = null
        this.total = 0
        this.done = 0
        this.cache = new Map()
        this.abortController = null
        this.disposed = false
        this.state = { ...IDLE_STATE, provider }
      }
      emit(partial) {
        this.state = { ...this.state, ...partial }
        if (!this.disposed) this.onState(this.state)
      }
      snapshot() {
        return { ...this.state }
      }
      async runPool(tasks, limit, signal) {
        if (tasks.length === 0) return
        const width = Math.max(1, Math.min(
          Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1,
          tasks.length,
        ))
        let nextIndex = 0
        let failure
        const worker = async () => {
          while (true) {
            if (failure !== undefined) return
            if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
            const index = nextIndex
            nextIndex += 1
            if (index >= tasks.length) return
            try {
              await tasks[index]()
            } catch (error) {
              if (failure === undefined) failure = error
              return
            }
          }
        }
        const results = await Promise.allSettled(Array.from({ length: width }, () => worker()))
        if (failure !== undefined) throw failure
        const rejected = results.find(result => result.status === 'rejected')
        if (rejected !== undefined) throw rejected.reason
      }
      // Pack pending parts into Bing batches (<=200 items, <=runtime.maxBatchChars);
      // identical parts share a unit, and texts are still split to maxTextChars first.
      buildPendingPlans() {
        const plans = []
        const units = new Map()
        for (const block of this.blocks || []) {
          if (block.translated !== undefined) continue
          const parts = splitText(block.core, runtime.maxTextChars)
          const plan = { block, parts, pending: 0 }
          for (const part of parts) {
            if (!part.text.trim()) continue
            if (this.cache.has(part.text)) continue
            plan.pending += 1
            let unit = units.get(part.text)
            if (unit === undefined) {
              unit = { text: part.text, plans: new Map() }
              units.set(part.text, unit)
            }
            unit.plans.set(plan, (unit.plans.get(plan) || 0) + 1)
          }
          plans.push(plan)
        }
        return { plans, units: Array.from(units.values()) }
      }
      async commitPlan(plan, signal) {
        if (!plan || plan.pending > 0 || plan.block.translated !== undefined) return
        if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
        let output = ''
        for (const part of plan.parts) {
          if (!part.text.trim()) {
            output += part.text + part.suffix
            continue
          }
          const translated = this.cache.get(part.text)
          if (translated === undefined) return
          output += translated + part.suffix
        }
        const block = plan.block
        block.translated = block.lead + output + block.trail
        this.done += 1
        if (this.state.view === 'translated') await this.adapter.apply(block, block.translated)
      }
      async commitReady(plans, signal) {
        const before = this.done
        for (const plan of plans) {
          if (plan.pending === 0 && plan.block.translated === undefined) await this.commitPlan(plan, signal)
        }
        if (this.done !== before) this.emit({ done: this.done })
      }
      async completeUnits(units, values, plans, signal) {
        if (!Array.isArray(values) || values.length !== units.length || values.some(value => typeof value !== 'string')) throw new QlError('TRANSLATION_INVALID_RESPONSE')
        const before = this.done
        const affected = new Set()
        for (let index = 0; index < units.length; index += 1) {
          const unit = units[index]
          this.cache.set(unit.text, values[index])
          for (const [plan, count] of unit.plans) {
            plan.pending -= count
            if (plan.pending === 0) affected.add(plan)
          }
        }
        for (const plan of affected) await this.commitPlan(plan, signal)
        if (this.done !== before) this.emit({ done: this.done })
      }
      async translateUnitsIndividually(units, plans, signal, concurrency) {
        const tasks = units.map(unit => async () => {
          const translated = await rpc({
            action: 'translate',
            text: unit.text,
            provider: this.provider,
            targetLanguage: runtime.targetLanguage,
            sourceLanguage: 'auto',
          }, signal)
          if (typeof translated !== 'string') throw new QlError('TRANSLATION_INVALID_RESPONSE')
          await this.completeUnits([unit], [translated], plans, signal)
        })
        await this.runPool(tasks, concurrency, signal)
      }
      async translateBatchWithFallback(units, plans, signal) {
        let values
        try {
          values = await rpc({
            action: 'translateBatch',
            texts: units.map(unit => unit.text),
            provider: this.provider,
            targetLanguage: runtime.targetLanguage,
            sourceLanguage: 'auto',
          }, signal)
          if (!Array.isArray(values) || values.length !== units.length || values.some(value => typeof value !== 'string')) throw new QlError('TRANSLATION_INVALID_RESPONSE')
        } catch (error) {
          if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
          const code = errorCodeOf(error)
          if (!BATCH_FALLBACK_CODES.has(code)) throw error
          await this.translateUnitsIndividually(units, plans, signal, runtime.singleConcurrency)
          return
        }
        await this.completeUnits(units, values, plans, signal)
      }
      async translateUnitsBatched(units, plans, signal) {
        const maxItems = runtime.maxBatchItems >= 1 ? Math.floor(runtime.maxBatchItems) : 1
        const maxChars = runtime.maxBatchChars >= 2 ? Math.floor(runtime.maxBatchChars) : runtime.maxTextChars
        const batches = []
        let current = []
        let chars = 0
        for (const unit of units) {
          if (current.length > 0 && (current.length >= maxItems || chars + unit.text.length > maxChars)) {
            batches.push(current)
            current = []
            chars = 0
          }
          current.push(unit)
          chars += unit.text.length
        }
        if (current.length > 0) batches.push(current)
        const tasks = batches.map(batch => () => this.translateBatchWithFallback(batch, plans, signal))
        await this.runPool(tasks, runtime.batchConcurrency, signal)
      }
      async schedulePending(signal) {
        const { plans, units } = this.buildPendingPlans()
        await this.commitReady(plans, signal)
        if (signal?.aborted) throw new QlError('TRANSLATION_CANCELLED')
        if (units.length === 0) return
        const batchable = Array.isArray(runtime.batchProviders) && runtime.batchProviders.includes(this.provider)
        if (batchable) await this.translateUnitsBatched(units, plans, signal)
        else await this.translateUnitsIndividually(units, plans, signal, runtime.singleConcurrency)
        await this.commitReady(plans, signal)
      }
      async start() {
        if (this.disposed || this.state.status === 'running') return
        const abort = new AbortController()
        this.abortController = abort
        try {
          if (this.blocks === null) {
            const collected = await this.adapter.collect()
            if (this.disposed) return
            this.blocks = collected.filter(block => block.core && hasWord(block.core))
            this.total = this.blocks.length
            this.done = 0
          }
          if (!this.total) throw new QlError('NO_TEXT')
          this.emit({ status: 'running', view: 'translated', errorCode: null, total: this.total, done: this.done })
          await this.schedulePending(abort.signal)
          if (this.disposed) return
          if (abort.signal.aborted) throw new QlError('TRANSLATION_CANCELLED')
          if (this.state.view === 'translated') await this.adapter.showTranslated(this.blocks)
          this.emit({ status: 'done', errorCode: null, done: this.done })
        } catch (error) {
          if (this.disposed) return
          if (error instanceof QlError && error.code === 'TRANSLATION_CANCELLED' || abort.signal.aborted) {
            this.emit({ status: 'cancelled', errorCode: null, done: this.done })
            return
          }
          const code = errorCodeOf(error)
          this.emit({ status: 'failed', view: 'original', errorCode: code, done: this.done })
          try { await this.adapter.showOriginal(this.blocks || []) } catch { /* keep the original wherever possible */ }
        } finally {
          if (this.abortController === abort) this.abortController = null
        }
      }
      async toggleView() {
        if (this.state.status !== 'running' && this.state.status !== 'done' && this.state.status !== 'cancelled') return
        if (!this.blocks) return
        const view = this.state.view === 'translated' ? 'original' : 'translated'
        this.emit({ view })
        if (this.blocks) {
          if (view === 'original') await this.adapter.showOriginal(this.blocks)
          else await this.adapter.showTranslated(this.blocks)
        }
      }
      cancel() {
        this.abortController?.abort()
      }
      dispose(restore) {
        if (this.disposed) return
        this.disposed = true
        this.abortController?.abort()
        this.abortController = null
        if (restore && this.blocks) try { void Promise.resolve(this.adapter.showOriginal(this.blocks)).catch(() => {}) } catch { /* unmounted */ }
      }
    }

    // Document adapters: Markdown text nodes and native PDF / Word text layers
    function hasSkippedAncestor(element, boundary) {
      let node = element
      while (node && node !== boundary.parentElement) {
        if (node.nodeType === 1) {
          const tag = node.tagName ? node.tagName.toUpperCase() : ''
          if (SKIP_TAGS.has(tag)) return true
          if (node.isContentEditable) return true
          const editable = node.getAttribute?.('contenteditable')
          if (editable !== null && editable !== undefined && editable !== 'false') return true
          if (node.getAttribute?.('aria-hidden') === 'true') return true
          if (node.hasAttribute?.('hidden') || node.hasAttribute?.('data-qltr-skip')) return true
          const className = typeof node.className === 'string' ? node.className : ''
          if (/(^|\s)(katex|katex-display|MathJax|mjx-container|math-block|math-inline|cm-editor|cm-content|monaco-editor)(\s|$)/.test(className)) return true
        }
        if (node === boundary) break
        node = node.parentElement
      }
      return false
    }
    function isVisibleElement(element) {
      if (!element || !element.isConnected) return false
      try {
        const style = element.ownerDocument.defaultView.getComputedStyle(element)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
      } catch { /* fall back to layout boxes */ }
      return element.getClientRects().length > 0
    }
    function createDomTextAdapter(container) {
      const doc = container.ownerDocument
      return {
        async collect() {
          const blocks = []
          const walker = doc.createTreeWalker(container, 4)
          let node
          while ((node = walker.nextNode())) {
            const original = node.nodeValue || ''
            if (!original.trim()) continue
            const parent = node.parentElement
            if (!parent || !parent.isConnected) continue
            if (hasSkippedAncestor(parent, container)) continue
            if (!isVisibleElement(parent)) continue
            const { lead, core, trail } = trimmedWhitespace(original)
            if (!core.trim()) continue
            blocks.push({ kind: 'text-node', node, original, lead, core, trail })
          }
          return blocks
        },
        async apply(block, translated) {
          if (block.node.isConnected) block.node.nodeValue = translated
        },
        async showOriginal(blocks) {
          for (const block of blocks) {
            if (block.node.isConnected) block.node.nodeValue = block.original
          }
        },
        async showTranslated(blocks) {
          for (const block of blocks) {
            if (block.node.isConnected) block.node.nodeValue = block.translated ?? block.original
          }
        },
      }
    }
    function createPdfDomAdapter(pdfRoot) {
      const doc = pdfRoot.ownerDocument
      return {
        async collect() {
          const blocks = []
          const seen = new Set()
          for (const layer of pdfRoot.querySelectorAll('.textLayer')) {
            for (const span of layer.querySelectorAll('span')) {
              if (seen.has(span)) continue
              seen.add(span)
              if (span.classList?.contains('endOfContent')) continue
              let hasTextChild = false
              for (const child of span.children) {
                if ((child.textContent || '').trim()) { hasTextChild = true; break }
              }
              if (hasTextChild) continue
              const original = span.textContent || ''
              if (!original.trim()) continue
              const rect = span.getBoundingClientRect()
              if (rect.width <= 0 || rect.height <= 0) continue
              const { lead, core, trail } = trimmedWhitespace(original)
              if (!core.trim()) continue
              blocks.push({
                kind: 'pdf-span', node: span, original, lead, core, trail,
                originalStyle: span.getAttribute('style') || '',
                originalWidth: span.offsetWidth,
              })
            }
          }
          return blocks
        },
        async apply(block, translated) {
          const span = block.node
          if (!span.isConnected) return
          span.textContent = translated
          span.style.backgroundColor = '#ffffff'
          span.style.color = '#1f2328'
          span.style.setProperty('-webkit-text-fill-color', '#1f2328')
          span.style.textShadow = 'none'
          span.style.zIndex = '2'
          if (block.originalWidth > 0) span.style.minWidth = `${block.originalWidth}px`
        },
        async showOriginal(blocks) {
          for (const block of blocks) {
            const span = block.node
            if (!span.isConnected) continue
            span.textContent = block.original
            if (block.originalStyle) span.setAttribute('style', block.originalStyle)
            else span.removeAttribute('style')
          }
        },
        async showTranslated(blocks) {
          for (const block of blocks) {
            if (block.translated === undefined) {
              const span = block.node
              if (!span.isConnected) continue
              span.textContent = block.original
              if (block.originalStyle) span.setAttribute('style', block.originalStyle)
              else span.removeAttribute('style')
            } else {
              await this.apply(block, block.translated)
            }
          }
        },
      }
    }
    function createDocumentAdapter(root, absolutePath) {
      if (!root) return null
      const pdfRoot = root.querySelector('[data-pdf-preview]')
      if (pdfRoot) return createPdfDomAdapter(pdfRoot)
      if (extractExtension(absolutePath) === 'md' || extractExtension(absolutePath) === 'markdown') {
        const content = root.querySelector('[data-textpreview-content]') || root
        return createDomTextAdapter(content)
      }
      return null
    }

    // Native sidebar browser adapter: operate on the live Electron <webview>
    function qltrPageCollect() {
      const SKIP = new Set([
        'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'TITLE', 'META', 'LINK',
        'PRE', 'CODE', 'KBD', 'SAMP', 'VAR', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION',
        'BUTTON', 'SVG', 'MATH', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO',
      ])
      function skipped(element) {
        let node = element
        while (node && node !== document.documentElement) {
          if (node.nodeType === 1) {
            if (SKIP.has(String(node.tagName || '').toUpperCase())) return true
            if (node.isContentEditable) return true
            const editable = node.getAttribute && node.getAttribute('contenteditable')
            if (editable !== null && editable !== 'false') return true
            if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return true
            if (node.hasAttribute && (node.hasAttribute('hidden') || node.hasAttribute('data-qltr-skip'))) return true
            const className = typeof node.className === 'string' ? node.className : ''
            if (/(^|\s)(cm-editor|cm-content|monaco-editor|katex|katex-display|MathJax|mjx-container)(\s|$)/.test(className)) return true
          }
          node = node.parentElement
        }
        return false
      }
      function visible(element) {
        if (!element || !element.isConnected) return false
        const style = window.getComputedStyle(element)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
        return element.getClientRects().length > 0
      }
      if (!document.body) return { ok: false, blocks: [] }
      const state = {
        records: [],
        mode: 'translated',
        apply(id, text) {
          const record = state.records[id]
          if (!record) return
          record.translated = text
          if (state.mode !== 'original' && record.node.isConnected) record.node.nodeValue = text
        },
        applyMany(items) {
          if (!Array.isArray(items)) return
          for (const item of items) {
            if (!Array.isArray(item)) continue
            const record = state.records[item[0]]
            if (!record) continue
            record.translated = item[1]
            if (state.mode !== 'original' && record.node.isConnected) record.node.nodeValue = item[1]
          }
        },
        show(mode) {
          state.mode = mode === 'original' ? 'original' : 'translated'
          for (const record of state.records) {
            if (!record.node.isConnected) continue
            record.node.nodeValue = state.mode === 'original'
              ? record.original
              : (record.translated === null ? record.original : record.translated)
          }
        },
      }
      window.__dshQlTranslateState = state
      const blocks = []
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null)
      let node
      while ((node = walker.nextNode())) {
        const value = node.nodeValue || ''
        if (!value.trim()) continue
        const parent = node.parentElement
        if (!parent || !visible(parent) || skipped(parent)) continue
        const id = state.records.length
        state.records.push({ node, original: value, translated: null })
        blocks.push({ id, text: value })
      }
      return { ok: true, blocks, url: location.href }
    }
    function qltrPageLang() {
      try {
        const body = document.body
        const sample = body ? (body.innerText || '').slice(0, 800) : ''
        return { lang: document.documentElement.getAttribute('lang') || '', sample }
      } catch {
        return null
      }
    }
    const COLLECT_SCRIPT = `(${qltrPageCollect.toString()})()`
    const LANG_SCRIPT = `(${qltrPageLang.toString()})()`
    async function guestExec(webview, code) {
      const fn = webview?.executeJavaScript
      if (typeof fn !== 'function') throw new QlError('WEB_INJECT_UNAVAILABLE')
      try {
        return await fn.call(webview, code, false)
      } catch {
        throw new QlError('WEB_INJECT_UNAVAILABLE')
      }
    }
    function classifyPageLanguage(probe) {
      if (!probe || typeof probe !== 'object') return 'unknown'
      const lang = String(probe.lang || '').toLowerCase()
      if (lang.startsWith('zh')) return 'target'
      const sample = String(probe.sample || '')
      const cjk = (sample.match(CJK_RE) || []).length
      const latin = (sample.match(LATIN_RE) || []).length
      if (cjk + latin < 12) return 'unknown'
      return cjk / (cjk + latin) > 0.45 ? 'target' : 'foreign'
    }
    function createWebAdapter(webview) {
      const pending = new Map()
      let timer = null
      const cancelFlush = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
      }
      const pendingItems = () => {
        const items = Array.from(pending.entries())
        pending.clear()
        return items
      }
      const applyManyScript = (items) =>
        `window.__dshQlTranslateState && window.__dshQlTranslateState.applyMany(${JSON.stringify(items)})`
      return {
        async collect() {
          const result = await guestExec(webview, COLLECT_SCRIPT)
          if (!result || result.ok !== true || !Array.isArray(result.blocks)) throw new QlError('WEB_INJECT_UNAVAILABLE')
          const blocks = []
          for (const item of result.blocks) {
            if (typeof item?.id !== 'number' || typeof item.text !== 'string') continue
            const { lead, core, trail } = trimmedWhitespace(item.text)
            if (!core.trim()) continue
            blocks.push({ kind: 'web-text', id: item.id, original: item.text, lead, core, trail })
          }
          return blocks
        },
        async apply(block, translated) {
          pending.set(Number(block.id), translated)
          if (timer !== null) return
          timer = setTimeout(() => {
            timer = null
            if (pending.size === 0) return
            const items = pendingItems()
            void guestExec(webview, applyManyScript(items)).catch(() => {})
          }, 16)
        },
        async showOriginal() {
          cancelFlush()
          pending.clear()
          await guestExec(webview, `window.__dshQlTranslateState && window.__dshQlTranslateState.show("original")`)
        },
        async showTranslated() {
          cancelFlush()
          if (pending.size > 0) {
            const items = pendingItems()
            await guestExec(webview, `${applyManyScript(items)}; window.__dshQlTranslateState && window.__dshQlTranslateState.show("translated")`)
          } else {
            await guestExec(webview, `window.__dshQlTranslateState && window.__dshQlTranslateState.show("translated")`)
          }
        },
      }
    }

    // Shared UI pieces
    function statusLabel(state) {
      if (state.status === 'running') return `翻译中 ${state.done}/${state.total}`
      if (state.status === 'failed') return `翻译失败：${errorMessage(state.errorCode)}`
      if (state.status === 'cancelled') return `已取消（${state.done}/${state.total}）`
      return ''
    }
    const otherProvider = provider => (provider === 'bing' ? 'google' : 'bing')
    function controlButtonText(state, provider, compact = false) {
      let label = compact ? '译' : '翻译'
      let title = `${compact ? '翻译当前网页' : '翻译'}为简体中文（${PROVIDER_LABEL[provider]} · 免费）`
      if (state.status === 'running' || state.status === 'done') {
        const viewText = state.view === 'translated' ? '查看原文' : '查看译文'
        label = compact ? (state.view === 'translated' ? '原' : '译') : viewText
        title = viewText
      } else if (state.status === 'failed') {
        label = compact ? '译' : '重试翻译'
        title = compact ? '重试翻译' : '重试未翻译的片段'
      } else if (state.status === 'cancelled') {
        label = compact ? '续' : '继续翻译'
        title = '继续翻译未完成的片段'
      }
      return { label, title, busy: state.status === 'running' }
    }
    function notifyRecord(record) {
      for (const listener of Array.from(record.listeners)) {
        try { listener(record) } catch { /* a listener cannot break the runtime */ }
      }
    }
    function ActionButton({ children, onClick, title, busy, disabled, small }) {
      return h('button', {
        type: 'button',
        className: `qltr-action${small ? ' qltr-action-small' : ''}${busy ? ' qltr-busy' : ''}`,
        onClick,
        title,
        'aria-label': title,
        disabled: disabled === true,
      }, children)
    }
    function StatusBubble({ state, style, role, onCancel, onRetry, onSwitchEngine, onResume, onToggleView }) {
      if (!['running', 'failed', 'cancelled'].includes(state.status)) return null
      if (style === undefined || style === null) return null
      const failed = state.status === 'failed'
      const actions = []
      if (state.status === 'running') actions.push(h(ActionButton, { key: 'cancel', onClick: onCancel, title: '取消翻译' }, '取消'))
      if (failed) {
        actions.push(h(ActionButton, { key: 'retry', onClick: onRetry, title: '重试未翻译的片段' }, '重试'))
        actions.push(h(ActionButton, {
          key: 'switch', onClick: onSwitchEngine, title: `换用 ${PROVIDER_LABEL[otherProvider(state.provider)]}`,
        }, `换用 ${PROVIDER_LABEL[otherProvider(state.provider)]}`))
      }
      if (state.status === 'cancelled') {
        actions.push(h(ActionButton, { key: 'resume', onClick: onResume, title: '继续翻译' }, '继续翻译'))
        actions.push(h(ActionButton, {
          key: 'view', onClick: onToggleView,
          title: state.view === 'translated' ? '查看原文' : '查看译文',
        }, state.view === 'translated' ? '查看原文' : '查看译文'))
      }
      return h('div', {
        className: `qltr-status${failed ? ' qltr-status-error' : ''}`,
        style,
        role: 'status',
        'aria-live': 'polite',
        'data-role': role,
      },
      h('span', { className: 'qltr-status-dot', 'aria-hidden': true }),
      h('span', { className: 'qltr-status-text' }, statusLabel(state)),
      ...actions)
    }
    function ProviderMenu({ open, anchor, onClose, triggerRef }) {
      const ref = useRef(null)
      const provider = useProvider()
      useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          const target = event.target
          if (ref.current?.contains(target)) return
          if (triggerRef?.current?.contains(target)) return
          onClose()
        }
        const onKeyDown = (event) => { if (event.key === 'Escape') onClose() }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open, onClose, triggerRef])
      if (!open || !anchor) return null
      const width = 208
      const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8))
      const top = Math.min(anchor.bottom + 4, window.innerHeight - 130)
      return h('div', {
        ref,
        className: 'qltr-menu',
        role: 'menu',
        'aria-label': '翻译引擎',
        style: { position: 'fixed', top, left, width, zIndex: 1300 },
      },
      h('div', { className: 'qltr-menu-title' }, '免费机翻'),
      ...PROVIDERS.map(p => h('button', {
        key: p,
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': provider === p,
        className: 'qltr-menu-item',
        onClick: () => { setProvider(p); onClose() },
      }, h('span', null, provider === p ? '✓ ' : '　 ', PROVIDER_LABEL[p]), h('span', { className: 'qltr-menu-tag' }, '免费'))),
      h('div', { className: 'qltr-menu-note' }, '不消耗 DSH 模型额度，不产生费用'))
    }
    function useAnchorRect(ref, active) {
      const [rect, setRect] = useState(null)
      const update = useCallback(() => {
        const node = ref.current
        if (!node || !active) { setRect(null); return }
        const r = node.getBoundingClientRect()
        setRect({ top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height })
      }, [ref, active])
      useEffect(() => {
        update()
        window.addEventListener('resize', update)
        return () => window.removeEventListener('resize', update)
      }, [update])
      return [rect, update]
    }
    function useRunControl({ compact = false, ensureRecordRef, disposeRecord, retryWithoutRecord = false, onDisposed }) {
      const provider = useProvider()
      const [state, setState] = useState({ ...IDLE_STATE, provider: runtime.provider })
      const [menuOpen, setMenuOpen] = useState(false)
      const groupRef = useRef(null)
      const recordRef = useRef(null)
      const listenerRef = useRef(null)
      const unsubscribeRecord = useCallback(() => {
        if (listenerRef.current) {
          listenerRef.current()
          listenerRef.current = null
        }
      }, [])
      const adoptRecord = useCallback((record) => {
        unsubscribeRecord()
        recordRef.current = record
        const listener = (nextRecord) => {
          if (recordRef.current !== nextRecord) return
          if (nextRecord.disposed) {
            recordRef.current = null
            onDisposed?.()
            setState({ ...IDLE_STATE, provider: runtime.provider })
            return
          }
          setState(nextRecord.state)
        }
        record.listeners.add(listener)
        listenerRef.current = () => record.listeners.delete(listener)
        setState(record.state)
      }, [unsubscribeRecord, onDisposed])
      const resetRecord = useCallback((restore) => {
        unsubscribeRecord()
        const record = recordRef.current
        recordRef.current = null
        if (record) disposeRecord(record, restore)
        setState({ ...IDLE_STATE, provider: runtime.provider })
        setMenuOpen(false)
      }, [unsubscribeRecord, disposeRecord])
      const onClick = useCallback(async () => {
        const current = recordRef.current
        if (current && !current.disposed) {
          const status = current.controller.state.status
          if (status === 'running' || status === 'done') {
            void current.controller.toggleView()
            return
          }
          if (status === 'failed' || status === 'cancelled') {
            void current.controller.start()
            return
          }
        }
        try {
          const record = await ensureRecordRef.current?.()
          if (record) void record.controller.start()
        } catch (error) {
          setState(s => ({ ...s, status: 'failed', view: 'original', errorCode: errorCodeOf(error), provider }))
        }
      }, [ensureRecordRef, provider])
      const onRetry = useCallback(() => {
        const record = recordRef.current
        if (record) void record.controller.start()
        else if (retryWithoutRecord) void onClick()
      }, [onClick, retryWithoutRecord])
      const onCancel = useCallback(() => { recordRef.current?.controller.cancel() }, [])
      const onResume = useCallback(() => { recordRef.current?.controller.start() }, [])
      const onToggleView = useCallback(() => { recordRef.current?.controller.toggleView() }, [])
      const onSwitchEngine = useCallback(() => { setProvider(otherProvider(runtime.provider)) }, [])
      const onToggleMenu = useCallback(() => { setMenuOpen(open => !open) }, [])
      useEffect(() => {
        const record = recordRef.current
        if (record && record.provider !== provider) resetRecord(true)
      }, [provider, resetRecord])
      return {
        provider, state, setState, menuOpen, setMenuOpen, groupRef, recordRef,
        unsubscribeRecord, adoptRecord, resetRecord, onClick, onRetry, onCancel,
        onResume, onToggleView, onSwitchEngine, onToggleMenu,
        ...controlButtonText(state, provider, compact),
      }
    }
    function RunInline({
      groupRef, className, style, anchorKind, label, title, busy, onClick, onToggleMenu,
      menuOpen, menuAnchor, compact, state, bubbleStyle, role, onCloseMenu,
      onCancel, onRetry, onSwitchEngine, onResume, onToggleView,
    }) {
      return h(React.Fragment, null,
        h('span', { ref: groupRef, className, style, 'data-qltr-anchor': anchorKind },
          h('button', {
            type: 'button',
            className: `qltr-btn${compact ? ' qltr-btn-compact' : ''}${busy ? ' qltr-busy' : ''}`,
            onClick,
            title,
            'aria-label': title,
            'aria-busy': busy ? 'true' : 'false',
          }, label),
          h('button', {
            type: 'button',
            className: `qltr-caret${compact ? ' qltr-caret-compact' : ''}`,
            onClick: onToggleMenu,
            title: '选择免费翻译引擎',
            'aria-label': '选择免费翻译引擎',
            'aria-haspopup': 'menu',
            'aria-expanded': menuOpen ? 'true' : 'false',
          }, '▾')),
        h(StatusBubble, { state, style: bubbleStyle, role, onCancel, onRetry, onSwitchEngine, onResume, onToggleView }),
        h(ProviderMenu, { open: menuOpen, anchor: menuAnchor, onClose: onCloseMenu, triggerRef: groupRef }))
    }

    // Document preview toolbar action
    function findPreviewRoot(element) {
      if (!element) return null
      let node = element
      while (node) {
        if (node.nodeType === 1) {
          if (node.hasAttribute?.('data-textpreview-url')) return node
          if (node.querySelector?.('[data-textpreview-content]')) return node
        }
        node = node.parentElement
      }
      return null
    }

    // Persistent document runs: one logical run per tab; hiding only detaches the DOM.
    const documentRuns = new Map()
    let documentOpenTabTokens = null
    function resolveDocumentIdentity(props, anchor) {
      const tabNode = anchor?.closest?.('[data-sidebar-right-tab]')
      const sessionNode = anchor?.closest?.('[data-sidebar-right-session]')
      const tabId = tabNode?.getAttribute?.('data-sidebar-right-tab') || ''
      const sessionId = sessionNode?.getAttribute?.('data-sidebar-right-session') || props?.sessionId || ''
      const hostId = props?.hostId || ''
      const path = props?.absolutePath || ''
      return {
        tabId,
        sessionId,
        hostId,
        path,
        key: `${sessionId}\u0000${tabId}\u0000${hostId}\u0000${path}`,
      }
    }
    function mapLogicalToDom(logicalBlocks, domBlocks) {
      const buckets = new Map()
      for (const logical of logicalBlocks) {
        const key = logical?.core
        if (typeof key !== 'string') continue
        const list = buckets.get(key)
        if (list === undefined) buckets.set(key, [logical])
        else list.push(logical)
      }
      const used = new Set()
      const mapping = new Map()
      for (const domBlock of domBlocks) {
        const list = buckets.get(domBlock?.core)
        if (list === undefined) continue
        const logical = list.find(item => !used.has(item))
        if (logical === undefined) continue
        used.add(logical)
        mapping.set(logical, domBlock)
      }
      return mapping
    }
    function createDocumentRun(identity, provider) {
      const record = {
        key: identity.key,
        identity: { ...identity },
        tabId: identity.tabId,
        sessionId: identity.sessionId,
        hostId: identity.hostId,
        path: identity.path,
        provider,
        listeners: new Set(),
        attachments: new Set(),
        state: { ...IDLE_STATE, provider },
        logicalBlocks: null,
        controller: null,
        adapter: null,
        disposed: false,
        seenOpen: (() => {
          if (!identity.tabId || !identity.sessionId || documentOpenTabTokens === null) return false
          return documentOpenTabTokens.has(`${identity.sessionId}\u0000${identity.tabId}`)
        })(),
        createdAt: Date.now(),
      }
      let logicalBlocks = null
      const applyLogicalList = async (attachment, list) => {
        if (!attachment?.active) return
        for (const logical of list) {
          if (!logical || logical.translated === undefined) continue
          const domBlock = attachment.mapping.get(logical)
          if (domBlock === undefined) continue
          domBlock.translated = logical.translated
          try { await attachment.adapter.apply(domBlock, logical.translated) } catch { /* DOM may be gone */ }
        }
      }
      const proxy = {
        async collect() {
          const candidates = Array.from(record.attachments).filter(attachment => attachment.active)
          const source = candidates[candidates.length - 1]
          if (source === undefined) return []
          const domBlocks = await source.adapter.collect()
          const logical = domBlocks.map((block) => {
            const copy = { ...block }
            delete copy.node
            delete copy.originalStyle
            delete copy.originalWidth
            delete copy.translated
            return copy
          })
          logicalBlocks = logical
          record.logicalBlocks = logical
          for (const attachment of Array.from(record.attachments)) {
            if (!attachment.active) continue
            if (attachment === source) {
              attachment.mapping = new Map(logical.map((item, index) => [item, domBlocks[index]]))
            } else {
              try {
                const blocks = await attachment.adapter.collect()
                attachment.mapping = mapLogicalToDom(logical, blocks)
              } catch { /* the DOM attachment went away */ }
            }
          }
          return logical
        },
        async apply(block, translated) {
          for (const attachment of Array.from(record.attachments)) {
            if (!attachment.active) continue
            const domBlock = attachment.mapping.get(block)
            if (domBlock === undefined) continue
            domBlock.translated = translated
            try { await attachment.adapter.apply(domBlock, translated) } catch { /* DOM may be gone */ }
          }
        },
        async showOriginal(blocks) {
          const list = blocks || logicalBlocks || []
          for (const attachment of Array.from(record.attachments)) {
            if (!attachment.active) continue
            const domBlocks = list.map(block => attachment.mapping.get(block)).filter(Boolean)
            try { await attachment.adapter.showOriginal(domBlocks) } catch { /* DOM may be gone */ }
          }
        },
        async showTranslated(blocks) {
          const list = blocks || logicalBlocks || []
          for (const attachment of Array.from(record.attachments)) {
            if (!attachment.active) continue
            const domBlocks = []
            for (const logical of list) {
              const domBlock = attachment.mapping.get(logical)
              if (domBlock === undefined || logical.translated === undefined) continue
              domBlock.translated = logical.translated
              domBlocks.push(domBlock)
            }
            try { await attachment.adapter.showTranslated(domBlocks) } catch { /* DOM may be gone */ }
          }
        },
        async attach(domAdapter) {
          const attachment = { adapter: domAdapter, mapping: new Map(), active: true }
          record.attachments.add(attachment)
          const blocks = record.controller?.blocks || logicalBlocks
          if (blocks === null || blocks === undefined || blocks.length === 0) return { attachment, mapped: 0, domWordCount: 0, stale: false }
          let domBlocks = []
          try { domBlocks = await domAdapter.collect() } catch { /* the DOM may still be loading */ }
          if (!attachment.active) return { attachment, mapped: 0, domWordCount: 0, stale: false }
          attachment.mapping = mapLogicalToDom(blocks, domBlocks)
          const domWordCount = domBlocks.filter(block => block.core && hasWord(block.core)).length
          const logicalWordCount = blocks.filter(block => block.core && hasWord(block.core)).length
          const stale = logicalWordCount > 0 && domWordCount > 0 && attachment.mapping.size === 0
          if (!stale && record.controller?.state.view === 'translated') await applyLogicalList(attachment, blocks)
          return { attachment, mapped: attachment.mapping.size, domWordCount, stale }
        },
        detach(attachment) {
          if (!attachment) return
          attachment.active = false
          record.attachments.delete(attachment)
        },
      }
      record.adapter = proxy
      record.controller = new TranslationRun({
        adapter: proxy,
        provider,
        onState: (next) => {
          record.state = next
          notifyRecord(record)
        },
      })
      documentRuns.set(record.key, record)
      return record
    }
    function disposeDocumentRun(record, restore) {
      if (!record || record.disposed) return
      record.disposed = true
      if (documentRuns.get(record.key) === record) documentRuns.delete(record.key)
      try { record.controller.dispose(restore === true) } catch { /* already disposed */ }
      record.attachments.clear()
      notifyRecord(record)
    }
    // Keep a run while its tab still exists (including in a background Session), and
    // release it only after the tab closed. `seenOpen` protects a still-loading inventory.
    function installDocumentTabPruner(ctx) {
      if (typeof ctx?.inject !== 'function') return null
      let seat
      try {
        seat = ctx.inject(['sidebarRight'], (injected) => {
          const right = injected?.get?.('sidebarRight') ?? injected?.sidebarRight
          const source = right?.openTabs
          if (!source || typeof source.subscribe !== 'function') return undefined
          const check = (tabs) => {
            if (!Array.isArray(tabs)) return
            const alive = new Set()
            for (const tab of tabs) {
              if (tab && tab.sessionId !== undefined && tab.tabId !== undefined) alive.add(`${tab.sessionId}\u0000${tab.tabId}`)
            }
            documentOpenTabTokens = alive
            for (const record of Array.from(documentRuns.values())) {
              if (record.disposed || !record.tabId || !record.sessionId) continue
              const token = `${record.sessionId}\u0000${record.tabId}`
              if (alive.has(token)) record.seenOpen = true
              else if (record.seenOpen) disposeDocumentRun(record, true)
            }
          }
          check(source.getSnapshot?.())
          const unsubscribe = source.subscribe(() => check(source.getSnapshot?.()))
          return () => { unsubscribe?.() }
        })
      } catch (error) {
        console.warn?.('[dsh-ql-translate] sidebar tab inventory unavailable', error)
        return null
      }
      if (seat && typeof seat.dispose === 'function') ctx.effect?.(() => () => { try { void seat.dispose() } catch { /* already disposed */ } }, 'dsh-ql-translate: document tab inventory')
      return seat
    }
    function DocumentTranslateAction(props) {
      const absolutePath = props?.absolutePath
      const supported = isSupportedDocumentPath(absolutePath)
      const attachmentRef = useRef(null)
      const attachTimerRef = useRef(null)
      const attachSeqRef = useRef(0)
      const identityRef = useRef(null)
      const pathRef = useRef(absolutePath)
      const ensureRecordRef = useRef(null)
      pathRef.current = absolutePath
      const detachAttachment = useCallback((record) => {
        if (attachTimerRef.current !== null) {
          window.clearTimeout(attachTimerRef.current)
          attachTimerRef.current = null
        }
        const attachment = attachmentRef.current
        if (record && attachment) record.adapter.detach(attachment)
        attachmentRef.current = null
      }, [])
      const onDisposed = useCallback(() => { attachmentRef.current = null }, [])
      const disposeRecord = useCallback((record, restore) => {
        attachSeqRef.current += 1
        detachAttachment(record)
        disposeDocumentRun(record, restore)
      }, [detachAttachment])
      const {
        state, setState, menuOpen, setMenuOpen, groupRef, recordRef, unsubscribeRecord,
        adoptRecord, resetRecord, onClick, onRetry, onCancel, onResume, onToggleView,
        onSwitchEngine, onToggleMenu, label, title, busy,
      } = useRunControl({ ensureRecordRef, disposeRecord, retryWithoutRecord: true, onDisposed })
      const needsBubble = ['running', 'failed', 'cancelled'].includes(state.status)
      const [anchor, updateAnchor] = useAnchorRect(groupRef, supported && (needsBubble || menuOpen))
      useEffect(() => { updateAnchor() }, [state.status, state.view, updateAnchor])
      const ensureAttachment = useCallback(async (record, attempt = 0) => {
        if (!record || record.disposed || recordRef.current !== record || attachmentRef.current) return
        const seq = ++attachSeqRef.current
        const root = findPreviewRoot(groupRef.current)
        const domAdapter = root ? createDocumentAdapter(root, pathRef.current) : null
        if (!domAdapter) {
          if (attempt < 12) {
            if (attachTimerRef.current !== null) window.clearTimeout(attachTimerRef.current)
            attachTimerRef.current = window.setTimeout(() => {
              attachTimerRef.current = null
              void ensureAttachment(record, attempt + 1)
            }, 300)
          }
          return
        }
        const result = await record.adapter.attach(domAdapter)
        if (recordRef.current !== record || record.disposed || attachSeqRef.current !== seq) {
          record.adapter.detach(result.attachment)
          return
        }
        attachmentRef.current = result.attachment
        if (result.stale) {
          record.adapter.detach(result.attachment)
          attachmentRef.current = null
          unsubscribeRecord()
          recordRef.current = null
          disposeDocumentRun(record, false)
          setState({ ...IDLE_STATE, provider: runtime.provider })
          return
        }
        const hasBlocks = !!record.controller.blocks?.length
        if (hasBlocks && result.mapped === 0 && result.domWordCount === 0 && attempt < 12) {
          record.adapter.detach(result.attachment)
          attachmentRef.current = null
          if (attachTimerRef.current !== null) window.clearTimeout(attachTimerRef.current)
          attachTimerRef.current = window.setTimeout(() => {
            attachTimerRef.current = null
            void ensureAttachment(record, attempt + 1)
          }, 300)
        }
      }, [unsubscribeRecord])
      useLayoutEffect(() => {
        if (!supported) return undefined
        const identity = resolveDocumentIdentity(props, groupRef.current)
        identityRef.current = identity
        const existing = documentRuns.get(identity.key)
        if (existing && !existing.disposed && existing.provider === runtime.provider) {
          adoptRecord(existing)
          void ensureAttachment(existing)
        } else {
          if (existing && !existing.disposed && existing.provider !== runtime.provider) disposeDocumentRun(existing, true)
          setState({ ...IDLE_STATE, provider: runtime.provider })
        }
        return () => {
          attachSeqRef.current += 1
          unsubscribeRecord()
          detachAttachment(recordRef.current)
          recordRef.current = null
        }
      }, [absolutePath, props?.sessionId, props?.hostId, supported, adoptRecord, ensureAttachment, unsubscribeRecord, detachAttachment])
      const ensureRecord = useCallback(async () => {
        await loadMeta()
        const identity = identityRef.current || resolveDocumentIdentity(props, groupRef.current)
        identityRef.current = identity
        let record = recordRef.current
        if (record && (record.disposed || record.provider !== runtime.provider)) {
          if (record.disposed) {
            recordRef.current = null
            record = null
          } else {
            resetRecord(true)
            record = null
          }
        }
        if (!record) {
          const existing = documentRuns.get(identity.key)
          if (existing && !existing.disposed) {
            if (existing.provider === runtime.provider) {
              adoptRecord(existing)
              record = existing
            } else {
              disposeDocumentRun(existing, true)
            }
          }
        }
        if (!record) {
          record = createDocumentRun(identity, runtime.provider)
          adoptRecord(record)
        }
        if (!attachmentRef.current) {
          const root = findPreviewRoot(groupRef.current)
          const domAdapter = root ? createDocumentAdapter(root, pathRef.current) : null
          if (!domAdapter) throw new QlError('UNSUPPORTED_DOCUMENT')
          const result = await record.adapter.attach(domAdapter)
          if (recordRef.current !== record || record.disposed) {
            record.adapter.detach(result.attachment)
            return null
          }
          attachmentRef.current = result.attachment
          if (result.stale) {
            record.adapter.detach(result.attachment)
            attachmentRef.current = null
            resetRecord(false)
            return null
          }
        }
        return record
      }, [props, adoptRecord, resetRecord])
      ensureRecordRef.current = ensureRecord
      if (!supported) return null
      const bubbleStyle = anchor === null ? undefined : {
        position: 'fixed',
        top: anchor.bottom + 6,
        right: Math.max(8, window.innerWidth - anchor.right),
        zIndex: 1290,
      }
      return h(RunInline, {
        groupRef, className: 'qltr-inline', anchorKind: 'document', label, title, busy, onClick,
        onToggleMenu, menuOpen, menuAnchor: anchor, compact: false, state, bubbleStyle, role: 'document',
        onCloseMenu: () => setMenuOpen(false), onCancel, onRetry, onSwitchEngine, onResume, onToggleView,
      })
    }

    // Native sidebar browser: overlay positioned in the toolbar
    const webviewIds = new WeakMap()
    let nextWebviewId = 1
    function webviewId(webview) {
      let id = webviewIds.get(webview)
      if (id === undefined) {
        id = nextWebviewId++
        webviewIds.set(webview, id)
      }
      return id
    }
    const addressBoxIds = new WeakMap()
    let nextAddressBoxId = 1
    function addressBoxId(element) {
      if (!element || typeof element !== 'object') return 0
      let id = addressBoxIds.get(element)
      if (id === undefined) {
        id = nextAddressBoxId++
        addressBoxIds.set(element, id)
      }
      return id
    }
    function findBrowserRoot(webview) {
      let node = webview.parentElement
      let levels = 0
      while (node && node !== document.body && levels < 12) {
        if (node.querySelector && node.querySelector('form input')) return node
        node = node.parentElement
        levels += 1
      }
      return null
    }
    // The toolbar has no action slot, so overlay into space reserved from the address box;
    // keep these numbers in sync with the .qltr-browser-toolbar CSS below.
    const BROWSER_TOOLBAR_BUTTON = 28
    const BROWSER_TOOLBAR_CARET = 13
    const BROWSER_TOOLBAR_GAP = 1
    const BROWSER_TOOLBAR_CONTROL_WIDTH = BROWSER_TOOLBAR_BUTTON + BROWSER_TOOLBAR_GAP + BROWSER_TOOLBAR_CARET
    const BROWSER_TOOLBAR_SPACING = 4
    const BROWSER_ADDRESS_RESERVE = BROWSER_TOOLBAR_CONTROL_WIDTH + BROWSER_TOOLBAR_SPACING
    const BROWSER_FALLBACK_HEIGHT = 22
    // Place the control left of the external-open button when the toolbar structure exists;
    // otherwise fall back to the old in-address position. `reserve` includes both 4px gaps.
    function browserControlLayout({ inputRect, actionRect, windowWidth }) {
      const inToolbar = actionRect !== null && actionRect !== undefined && Number.isFinite(actionRect.left)
      if (inToolbar) {
        return {
          inToolbar: true,
          height: BROWSER_TOOLBAR_BUTTON,
          top: inputRect.top + Math.max(0, (inputRect.height - BROWSER_TOOLBAR_BUTTON) / 2),
          right: Math.max(8, windowWidth - actionRect.left + BROWSER_TOOLBAR_SPACING),
          reserve: BROWSER_ADDRESS_RESERVE,
        }
      }
      return {
        inToolbar: false,
        height: BROWSER_FALLBACK_HEIGHT,
        top: inputRect.top + Math.max(0, (inputRect.height - BROWSER_FALLBACK_HEIGHT) / 2),
        left: Math.max(8, inputRect.right - 38),
        reserve: 0,
      }
    }
    // Persistent browser runs keyed by the live webview (the body survives tab/Session switches).
    const browserRuns = new Map()
    function browserUrlOf(webview) {
      try { return typeof webview?.getURL === 'function' ? (webview.getURL() || '') : '' } catch { return '' }
    }
    function createBrowserRun(webview, provider) {
      const id = webviewId(webview)
      const record = {
        id,
        webview,
        provider,
        listeners: new Set(),
        state: { ...IDLE_STATE, provider },
        controller: null,
        adapter: createWebAdapter(webview),
        url: browserUrlOf(webview),
        disposed: false,
        createdAt: Date.now(),
      }
      record.controller = new TranslationRun({
        adapter: record.adapter,
        provider,
        onState: (next) => {
          record.state = next
          notifyRecord(record)
        },
      })
      browserRuns.set(id, record)
      return record
    }
    function disposeBrowserRun(record, restore) {
      if (!record || record.disposed) return
      record.disposed = true
      if (browserRuns.get(record.id) === record) browserRuns.delete(record.id)
      try { record.controller.dispose(restore === true) } catch { /* already disposed */ }
      notifyRecord(record)
    }
    function BrowserControl({ target }) {
      const { webview, inputRect, webviewRect, addressBox, actionRect } = target
      const ensureRecordRef = useRef(null)
      const [pageKind, setPageKind] = useState('unknown')
      const [menuAnchor, setMenuAnchor] = useState(null)
      const {
        state, setState, menuOpen, setMenuOpen, groupRef, recordRef, unsubscribeRecord,
        adoptRecord, resetRecord: reset, onClick, onRetry, onCancel, onResume, onToggleView,
        onSwitchEngine, label: text, title, busy,
      } = useRunControl({ compact: true, ensureRecordRef, disposeRecord: disposeBrowserRun })
      const probeLanguage = useCallback(async () => {
        try {
          const result = await guestExec(webview, LANG_SCRIPT)
          setPageKind(classifyPageLanguage(result))
        } catch {
          setPageKind('unknown')
        }
      }, [webview])
      const validateCurrentRecord = useCallback(async () => {
        const record = recordRef.current
        if (!record || record.disposed || record.state.status === 'idle') return
        const currentUrl = browserUrlOf(webview)
        if (record.url && currentUrl && currentUrl !== record.url) {
          reset(true)
          return
        }
        if (record.controller.blocks === null) return
        try {
          const present = await guestExec(webview, 'Boolean(window.__dshQlTranslateState)')
          if (recordRef.current === record && present !== true) reset(true)
        } catch {
          // The webview may still be loading; the next lifecycle event re-checks.
        }
      }, [webview, reset])
      useLayoutEffect(() => {
        const id = webviewId(webview)
        const existing = browserRuns.get(id)
        if (existing && !existing.disposed && existing.provider === runtime.provider) {
          adoptRecord(existing)
        } else {
          if (existing && !existing.disposed && existing.provider !== runtime.provider) disposeBrowserRun(existing, true)
          setState({ ...IDLE_STATE, provider: runtime.provider })
        }
        return () => {
          unsubscribeRecord()
          recordRef.current = null
        }
      }, [webview, adoptRecord, unsubscribeRecord])
      useEffect(() => {
        setPageKind('unknown')
        const onDomReady = () => {
          void probeLanguage()
          void validateCurrentRecord()
        }
        const onDidNavigate = (event) => {
          if (event && event.isMainFrame === false) return
          reset(false)
          setPageKind('unknown')
          void probeLanguage()
        }
        const onStartNavigation = (event) => {
          if (event && event.isMainFrame === false) return
          reset(false)
          setPageKind('unknown')
        }
        const onStopLoading = () => { void probeLanguage() }
        webview.addEventListener?.('dom-ready', onDomReady)
        webview.addEventListener?.('did-navigate', onDidNavigate)
        webview.addEventListener?.('did-navigate-in-page', onDidNavigate)
        webview.addEventListener?.('did-start-navigation', onStartNavigation)
        webview.addEventListener?.('did-stop-loading', onStopLoading)
        void probeLanguage()
        void validateCurrentRecord()
        return () => {
          webview.removeEventListener?.('dom-ready', onDomReady)
          webview.removeEventListener?.('did-navigate', onDidNavigate)
          webview.removeEventListener?.('did-navigate-in-page', onDidNavigate)
          webview.removeEventListener?.('did-start-navigation', onStartNavigation)
          webview.removeEventListener?.('did-stop-loading', onStopLoading)
        }
      }, [webview, reset, probeLanguage, validateCurrentRecord])
      useEffect(() => {
        if (pageKind === 'target') reset(true)
      }, [pageKind, reset])
      const ensureRecord = useCallback(async () => {
        await loadMeta()
        const id = webviewId(webview)
        let record = recordRef.current
        if (record && (record.disposed || record.provider !== runtime.provider)) {
          if (record.disposed) {
            recordRef.current = null
            record = null
          } else {
            reset(true)
            record = null
          }
        }
        if (!record) {
          const existing = browserRuns.get(id)
          if (existing && !existing.disposed) {
            if (existing.provider === runtime.provider) {
              adoptRecord(existing)
              record = existing
            } else {
              disposeBrowserRun(existing, true)
            }
          }
        }
        if (!record) {
          record = createBrowserRun(webview, runtime.provider)
          record.url = browserUrlOf(webview) || record.url
          adoptRecord(record)
        }
        return record
      }, [webview, reset, adoptRecord])
      ensureRecordRef.current = ensureRecord
      const onToggleMenu = useCallback(() => {
        const rect = groupRef.current?.getBoundingClientRect?.()
        if (rect) setMenuAnchor({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height })
        setMenuOpen(open => !open)
      }, [groupRef, setMenuOpen])
      const layout = browserControlLayout({ inputRect, actionRect, windowWidth: window.innerWidth })
      const reserveSpace = layout.inToolbar && pageKind !== 'target'
      useLayoutEffect(() => {
        if (!addressBox || !addressBox.style || !reserveSpace) return undefined
        const previous = addressBox.style.marginRight
        addressBox.style.marginRight = `${layout.reserve}px`
        return () => { addressBox.style.marginRight = previous }
      }, [addressBox, layout.reserve, reserveSpace])
      if (pageKind === 'target') return null
      const bubbleStyle = {
        position: 'fixed',
        top: webviewRect.top + 6,
        right: Math.max(8, window.innerWidth - webviewRect.right + 8),
        zIndex: 1290,
      }
      return h(RunInline, {
        groupRef,
        className: `qltr-inline qltr-browser-inline${layout.inToolbar ? ' qltr-browser-toolbar' : ''}`,
        style: {
          position: 'fixed',
          top: layout.top,
          ...(layout.inToolbar ? { right: layout.right } : { left: layout.left }),
          height: layout.height,
          zIndex: 1300,
          visibility: 'visible',
          pointerEvents: 'auto',
        },
        anchorKind: 'browser', label: text, title, busy, onClick, onToggleMenu, menuOpen,
        menuAnchor, compact: true, state, bubbleStyle, role: 'browser',
        onCloseMenu: () => setMenuOpen(false), onCancel, onRetry, onSwitchEngine, onResume, onToggleView,
      })
    }
    function BrowserOverlay() {
      const [targets, setTargets] = useState([])
      useEffect(() => {
        let frameId = 0
        let lastSignature = ''
        const survey = () => {
          try {
            for (const record of Array.from(browserRuns.values())) {
              if (!record.webview || !record.webview.isConnected) disposeBrowserRun(record, false)
            }
            const found = []
            const nodes = document.querySelectorAll('webview[data-sidebar-browser-frame="webview"]')
            for (const webview of nodes) {
              const wr = webview.getBoundingClientRect()
              if (wr.width < 40 || wr.height < 40) continue
              if (wr.bottom <= 0 || wr.top >= window.innerHeight || wr.right <= 0 || wr.left >= window.innerWidth) continue
              const root = findBrowserRoot(webview)
              if (!root) continue
              const input = root.querySelector('form input')
              if (!input) continue
              const ir = input.getBoundingClientRect()
              if (ir.width <= 0 || ir.height <= 0) continue
              const addressBox = input.parentElement
              const actionButton = addressBox?.nextElementSibling
              const ar = actionButton && String(actionButton.tagName || '').toUpperCase() === 'BUTTON'
                ? actionButton.getBoundingClientRect()
                : null
              const actionRect = ar && ar.width > 0 && ar.height > 0
                ? { top: ar.top, bottom: ar.bottom, left: ar.left, right: ar.right, width: ar.width, height: ar.height }
                : null
              found.push({
                id: webviewId(webview),
                webview,
                addressBox,
                addressId: addressBoxId(addressBox),
                actionRect,
                inputRect: { top: ir.top, bottom: ir.bottom, left: ir.left, right: ir.right, width: ir.width, height: ir.height },
                webviewRect: { top: wr.top, bottom: wr.bottom, left: wr.left, right: wr.right, width: wr.width, height: wr.height },
              })
            }
            const signature = found.map(t =>
              [
                t.id, t.addressId, t.inputRect.top, t.inputRect.left, t.inputRect.right,
                t.actionRect ? `${t.actionRect.left},${t.actionRect.top},${t.actionRect.right}` : 'x',
                t.webviewRect.top, t.webviewRect.right,
              ].join(',')).join('|')
            if (signature !== lastSignature) {
              lastSignature = signature
              setTargets(found)
            }
          } catch {
            // The native sidebar may be mid-render; the next survey retries.
          }
        }
        survey()
        const timer = window.setInterval(survey, 250)
        window.addEventListener('resize', survey)
        return () => {
          window.clearInterval(timer)
          window.removeEventListener('resize', survey)
          if (frameId) window.cancelAnimationFrame(frameId)
          for (const record of Array.from(browserRuns.values())) disposeBrowserRun(record, true)
        }
      }, [])
      return h(React.Fragment, null, ...targets.map(target => h(BrowserControl, { key: target.id, target })))
    }

    // better-sidebar adapter: public tab action plus an overlay status chip
    const BSB_ACTION_ID = 'dsh-ql-translate:better-sidebar'
    const bsbRuns = new Map()
    const bsbListeners = new Set()
    let bsbService
    let bsbActionSeq = 0
    function notifyBsb() {
      for (const listener of Array.from(bsbListeners)) {
        try { listener() } catch { /* a listener cannot break the runtime */ }
      }
    }
    const bsbRunKey = context => [context?.sessionId ?? '', context?.tabId ?? '', context?.path ?? ''].join('\u0000')
    const normalizedPath = value => String(value || '').replace(/\\/g, '/')
    function bsbSurfaceMatchesPath(surface, path) {
      const wanted = normalizedPath(path)
      const base = wanted.split('/').filter(Boolean).pop()
      for (const input of surface.querySelectorAll('input')) {
        const title = normalizedPath(input.getAttribute('title') || '')
        if (title && title === wanted) return true
        const display = normalizedPath(input.value || title)
        if (display && (display === wanted || (base && display.split('/').filter(Boolean).pop() === base))) return true
      }
      return false
    }
    function findBsbEditorSurface(path) {
      const doc = globalThis.document
      if (!doc) return null
      const active = doc.activeElement
      const activeSurface = active?.closest?.('[data-sidebar-surface="editor"]')
      if (activeSurface && isVisibleElement(activeSurface) && bsbSurfaceMatchesPath(activeSurface, path)) return activeSurface
      for (const surface of doc.querySelectorAll('[data-sidebar-surface="editor"]')) {
        if (!isVisibleElement(surface)) continue
        if (bsbSurfaceMatchesPath(surface, path)) return surface
      }
      return null
    }
    // The CSS module prefix is build-generated; match its stable semantic suffix instead.
    // This is the only BSB-internal DOM dependency; the button uses public registerTabAction.
    function findBsbMarkdownPreview(surface) {
      if (!surface?.querySelectorAll) return null
      const isPreview = (element) => /(^|\s)[A-Za-z0-9_-]*editorMd(\s|$)/.test(
        typeof element.getAttribute === 'function' ? (element.getAttribute('class') || '') : '',
      )
      for (const element of surface.querySelectorAll('[class]')) {
        if (isPreview(element) && isVisibleElement(element)) return element
      }
      for (const mode of surface.querySelectorAll('[data-editor-mode="preview"]')) {
        let sibling = mode.nextElementSibling
        while (sibling) {
          if (isVisibleElement(sibling) && isPreview(sibling)) return sibling
          sibling = sibling.nextElementSibling
        }
      }
      return null
    }
    const bsbViewLabel = record => controlButtonText(record?.state || {}, record?.provider || runtime.provider).label
    // BSB tab actions cannot change labels per tab. Hide the generic action while a run exists
    // and register a run-scoped one; re-registering is BSB's only public way to refresh the thunk.
    function registerBsbViewAction(record) {
      if (!bsbService || record.viewAction) return
      const actionId = `${BSB_ACTION_ID}:view:${record.actionSeq}`
      const label = bsbViewLabel(record)
      record.viewAction = { id: actionId, dispose: undefined }
      try {
        const dispose = bsbService.registerTabAction({
          id: actionId,
          label: () => bsbViewLabel(record),
          title: () => `${bsbViewLabel(record)}（${PROVIDER_LABEL[record.provider]} · 免费机翻）`,
          order: 20,
          when: (context) => bsbRunKey(context) === record.key,
          run: async (context) => {
            try {
              await startOrToggleBsbRun(context)
            } catch (error) {
              context?.fail?.(errorMessage(errorCodeOf(error)))
            }
          },
        })
        if (record.viewAction?.id === actionId) record.viewAction.dispose = dispose
        record.viewActionLabel = label
      } catch (error) {
        record.viewAction = undefined
        record.viewActionLabel = label
        console.warn?.('[dsh-ql-translate] better-sidebar view action registration failed', error)
      }
    }
    function unregisterBsbViewAction(record) {
      const action = record?.viewAction
      if (!action) return
      record.viewAction = undefined
      try { action.dispose?.() } catch { /* already disposed */ }
    }
    function syncBsbViewAction(record) {
      const label = bsbViewLabel(record)
      if (label === record.viewActionLabel) return
      record.viewActionLabel = label
      if (!bsbService) return
      unregisterBsbViewAction(record)
      registerBsbViewAction(record)
    }
    function removeBsbRecord(record, restore) {
      if (!record) return
      if (bsbRuns.get(record.key) === record) bsbRuns.delete(record.key)
      unregisterBsbViewAction(record)
      try { record.controller.dispose(restore === true) } catch { /* already disposed */ }
    }
    function createBsbRun(context, surface, preview) {
      let record
      const provider = runtime.provider
      const controller = new TranslationRun({
        adapter: createDomTextAdapter(preview),
        provider,
        onState: (next) => {
          if (!record || bsbRuns.get(record.key) !== record) return
          record.state = next
          syncBsbViewAction(record)
          notifyBsb()
        },
      })
      record = {
        key: bsbRunKey(context),
        actionSeq: ++bsbActionSeq,
        context,
        path: context.path,
        tabId: context.tabId,
        sessionId: context.sessionId,
        surface,
        preview,
        provider,
        controller,
        state: controller.snapshot(),
      }
      bsbRuns.set(record.key, record)
      record.viewActionLabel = bsbViewLabel(record)
      registerBsbViewAction(record)
      notifyBsb()
      return record
    }
    // The BSB header button toggles view after completion, retries after failure, or starts a run.
    async function startOrToggleBsbRun(context) {
      const key = bsbRunKey(context)
      const existing = bsbRuns.get(key)
      if (existing) {
        if (existing.provider === runtime.provider && existing.preview?.isConnected && isVisibleElement(existing.preview)) {
          const status = existing.controller.state.status
          if (status === 'running' || status === 'done') {
            await existing.controller.toggleView()
          } else {
            void existing.controller.start()
          }
          return
        }
        removeBsbRecord(existing, true)
        notifyBsb()
      }
      const surface = findBsbEditorSurface(context.path)
      if (!surface) {
        context.fail?.('找不到当前 Markdown 编辑器，请切回文件标签页后再试')
        return
      }
      const preview = findBsbMarkdownPreview(surface)
      if (!preview) {
        context.fail?.('请先把 better-sidebar 切回「预览」模式，再点「翻译」')
        return
      }
      await loadMeta()
      if (!preview.isConnected || !isVisibleElement(preview)) {
        context.fail?.('Markdown 预览已关闭，请重新打开后再试')
        return
      }
      const record = createBsbRun(context, surface, preview)
      void record.controller.start()
    }
    function switchBsbEngine(record) {
      const context = record.context
      removeBsbRecord(record, true)
      notifyBsb()
      setProvider(otherProvider(record.provider))
      notifyBsb()
      void startOrToggleBsbRun(context).catch((error) => {
        context.fail?.(errorMessage(errorCodeOf(error)))
      })
    }
    function BsbStatusChip({ record, rect }) {
      const state = record.state
      if (bsbRuns.get(record.key) !== record) return null
      if (!state || state.status === 'idle' || state.status === 'done') return null
      const failed = state.status === 'failed'
      const actions = []
      if (state.status === 'cancelled' && state.done > 0) {
        actions.push(h(ActionButton, {
          key: 'view',
          onClick: () => { void record.controller.toggleView() },
          title: state.view === 'translated' ? '查看原文' : '查看译文',
        }, state.view === 'translated' ? '查看原文' : '查看译文'))
      }
      if (state.status === 'running') actions.push(h(ActionButton, { key: 'cancel', onClick: () => record.controller.cancel(), title: '取消翻译' }, '取消'))
      if (failed) {
        actions.push(h(ActionButton, { key: 'retry', onClick: () => { void record.controller.start() }, title: '重试未翻译的片段' }, '重试'))
        actions.push(h(ActionButton, {
          key: 'engine',
          onClick: () => switchBsbEngine(record),
          title: `换用 ${PROVIDER_LABEL[otherProvider(record.provider)]} 并重新翻译`,
        }, `换用 ${PROVIDER_LABEL[otherProvider(record.provider)]}`))
      }
      if (state.status === 'cancelled') actions.push(h(ActionButton, { key: 'resume', onClick: () => { void record.controller.start() }, title: '继续翻译未完成的片段' }, '继续翻译'))
      return h('div', {
        className: `qltr-status qltr-bsb-status${failed ? ' qltr-status-error' : ''}`,
        style: {
          position: 'fixed',
          top: Math.max(8, rect.top + 8),
          right: Math.max(8, window.innerWidth - rect.right + 10),
          zIndex: 1295,
        },
        role: 'status',
        'aria-live': 'polite',
        'data-role': 'better-sidebar',
      },
      h('span', { className: 'qltr-status-dot', 'aria-hidden': true }),
      h('span', { className: 'qltr-status-text' }, statusLabel(state)),
      ...actions)
    }
    function BsbOverlay() {
      const provider = useProvider()
      const [, force] = useState(0)
      const [targets, setTargets] = useState([])
      useEffect(() => {
        const onChange = () => force(value => value + 1)
        bsbListeners.add(onChange)
        return () => { bsbListeners.delete(onChange) }
      }, [])
      useEffect(() => {
        let changed = false
        for (const record of Array.from(bsbRuns.values())) {
          if (record.provider !== provider) {
            removeBsbRecord(record, true)
            changed = true
          }
        }
        if (changed) notifyBsb()
      }, [provider])
      useEffect(() => {
        let lastSignature = ''
        const survey = () => {
          try {
            const found = []
            let pruned = false
            for (const record of Array.from(bsbRuns.values())) {
              const preview = record.preview
              if (!preview || !preview.isConnected) {
                removeBsbRecord(record, true)
                pruned = true
                continue
              }
              if (!isVisibleElement(preview)) continue
              const rect = preview.getBoundingClientRect()
              if (rect.width < 40 || rect.height < 40) continue
              found.push({
                key: record.key,
                record,
                rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height },
              })
            }
            const stateOf = record => record.state
            const signature = found.map(item => {
              const state = stateOf(item.record)
              return [item.key, item.record.provider, state.status, state.done, state.total, state.view,
                Math.round(item.rect.top), Math.round(item.rect.right), Math.round(item.rect.width)].join(',')
            }).join('|')
            if (pruned) notifyBsb()
            if (signature !== lastSignature) {
              lastSignature = signature
              setTargets(found)
            }
          } catch {
            // BSB may be mid-render; the next survey retries.
          }
        }
        survey()
        const timer = window.setInterval(survey, 250)
        window.addEventListener('resize', survey)
        return () => {
          window.clearInterval(timer)
          window.removeEventListener('resize', survey)
          for (const record of Array.from(bsbRuns.values())) removeBsbRecord(record, true)
          notifyBsb()
        }
      }, [])
      return h(React.Fragment, null, ...targets
        .filter(item => bsbRuns.get(item.record.key) === item.record)
        .map(item => h(BsbStatusChip, { key: item.key, record: item.record, rect: item.rect })))
    }
    function registerBetterSidebarAdapter(ctx) {
      if (typeof ctx?.inject !== 'function') return null
      let seat
      try {
        seat = ctx.inject(['betterSidebar'], (injected) => {
          const bsb = injected?.get?.('betterSidebar') ?? injected?.betterSidebar
          if (!bsb || typeof bsb.registerTabAction !== 'function') return undefined
          bsbService = bsb
          let disposeAction
          try {
            disposeAction = bsb.registerTabAction({
              id: BSB_ACTION_ID,
              label: '翻译',
              title: '翻译当前 Markdown（Bing/Google 免费机翻）',
              order: 20,
              when: (context) => {
                if (context?.isDir === true || !isMarkdownPath(context?.path)) return false
                const record = bsbRuns.get(bsbRunKey(context))
                return record === undefined || record.viewAction === undefined
              },
              run: async (context) => {
                try {
                  await startOrToggleBsbRun(context)
                } catch (error) {
                  context?.fail?.(errorMessage(errorCodeOf(error)))
                }
              },
            })
          } catch (error) {
            console.warn?.('[dsh-ql-translate] better-sidebar action registration failed', error)
          }
          return () => {
            if (typeof disposeAction === 'function') disposeAction()
            for (const record of Array.from(bsbRuns.values())) removeBsbRecord(record, true)
            bsbService = undefined
            notifyBsb()
          }
        })
      } catch (error) {
        console.warn?.('[dsh-ql-translate] better-sidebar adapter unavailable', error)
        return null
      }
      if (seat && typeof seat.dispose === 'function') ctx.effect?.(() => () => { try { void seat.dispose() } catch { /* already disposed */ } }, 'dsh-ql-translate: better-sidebar adapter')
      return seat
    }

    // Styles and activation
    const STYLE_TEXT = `
      .qltr-inline { display: inline-flex; align-items: center; gap: 1px; vertical-align: middle; font-family: inherit; }
      .qltr-btn, .qltr-caret, .qltr-action {
        box-sizing: border-box; border: 0; margin: 0; cursor: pointer; font-family: inherit;
        color: var(--dsw-alias-label-secondary); background: transparent;
        border-radius: var(--dsw-radius-sm, 6px);
      }
      .qltr-btn { height: 24px; padding: 0 6px; font-size: 12px; line-height: 24px; white-space: nowrap; }
      .qltr-btn-compact { width: 22px; padding: 0; text-align: center; }
      .qltr-caret { height: 24px; padding: 0 1px; font-size: 9px; line-height: 24px; width: 12px; min-width: 12px; }
      .qltr-caret-compact { height: 22px; line-height: 22px; width: 11px; min-width: 11px; }
      .qltr-browser-toolbar .qltr-btn-compact { width: 28px; height: 28px; line-height: 28px; }
      .qltr-browser-toolbar .qltr-caret-compact { width: 13px; min-width: 13px; height: 28px; line-height: 28px; }
      .qltr-btn:hover, .qltr-caret:hover, .qltr-action:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16)); }
      .qltr-btn:focus-visible, .qltr-caret:focus-visible, .qltr-action:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary, #2563eb)); outline-offset: 1px; }
      .qltr-btn:disabled, .qltr-action:disabled { opacity: .55; cursor: default; }
      .qltr-busy { opacity: .7; }
      .qltr-busy::before { content: ''; display: inline-block; width: 8px; height: 8px; margin-right: 4px; vertical-align: -1px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: qltr-spin .8s linear infinite; }
      .qltr-btn-compact.qltr-busy::before { margin: 0 3px 0 0; width: 7px; height: 7px; vertical-align: 0; }
      @keyframes qltr-spin { to { transform: rotate(360deg); } }
      .qltr-status {
        display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; box-sizing: border-box;
        max-width: min(380px, calc(100vw - 24px)); padding: 6px 8px;
        color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #fff));
        border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
        border-radius: var(--dsw-radius-md, 10px);
        box-shadow: 0 6px 22px rgba(0,0,0,.18);
        font-size: 12px; line-height: 1.4; font-family: inherit;
      }
      .qltr-status-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #2563eb); }
      .qltr-status-error .qltr-status-dot { background: var(--dsw-alias-state-error-primary, #dc2626); }
      .qltr-status-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
      .qltr-status-error .qltr-status-text { color: var(--dsw-alias-state-error-primary, #dc2626); }
      .qltr-action {
        flex: 0 0 auto; padding: 2px 5px; font-size: 12px; line-height: 1.4;
        color: var(--dsw-alias-brand-text, var(--dsw-alias-state-business-primary, #2563eb));
      }
      .qltr-action-small { font-size: 11px; padding: 1px 4px; }
      .qltr-menu {
        box-sizing: border-box; padding: 6px;
        color: var(--dsw-alias-label-primary);
        background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1, #fff));
        border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35));
        border-radius: var(--dsw-radius-md, 10px);
        box-shadow: 0 10px 30px rgba(0,0,0,.22);
        font-size: 12px; font-family: inherit;
      }
      .qltr-menu-title { padding: 2px 6px 5px; font-size: 11px; color: var(--dsw-alias-label-tertiary, #777); }
      .qltr-menu-item {
        display: flex; align-items: center; justify-content: space-between; width: 100%;
        box-sizing: border-box; border: 0; margin: 0; padding: 6px; cursor: pointer; text-align: left;
        color: var(--dsw-alias-label-primary); background: transparent; border-radius: var(--dsw-radius-sm, 6px);
        font: inherit;
      }
      .qltr-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.16)); }
      .qltr-menu-tag { color: var(--dsw-alias-label-tertiary, #777); font-size: 11px; }
      .qltr-menu-note { padding: 5px 6px 2px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-tertiary, #777); }
      @media (prefers-reduced-motion: reduce) { .qltr-busy::before { animation: none; } }
    `
    function apply(ctx) {
      const doc = globalThis.document
      if (doc?.head) {
        const style = doc.createElement('style')
        style.id = 'dsh-ql-translate-style'
        style.textContent = STYLE_TEXT
        doc.head.appendChild(style)
        ctx.effect(() => () => { style.remove() }, 'dsh-ql-translate: styles')
      }
      void loadMeta().catch(() => {})
      ctx.slots.inject('sidebar.right.tab.document.actions', () => ctx.slots.register({
        name: 'sidebar.right.tab.document.actions',
        id: 'dsh-ql-translate-document',
        order: 20,
      }, DocumentTranslateAction))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-ql-translate-browser',
        order: 90,
      }, BrowserOverlay))
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-ql-translate-bsb',
        order: 91,
      }, BsbOverlay))
      installDocumentTabPruner(ctx)
      ctx.effect(() => () => {
        for (const record of Array.from(documentRuns.values())) disposeDocumentRun(record, true)
      }, 'dsh-ql-translate: document runs')
      registerBetterSidebarAdapter(ctx)
    }

    return {
      inject: ['slots'],
      apply,
      __test: {
        splitText, trimmedWhitespace, extractExtension, isSupportedDocumentPath,
        TranslationRun, QlError, errorCodeOf, errorMessage,
        createDomTextAdapter, createPdfDomAdapter, createDocumentAdapter,
        createWebAdapter,
        documentRuns, mapLogicalToDom, createDocumentRun, disposeDocumentRun,
        browserRuns, createBrowserRun, disposeBrowserRun,
        browserControlLayout, BROWSER_TOOLBAR_CONTROL_WIDTH, BROWSER_ADDRESS_RESERVE,
        isMarkdownPath, findBsbEditorSurface, findBsbMarkdownPreview, bsbSurfaceMatchesPath,
        bsbViewLabel, registerBetterSidebarAdapter, BsbOverlay,
        classifyPageLanguage, guestExec, webCollectSource: qltrPageCollect,
        hasSkippedAncestor, isVisibleElement,
        runtime, setProvider, getProvider: () => runtime.provider,
        loadMeta,
        resetMetaForTest() { metaPromise = undefined; runtime.metaLoaded = false },
      },
    }
  },
})

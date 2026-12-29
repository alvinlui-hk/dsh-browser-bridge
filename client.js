/**
 * Browser Bridge — Client half.
 *
 * Runs inside the DeepSeek Harness web GUI page. It finds the sidebar
 * browser's frame elements (`[data-sidebar-browser-frame]`: Electron
 * `<webview>` on Desktop, `<iframe>` on Web), reports their state to the Host
 * half, polls for commands, executes them against the frames, and answers.
 *
 * Desktop `<webview>` elements expose the full Electron embedder API from this
 * page (executeJavaScript / getURL / getTitle / capturePage). Some Electron
 * builds relay script REJECTIONS but drop resolved VALUES, so every evaluation
 * runs once inside a nonce envelope that (a) returns the value through the
 * normal channel when it works and (b) leaves the result encoded in the page's
 * own `document.title`, from which the embedder reads it back — guaranteeing
 * exactly ONE execution per command on every build.
 */
window.__ModuleLoader__.load({
  id: '@alvinlui-hk/dsh-browser-bridge',
  factory(require) {
    // Identity and frame numbering live on the page, not on this factory
    // instance. DSH disposes and re-applies the client plugin on its own
    // (observed after commands complete, and on every toggle), and a fresh
    // factory must keep the same client id and the same frame ids — otherwise
    // every id the caller is holding stops resolving.
    const PAGE_KEY = Symbol.for('dsh-browser-bridge.page')
    const page = globalThis[PAGE_KEY] ?? (globalThis[PAGE_KEY] = {
      clientId: 'gui-' + Math.random().toString(36).slice(2, 10) + '-' + Date.now().toString(36),
      frameSeq: 0,
      frameIds: new WeakMap(),
      // Frames whose capturePage hung after a focus switch. The webview stays
      // mounted and can report a real box, but Electron never composites it
      // again. Remember the element so the next screenshot fails immediately.
      uncapturable: new WeakSet(),
      // Only the newest factory instance may poll. A disposed instance's loop
      // sees a newer epoch and exits, so two loops never run at once.
      epoch: 0,
      // Set when the host routes 404. A dispose watchdog must not re-arm
      // after a deliberate disable; the next apply() clears it.
      hostGone: false,
    })
    // A page object created by an older client survives the toggle. Fill in
    // fields added after it was first created, or the new code crashes.
    page.uncapturable ??= new WeakSet()
    const clientId = page.clientId
    const platform = globalThis.dshDesktop?.protocolVersion === 1 ? 'desktop' : 'web'
    let cursor = 0
    let lastTargetFrameId = null

    // Frame execution queues are shared across plugin hot-reloads via a global
    // symbol, so a stale instance can never interleave with a fresh one.
    const FRAME_QUEUES_KEY = Symbol.for('dsh-browser-bridge.frameQueues')
    if (!globalThis[FRAME_QUEUES_KEY]) globalThis[FRAME_QUEUES_KEY] = new WeakMap()
    const frameQueues = globalThis[FRAME_QUEUES_KEY]

    const frameIds = page.frameIds

    const frameIdOf = (el) => {
      let id = frameIds.get(el)
      if (id === undefined) {
        page.frameSeq += 1
        id = 'frame-' + page.frameSeq
        frameIds.set(el, id)
      }
      return id
    }

    const isVisible = (el) => {
      if (!el || !el.isConnected) return false
      const rects = el.getClientRects()
      if (rects.length === 0 || el.offsetWidth <= 0 || el.offsetHeight <= 0) return false
      const view = el.ownerDocument?.defaultView
      if (view && view.innerWidth > 0 && view.innerHeight > 0) {
        const box = el.getBoundingClientRect()
        if (box.width <= 0 || box.height <= 0) return false
        if (box.right <= 0 || box.bottom <= 0 || box.left >= view.innerWidth || box.top >= view.innerHeight) return false
      }
      // A hidden webview can still report its own box. Walk the ancestor chain:
      // display:none, visibility:hidden, content-visibility:hidden, and 0px
      // clipped wrappers are signals Electron's compositor follows, and none is
      // visible on the webview rect itself.
      for (let node = el; node instanceof Element; node = node.parentElement) {
        if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')) return false
        if (view && typeof view.getComputedStyle === 'function') {
          const style = view.getComputedStyle(node)
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.visibility === 'collapse' ||
            style.contentVisibility === 'hidden' ||
            (style.opacity !== '' && Number.parseFloat(style.opacity) === 0)
          ) {
            return false
          }
          if (node !== el) {
            const clipX = style.overflowX === 'hidden' || style.overflowX === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip'
            const clipY = style.overflowY === 'hidden' || style.overflowY === 'clip' || style.overflow === 'hidden' || style.overflow === 'clip'
            if ((clipX && node.clientWidth <= 1) || (clipY && node.clientHeight <= 1)) return false
          }
        }
      }
      return true
    }

    const safe = (fn) => {
      try {
        return fn()
      } catch {
        return undefined
      }
    }

    const frameElements = () => Array.from(document.querySelectorAll('[data-sidebar-browser-frame]'))

    // Listen before the first poll: a local TLS failure can precede the first
    // getURL(), which can still point at DSH's about:blank#<lease> bootstrap.
    const observations = new Map()
    const isPage = (url) => /^https?:\/\//i.test(url ?? '')
    const loadError = (code, description) => {
      const name = /^(?:net::)?(ERR_[A-Z0-9_]{1,80})$/.exec(description)?.[1]
        ?? (code === -202 ? 'ERR_CERT_AUTHORITY_INVALID' : 'ERR_FAILED')
      const category = (code <= -200 && code > -300) || name.startsWith('ERR_CERT_') ? 'certificate'
        : /ERR_(SSL|TLS)_/.test(name) ? 'tls'
        : /ERR_(NAME_|DNS_)/.test(name) ? 'dns'
        : /TIMED_OUT|TIMEOUT/.test(name) ? 'timeout'
        : /ERR_(BLOCKED_|ACCESS_DENIED)/.test(name) ? 'blocked' : 'network'
      return { code, name, category, retryable: !['certificate', 'tls', 'blocked'].includes(category) }
    }
    const failureText = (error) => `Page load failed (${error.code}): ${error.name} [${error.category}]` +
      (error.category === 'certificate' ? ' — verify the device, certificate trust and hostname before signing in.' : '')
    const checkLoad = (el) => {
      const error = observations.get(el)?.error
      if (error) throw new Error(failureText(error))
    }
    const awaitingCommit = (state) => state?.loadState === 'loading' && !state.committed
    const observeFrame = (el) => {
      if (observations.has(el) || el.getAttribute('data-sidebar-browser-frame') !== 'webview') return
      const controller = new AbortController()
      const state = {
        controller, loadState: 'unknown', error: null, url: null, revision: 0,
        committed: false, messages: [], dropped: 0, pending: new Set(),
      }
      observations.set(el, state)
      const on = (type, fn) => el.addEventListener(type, fn, { signal: controller.signal })
      const fail = (error) => {
        state.loadState = 'failed'
        state.error = error
        // An IPC call against the discarded document may never settle. Don't
        // let its queue block the next navigation, or replay stale actions.
        frameQueues.delete(el)
        for (const reject of state.pending) reject(new Error(failureText(error)))
      }
      on('did-start-navigation', (e) => {
        if (!e.isMainFrame || e.isInPlace || !isPage(e.url)) return
        state.revision++
        state.url = e.url
        state.committed = false
        state.loadState = 'loading'
        state.error = null
        state.messages.length = 0
        state.dropped = 0
      })
      on('did-redirect-navigation', (e) => {
        if (e.isMainFrame && isPage(e.url)) state.url = e.url
      })
      on('did-navigate', (e) => {
        if (state.error || !isPage(e.url)) return
        // Discard messages from the previous document's unload handlers.
        state.messages.length = 0
        state.dropped = 0
        state.committed = true
        state.url = e.url
        state.loadState = 'loading'
      })
      on('did-fail-load', (e) => {
        if (!e.isMainFrame || !Number.isInteger(e.errorCode)) return
        if (e.errorCode === -3) {
          if (!state.error && !state.committed && e.validatedURL === state.url) state.loadState = 'unknown'
          return
        }
        if (isPage(e.validatedURL)) state.url = e.validatedURL
        fail(loadError(e.errorCode, e.errorDescription))
      })
      on('did-stop-loading', () => {
        // Electron also stops after failed requests and after the bootstrap.
        if (!state.error && state.committed) state.loadState = 'loaded'
      })
      on('render-process-gone', () => fail({ code: 0, name: 'ERR_RENDER_PROCESS_GONE', category: 'renderer', retryable: true }))
      on('console-message', (event) => {
        const { level, message } = event.details ?? event
        if (typeof message !== 'string') return
        const levels = ['debug', 'info', 'warning', 'error']
        const label = levels.includes(level) ? level : level === 'warn' ? 'warning' : Number.isInteger(level) ? levels[level] ?? 'info' : 'info'
        if (state.messages.length >= 100) { state.messages.shift(); state.dropped++ }
        state.messages.push({ level: label, message: message.slice(0, 1000), truncated: message.length > 1000 })
      })
    }
    const forgetFrame = (el, state) => {
      state.controller.abort()
      for (const reject of state.pending) reject(new Error('Browser tab closed or bridge stopped'))
      observations.delete(el)
    }
    const watchFrames = () => {
      const selector = 'webview[data-sidebar-browser-frame]'
      const observer = new MutationObserver((changes) => {
        for (const change of changes) {
          for (const node of change.addedNodes) {
            if (node.nodeType !== 1 || !node.isConnected) continue
            if (node.matches(selector)) observeFrame(node)
            for (const el of node.querySelectorAll(selector)) observeFrame(el)
          }
        }
      })
      observer.observe(document, { childList: true, subtree: true })
      for (const el of frameElements()) observeFrame(el)
      return () => {
        observer.disconnect()
        for (const [el, state] of observations) forgetFrame(el, state)
      }
    }

    const loadSnapshot = (el) => {
      const state = observations.get(el)
      if (!state) {
        const doc = safe(() => el.contentDocument)
        return { loadState: !isPage(safe(() => doc.location.href)) ? 'unknown' : doc.readyState === 'complete' ? 'loaded' : 'loading' }
      }
      if (state.error) return { loadState: 'failed', error: state.error }
      return { loadState: safe(() => el.isLoading()) ? 'loading' : state.loadState }
    }

    const describeFrames = () => {
      for (const [el, state] of observations) if (!el.isConnected) forgetFrame(el, state)
      return frameElements().map((el) => {
        observeFrame(el)
        const kind = el.getAttribute('data-sidebar-browser-frame') === 'webview' ? 'webview' : 'iframe'
        const base = {
          ...loadSnapshot(el),
          id: frameIdOf(el),
          kind,
          visible: isVisible(el),
          url: null,
          title: null,
          scriptable: false,
        }
        if (kind === 'webview') {
          const url = safe(() => (typeof el.getURL === 'function' ? el.getURL() : undefined))
          const state = observations.get(el)
          const current = (state.error || awaitingCommit(state)) && state.url ? state.url : url
          base.url = isPage(current) ? current.slice(0, 500) : null
          const title = safe(() => (typeof el.getTitle === 'function' ? el.getTitle() : undefined))
          const pollutedTitle = typeof title === 'string' && title.startsWith(TITLE_TAG)
          const active = !state.error && !awaitingCommit(state) && isPage(url)
          base.title = active && typeof title === 'string' && !pollutedTitle && !title.startsWith('about:blank#') ? title.slice(0, 500) : null
          base.scriptable = active && typeof el.executeJavaScript === 'function'
        } else {
          const doc = safe(() => el.contentDocument)
          if (doc) {
            base.url = safe(() => (doc.location ? String(doc.location.href).slice(0, 500) : null)) ?? null
            base.title = typeof doc.title === 'string' && doc.title.length > 0 ? doc.title.slice(0, 500) : null
            base.scriptable = true
          }
        }
        return base
      })
    }

    const findFrame = (frameId) => {
      const list = frameElements()
      if (list.length === 0) throw new Error('no Browser sidebar tab is open — the user must open the Browser panel first')
      if (typeof frameId === 'string' && frameId.length > 0) {
        const found = list.find((el) => frameIdOf(el) === frameId)
        if (found === undefined) {
          throw new Error(`browser frame "${frameId}" is not mounted (tab closed or sidebar switched) — run browser_status for current ids`)
        }
        lastTargetFrameId = frameId
        return found
      }
      const visible = list.filter((el) => isVisible(el))
      if (visible.length > 0) {
        const el = visible[visible.length - 1]
        lastTargetFrameId = frameIdOf(el)
        return el
      }
      if (lastTargetFrameId !== null) {
        const remembered = list.find((el) => frameIdOf(el) === lastTargetFrameId)
        if (remembered !== undefined) return remembered
      }
      return list[list.length - 1]
    }

    const kindOf = (el) => (el.getAttribute('data-sidebar-browser-frame') === 'webview' ? 'webview' : 'iframe')

    const jsonSafe = (value) => {
      if (value === undefined) return null
      try {
        const encoded = JSON.stringify(value)
        return encoded === undefined ? String(value) : JSON.parse(encoded)
      } catch {
        try {
          return String(value)
        } catch {
          return null
        }
      }
    }

    // ── frame evaluation ───────────────────────────────────────────────────

    const withFrameQueue = (el, run) => {
      const tail = frameQueues.get(el) ?? Promise.resolve()
      const next = tail.then(run, run)
      frameQueues.set(el, next.catch(() => {}))
      return next
    }

    const TITLE_TAG = '__dshbb__'

    const buildEnvelopeCode = (nonce, expression) => `(async () => {
  const nonce = ${JSON.stringify(nonce)}
  const slot = '__dshbb_out_' + nonce
  if (window[slot]) return window[slot]
  const safeSerialize = function (val) {
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') return 'null'
    try {
      if (typeof Node === 'function' && val instanceof Node) {
        return JSON.stringify({ nodeType: val.nodeType, nodeName: val.nodeName, id: val.id || undefined, text: (val.textContent || '').trim().slice(0, 200) })
      }
      const fast = JSON.stringify(val)
      return typeof fast === 'string' ? fast : 'null'
    } catch (err) {
      const stack = []
      const fallback = JSON.stringify(val, function (_k, v) {
        if (typeof v === 'bigint') return String(v)
        if (typeof v === 'function' || typeof v === 'symbol') return undefined
        if (v && typeof v === 'object') {
          while (stack.length > 0 && stack[stack.length - 1] !== this) stack.pop()
          if (stack.includes(v)) return '[Circular]'
          stack.push(v)
          if (typeof Node === 'function' && v instanceof Node) {
            return { nodeType: v.nodeType, nodeName: v.nodeName, id: v.id || undefined, text: (v.textContent || '').trim().slice(0, 200) }
          }
        }
        return v
      })
      return typeof fallback === 'string' ? fallback : 'null'
    }
  }
  let out
  try {
    const __value = await (\n${expression}\n)
    out = { __dshbb: nonce, json: safeSerialize(__value) }
  } catch (e) {
    const __msg = e && e.message ? e.message : String(e)
    out = { __dshbb: nonce, error: __msg }
  }
  try {
    Object.defineProperty(window, slot, { value: out, configurable: true, enumerable: false, writable: true })
    setTimeout(function () { try { delete window[slot] } catch (e) {} }, 10000)
  } catch (e) {}
  return out
})()`

    const buildTitleParkCode = (nonce) => `(() => {
  const nonce = ${JSON.stringify(nonce)}
  const slot = '__dshbb_out_' + nonce
  const out = window[slot]
  const prevRaw = document.title || ''
  const prev = prevRaw.startsWith('${TITLE_TAG}') ? '' : prevRaw
  try {
    Object.defineProperty(window, '__dshbb_prev_' + nonce, { value: prev, configurable: true, enumerable: false, writable: true })
  } catch (e) {}
  if (!out) {
    document.title = '${TITLE_TAG}' + nonce + ':ERR:' + encodeURIComponent('missing cached evaluation slot')
    return null
  }
  if (typeof out.error === 'string') {
    document.title = '${TITLE_TAG}' + nonce + ':ERR:' + encodeURIComponent(out.error)
    return null
  }
  const __bytes = new TextEncoder().encode(typeof out.json === 'string' ? out.json : 'null')
  let __bin = ''
  const chunk = 8192
  for (let i = 0; i < __bytes.length; i += chunk) {
    __bin += String.fromCharCode.apply(null, __bytes.subarray(i, i + chunk))
  }
  const __payload = '${TITLE_TAG}' + nonce + ':' + btoa(__bin)
  document.title = __payload.length <= 480000 ? __payload : '${TITLE_TAG}' + nonce + ':ERR:' + encodeURIComponent('result too large for the title channel; lower maxChars')
  return null
})()`

    const buildTitleRestoreCode = (nonce, fallbackTitle) => `(() => {
  const nonce = ${JSON.stringify(nonce)}
  const marker = '${TITLE_TAG}' + nonce + ':'
  const prevKey = '__dshbb_prev_' + nonce
  const slot = '__dshbb_out_' + nonce
  const prev = typeof window[prevKey] === 'string' ? window[prevKey] : ${JSON.stringify(fallbackTitle)}
  try { delete window[prevKey]; delete window[slot] } catch (e) {}
  if ((document.title || '').startsWith(marker)) document.title = prev
})()`

    const decodeTitlePayload = (raw, nonce) => {
      if (typeof raw !== 'string') return undefined
      const marker = `${TITLE_TAG}${nonce}:`
      if (!raw.startsWith(marker)) return undefined
      const payload = raw.slice(marker.length)
      if (payload.startsWith('ERR:')) {
        let message = 'bridge title-channel error'
        try {
          message = decodeURIComponent(payload.slice(4)) || message
        } catch {
          /* keep the generic message */
        }
        throw new Error(message)
      }
      const bin = atob(payload)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return JSON.parse(new TextDecoder().decode(bytes))
    }

    const getTitle = (el) => {
      const title = safe(() => (typeof el.getTitle === 'function' ? el.getTitle() : undefined))
      return typeof title === 'string' ? title : undefined
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /**
     * Evaluate `code` inside the frame with strictly ONE execution:
     * - Normal Electron builds relay the plain `{ __dshbb, json }` envelope
     *   directly without ever touching `document.title` (zero tab-title flicker,
     *   zero title clobbering after click/navigation, single IPC round-trip).
     * - If an Electron build drops resolved values, `buildTitleParkCode` parks
     *   the already-computed `window['__dshbb_out_' + nonce]` slot into
     *   `document.title` without re-running `code`, and restores the title only
     *   if it still holds our marker.
     */
    const evalInFrame = async (el, code, diag) => {
      const kind = kindOf(el)
      if (kind === 'webview') {
        if (typeof el.executeJavaScript !== 'function') {
          throw new Error('webview scripting is unavailable in this build')
        }
        checkLoad(el)
        const revision = observations.get(el)?.revision
        return await withFrameQueue(el, async () => {
          checkLoad(el)
          if (revision !== observations.get(el)?.revision) throw new Error('page changed while command was queued')
          if (awaitingCommit(observations.get(el))) throw new Error('navigation pending; use browser_wait before acting on this tab')
          const nonce = Math.random().toString(36).slice(2, 12) + Date.now().toString(36)
          const originalTitleRaw = getTitle(el)
          const originalTitle =
            typeof originalTitleRaw === 'string' && !originalTitleRaw.startsWith(TITLE_TAG)
              ? originalTitleRaw
              : ''
          let decoded
          let failure = null
          let direct
          try {
            direct = await el.executeJavaScript(buildEnvelopeCode(nonce, code), false)
          } catch (error) {
            failure = error instanceof Error ? error : new Error(String(error))
          }
          if (failure === null && direct && typeof direct === 'object' && direct.__dshbb === nonce) {
            if (diag) diag.relay = 'direct'
            if (typeof direct.error === 'string') {
              failure = new Error('page evaluation failed: ' + direct.error)
            } else {
              try {
                decoded = typeof direct.json === 'string' ? JSON.parse(direct.json) : null
              } catch (parseErr) {
                failure = parseErr instanceof Error ? parseErr : new Error(String(parseErr))
              }
            }
          } else if (failure === null) {
            if (diag) diag.relay = 'title-channel'
            await el.executeJavaScript(buildTitleParkCode(nonce), false).catch((err) => {
              failure = err instanceof Error ? err : new Error(String(err))
            })
            if (failure === null) {
              const deadline = Date.now() + 2500
              while (Date.now() < deadline) {
                const titleRaw = getTitle(el)
                try {
                  decoded = decodeTitlePayload(titleRaw, nonce)
                  failure = null
                } catch (error) {
                  decoded = undefined
                  failure = error instanceof Error ? error : new Error(String(error))
                  break
                }
                if (decoded !== undefined) break
                await sleep(60)
              }
            }
            await el.executeJavaScript(buildTitleRestoreCode(nonce, originalTitle), false).catch(() => {})
          }
          if (failure !== null) throw failure
          if (decoded === undefined) {
            throw new Error(
              `browser-bridge: evaluation relay did not answer; diag=${JSON.stringify(diag ?? {})}`,
            )
          }
          return decoded
        })
      }
      const doc = safe(() => el.contentDocument)
      if (!doc) {
        throw new Error(
          'this page is cross-origin: the browser blocks the app from reading or controlling it inside an iframe. ' +
            'Open it in the DeepSeek Harness desktop app for full access.',
        )
      }
      if (diag) diag.path = 'iframe-eval'
      const win = doc.defaultView
      if (!win) throw new Error('iframe has no window')
      const run = async () => {
        let out
        try {
          out = win.eval(code)
        } catch (error) {
          throw new Error('page evaluation failed: ' + (error?.message ?? String(error)))
        }
        if (out && typeof out.then === 'function') out = await out
        return out
      }
      return await withFrameQueue(el, run)
    }

    // ── page-side code builders (evaluated inside the page) ────────────────

    // HTML -> readable markdown, skipping hidden subtrees and preserving alt text
    // and current form values so agents see the actual live state of the page.
    const markdownCode = `(function () {
  var skip = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, SVG: 1 }
  var out = []
  var isHiddenEl = function (node) {
    if (node.hidden || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')) return true
    if (node.tagName === 'DIALOG' && !node.open) return true
    if (typeof getComputedStyle === 'function') {
      var st = getComputedStyle(node)
      if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.contentVisibility === 'hidden') return true
    }
    return false
  }
  var walk = function (node) {
    if (node.nodeType === 3) {
      var text = (node.textContent || '').replace(/\\s+/g, ' ')
      if (text.trim()) out.push(text)
      return
    }
    if (node.nodeType !== 1 || skip[node.tagName] || isHiddenEl(node)) return
    var tag = node.tagName
    if (tag === 'BR') { out.push('\\n'); return }
    if (tag === 'IMG') {
      var alt = (node.getAttribute('alt') || '').trim()
      if (alt) out.push('[' + alt + ']')
      return
    }
    if (tag === 'INPUT') {
      var it = String(node.getAttribute('type') || 'text').toLowerCase()
      if (it === 'hidden') return
      if (it === 'checkbox' || it === 'radio') {
        out.push(node.checked ? '[x] ' : '[ ] ')
        return
      }
      var iv = typeof node.value === 'string' && node.value ? node.value : (node.getAttribute('placeholder') || '')
      if (iv) out.push('[' + it + ': ' + iv.slice(0, 120) + ']')
      return
    }
    if (tag === 'TEXTAREA') {
      var tv = typeof node.value === 'string' && node.value ? node.value : (node.getAttribute('placeholder') || '')
      if (tv) out.push('[textarea: ' + tv.slice(0, 200) + ']')
      return
    }
    if (tag === 'SELECT') {
      var opt = node.selectedOptions && node.selectedOptions[0]
      var sv = opt ? (opt.textContent || opt.value || '').trim() : (node.value || '')
      if (sv) out.push('[select: ' + sv.slice(0, 120) + ']')
      return
    }
    var heading = /^H([1-6])$/.exec(tag)
    if (heading) out.push('\\n\\n' + '#'.repeat(Number(heading[1])) + ' ')
    else if (tag === 'P' || tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'LI' || tag === 'TR') out.push('\\n')
    else if (tag === 'TD' || tag === 'TH') out.push(' | ')
    if (tag === 'LI') out.push('- ')
    if (tag === 'A') out.push('[')
    if (tag === 'TABLE') out.push('\\n')
    for (var i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i])
    if (tag === 'A') {
      var href = node.getAttribute('href') || ''
      out.push('](' + href + ')')
    }
    if (heading || tag === 'P' || tag === 'TR' || tag === 'TABLE') out.push('\\n')
  }
  if (document.body) walk(document.body)
  var md = out.join('').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim()
  var ld = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).map(function (s) { return (s.textContent || '').trim() }).filter(Boolean)
  if (ld.length) md += '\\n\\n## JSON-LD\\n\\n' + ld.map(function (b) { return '\`\`\`json\\n' + b.slice(0, 4000) + '\\n\`\`\`' }).join('\\n\\n')
  return md
})()`

    const elementsCode = `(function () {
  var sel = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="combobox"],[role="searchbox"],[role="textbox"],[contenteditable="true"],[contenteditable=""]'
  var nodes = Array.from((document.body || document).querySelectorAll(sel))
  var refs = [null]
  var lines = []
  var clean = function (s) { return String(s || '').replace(/\\s+/g, ' ').trim() }
  var isShown = function (el) {
    if (!el.isConnected || el.getClientRects().length === 0) return false
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      if (n.hidden || n.getAttribute('aria-hidden') === 'true' || n.hasAttribute('inert')) return false
      if (n.tagName === 'DIALOG' && !n.open) return false
      if (typeof getComputedStyle === 'function') {
        var st = getComputedStyle(n)
        if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.contentVisibility === 'hidden') return false
        if (st.opacity !== '' && parseFloat(st.opacity) === 0) return false
      }
    }
    return true
  }
  var labelOf = function (el) {
    var aria = clean(el.getAttribute('aria-label'))
    if (aria) return aria
    var by = clean(el.getAttribute('aria-labelledby'))
    if (by) {
      var parts = by.split(/\\s+/).map(function (id) { var t = document.getElementById(id); return t ? clean(t.textContent) : '' }).filter(Boolean)
      if (parts.length) return parts.join(' ')
    }
    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      try {
        var lbl = document.querySelector('label[for=' + JSON.stringify(el.id) + ']')
        if (lbl) { var lt = clean(lbl.textContent); if (lt) return lt }
      } catch (e) {}
    }
    var wrapLbl = el.closest && el.closest('label')
    if (wrapLbl && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      var wt = clean(wrapLbl.textContent)
      if (wt) return wt
    }
    var tag = el.tagName
    if (tag === 'INPUT') {
      var it = String(el.getAttribute('type') || 'text').toLowerCase()
      if (it === 'submit' || it === 'button' || it === 'reset') {
        var iv = clean(el.value)
        if (iv) return iv
      }
    }
    var ph = clean(el.getAttribute('placeholder')) || clean(el.getAttribute('title')) || clean(el.getAttribute('alt')) || clean(el.getAttribute('name'))
    var txt = tag === 'SELECT' ? '' : clean(el.innerText || el.textContent)
    return txt || ph || ''
  }
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i]
    var tag = el.tagName.toLowerCase()
    var itype = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : ''
    if (tag === 'input' && itype === 'hidden') continue
    if (!isShown(el)) continue
    var idx = refs.length
    refs.push(el)
    var role = clean(el.getAttribute('role'))
    var kind = tag === 'input' ? 'input[' + itype + ']' : (role && tag === 'div' || role && tag === 'span' ? role : tag + (role && role !== tag ? '[' + role + ']' : ''))
    var label = labelOf(el).slice(0, 100)
    var extras = []
    if (tag === 'a') {
      var href = clean(el.getAttribute('href'))
      if (href && !href.startsWith('javascript:')) extras.push('-> ' + href.slice(0, 100))
    } else if (tag === 'input' && (itype === 'checkbox' || itype === 'radio')) {
      extras.push(el.checked ? '[checked]' : '[unchecked]')
    } else if (tag === 'input' || tag === 'textarea') {
      if (typeof el.value === 'string' && el.value.length > 0) extras.push('value=' + JSON.stringify(el.value.slice(0, 80)))
    } else if (tag === 'select') {
      var sopt = el.selectedOptions && el.selectedOptions[0]
      var cur = sopt ? clean(sopt.textContent) || el.value : el.value
      extras.push('value=' + JSON.stringify(String(cur || '').slice(0, 60)))
    } else if (el.isContentEditable) {
      var ct = clean(el.textContent)
      if (ct) extras.push('value=' + JSON.stringify(ct.slice(0, 80)))
    }
    if (el.getAttribute('aria-checked') === 'true') extras.push('[checked]')
    if (el.getAttribute('aria-expanded') === 'true') extras.push('[expanded]')
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') extras.push('[disabled]')
    lines.push('[@' + idx + '] ' + kind + (label ? ' ' + JSON.stringify(label) : '') + (extras.length ? ' ' + extras.join(' ') : ''))
  }
  try {
    Object.defineProperty(window, '__dshbb_refs', { value: refs, configurable: true, enumerable: false, writable: true })
  } catch (e) {}
  return lines.length ? lines.join('\\n') : '(no visible interactive elements)'
})()`

    const htmlCode = `(function () {
  var root = document.documentElement
  if (!root) return ''
  var clone = root.cloneNode(true)
  Array.from(clone.querySelectorAll('script, style, noscript, svg')).forEach(function (n) { n.remove() })
  return clone.outerHTML
})()`

    const readCode = (maxChars, mode) => `(async () => {
  const d = document
  const body = d.body
  const rawTitle = d.title || ''
  const mode = ${JSON.stringify(mode)}
  let content = ''
  if (mode === 'markdown') content = ${markdownCode}
  else if (mode === 'html') content = ${htmlCode}
  else if (mode === 'elements') content = ${elementsCode}
  else content = body && typeof body.innerText === 'string' ? body.innerText : ''
  const str = String(content == null ? '' : content)
  return {
    url: d.location ? String(d.location.href) : null,
    title: rawTitle.startsWith('__dshbb__') ? '' : rawTitle,
    text: str.slice(0, ${maxChars}),
    totalTextLength: str.length,
    readyState: d.readyState,
    scrollY: Math.round(scrollY || 0),
    scrollHeight: Math.round(((d.scrollingElement || d.documentElement) || {}).scrollHeight || 0),
    viewportHeight: Math.round(innerHeight || 0)
  }
})()`

    const resolveSelectorHelper = `const resolveNodes = function (sel) {
    const refMatch = /^@(\\d+)$/.exec(String(sel || '').trim())
    if (refMatch) {
      const refs = window.__dshbb_refs
      if (!Array.isArray(refs)) return { error: 'no @ref table in this page yet — run browser_read with mode "elements" first' }
      const node = refs[Number(refMatch[1])]
      if (!node) return { error: 'unknown element ref ' + sel + ' — run browser_read with mode "elements" for current refs' }
      if (!node.isConnected) return { error: 'element ref ' + sel + ' is stale (removed from DOM) — run browser_read with mode "elements" again' }
      return { nodes: [node] }
    }
    try {
      return { nodes: Array.from(document.querySelectorAll(sel)) }
    } catch (e) {
      return { error: 'invalid selector: ' + (e && e.message ? e.message : String(e)) }
    }
  }
  const isNodeShown = function (node) {
    if (!node || !node.isConnected) return false
    if (node !== document.body && node.getClientRects().length === 0) return false
    for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.hidden || cur.getAttribute('aria-hidden') === 'true' || cur.hasAttribute('inert')) return false
      if (typeof getComputedStyle === 'function') {
        const st = getComputedStyle(cur)
        if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse' || st.contentVisibility === 'hidden') return false
        if (st.opacity !== '' && parseFloat(st.opacity) === 0) return false
      }
    }
    return true
  }
  const nodeSearchText = function (node) {
    const parts = []
    const txt = (node.innerText || node.textContent || '').replace(/\\s+/g, ' ').trim()
    if (txt) parts.push(txt)
    if (node.tagName === 'INPUT' && typeof node.value === 'string' && node.value.trim()) parts.push(node.value.trim())
    for (const attr of ['aria-label', 'title', 'placeholder', 'alt']) {
      const v = (node.getAttribute && node.getAttribute(attr) || '').trim()
      if (v) parts.push(v)
    }
    return parts.join(' ').toLowerCase()
  }`

    const clickCode = (selector, text, index, x, y) => `(async () => {
  ${resolveSelectorHelper}
  let el = null
  const index = ${Number.isInteger(index) ? index : 'null'}
  const point = ${x !== null && y !== null ? `{ x: ${x}, y: ${y} }` : 'null'}
  const selector = ${JSON.stringify(selector ?? null)}
  const rawText = ${JSON.stringify(text ?? null)}
  const needle = rawText ? rawText.replace(/\\s+/g, ' ').trim().toLowerCase() : ''
  if (point) {
    el = document.elementFromPoint(point.x, point.y)
    if (!el) return { found: false, error: 'no element at ' + point.x + ',' + point.y }
  }
  if (!el && selector) {
    const res = resolveNodes(selector)
    if (res.error) return { found: false, error: res.error }
    let matches = res.nodes
    if (needle) {
      matches = matches.filter(function (n) { return nodeSearchText(n).includes(needle) })
    }
    if (index !== null) {
      el = matches[index] || null
      if (!el) {
        return {
          found: false,
          error: (needle ? 'selector + text' : 'selector') + ' matched ' + matches.length + ' element(s); index ' + index + ' is out of range'
        }
      }
    } else {
      el = matches.find(isNodeShown) || matches[0] || null
    }
  }
  if (!el && needle && !selector) {
    const interactiveSel = 'a,button,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],input[type="submit"],input[type="button"],input[type="reset"],summary,label'
    const fallbackSel = 'li,td,th,span,div,p,h1,h2,h3,h4,h5,h6'
    const pickPool = function (sel) {
      const raw = Array.from((document.body || document).querySelectorAll(sel)).filter(function (c) {
        return isNodeShown(c) && nodeSearchText(c).includes(needle)
      })
      // Drop outer wrappers that merely enclose a deeper matching element in the same pool.
      return raw.filter(function (c) {
        return !raw.some(function (other) { return other !== c && c.contains(other) })
      })
    }
    let pool = pickPool(interactiveSel)
    if (pool.length === 0) pool = pickPool(fallbackSel)
    if (index !== null) {
      el = pool[index] || null
      if (!el) return { found: false, error: 'text matched ' + pool.length + ' element(s); index ' + index + ' is out of range' }
    } else if (pool.length > 0) {
      let best = null
      let bestScore = Infinity
      for (const candidate of pool) {
        const label = nodeSearchText(candidate)
        const exact = label === needle ? 0 : 1000
        const score = exact + label.length
        if (score < bestScore) { best = candidate; bestScore = score }
      }
      el = best
    }
  }
  if (!el) return { found: false }
  try { el.scrollIntoView({ block: 'center', inline: 'nearest' }) } catch (e) {}
  let clickError = null
  try {
    if (typeof el.click === 'function') {
      el.click()
    } else {
      const r = el.getBoundingClientRect()
      const base = { bubbles: true, cancelable: true, composed: true, clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2), button: 0 }
      const fire = function (type) {
        let ev
        try { ev = new PointerEvent(type, Object.assign({}, base, { pointerId: 1, pointerType: 'mouse', isPrimary: true })) }
        catch (e) { ev = new MouseEvent(type, base) }
        el.dispatchEvent(ev)
      }
      fire('pointerdown'); fire('mousedown'); fire('pointerup'); fire('mouseup')
      el.dispatchEvent(new MouseEvent('click', base))
    }
  } catch (e) { clickError = e && e.message ? e.message : String(e) }
  const rect = el.getBoundingClientRect()
  const labelText = ((el.innerText || el.textContent || (el.tagName === 'INPUT' ? el.value : '') || el.getAttribute('aria-label') || '')).replace(/\\s+/g, ' ').trim().slice(0, 120)
  const out = { found: true, tag: el.tagName, id: el.id || undefined, text: labelText || undefined, rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } }
  if (clickError) out.error = 'click failed: ' + clickError
  return out
})()`

    const typeCode = (selector, text, clear, pressEnter) => `(async () => {
  ${resolveSelectorHelper}
  const res = resolveNodes(${JSON.stringify(selector)})
  if (res.error) return { found: false, error: res.error }
  const el = res.nodes.find(isNodeShown) || res.nodes[0] || null
  if (!el) return { found: false }
  const tag = el.tagName
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return { found: true, tag: tag, error: 'target element is disabled' }
  }
  if (tag === 'SELECT') {
    const wanted = ${JSON.stringify(text)}
    const wantedLower = wanted.trim().toLowerCase()
    const opts = Array.from(el.options || [])
    const chosen =
      opts.find(function (o) { return o.value === wanted }) ||
      opts.find(function (o) { return (o.textContent || '').trim() === wanted.trim() }) ||
      opts.find(function (o) { return o.value.toLowerCase() === wantedLower }) ||
      opts.find(function (o) { return (o.textContent || '').trim().toLowerCase() === wantedLower }) ||
      opts.find(function (o) { return (o.textContent || '').trim().toLowerCase().includes(wantedLower) })
    if (!chosen) {
      const sample = opts.slice(0, 12).map(function (o) { return JSON.stringify((o.textContent || '').trim() || o.value) }).join(', ')
      return { found: true, tag: tag, error: 'no <option> matched ' + JSON.stringify(wanted) + (sample ? ' (available: ' + sample + ')' : '') }
    }
    el.focus()
    el.value = chosen.value
    chosen.selected = true
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }))
    return { found: true, tag: tag, value: String(el.value || '').slice(0, 200) }
  }
  const editable = el.isContentEditable === true
  const inputType = String(el.getAttribute('type') || 'text').toLowerCase()
  const typable = editable || tag === 'TEXTAREA' || (tag === 'INPUT' && !['checkbox','radio','button','submit','reset','image','file','range','color','hidden'].includes(inputType))
  if (!typable) return { found: false, tag: tag, error: 'target has no text value (use browser_click for buttons/checkboxes, browser_evaluate for custom widgets)' }
  if (!editable && el.readOnly) return { found: true, tag: tag, error: 'target input is readOnly' }
  const textToWrite = ${JSON.stringify(text)}
  const shouldClear = ${clear ? 'true' : 'false'}
  const beforeValue = editable ? (el.textContent || '') : String(el.value || '')
  el.focus()
  if (editable) {
    try {
      const sel = getSelection()
      const range = document.createRange()
      range.selectNodeContents(el)
      if (!shouldClear) range.collapse(false)
      sel.removeAllRanges()
      sel.addRange(range)
      if (shouldClear) document.execCommand('delete')
      const ok = textToWrite.length === 0 ? true : document.execCommand('insertText', false, textToWrite)
      if (!ok) {
        el.textContent = (shouldClear ? '' : beforeValue) + textToWrite
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: textToWrite, inputType: 'insertText' })) }
        catch (e2) { el.dispatchEvent(new Event('input', { bubbles: true })) }
      }
    } catch (e) {
      return { found: true, tag: el.tagName, error: 'insertText failed: ' + e.message }
    }
  } else {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    const next = (shouldClear ? '' : beforeValue) + textToWrite
    if (desc && desc.set) desc.set.call(el, next)
    else el.value = next
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: textToWrite, inputType: shouldClear ? 'insertReplacementText' : 'insertText' }))
    } catch (e) {
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  // Verify BEFORE pressing Enter: chat composers and search boxes routinely
  // clear their input on Enter, which previously caused a false error and
  // tricked agents into submitting a duplicate message.
  const writtenBeforeEnter = editable ? (el.textContent || '') : String(el.value || '')
  const accepted =
    textToWrite.length === 0
      ? (!shouldClear || writtenBeforeEnter.length === 0)
      : (writtenBeforeEnter.includes(textToWrite) || (writtenBeforeEnter !== beforeValue && writtenBeforeEnter.length > 0))
  if (!accepted) {
    return { found: true, tag: el.tagName, error: 'typed, but the value did not change (the page may have rejected the input)' }
  }
  ${pressEnter ? `const keyInit = { bubbles: true, cancelable: true, composed: true, key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }
  const kdNotCancelled = el.dispatchEvent(new KeyboardEvent('keydown', keyInit))
  el.dispatchEvent(new KeyboardEvent('keypress', Object.assign({}, keyInit, { charCode: 13 })))
  el.dispatchEvent(new KeyboardEvent('keyup', keyInit))
  if (kdNotCancelled && tag === 'INPUT' && el.form && el.isConnected && String(el.value || '') === writtenBeforeEnter && typeof el.form.requestSubmit === 'function') {
    try { el.form.requestSubmit() } catch (e) {}
  }` : ''}
  const finalValue = editable ? (el.textContent || '') : String(el.value || '')
  return { found: true, tag: el.tagName, value: finalValue.slice(0, 200) }
})()`

    const pressCode = (key) => `(async () => {
  const named = Object.assign(Object.create(null), {
    enter: ['Enter', 'Enter', 13], return: ['Enter', 'Enter', 13],
    tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
    backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46],
    arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
    arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
    pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
    home: ['Home', 'Home', 36], end: ['End', 'End', 35],
    space: [' ', 'Space', 32], ' ': [' ', 'Space', 32]
  })
  const rawKey = ${JSON.stringify(String(key))}
  let spec = named[rawKey.toLowerCase()]
  if (!spec) {
    if (/^[a-zA-Z]$/.test(rawKey)) {
      const upper = rawKey.toUpperCase()
      spec = [rawKey, 'Key' + upper, upper.charCodeAt(0)]
    } else if (/^[0-9]$/.test(rawKey)) {
      spec = [rawKey, 'Digit' + rawKey, rawKey.charCodeAt(0)]
    } else {
      spec = [rawKey, rawKey, 0]
    }
  }
  const el = document.activeElement || document.body
  const make = function (extra) { return Object.assign({ bubbles: true, cancelable: true, composed: true, key: spec[0], code: spec[1] }, extra) }
  el.dispatchEvent(new KeyboardEvent('keydown', make({ keyCode: spec[2], which: spec[2], charCode: 0 })))
  if (spec[0].length === 1 || spec[0] === 'Enter') {
    const charCode = spec[0].length === 1 ? spec[0].charCodeAt(0) : 13
    el.dispatchEvent(new KeyboardEvent('keypress', make({ keyCode: charCode, which: charCode, charCode: charCode })))
  }
  el.dispatchEvent(new KeyboardEvent('keyup', make({ keyCode: spec[2], which: spec[2], charCode: 0 })))
  return { dispatched: true, target: el.tagName }
})()`

    const scrollCode = (direction, amountPx, to, selector) => `(async () => {
  ${resolveSelectorHelper}
  const explicitSel = ${JSON.stringify(selector ?? null)}
  let target = null
  let isRoot = false
  if (explicitSel) {
    const res = resolveNodes(explicitSel)
    if (res.error) return { error: res.error }
    target = res.nodes.find(isNodeShown) || res.nodes[0] || null
    if (!target) return { error: 'scroll container not found: ' + explicitSel }
  } else {
    const se = document.scrollingElement || document.documentElement
    const rootScrollable = se && se.scrollHeight > ((innerHeight || se.clientHeight || 0) + 2)
    if (rootScrollable) {
      target = se
      isRoot = true
    } else if (document.body) {
      // Modern full-viewport SPAs lock html/body at 100vh and scroll an inner pane.
      let best = null
      let bestArea = 0
      const all = document.body.querySelectorAll('*')
      for (let i = 0; i < all.length; i++) {
        const cand = all[i]
        if (cand.scrollHeight <= cand.clientHeight + 4 || cand.clientHeight <= 40 || cand.clientWidth <= 40) continue
        const st = getComputedStyle(cand)
        if (st.display === 'none' || st.visibility === 'hidden') continue
        const oy = st.overflowY
        if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue
        const area = cand.clientWidth * cand.clientHeight
        if (area > bestArea) { best = cand; bestArea = area }
      }
      if (best) target = best
      else { target = se; isRoot = true }
    }
  }
  const delta = ${direction === 'up' ? -amountPx : amountPx}
  const to = ${JSON.stringify(to ?? null)}
  if (target) {
    if (to === 'top') {
      if (isRoot) scrollTo(0, 0)
      target.scrollTop = 0
    } else if (to === 'bottom') {
      const maxTop = target.scrollHeight
      if (isRoot) scrollTo(0, maxTop)
      target.scrollTop = maxTop
    } else if (isRoot) {
      scrollBy(0, delta)
    } else {
      target.scrollTop = Math.max(0, target.scrollTop + delta)
    }
  }
  await new Promise(function (r) { setTimeout(r, 150) })
  const pos = isRoot ? (scrollY || (target && target.scrollTop) || 0) : ((target && target.scrollTop) || 0)
  const total = (target && target.scrollHeight) || 0
  return { scrollY: Math.round(pos), scrollHeight: Math.round(total) }
})()`

    // Resource Timing is a page-owned, finite history, not a network interceptor.
    // Strip URL credentials, search and hash before the values leave the guest.
    const resourcesCode = (limit) => `(() => {
      const entries = performance.getEntriesByType('resource').filter(e => /^https?:/i.test(e.name))
      return { total: entries.length, resources: entries.slice(-${limit}).map(e => {
        const url = new URL(e.name)
        return {
          url: (url.origin + url.pathname).slice(0, 500),
          type: String(e.initiatorType || 'other').slice(0, 40),
          durationMs: Math.round(e.duration),
          ...(e.responseStatus > 0 ? { status: e.responseStatus } : {})
        }
      }) }
    })()`

    const waitCode = (selector, urlIncludes, textIncludes) => `(async () => {
  ${resolveSelectorHelper}
  const d = document
  const rawTitle = d.title || ''
  const selector = ${JSON.stringify(selector)}
  const urlIncludes = ${JSON.stringify(urlIncludes)}
  const textIncludes = ${JSON.stringify(textIncludes)}
  const href = d.location ? String(d.location.href) : ''
  const bodyText = textIncludes ? (d.body && typeof d.body.innerText === 'string' ? d.body.innerText : '') : ''
  let matched = 0
  let selectorError = null
  if (selector) {
    const res = resolveNodes(selector)
    if (res.error) selectorError = res.error
    else matched = res.nodes.length
  }
  const urlOk = !urlIncludes || href.includes(urlIncludes)
  const textOk = !textIncludes || bodyText.includes(textIncludes)
  const selectorOk = !selector || matched > 0
  return {
    matched: selector ? selectorOk && urlOk && textOk : urlOk && textOk,
    matchCount: matched,
    url: href || null,
    title: rawTitle.startsWith('__dshbb__') ? '' : rawTitle,
    readyState: d.readyState,
    ...(selectorError ? { error: selectorError } : {})
  }
})()`

    // Compile-check first so a statement or a thrown error comes back as the
    // page's own message instead of Electron's generic "Script failed to
    // execute" wrapper, which hides the real reason. Surround with newlines so
    // a trailing // comment never swallows the closing parenthesis.
    const evaluateCode = (expression) => `(async () => {
  try { const AsyncFn = (async function () {}).constructor; new AsyncFn('return (\\n' + ${JSON.stringify(expression)} + '\\n)') } catch (e) {
    return { __dshbbError: 'expression must be a value, not a statement (' + (e && e.message ? e.message : e) + '). Wrap statements in an IIFE: (() => { ...; return value })()' }
  }
  try { return await (\n${expression}\n) } catch (e) {
    return { __dshbbError: 'page threw: ' + (e && e.message ? e.message : String(e)) }
  }
})()`

    const vizError = (error) => /UnknownVizError|ERR_ABORTED|not attached/i.test(error instanceof Error ? error.message : String(error))

    const screenshotFrame = async (el) => {
      if (kindOf(el) !== 'webview') {
        throw new Error('screenshot requires the desktop app: the Web build embeds pages in an iframe that cannot be captured')
      }
      if (typeof el.capturePage !== 'function') throw new Error('capturePage is not available on this webview')
      if (document.visibilityState === 'hidden') {
        throw new Error('screenshot needs the DeepSeek Harness window visible on screen (it is currently minimized or hidden by the OS); restore the window and retry')
      }
      // Electron only composites the webview that is actually painted. A hidden
      // tab can still report a box, and a tab brought forward by focus can stay
      // uncapturable afterwards. Fail on either without touching the GUI.
      if (page.uncapturable.has(el)) {
        throw new Error('screenshot cannot capture this tab: a previous capturePage never settled on this webview. Open a fresh tab with browser_open instead of retrying this frame')
      }
      if (!isVisible(el)) {
        throw new Error('screenshot needs the tab on screen. This tab is hidden (an ancestor is display:none, visibility:hidden, or collapsed). Switch to it in the right Sidebar and retry; background tabs are not focused automatically')
      }
      return await captureVisible(el)
    }

    const captureVisible = async (el) => {
      const capture = () =>
        new Promise((resolve, reject) => {
          let settled = false
          const timer = setTimeout(() => {
            if (settled) return
            settled = true
            // Only mark the tab uncapturable if the DSH window itself is still visible;
            // minimizing the app mid-capture is temporary and should not poison the tab.
            if (document.visibilityState !== 'hidden') page.uncapturable.add(el)
            reject(
              new Error(
                'capturePage did not settle in 4s. This tab is not being composited; open a fresh tab with browser_open instead of retrying this frame',
              ),
            )
          }, 4000)
          el.capturePage().then(
            (image) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              resolve(image)
            },
            (error) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              if (vizError(error)) {
                reject(
                  new Error(
                    'capturePage failed because the tab is not on screen (Electron compositor). Switch to the tab in the right Sidebar — do not minimize the window — and retry',
                  ),
                )
                return
              }
              reject(error)
            },
          )
        })
      let image = await capture()
      if (image && typeof image.isEmpty === 'function' && image.isEmpty()) {
        await sleep(800)
        image = await capture()
      }
      if (image && typeof image.isEmpty === 'function' && image.isEmpty()) {
        throw new Error('capturePage returned an empty image — the tab is hidden or the window is minimized; switch to it in the sidebar and retry')
      }
      if (image && typeof image.getSize === 'function') {
        const size = image.getSize()
        if (!size || size.width <= 1 || size.height <= 1) {
          throw new Error('capturePage returned a blank image — the tab is hidden or the window is minimized; switch to it in the sidebar and retry')
        }
      }
      const dataUrl = image && typeof image.toDataURL === 'function' ? image.toDataURL() : null
      if (!dataUrl || dataUrl.length < 100) throw new Error('capturePage returned no usable image')
      return dataUrl
    }

    // ── command execution ──────────────────────────────────────────────────

    const runCommand = async (command) => {
      const args = command.args ?? {}
      switch (command.action) {
        case 'open': {
          const sidebar = ctxRef.sidebarRight
          if (!sidebar || typeof sidebar.openTab !== 'function') {
            throw new Error('sidebarRight service unavailable in this client build')
          }
          const target = String(args.url ?? '')
          const before = new Set(frameElements().map((el) => frameIdOf(el)))
          // openTab has been observed to never settle even after the tab exists.
          // The new frame is the success signal; the promise is only a bound so
          // a hang cannot pin this command until the host times out.
          let settled = false
          let openError = null
          const opened = Promise.resolve(sidebar.openTab('browser', { params: { url: target } })).then(
            (value) => {
              settled = true
              return value
            },
            (error) => {
              settled = true
              openError = error instanceof Error ? error : new Error(String(error))
              throw openError
            },
          )
          opened.catch(() => {})
          const appeared = (async () => {
            const deadline = Date.now() + 8000
            while (Date.now() < deadline) {
              if (frameElements().some((el) => !before.has(frameIdOf(el)))) return true
              if (openError) throw openError
              await sleep(200)
            }
            return false
          })()
          const tabReady = await Promise.race([
            opened.then(() => true, () => false),
            appeared,
          ])
          if (!tabReady && !frameElements().some((el) => !before.has(frameIdOf(el)))) {
            if (openError) throw openError
            if (!settled) throw new Error('sidebar openTab did not settle within 8s and no new tab appeared')
          }
          let origin = null
          try { origin = new URL(target).origin } catch (e) { origin = null }
          const deadline = Date.now() + 4000
          let matched = null
          while (Date.now() < deadline) {
            await sleep(100)
            const fresh = describeFrames().filter((frame) => !before.has(frame.id))
            matched = fresh.find((frame) => frame.url === target)
              ?? fresh.find((frame) => origin && safe(() => new URL(frame.url).origin) === origin)
              ?? (fresh.length === 1 ? fresh[0] : null)
            if (matched && (matched.loadState === 'failed' || matched.loadState === 'loaded' || matched.kind === 'iframe')) break
          }
          if (!matched) return { opened: false, loadState: 'unknown' }
          lastTargetFrameId = matched.id
          // Publish the new id before returning it: the next tool may use it immediately.
          await reportState().catch(() => {})
          return {
            opened: true, frameId: matched.id, url: matched.url ?? target,
            loadState: matched.loadState, error: matched.error,
          }
        }
        case 'console': {
          const el = findFrame(command.frameId)
          const state = observations.get(el)
          if (!state) throw new Error('Console messages require a Desktop webview')
          const filtered = state.messages.filter((item) => !args.level || item.level === args.level)
          return { messages: filtered.slice(-args.limit), total: filtered.length, dropped: state.dropped }
        }
        case 'resources': {
          const el = findFrame(command.frameId)
          const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit)) || 20))
          return jsonSafe(await evalInFrame(el, resourcesCode(limit)))
        }
        case 'read': {
          const el = findFrame(command.frameId)
          const mode = args.mode === 'markdown' || args.mode === 'html' || args.mode === 'elements' ? args.mode : 'text'
          const value = await evalInFrame(el, readCode(Math.max(200, Math.min(60000, Number(args.maxChars) || 12000)), mode))
          return jsonSafe(value)
        }
        case 'evaluate': {
          const el = findFrame(command.frameId)
          const expression = String(args.expression ?? 'null')
          // Reject statements before they reach the guest: a statement makes the
          // generated snippet fail to parse, and Electron then reports only the
          // generic "Script failed to execute", hiding the real reason.
          try {
            const AsyncFunction = (async function () {}).constructor
            new AsyncFunction('return (\n' + expression + '\n)')
          } catch (error) {
            throw new Error(
              'expression must be a value, not a statement (' +
                (error instanceof Error ? error.message : String(error)) +
                '). Wrap statements in an IIFE: (() => { ...; return value })()',
            )
          }
          const value = await evalInFrame(el, evaluateCode(expression))
          if (value && typeof value === 'object' && typeof value.__dshbbError === 'string') {
            throw new Error(value.__dshbbError)
          }
          return { result: jsonSafe(value) }
        }
        case 'click': {
          const el = findFrame(command.frameId)
          const index = Number.isInteger(args.index) ? args.index : null
          const x = Number.isFinite(args.x) ? Math.round(args.x) : null
          const y = Number.isFinite(args.y) ? Math.round(args.y) : null
          return jsonSafe(await evalInFrame(el, clickCode(args.selector ?? null, args.text ?? null, index, x, y)))
        }
        case 'type': {
          const el = findFrame(command.frameId)
          return jsonSafe(await evalInFrame(el, typeCode(String(args.selector ?? ''), String(args.text ?? ''), args.clear !== false, args.pressEnter === true)))
        }
        case 'press': {
          const el = findFrame(command.frameId)
          return jsonSafe(await evalInFrame(el, pressCode(String(args.key ?? ''))))
        }
        case 'scroll': {
          const el = findFrame(command.frameId)
          const res = jsonSafe(await evalInFrame(el, scrollCode(args.direction === 'up' ? 'up' : 'down', Number(args.amountPx) || 600, args.to ?? null, args.selector ?? null)))
          if (res && typeof res.error === 'string') throw new Error(res.error)
          return res
        }
        case 'screenshot': {
          const el = findFrame(command.frameId)
          return { dataUrl: await screenshotFrame(el) }
        }
        case 'wait': {
          const el = findFrame(command.frameId)
          const state = observations.get(el)
          const untilLoad = args.waitUntil === 'load'
          const timeoutMs = Math.max(500, Math.min(30_000, Number(args.timeoutMs) || 10_000))
          const selector = typeof args.selector === 'string' && args.selector.length > 0 ? args.selector : null
          const urlIncludes = typeof args.urlIncludes === 'string' && args.urlIncludes.length > 0 ? args.urlIncludes : null
          const textIncludes = typeof args.textIncludes === 'string' && args.textIncludes.length > 0 ? args.textIncludes : null
          const startedAt = Date.now()
          const deadline = startedAt + timeoutMs
          let last = null
          while (Date.now() < deadline) {
            checkLoad(el)
            if (!el.isConnected) throw new Error('target browser tab was closed while waiting')
            const revision = state?.revision
            if (awaitingCommit(state) || (untilLoad && loadSnapshot(el).loadState === 'loading')) {
              await sleep(100)
              continue
            }
            if (!untilLoad && !selector && !textIncludes && urlIncludes && kindOf(el) === 'webview') {
              const liveUrl = safe(() => (typeof el.getURL === 'function' ? el.getURL() : undefined))
              const liveTitle = getTitle(el)
              if (typeof liveUrl === 'string' && liveUrl.includes(urlIncludes)) {
                return {
                  matched: true,
                  matchCount: 0,
                  url: liveUrl,
                  title: typeof liveTitle === 'string' && !liveTitle.startsWith(TITLE_TAG) ? liveTitle : '',
                  readyState: 'loading',
                  waitedMs: Date.now() - startedAt,
                }
              }
            }
            const remainingMs = Math.max(1, deadline - Date.now())
            let probeTimer
            let rejectProbe
            try {
              const raw = await Promise.race([
                evalInFrame(el, waitCode(selector, urlIncludes, textIncludes)),
                new Promise((_, reject) => {
                  rejectProbe = reject
                  state?.pending.add(reject)
                  probeTimer = setTimeout(() => reject(new Error('wait probe timed out')), remainingMs)
                }),
              ])
              last = jsonSafe(raw)
            } catch (probeError) {
              last = null
              const msg = probeError instanceof Error ? probeError.message : String(probeError)
              if (/cross-origin|unavailable in this build|not mounted|^Page load failed|bridge stopped/i.test(msg)) throw probeError
              if (!el.isConnected) throw new Error('target browser tab was closed while waiting')
            } finally {
              clearTimeout(probeTimer)
              state?.pending.delete(rejectProbe)
            }
            checkLoad(el)
            if (state?.revision !== revision) continue
            if (last && last.error) throw new Error(last.error)
            const loaded = !untilLoad || (last?.readyState === 'complete' && isPage(last.url) && loadSnapshot(el).loadState !== 'loading')
            if (loaded && last?.matched === true) return { ...last, waitedMs: Date.now() - startedAt }
            if (Date.now() + 250 >= deadline) break
            await sleep(250)
          }
          checkLoad(el)
          return { ...(last ?? {}), matched: false, timedOut: true }
        }
        default:
          throw new Error(`unknown bridge action "${command.action}"`)
      }
    }

    // ── host communication ─────────────────────────────────────────────────

    const post = async (path, body) => {
      const response = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.json().catch(() => undefined)
    }

    const reportState = (frames = describeFrames()) => post('/browser-bridge/state', {
      clientId, version: 10, platform, frames: frames.slice(0, 96),
    })

    const warned = new Set()
    const warnOnce = (message) => {
      if (warned.has(message)) return
      warned.add(message)
      try { console.warn('browser-bridge:', message) } catch {}
    }

    const executeCommand = async (command) => {
      try {
        const value = await runCommand(command)
        await deliverResult(command.id, command.token, true, value)
      } catch (error) {
        await deliverResult(command.id, command.token, false, undefined, error instanceof Error ? error.message : String(error))
      }
    }

    /** Deliver a result with retries; on total failure send a tiny error so the host never waits blind. */
    const deliverResult = async (id, token, ok, value, error) => {
      const payload = ok ? { id, token, ok: true, value } : { id, token, ok: false, error: error ?? 'command failed' }
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await post('/browser-bridge/result', payload)
          return
        } catch (deliveryError) {
          if (attempt === 2) {
            warnOnce('result delivery failed after retries: ' + (deliveryError?.message ?? deliveryError))
            await post('/browser-bridge/result', { id, token, ok: false, error: 'result delivery failed: ' + (deliveryError?.message ?? deliveryError) }).catch(() => {})
          } else {
            await sleep(250 * (attempt + 1))
          }
        }
      }
    }

    /** Set from apply(); keeps runCommand's sidebar access without a circular init. */
    let ctxRef = { sidebarRight: undefined }

    return {
      inject: ['sidebarRight'],
      apply(ctx) {
        ctxRef.sidebarRight = ctx.sidebarRight
        // A new apply means the plugin is enabled again.
        page.hostGone = false
        // The poll loop must outlive this effect. DSH disposes client plugin
        // effects on its own — observed right after a command finishes — and
        // the page then reports nothing until someone toggles the plugin. A
        // disposed cleanup used to set `stopped` and the loop died with it.
        // The loop is owned by the page instead. Dispose clears the timer;
        // a watchdog re-arms it unless a newer factory instance has applied
        // (epoch bumped) or the host routes are gone (deliberate disable).
        const LOOP_KEY = Symbol.for('dsh-browser-bridge.loop')
        const myEpoch = ++page.epoch
        if (page.rearmTimer !== undefined) {
          clearTimeout(page.rearmTimer)
          page.rearmTimer = undefined
        }
        const stopLoop = (state, message) => {
          if (!state) return
          state.alive = false
          state.stopWatching?.()
          state.stopWatching = undefined
          if (state.timer !== undefined) clearTimeout(state.timer)
          if (state.beat !== undefined) clearInterval(state.beat)
          if (globalThis[LOOP_KEY] === state) delete globalThis[LOOP_KEY]
          if (message) warnOnce(message)
        }
        const startLoop = () => {
          if (page.hostGone || page.epoch !== myEpoch) return
          const running = globalThis[LOOP_KEY]
          if (running && running.epoch === myEpoch && running.alive) return
          const prevGen = running?.generation ?? 0
          if (running) stopLoop(running)
          // generation changes on every (re)arm, so a loop iteration that was
          // already awaiting when dispose cleared its timer cannot schedule
          // another tick afterwards.
          const generation = prevGen + 1
          const state = { epoch: myEpoch, generation, timer: undefined, beat: undefined, alive: true, stopWatching: watchFrames() }
          globalThis[LOOP_KEY] = state
          const loop = async () => {
            if (page.epoch !== myEpoch || globalThis[LOOP_KEY] !== state) return
            let frames = []
            let stoppedByHost = false
            try {
              frames = describeFrames()
              await reportState(frames)
              const query = '/browser-bridge/poll?clientId=' + encodeURIComponent(clientId) + '&cursor=' + String(cursor)
              const response = await fetch(query, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000) })
              // 404 means the host plugin was disabled and its routes are
              // gone. Stop until a newer apply() (toggle back on) takes over;
              // do not keep polling a dead host.
              if (response.status === 404) {
                stoppedByHost = true
              } else if (response.ok) {
                const body = await response.json().catch(() => undefined)
                if (body && typeof body.cursor === 'number') cursor = body.cursor
                const commands = Array.isArray(body?.commands) ? body.commands : []
                for (const command of commands) {
                  if (command && typeof command.id === 'string' && typeof command.action === 'string' && typeof command.token === 'string') {
                    void executeCommand(command)
                  }
                }
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              if (message === 'HTTP 404') stoppedByHost = true
              else warnOnce('bridge loop error: ' + message)
            }
            if (page.epoch !== myEpoch || globalThis[LOOP_KEY] !== state || !state.alive) return
            if (stoppedByHost) {
              page.hostGone = true
              stopLoop(state, 'host routes gone; poll loop stopped until the plugin is enabled again')
              return
            }
            state.timer = setTimeout(loop, frames.length > 0 ? 400 : 1500)
          }
          void loop()
          // A command (screenshot, wait, open) can outlive several poll beats.
          // The next beat must not wait for that command, or the host marks the
          // client stale and every later tool reports "no GUI page".
          const beat = setInterval(() => {
            if (page.epoch !== myEpoch || globalThis[LOOP_KEY] !== state || !state.alive || page.hostGone) {
              clearInterval(beat)
              return
            }
            reportState(safe(() => describeFrames()) ?? []).catch(() => {})
          }, 1500)
          state.beat = beat
        }
        ctx.effect(
          () => {
            startLoop()
            return () => {
              const running = globalThis[LOOP_KEY]
              if (page.epoch !== myEpoch) return
              if (running?.epoch === myEpoch) stopLoop(running)
              // Re-arm unless a newer instance already owns the page, or the
              // host routes already 404'd (deliberate disable). startLoop
              // no-ops in both cases.
              if (page.rearmTimer !== undefined) clearTimeout(page.rearmTimer)
              page.rearmTimer = setTimeout(() => {
                page.rearmTimer = undefined
                if (page.epoch === myEpoch) startLoop()
              }, 400)
            }
          },
          'browser-bridge: client loop',
        )
      },
    }
  },
})

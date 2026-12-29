import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import vm from 'node:vm'

const client = new vm.Script(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { filename: 'client.js' })
const target = 'https://router.test:8443/'

// Run the shipped factory, including its HTTP command loop and guest scripts.
// No live profile, network, or real router is involved.
async function harness(t, { onOpen, resources = [] } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_000_000 })
  class Element extends EventTarget {}
  const location = { href: 'about:blank#lease' }
  const guest = vm.createContext({
    document: { title: 'Fixture', location, readyState: 'complete', querySelectorAll: () => [] },
    performance: { getEntriesByType: type => type === 'resource' ? resources : [] },
    location, setTimeout, clearTimeout, URL,
  })
  guest.window = guest
  const el = Object.assign(new Element(), {
    tagName: 'WEBVIEW', dataset: { sidebarBrowserFrame: 'webview' }, isConnected: !onOpen,
    nodeType: 1, matches: () => true, querySelectorAll: () => [],
    offsetWidth: 400, offsetHeight: 600, getClientRects: () => [{}],
    hasAttribute: () => false, getAttribute: key => key === 'data-sidebar-browser-frame' ? 'webview' : null,
    getURL: () => location.href, getTitle: () => guest.document.title, isLoading: () => false,
    executeJavaScript: async code => vm.runInContext(code, guest),
    capturePage: async () => ({ toDataURL: () => 'data:image/png;base64,' + 'A'.repeat(200) }),
  })
  const document = Object.assign(new EventTarget(), {
    visibilityState: 'visible', documentElement: new Element(), querySelectorAll: () => el.isConnected ? [el] : [],
  })
  let plugin, state, notify, sequence = 0
  const queue = [], results = new Map(), disposers = []
  const sandbox = {
    document, Element, Event, AbortController, AbortSignal, Date, setTimeout, clearTimeout, setInterval, clearInterval,
    URL, console, dshDesktop: { protocolVersion: 1 },
    MutationObserver: class {
      constructor(callback) { notify = callback }
      observe() {}
      disconnect() { notify = undefined }
    },
    __ModuleLoader__: { load: module => { plugin = module.factory() } },
    async fetch(path, options) {
      const body = options.body && JSON.parse(options.body)
      let reply = { ok: true }
      if (path.endsWith('/state')) state = body
      else if (path.endsWith('/result')) results.set(body.id, body)
      else if (path.includes('/poll?')) reply = { commands: queue.splice(0), cursor: sequence }
      else throw new Error(`Unexpected route ${path}`)
      return { ok: true, status: 200, json: async () => reply }
    },
  }
  sandbox.window = sandbox
  client.runInNewContext(sandbox)
  plugin.apply({
    effect: run => disposers.push(run()),
    sidebarRight: { openTab() {
      el.isConnected = true
      notify([{ addedNodes: [el], removedNodes: [] }])
      onOpen({ emit, start, finish })
    } },
  })
  t.after(() => { for (const dispose of disposers.reverse()) dispose?.() })
  const tick = async ms => { t.mock.timers.tick(ms); await flush() }
  await flush()
  const status = async () => { await tick(500); return state.frames[0] }
  const command = async (action, args = {}) => {
    const id = String(++sequence)
    queue.push({ id, token: `test-${id}`, frameId: state.frames[0]?.id ?? null, action, args })
    // A terminal load error must arrive well before the default 10 s wait timeout.
    const maxTicks = action === 'open' ? 25 : 10
    for (let n = 0; n < maxTicks && !results.has(id); n++) await tick(100)
    assert.ok(results.has(id), `${action} did not finish within ${maxTicks * 100} ms`)
    return results.get(id)
  }
  const emit = (name, fields = {}) => el.dispatchEvent(Object.assign(new Event(name), fields))
  const start = () => emit('did-start-navigation', { isMainFrame: true, url: target, isInPlace: false })
  const finish = () => {
    location.href = target
    emit('did-navigate', { url: target, httpResponseCode: 200 })
    emit('did-finish-load')
    emit('did-stop-loading')
  }
  return { el, emit, start, finish, command, status, tick }
}

test('open catches TLS failure before the first state poll for the new webview', async t => {
  const { command, status } = await harness(t, {
    onOpen({ emit, start }) {
      start()
      emit('did-fail-load', { isMainFrame: true, errorCode: -202, validatedURL: target })
      emit('did-stop-loading')
    },
  })
  const { value } = await command('open', { url: target })
  assert.equal(value.opened, true)
  assert.equal(value.loadState, 'failed')
  assert.equal(value.error.name, 'ERR_CERT_AUTHORITY_INVALID')
  assert.equal(value.frameId, (await status()).id)
})

test('TLS failure survives error-page completion, fails wait immediately, and clears on a fresh navigation', async t => {
  const { emit, start, finish, command, status } = await harness(t)
  start()
  const cert = { errorCode: -202, errorDescription: 'ERR_CERT_AUTHORITY_INVALID', validatedURL: target }
  emit('did-fail-load', { ...cert, isMainFrame: false })
  emit('did-fail-load', { isMainFrame: true, errorCode: -3, errorDescription: 'ERR_ABORTED' })
  assert.notEqual((await status()).loadState, 'failed')
  emit('did-fail-load', { ...cert, isMainFrame: true })
  // The browser can still report the initial about:blank URL after a failed navigation.
  emit('did-finish-load')
  emit('did-stop-loading')
  const frame = await status()
  assert.equal(frame.loadState, 'failed')
  assert.equal(frame.url, target)
  assert.equal(frame.scriptable, false)
  assert.equal(frame.error.code, -202)
  assert.equal(frame.error.name, cert.errorDescription)
  assert.equal(frame.error.category, 'certificate')
  assert.equal(frame.error.retryable, false)
  const wait = await command('wait', { selector: '#login' })
  assert.equal(wait.ok, false)
  assert.match(wait.error, /ERR_CERT_AUTHORITY_INVALID/)

  start()
  finish()
  const recovered = await status()
  assert.equal(recovered.loadState, 'loaded')
  assert.equal(recovered.scriptable, true)
  assert.ok(!recovered.error)
  assert.equal((await command('wait', { waitUntil: 'load' })).value.matched, true)
})

test('a failed navigation interrupts an already pending DOM probe', async t => {
  const { el, start, finish, emit, command } = await harness(t)
  start()
  finish()
  let probed = false
  const original = el.executeJavaScript
  el.executeJavaScript = () => {
    probed = true
    start()
    setTimeout(() => emit('did-fail-load', {
      isMainFrame: true, errorCode: -202, errorDescription: 'ERR_CERT_AUTHORITY_INVALID', validatedURL: target,
    }), 20)
    return new Promise(() => {})
  }
  const wait = await command('wait', { selector: '#login' })
  assert.ok(probed)
  assert.equal(wait.ok, false)
  assert.match(wait.error, /ERR_CERT_AUTHORITY_INVALID/)
  el.executeJavaScript = original
  start()
  finish()
  assert.equal((await command('wait', { waitUntil: 'load' })).value.matched, true)
})

test('a pending main navigation cannot match or act on the old document', async t => {
  const { start, finish, emit, status, command } = await harness(t)
  start()
  finish()
  emit('did-start-navigation', { isMainFrame: true, url: 'https://other.test/' })
  const frame = await status()
  assert.equal(frame.loadState, 'loading')
  assert.equal(frame.scriptable, false)
  assert.equal(frame.title, null)
  assert.match((await command('click', { selector: 'button' })).error, /navigation pending/)
  const wait = await command('wait', { urlIncludes: 'router.test', timeoutMs: 500 })
  assert.equal(wait.value.timedOut, true)
})

test('console accepts details and legacy events and does not mix documents', async t => {
  const { emit, start, finish, command } = await harness(t)
  start()
  finish()
  emit('console-message', { details: { level: 'error', message: 'first' } })
  emit('console-message', { level: 3, message: 'second' })
  const read = async () => (await command('console', { limit: 10 })).value.messages
  assert.deepEqual((await read()).map(m => [m.level, m.message]), [['error', 'first'], ['error', 'second']])
  for (let n = 0; n < 105; n++) emit('console-message', { level: 1, message: String(n) })
  assert.deepEqual((await read()).map(m => m.message), Array.from({ length: 10 }, (_, i) => String(i + 95)))
  start()
  finish()
  assert.deepEqual(await read(), [])
})

test('resource timing excludes non-HTTP URLs and strips credentials, query and fragment', async t => {
  const { start, finish, command } = await harness(t, { resources: [
    { name: 'https://router.test/old.css', initiatorType: 'link', duration: 20 },
    { name: 'https://user:pass@router.test/page.js?q=private#id', initiatorType: 'script', duration: 3.8, responseStatus: 200 },
    { name: 'data:text/plain,ignore' },
  ] })
  start()
  finish()
  const { value } = await command('resources', { limit: 1 })
  assert.equal(value.total, 2)
  assert.deepEqual(value.resources, [{ url: 'https://router.test/page.js', type: 'script', durationMs: 4, status: 200 }])
})

test('a successful screenshot does not poison the tab after its 4 s watchdog', async t => {
  const { start, finish, command, tick } = await harness(t)
  start()
  finish()
  assert.equal((await command('screenshot')).ok, true)
  await tick(4200)
  assert.equal((await command('screenshot')).ok, true)
})

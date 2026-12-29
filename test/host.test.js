import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../index.js'

// Exercise the registered tools and the actual state/poll/result transport.
async function host(t, version = 10) {
  const routes = new Map(), tools = new Map()
  apply({
    logger: console, get: () => undefined, effect: fn => t.after(fn()),
    tools: { register: tool => tools.set(tool.name, tool) },
    webServer: { register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) } },
  })
  const request = async (path, body) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    req.url = '/browser-bridge/' + path
    req.method = body ? 'POST' : 'GET'
    req.headers = { 'content-type': 'application/json' }
    let status, payload
    await routes.get(req.url.split('?')[0])(req, {
      writeHead: code => { status = code }, end: data => { payload = data },
    })
    assert.equal(status, 200)
    return JSON.parse(payload)
  }
  const error = { code: -202, name: 'ERR_CERT_AUTHORITY_INVALID', category: 'certificate', retryable: false }
  const frame = { id: 'frame-1', kind: 'webview', loadState: 'failed', error, url: 'https://router.test/' }
  await request('state', { clientId: 'local', version, platform: 'desktop', frames: [frame] })
  const run = (name, args = {}) => tools.get('browser_' + name).execute(args)
  const exchange = async (name, args, value) => {
    const result = run(name, args)
    const { commands } = await request('poll?clientId=local')
    assert.equal(commands.length, 1)
    const [command] = commands
    await request('result', { token: command.token, ok: true, value })
    return { result: await result, command }
  }
  return { tools, request, frame, run, exchange }
}

test('open reports tab creation separately from TLS failure and prefixes the frame id', async t => {
  const { run, frame, exchange } = await host(t)
  const status = await run('status')
  assert.match(status.summary, /load=failed \(-202\): ERR_CERT_AUTHORITY_INVALID/)
  const { result } = await exchange('open', { url: frame.url }, { ...frame, frameId: frame.id, url: 'https://router.test:8443/?private' })
  assert.equal(result.observedUrl, 'https://router.test:8443/')
  assert.doesNotMatch(result.summary, /private/)
  assert.equal(result.opened, true)
  assert.equal(result.loadState, 'failed')
  assert.deepEqual(result.error, frame.error)
  assert.equal(result.frameId, status.frames[0].id)
  assert.match(result.summary, /certificate/)
  const queued = await exchange('open', { url: frame.url }, { opened: false })
  assert.equal(queued.result.opened, false)
  assert.equal(queued.result.loadState, 'unknown')
})

test('load-only wait and filters reach the correct client, invalid options never enqueue', async t => {
  const { run, exchange, request } = await host(t)
  const frameId = (await run('status')).frames[0].id
  const wait = await exchange('wait', { frameId, waitUntil: 'load' }, { matched: true })
  assert.equal(wait.command.frameId, 'frame-1')
  assert.equal(wait.command.args.waitUntil, 'load')
  assert.equal(wait.result.matched, true)
  const read = await exchange('console_messages', { level: 'warning' }, { messages: [], total: 0, dropped: 0 })
  assert.deepEqual(read.command.args, { limit: 20, level: 'warning' })
  await assert.rejects(run('wait'), /at least one/)
  await assert.rejects(run('wait', { waitUntil: 'networkidle' }), /waitUntil/)
  await assert.rejects(run('console_messages', { level: 'invalid' }), /level/)
  await assert.rejects(run('network_requests', { limit: 101 }), /limit/)
  assert.equal((await request('status')).queuedCommands, 0)
})

test('resource results are bounded and sanitized again on the host', async t => {
  const { exchange, tools } = await host(t)
  const { result } = await exchange('network_requests', { limit: 2 }, { total: 3, resources: [
    { url: 'https://old.test/' }, { url: 'data:text/plain,ignore' },
    { url: 'https://alice:pass@router.test/main.js?private#fragment', type: 'script', durationMs: 3, secret: 'ignore' },
  ] })
  assert.deepEqual(result.resources, [{ url: 'https://router.test/main.js', type: 'script', durationMs: 3 }])
  assert.match(tools.get('browser_network_requests').output.render({}, result)[0].text, /1 of 3/)
})

test('protocol 9 cannot silently satisfy a load-only wait', async t => {
  const { run } = await host(t, 9)
  await assert.rejects(run('wait', { waitUntil: 'load' }), /outdated/)
  await assert.rejects(run('console_messages'), /outdated/)
})

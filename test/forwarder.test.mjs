/**
 * The forwarder is a real socket, so these tests start it on an ephemeral port and talk to it
 * over HTTP. No DSH, no model calls: `complete` is a stub. That keeps the guarantee honest —
 * "the panel says listening" must mean a client can actually get an answer.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createForwarder, generateKey, maskKey, keyMatches, KEY_PREFIX } from '../lib/forwarder.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitReady(forwarder, lane = 'local', timeoutMs = 3000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const status = forwarder.status()
    if (status.listening[lane]) return status.bound[lane]
    if (status.errors[lane]) throw new Error(status.errors[lane])
    await sleep(20)
  }
  throw new Error('forwarder did not start listening in time')
}

const stubPayload = (model = 'p/m') => ({
  id: 'chatcmpl-test',
  object: 'chat.completion',
  created: 1,
  model,
  choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
})

function makeForwarder(overrides = {}) {
  return createForwarder({
    complete: async (body) =>
      body?.messages?.[0]?.content === 'boom'
        ? { ok: false, status: 502, message: 'upstream exploded' }
        : { ok: true, payload: stubPayload(body?.model || 'auto-model') },
    models: () => [{ id: 'p/m', object: 'model', owned_by: 'model-health' }],
    ...overrides,
  })
}

test('keys look like keys and mask without leaking', () => {
  const key = generateKey()
  assert.ok(key.startsWith(KEY_PREFIX))
  assert.ok(key.length > 30)
  assert.notEqual(key, generateKey())
  const masked = maskKey(key)
  assert.ok(masked.includes('…'))
  assert.equal(masked.includes(key.slice(8, -4)), false, 'masking must hide the middle')
  assert.equal(maskKey(''), '')
})

test('key comparison rejects the wrong key and accepts none when unconfigured', () => {
  assert.equal(keyMatches('abc', 'abc'), true)
  assert.equal(keyMatches('abc', 'abd'), false)
  assert.equal(keyMatches('abc', 'abcdef'), false)
  assert.equal(keyMatches('', 'anything'), true)
})

test('the forwarder serves /v1 like an OpenAI endpoint, with auth', async (t) => {
  const forwarder = makeForwarder()
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'sk-mh-testkey' })
  const port = await waitReady(forwarder)
  assert.ok(port > 0, 'port 0 must be replaced by the real port')

  const base = `http://127.0.0.1:${port}`
  const unauthorized = await fetch(`${base}/v1/models`)
  assert.equal(unauthorized.status, 401)

  const models = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer sk-mh-testkey' } })
  assert.equal(models.status, 200)
  assert.deepEqual((await models.json()).data.map((m) => m.id), ['p/m'])

  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer sk-mh-testkey', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'p/m', messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(chat.status, 200)
  const payload = await chat.json()
  assert.equal(payload.object, 'chat.completion')
  assert.equal(payload.choices[0].message.content, 'hi')

  // 上游失败要变成结构化的 502，而不是把异常抛到 socket 上
  const failed = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'x-api-key': 'sk-mh-testkey', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'boom' }] }),
  })
  assert.equal(failed.status, 502)
  assert.equal((await failed.json()).error.message, 'upstream exploded')

  const health = await fetch(`${base}/health`)
  assert.equal(health.status, 200, 'health stays open so tooling can probe it')

  const missing = await fetch(`${base}/v1/nope`, { headers: { authorization: 'Bearer sk-mh-testkey' } })
  assert.equal(missing.status, 404)
})

test('stream=true gets SSE chunks, not a JSON body', async (t) => {
  const forwarder = makeForwarder()
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'k' })
  const port = await waitReady(forwarder)
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'p/m', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
  const text = await res.text()
  assert.ok(text.includes('chat.completion.chunk'))
  assert.ok(text.trimEnd().endsWith('data: [DONE]'))
})

test('disabling stops the listener and status says so', async (t) => {
  const forwarder = makeForwarder()
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'k' })
  await waitReady(forwarder)
  const status = forwarder.apply({ enabled: false })
  assert.equal(status.listening.local, false)
  assert.equal(status.bound.local, 0)
})

test('an unchanged config does not bounce the port', async (t) => {
  const forwarder = makeForwarder()
  t.after(() => forwarder.dispose())
  const cfg = { enabled: true, port: 0, key: 'k' }
  forwarder.apply(cfg)
  const first = await waitReady(forwarder)
  // 再次保存时传的是已经钉住的真实端口：不能重启监听，否则其它工具的配置会突然失效。
  const again = forwarder.apply({ ...cfg, port: forwarder.status().port })
  assert.equal(again.bound.local, first)
  assert.equal(again.port, first)
})

test('a bound port is pinned so the base URL survives a restart', async (t) => {
  const pins = []
  const forwarder = makeForwarder({ onBound: (lane, port) => pins.push([lane, port]) })
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'k' })
  const port = await waitReady(forwarder)
  assert.deepEqual(pins, [['local', port]])
  // 面板读的是 status().port：port 0 必须被替换成真实端口，否则两边数字对不上。
  assert.equal(forwarder.status().port, port)
})

test('re-applying the pinned port does not bounce the listener', async (t) => {
  const pins = []
  const forwarder = makeForwarder({ onBound: (lane, port) => pins.push([lane, port]) })
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'k' })
  const port = await waitReady(forwarder)
  pins.length = 0
  forwarder.apply({ enabled: true, port, key: 'k' })
  assert.equal(forwarder.status().bound.local, port)
  assert.deepEqual(pins, [], 'nothing changed, so nothing should rebind')
})

test('LAN stays off unless asked, and uses its own key', async (t) => {
  const forwarder = makeForwarder()
  t.after(() => forwarder.dispose())
  forwarder.apply({ enabled: true, port: 0, key: 'local-key', lanEnabled: false, lanKey: 'lan-key' })
  await waitReady(forwarder)
  assert.equal(forwarder.status().listening.lan, false)

  forwarder.apply({ enabled: true, port: 0, key: 'local-key', lanEnabled: true, lanPort: 0, lanKey: 'lan-key' })
  await waitReady(forwarder, 'lan')
  assert.equal(forwarder.status().listening.lan, true)
})

test('a occupied port is reported, not thrown', async (t) => {
  const first = makeForwarder()
  t.after(() => first.dispose())
  first.apply({ enabled: true, port: 0, key: 'k' })
  const port = await waitReady(first)

  const second = makeForwarder()
  t.after(() => second.dispose())
  second.apply({ enabled: true, port, key: 'k' })
  const startedAt = Date.now()
  while (Date.now() - startedAt < 3000 && !second.status().errors.local) await sleep(30)
  const status = second.status()
  assert.equal(status.listening.local, false)
  assert.match(String(status.errors.local ?? ''), /EADDRINUSE|address already in use/i)
})

/**
 * Architecture guards.
 *
 * These are not behaviour tests: they pin the decisions that are expensive to
 * rediscover, so a later refactor cannot silently undo them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFileSync(join(root, name), 'utf8')
// Only code matters for these guards: comments may keep development history.
const code = (name) =>
  read(name)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')

test('the runtime never references another product by path or file name', () => {
  for (const file of ['index.js', 'failover.js', 'auto-continue.js']) {
    const text = code(file)
    assert.equal(/\.dsh[/\\]+pet/.test(text), false, `${file} must not read another plugin's state file`)
    assert.equal(/dsh-pet/.test(text), false, `${file} must not depend on another plugin`)
  }
})

test('failover receives pool decisions from the host instead of resolving them itself', () => {
  const text = code('failover.js')
  assert.ok(text.includes('deps.poolOf'), 'failover must ask the host which pool governs a session')
  assert.equal(/function petWorkspacePath/.test(text), false, 'workspace detection belongs to the host')
})

test('the stream guard uses the generic pool snapshot, not a product-specific alias', () => {
  const text = code('failover.js')
  assert.equal(/petPoolForSession\(/.test(text), false)
  assert.ok(text.includes('poolOptionsForSession('))
})

test('the "auto" toggle never registers into the official model picker slot', () => {
  const text = code('client.js')
  // Reading the host picker's DOM to lock it is fine; owning its slot is not.
  for (const line of text.split('\n')) {
    assert.equal(
      /(?:name:|register\()\s*'conversation\.input\.model'/.test(line),
      false,
      `must not own the host picker slot: ${line.trim()}`,
    )
  }
  assert.ok(text.includes("'conversation.input.left'"))
  assert.ok(text.includes('data-slot="conversation.input.model"'), 'the native picker is located for locking')
})

test('the adapter broadcast only fires behind a visibility fingerprint', () => {
  for (const file of ['index.js', 'failover.js']) {
    const text = code(file)
    assert.equal(/settings\.update\(/.test(text), false, `${file} must not call settings.update`)
    if (text.includes("llm/adapters-updated")) {
      // Rebuilding session topology is destructive: only a real change in the
      // visible model set may broadcast it (see project rules §12).
      assert.ok(text.includes('visibleFingerprint'), 'broadcast must be gated by a fingerprint')
      assert.ok(text.includes('lastEmitAt'), 'broadcast must be throttled')
      assert.equal((text.match(/llm\/adapters-updated/g) ?? []).length, 1)
    }
  }
})

test('the host contract is actually provided and documented', () => {
  const text = code('index.js')
  assert.ok(text.includes("ctx.provide('modelHealth'"))
  assert.ok(text.includes('buildManifest'))
  const contract = read('lib/contract.js')
  assert.ok(contract.includes('dsh.model-health/1'))
})

test('the v1 HTTP surface exists and is a prefix route', () => {
  const text = code('index.js')
  assert.ok(text.includes("path: PROTOCOL_BASE"))
  assert.ok(text.includes("kind: 'prefix'"))
  for (const action of ['manifest', 'status', 'models', 'ranking', 'pick', 'report', 'pools', 'bind', 'health']) {
    assert.ok(text.includes(`action === '${action}'`), `missing v1 action: ${action}`)
  }
})

test('health probing never writes host settings', () => {
  for (const file of ['index.js', 'failover.js']) {
    const text = code(file)
    // The probe path must not call settings.update / edit config directly.
    assert.equal(/settings\.update\(/.test(text), false, `${file} must not call settings.update`)
  }
})

test('declared package entry points all exist', () => {
  const pkg = JSON.parse(read('package.json'))
  for (const value of Object.values(pkg.exports ?? {})) {
    if (typeof value === 'string' && !value.includes('*')) {
      assert.ok(existsSync(join(root, value)), `missing export target: ${value}`)
    }
  }
})

test('every locale file is valid JSON with the same key set', () => {
  const dir = join(root, 'locale')
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
  assert.ok(files.length >= 1)
  const keysets = []
  for (const name of files) {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    keysets.push(Object.keys(parsed).sort().join(','))
  }
  assert.equal(new Set(keysets).size, 1, 'locale files must stay in sync')
})

test('provider-specific probing is configuration, not vendor names', () => {
  const text = code('index.js')
  assert.ok(text.includes('providerTuning('), 'probe tuning must come from settings.providers')
  assert.ok(text.includes('applyModelFilters('), 'include/exclude must be applied as regexes')
  // Comparing a provider id against a literal is how a vendor policy gets baked in.
  assert.equal(/provider\.id === '(?!string')/.test(text), false, 'no vendor id may be compared to a provider id')
  assert.equal(/providerId === '(?!string')/.test(text), false, 'no vendor id may be compared to a provider id')
})

test('the seat beacon keeps reporting after the first paint', () => {
  const text = code('client.js')
  // mount/t3/t12 alone miss "the plugin mounted before a session existed", which
  // leaves the beacon saying dom:false even though the toggle renders fine later.
  assert.ok(text.includes("reportSeat('poll')"), 'beacon must re-report once the UI changes')
  assert.ok(text.includes("phase === 'poll'"), 'polling must be distinguishable from the timed phases')
  assert.ok(text.includes('seatSignature'), 'polling writes only when the visible state changed')
})

test('inherited Auto records are pruned so state.json cannot grow forever', () => {
  const text = code('failover.js')
  assert.ok(text.includes('MAX_AUTO_ENTRIES'), 'Auto records need an upper bound')
  assert.ok(/30 \* 24 \* 60 \* 60 \* 1000/.test(text), 'stale Auto records must expire')
  // Reading status must not report 0 right after a restart: hydrate is lazy.
  assert.ok(text.includes('hydrate({ persist: false })'), 'status must hydrate without writing to disk')
})

test('attached clients are visible instead of being a guess', () => {
  const index = code('index.js')
  // 接入方登记必须在三处都落下：进程内 attach、HTTP 自报、侧桥。
  assert.ok(index.includes("action === 'consumers'"), '/v1/consumers must exist')
  assert.ok(index.includes('touchHttp(req, url'), 'HTTP requests must be recorded')
  assert.ok(index.includes("'bridge', 'bridge/chat'"), 'bridge traffic must be recorded')
  assert.ok(index.includes('attach: (input = {})'), 'in-process attach must exist')

  const client = code('client.js')
  assert.ok(client.includes("request('/v1/consumers')"), 'the panel must show the consumer list')

  const docs = read('docs/INTEGRATION.md')
  for (const needle of ['attach(', 'consumers', 'routeAllErrors', 'bindSession']) {
    assert.ok(docs.includes(needle), `INTEGRATION.md must explain ${needle}`)
  }
})

test('the Auto button can bind a model pool to the current session', () => {
  const client = code('client.js')
  // 用户的原始诉求：在某个会话的输入框「自动」里挑一个池，让这个会话只在自己池内切换。
  assert.ok(client.includes("request('/v1/bind'"), 'the Auto menu must be able to bind a pool')
  assert.ok(client.includes('autoMenuPool'), 'the menu must have a pool section')
  assert.ok(client.includes('mh-auto-menu'), 'the menu needs styles')
  const index = code('index.js')
  assert.ok(
    index.includes('bound: (sessionId && state.bindings?.[sessionId]) || null'),
    'switch-status must expose the explicit binding so the menu can show the truth',
  )
})

test('the bridge is a standalone forwarder with its own key', () => {
  const index = code('index.js')
  assert.ok(index.includes('createForwarder'), 'the host must start the forwarder')
  assert.ok(index.includes('`${API_BASE}/bridge/config`'), 'the panel needs a config endpoint')
  const forwarder = code('lib/forwarder.js')
  assert.ok(forwarder.includes('timingSafeEqual'), 'key comparison must be constant time')
  assert.ok(forwarder.includes('onBound'), 'the bound port must be reported so it can be pinned')
})

test('no shipped source contains an absolute drive path or credential literal', () => {
  const files = ['index.js', 'failover.js', 'auto-continue.js', 'client.js', 'cordis.patch.yml']
  for (const name of files) {
    const text = read(name)
    assert.equal(/(^|[^A-Za-z0-9])[A-Za-z]:[\\/](?![\\/])/.test(text), false, `${name} contains a Windows absolute path`)
    assert.equal(/sk-[A-Za-z0-9]{16,}/.test(text), false, `${name} contains something that looks like an API key`)
  }
})

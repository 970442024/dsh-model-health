import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTarget, probeTcp, networkReachable, DEFAULT_PROBE_TARGETS } from '../lib/net-probe.js'

test('parseTarget handles host:port, bare host and IPv6', () => {
  assert.deepEqual(parseTarget('example.com:443'), { host: 'example.com', port: 443 })
  assert.deepEqual(parseTarget('example.com'), { host: 'example.com', port: 443 })
  assert.deepEqual(parseTarget('[::1]:53'), { host: '::1', port: 53 })
  assert.deepEqual(parseTarget('[::1]'), { host: '::1', port: 443 })
  assert.equal(parseTarget(''), undefined)
  assert.equal(parseTarget(null), undefined)
})

test('parseTarget falls back to the default port for unusable ports', () => {
  assert.deepEqual(parseTarget('h:abc', 8443), { host: 'h:abc', port: 8443 })
  assert.deepEqual(parseTarget('h:0'), { host: 'h', port: 443 })
  assert.deepEqual(parseTarget('h:99999'), { host: 'h', port: 443 })
})

test('probeTcp resolves false instead of throwing on a malformed target', async () => {
  assert.equal(await probeTcp(''), false)
  assert.equal(await probeTcp({}), false)
})

test('probeTcp resolves false on a closed loopback port', async () => {
  // Port 1 on loopback is not expected to accept connections in any normal setup.
  assert.equal(await probeTcp('127.0.0.1:1', 500), false)
})

test('probeTcp honours an abort signal', async () => {
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  const ok = await probeTcp('10.255.255.1:443', 4000, { signal: controller.signal })
  assert.equal(ok, false)
  assert.ok(Date.now() - started < 3500, 'aborted probe must not wait for the timeout')
})

test('networkReachable returns false for an empty list and any abort', async () => {
  assert.equal(await networkReachable([]), false)
  const controller = new AbortController()
  controller.abort()
  assert.equal(await networkReachable(['127.0.0.1:1'], { timeoutMs: 300, signal: controller.signal }), false)
})

test('default probe targets are plain host:port strings', () => {
  assert.ok(DEFAULT_PROBE_TARGETS.length >= 1)
  for (const target of DEFAULT_PROBE_TARGETS) {
    const parsed = parseTarget(target)
    assert.ok(parsed && parsed.host && parsed.port > 0)
  }
})

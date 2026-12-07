import test from 'node:test'
import assert from 'node:assert/strict'
import { PROTOCOL, buildManifest, createContract, normalizeRoute, routeFromKey } from '../lib/contract.js'

test('normalizeRoute rejects partial or malformed input', () => {
  assert.deepEqual(normalizeRoute({ provider: ' p ', model: ' m ' }), { provider: 'p', model: 'm' })
  assert.equal(normalizeRoute({ provider: 'p' }), undefined)
  assert.equal(normalizeRoute(null), undefined)
  assert.equal(normalizeRoute('p/m'), undefined)
})

test('routeFromKey splits on the first slash only', () => {
  assert.deepEqual(routeFromKey('p/m'), { provider: 'p', model: 'm' })
  assert.deepEqual(routeFromKey('p/a/b'), { provider: 'p', model: 'a/b' })
  assert.equal(routeFromKey('/m'), undefined)
  assert.equal(routeFromKey('p/'), undefined)
})

test('manifest documents every transport without leaking deployment specifics', () => {
  const manifest = buildManifest({ version: '9.9.9' })
  assert.equal(manifest.protocol, PROTOCOL)
  assert.equal(manifest.plugin.version, '9.9.9')
  assert.equal(manifest.transports.inProcess.service, 'modelHealth')
  assert.equal(manifest.transports.http.base, '/api/model-health/v1')
  assert.equal(manifest.transports.openai.base, '/api/model-health/bridge/v1')
  assert.equal(manifest.transports.openai.chatCompletions, '/api/model-health/bridge/v1/chat/completions')
  assert.ok(Array.isArray(manifest.endpoints) && manifest.endpoints.length > 0)
  assert.ok(manifest.tiers.includes('strong'))
  // The manifest must describe the protocol, not our machine.
  const text = JSON.stringify(manifest)
  assert.equal(/[A-Za-z]:[\\/]|Users[\\/]|sk-[A-Za-z0-9]{8,}/.test(text), false)
})

test('contract methods never throw when the host lacks an implementation', async () => {
  const api = createContract({})
  assert.equal(api.protocol, PROTOCOL)
  assert.deepEqual(await api.models(), { ok: true, models: [] })
  assert.equal((await api.status()).ok, false)
  assert.equal((await api.pick({})).ok, false)
  assert.equal((await api.report({})).ok, false)
  assert.equal((await api.health({})).ok, false)
  assert.equal((await api.setPool({})).ok, false)
  assert.equal((await api.bindSession({})).ok, false)
})

test('contract wraps host exceptions into { ok:false }', async () => {
  const api = createContract({
    status: () => {
      throw new Error('boom')
    },
    models: async () => {
      throw new Error('async boom')
    },
  })
  assert.deepEqual(await api.status(), { ok: false, error: 'boom' })
  assert.deepEqual(await api.models(), { ok: false, error: 'async boom' })
})

test('contract pick normalises a route and forwards it as current', async () => {
  let seen
  const api = createContract({
    pick: async (input) => {
      seen = input
      return { provider: 'p', model: 'm' }
    },
  })
  const out = await api.pick({ provider: 'p', model: 'm', pool: 'x' })
  assert.deepEqual(seen.current, { provider: 'p', model: 'm' })
  assert.equal(seen.pool, 'x')
  assert.deepEqual(out, { ok: true, route: { provider: 'p', model: 'm' } })
})

test('contract pick rejects a half-specified route', async () => {
  const api = createContract({ pick: async () => ({ provider: 'p', model: 'm' }) })
  const out = await api.pick({ provider: 'p' })
  assert.equal(out.ok, false)
  assert.match(out.error, /both provider and model/)
})

test('contract report routes success and failure to different host hooks', async () => {
  const calls = []
  const api = createContract({
    reportSuccess: async (input) => {
      calls.push(['success', input])
      return { ok: true }
    },
    reportFailure: async (input) => {
      calls.push(['failure', input])
      return { ok: true }
    },
  })
  await api.report({ provider: 'p', model: 'm', ok: true, latencyMs: 42 })
  await api.report({ key: 'p/m', ok: false, code: 'RATE_LIMIT' })
  assert.equal(calls[0][0], 'success')
  assert.equal(calls[0][1].latencyMs, 42)
  assert.equal(calls[1][0], 'failure')
  assert.equal(calls[1][1].code, 'RATE_LIMIT')
})

test('contract on() ignores unknown events and missing subscribers', () => {
  const api = createContract({})
  assert.equal(typeof api.on('switch', () => {}), 'function')
  assert.equal(typeof api.on('not-an-event', () => {}), 'function')
})

/**
 * Host adapter regressions (isolated: temp DSH_HOME, fake ctx, fake probes).
 *
 * These exercise the real `apply()` of index.js — route handlers, engine
 * wiring, persistence — without a live DSH host, without network and without
 * touching the user's state.json. They pin the user-reported bugs:
 *   - POST /pools {name, action, keys} must actually apply add/resume/pause/
 *     retry/remove and return an authoritative snapshot the panel can use.
 *   - Manual pauses keep the member in the pool; automatic pauses are cleared
 *     only by a fresh successful probe; manual pauses survive automatic recovery.
 *   - /toggle batch works and returns the updated snapshot immediately.
 *   - HTTP /pools, /v1, contract and the engine share one decision.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

const NOW = Date.now()
const okHealth = () => ({ state: 'ok', latencyMs: 10, checkedAt: NOW, source: 'probe' })

function seedState() {
  return {
    version: 3,
    lastRunAt: NOW,
    providers: {
      acme: { models: { a1: okHealth(), a2: okHealth(), a3: okHealth() }, disabled: [], manual: [], lastRunAt: NOW },
      beta: { models: { b1: okHealth() }, disabled: [], manual: [], lastRunAt: NOW },
    },
    catalogs: {
      acme: { at: NOW, models: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] },
      beta: { at: NOW, models: [{ id: 'b1' }] },
    },
    pools: {
      session: { name: 'session', models: [] },
      team: { name: 'team', models: ['acme/a1', 'acme/a2'] },
      ghosts: { name: 'ghosts', models: ['ghost/x'] },
    },
    speeds: {},
    watch: [],
    bindings: {},
    poolRules: [],
    ranking: { overrides: {} },
    prefs: { failover: false, autoContinue: false, healthScan: false },
  }
}

function makeReq(method, url, body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  const req = {
    method,
    url,
    headers: {},
    on(event, cb) {
      if (event === 'data' && text) cb(Buffer.from(text))
      if (event === 'end') cb()
      return req
    },
  }
  return req
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers) {
      this.statusCode = code
      this.headers = headers ?? {}
    },
    end(text) {
      this.body = String(text ?? '')
    },
  }
}

async function boot() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-mh-test-'))
  const dir = join(home, 'model-health')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify(seedState(), null, 2), 'utf8')
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home

  const routes = []
  const effectDisposers = []
  const emitted = []
  const probes = new Map()
  const catalog = {
    acme: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }],
    beta: [{ id: 'b1' }],
  }
  const providers = [
    { id: 'acme', name: 'Acme' },
    { id: 'beta', name: 'Beta' },
  ]
  const provided = new Map()
  const llm = {
    listProviders: () => providers.map((item) => ({ ...item })),
    listConfigurableProviders: () => [],
    listModels: async (providerId) => (catalog[providerId] ?? []).map((item) => ({ ...item })),
    async *stream(input) {
      const key = input.provider + '/' + input.model
      const verdict = probes.get(key) ?? 'ok'
      if (verdict === 'ok') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: verdict } } }
    },
  }
  const logger = { info() {}, warn() {}, debug() {}, error() {} }
  const ctx = {
    llm,
    logger,
    sessions: { list: () => [], get: () => undefined },
    on: () => () => {},
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effectDisposers.push(dispose)
      return () => {}
    },
    emit(event, payload) {
      emitted.push({ event, payload })
    },
    provide(name, api) {
      provided.set(name, api)
    },
    get(name) {
      if (name === 'settings') return { describe: () => [], update: async () => { throw new Error('settings.update must never be called') } }
      if (name === 'credentials') return undefined
      if (name === 'sessions') return ctx.sessions
      return provided.get(name)
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
  }

  apply(ctx, { autoTestOnSession: false, autoRefreshHours: 0, bridge: { enabled: false }, failover: { enabled: false } })

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // Wait for ensureLoaded() (marker file + state load happen on the next ticks).
  for (let i = 0; i < 50; i += 1) {
    await sleep(10)
    if (routes.length > 0) break
  }
  await sleep(60)

  function handlerFor(path) {
    const pathname = path.split('?')[0]
    const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname)
    if (exact) return exact.handler
    const prefix = routes.find((route) => route.kind === 'prefix' && pathname.startsWith(route.path))
    return prefix?.handler
  }

  async function request(method, path, body) {
    const handler = handlerFor(path)
    assert.ok(handler, 'no handler for ' + path)
    const res = makeRes()
    await handler(makeReq(method, path, body), res)
    let parsed = {}
    try {
      parsed = res.body ? JSON.parse(res.body) : {}
    } catch {
      parsed = { raw: res.body }
    }
    return { status: res.statusCode, body: parsed }
  }

  async function waitFor(check, label = 'condition') {
    for (let i = 0; i < 100; i += 1) {
      const value = await check()
      if (value) return value
      await sleep(20)
    }
    assert.fail('timed out waiting for ' + label)
  }

  async function cleanup() {
    for (const dispose of effectDisposers.splice(0).reverse()) {
      try {
        await dispose()
      } catch {}
    }
    await sleep(30)
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {}
  }

  return { request, probes, emitted, provided, cleanup, sleep, waitFor }
}

test('POST /pools applies named-pool actions and returns an authoritative snapshot', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  // Initial snapshot: retained members + addable candidates + counts.
  const before = await env.request('GET', '/api/model-health/pools?name=team')
  assert.equal(before.status, 200)
  assert.deepEqual(before.body.rows.map((row) => row.key).sort(), ['acme/a1', 'acme/a2'])
  assert.equal(before.body.authoritative, true)
  assert.deepEqual(before.body.counts, {
    memberCount: 2, totalCount: 2, enabledCount: 2, availableCount: 2,
    disabledCount: 0, manualDisabledCount: 0, autoDisabledCount: 0, rowsCount: 2,
  })
  const candidateA3 = before.body.candidates.find((row) => row.key === 'acme/a3')
  assert.equal(candidateA3.inPool, false)
  assert.equal(candidateA3.usable, true)
  assert.equal(candidateA3.available, true)

  // The reported bug: add was ignored because the route only read models/add/remove.
  const added = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'add', keys: ['acme/a3'], why: 'user',
  })
  assert.equal(added.status, 200)
  assert.deepEqual(added.body.added, ['acme/a3'])
  // Membership is immediate; the fresh probe runs in the background.
  assert.deepEqual(added.body.verified, [])
  assert.ok(added.body.pending.includes('acme/a3'))
  assert.ok(Array.isArray(added.body.rows))
  const rowA3 = added.body.rows.find((row) => row.key === 'acme/a3')
  assert.equal(rowA3.inPool, true)
  assert.equal(rowA3.enabled, true)
  assert.equal(rowA3.available, true)
  assert.equal(rowA3.usable, true)
  assert.equal(added.body.counts.memberCount, 3)
  assert.equal(added.body.counts.enabledCount, 3)
  assert.equal(added.body.counts.availableCount, 3)

  // A follow-up GET must already see the same facts (no stale snapshot).
  const after = await env.request('GET', '/api/model-health/pools?name=team')
  assert.equal(after.body.counts.memberCount, 3)
  assert.ok(after.body.rows.some((row) => row.key === 'acme/a3' && row.inPool === true))

  // Remove drops the member explicitly.
  const removed = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'remove', keys: ['acme/a3'],
  })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.body.removed, ['acme/a3'])
  assert.equal(removed.body.rows.some((row) => row.key === 'acme/a3'), false)
  assert.equal(removed.body.counts.memberCount, 2)
})

test('pause keeps the member; resume clears manual only after a fresh successful probe', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  const paused = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'pause', keys: ['acme/a1'],
  })
  assert.equal(paused.status, 200)
  assert.deepEqual(paused.body.paused, ['acme/a1'])
  const rowPaused = paused.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowPaused.inPool, true)
  assert.equal(rowPaused.enabled, false)
  assert.equal(rowPaused.disabled, true)
  assert.equal(rowPaused.disabledBy, 'manual')
  assert.equal(rowPaused.globalDisabled, false)
  assert.equal(rowPaused.usable, false)
  assert.equal(rowPaused.reason, 'paused-manual')
  assert.equal(paused.body.counts.memberCount, 2)
  assert.equal(paused.body.counts.enabledCount, 1)
  assert.equal(paused.body.counts.manualDisabledCount, 1)
  assert.equal(paused.body.counts.disabledCount, 1)
  assert.deepEqual(paused.body.selected, ['acme/a1', 'acme/a2'], 'member is retained, never deleted')

  // Resume with a failing probe: the manual pause must stay.
  env.probes.set('acme/a1', 'invalid_request_error: unsupported model')
  const failedResume = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'resume', keys: ['acme/a1'],
  })
  assert.equal(failedResume.status, 200)
  assert.deepEqual(failedResume.body.verified, [])
  assert.deepEqual(failedResume.body.failed, ['acme/a1'])
  const rowStill = failedResume.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowStill.disabled, true)
  assert.equal(rowStill.enabled, false)

  // Resume with a successful probe clears the manual gate.
  env.probes.set('acme/a1', 'ok')
  const resumed = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'resume', keys: ['acme/a1'],
  })
  assert.equal(resumed.status, 200)
  assert.deepEqual(resumed.body.verified, ['acme/a1'])
  assert.deepEqual(resumed.body.cleared, ['acme/a1'])
  const rowBack = resumed.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowBack.enabled, true)
  assert.equal(rowBack.disabled, false)
  assert.equal(rowBack.available, true)
  assert.equal(resumed.body.counts.enabledCount, 2)
})

test('automatic pause is cleared by retry; manual pause survives automatic recovery', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  // Manual pause on a1 first.
  const paused = await env.request('POST', '/api/model-health/pools', { name: 'team', action: 'pause', keys: ['acme/a1'] })
  assert.equal(paused.status, 200)

  // Real runtime failures (2 strikes) for a2 → automatic pause in place.
  env.probes.set('acme/a2', 'invalid_request_error: unsupported model')
  await env.request('POST', '/api/model-health/v1/report', { provider: 'acme', model: 'a2', ok: false, message: 'invalid_request_error: unsupported model' })
  await env.request('POST', '/api/model-health/v1/report', { provider: 'acme', model: 'a2', ok: false, message: 'invalid_request_error: unsupported model' })
  const autoPaused = await env.waitFor(async () => {
    const res = await env.request('GET', '/api/model-health/pools?name=team')
    const row = res.body.rows.find((item) => item.key === 'acme/a2')
    return row && row.disabled === true && row.disabledBy === 'auto' ? res : null
  }, 'a2 auto-paused')
  assert.equal(autoPaused.body.rows.find((row) => row.key === 'acme/a2').inPool, true)
  assert.equal(autoPaused.body.counts.autoDisabledCount >= 1, true)
  // Manual pause on a1 is untouched by the automatic failure.
  assert.equal(autoPaused.body.rows.find((row) => row.key === 'acme/a1').disabledBy, 'manual')

  // Retry a2 with a fresh success → automatic gate clears, member stays.
  env.probes.set('acme/a2', 'ok')
  const retried = await env.request('POST', '/api/model-health/pools', { name: 'team', action: 'retry', keys: ['acme/a2'] })
  assert.equal(retried.status, 200)
  assert.deepEqual(retried.body.verified, ['acme/a2'])
  const rowA2 = retried.body.rows.find((row) => row.key === 'acme/a2')
  assert.equal(rowA2.enabled, true)
  assert.equal(rowA2.available, true)
  // a1 is still manually paused (auto recovery never releases manual).
  const rowA1 = retried.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowA1.enabled, false)
  assert.equal(rowA1.disabledBy, 'manual')
})

test('default pool rejects membership writes and provider-unknown fails closed', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  const rejected = await env.request('POST', '/api/model-health/pools', {
    name: 'session', action: 'add', keys: ['acme/a1'],
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.error, 'the default pool has no membership list; switch a model off with /toggle instead')

  const legacyRejected = await env.request('POST', '/api/model-health/pools', {
    name: 'session', models: ['acme/a1'],
  })
  assert.equal(legacyRejected.status, 400)
  assert.match(legacyRejected.body.error, /default pool has no membership list/)

  const ghosts = await env.request('GET', '/api/model-health/pools?name=ghosts')
  assert.equal(ghosts.status, 200)
  const ghost = ghosts.body.rows.find((row) => row.key === 'ghost/x')
  assert.equal(ghost.usable, false)
  assert.equal(ghost.available, false)
  assert.equal(ghost.reason, 'provider-unknown')
})

test('/toggle batch returns the updated default-pool snapshot and applies immediately', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  const before = await env.request('GET', '/api/model-health/pools?name=session')
  assert.equal(before.body.default, true)
  // Known models: acme/a1..a3 + beta/b1 + the seeded ghost member (unusable, fail-closed).
  assert.equal(before.body.rows.length, 5)
  assert.equal(before.body.rows.find((row) => row.key === 'ghost/x').usable, false)
  assert.equal(before.body.counts.enabledCount, 5)
  assert.equal(before.body.counts.availableCount, 4)

  const off = await env.request('POST', '/api/model-health/toggle', { keys: ['acme/a1'], enabled: false })
  assert.equal(off.status, 200)
  assert.equal(off.body.enabled, false)
  assert.equal(off.body.applied, 1)
  const rowOff = off.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowOff.enabled, false)
  assert.equal(rowOff.disabledBy, 'manual')
  assert.equal(rowOff.globalDisabled, true)
  assert.equal(off.body.counts.enabledCount, 4)
  assert.equal(off.body.counts.manualDisabledCount, 1)

  // The next GET already reflects the switch (no stale state).
  const afterOff = await env.request('GET', '/api/model-health/pools?name=session')
  assert.equal(afterOff.body.rows.find((row) => row.key === 'acme/a1').enabled, false)
  assert.equal(afterOff.body.counts.enabledCount, 4)

  // Turning it back on requires a fresh successful probe; then it is usable again.
  const on = await env.request('POST', '/api/model-health/toggle', { keys: ['acme/a1'], enabled: true })
  assert.equal(on.status, 200)
  assert.deepEqual(on.body.verified, ['acme/a1'])
  const rowOn = on.body.rows.find((row) => row.key === 'acme/a1')
  assert.equal(rowOn.enabled, true)
  assert.equal(rowOn.available, true)
  assert.equal(on.body.counts.enabledCount, 5)
  assert.equal(on.body.counts.availableCount, 4)

  // Single-key endpoint (used by the health panel switch) still returns publicState.
  const single = await env.request('POST', '/api/model-health/toggle', { providerId: 'beta', modelId: 'b1', enabled: false })
  assert.equal(single.status, 200)
  const provider = single.body.providers.find((item) => item.id === 'beta')
  assert.equal(provider.models.find((item) => item.id === 'b1').enabled, false)
  assert.equal(single.body.totals.enabled, 3)
})

test('v1 HTTP and in-process contract share the same pool actions and decisions', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  const v1Add = await env.request('POST', '/api/model-health/v1/pools', {
    name: 'team', action: 'add', keys: ['beta/b1'],
  })
  assert.equal(v1Add.status, 200)
  assert.deepEqual(v1Add.body.added, ['beta/b1'])
  assert.equal(v1Add.body.counts.memberCount, 3)
  assert.ok(Array.isArray(v1Add.body.rows))
  assert.ok(v1Add.body.pool)

  const v1Pause = await env.request('POST', '/api/model-health/v1/pools', {
    name: 'team', action: 'pause', keys: ['acme/a2'],
  })
  assert.equal(v1Pause.status, 200)
  assert.equal(v1Pause.body.rows.find((row) => row.key === 'acme/a2').disabledBy, 'manual')

  // v1 models / pick / health use the same engine decision as the pool snapshot.
  const models = await env.request('GET', '/api/model-health/v1/models?pool=team&healthy=1')
  const keys = models.body.models.map((row) => row.key).sort()
  assert.deepEqual(keys, ['acme/a1', 'beta/b1'])
  const pausedRow = (await env.request('GET', '/api/model-health/v1/models?pool=team')).body.models.find((row) => row.key === 'acme/a2')
  assert.equal(pausedRow.usable, false)
  assert.equal(pausedRow.reason, 'paused-manual')

  const pick = await env.request('POST', '/api/model-health/v1/pick', { pool: 'team', current: { provider: 'acme', model: 'a1' } })
  assert.equal(pick.status, 200)
  assert.equal(pick.body.ok, true)
  assert.notEqual(pick.body.route.model, 'a2', 'a manually paused member must never be picked')

  const health = await env.request('GET', '/api/model-health/v1/health?provider=acme&model=a2&pool=team')
  assert.equal(health.body.usable, false)
  assert.equal(health.body.reason, 'paused-manual')
  // Without a pool the same model is usable in the default pool (the pause is local to team).
  const defaultHealth = await env.request('GET', '/api/model-health/v1/health?provider=acme&model=a2')
  assert.equal(defaultHealth.body.usable, true)
  assert.equal(defaultHealth.body.pool, null)

  // In-process contract exposes the same snapshot and action support.
  const api = env.provided.get('modelHealth')
  assert.ok(api, 'modelHealth contract must be provided')
  const contractPause = await api.setPool({ name: 'team', action: 'pause', keys: ['beta/b1'] })
  assert.equal(contractPause.ok, true)
  assert.equal(contractPause.rows.find((row) => row.key === 'beta/b1').disabledBy, 'manual')
  assert.equal(contractPause.counts.enabledCount, 1)
  const contractHealth = await api.health({ provider: 'beta', model: 'b1', pool: 'team' })
  assert.equal(contractHealth.usable, false)
  assert.equal(contractHealth.reason, 'paused-manual')
})

test('multi-key add applies at once; transient failures auto-close and a fresh success reopens', async (t) => {
  const env = await boot()
  t.after(() => env.cleanup())

  // Select multiple available candidates and add them in one action.
  const added = await env.request('POST', '/api/model-health/pools', {
    name: 'team', action: 'add', keys: ['acme/a3', 'beta/b1'],
  })
  assert.equal(added.status, 200)
  assert.deepEqual(added.body.added.slice().sort(), ['acme/a3', 'beta/b1'])
  assert.equal(added.body.counts.memberCount, 4)
  await env.waitFor(async () => {
    const res = await env.request('GET', '/api/model-health/pools?name=team')
    const a3 = res.body.rows.find((row) => row.key === 'acme/a3')
    const b1 = res.body.rows.find((row) => row.key === 'beta/b1')
    return a3 && b1 && a3.available === true && b1.available === true ? res : null
  }, 'both added members verified in the background')

  // A transient failure (throttled) must auto-close the model, not leave it enabled.
  env.probes.set('acme/a2', '429 rate limit exceeded')
  const toggled = await env.request('POST', '/api/model-health/toggle', { keys: ['acme/a2'], enabled: true })
  assert.equal(toggled.status, 200)
  const row = toggled.body.rows.find((item) => item.key === 'acme/a2')
  assert.equal(row.state, 'throttled')
  assert.equal(row.enabled, false)
  assert.equal(row.disabled, true)
  assert.equal(row.disabledBy, 'auto')
  assert.equal(row.usable, false)
  assert.ok(toggled.body.counts.autoDisabledCount >= 1)

  // A fresh successful probe clears the automatic gate again.
  env.probes.set('acme/a2', 'ok')
  const back = await env.request('POST', '/api/model-health/toggle', { keys: ['acme/a2'], enabled: true })
  const rowBack = back.body.rows.find((item) => item.key === 'acme/a2')
  assert.equal(rowBack.enabled, true)
  assert.equal(rowBack.available, true)
  assert.equal(rowBack.usable, true)
})

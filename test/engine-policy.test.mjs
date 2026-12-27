import test from 'node:test'
import assert from 'node:assert/strict'
import {
  decide,
  rowsFor,
  createHealthEngine,
  normalizeEngineState,
  ENGINE_VERSION,
} from '../lib/engine.js'
import {
  normalizePool,
  normalizePools,
  autoDisableMembers,
  autoEnableMembers,
  manualDisableMembers,
  manualEnableMembers,
  isMemberDisabled,
  SESSION_POOL,
} from '../lib/pools.js'
import {
  classify,
  isChannelFailure,
  isTimeoutText,
  isConfirmedFailure,
  dispatchDecision,
  reduceMembership,
  poolAllows,
  POLICY_VERSION,
} from '../lib/health-policy.js'

const NOW = Date.now()
const OK_RAW = { state: 'ok', checkedAt: NOW, latencyMs: 120, source: 'probe' }
const FRESH = (state, message = '') => ({ state, checkedAt: NOW, message })

function facts(present = true, disabled = false) {
  return () => ({ known: true, present, disabled })
}

function baseState() {
  return {
    providers: {
      acme: {
        models: { alpha: { ...OK_RAW }, beta: { ...OK_RAW }, gamma: { state: 'error', checkedAt: NOW, message: 'model exploded' } },
        gates: {},
        disabled: [],
        manual: [],
      },
      beta: {
        models: { mini: { ...OK_RAW } },
        gates: {},
        disabled: [],
        manual: [],
      },
    },
    catalogs: {
      acme: { at: NOW, models: [{ id: 'alpha' }, { id: 'beta' }] },
      beta: { at: NOW, models: [{ id: 'mini' }] },
    },
    pools: {
      [SESSION_POOL]: { name: SESSION_POOL, models: [], memberStates: {}, updatedAt: 0 },
      work: { name: 'work', models: ['acme/alpha', 'acme/beta'], memberStates: {}, updatedAt: 0, enforce: false },
    },
    watch: [],
    bindings: {},
  }
}

// ---------------------------------------------------------------------------
// health-policy: failure classification
// ---------------------------------------------------------------------------
test('classify separates definitive, transient, infra/channel and defaults to error', () => {
  assert.equal(classify('invalid_request_error: model does not exist'), 'invalid')
  assert.equal(classify('Model not found'), 'invalid')
  assert.equal(classify('unsupported model name'), 'invalid')
  assert.equal(classify('no such model'), 'invalid')
  assert.equal(classify('429 Too Many Requests'), 'throttled')
  assert.equal(classify('rate limit exceeded'), 'throttled')
  assert.equal(classify('额度不足'), 'throttled')
  assert.equal(classify('network error: fetch failed'), 'unknown')
  assert.equal(classify('socket hang up'), 'unknown')
  assert.equal(classify('context is disposed'), 'unknown')
  assert.equal(classify('random backend sorrow'), 'error')
  assert.equal(isChannelFailure('ECONNRESET'), true)
  assert.equal(isTimeoutText('timeout after 30s'), true)
  assert.equal(isTimeoutText('超过 30 毫秒'), true)
  assert.equal(isConfirmedFailure('invalid'), true)
  assert.equal(isConfirmedFailure('throttled'), false)
})

// ---------------------------------------------------------------------------
// health-policy: dispatchDecision strict precedence
// ---------------------------------------------------------------------------
test('dispatchDecision fails closed on missing or non-boolean provider facts', () => {
  const ok = { health: OK_RAW, fresh: true, providerKnown: true, providerPresent: true, providerDisabled: false, catalogFresh: true, inCatalog: true, deepBlocked: false, inPool: true, localDisabled: false, globalDisabled: false }
  assert.equal(dispatchDecision(ok).usable, true)
  assert.equal(dispatchDecision({ ...ok, providerKnown: false }).reason, 'provider-unknown')
  assert.equal(dispatchDecision({ ...ok, providerPresent: undefined }).reason, 'provider-unknown')
  assert.equal(dispatchDecision({ ...ok, providerPresent: false }).reason, 'provider-missing')
  assert.equal(dispatchDecision({ ...ok, providerDisabled: true }).reason, 'provider-disabled')
})

test('dispatchDecision: gates precede health, health precedes catalog/deep/pool', () => {
  const ok = { health: OK_RAW, fresh: true, providerKnown: true, providerPresent: true, providerDisabled: false, catalogFresh: true, inCatalog: true, deepBlocked: false, inPool: true, localDisabled: false, globalDisabled: false }
  assert.equal(dispatchDecision({ ...ok, globalDisabled: true, globalDisabledBy: 'manual' }).reason, 'disabled-global')
  assert.equal(dispatchDecision({ ...ok, globalDisabled: true, globalDisabledBy: '' }).reason, 'gate-unknown')
  assert.equal(dispatchDecision({ ...ok, health: undefined }).reason, 'unprobed')
  assert.equal(dispatchDecision({ ...ok, health: { state: 'throttled', checkedAt: NOW } }).reason, 'throttled')
  assert.equal(dispatchDecision({ ...ok, health: { state: 'timeout', checkedAt: NOW } }).reason, 'timeout')
  assert.equal(dispatchDecision({ ...ok, health: { state: 'unknown', checkedAt: NOW } }).reason, 'unknown')
  assert.equal(dispatchDecision({ ...ok, health: { state: 'invalid', checkedAt: NOW, message: 'no such model' } }).reason, 'invalid')
  assert.equal(dispatchDecision({ ...ok, health: { state: 'error', checkedAt: NOW } }).reason, 'error')
  assert.equal(dispatchDecision({ ...ok, fresh: false }).reason, 'unverified')
  assert.equal(dispatchDecision({ ...ok, catalogFresh: false }).reason, 'catalog-unknown')
  assert.equal(dispatchDecision({ ...ok, inCatalog: false }).reason, 'offline')
  assert.equal(dispatchDecision({ ...ok, deepBlocked: true, deepMessage: 'long call failed' }).reason, 'deep')
  assert.equal(dispatchDecision({ ...ok, inPool: false }).reason, 'not-in-pool')
  assert.equal(dispatchDecision({ ...ok, localDisabled: true, localDisabledBy: 'manual' }).reason, 'paused-manual')
  assert.equal(dispatchDecision({ ...ok, localDisabled: true, localDisabledBy: 'auto' }).reason, 'paused-auto')
  assert.equal(dispatchDecision({ ...ok, localDisabled: true, localDisabledBy: 'auto', skipLocal: true }).usable, true)
  // rawState reported back even on failure, and its message is not the reason
  const failed = dispatchDecision({ ...ok, health: { state: 'error', checkedAt: NOW, message: 'x' } })
  assert.equal(failed.rawState, 'error')
})

// ---------------------------------------------------------------------------
// pools: dual-gate fidelity is preserved through every reducer
// ---------------------------------------------------------------------------
test('normalizePool keeps manual and auto gates independent', () => {
  const pool = normalizePool('work', {
    models: ['acme/alpha'],
    memberStates: { 'acme/alpha': { disabled: true, by: 'manual', manual: true, auto: true, reason: 'user', at: 1, autoReason: 'bad', autoAt: 2 } },
  })
  const s = pool.memberStates['acme/alpha']
  assert.equal(s.manual, true)
  assert.equal(s.auto, true)
  assert.equal(s.by, 'manual')
  assert.equal(s.autoReason, 'bad')
})

test('autoDisableMembers never overwrites manual and still sets auto', () => {
  const pool = normalizePool('work', { models: ['acme/alpha', 'acme/beta'], memberStates: {} })
  autoDisableMembers(pool, ['acme/alpha', 'acme/beta'], 'boom', NOW)
  assert.equal(pool.memberStates['acme/alpha'].by, 'auto')
  manualDisableMembers(pool, ['acme/alpha'], NOW)
  autoDisableMembers(pool, ['acme/alpha'], 'boom again', NOW)
  const s = pool.memberStates['acme/alpha']
  assert.equal(s.manual, true, 'manual stays manual')
  assert.equal(s.auto, true, 'auto disables in place')
  assert.equal(s.by, 'manual')
})

test('autoEnableMembers restores only the auto gate, manual gate survives', () => {
  const pool = normalizePool('work', { models: ['acme/alpha'], memberStates: {} })
  manualDisableMembers(pool, ['acme/alpha'], NOW)
  autoDisableMembers(pool, ['acme/alpha'], 'boom', NOW)
  autoEnableMembers(pool, ['acme/alpha'], NOW)
  const s = pool.memberStates['acme/alpha']
  assert.equal(s.manual, true)
  assert.equal(s.auto, false)
  assert.equal(isMemberDisabled(pool, 'acme/alpha'), true)
  manualEnableMembers(pool, ['acme/alpha'], NOW)
  assert.equal(pool.memberStates['acme/alpha'], undefined)
})

test('manualEnableMembers keeps an automatic pause when only the manual gate is lifted', () => {
  const pool = normalizePool('work', { models: ['acme/alpha'], memberStates: {} })
  autoDisableMembers(pool, ['acme/alpha'], 'boom', NOW)
  manualEnableMembers(pool, ['acme/alpha'], NOW)
  const s = pool.memberStates['acme/alpha']
  assert.equal(s.manual, false)
  assert.equal(s.auto, true)
  assert.equal(s.by, 'auto')
})

// ---------------------------------------------------------------------------
// engine decide: strict availability
// ---------------------------------------------------------------------------
test('decide requires a known provider fact; fails closed without it', () => {
  const state = baseState()
  const r = decide(state, 'acme', 'alpha', { now: NOW })
  assert.equal(r.usable, false)
  assert.equal(r.reason, 'provider-unknown')
  assert.equal(r.enabled, true, 'unknown provider is not a user-paused model')
})

test('decide accepts only fresh ok + catalog + deep pass with a known provider', () => {
  const state = baseState()
  const r = decide(state, 'acme', 'alpha', { now: NOW, providerFacts: facts() })
  assert.equal(r.usable, true)
  assert.equal(r.available, true)
  assert.equal(r.reason, 'ok')
})

test('decide rejects: provider-missing, provider-disabled, stale, not in catalog, confirmed failure', () => {
  const state = baseState()
  const base = { now: NOW + 1000, providerFacts: facts() }
  // stale: health older than TTL
  const stale = structuredClone(state)
  stale.providers.acme.models.alpha.checkedAt = NOW - 25 * 3600_000
  assert.equal(decide(stale, 'acme', 'alpha', base).reason, 'unverified')
  // not in catalog
  const nocat = structuredClone(state)
  nocat.catalogs.acme.models = [{ id: 'other' }]
  assert.equal(decide(nocat, 'acme', 'alpha', base).reason, 'offline')
  // confirmed failure from probe
  assert.equal(decide(state, 'acme', 'gamma', base).reason, 'error')
  // provider missing / disabled
  assert.equal(decide(state, 'acme', 'alpha', { ...base, providerFacts: facts(false) }).reason, 'provider-missing')
  assert.equal(decide(state, 'acme', 'alpha', { ...base, providerFacts: facts(true, true) }).reason, 'provider-disabled')
})

test('decide: global and local gates are independent; local auto vs manual pause', () => {
  const state = baseState()
  state.providers.acme.gates.alpha = { manual: true, auto: false, manualOn: false, reason: 'user', at: NOW }
  state.providers.acme.disabled = ['alpha']
  state.providers.acme.manual = ['alpha']
  let r = decide(state, 'acme', 'alpha', { now: NOW, providerFacts: facts() })
  assert.equal(r.globalDisabled, true)
  assert.equal(r.globalDisabledBy, 'manual')
  assert.equal(r.usable, false)
  assert.equal(r.reason, 'disabled-global')

  state.providers.acme.gates.alpha = { manual: false, auto: true, autoReason: 'boom', autoAt: NOW }
  state.providers.acme.disabled = ['alpha']
  state.providers.acme.manual = []
  r = decide(state, 'acme', 'alpha', { now: NOW, providerFacts: facts() })
  assert.equal(r.globalDisabledBy, 'auto')
  assert.equal(r.reason, 'disabled-global')

  // local pause inside a named pool
  const named = structuredClone(state)
  named.providers.acme.gates.alpha = { manual: false, auto: false, manualOn: false }
  named.providers.acme.disabled = []
  named.pools.work.memberStates['acme/alpha'] = { disabled: true, by: 'manual', manual: true, auto: false, reason: 'user', at: NOW }
  r = decide(named, 'acme', 'alpha', { now: NOW, providerFacts: facts(), poolName: 'work' })
  assert.equal(r.localDisabled, true)
  assert.equal(r.localDisabledBy, 'manual')
  assert.equal(r.usable, false)
  assert.equal(r.reason, 'paused-manual')
})

test('decide: named pool non-member is rejected; skipLocal only verifies candidate add', () => {
  const state = baseState()
  const base = { now: NOW, providerFacts: facts() }
  const r = decide(state, 'beta', 'mini', { ...base, poolName: 'work' })
  assert.equal(r.inPool, false)
  assert.equal(r.usable, false)
  assert.equal(r.reason, 'not-in-pool')
  const cand = decide(state, 'beta', 'mini', { ...base, poolName: 'work', skipLocal: true })
  assert.equal(cand.usable, true, 'non-member candidate is verified with local gates skipped')
  assert.equal(cand.inPool, false)
  // missing named pool is not an open pool
  const missing = decide(state, 'beta', 'mini', { ...base, poolName: 'nope' })
  assert.equal(missing.poolMissing, true)
  assert.equal(missing.usable, false)
  assert.equal(missing.reason, 'pool-missing')
})

test('rowsFor: default lists all known, named lists only members; counts are strict', () => {
  const state = baseState()
  const all = rowsFor(state, { now: NOW, providerFacts: facts() })
  assert.equal(all.poolName, SESSION_POOL)
  assert.equal(all.rows.length, 4)
  assert.equal(all.counts.enabledCount, 4)
  // gamma confirmed failed, but still enabled (gate untouched) and not available
  const gamma = all.rows.find((r) => r.key === 'acme/gamma')
  assert.equal(gamma.enabled, true)
  assert.equal(gamma.available, false)
  const named = rowsFor(state, { now: NOW, providerFacts: facts(), poolName: 'work' })
  assert.deepEqual(named.rows.map((r) => r.key).sort(), ['acme/alpha', 'acme/beta'].sort())
  assert.equal(named.counts.memberCount, 2)
  assert.equal(named.counts.availableCount, 2)
  // named candidates: retained members keep local gates, non-members pass skipLocal
  const cand = named.candidates.find((c) => c.key === 'beta/mini')
  assert.equal(cand.inPool, false)
  assert.equal(cand.usable, true)
  assert.equal(cand.available, true, 'candidate carries strict facts; addable belongs to the panel layer')
  const member = named.candidates.find((c) => c.key === 'acme/alpha')
  assert.equal(member.inPool, true)
})

// ---------------------------------------------------------------------------
// reduceMembership: only retained pools, never deletes a member
// ---------------------------------------------------------------------------
test('reduceMembership pauses only fresh confirmed failures in pools that retain the key', () => {
  const table = {
    work: normalizePool('work', { models: ['acme/alpha'], memberStates: {} }),
  }
  const r = reduceMembership(table, 'acme/alpha', { state: 'invalid', checkedAt: NOW, message: 'bad' }, { now: NOW })
  assert.equal(r.paused.length, 1)
  assert.equal(table.work.memberStates['acme/alpha'].by, 'auto')
  // stale observations decide nothing: not paused, not transient
  const stale = reduceMembership(table, 'acme/alpha', { state: 'invalid', checkedAt: NOW - 30 * 3600_000 }, { now: NOW })
  assert.equal(stale.paused.length, 0)
  assert.equal(stale.transient.includes('acme/alpha'), false)
  // transient never pauses a member
  const tr = reduceMembership({ work: table.work }, 'acme/alpha', { state: 'throttled', checkedAt: NOW }, { now: NOW })
  assert.equal(tr.paused.length, 0)
})

test('reduceMembership resumes only when enableIf agrees and never clears manual', () => {
  let pool = normalizePool('work', { models: ['acme/alpha'], memberStates: {} })
  manualDisableMembers(pool, ['acme/alpha'], NOW)
  const manualEntry = pool.memberStates['acme/alpha']
  const r = reduceMembership({ work: pool }, 'acme/alpha', { state: 'ok', checkedAt: NOW }, { now: NOW, enableIf: () => true })
  assert.equal(r.resumed.length, 0)
  assert.equal(pool.memberStates['acme/alpha'], manualEntry, 'manual gate is untouched')

  pool = normalizePool('work', { models: ['acme/alpha'], memberStates: {} })
  autoDisableMembers(pool, ['acme/alpha'], 'boom', NOW)
  const r2 = reduceMembership({ work: pool }, 'acme/alpha', { state: 'ok', checkedAt: NOW }, { now: NOW, enableIf: () => false })
  assert.equal(r2.resumed.length, 0, 'enableIf=false blocks resume')
  assert.equal(pool.memberStates['acme/alpha'].auto, true)
  const r3 = reduceMembership({ work: pool }, 'acme/alpha', { state: 'ok', checkedAt: NOW }, { now: NOW, enableIf: () => true })
  assert.equal(r3.resumed.length, 1)
  assert.equal(pool.memberStates['acme/alpha'], undefined)
})

test('reduceMembership enableIf throwing stops the reduction and reports failure', () => {
  const pool = normalizePool('work', { models: ['acme/alpha'], memberStates: {} })
  autoDisableMembers(pool, ['acme/alpha'], 'boom', NOW)
  const r = reduceMembership({ work: pool }, 'acme/alpha', { state: 'ok', checkedAt: NOW }, { now: NOW, enableIf: () => { throw new Error('host denied') } })
  assert.equal(r.failed.length, 1)
  assert.equal(r.resumed.length, 0)
})

// ---------------------------------------------------------------------------
// health engine: transaction semantics and persistence
// ---------------------------------------------------------------------------
function makeEngine(state, opts = {}) {
  const store = { value: structuredClone(state) }
  const persistLog = []
  const engine = createHealthEngine({
    getState: () => store.value,
    setState: (draft) => { store.value = draft },
    persist: async (draft) => { persistLog.push(structuredClone(draft)) },
    now: () => opts.now || NOW,
    probe: opts.probe,
    probeDeep: opts.probeDeep,
    providerFacts: opts.providerFacts ?? facts(),
    ...(opts.healthTtlMs ? { healthTtlMs: opts.healthTtlMs } : {}),
  })
  return { engine, store, persistLog }
}

test('createHealthEngine requires the persistence trio', () => {
  assert.throws(() => createHealthEngine({ getState: () => ({}), setState: () => {} }), TypeError)
  assert.throws(() => createHealthEngine({ getState: () => ({}) }), TypeError)
})

test('observe commits only after persist resolves; a persist rejection does not setState', async () => {
  const state = baseState()
  const store = { value: structuredClone(state) }
  let reject = false
  const log = []
  const engine = createHealthEngine({
    getState: () => store.value,
    setState: (draft) => { store.value = draft },
    persist: async (draft) => { log.push(1); if (reject) throw new Error('disk full') },
    now: () => NOW,
    providerFacts: facts(),
  })
  const out = await engine.observe('acme', 'beta', { state: 'error', checkedAt: NOW, message: 'boom' })
  assert.equal(out.committed, true)
  assert.equal(store.value.providers.acme.models.beta.state, 'error')
  reject = true
  const before = store.value.providers.acme.models.beta.state
  const out2 = await engine.observe('acme', 'beta', { state: 'ok', checkedAt: NOW })
  assert.equal(out2.committed, false)
  assert.equal(store.value.providers.acme.models.beta.state, before, 'unchanged when persist rejects')
})

test('observe: ok clears auto gates but never manual; confirmed failure sets auto and keeps manual', async () => {
  const state = baseState()
  state.pools.work.memberStates['acme/alpha'] = { disabled: true, by: 'auto', manual: false, auto: true, reason: 'boom', at: NOW, autoReason: 'boom', autoAt: NOW }
  state.pools.work.memberStates['acme/beta'] = { disabled: true, by: 'manual', manual: true, auto: true, reason: 'user', at: NOW, autoReason: 'boom', autoAt: NOW }
  state.providers.acme.gates.beta = { manual: true, auto: true, manualOn: false, reason: 'user', at: NOW, autoReason: 'boom', autoAt: NOW }
  state.providers.acme.disabled = ['beta']
  state.providers.acme.manual = ['beta']
  const { engine, store } = makeEngine(state)
  await engine.observe('acme', 'alpha', { state: 'ok', checkedAt: NOW })
  assert.equal(store.value.pools.work.memberStates['acme/alpha'], undefined, 'auto member resumes on ok')
  await engine.observe('acme', 'beta', { state: 'ok', checkedAt: NOW })
  let gate = store.value.pools.work.memberStates['acme/beta']
  assert.equal(gate.manual, true, 'manual survives ok')
  assert.equal(gate.auto, false, 'auto clears on ok')
  await engine.observe('acme', 'beta', { state: 'invalid', checkedAt: NOW, message: 'no such model' })
  gate = store.value.pools.work.memberStates['acme/beta']
  assert.equal(gate.manual, true)
  assert.equal(gate.auto, true)
})

test('observe ignores unknown and stale observations without changing anything', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const before = structuredClone(store.value)
  await engine.observe('acme', 'alpha', { state: 'unknown', checkedAt: NOW })
  assert.deepEqual(store.value, before)
  await engine.observe('acme', 'alpha', { state: 'ok', checkedAt: NOW - 25 * 3600_000 })
  assert.deepEqual(store.value, before)
})

test('freshProbe records and verifies only a committed ok observation', async () => {
  const state = baseState()
  const { engine } = makeEngine(state, { probe: async (p, m) => ({ state: 'ok', checkedAt: NOW, latencyMs: 5 }) })
  const r = await engine.freshProbe('acme', 'alpha')
  assert.equal(r.verified, true)
  assert.equal(r.ok, true)
})

test('runtimeFailure needs two strikes in the window and writes a committed invalid record', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const first = await engine.runtimeFailure({ provider: 'acme', model: 'alpha' }, 'boom one')
  assert.equal(first.recorded, false)
  assert.equal(first.pending, true)
  const second = await engine.runtimeFailure({ provider: 'acme', model: 'alpha' }, 'boom two')
  assert.equal(second.recorded, true)
  assert.equal(store.value.providers.acme.models.alpha.state, 'invalid')
  // third within the window is a fresh strike-pair start
  const third = await engine.runtimeFailure({ provider: 'acme', model: 'alpha' }, 'boom three')
  assert.equal(third.recorded, false)
  assert.equal(third.pending, true)
})

test('recordSuccess only updates latency evidence, never paints ok', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const out = await engine.recordSuccess({ provider: 'acme', model: 'alpha' }, 42)
  assert.equal(out.recorded, true)
  assert.equal(store.value.providers.acme.models.alpha.state, 'ok')
  assert.equal(store.value.providers.acme.models.alpha.latencyMs, 42)
  const gated = await engine.recordSuccess({ provider: 'acme', model: 'gamma' }, 42)
  assert.equal(gated.recorded, true)
  assert.equal(store.value.providers.acme.models.gamma.state, 'error', 'success does not rewrite a confirmed failure')
})

test('setGlobal(false) sets global manual gate in place and keeps members', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const out = await engine.setGlobal(['acme/alpha'], false)
  assert.equal(out.applied.includes('acme/alpha'), true)
  const g = store.value.providers.acme.gates.alpha
  assert.equal(g.manual, true)
  assert.equal(g.manualOn, false)
  assert.deepEqual(store.value.pools.work.models.sort(), ['acme/alpha', 'acme/beta'].sort(), 'members retained')
})

test('add restores membership without clearing an existing manual pause', async () => {
  const state = baseState()
  state.pools.work.memberStates['acme/alpha'] = { disabled: true, by: 'manual', manual: true, auto: false, reason: 'user', at: NOW }
  const { engine, store } = makeEngine(state)
  const out = await engine.add('work', ['beta/mini', 'beta/mini'])
  assert.equal(out.added.length, 1)
  const alpha = store.value.pools.work.memberStates['acme/alpha']
  assert.equal(alpha.manual, true, 'add does not clear pause of retained member')
  assert.deepEqual(store.value.pools.work.models.sort(), ['acme/alpha', 'acme/beta', 'beta/mini'].sort())
})

test('remove drops membership and its member state; deletePool refuses the default', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const out = await engine.remove('work', ['acme/alpha'])
  assert.equal(out.removed.length, 1)
  assert.equal(store.value.pools.work.memberStates['acme/alpha'], undefined)
  const del = await engine.deletePool('work')
  assert.equal(del.ok, true)
  const delDefault = await engine.deletePool(SESSION_POOL)
  assert.equal(delDefault.ok, false)
})

test('queue is serial: interleaved mutation requests commit in order', async () => {
  const state = baseState()
  const { engine, store } = makeEngine(state)
  const order = []
  await Promise.all([
    engine.observe('acme', 'alpha', { state: 'error', checkedAt: NOW, message: 'first' }).then(() => order.push('a')),
    engine.observe('acme', 'beta', { state: 'invalid', checkedAt: NOW, message: 'second' }).then(() => order.push('b')),
  ])
  assert.deepEqual(order.sort(), ['a', 'b'])
  assert.equal(store.value.providers.acme.models.alpha.state, 'error')
  assert.equal(store.value.providers.acme.models.beta.state, 'invalid')
})

test('normalizeEngineState migrates legacy by fields without inventing dual gates', () => {
  const state = baseState()
  state.pools.work.memberStates['acme/alpha'] = { disabled: true, by: 'auto', reason: 'old', at: 1 }
  state.pools.work.memberStates['acme/beta'] = { disabled: true, by: 'manual', reason: 'user', at: 2 }
  normalizeEngineState(state, NOW)
  const a = state.pools.work.memberStates['acme/alpha']
  assert.equal(a.auto, true)
  assert.equal(a.manual, false)
  assert.equal(a.by, 'auto')
  const b = state.pools.work.memberStates['acme/beta']
  assert.equal(b.manual, true)
  assert.equal(b.auto, false)
  assert.equal(b.by, 'manual')
})

test('module contract: versions and stable exports exist', () => {
  assert.equal(ENGINE_VERSION, 1)
  assert.equal(POLICY_VERSION, '0.3.4-local.1')
  assert.equal(poolAllows({ models: ['acme/alpha'] }, 'acme/alpha', 'work'), true)
  assert.equal(poolAllows({ models: [] }, 'acme/alpha', 'work'), true, 'empty preference pool is not a restriction')
  assert.equal(poolAllows({ models: [], restrictWhenEmpty: true }, 'acme/alpha', 'work'), false)
})
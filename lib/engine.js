// Model-health engine: one conservative source of truth for raw probe evidence,
// manual preferences, automatic pauses and named-pool membership.
//
// This module is deliberately independent of Cordis/React.  The host adapter
// supplies probes, persistence and provider/catalog facts.  Every mutation is
// prepared on a draft and becomes visible only after the supplied persist()
// promise fulfils.
import {
  SESSION_POOL,
  isPoolName,
  splitPoolKey,
  normalizePools,
  removeFromPool,
  restoreToPool,
} from './pools.js'
import { classify, isTimeoutText, isConfirmedFailure, dispatchDecision } from './health-policy.js'

export const ENGINE_VERSION = 1
export const HEALTH_TTL_MS = 24 * 60 * 60 * 1000
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000
export const DEEP_TTL_MS = 24 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 5 * 60 * 1000

function obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

function gateOf(entry) {
  if (!obj(entry)) return { disabled: false, manual: false, auto: false, manualOn: false, by: '', reason: '', at: 0, autoReason: '', autoAt: 0 }
  const legacy = entry.by === 'manual' || entry.by === 'auto'
  const manual = entry.manual === true || (entry.manual === undefined && legacy && entry.by === 'manual')
  const auto = entry.auto === true || (entry.auto === undefined && legacy && entry.by === 'auto')
  return {
    disabled: manual || auto,
    manual, auto,
    manualOn: entry.manualOn === true,
    by: manual ? 'manual' : auto ? 'auto' : '',
    reason: manual ? String(entry.reason ?? '').slice(0, 80) : '',
    at: manual ? Number(entry.at) || 0 : 0,
    autoReason: auto ? String(entry.autoReason ?? entry.reason ?? '').slice(0, 80) : '',
    autoAt: auto ? Number(entry.autoAt ?? entry.at) || 0 : 0,
  }
}

function publicGate(gate) {
  const manual = gate.manual === true
  const auto = gate.auto === true
  if (!manual && !auto && !gate.manualOn) return undefined
  return {
    disabled: manual || auto,
    by: manual ? 'manual' : auto ? 'auto' : '',
    manual: gate.manual === true, auto: gate.auto === true, manualOn: gate.manualOn === true,
    reason: gate.manual ? gate.reason : gate.auto ? gate.autoReason : '',
    at: gate.manual ? gate.at : gate.auto ? gate.autoAt : 0,
    autoReason: gate.autoReason, autoAt: gate.autoAt,
  }
}

function syncProvider(p) {
  p.models ??= {}
  p.gates ??= {}
  const disabled = []
  const manual = []
  for (const [id, raw] of Object.entries(p.gates)) {
    const gate = gateOf(raw)
    if (!gate.manual && !gate.auto && !gate.manualOn) {
      delete p.gates[id]
      continue
    }
    p.gates[id] = gate
    if (gate.manual || gate.auto) disabled.push(id)
    if (gate.manual || gate.manualOn) manual.push(id)
  }
  p.disabled = disabled
  p.manual = manual
}

/** Migrate legacy disabled/manual arrays without inventing a manual pause. */
export function normalizeEngineState(state, now = Date.now()) {
  if (!obj(state)) throw new TypeError('state object is required')
  state.providers = obj(state.providers) ?? {}
  state.pools = normalizePools(state)
  for (const p of Object.values(state.providers)) {
    if (!obj(p)) continue
    p.models = obj(p.models) ?? {}
    if (!obj(p.gates)) {
      p.gates = {}
      const disabled = new Set(Array.isArray(p.disabled) ? p.disabled.filter((x) => typeof x === 'string') : [])
      const manual = new Set(Array.isArray(p.manual) ? p.manual.filter((x) => typeof x === 'string') : [])
      for (const id of new Set([...disabled, ...manual])) {
        const isManualOff = disabled.has(id) && manual.has(id)
        const isAutoOff = disabled.has(id) && !manual.has(id)
        const isManualOn = !disabled.has(id) && manual.has(id)
        if (!isManualOff && !isAutoOff && !isManualOn) continue
        p.gates[id] = {
          manual: isManualOff, auto: isAutoOff, manualOn: isManualOn,
          reason: isManualOff ? 'user' : '', at: isManualOff || isAutoOff ? now : 0,
          autoReason: isAutoOff ? 'legacy-auto' : '', autoAt: isAutoOff ? now : 0,
        }
      }
    }
    for (const id of Object.keys(p.gates)) p.gates[id] = gateOf(p.gates[id])
    syncProvider(p)
    if (obj(p.deep)) {
      for (const [id, value] of Object.entries(p.deep)) if (!obj(value)) delete p.deep[id]
    }
  }
  for (const pool of Object.values(state.pools)) {
    pool.memberStates = obj(pool.memberStates) ? pool.memberStates : {}
    for (const [key, raw] of Object.entries(pool.memberStates)) {
      if (!pool.models.includes(key) || !obj(raw) || raw.disabled !== true) {
        delete pool.memberStates[key]
        continue
      }
      const gate = gateOf(raw)
      if (gate.manual || gate.auto) pool.memberStates[key] = publicGate(gate)
      else delete pool.memberStates[key]
    }
  }
  return state
}

function clone(value) {
  return structuredClone(value)
}

function split(key) {
  return typeof key === 'string' ? splitPoolKey(key.trim()) : undefined
}

function validKeys(keys) {
  const valid = []
  const invalid = []
  const seen = new Set()
  for (const raw of Array.isArray(keys) ? keys : []) {
    const parts = split(raw)
    if (!parts) { invalid.push(raw); continue }
    if (seen.has(parts.key)) continue
    seen.add(parts.key)
    valid.push(parts)
  }
  return { valid, invalid }
}

function future(ts, now) {
  return ts > now + CLOCK_SKEW_MS
}

function rawFacts(p, mid, now, ttl) {
  const h = obj(p?.models?.[mid])
  if (!h) return { state: 'unknown', known: false, fresh: false, reason: 'unprobed', health: undefined }
  const state = typeof h.state === 'string' ? h.state : 'unknown'
  const at = Number(h.checkedAt) || 0
  if (state === 'ok' && h.source === 'runtime') {
    return { state, known: false, fresh: false, reason: 'unverified', health: h }
  }
  const fresh = at > 0 && !future(at, now) && now - at <= ttl
  if (state === 'ok') {
    if (!fresh) return { state, known: true, fresh: false, reason: 'unverified', health: h }
    return { state, known: true, fresh: true, reason: 'ok', health: h }
  }
  return { state, known: true, fresh, reason: state === 'timeout' ? 'timeout' : state === 'throttled' ? 'throttled' : state === 'error' || state === 'invalid' ? state : state === 'unknown' ? 'unknown' : 'not-ok', health: h }
}

function deepBlocked(p, mid, now, ttl) {
  const d = obj(p?.deep?.[mid])
  if (!d) return { blocked: false, stale: false, known: true }
  if (d.ok === true) return { blocked: false, stale: false, known: true }
  if (d.ok !== false) return { blocked: false, stale: false, known: false }
  const at = Number(d.checkedAt) || 0
  if (!at || future(at, now) || now - at > ttl) return { blocked: false, stale: true, known: true }
  const message = String(d.message ?? '')
  if (isTimeoutText(message)) return { blocked: false, stale: false, transient: true, known: true }
  const kind = classify(message)
  if (kind === 'unknown') return { blocked: false, stale: false, transient: true, known: true }
  return { blocked: isConfirmedFailure(kind), stale: false, transient: !isConfirmedFailure(kind), known: true }
}

function catalogFacts(state, pid, mid, now, ttl) {
  const c = obj(state?.catalogs?.[pid])
  if (!c || !Array.isArray(c.models)) return { known: false, contains: false, fresh: false, at: 0 }
  const at = Number(c.at) || 0
  const fresh = at > 0 && !future(at, now) && now - at <= ttl
  return { known: true, contains: c.models.some((m) => m && m.id === mid), fresh, at }
}

function isMember(pool, key) {
  return Array.isArray(pool?.models) && pool.models.includes(key)
}

/**
 * Pure decision for one model in one scope.  All facts are explicit; missing
 * evidence is never promoted to availability.
 */
export function decide(state, providerId, modelId, options = {}) {
  if (typeof providerId !== 'string' || !providerId || typeof modelId !== 'string' || !modelId) {
    return { key: '', usable: false, available: false, enabled: false, reason: 'invalid-key', disabledMessage: '模型标识无效' }
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const ttl = Number(options.healthTtlMs) > 0 ? Number(options.healthTtlMs) : HEALTH_TTL_MS
  const catalogTtl = Number(options.catalogTtlMs) > 0 ? Number(options.catalogTtlMs) : CATALOG_TTL_MS
  const deepTtl = Number(options.deepTtlMs) > 0 ? Number(options.deepTtlMs) : DEEP_TTL_MS
  const key = providerId + '/' + modelId
  const p = obj(state?.providers?.[providerId])
  const raw = rawFacts(p, modelId, now, ttl)
  let provider
  try {
    provider = typeof options.providerFacts === 'function' ? options.providerFacts(providerId) : undefined
  } catch { provider = undefined }
  const providerKnown = obj(provider)?.known === true
    && typeof provider.present === 'boolean' && typeof provider.disabled === 'boolean'
  const gate = gateOf(p?.gates?.[modelId])
  const globalDisabled = gate.manual || gate.auto
  const globalDisabledBy = globalDisabled ? (gate.manual ? 'manual' : 'auto') : ''
  const poolName = typeof options.poolName === 'string' && options.poolName ? options.poolName : SESSION_POOL
  const named = poolName !== SESSION_POOL
  const pool = named ? obj(state?.pools?.[poolName]) : undefined
  const member = !named || isMember(pool, key)
  const localGate = named && member ? gateOf(pool?.memberStates?.[key]) : { manual: false, auto: false }
  const localDisabled = localGate.manual || localGate.auto
  const localDisabledBy = localDisabled ? (localGate.manual ? 'manual' : 'auto') : ''
  const catalog = catalogFacts(state, providerId, modelId, now, catalogTtl)
  const deep = deepBlocked(p, modelId, now, deepTtl)
  const localReason = localDisabled ? (localGate.manual ? String(localGate.reason ?? '') : String(localGate.autoReason ?? '')) : ''
  const decision = dispatchDecision({
    health: raw.health, fresh: raw.known && raw.fresh,
    providerKnown,
    providerPresent: providerKnown ? provider.present : undefined,
    providerDisabled: providerKnown ? provider.disabled : undefined,
    catalogFresh: catalog.fresh, inCatalog: catalog.contains,
    deepBlocked: deep.blocked, deepMessage: String(obj(p?.deep?.[modelId])?.message ?? ''),
    globalDisabled, globalDisabledBy,
    inPool: member, localDisabled, localDisabledBy, localReason,
    skipLocal: options.skipLocal === true,
  })
  const base = {
    key, providerId, modelId,
    rawState: raw.state, checkedAt: Number(raw.health?.checkedAt) || 0,
    latencyMs: Number(raw.health?.latencyMs) || null,
    message: String(raw.health?.message ?? '').slice(0, 160),
    providerPresent: provider?.present === true,
    providerDisabled: provider?.disabled === true,
    globalDisabled, globalDisabledBy,
    localDisabled, localDisabledBy,
    inPool: member,
    poolName,
    poolMissing: named && !pool,
    catalogKnown: catalog.fresh && catalog.known,
    deepBlocked: deep.blocked,
    localReason,
    disabledMessage: decision.disabledMessage,
    providerKnown,
  }
  // A missing named pool is not a pool with no restrictions.
  if (named && !pool) {
    return { ...base, usable: false, available: false, enabled: !globalDisabled, reason: 'pool-missing', disabledMessage: '指定的模型池不存在' }
  }
  return {
    ...base, usable: decision.usable === true, available: decision.available === true,
    enabled: !globalDisabled && !localDisabled,
    reason: decision.usable === true ? 'ok' : decision.reason,
    disabledMessage: decision.usable === true ? '' : decision.disabledMessage,
  }
}

function knownModels(state) {
  const keys = new Set()
  for (const [pid, p] of Object.entries(obj(state?.providers) ?? {})) {
    if (!obj(p)) continue
    for (const mid of Object.keys(obj(p.models) ?? {})) if (typeof mid === 'string' && mid) keys.add(pid + '/' + mid)
  }
  for (const [pid, c] of Object.entries(obj(state?.catalogs) ?? {})) {
    if (!obj(c) || !Array.isArray(c.models)) continue
    for (const m of c.models) if (m && typeof m.id === 'string' && m.id) keys.add(pid + '/' + m.id)
  }
  for (const pool of Object.values(obj(state?.pools) ?? {})) {
    for (const key of Array.isArray(pool?.models) ? pool.models : []) if (split(key)) keys.add(key)
  }
  return [...keys]
}

function rankFor(options, pid, mid) {
  try {
    const r = typeof options.rankOf === 'function' ? options.rankOf(pid, mid) : undefined
    return { score: r?.score ?? null, tier: r?.tier ?? 'unknown', rank: Number(r?.rank) || 0 }
  } catch { return { score: null, tier: 'unknown', rank: 0 } }
}

function makeRow(state, pid, mid, options, poolName) {
  const d = decide(state, pid, mid, { ...options, poolName })
  const rank = rankFor(options, pid, mid)
  const local = d.localDisabledBy
  const by = d.globalDisabledBy || local
  const reason = d.usable ? '' : d.reason
  return {
    key: d.key, provider: pid, model: mid,
    state: d.rawState, rawState: d.rawState,
    score: rank.score, tier: rank.tier, rank: rank.rank,
    latencyMs: d.latencyMs, checkedAt: d.checkedAt, message: d.message,
    inPool: d.inPool,
    enabled: d.enabled,
    disabled: !d.enabled,
    disabledBy: by,
    disabledReason: !d.enabled ? (d.globalDisabled ? d.globalDisabledBy : 'paused-' + by) : '',
    disabledAt: !d.enabled ? Number(d.globalDisabled ? gateOf(state?.providers?.[pid]?.gates?.[mid]).at : gateOf(state?.pools?.[poolName]?.memberStates?.[d.key]).at) || 0 : 0,
    globalDisabled: d.globalDisabled,
    globalDisabledBy: d.globalDisabledBy,
    localDisabled: d.localDisabled,
    localDisabledBy: local,
    localReason: d.localReason,
    usable: d.usable,
    available: d.available,
    reason,
    disabledMessage: d.disabledMessage,
    rawState: d.rawState,
  }
}

/**
 * Authoritative rows and counts for a pool.  Default rows are all known models;
 * named rows are retained members only.  candidates additionally exposes known
 * models for explicit add and carries the same strict facts.
 */
export function rowsFor(state, options = {}) {
  const poolName = typeof options.poolName === 'string' && options.poolName ? options.poolName : SESSION_POOL
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const opts = { ...options, now }
  const named = poolName !== SESSION_POOL
  const pool = named ? obj(state?.pools?.[poolName]) : undefined
  const all = knownModels(state)
  const rows = []
  if (named) {
    if (pool) for (const key of pool.models) {
      const parts = split(key)
      if (parts) rows.push(makeRow(state, parts.providerId, parts.modelId, opts, poolName))
    }
  } else {
    for (const key of all) {
      const parts = split(key)
      if (parts) rows.push(makeRow(state, parts.providerId, parts.modelId, opts, poolName))
    }
  }
  rows.sort((a, b) => (Number(b.usable) - Number(a.usable)) || (b.rank - a.rank) || ((a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)) || a.key.localeCompare(b.key))
  const candidates = all.map((key) => {
    const parts = split(key)
    if (!parts) return undefined
    const isMemberNow = named ? Boolean(pool?.models?.includes(key)) : true
    // A non-member is not being dispatched from this pool yet: evaluate every
    // global prerequisite strictly but do not fail it for lacking membership.
    // Retaining a genuinely new member starts without a local pause; existing
    // members still carry their local manual/auto gates.
    const row = makeRow(state, parts.providerId, parts.modelId,
      isMemberNow ? opts : { ...opts, skipLocal: true }, poolName)
    return { ...row, inPool: isMemberNow }
  }).filter(Boolean).sort((a, b) => (Number(b.usable) - Number(a.usable)) || (b.rank - a.rank) || a.key.localeCompare(b.key))
  const count = rows.length
  const enabledCount = rows.filter((r) => r.enabled).length
  const availableCount = rows.filter((r) => r.available === true && r.enabled === true).length
  const disabledRows = rows.filter((r) => !r.enabled)
  const manualDisabledCount = disabledRows.filter((r) => r.globalDisabledBy === 'manual' || (!r.globalDisabled && r.localDisabledBy === 'manual')).length
  const autoDisabledCount = disabledRows.filter((r) => r.globalDisabledBy === 'auto' || (!r.globalDisabled && r.localDisabledBy === 'auto')).length
  const counts = {
    memberCount: count, totalCount: count, enabledCount, availableCount,
    disabledCount: count - enabledCount, manualDisabledCount, autoDisabledCount, rowsCount: count,
  }
  return { poolName, rows, candidates, counts, authoritative: true, updatedAt: Number(pool?.updatedAt) || 0 }
}

export function createHealthEngine(deps = {}) {
  const {
    getState, setState, persist, now = () => Date.now(), probe, probeDeep,
    healthTtlMs = HEALTH_TTL_MS, catalogTtlMs = CATALOG_TTL_MS, deepTtlMs = DEEP_TTL_MS,
    providerFacts, rankOf,
  } = deps
  if (typeof getState !== 'function' || typeof setState !== 'function') throw new TypeError('getState and setState are required')
  if (typeof persist !== 'function') throw new TypeError('persist is required')
  let queue = Promise.resolve()
  const realFailures = new Map()
  const REAL_FAIL_WINDOW_MS = 10 * 60_000
  let closing = false

  function actualState() {
    const state = getState()
    if (!obj(state)) throw new TypeError('state unavailable')
    return state
  }

  function enqueue(task) {
    const run = queue.then(task, task)
    queue = run.then(() => undefined, () => undefined)
    return run
  }

  function optionsFor(state, extra = {}) {
    return {
      now: now(), healthTtlMs, catalogTtlMs, deepTtlMs,
      providerFacts: typeof providerFacts === 'function' ? providerFacts : undefined,
      rankOf, ...extra,
    }
  }

  async function transact(mutator, { persistChanges = true } = {}) {
    if (closing) throw new Error('engine disposed')
    return enqueue(async () => {
      const base = actualState()
      const draft = clone(base)
      normalizeEngineState(draft, now())
      const result = (await mutator(draft)) ?? {}
      if (result.changed === false || !persistChanges) return { ...result, committed: false }
      try {
        await persist(draft)
      } catch (error) {
        // A failed write never becomes committed state. The caller sees the
        // outcome as uncommitted and the in-memory state stays at the last
        // good snapshot, so health facts never advance on an unconfirmed save.
        return { ...result, committed: false, persisted: false, persistError: String(error?.message ?? error) }
      }
      setState(draft)
      return { ...result, committed: true, persisted: true }
    })
  }

  function inspect(providerId, modelId, options = {}) {
    const state = actualState()
    return decide(state, providerId, modelId, optionsFor(state, options))
  }

  function rows(poolName = SESSION_POOL, extra = {}) {
    const state = actualState()
    return rowsFor(state, optionsFor(state, { poolName, ...extra }))
  }

  function keyedGates(p, keys) {
    const out = []
    for (const parts of keys) {
      p.gates ??= {}
      const gate = gateOf(p.gates[parts.modelId])
      p.gates[parts.modelId] = gate
      out.push([parts, gate])
    }
    return out
  }

  function applyObservation(draft, item, at) {
    const parts = split(item?.key ?? ((item?.providerId && item?.modelId) ? item.providerId + '/' + item.modelId : ''))
    if (!parts) return { ok: false, key: String(item?.key ?? ''), reason: 'invalid-key' }
    const health = obj(item.health)
    if (!health) return { ok: false, key: parts.key, reason: 'missing-health' }
    const checkedAt = Number(health.checkedAt) || 0
    const age = at - checkedAt
    // Only a freshly timestamped observation may change automatic state.
    if (!checkedAt || age < -CLOCK_SKEW_MS || age > healthTtlMs) return { ok: false, key: parts.key, reason: 'stale-observation' }
    const rawState = typeof health.state === 'string' ? health.state : 'unknown'
    const { providerId, modelId, key } = parts
    draft.providers ??= {}
    const p = draft.providers[providerId] ??= { models: {}, gates: {}, disabled: [], manual: [] }
    p.models ??= {}
    const prev = obj(p.models[modelId])
    if (rawState === 'unknown') {
      // Infrastructure uncertainty never erases the last confirmed result.
      return { ok: true, key, rawState, recorded: false, changed: false, reason: 'unknown' }
    }
    const record = { ...health, state: rawState, checkedAt, source: health.source === 'runtime' ? 'runtime' : 'probe' }
    p.models[modelId] = record
    const gate = gateOf(p.gates[modelId])
    p.gates[modelId] = gate
    if (rawState === 'ok') {
      gate.auto = false
      gate.autoReason = ''
      gate.autoAt = at
    } else if (isConfirmedFailure(rawState)) {
      if (!gate.auto) { gate.autoAt = at }
      gate.auto = true
      gate.autoReason = String(health.message ?? '').slice(0, 80) || (rawState === 'invalid' ? '模型无效' : '实测失败')
    }
    syncProvider(p)
    for (const pool of Object.values(draft.pools ?? {})) {
      if (pool.name === SESSION_POOL || !isMember(pool, key)) continue
      const entry = gateOf(pool.memberStates?.[key])
      if (!entry.manual && !entry.auto && !entry.disabled) continue
      if (rawState === 'ok') {
        entry.auto = false
        entry.autoReason = ''
        entry.autoAt = at
      } else if (isConfirmedFailure(rawState)) {
        if (!entry.auto) entry.autoAt = at
        entry.auto = true
        entry.autoReason = String(health.message ?? '').slice(0, 80) || (rawState === 'invalid' ? '模型无效' : '实测失败')
      }
      if (entry.manual || entry.auto) pool.memberStates[key] = publicGate(entry)
      else delete pool.memberStates[key]
    }
    return { ok: true, key, rawState, recorded: true, changed: true, previous: prev?.state ?? 'unknown', checkedAt }
  }

  async function observeBatch(items, extra = {}) {
    const at = now()
    return transact((draft) => {
      const results = []
      for (const item of Array.isArray(items) ? items : []) results.push(applyObservation(draft, item, at))
      return { changed: results.some((r) => r.changed), results }
    }, { persistChanges: !extra.skipPersist })
  }

  async function observe(providerId, modelId, health) {
    return observeBatch([{ providerId, modelId, health }])
  }

  async function freshProbe(providerId, modelId, { deep = false } = {}) {
    if (typeof probe !== 'function') return { ok: false, pending: true, reason: 'probe-unavailable' }
    let health
    try { health = await probe(providerId, modelId) } catch (error) {
      return { ok: false, pending: true, reason: 'probe-error', message: String(error?.message ?? error) }
    }
    if (!obj(health)) return { ok: false, pending: true, reason: 'probe-no-result' }
    let deepResult
    if (deep && health.state === 'ok' && typeof probeDeep === 'function') {
      try { deepResult = await probeDeep(providerId, modelId) } catch (error) {
        deepResult = { ok: false, message: String(error?.message ?? error), checkedAt: now() }
      }
      // A deep failure is evidence for the strict deep gate, never a substitute
      // for the raw probe result.
      await transact((draft) => {
        const p = draft.providers?.[providerId]
        if (!p || !obj(deepResult)) return { changed: false }
        p.deep ??= {}
        p.deep[modelId] = { ...deepResult }
        return { changed: true }
      })
    }
    const observation = await observe(providerId, modelId, health)
    const result = observation.results?.[0]
    return { ok: observation.committed === true && result?.recorded === true && health.state === 'ok', verified: health.state === 'ok' && observation.committed === true, state: health.state, health, observation, deep: deepResult }
  }

  async function probeMany(keys) {
    const { valid, invalid } = validKeys(keys)
    const results = await Promise.all(valid.map(async (parts) => {
      const result = await freshProbe(parts.providerId, parts.modelId)
      return { ...parts, ...result }
    }))
    return { results, invalid }
  }

  function summaryOf(probed) {
    const results = probed.results
    const verified = results.filter((r) => r.verified === true)
    const failed = results.filter((r) => r.ok === false && r.pending !== true && (r.state === 'error' || r.state === 'invalid'))
    const pending = results.filter((r) => r.pending === true || (!r.verified && !failed.includes(r)))
    return { verified: verified.map((r) => r.key), failed: failed.map((r) => r.key), pending: pending.map((r) => r.key), retried: results.map((r) => r.key), invalid: probed.invalid }
  }

  async function setGlobal(keys, enabled, { probeOnEnable = true } = {}) {
    const { valid, invalid } = validKeys(keys)
    if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled must be boolean', applied: [], invalid }
    if (!enabled) {
      const out = await transact((draft) => {
        const at = now()
        const applied = []
        const groups = new Map()
        for (const parts of valid) {
          const p = draft.providers?.[parts.providerId]
          if (!p || !obj(p.models?.[parts.modelId])) continue
          const gate = gateOf(p.gates[parts.modelId])
          gate.manual = true; gate.manualOn = false; gate.reason = 'user'; gate.at = at
          p.gates[parts.modelId] = gate
          syncProvider(p)
          applied.push(parts.key)
        }
        return { changed: applied.length > 0, applied }
      })
      return { ok: true, enabled: false, ...out, invalid, verified: [], failed: [], pending: [], retried: [] }
    }
    // Record the user's preference first, but a manual pause is only released
    // after a new observation.  Automatic gates are released only by the engine.
    const pref = await transact((draft) => {
      let changed = false
      for (const parts of valid) {
        const p = draft.providers?.[parts.providerId]
        if (!p || !obj(p.models?.[parts.modelId])) continue
        const gate = gateOf(p.gates[parts.modelId])
        if (!gate.manualOn) { gate.manualOn = true; changed = true }
        p.gates[parts.modelId] = gate
        syncProvider(p)
      }
      return { changed }
    })
    let probed = { results: [], invalid: [] }
    if (probeOnEnable && typeof probe === 'function') probed = await probeMany(valid.map((p) => p.key))
    const verified = new Set(summaryOf(probed).verified)
    const cleared = await transact((draft) => {
      const applied = []
      for (const parts of valid) {
        if (!verified.has(parts.key)) continue
        const p = draft.providers?.[parts.providerId]
        if (!p || !obj(p.models?.[parts.modelId])) continue
        const gate = gateOf(p.gates[parts.modelId])
        if (!gate.manual) continue
        gate.manual = false; gate.reason = ''; gate.at = now()
        p.gates[parts.modelId] = gate
        syncProvider(p)
        applied.push(parts.key)
      }
      return { changed: applied.length > 0, applied }
    })
    const s = summaryOf(probed)
    return { ok: true, enabled: true, committed: pref.committed || cleared.committed, applied: cleared.applied ?? [], ...s, invalid, prefPersisted: pref.committed }
  }

  function localPool(draft, name) {
    return name === SESSION_POOL ? undefined : obj(draft.pools?.[name])
  }

  async function add(name, keys, { why = '' } = {}) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    if (name === SESSION_POOL) return { ok: false, error: 'default pool has no membership list' }
    const { valid, invalid } = validKeys(keys)
    const out = await transact((draft) => {
      let pool = obj(draft.pools[name])
      const created = !pool
      if (!pool) {
        pool = normalizePools({ pools: { ...draft.pools, [name]: { name } } }).pools[name]
        draft.pools[name] = pool
      }
      const before = new Set(pool.models)
      restoreToPool(pool, valid.map((p) => p.key), now())
      if (created) pool.updatedAt = now()
      const added = pool.models.filter((k) => !before.has(k))
      const already = pool.models.filter((k) => before.has(k))
      if (added.length > 0 && why) {
        // restoreToPool already records membership; why is audit only in the response.
      }
      return { changed: created || added.length > 0, poolName: name, added, already, invalid, requested: valid.map((p) => p.key) }
    })
    return { ok: true, ...out }
  }

  async function remove(name, keys, { why = 'user' } = {}) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    if (name === SESSION_POOL) return { ok: false, error: 'default pool has no membership list' }
    const { valid, invalid } = validKeys(keys)
    const out = await transact((draft) => {
      const pool = localPool(draft, name)
      if (!pool) return { changed: false, removed: [], invalid, requested: valid.map((p) => p.key), missingPool: true }
      const before = new Set(pool.models)
      removeFromPool(pool, valid.map((p) => p.key), why, now())
      const removed = [...before].filter((k) => !pool.models.includes(k))
      return { changed: removed.length > 0, poolName: name, removed, invalid, requested: valid.map((p) => p.key) }
    })
    return { ok: true, ...out }
  }

  async function pause(name, keys) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    if (name === SESSION_POOL) return setGlobal(keys, false)
    const { valid, invalid } = validKeys(keys)
    const out = await transact((draft) => {
      const pool = localPool(draft, name)
      if (!pool) return { changed: false, paused: [], invalid, requested: valid.map((p) => p.key), missingPool: true }
      const paused = []
      const at = now()
      for (const parts of valid) {
        if (!isMember(pool, parts.key)) continue
        const entry = gateOf(pool.memberStates[parts.key])
        if (entry.manual) continue
        entry.manual = true; entry.reason = 'user'; entry.at = at
        pool.memberStates[parts.key] = { disabled: true, ...entry, by: 'manual' }
        paused.push(parts.key)
      }
      if (paused.length > 0) pool.updatedAt = at
      return { changed: paused.length > 0, poolName: name, paused, invalid, requested: valid.map((p) => p.key) }
    })
    return { ok: true, ...out }
  }

  async function clearLocalAuto(name, keys, verified) {
    const { valid, invalid } = validKeys(keys)
    const allow = new Set(Array.isArray(verified) ? verified : [])
    const out = await transact((draft) => {
      const pool = localPool(draft, name)
      if (!pool) return { changed: false, cleared: [], invalid, missingPool: true }
      const cleared = []
      for (const parts of valid) {
        if (!allow.has(parts.key) || !isMember(pool, parts.key)) continue
        const entry = gateOf(pool.memberStates[parts.key])
        if (!entry.auto) continue
        entry.auto = false; entry.autoReason = ''
        if (entry.manual) pool.memberStates[parts.key] = { disabled: true, ...entry, by: 'manual' }
        else delete pool.memberStates[parts.key]
        cleared.push(parts.key)
      }
      if (cleared.length > 0) pool.updatedAt = now()
      return { changed: cleared.length > 0, poolName: name, cleared, invalid }
    })
    return { ok: true, ...out }
  }

  async function clearLocalManual(name, keys, verified) {
    const { valid, invalid } = validKeys(keys)
    const allow = new Set(Array.isArray(verified) ? verified : [])
    const out = await transact((draft) => {
      const pool = localPool(draft, name)
      if (!pool) return { changed: false, cleared: [], invalid, missingPool: true }
      const cleared = []
      for (const parts of valid) {
        if (!allow.has(parts.key) || !isMember(pool, parts.key)) continue
        const entry = gateOf(pool.memberStates[parts.key])
        if (!entry.manual) continue
        entry.manual = false; entry.reason = ''
        if (entry.auto) pool.memberStates[parts.key] = { disabled: true, ...entry, by: 'auto', at: entry.autoAt }
        else delete pool.memberStates[parts.key]
        cleared.push(parts.key)
      }
      if (cleared.length > 0) pool.updatedAt = now()
      return { changed: cleared.length > 0, poolName: name, cleared, invalid }
    })
    return { ok: true, ...out }
  }

  async function retry(name, keys) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    const { valid, invalid } = validKeys(keys)
    const requested = valid.map((p) => p.key)
    const probed = await probeMany(requested)
    const s = summaryOf(probed)
    if (name === SESSION_POOL) {
      return { ok: true, poolName: name, ...s, invalid, requested, retriedCount: probed.results.length, verified: s.verified.length, failed: s.failed.length, pending: s.pending.length, retried: s.retried.length }
    }
    const cleared = await clearLocalAuto(name, requested, s.verified)
    return { ok: true, poolName: name, ...s, invalid, requested, cleared: cleared.cleared ?? [], verifiedCount: s.verified.length, failedCount: s.failed.length, pendingCount: s.pending.length, retriedCount: s.retried.length }
  }

  async function resume(name, keys) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    if (name === SESSION_POOL) return setGlobal(keys, true)
    const { valid, invalid } = validKeys(keys)
    const requested = valid.map((p) => p.key)
    // Only keys currently manually paused locally need a network proof.
    const state = actualState()
    const pool = obj(state.pools?.[name])
    const candidates = requested.filter((key) => gateOf(pool?.memberStates?.[key]).manual === true)
    const probed = await probeMany(candidates)
    const s = summaryOf(probed)
    const cleared = await clearLocalManual(name, candidates, s.verified)
    return { ok: true, poolName: name, ...s, invalid, requested, cleared: cleared.cleared ?? [], verifiedCount: s.verified.length, failedCount: s.failed.length, pendingCount: s.pending.length, retriedCount: s.retried.length }
  }

  async function setMembershipLegacy(name, keys, mode = 'add', options = {}) {
    return mode === 'remove' ? remove(name, keys, options) : add(name, keys, options)
  }

  async function runtimeFailure(route, text) {
    if (!route?.provider || !route?.model) return { ok: false, recorded: false, reason: 'invalid-route' }
    const key = route.provider + '\0' + route.model
    const at = now()
    const previous = realFailures.get(key)
    const count = previous && at - previous.at < REAL_FAIL_WINDOW_MS ? previous.count + 1 : 1
    realFailures.set(key, { count, at })
    if (count < 2) return { ok: true, recorded: false, pending: true, count, key: route.provider + '/' + route.model }
    // Consume the strike pair only after a successful observation transaction.
    const health = { state: 'invalid', message: String(text ?? '').slice(0, 200) || '真实调用连续失败', checkedAt: at, source: 'runtime', latencyMs: undefined }
    const out = await observe(route.provider, route.model, health)
    if (out.committed) realFailures.delete(key)
    return { ok: out.committed === true, recorded: out.committed === true && out.results?.[0]?.recorded === true, count, key: route.provider + '/' + route.model, observation: out }
  }

  async function recordSuccess(route, latencyMs) {
    const parts = split((route?.provider && route?.model) ? route.provider + '/' + route.model : '')
    if (!parts) return { ok: false, recorded: false, error: 'invalid route' }
    const out = await transact((draft) => {
      const p = draft.providers?.[parts.providerId]
      // Runtime success is latency evidence only. It neither creates a health
      // record nor turns a paused/unprobed model into an available one.
      if (!p || !obj(p.models?.[parts.modelId])) return { changed: false, recorded: false }
      const prev = p.models[parts.modelId]
      const ms = Number(latencyMs) > 0 ? Math.round(Number(latencyMs)) : prev.latencyMs
      p.models[parts.modelId] = { ...prev, latencyMs: ms }
      return { changed: true, recorded: true }
    })
    return { ok: out.committed === true, recorded: out.recorded === true && out.committed === true, key: parts.key }
  }

  async function setPoolFlags(name, patch = {}) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    return transact((draft) => {
      let pool = obj(draft.pools[name])
      const created = !pool
      if (!pool) {
        pool = normalizePools({ pools: { ...draft.pools, [name]: { name } } }).pools[name]
        draft.pools[name] = pool
      }
      const changedFields = []
      for (const key of ['autoMode', 'enforce', 'restrictWhenEmpty']) {
        if (typeof patch[key] === 'boolean' && pool[key] !== patch[key]) { pool[key] = patch[key]; changedFields.push(key) }
      }
      if (typeof patch.tierLock === 'string' && ['prefer', 'off'].includes(patch.tierLock) && pool.tierLock !== patch.tierLock) { pool.tierLock = patch.tierLock; changedFields.push('tierLock') }
      if (typeof patch.label === 'string' && pool.label !== patch.label.slice(0, 40)) { pool.label = patch.label.slice(0, 40); changedFields.push('label') }
      if (typeof patch.workspace === 'string' && pool.workspace !== patch.workspace.slice(0, 400)) { pool.workspace = patch.workspace.slice(0, 400); changedFields.push('workspace') }
      if (created) pool.updatedAt = now()
      else if (changedFields.length > 0) pool.updatedAt = now()
      return { changed: created || changedFields.length > 0, poolName: name, changedFields }
    })
  }

  async function setModelsLegacy(name, keys) {
    if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
    if (name === SESSION_POOL) return { ok: false, error: 'default pool has no membership list' }
    const { valid, invalid } = validKeys(keys)
    return transact((draft) => {
      let pool = obj(draft.pools[name])
      const created = !pool
      if (!pool) {
        pool = normalizePools({ pools: { ...draft.pools, [name]: { name } } }).pools[name]
        draft.pools[name] = pool
      }
      const next = valid.map((p) => p.key)
      const before = pool.models.join('\0')
      pool.models = next
      for (const key of Object.keys(pool.memberStates)) if (!next.includes(key)) delete pool.memberStates[key]
      const changed = created || before !== next.join('\0')
      if (changed) pool.updatedAt = now()
      return { changed, poolName: name, invalid }
    })
  }

  async function deletePool(name) {
    if (!isPoolName(name) || name === SESSION_POOL) return { ok: false, error: 'cannot delete this pool' }
    return transact((draft) => {
      if (!obj(draft.pools[name])) return { ok: false, changed: false, error: 'pool not found' }
      delete draft.pools[name]
      return { ok: true, changed: true, poolName: name }
    })
  }

  function dispose() { closing = true }

  return {
    inspect, rows, observe, observeBatch, freshProbe, probeMany,
    setGlobal, add, remove, pause, retry, resume,
    setMembershipLegacy, setPoolFlags, setModelsLegacy, deletePool,
    clearLocalAuto, clearLocalManual, runtimeFailure, recordSuccess, dispose,
    optionsFor,
  }
}

export { isTimeoutText }

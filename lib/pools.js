/**
 * Pools — named, user-curated model sets that constrain automatic switching.
 *
 * Design goals
 * ------------
 * 1. **No third-party coupling.** There is exactly one built-in pool: `session`,
 *    the default, which means "every available model" and carries no membership
 *    list of its own (models are switched on/off individually). Every other pool
 *    is user data: a name plus a list of `provider/model` keys. A session is bound
 *    to a pool by (a) explicit session id, (b) a cwd-prefix rule, or (c) the
 *    default pool.
 * 2. **Explicit emptiness.** An empty pool can mean two very different things:
 *    "no restriction" or "nothing allowed". `restrictWhenEmpty` makes that choice
 *    per pool, because silently falling back to the whole catalog is how a
 *    dedicated pool stops being dedicated.
 * 3. **Pure.** Everything here is a function of plain data so it can be unit
 *    tested without booting DSH.
 */

export const PET_POOL = 'pet'
export const SESSION_POOL = 'session'
// The default anchor is the only name that cannot be deleted or renamed away.
// `pet` is kept as an export for backwards-compatible call sites only; it is no
// longer a pool and is dropped when the state file is loaded.
export const RESERVED_POOLS = Object.freeze([SESSION_POOL])

// Pool names are user-facing, so they accept any Unicode letter: a Chinese name like
// 「写作池」 is as valid as `team-a_1.2`. What we still forbid is anything that would make
// the name ambiguous in a URL, a JSON key or a log line — separators, punctuation, emoji,
// whitespace, control characters — plus a leading dot/dash, which would read as a path or
// a flag. Length is 1–32 code points (not UTF-16 units, so a name of 32 CJK chars is fine).
const POOL_NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u

export function isPoolName(value) {
  return typeof value === 'string' && POOL_NAME.test(value)
}

export function normalizePath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

export function poolKey(providerId, modelId) {
  return `${providerId}/${modelId}`
}

/** Split a pool key. Returns undefined for malformed input rather than guessing. */
export function splitPoolKey(key) {
  const text = String(key ?? '')
  const cut = text.indexOf('/')
  if (cut <= 0 || cut === text.length - 1) return undefined
  return { providerId: text.slice(0, cut), modelId: text.slice(cut + 1), key: text }
}

function uniqueKeys(list) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(list) ? list : []) {
    const key = typeof item === 'string' ? item.trim() : ''
    if (!key || seen.has(key) || !splitPoolKey(key)) continue
    seen.add(key)
    out.push(key)
  }
  return out
}

/**
 * Normalise one pool. Unknown fields are preserved so forward-compatible config
 * written by a newer version is not silently dropped.
 *
 * Every pool starts as a *preference* pool: empty means "no restriction", and it
 * never overrides a manual model choice. The three flags (`autoMode`, `enforce`,
 * `restrictWhenEmpty`) are what turn it into a dedicated/managed pool, and they
 * are set by the user — never inferred from the pool name.
 */
export function normalizePool(name, raw = {}) {
  const pool = raw && typeof raw === 'object' ? { ...raw } : {}
  pool.name = name
  pool.models = uniqueKeys(pool.models)
  // Membership and availability are separate. `models` is the user's retained
  // list; an unavailable member is switched off here, never deleted from it.
  // Entries absent from this map are enabled. Manual switches are sticky.
  const states = {}
  const rawStates = raw && typeof raw === 'object' && raw.memberStates && typeof raw.memberStates === 'object' ? raw.memberStates : {}
  for (const key of pool.models) {
    const entry = rawStates[key]
    if (!entry || typeof entry !== 'object' || entry.disabled !== true) continue
    // Manual and automatic pauses are independent facts. Older records only
    // carried `by`; migrate that shape without turning an automatic pause into
    // a manual one (or dropping the manual gate when both apply).
    const legacy = entry.by === 'manual' || entry.by === 'auto'
    const manual = entry.manual === true || (entry.manual === undefined && legacy && entry.by === 'manual')
    const auto = entry.auto === true || (entry.auto === undefined && legacy && entry.by === 'auto')
    if (!manual && !auto) continue
    states[key] = {
      disabled: true,
      by: manual ? 'manual' : 'auto',
      manual,
      auto,
      reason: String(entry.reason ?? '').slice(0, 80),
      at: Number(entry.at) || 0,
      autoReason: String(entry.autoReason ?? entry.reason ?? '').slice(0, 80),
      autoAt: Number(entry.autoAt ?? entry.at) || 0,
    }
  }
  pool.memberStates = states
  pool.updatedAt = Number(pool.updatedAt) || 0
  pool.removed = Array.isArray(pool.removed) ? pool.removed.filter((item) => item && item.key) : []
  pool.autoMode = pool.autoMode === true
  pool.tierLock = pool.tierLock ?? 'prefer'
  pool.restrictWhenEmpty = pool.restrictWhenEmpty === true
  pool.enforce = pool.enforce === true
  pool.order = Array.isArray(pool.order) ? pool.order.filter((key) => typeof key === 'string') : []
  pool.label = typeof pool.label === 'string' ? pool.label : name
  return pool
}

/**
 * Migrate/normalise the whole pool table in place-safe fashion.
 * Accepts legacy `state.pet` (the pre-0.2 single pool) and returns a plain object.
 */
export function normalizePools(state = {}) {
  const source = state?.pools && typeof state.pools === 'object' ? state.pools : {}
  const pools = {}
  for (const [name, raw] of Object.entries(source)) {
    if (!isPoolName(name)) continue
    // 0.3.2: 外部应用改用默认池（= 全部可用模型），`pet` 不再作为一个池存在。
    // 迁移是单向的：它原来的勾选是「全部可用」的子集，删掉不损失任何可选模型。
    if (name === PET_POOL) continue
    pools[name] = normalizePool(name, raw)
  }
  // Tombstoned names are kept in the state file as an audit trail; loading no
  // longer auto-creates anything except the default anchor.
  if (!pools[SESSION_POOL]) pools[SESSION_POOL] = normalizePool(SESSION_POOL, {})
  return pools
}

/** Explicit user deletion only. Health/probe/runtime paths must use autoDisableMembers. */
export function removeFromPool(pool, keys, why, now = Date.now()) {
  const drop = new Set(Array.isArray(keys) ? keys : [])
  if (drop.size === 0) return 0
  const before = pool.models.length
  const removed = []
  pool.models = pool.models.filter((key) => {
    if (!drop.has(key)) return true
    removed.push(key)
    return false
  })
  if (pool.models.length === before) return 0
  for (const key of removed) {
    if (pool.memberStates && typeof pool.memberStates === 'object') delete pool.memberStates[key]
  }
  pool.updatedAt = now
  const keep = (pool.removed ?? []).filter((item) => !drop.has(item.key))
  for (const key of removed) keep.push({ key, at: now, why: String(why ?? '').slice(0, 60) })
  pool.removed = keep.slice(-50)
  return removed.length
}

/** Explicitly add a member. New members start enabled; the next probe may auto-disable them. */
export function restoreToPool(pool, keys, now = Date.now()) {
  const back = []
  for (const key of uniqueKeys(keys)) {
    if (!pool.models.includes(key)) {
      pool.models.push(key)
      if (pool.memberStates && typeof pool.memberStates === 'object') delete pool.memberStates[key]
      back.push(key)
    }
  }
  if (back.length === 0) return []
  pool.updatedAt = now
  const set = new Set(back)
  pool.removed = (pool.removed ?? []).filter((item) => !set.has(item.key))
  return back
}

export function isMemberDisabled(pool, key) {
  return pool?.memberStates?.[key]?.disabled === true
}

/** Switch off retained members automatically. Manual-off members are never overwritten. */
export function autoDisableMembers(pool, keys, reason, now = Date.now()) {
  pool.memberStates ??= {}
  const changed = []
  for (const key of uniqueKeys(keys)) {
    if (!pool.models.includes(key)) continue
    const prev = pool.memberStates[key]
    if (prev?.disabled === true && (prev.manual === true || (prev.manual === undefined && prev.by === 'manual'))) continue
    const nextReason = String(reason ?? '').slice(0, 80)
    const wasAuto = prev?.disabled === true && (prev.auto === true || (prev.auto === undefined && prev.by === 'auto'))
    if (wasAuto) {
      const oldAutoReason = String(prev.autoReason ?? prev.reason ?? '').slice(0, 80)
      if (oldAutoReason !== nextReason) {
        pool.memberStates[key] = {
          ...prev, disabled: true, by: 'auto', manual: false, auto: true,
          autoReason: nextReason, autoAt: now, reason: nextReason, at: now,
        }
        pool.updatedAt = now
      }
      continue
    }
    const manual = prev?.disabled === true && prev.manual === true
    pool.memberStates[key] = {
      disabled: true, by: manual ? 'manual' : 'auto', manual, auto: true,
      reason: manual ? String(prev.reason ?? 'user').slice(0, 80) : nextReason,
      at: manual ? Number(prev.at) || now : now,
      autoReason: nextReason, autoAt: now,
    }
    changed.push(key)
  }
  if (changed.length > 0) pool.updatedAt = now
  return changed
}

/** Re-enable only members switched off by the engine, never manual disables. */
export function autoEnableMembers(pool, keys, now = Date.now()) {
  const restored = []
  for (const key of uniqueKeys(keys)) {
    const entry = pool.memberStates?.[key]
    const wasAuto = entry?.disabled === true && (entry.auto === true || (entry.auto === undefined && entry.by === 'auto'))
    if (wasAuto) {
      if (entry.manual === true || (entry.manual === undefined && entry.by === 'manual')) {
        pool.memberStates[key] = {
          disabled: true, by: 'manual', manual: true, auto: false,
          reason: String(entry.reason ?? 'user').slice(0, 80), at: Number(entry.at) || now,
          autoReason: '', autoAt: 0,
        }
      } else delete pool.memberStates[key]
      restored.push(key)
    }
  }
  if (restored.length > 0) pool.updatedAt = now
  return restored
}

export function manualDisableMembers(pool, keys, now = Date.now()) {
  pool.memberStates ??= {}
  const changed = []
  for (const key of uniqueKeys(keys)) {
    if (!pool.models.includes(key)) continue
    const prev = pool.memberStates[key]
    if (prev?.disabled === true && (prev.manual === true || (prev.manual === undefined && prev.by === 'manual'))) continue
    const auto = prev?.disabled === true && (prev.auto === true || (prev.auto === undefined && prev.by === 'auto'))
    pool.memberStates[key] = {
      disabled: true, by: 'manual', manual: true, auto,
      reason: 'user', at: now,
      autoReason: auto ? String(prev.autoReason ?? prev.reason ?? '').slice(0, 80) : '',
      autoAt: auto ? Number(prev.autoAt ?? prev.at) || 0 : 0,
    }
    changed.push(key)
  }
  if (changed.length > 0) pool.updatedAt = now
  return changed
}

/** Explicit re-enable. Callers must first verify the model is actually usable. */
export function manualEnableMembers(pool, keys, now = Date.now()) {
  const changed = []
  for (const key of uniqueKeys(keys)) {
    if (!pool.models.includes(key)) continue
    const entry = pool.memberStates?.[key]
    const wasManual = entry?.disabled === true && (entry.manual === true || (entry.manual === undefined && entry.by === 'manual'))
    if (!wasManual) continue
    const auto = entry.auto === true || (entry.auto === undefined && entry.by === 'auto')
    if (auto) {
      pool.memberStates[key] = {
        disabled: true, by: 'auto', manual: false, auto: true,
        reason: String(entry.autoReason ?? entry.reason ?? '').slice(0, 80), at: Number(entry.autoAt ?? entry.at) || now,
        autoReason: String(entry.autoReason ?? entry.reason ?? '').slice(0, 80), autoAt: Number(entry.autoAt ?? entry.at) || now,
      }
    } else delete pool.memberStates[key]
    changed.push(key)
  }
  if (changed.length > 0) pool.updatedAt = now
  return changed
}

function matchRule(rule, { sessionId, cwd, tag }) {
  if (!rule || typeof rule !== 'object') return 0
  if (rule.sessionId && rule.sessionId !== sessionId) return 0
  if (rule.tag && rule.tag !== tag) return 0
  if (rule.cwdPrefix) {
    const prefix = normalizePath(rule.cwdPrefix)
    if (!prefix || !cwd) return 0
    const value = normalizePath(cwd)
    if (value !== prefix && !value.startsWith(prefix + '/')) return 0
    // Longer prefixes are more specific and must win.
    return prefix.length + 1
  }
  if (rule.sessionId) return 1
  if (rule.tag) return 1
  return 0
}

/**
 * Resolve which pool (if any) governs a session.
 *
 * Precedence:
 *   explicit session binding  >  longest matching rule  >  workspace binding  >  default pool
 *
 * `keys === null` means "no restriction". `keys` is a Set otherwise — including an
 * empty Set when the pool is empty and `restrictWhenEmpty` is true.
 */
export function resolvePool(options = {}) {
  const { pools = {}, bindings = {}, rules = [], workspacePools = [], sessionId, cwd, defaultPool } = options

  const pickPool = (name, matchedBy) => {
    const pool = pools[name]
    if (!pool) return undefined
    const restricted = pool.models.length > 0 || pool.restrictWhenEmpty === true
    const enabledKeys = pool.models.filter((key) => !isMemberDisabled(pool, key))
    return {
      name,
      pool,
      matchedBy,
      restricted,
      keys: restricted ? new Set(enabledKeys) : null,
      autoMode: pool.autoMode === true,
      enforce: pool.enforce === true,
      tierLock: pool.tierLock ?? 'prefer',
      order: pool.order.slice(),
      empty: pool.models.length === 0,
      memberCount: pool.models.length,
      enabledCount: enabledKeys.length,
      allDisabled: pool.models.length > 0 && enabledKeys.length === 0,
    }
  }

  if (sessionId && typeof bindings[sessionId] === 'string') {
    const hit = pickPool(bindings[sessionId], 'binding')
    if (hit) return hit
  }

  let best
  for (const rule of Array.isArray(rules) ? rules : []) {
    const weight = matchRule(rule, { sessionId, cwd, tag: options.tag })
    if (weight <= 0) continue
    if (!pools[rule.pool]) continue
    if (!best || weight > best.weight) best = { weight, pool: rule.pool }
  }
  if (best) {
    const hit = pickPool(best.pool, 'rule')
    if (hit) return hit
  }

  // Generic workspace binding: a pool can own an exact working directory.
  // This is how a dedicated pool (a companion app, a project, a team) stays
  // dedicated without this plugin knowing anything about that other product.
  if (cwd) {
    const value = normalizePath(cwd)
    for (const item of Array.isArray(workspacePools) ? workspacePools : []) {
      if (!item?.pool || !item?.cwd) continue
      if (normalizePath(item.cwd) !== value) continue
      const hit = pickPool(item.pool, 'workspace')
      if (hit) return hit
    }
  }

  if (defaultPool) {
    const hit = pickPool(defaultPool, 'default')
    // A default pool that is empty and not restricting means "no restriction".
    if (hit) return hit
  }

  return {
    name: undefined,
    pool: undefined,
    matchedBy: 'none',
    restricted: false,
    keys: null,
    autoMode: false,
    enforce: false,
    tierLock: 'prefer',
    order: [],
    empty: true,
  }
}

/** Snapshot used by HTTP/UI. Keeps pool semantics out of the route handlers. */
export function poolView(pool, options = {}) {
  const healthOf = options.healthOf ?? (() => undefined)
  const rankOf = options.rankOf ?? (() => undefined)
  const usableOf = options.usableOf
  const rows = []
  for (const key of pool.models) {
    const parts = splitPoolKey(key)
    const health = parts ? healthOf(parts.providerId, parts.modelId) : undefined
    const rank = parts ? rankOf(parts.providerId, parts.modelId) : undefined
    const disabled = isMemberDisabled(pool, key)
    const state = pool.memberStates?.[key]
    rows.push({
      key,
      state: health?.state ?? 'unknown',
      score: rank?.score ?? null,
      tier: rank?.tier ?? 'unknown',
      rank: rank?.rank ?? 0,
      latencyMs: health?.latencyMs ?? null,
      checkedAt: health?.checkedAt ?? 0,
      message: String(health?.message ?? '').slice(0, 160),
      inPool: true,
      enabled: !disabled,
      disabled,
      disabledBy: state?.by ?? '',
      disabledReason: state?.reason ?? '',
      disabledAt: state?.at ?? 0,
      usable: typeof usableOf === 'function' ? !disabled && usableOf(parts.providerId, parts.modelId) === true : undefined,
    })
  }
  rows.sort((a, b) => (b.rank - a.rank) || ((a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)))
  const enabledRows = rows.filter((row) => row.enabled)
  const autoDisabled = rows.filter((row) => row.disabled && row.disabledBy === 'auto').length
  const manualDisabled = rows.filter((row) => row.disabled && row.disabledBy === 'manual').length
  const available = typeof usableOf === 'function' ? rows.filter((row) => row.usable === true).length : enabledRows.length
  return {
    name: pool.name,
    label: pool.label,
    models: pool.models.slice(),
    rows,
    count: pool.models.length,
    totalCount: pool.models.length,
    memberCount: pool.models.length,
    enabledCount: enabledRows.length,
    availableCount: available,
    disabledCount: autoDisabled + manualDisabled,
    autoDisabledCount: autoDisabled,
    manualDisabledCount: manualDisabled,
    autoMode: pool.autoMode === true,
    enforce: pool.enforce === true,
    tierLock: pool.tierLock ?? 'prefer',
    restrictWhenEmpty: pool.restrictWhenEmpty === true,
    order: pool.order.slice(),
    updatedAt: pool.updatedAt,
    removed: (pool.removed ?? []).slice(-10),
  }
}

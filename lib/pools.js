/**
 * Pools — named, user-curated model sets that constrain automatic switching.
 *
 * Design goals
 * ------------
 * 1. **No third-party coupling.** The original release had a single hard-wired
 *    "pet" pool that read another plugin's workspace file. Pools are now generic:
 *    a pool is a name plus a list of `provider/model` keys, and a session is bound
 *    to a pool by (a) explicit session id, (b) a cwd-prefix rule, or (c) the
 *    default pool. "pet" survives only as a *reserved pool name* so existing
 *    integrations keep working.
 * 2. **Explicit emptiness.** An empty pool can mean two very different things:
 *    "no restriction" or "nothing allowed". `restrictWhenEmpty` makes that choice
 *    per pool, because silently falling back to the whole catalog is how a
 *    dedicated pool stops being dedicated.
 * 3. **Pure.** Everything here is a function of plain data so it can be unit
 *    tested without booting DSH.
 */

export const PET_POOL = 'pet'
export const SESSION_POOL = 'session'
export const RESERVED_POOLS = Object.freeze([PET_POOL, SESSION_POOL])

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
 */
export function normalizePool(name, raw = {}) {
  const pool = raw && typeof raw === 'object' ? { ...raw } : {}
  const isPet = name === PET_POOL
  pool.name = name
  pool.models = uniqueKeys(pool.models)
  pool.updatedAt = Number(pool.updatedAt) || 0
  pool.removed = Array.isArray(pool.removed) ? pool.removed.filter((item) => item && item.key) : []
  pool.autoMode = pool.autoMode ?? isPet
  pool.tierLock = pool.tierLock ?? 'prefer'
  // A dedicated pool with nothing in it must not fall back to the whole catalog.
  pool.restrictWhenEmpty = pool.restrictWhenEmpty ?? isPet
  // `enforce` blocks *manual* out-of-pool requests too (it re-pins the next step).
  // Only a genuinely dedicated pool should do that; a preference pool must not
  // fight the user's own model choice.
  pool.enforce = pool.enforce ?? isPet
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
    pools[name] = normalizePool(name, raw)
  }
  // Legacy single-pool state.
  if (state?.pet && typeof state.pet === 'object') {
    const legacy = normalizePool(PET_POOL, state.pet)
    const existing = pools[PET_POOL]
    if (!existing || existing.models.length === 0) pools[PET_POOL] = legacy
  }
  if (!pools[PET_POOL]) pools[PET_POOL] = normalizePool(PET_POOL, {})
  if (!pools[SESSION_POOL]) pools[SESSION_POOL] = normalizePool(SESSION_POOL, {})
  return pools
}

/** Remove keys from a pool (used when a model is confirmed dead, not merely throttled). */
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
  pool.updatedAt = now
  const keep = (pool.removed ?? []).filter((item) => !drop.has(item.key))
  for (const key of removed) keep.push({ key, at: now, why: String(why ?? '').slice(0, 60) })
  pool.removed = keep.slice(-50)
  return removed.length
}

/** Add keys back to a pool (auto-recovery of a previously removed model). */
export function restoreToPool(pool, keys, now = Date.now()) {
  const back = []
  for (const key of uniqueKeys(keys)) {
    if (!pool.models.includes(key)) {
      pool.models.push(key)
      back.push(key)
    }
  }
  if (back.length === 0) return []
  pool.updatedAt = now
  const set = new Set(back)
  pool.removed = (pool.removed ?? []).filter((item) => !set.has(item.key))
  return back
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
 *   explicit session binding  >  longest matching rule  >  pet workspace  >  default pool
 *
 * `keys === null` means "no restriction". `keys` is a Set otherwise — including an
 * empty Set when the pool is empty and `restrictWhenEmpty` is true.
 */
export function resolvePool(options = {}) {
  const {
    pools = {},
    bindings = {},
    rules = [],
    workspacePools = [],
    sessionId,
    cwd,
    petWorkspace,
    defaultPool,
  } = options

  const pickPool = (name, matchedBy) => {
    const pool = pools[name]
    if (!pool) return undefined
    const restricted = pool.models.length > 0 || pool.restrictWhenEmpty === true
    return {
      name,
      pool,
      matchedBy,
      restricted,
      keys: restricted ? new Set(pool.models) : null,
      autoMode: pool.autoMode === true,
      enforce: pool.enforce === true,
      tierLock: pool.tierLock ?? 'prefer',
      order: pool.order.slice(),
      empty: pool.models.length === 0,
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

  const pet = normalizePath(petWorkspace)
  if (pet && cwd && normalizePath(cwd) === pet) {
    const hit = pickPool(PET_POOL, 'workspace')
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
  const rows = []
  for (const key of pool.models) {
    const parts = splitPoolKey(key)
    const health = parts ? healthOf(parts.providerId, parts.modelId) : undefined
    const rank = parts ? rankOf(parts.providerId, parts.modelId) : undefined
    rows.push({
      key,
      state: health?.state ?? 'unknown',
      score: rank?.score ?? null,
      tier: rank?.tier ?? 'unknown',
      rank: rank?.rank ?? 0,
      latencyMs: health?.latencyMs ?? null,
      checkedAt: health?.checkedAt ?? 0,
      message: String(health?.message ?? '').slice(0, 160),
    })
  }
  rows.sort((a, b) => (b.rank - a.rank) || ((a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)))
  return {
    name: pool.name,
    label: pool.label,
    models: pool.models.slice(),
    rows,
    count: pool.models.length,
    autoMode: pool.autoMode === true,
    enforce: pool.enforce === true,
    tierLock: pool.tierLock ?? 'prefer',
    restrictWhenEmpty: pool.restrictWhenEmpty === true,
    order: pool.order.slice(),
    updatedAt: pool.updatedAt,
    removed: (pool.removed ?? []).slice(-10),
  }
}

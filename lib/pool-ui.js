/**
 * Pure presentation helpers for the model-pool editor.
 *
 * This module is the source of truth. client.js carries a verbatim inline copy
 * of the functions below (the DSH client loader does not resolve package
 * requires from inside a client chunk); test/pool-ui.test.mjs checks both
 * copies are identical. No React, DOM, network or clock access belongs here.
 *
 * Facts come from the server snapshot:
 *   rows               every retained member (auto/manual pauses stay in rows)
 *   selected           locally enabled keys only, never the roster
 *   available          strictly verified dispatchable keys only
 *   globalDisabled*    a model-wide gate, independent of a pool-local pause
 * The browser never invents availability from candidates or a raw health state.
 */

/* pool-ui:begin */
/* Pure, dependency-free pool presentation helpers. lib/pool-ui.js is the source of truth; the block between these markers is copied verbatim into client.js (inside factory, where no ESM module syntax is allowed). test/pool-ui.test.mjs fails on any drift. */

const POOL_MESSAGE_KEYS = [
  'poolBadgeAvailable',
  'poolBadgeCooling',
  'poolBadgeTimeout',
  'poolBadgeUnverified',
  'poolBadgeFailed',
  'poolBadgeOffline',
  'poolBadgeDeepFailed',
  'poolBadgeProviderMissing',
  'poolBadgeProviderDisabled',
  'poolBadgeNotAvailable',
  'poolBadgePausedManual',
  'poolBadgePausedAuto',
  'poolBadgePausedUnknown',
  'poolBadgeGlobalManual',
  'poolBadgeGlobalAuto',
  'poolBadgeGlobalUnknown',
  'poolActionPause',
  'poolActionResume',
  'poolActionRetry',
  'poolActionRemove',
  'poolActionAdd',
  'poolActionBlocked',
  'poolActionConfirmRemove',
  'poolActionCancel',
  'poolTitlePause',
  'poolTitleResume',
  'poolTitleRetry',
  'poolTitleRemove',
  'poolTitleAdd',
  'poolTitleBlocked',
  'poolTitleDefaultOn',
  'poolTitleDefaultOff',
  'poolBatchPause',
  'poolBatchResume',
  'poolBatchRetry',
  'poolRemoveConfirm',
  'poolRetainedHint',
  'poolStatusEnabled',
  'poolStatusPaused',
  'poolStatusAutoPaused',
  'poolStatusManualPaused',
  'poolStatusUnavailable',
  'poolSaved',
  'poolSavedUnknown',
  'poolNoticeAccepted',
  'poolNoticePaused',
  'poolNoticeResumedAll',
  'poolNoticeResumedSome',
  'poolNoticeNotResumed',
  'poolNoticeRetryRecovered',
  'poolNoticeRetryNone',
  'poolNoticeRetryPending',
  'poolNoticeAdded',
  'poolNoticeAddNone',
  'poolNoticeRemoved',
  'poolNoticeRemovedAll',
  'poolNoticeNotRemoved',
  'poolNoticeRemoveRequested',
  'poolNoticeUnconfirmed',
  'poolNoticeDefaultOn',
  'poolNoticeDefaultOff',
  'poolAddTitle',
  'poolAddHint',
  'poolNoAddable',
  'poolStatusDisabled',
  'poolStatusGlobal',
]

const NAMED_ACTIONS = ['pause', 'resume', 'retry', 'remove', 'add']

function wholeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

function keyList(keys) {
  if (!Array.isArray(keys)) return []
  const seen = new Set()
  const out = []
  for (const item of keys) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/** Numeric length of a server list/counter field; null when the field is absent. */
function countValue(value) {
  if (Array.isArray(value)) return value.length
  const direct = wholeNumber(value)
  if (direct !== null) return direct
  if (value && typeof value === 'object') {
    const inner = wholeNumber(value.count)
    if (inner !== null) return inner
    return Object.keys(value).length
  }
  return null
}

/** The updated snapshot carried by a POST response (top level or {snapshot}). */
function snapshotOf(out) {
  if (!out || typeof out !== 'object') return null
  const candidate = out.snapshot && typeof out.snapshot === 'object' ? out.snapshot : out
  return Array.isArray(candidate.rows) || Array.isArray(candidate.candidates) ? candidate : null
}

/** verified/failed/retried/pending (and removal counters) as numbers or null. */
function measureOutcome(out) {
  const outer = out && typeof out === 'object' ? out : {}
  const snap = outer.snapshot && typeof outer.snapshot === 'object' ? outer.snapshot : outer
  const read = (name) => {
    const top = countValue(outer[name])
    if (top !== null) return top
    return snap === outer ? null : countValue(snap[name])
  }
  return {
    verified: read('verified'),
    failed: read('failed'),
    retried: read('retried'),
    pending: read('pending'),
    removed: read('removed'),
    added: read('added'),
  }
}

function normalizeRow(row, options) {
  const key = String(row.key ?? '')
  const slash = key.indexOf('/')
  const providerId = row.providerId ?? row.provider ?? (slash >= 0 ? key.slice(0, slash) : '')
  const modelId = row.modelId ?? row.model ?? (slash >= 0 ? key.slice(slash + 1) : key)
  const forcedMember = options.forceMember === true
  const rawDisabled = row.disabled === true || row.enabled === false
  const disabled = forcedMember ? false : rawDisabled
  const enabled = !disabled
  const globalDisabled = row.globalDisabled === true
  const globalDisabledBy = globalDisabled
    ? (row.globalDisabledBy === 'manual' ? 'manual' : row.globalDisabledBy === 'auto' ? 'auto' : '')
    : ''
  const by = disabled ? (row.disabledBy === 'manual' || row.disabledBy === 'auto' ? row.disabledBy : '') : ''
  const legacy = options.legacy === true
  const available = forcedMember
    ? row.available === true
    : legacy
      ? row.available === true || (row.available === undefined && row.usable === true)
      : row.available === true
  const inPool = forcedMember ? true : row.inPool !== false
  return {
    ...row,
    key,
    providerId,
    modelId,
    provider: providerId,
    model: modelId,
    enabled,
    disabled,
    disabledBy: by,
    disabledReason: disabled ? String(row.disabledReason ?? '') : '',
    disabledAt: disabled ? row.disabledAt ?? 0 : 0,
    usable: row.usable,
    available,
    reason: String(row.reason ?? ''),
    rawState: String(row.rawState ?? row.state ?? ''),
    message: String(row.message ?? ''),
    disabledMessage: String(row.disabledMessage ?? ''),
    globalDisabled,
    globalDisabledBy,
    inPool,
    legacy,
  }
}

/**
 * The retained roster. New snapshots always use `rows` (including default).
 * A legacy snapshot without rows is narrowed to what it can prove: named
 * pools only know their old selected members; default maps its candidates.
 */
function normalizeRows(data, options = {}) {
  if (!data || typeof data !== 'object') return []
  const defaultPool = options.defaultPool ?? data.default === true
  if (Array.isArray(data.rows)) {
    return data.rows
      .filter((row) => row && typeof row === 'object' && typeof row.key === 'string' && row.key !== '')
      .map((row) => normalizeRow(row, { defaultPool, legacy: false }))
  }
  const candidates = Array.isArray(data.candidates) ? data.candidates : []
  if (defaultPool) {
    return candidates
      .filter((row) => row && typeof row === 'object' && typeof row.key === 'string' && row.key !== '')
      .map((row) => normalizeRow(row, { defaultPool: true, legacy: true }))
  }
  const selected = new Set(Array.isArray(data.selected) ? data.selected : [])
  return candidates
    .filter((row) => row && typeof row === 'object' && selected.has(row.key))
    .map((row) => normalizeRow(row, { defaultPool: false, legacy: true, forceMember: true }))
}

/**
 * Optional add path for a named pool: only explicit, healthy catalog entries
 * outside the roster. Server snapshots without candidates offer no add rows;
 * an available flag alone is never enough (it describes pool-local enablement).
 */
function addableRows(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.rows) || !Array.isArray(data.candidates)) return []
  const roster = new Set(normalizeRows(data).map((row) => row.key))
  return data.candidates
    .filter((row) => row && typeof row === 'object' && typeof row.key === 'string' && row.key !== '')
    .filter((row) => !roster.has(row.key) && row.inPool !== true && row.globalDisabled !== true
      && row.enabled !== false && row.disabled !== true && row.usable === true
      && (row.available === true || row.available === undefined))
    .map((row) => ({ ...normalizeRow(row, { legacy: false }), inPool: false, addable: true }))
}

/** Counts from the snapshot itself; rows are authoritative when counters are absent. */
function poolCounts(data, options = {}) {
  if (!data || typeof data !== 'object') {
    return {
      memberCount: null,
      totalCount: null,
      enabledCount: null,
      availableCount: null,
      disabledCount: null,
      autoDisabledCount: null,
      manualDisabledCount: null,
      rowsCount: null,
      authoritative: false,
    }
  }
  // Candidates alone are only an authoritative roster for the default pool (or
  // old selected-only snapshots); a bare candidate list proves nothing.
  const defaultPool = options.defaultPool ?? data.default === true
  const hasRows = Array.isArray(data.rows)
  const canDerive = hasRows || defaultPool === true || Array.isArray(data.selected)
  const rows = canDerive ? normalizeRows(data, { ...options, defaultPool }) : null
  const nested = data.counts && typeof data.counts === 'object' ? data.counts : {}
  const count = (name) => wholeNumber(data[name]) ?? wholeNumber(nested[name])
  const derived = rows !== null
  const total = count('memberCount') ?? count('totalCount') ?? (derived ? rows.length : null)
  const enabled = count('enabledCount') ?? (derived ? rows.filter((row) => row.enabled && !row.globalDisabled).length : null)
  const available = count('availableCount')
    ?? (derived ? rows.filter((row) => row.enabled && !row.globalDisabled && row.inPool !== false && row.available === true
      && (row.legacy ? row.usable !== false : row.usable === true)).length : null)
  const autoDisabled = count('autoDisabledCount') ?? (derived ? rows.filter((row) => !row.enabled && row.disabledBy === 'auto').length : null)
  const manualDisabled = count('manualDisabledCount') ?? (derived ? rows.filter((row) => !row.enabled && row.disabledBy === 'manual').length : null)
  const disabled = count('disabledCount') ?? (derived ? rows.filter((row) => !row.enabled || row.inPool === false).length : null)
  return {
    memberCount: total,
    totalCount: total,
    enabledCount: enabled,
    availableCount: available,
    disabledCount: disabled,
    autoDisabledCount: autoDisabled,
    manualDisabledCount: manualDisabled,
    rowsCount: derived ? rows.length : null,
    authoritative: hasRows,
  }
}

/** Tab/list summary: the badge is enabledCount, never the compatibility `count`. */
function summaryCounts(item) {
  if (!item || typeof item !== 'object') {
    return { enabledCount: null, memberCount: null, availableCount: null, disabledCount: null, display: 0, legacy: true }
  }
  const enabledCount = wholeNumber(item.enabledCount)
  const memberCount = wholeNumber(item.memberCount) ?? wholeNumber(item.totalCount)
  const availableCount = wholeNumber(item.availableCount)
  const disabledCount = wholeNumber(item.disabledCount)
  const legacyCount = wholeNumber(item.count)
  return {
    enabledCount,
    memberCount,
    availableCount,
    disabledCount,
    display: enabledCount ?? legacyCount ?? 0,
    legacy: enabledCount === null,
  }
}

const REASON_BADGES = {
  throttled: ['poolBadgeCooling', 'cooling'],
  timeout: ['poolBadgeTimeout', 'timeout'],
  unprobed: ['poolBadgeUnverified', 'unverified'],
  unknown: ['poolBadgeUnverified', 'unverified'],
  'not-ok': ['poolBadgeUnverified', 'unverified'],
  invalid: ['poolBadgeFailed', 'failed'],
  error: ['poolBadgeFailed', 'failed'],
  offline: ['poolBadgeOffline', 'offline'],
  deep: ['poolBadgeDeepFailed', 'deep'],
  'provider-missing': ['poolBadgeProviderMissing', 'provider-missing'],
  'provider-disabled': ['poolBadgeProviderDisabled', 'provider-disabled'],
}

/**
 * One row's presentation. Precedence: model-wide gate → local pause → strict
 * availability. A global disable is never labelled as a member pause.
 */
function classifyRow(row, options = {}) {
  const defaultPool = options.defaultPool === true
  const badge = (badgeKey, extra = {}) => ({ badgeKey, ...extra })
  if (row.globalDisabled === true) {
    const by = row.globalDisabledBy === 'manual' ? 'manual' : row.globalDisabledBy === 'auto' ? 'auto' : 'unknown'
    return badge(by === 'manual' ? 'poolBadgeGlobalManual' : by === 'auto' ? 'poolBadgeGlobalAuto' : 'poolBadgeGlobalUnknown', {
      kind: 'global-disabled',
      group: 'global',
      by,
      tone: 'bad',
      detail: row.disabledMessage || row.disabledReason || row.message || '',
    })
  }
  if (row.disabled === true || row.enabled === false) {
    const by = row.disabledBy === 'manual' ? 'manual' : row.disabledBy === 'auto' ? 'auto' : 'unknown'
    const reason = by === 'manual' ? 'paused-manual' : by === 'auto' ? 'paused-auto' : 'paused-unknown'
    const rawReason = row.disabledReason && row.disabledReason !== 'user' ? row.disabledReason : ''
    const detail = row.disabledMessage || rawReason || row.message || ''
    if (defaultPool) return badge('poolModelOff', { kind: 'off', group: 'off', by, tone: 'warn', detail })
    if (by === 'manual') return badge('poolBadgePausedManual', { kind: reason, group: 'paused', by, tone: 'warn', detail })
    if (by === 'auto') return badge('poolBadgePausedAuto', { kind: reason, group: 'paused', by, tone: 'warn', detail })
    return badge('poolBadgePausedUnknown', { kind: reason, group: 'paused', by, tone: 'warn', detail })
  }
  if (row.available === true && (row.legacy ? row.usable !== false : row.usable === true)) {
    return badge('poolBadgeAvailable', { kind: 'available', group: 'available', by: '', tone: 'ok', detail: '' })
  }
  const code = row.reason || row.rawState || ''
  const mapped = REASON_BADGES[code]
  const detail = row.disabledMessage || row.message || row.disabledReason || ''
  return badge(mapped ? mapped[0] : 'poolBadgeNotAvailable', {
    kind: 'enabled-unavailable',
    group: 'unavailable',
    by: '',
    tone: 'warn',
    reason: mapped ? mapped[1] : 'not-available',
    detail,
  })
}

/** What the row's main switch does. Named pools only ever get member actions. */
function rowOperation(row, options = {}) {
  const key = row.key
  if (options.defaultPool === true) {
    return { kind: 'toggle', action: 'toggle', enabled: !row.enabled, titleKey: row.enabled ? 'poolTitleDefaultOff' : 'poolTitleDefaultOn' }
  }
  if (row.globalDisabled === true) return { kind: 'blocked', action: null, disabled: true, titleKey: 'poolTitleBlocked' }
  if (row.inPool === false) {
    if (row.addable === true) return { kind: 'member', action: 'add', titleKey: 'poolTitleAdd' }
    return { kind: 'none', action: null, titleKey: 'poolTitleBlocked' }
  }
  if (row.disabled === true || row.enabled === false) {
    if (row.disabledBy === 'manual') return { kind: 'member', action: 'resume', titleKey: 'poolTitleResume' }
    if (row.disabledBy === 'auto') return { kind: 'member', action: 'retry', titleKey: 'poolTitleRetry' }
    return { kind: 'blocked', action: null, disabled: true, titleKey: 'poolTitleBlocked' }
  }
  return { kind: 'member', action: 'pause', titleKey: 'poolTitlePause' }
}

/** Removing is explicit and named-only; default is a virtual pool. */
function canRemoveRow(row, options = {}) {
  return options.defaultPool !== true && row.inPool === true
}

function buildActionPayload(name, action, keys, extra = {}) {
  if (typeof name !== 'string' || name === '' || name === 'session') return null
  if (!NAMED_ACTIONS.includes(action)) return null
  const list = keyList(keys)
  if (list.length === 0) return null
  const payload = { name, action, keys: list }
  if (typeof extra?.why === 'string' && extra.why !== '') payload.why = extra.why
  return payload
}

function buildTogglePayload(keys, enabled) {
  const list = keyList(keys)
  if (list.length === 0) return null
  return { keys: list, enabled: enabled === true }
}

/**
 * Batch plans over the complete filtered+sorted set (callers must not slice by
 * the visual limit). Pausing is non-destructive; resume targets manual pauses;
 * retry targets automatic pauses; only remove drops retained members.
 */
function planBatch(rows, action, options = {}) {
  if (!Array.isArray(rows)) return { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false }
  const defaultPool = options.defaultPool === true
  const list = rows
  if (defaultPool) {
    if (action === 'on' || action === 'add') {
      const keys = keyList(list.filter((row) => row.enabled === false).map((row) => row.key))
      return { kind: 'toggle', action: 'on', enabled: true, keys, count: keys.length, needsConfirm: false }
    }
    if (action === 'off' || action === 'remove') {
      const keys = keyList(list.filter((row) => row.enabled === true).map((row) => row.key))
      return { kind: 'toggle', action: 'off', enabled: false, keys, count: keys.length, needsConfirm: false }
    }
    return { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false }
  }
  if (action === 'add') {
    const keys = keyList(list.filter((row) => row.addable === true && row.inPool === false && row.available === true).map((row) => row.key))
    return { kind: 'action', action: 'add', keys, count: keys.length, needsConfirm: false }
  }
  if (!NAMED_ACTIONS.includes(action)) return { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false }
  let keys
  if (action === 'remove') {
    keys = keyList(list.filter((row) => canRemoveRow(row, { defaultPool: false })).map((row) => row.key))
  } else if (action === 'pause') {
    keys = keyList(list.filter((row) => row.inPool === true && row.enabled === true && row.globalDisabled !== true).map((row) => row.key))
  } else if (action === 'resume') {
    keys = keyList(list.filter((row) => row.inPool === true && row.enabled === false && row.disabledBy === 'manual' && row.globalDisabled !== true).map((row) => row.key))
  } else {
    keys = keyList(list.filter((row) => row.inPool === true && row.enabled === false && row.disabledBy === 'auto' && row.globalDisabled !== true).map((row) => row.key))
  }
  return { kind: 'action', action, keys, count: keys.length, needsConfirm: action === 'remove' }
}

/** Pure filtering; status never rewrites the underlying rows or server counts. */
function filterRows(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : []
  const q = String(options.query ?? '').trim().toLowerCase()
  const provider = String(options.provider ?? '')
  const status = String(options.status ?? 'all')
  const sortBy = String(options.sortBy ?? 'tier')
  const filtered = list.filter((row) => {
    if (q) {
      const haystack = `${row.model ?? ''} ${row.provider ?? ''} ${row.key ?? ''}`.toLowerCase()
      if (!haystack.includes(q)) return false
    }
    if (provider && row.provider !== provider) return false
    const defaultPool = options.defaultPool === true
    const view = classifyRow(row, { defaultPool })
    if (status === 'usable') {
      if (defaultPool) {
        return row.enabled === true && row.disabled !== true && row.available === true
          && (row.legacy ? row.usable !== false : row.usable === true)
      }
      return row.inPool !== false && view.kind === 'available'
    }
    if (status === 'selected' || status === 'enabled') return row.enabled === true && row.disabled !== true
    if (status === 'unselected' || status === 'disabled') return row.enabled === false || row.disabled === true
    if (status === 'paused') return view.group === 'paused'
    if (status === 'auto' || status === 'autoPaused') return view.kind === 'paused-auto'
    if (status === 'manual' || status === 'manualPaused') return view.kind === 'paused-manual'
    if (status === 'unavailable') return view.kind === 'enabled-unavailable'
    if (status === 'global') return view.kind === 'global-disabled'
    return true
  })
  const latency = (row) => (typeof row.latencyMs === 'number' && Number.isFinite(row.latencyMs) ? row.latencyMs : null)
  return filtered.slice().sort((a, b) => {
    if (sortBy === 'name') return String(a.model ?? '').localeCompare(String(b.model ?? '')) || String(a.key).localeCompare(String(b.key))
    if (sortBy === 'latency') {
      const la = latency(a)
      const lb = latency(b)
      if (la === null && lb === null) return String(a.key).localeCompare(String(b.key))
      if (la === null) return 1
      if (lb === null) return -1
      return la - lb || String(a.key).localeCompare(String(b.key))
    }
    return (b.rank || 0) - (a.rank || 0) || (latency(a) ?? 1e9) - (latency(b) ?? 1e9) || String(a.key).localeCompare(String(b.key))
  })
}

const dash = (value) => (value === null || value === undefined ? '—' : value)

/**
 * Turn a POST outcome into honest text. A raw server notice wins. Otherwise
 * the returned snapshot decides what actually changed: resume/retry never
 * claim a still-disabled row was enabled, and flags report enabledCount.
 */
function describeOutcome(out, options = {}) {
  const t = typeof options.t === 'function' ? options.t : (key) => key
  const action = options.action ?? 'save'
  const name = options.name ?? ''
  const requested = keyList(options.requested)
  const outer = out && typeof out === 'object' ? out : {}
  const snap = snapshotOf(out)
  const counts = snap ? poolCounts(snap, { defaultPool: options.defaultPool === true }) : null
  const rawNotice = typeof outer.notice === 'string' && outer.notice.trim() !== ''
    ? outer.notice.trim()
    : snap && typeof snap.notice === 'string' && snap.notice.trim() !== '' ? snap.notice.trim() : ''
  if (rawNotice) return rawNotice
  const metrics = measureOutcome(out)
  const say = (key, params) => t(key, params)
  if (action === 'save' || action === 'flag') {
    let enabled = counts ? counts.enabledCount : null
    if (enabled === null) enabled = wholeNumber(outer.enabledCount)
    if (enabled === null) return say('poolSavedUnknown')
    return say('poolSaved', {
      name,
      n: enabled,
      total: dash(counts ? counts.memberCount : wholeNumber(outer.memberCount) ?? wholeNumber(outer.totalCount)),
      ok: dash(counts ? counts.availableCount : wholeNumber(outer.availableCount)),
    })
  }
  if (action === 'pause') {
    if (!counts || counts.enabledCount === null) return say('poolNoticeAccepted', { n: requested.length, action })
    return say('poolNoticePaused', {
      n: counts.disabledCount ?? requested.length,
      requested: requested.length,
      name,
      enabled: counts.enabledCount,
      total: dash(counts.memberCount),
      ok: dash(counts.availableCount),
    })
  }
  if (action === 'resume' || action === 'retry') {
    if (!snap || requested.length === 0) return say('poolNoticeAccepted', { n: requested.length, action })
    const rows = normalizeRows(snap, { defaultPool: options.defaultPool === true })
    const byKey = new Map(rows.map((row) => [row.key, row]))
    const relevant = requested.map((key) => byKey.get(key)).filter(Boolean)
    const recovered = relevant.filter((row) => row.enabled === true && row.disabled !== true && row.globalDisabled !== true).length
    const rest = requested.length - recovered
    const pending = metrics.pending !== null && metrics.pending > 0
    // A missing requested key can never be counted as recovered or as still disabled.
    if (relevant.length !== requested.length) return say('poolNoticeUnconfirmed')
    const params = {
      rest,
      n: recovered,
      verified: dash(metrics.verified),
      failed: dash(metrics.failed),
      retried: dash(metrics.retried),
      pending: dash(metrics.pending),
    }
    if (action === 'resume') {
      if (recovered === 0 && pending) return say('poolNoticeRetryPending', { rest, pending: metrics.pending, retried: dash(metrics.retried) })
      if (recovered === requested.length) return say('poolNoticeResumedAll', { n: recovered })
      if (recovered > 0) return say('poolNoticeResumedSome', { n: recovered, rest })
      return say('poolNoticeNotResumed', { rest })
    }
    if (recovered > 0) return say('poolNoticeRetryRecovered', params)
    if (pending) return say('poolNoticeRetryPending', { rest, pending: metrics.pending, retried: dash(metrics.retried) })
    return say('poolNoticeRetryNone', params)
  }
  if (action === 'remove') {
    if (!snap || requested.length === 0) return say('poolNoticeRemoveRequested', { n: requested.length })
    const rows = normalizeRows(snap, { defaultPool: options.defaultPool === true })
    const present = new Set(rows.filter((row) => row.inPool !== false).map((row) => row.key))
    const remaining = requested.filter((key) => present.has(key)).length
    const removed = requested.length - remaining
    if (removed === 0) return say('poolNoticeNotRemoved', { n: remaining })
    if (remaining === 0) return say('poolNoticeRemovedAll', { n: removed })
    return say('poolNoticeRemoved', { n: removed, rest: remaining })
  }
  if (action === 'add') {
    if (!snap || requested.length === 0) return say('poolNoticeAccepted', { n: requested.length, action })
    const rows = normalizeRows(snap, { defaultPool: options.defaultPool === true })
    const present = new Set(rows.filter((row) => row.inPool !== false).map((row) => row.key))
    const added = requested.filter((key) => present.has(key)).length
    const rest = requested.length - added
    if (added === 0) return say('poolNoticeAddNone', { n: requested.length })
    return say('poolNoticeAdded', { n: added, rest, ok: dash(counts ? counts.availableCount : null) })
  }
  return say('poolNoticeAccepted', { n: requested.length, action })
}
/* pool-ui:end */

export {
  POOL_MESSAGE_KEYS,
  countValue,
  snapshotOf,
  measureOutcome,
  normalizeRows,
  addableRows,
  poolCounts,
  summaryCounts,
  classifyRow,
  rowOperation,
  canRemoveRow,
  buildActionPayload,
  buildTogglePayload,
  planBatch,
  filterRows,
  dash,
  describeOutcome,
}

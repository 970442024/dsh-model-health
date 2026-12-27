window.__ModuleLoader__.load({
  id: 'dsh-model-health',
  factory(require) {
    const React = require('react')
    const h = React.createElement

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
    const { useCallback, useEffect, useRef, useState } = React
    // [@ 2026-12-09T18:05:00+08:00 | 浮层被输入框卡片裁掉,菜单必须挂到 body | 修复 | client.js#L2190 | 关联:ui-conversation/lib/client.js#DXuOLW_card]
    // 事故：Auto 菜单「跑到窗口边界并被遮挡」。根因不是定位算错，是它被渲染在输入框卡片内部，
    // 而那张卡片同时带 `backdrop-filter: var(--dsw-menu-backdrop-filter)` 与 `overflow:hidden`：
    // ① backdrop-filter 让它成为 position:fixed 的包含块 → left/top 变成了「相对卡片」，
    //    于是浮层被推到卡片外/窗口边缘；② overflow:hidden 再把超出卡片的部分裁掉。
    // 结论：浮层必须渲染到 document.body 下（portal），主题变量从按钮上搬过去。
    const ReactDOM = (() => {
      try {
        return require('react-dom')
      } catch {
        return null
      }
    })()
    const createPortal = typeof ReactDOM?.createPortal === 'function' ? ReactDOM.createPortal : null
    const useLayoutEffect = React.useLayoutEffect ?? useEffect
    // 浮层用到的主题变量（body 下拿不到应用容器上定义的变量，逐个从按钮上取解析后的值）
    const MENU_THEME_VARS = [
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-border-l1',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-label-tertiary',
      '--dsw-alias-fill-l2',
      '--dsw-alias-border-l2',
      '--dsw-static-deepseek-500',
    ]
    // 定位完成前先隐藏，避免第一帧出现在错误位置（React 不会覆盖这里被命令式改写的值）
    const HIDDEN_MENU_STYLE = { visibility: 'hidden' }

    // [@ 2026-12-09T23:40:00+08:00 | 点「自动」整个会话界面闪退,浮层宿主销毁竞态 | 修复 | client.js#L34 | 关联:test/static.test.mjs]
    // 根因（两次真机复现）：旧实现在关闭菜单时 host.remove()，但 React 仍然持有这个 host 的子节点。
    // 下一次 commit 时 React 要对已脱离文档的 host 执行 removeChild ⇒ NotFoundError，
    // 异常冒泡到会话根错误边界 ⇒ 会话视图整块卸载重建（用户看到的「闪退」）。
    // 结论：浮层宿主必须常驻，只创建、不手动移除；关闭时只卸载 portal 里的子节点。
    const MENU_HOST_ATTR = 'data-mh-portal'
    const menuHost = () => {
      try {
        const existing = document.querySelector('[' + MENU_HOST_ATTR + '="1"]')
        if (existing) return existing
        const host = document.createElement('div')
        host.className = 'mh-auto-portal'
        host.setAttribute(MENU_HOST_ATTR, '1')
        // 常驻宿主不参与布局，也不拦截任何指针事件
        // [@ 2026-12-09T23:58:00+08:00 | 菜单项点不动,宿主 pointer-events:none 波及子节点 | 修复 | client.js#L47]
        // 事故：给宿主写了 pointer-events:none，菜单虽然画出来了，但点击穿透到下层 ——
        // 「本会话自动切换」开关和自定义模型池全都点不动。宿主本身零尺寸，不需要再挡事件。
        host.style.position = 'static'
        host.style.width = '0'
        host.style.height = '0'
        document.body.appendChild(host)
        return host
      } catch {
        return null
      }
    }

    // 菜单渲染兜底：任何一侧抛错都只让菜单消失，绝不把会话界面一起带走。
    class MenuBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { failed: false }
      }
      static getDerivedStateFromError() {
        return { failed: true }
      }
      componentDidCatch(error) {
        try {
          console.warn('[model-health] auto menu render failed:', (error && error.message) || error)
        } catch {}
      }
      render() {
        return this.state.failed ? null : this.props.children
      }
    }

    const NS = 'model-health'
    const API = (() => {
      try {
        return new URL('api/model-health', document.baseURI).pathname
      } catch {
        return '/api/model-health'
      }
    })()

    const DICT = {
      zh: {
        nav: '模型健康',
        autoLabel: '自动',
        autoOnHint: '自动换模型已开启：当前模型限流、额度耗尽、超时或调用失败时，会自动切到下一个可用模型并继续执行',
        autoOffHint: '点一下开启自动换模型：任何一个模型出问题（限流/额度耗尽/超时/调用失败）都自动切到可用的那个，任务不中断',
        autoMenuTitle: '自动模式（本会话）',
        autoMenuOn: '已开启',
        autoMenuOff: '已关闭',
        autoMenuSwitch: '本会话自动切换',
        autoMenuPool: '本会话模型池',
        autoMenuFollow: '跟随默认',
        autoMenuDefault: '默认池',
        autoMenuAll: '全部可用模型',
        autoMenuCurrent: '当前',
        autoMenuPoolMeta: '{n} 个模型',
        autoMenuForced: '强制自动',
        autoMenuForcedRow: '受管池强制接管',
        autoMenuForcedHint:
          '本会话被受管模型池强制接管（该池打开了「强制自动切换」或「拦截池外模型」），所以这里不能切。要自己控制，请到「模型池」把该池的这两个开关关掉。',
        autoMenuPoolAutoHint:
          '当前池自带「自动」所以这里是打开状态：点这一行会取消该池绑定并关闭自动，之后就能自由开关。',
        autoMenuSwitchHint: '点这一行即可开关本会话的自动换模型；开启时官方模型选择器会被锁定，关掉后恢复手动选择。',
        autoMenuEmpty: '还没有模型池。可在下方「模型池」区新建后回到这里选择。',
        autoMenuHint: '选中池后，本会话只在该池内自动切换；「跟随默认」按默认池与工作区规则解析。',
        autoLockHint: '自动模式已开启：模型由插件接管，关闭「自动」后才能手动选择模型',
        autoForcedHint:
          '这个会话由受管模型池接管：自动换模型不能关闭、模型选择器已锁；要换模型请到「模型健康」里改池设置',
        switchDone: '已自动切换：{from} → {to}',
        switchDoneSimple: '模型已自动切换',
        switchBlocked: '池内暂无可用模型，本轮未切换',
        petTitle: '外部应用模型',
        petSubtitle: '受管应用（例如桌面助手、自动化面板）用这个池，与主工作区池分开',
        petCount: '已选 {n} 个 · 当前可用 {ok} 个',
        petRule:
          '下面列的是健康检测判为通过的模型；勾几个就是几个，受管应用只跑勾上的这几个；下一次检测不通过的会自动移出，与开关无关',
        petEmpty: '还没有检测通过的模型：先点上方「一键检测」，通过的模型会自动出现在这里',
        petSaved: '已保存：池内 {n} 个模型',
        petOn: '已在这个池子里，点一下移出',
        petOff: '点一下加进这个池',
        petKept: '已选，但这次检测不可用',
        petUnavailable: '暂不可用',
        petCooling: '限流/超时，稍后自动恢复',
        petFailed: '已失效，观察名单复测中',
        petOffline: '厂商目录里已没有',
        petDeepFail: '深度测试失败（24 小时内）',
        poolTitle: '模型池',
        poolSubtitle:
          '默认池就是全部模型，自动全部开启，可以逐个关闭；其它池由你自己新建，用来限定自动切换的范围，成员默认保留在池中',
        poolCount: '已启用 {n} 个 · 当前可用 {ok} 个 · 已暂停 {paused} 个 · 成员 {total} 个',
        poolTabHint: '{name}：已启用 {n} 个 · 成员 {total} 个 · 当前可用 {ok} 个',
        poolNewPlaceholder: '新池名称',
        poolCreate: '新建',
        poolAllModels: '全部可用模型',
        poolDelete: '删除',
        poolDeleteHint: '删除当前模型池「{name}」',
        poolDeleteReserved: '「全部可用模型」是默认池，不能删除',
        poolDeleteConfirm: '删除模型池「{name}」？该池的成员名单与配置会一起删除，会话绑定也会解除。',
        poolDeleted: '已删除模型池「{name}」',
        poolDefaultHint: '默认池 = 全部模型，自动全部开启；不想要某个模型就在这一行把它关掉（选择器和自动切换都会跳过它），重新打开后仍要实测通过才算可用。要限制自动切换范围，就新建一个池。',
        poolModelOff: '已关闭',
        poolBadgeAvailable: '当前可用（已实测通过）',
        poolBadgeCooling: '限流或冷却中，暂不可用',
        poolBadgeTimeout: '最近一次实测超时',
        poolBadgeUnverified: '尚未实测，暂不可用',
        poolBadgeFailed: '最近一次实测失败',
        poolBadgeOffline: '厂商目录里已下线',
        poolBadgeDeepFailed: '深度探测失败（24 小时内）',
        poolBadgeProviderMissing: '厂商未配置',
        poolBadgeProviderDisabled: '厂商已关闭',
        poolBadgeNotAvailable: '当前不可用',
        poolBadgePausedManual: '已手动暂停（仍保留在池中）',
        poolBadgePausedAuto: '失败后自动暂停（仍在池中；重试并实测通过后才可用）',
        poolBadgePausedUnknown: '已暂停（原因未知，仍保留在池中）',
        poolBadgeGlobalManual: '已手动关闭全局开关',
        poolBadgeGlobalAuto: '已被健康检测关闭全局开关',
        poolBadgeGlobalUnknown: '全局开关已关闭',
        poolActionPause: '暂停',
        poolActionResume: '恢复',
        poolActionRetry: '重试',
        poolActionRemove: '移出',
        poolActionAdd: '加入',
        poolActionBlocked: '不可操作',
        poolActionConfirmRemove: '确认移出',
        poolActionCancel: '取消',
        poolTitlePause: '暂停这个模型（保留在池中，不会移出）',
        poolTitleResume: '恢复启用这个模型（保留在池中）',
        poolTitleRetry: '重试并实测（通过后才可用）',
        poolTitleRemove: '移出当前池（会先确认）',
        poolTitleAdd: '加入当前池（加入后仍需实测通过才可用）',
        poolTitleBlocked: '当前不可操作：全局开关已关闭、尚未入池或暂停原因不明',
        poolTitleDefaultOn: '打开全局开关（实测通过后才显示为可用）',
        poolTitleDefaultOff: '关闭全局开关（选择器和自动切换都会跳过它）',
        poolBatchPause: '暂停筛选出的 {n} 个',
        poolBatchResume: '恢复筛选出的 {n} 个',
        poolBatchRetry: '重试筛选出的 {n} 个',
        poolRemoveConfirm: '将以下 {n} 个模型移出当前池？移出后不再属于此池；仅暂停不会移出。',
        poolRetainedHint: '暂停只停用该模型，仍保留在池中，可以随时恢复或重试。',
        poolStatusEnabled: '已启用',
        poolStatusPaused: '已暂停（池内）',
        poolStatusAutoPaused: '自动暂停',
        poolStatusManualPaused: '手动暂停',
        poolStatusUnavailable: '已启用但不可用',
        poolStatusDisabled: '已关闭',
        poolStatusGlobal: '全局开关已关闭',
        poolSaved: '已保存：{name} 池已启用 {n} 个 · 成员 {total} 个 · 当前可用 {ok} 个',
        poolSavedUnknown: '已提交；未收到池快照，暂无法确认保存结果',
        poolNoticeAccepted: '已提交「{action}」请求（{n} 个模型），尚无池快照可确认结果',
        poolNoticePaused: '暂停请求已提交：池内现有 {n} 个处于暂停或关闭状态（含此前已有的），已启用 {enabled} 个 · 成员 {total} 个 · 当前可用 {ok} 个',
        poolNoticeResumedAll: '已恢复 {n} 个模型的本地启用；是否真正可用仍以实测为准',
        poolNoticeResumedSome: '已恢复 {n} 个模型的本地启用；其余 {rest} 个仍未启用',
        poolNoticeNotResumed: '暂无可确认的恢复：所请求的 {rest} 个模型仍未启用',
        poolNoticeRetryRecovered: '重试后已有 {n} 个恢复启用（实测通过 {verified} 个 · 失败 {failed} 个 · 已重试 {retried} 个 · 待完成 {pending} 个）；真正可派发仍以当前可用计数为准',
        poolNoticeRetryNone: '仍未恢复，{rest} 个模型尚不可用：实测通过 {verified} 个 · 失败 {failed} 个 · 已重试 {retried} 个 · 待完成 {pending} 个',
        poolNoticeRetryPending: '{pending} 个模型尚未实测完成，暂无恢复证据；已重试 {retried} 个，其余 {rest} 个仍未确认可用',
        poolNoticeAdded: '已确认 {n} 个模型加入当前池（其余 {rest} 个未确认入池）；加入不等于可用，当前可用 {ok} 个，需实测通过后才可派发',
        poolNoticeAddNone: '未确认任何模型加入（请求 {n} 个）；请检查候选是否仍在池外且可用',
        poolNoticeRemoved: '已将 {n} 个模型移出当前池；其余 {rest} 个仍保留',
        poolNoticeRemovedAll: '已将 {n} 个模型移出当前池',
        poolNoticeNotRemoved: '未移出任何模型：{n} 个仍保留在池中',
        poolNoticeRemoveRequested: '已提交移出 {n} 个模型的请求；未收到池快照，暂无法确认结果',
        poolNoticeUnconfirmed: '已提交；返回快照无法确认所请求的变更',
        poolNoticeDefaultOn: '已请求打开 {n} 个全局开关；实测通过后才显示为可用',
        poolNoticeDefaultOff: '已请求关闭 {n} 个全局开关；选择器和自动切换都会跳过它们',
        poolAddTitle: '可加入的候选',
        poolAddHint: '以下候选不在当前池中且服务端标记为可用；加入后仍需健康检测通过才可派发',
        poolNoAddable: '没有可加入的候选',
        poolBatchOn: '把筛选出的 {n} 个打开',
        poolBatchOff: '把筛选出的 {n} 个关闭',
        poolToggleAllOn: '本厂商全部开启（{n}）',
        poolToggleAllOff: '本厂商全部关闭（{n}）',
        poolToggling: '正在应用…',
        switchTitle: '功能开关',
        switchSubtitle: '三个能力各自独立开关；关闭只影响本插件的行为，不改宿主的任何设置，也不需要重启。',
        switchFailover: '自动换模型',
        switchFailoverHint: '当前模型限流、额度耗尽、超时或调用失败时，自动切到池内下一个可用模型。',
        switchContinue: '失败后自动续写',
        switchContinueHint: '输出被上限截断，或这一轮因网络/上游故障中断时，自动补发一条「继续」。',
        switchScan: '定时健康检测',
        switchScanHint: '每 6 小时自动探测一次全部厂商的模型；关闭后只在手动点「一键检测」时探测。',
        switchOn: '已开启',
        switchOff: '已关闭',
        poolSearchPlaceholder: '搜索模型或厂商…',
        poolAllProviders: '全部厂商（{n}）',
        poolStatusUsable: '只看当前可用',
        poolStatusSelected: '只看已启用',
        poolStatusUnselected: '只看未启用（含暂停、关闭）',
        poolStatusAll: '全部状态',
        poolSortTier: '按强弱档位',
        poolSortLatency: '按实测耗时',
        poolSortName: '按名称',
        poolBatchAdd: '把筛选出的 {n} 个加入',
        poolBatchAddSelected: '加入已选（{n}）',
        poolBatchRemove: '把筛选出的 {n} 个移出',
        poolBatchRemoveSelected: '移出已选（{n}）',
        poolShowing: '显示 {shown}/{total} 个',
        poolEnforceOn: '强制只用池内模型',
        poolAutoOn: '该池会话强制自动切换',
        poolFlagAuto: '强制自动切换',
        poolFlagEnforce: '拦截池外模型',
        poolFlagTier: '优先同档位',
        poolFlagsHint:
          '「强制自动切换」= 属于这个池的会话由插件选模型；「拦截池外模型」= 请求层发现池外模型时改选池内成员；「优先同档位」= 切换时先在同档位（±1）里找',
        poolEmpty: '这个池还没有成员；可在下方加入可用的候选模型，或先点上方「一键检测」',
        poolNoMatch: '没有符合筛选条件的模型',
        poolShowMore: '再看 {rest} 个',
        poolBadName: '池名可用中文、字母、数字、点、下划线或短横线，长度 1–32',
        poolCreated: '已新建并切到模型池 {name}；可在下方筛选并加入模型',
        bridgeTitle: '侧桥',
        bridgeSubtitle:
          '模型健康里通过检测的模型直接就是这个 OpenAI 兼容接口的候选池，不另存名单；主池整体限流或凭证失效时由它兜底',
        bridgeHealthy: '候选 {n} 个 · 覆盖 {p} 家供应商',
        bridgeCalls: '本次请求 {calls} 次 · 成功 {ok} · 失败 {fail}',
        bridgeTools: '工具请求 {req} 次 · 实际调用 {n} 次',
        bridgeLastNone: '本次运行还没有请求经过侧桥',
        bridgeLast: '最近服务：{model} · {time}',
        bridgeTest: '测一下',
        bridgeTesting: '测试中…',
        bridgeTestOk: '通了：{model} · {ms}ms · {content}',
        bridgeTestFail: '没通：{model} · {error}',
        bridgeProviders: '候选来源',
        fwdTitle: '本地转发（OpenAI 兼容）',
        fwdSubtitle: '让其它本地工具用一个 base URL 调用这些模型。',
        fwdListening: '正在监听',
        fwdStopped: '已停止',
        fwdStart: '开启监听',
        fwdStop: '停止监听',
        fwdListenAddr: '监听地址',
        fwdPort: '端口',
        fwdPortHint: '0 = 自动分配；首次绑定后自动固定成实际端口，重启不再漂移。',
        fwdApply: '应用',
        fwdSaved: '已保存',
        fwdApp: '应用',
        fwdApiKey: 'API Key',
        fwdShow: '显示',
        fwdHide: '隐藏',
        fwdCopy: '复制',
        fwdCopied: '已复制',
        fwdCopyFailed: '复制失败，请手动选中',
        fwdRegenerate: '重新生成',
        fwdConfirm: '确认生成',
        fwdRegenConfirm: '再点一次确认重新生成：旧 Key 会立即失效',
        fwdRegenDone: '已生成新 Key',
        fwdSample: '调用示例',
        fwdCopySample: '复制示例',
        fwdLanTitle: '局域网访问',
        fwdLanSubtitle: '让同一网络里的其它设备也用这个转发端口。默认关闭。',
        fwdLanEnable: '开启局域网',
        fwdLanDisable: '关闭局域网',
        fwdLanSaved: '局域网设置已更新',
        fwdLanPort: '局域网端口',
        fwdLanPortHint: '0 = 自动分配',
        fwdLanApply: '应用',
        fwdLanAddress: '局域网地址',
        fwdLanOther: '其它地址：{list}',
        fwdLanKey: '局域网 Key',
        fwdLanWarning:
          '开启后，能连到这台机器的任何人都可以用这个 Key 花掉本机的模型额度。请只在信任的网络里开启，必要时用防火墙限制来源。',
        fwdPortError: '端口监听失败：{error}',
        fwdNotListening: '未监听',
        consumersTitle: '接入方',
        consumersSubtitle:
          '谁在用本插件：插件（进程内 attach）、HTTP、侧桥。调一次记一次，30 天没动静自动过期',
        consumersSummary: '共 {total} 个接入方 · 最近 5 分钟活跃 {active} 个',
        consumersEmpty: '还没有接入方。插件接入用 inject + attach()，外部应用在请求里带 ?client=名字 或 x-mh-client 头',
        consumersCalls: '{n} 次',
        title: '模型健康',
        subtitle:
          '点「一键检测」拉取各厂商的模型列表、按上游填好上下文等参数并逐个验证连通性；不可用的模型会自动关闭，不会出现在输入框的模型选择器里。打开本页不会自动检测。',
        testAll: '一键检测',
        testing: '检测中…',
        testingProgress: '检测中 {done}/{total}',
        preparing: '正在拉取模型列表…',
        enabledCount: '已启用 {enabled}/{total}',
        progText: '已检测 {done}/{total} · {pct}%',
        progCurrent: '正在检测 {current}',
        progElapsed: '已用 {elapsed}',
        progDone: '检测完成：{done}/{total}，用时 {elapsed}',
        refresh: '刷新',
        never: '尚未检测',
        lastRun: '上次检测：{time}',
        providerOk: '{ok}/{total} 可用',
        providerEmpty: '该厂商未提供模型目录',
        providerError: '读取模型目录失败：{message}',
        pull: '拉取配置',
        pullAndTest: '检测',
        pulling: '拉取中…',
        pulled: '已按上游配置 {count} 个模型',
        pulledDropped: '，移除 {count} 个上游不存在的模型',
        manual: '手动',
        stateOk: '可用',
        stateInvalid: '不可用',
        stateThrottled: '限流',
        stateTimeout: '超时',
        stateError: '异常',
        stateUnknown: '未检测',
        stateUnchecked: '未检测（无密钥）',
        enabled: '已启用',
        disabled: '已关闭',
        loadFailed: '加载失败：{message}',
        empty: '没有可检测的模型',
        ctxWindow: '上下文 {n}',
        pullHint: '该厂商还没有配置模型：点「拉取配置」会按上游自动填入模型与上下文等参数。',
        autoNote: '新会话时会在节流窗口内自动检测一次（当前 {minutes} 分钟）。',
        addTitle: '想新增别的厂商？',
        addHint:
          '设置 → 模型 → 顶部「添加模型提供商」：可选内置的第三方目录（OpenAI、Anthropic、Kimi 等），或选「自定义模型 API」直接填地址与协议，该表单自带拉取模型列表。添加后它会出现在上面的列表里，并按同样方式自动检测与开关。',
      },
      en: {
        nav: 'Model Health',
        autoLabel: 'Auto',
        autoOnHint: 'Auto model switching is on: when the current model is rate limited, out of quota, times out or fails, it falls over to the next healthy model and keeps the task running',
        autoOffHint: 'Click to turn on auto model switching: any model problem (rate limit, quota, timeout, call failure) falls over to a working model so the task never stalls',
        autoMenuTitle: 'Auto mode (this session)',
        autoMenuOn: 'On',
        autoMenuOff: 'Off',
        autoMenuSwitch: 'Auto switching in this session',
        autoMenuPool: 'Model pool for this session',
        autoMenuFollow: 'Follow default',
        autoMenuDefault: 'default pool',
        autoMenuAll: 'All available models',
        autoMenuCurrent: 'current',
        autoMenuPoolMeta: '{n} models',
        autoMenuForced: 'forced',
        autoMenuForcedRow: 'forced by a pool',
        autoMenuForcedHint:
          'A managed model pool forces this session (that pool has “force auto” or “block outside models” on), so it cannot be switched here. Turn those two switches off for that pool under “Model pools” to take control back.',
        autoMenuPoolAutoHint:
          'This pool turns Auto on by default. Clicking this row unbinds the pool and switches Auto off; afterwards you can toggle it freely.',
        autoMenuSwitchHint: 'Click this row to turn auto switching on or off for this session. While it is on the official model picker stays locked; turn it off to pick a model yourself.',
        autoMenuEmpty: 'No pool yet. Create one in the “Model pools” section below, then come back.',
        autoMenuHint: 'Once a pool is chosen, this session only switches inside it. “Follow default” resolves via the default pool and workspace rules.',
        autoLockHint: 'Auto mode is on: the model is managed for you. Turn Auto off to pick a model manually',
        autoForcedHint:
          'This session is governed by a managed model pool: auto switching stays on and the model picker is locked. Change the pool under Model Health.',
        switchDone: 'Switched automatically: {from} → {to}',
        switchDoneSimple: 'Model switched automatically',
        switchBlocked: 'No usable model in the pool; not switched this turn',
        petTitle: 'Managed-app models',
        petSubtitle: 'A managed app (desktop assistant, automation panel, …) uses this pool, separate from the main one above',
        petCount: '{n} selected · {ok} available now',
        petRule:
          'The list below is every model the health test passed. Tick as many as you want — those are the pool. A model that fails the next test is removed regardless of its switch.',
        petEmpty: 'No model has passed a test yet: run “Test all” above, passing models show up here automatically',
        petSaved: 'Saved: {n} models in this pool',
        petOn: 'In the pool — click to remove',
        petOff: 'Click to add to this pool',
        petKept: 'Selected, but unavailable in the last test',
        petUnavailable: 'Unavailable',
        petCooling: 'Rate limited or timed out — returns shortly',
        petFailed: 'Failed — re-testing from the watch list',
        petOffline: 'No longer in the provider catalog',
        petDeepFail: 'Deep test failed within 24h',
        poolTitle: 'Model pools',
        poolSubtitle:
          'The default pool is every model, all switched on, each can be turned off. Extra pools narrow what automatic switching may use and keep their members listed.',
        poolCount: 'Enabled {n} · available now {ok} · paused {paused} · members {total}',
        poolTabHint: '{name}: {n} enabled · {total} members · {ok} available now',
        poolNewPlaceholder: 'New pool name',
        poolCreate: 'Create',
        poolAllModels: 'All available models',
        poolDelete: 'Delete',
        poolDeleteHint: 'Delete the current pool “{name}”',
        poolDeleteReserved: '“All available models” is the default pool and cannot be deleted',
        poolDeleteConfirm: 'Delete the pool “{name}”? Its member list and settings are removed and session bindings are released.',
        poolDeleted: 'Pool “{name}” deleted',
        poolDefaultHint:
          'The default pool is every model, all switched on. Turn a row off to keep that model out of the picker and out of automatic switching; switching it back on still requires a passing test before it is available. Create a pool to narrow automatic switching.',
        poolModelOff: 'Off',
        poolBadgeAvailable: 'Available now (test passed)',
        poolBadgeCooling: 'Rate limited or cooling down — not dispatchable now',
        poolBadgeTimeout: 'Last test timed out',
        poolBadgeUnverified: 'Not tested yet — not dispatchable now',
        poolBadgeFailed: 'Last test failed',
        poolBadgeOffline: 'No longer in the provider catalog',
        poolBadgeDeepFailed: 'Deep probe failed within 24h',
        poolBadgeProviderMissing: 'Provider not configured',
        poolBadgeProviderDisabled: 'Provider is switched off',
        poolBadgeNotAvailable: 'Not available now',
        poolBadgePausedManual: 'Paused manually (still in the pool)',
        poolBadgePausedAuto: 'Auto-paused after a failure (still in the pool; retry and pass a live test to use it)',
        poolBadgePausedUnknown: 'Paused for an unknown reason (still in the pool)',
        poolBadgeGlobalManual: 'Global switch turned off manually',
        poolBadgeGlobalAuto: 'Global switch turned off by health checks',
        poolBadgeGlobalUnknown: 'Global switch is off',
        poolActionPause: 'Pause',
        poolActionResume: 'Resume',
        poolActionRetry: 'Retry',
        poolActionRemove: 'Remove',
        poolActionAdd: 'Add',
        poolActionBlocked: 'Unavailable',
        poolActionConfirmRemove: 'Confirm removal',
        poolActionCancel: 'Cancel',
        poolTitlePause: 'Pause this model (it stays in the pool, nothing is removed)',
        poolTitleResume: 'Resume this model locally (it stays in the pool)',
        poolTitleRetry: 'Retry and test (dispatchable only after a pass)',
        poolTitleRemove: 'Remove from this pool (asks for confirmation)',
        poolTitleAdd: 'Add to this pool (still needs a passing test to become available)',
        poolTitleBlocked: 'Cannot act yet: the global switch is off, the model is not in the pool, or the pause reason is unknown',
        poolTitleDefaultOn: 'Turn the global switch on (shown as available only after a passing test)',
        poolTitleDefaultOff: 'Turn the global switch off (skipped by the picker and by automatic switching)',
        poolBatchPause: 'Pause the {n} filtered',
        poolBatchResume: 'Resume the {n} filtered',
        poolBatchRetry: 'Retry the {n} filtered',
        poolRemoveConfirm: 'Remove the {n} models below from this pool? They will no longer belong to it; pausing alone never removes them.',
        poolRetainedHint: 'Pausing only disables the model locally; it stays in the pool and can be resumed or retried.',
        poolStatusEnabled: 'Enabled',
        poolStatusPaused: 'Paused (in pool)',
        poolStatusAutoPaused: 'Auto-paused',
        poolStatusManualPaused: 'Manually paused',
        poolStatusUnavailable: 'Enabled but unavailable',
        poolStatusDisabled: 'Switched off',
        poolStatusGlobal: 'Global switch off',
        poolSaved: 'Saved: pool {name} has {n} enabled · {total} members · {ok} available now',
        poolSavedUnknown: 'Submitted; no pool snapshot came back, so the save cannot be confirmed yet',
        poolNoticeAccepted: 'Submitted “{action}” for {n} models; no pool snapshot yet to confirm the result',
        poolNoticePaused: 'Pause submitted: the pool now lists {n} paused or switched-off models (including earlier ones), {enabled} enabled · {total} members · {ok} available now',
        poolNoticeResumedAll: 'Locally re-enabled {n} models; real availability still depends on live tests',
        poolNoticeResumedSome: 'Locally re-enabled {n} models; the other {rest} are still disabled',
        poolNoticeNotResumed: 'No confirmed recovery: the {rest} requested models are still disabled',
        poolNoticeRetryRecovered: 'After the retry, {n} recovered locally ({verified} passed tests · {failed} failed · {retried} retried · {pending} pending); the available count alone shows dispatchable models',
        poolNoticeRetryNone: 'Still not recovered: {rest} models remain unavailable ({verified} passed · {failed} failed · {retried} retried · {pending} pending)',
        poolNoticeRetryPending: '{pending} models are still being tested, so there is no recovery evidence yet; {retried} retried, {rest} still unconfirmed',
        poolNoticeAdded: 'Confirmed {n} models added to this pool ({rest} not confirmed); being in the pool does not mean available — {ok} available now, live tests must pass first',
        poolNoticeAddNone: 'No models were confirmed added ({n} requested); check that the candidates are still outside the pool and usable',
        poolNoticeRemoved: 'Removed {n} models from this pool; the other {rest} stay',
        poolNoticeRemovedAll: 'Removed {n} models from this pool',
        poolNoticeNotRemoved: 'Nothing was removed: {n} models remain in the pool',
        poolNoticeRemoveRequested: 'Removal of {n} models submitted; no pool snapshot came back, so the result is unconfirmed',
        poolNoticeUnconfirmed: 'Submitted; the returned snapshot cannot confirm the requested change',
        poolNoticeDefaultOn: 'Requested turning on {n} global switches; rows show available only after a passing test',
        poolNoticeDefaultOff: 'Requested turning off {n} global switches; the picker and automatic switching skip them',
        poolAddTitle: 'Candidates you can add',
        poolAddHint: 'These candidates are outside the pool and marked usable by the server; a health test must still pass before dispatch',
        poolNoAddable: 'No candidates to add',
        poolBatchOn: 'Turn the {n} filtered on',
        poolBatchOff: 'Turn the {n} filtered off',
        poolToggleAllOn: 'Turn all on ({n})',
        poolToggleAllOff: 'Turn all off ({n})',
        poolToggling: 'Applying…',
        switchTitle: 'Feature switches',
        switchSubtitle:
          'Each capability can be turned on or off independently. Turning one off only changes this plugin; no host setting is written and no restart is needed.',
        switchFailover: 'Automatic model switching',
        switchFailoverHint: 'Rate limits, exhausted quota, timeouts and call failures move the turn to the next usable model in the pool.',
        switchContinue: 'Continue after failure',
        switchContinueHint: 'When output hits the token cap, or a turn is cut off by a network/upstream failure, a “continue” message is sent automatically.',
        switchScan: 'Scheduled health checks',
        switchScanHint: 'Probes every provider model every 6 hours. Off means probing only when you press “Test all”.',
        switchOn: 'On',
        switchOff: 'Off',
        poolSearchPlaceholder: 'Search model or provider…',
        poolAllProviders: 'All providers ({n})',
        poolStatusUsable: 'Available now',
        poolStatusSelected: 'Enabled only',
        poolStatusUnselected: 'Not enabled (paused or off)',
        poolStatusAll: 'Any status',
        poolSortTier: 'Sort by strength',
        poolSortLatency: 'Sort by latency',
        poolSortName: 'Sort by name',
        poolBatchAdd: 'Add the {n} filtered',
        poolBatchAddSelected: 'Add selected ({n})',
        poolBatchRemove: 'Remove the {n} filtered',
        poolBatchRemoveSelected: 'Remove selected ({n})',
        poolShowing: 'Showing {shown}/{total}',
        poolEnforceOn: 'pool-only enforced',
        poolAutoOn: 'auto forced for this pool',
        poolFlagAuto: 'Force auto switching',
        poolFlagEnforce: 'Block out-of-pool models',
        poolFlagTier: 'Prefer same tier',
        poolFlagsHint:
          '"Force auto switching" = sessions in this pool are always routed by the plugin; "Block out-of-pool models" = the request layer replaces an out-of-pool model with a pool member; "Prefer same tier" = failover looks inside the same tier (±1) first.',
        poolEmpty: 'This pool has no members yet. Add an eligible candidate below, or run “Test all” above first',
        poolNoMatch: 'No model matches the filters',
        poolShowMore: 'Show {rest} more',
        poolBadName: 'Pool name allows letters (any language), digits, dot, underscore or dash, 1–32 chars',
        poolCreated: 'Created and switched to pool {name}; filter and add models below',
        bridgeTitle: 'Side bridge',
        bridgeSubtitle:
          'Models that pass a test in Model Health are the candidate pool of this OpenAI-compatible endpoint — no separate list. It takes over when the main pool is throttled or credentials fail',
        bridgeHealthy: '{n} candidates across {p} providers',
        bridgeCalls: '{calls} requests this run · {ok} ok · {fail} failed',
        bridgeTools: '{req} tool requests · {n} tool calls',
        bridgeLastNone: 'No request has gone through the bridge yet in this run',
        bridgeLast: 'Last served: {model} · {time}',
        bridgeTest: 'Test',
        bridgeTesting: 'Testing…',
        bridgeTestOk: 'OK: {model} · {ms}ms · {content}',
        bridgeTestFail: 'Failed: {model} · {error}',
        bridgeProviders: 'Candidates from',
        fwdTitle: 'Local forwarder (OpenAI compatible)',
        fwdSubtitle: 'Give every local tool one base URL to call these models.',
        fwdListening: 'Listening',
        fwdStopped: 'Stopped',
        fwdStart: 'Start',
        fwdStop: 'Stop',
        fwdListenAddr: 'Listen address',
        fwdPort: 'Port',
        fwdPortHint: '0 = pick a free port; it is pinned to the real one after the first bind, so restarts do not move it.',
        fwdApply: 'Apply',
        fwdSaved: 'Saved',
        fwdApp: 'App',
        fwdApiKey: 'API Key',
        fwdShow: 'Show',
        fwdHide: 'Hide',
        fwdCopy: 'Copy',
        fwdCopied: 'Copied',
        fwdCopyFailed: 'Copy failed — select it manually',
        fwdRegenerate: 'Regenerate',
        fwdConfirm: 'Confirm',
        fwdRegenConfirm: 'Click again to confirm: the old key stops working immediately',
        fwdRegenDone: 'New key generated',
        fwdSample: 'Example',
        fwdCopySample: 'Copy example',
        fwdLanTitle: 'LAN access',
        fwdLanSubtitle: 'Let other devices on this network use this port. Off by default.',
        fwdLanEnable: 'Enable LAN',
        fwdLanDisable: 'Disable LAN',
        fwdLanSaved: 'LAN settings updated',
        fwdLanPort: 'LAN port',
        fwdLanPortHint: '0 = automatic',
        fwdLanApply: 'Apply',
        fwdLanAddress: 'LAN address',
        fwdLanOther: 'Other addresses: {list}',
        fwdLanKey: 'LAN Key',
        fwdLanWarning:
          'Anyone who can reach this machine can spend your model quota with this key. Only enable it on a network you trust, and restrict sources with a firewall if needed.',
        fwdPortError: 'Could not listen: {error}',
        fwdNotListening: 'not listening',
        consumersTitle: 'Attached clients',
        consumersSubtitle:
          'Who is using this plugin: plugins (in-process attach), HTTP callers, the side bridge. Every call is recorded; idle for 30 days and it expires',
        consumersSummary: '{total} attached · {active} active in the last 5 minutes',
        consumersEmpty: 'Nothing attached yet. Plugins use inject + attach(); external apps send ?client=name or an x-mh-client header',
        consumersCalls: '{n} calls',
        title: 'Model Health',
        subtitle:
          'Press “Test all” to pull each provider’s model list, fill in context and other parameters from the vendor, and verify connectivity. Models that fail are switched off and stay out of the picker. Opening this page never tests anything.',
        testAll: 'Test all',
        testing: 'Testing…',
        testingProgress: 'Testing {done}/{total}',
        preparing: 'Listing models…',
        enabledCount: 'Enabled {enabled}/{total}',
        progText: 'Tested {done}/{total} · {pct}%',
        progCurrent: 'Testing {current}',
        progElapsed: 'Elapsed {elapsed}',
        progDone: 'Finished: {done}/{total} in {elapsed}',
        refresh: 'Refresh',
        never: 'Not tested yet',
        lastRun: 'Last test: {time}',
        providerOk: '{ok}/{total} reachable',
        providerEmpty: 'This provider advertises no models',
        providerError: 'Could not read the model catalog: {message}',
        pull: 'Pull config',
        pullAndTest: 'Test',
        pulling: 'Pulling…',
        pulled: 'Configured {count} models from upstream',
        pulledDropped: ', removed {count} models upstream no longer lists',
        manual: 'manual',
        stateOk: 'OK',
        stateInvalid: 'Rejected',
        stateThrottled: 'Rate limited',
        stateTimeout: 'Timeout',
        stateError: 'Error',
        stateUnknown: 'Untested',
        stateUnchecked: 'Unchecked (no key)',
        enabled: 'Enabled',
        disabled: 'Off',
        loadFailed: 'Load failed: {message}',
        empty: 'No models to test',
        ctxWindow: 'ctx {n}',
        pullHint: 'This provider has no models configured yet: “Pull config” fills them in from upstream, context window included.',
        autoNote: 'A new session also triggers one throttled test (every {minutes} min).',
        addTitle: 'Adding another provider?',
        addHint:
          'Every provider needs its own adapter plugin; a config entry alone cannot introduce one. Install that vendor’s adapter from the plugin market and it shows up in the list above, where it is pulled and tested the same way.',
      },
    }

    const CSS = `
/* [@ 2026-10-28T02:26:00+08:00 | 卡片禁收缩,滚动条压缩裁切,外部应用池消失修复 | 修复 | client.js#L134-L152 | 关联:PetPool#L573-L652]
   根因：.mh-root 是纵向 flex 容器，子项默认 flex-shrink:1；.mh-card 又有 overflow:hidden——
   CSS 里 flex 子项的自动最小尺寸（min-height:auto）在 overflow 非 visible 时解析为 0，
   内容溢出触发滚动时卡片会被压到 0 高、内容被裁掉，最底部的模型池最先消失。
   修法：所有直接子项 flex:0 0 auto，高度只由内容决定，溢出交给宿主滚动容器。 */
.mh-root { display:flex; flex-direction:column; gap:16px; color: var(--dsw-alias-label-primary); }
.mh-root > * { flex: 0 0 auto; }
.mh-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
.mh-title { font-size:15px; font-weight:600; line-height:1.4; }
.mh-sub { margin-top:4px; font-size:12px; line-height:1.6; color: var(--dsw-alias-label-tertiary); max-width:56ch; }
.mh-meta { margin-top:6px; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.mh-actions { display:flex; gap:8px; flex:none; }
.mh-btn { height:30px; padding:0 14px; border-radius:9px; font-size:12px; font-weight:500; cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.mh-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.mh-btn:disabled { opacity:.55; cursor:default; }
.mh-btn-primary { border-color: transparent; background: var(--dsw-static-deepseek-500, #4d6bfe); color: #fff; }
.mh-btn-primary:hover:not(:disabled) { background: var(--dsw-static-deepseek-600, #3f5ae0); }
.mh-btn-sm { height:26px; padding:0 10px; font-size:11px; }
.mh-card { border:1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius:13px; overflow:hidden; }
/* 外部应用模型区上移到页面顶部后，检测通过的模型可能有几十个（实测 57），必须限高内滚，
   否则厂商清单会被整个顶出屏幕。这里是普通块级滚动容器，不参与 .mh-root 的 flex 分配。 */
.mh-pet-rows { max-height:320px; overflow-y:auto; }
/* 模型池面板：池切换 / 搜索 / 厂商筛选 / 状态筛选 / 批量勾选。
   用户点名过「几百个模型、几十个厂商时不可能是滚动查找」，
   所以筛选条必须始终在列表上方、不随滚动消失。 */
.mh-pool-tabs { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:10px 14px;
  border-bottom:1px solid var(--dsw-alias-border-l1); }
.mh-pool-tab { height:28px; padding:0 10px; border-radius:8px; font-size:12px; cursor:pointer;
  display:inline-flex; align-items:center; gap:6px; border:1px solid var(--dsw-alias-border-l2);
  background:transparent; color: var(--dsw-alias-label-secondary); }
.mh-pool-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
.mh-pool-tab[aria-pressed='true'] { border-color: var(--dsw-static-deepseek-500, #4d6bfe);
  color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.mh-pool-tab-count { font-size:10px; color: var(--dsw-alias-label-tertiary); }
.mh-pool-new { width:132px; flex:none; }
.mh-pool-del { flex:none; }
.mh-pool-del:disabled { opacity:.45; cursor:not-allowed; }
.mh-switch-rows { display:flex; flex-direction:column; }
.mh-switch-row { display:flex; align-items:center; gap:12px; padding:10px 14px;
  border-top:1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.18)); }
.mh-switch-row:first-child { border-top:none; }
.mh-switch-copy { flex:1 1 auto; min-width:0; }
.mh-switch-name { font-size:12px; color: var(--dsw-alias-label-primary); }
.mh-switch-hint { font-size:11px; line-height:1.5; color: var(--dsw-alias-label-tertiary); margin-top:2px; }
.mh-switch-row .mh-btn { flex:none; min-width:64px; }
.mh-switch-row .mh-btn[data-on='0'] { color: var(--dsw-alias-label-tertiary); }
.mh-pool-filters { display:flex; gap:8px; flex-wrap:wrap; align-items:center; padding:10px 14px;
  border-bottom:1px solid var(--dsw-alias-border-l1); }
.mh-pool-search { flex:1 1 200px; min-width:140px; }
.mh-pool-select { flex:none; max-width:190px; }
.mh-pool-count { padding:8px 14px 0; }
.mh-pool-settings { display:flex; gap:16px; flex-wrap:wrap; padding:10px 14px 0; }
.mh-pool-flag { display:inline-flex; align-items:center; gap:8px; font-size:12px;
  color: var(--dsw-alias-label-secondary); cursor:pointer; }
.mh-pool-more { display:flex; justify-content:center; padding:10px 14px;
  border-top:1px solid var(--dsw-alias-border-l1); }
.mh-card-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px;
  background: var(--dsw-alias-bg-layer-2); border-bottom:1px solid var(--dsw-alias-border-l1); flex-wrap:wrap; }
.mh-provider { font-size:13px; font-weight:600; }
.mh-pmeta { font-size:11px; color: var(--dsw-alias-label-tertiary); margin-top:3px; line-height:1.5; }
.mh-row { display:flex; align-items:center; gap:12px; padding:10px 14px; border-top:1px solid var(--dsw-alias-border-l1); }
.mh-row:first-of-type { border-top:none; }
.mh-model { flex:1; min-width:0; }
.mh-model-name { font-size:13px; line-height:1.4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-model-id { margin-top:2px; font-size:11px; color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsh-font-family-code, ui-monospace, monospace); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-badge { font-size:11px; padding:2px 8px; border-radius:999px; white-space:nowrap; border:1px solid transparent; flex:none; }
.mh-ok { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.mh-bad { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.mh-warn { color: var(--dsw-alias-state-warn-primary, #d88600); border-color: var(--dsw-alias-state-warn-primary, #d88600); }
.mh-unknown { color: var(--dsw-alias-label-tertiary); border-color: var(--dsw-alias-border-l2); }
.mh-detail { font-size:11px; color: var(--dsw-alias-label-tertiary); max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:none; }
.mh-switch { position:relative; flex:none; width:34px; height:20px; padding:0; border:none; border-radius:999px; cursor:pointer;
  background: var(--dsw-alias-fill-l2); transition: background .15s; }
.mh-switch[aria-checked='true'] { background: var(--dsw-static-deepseek-500, var(--dsw-alias-brand-primary)); }
.mh-knob { position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%;
  background: var(--dsw-alias-switch-thumb, #fff); transition: transform .15s; }
.mh-switch[aria-checked='true'] .mh-knob { transform: translateX(14px); }
.mh-input { height:30px; padding:0 10px; border-radius:8px; border:1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size:12px; }
.mh-kv { display:flex; align-items:center; gap:10px; padding:7px 14px;
  border-top:1px solid var(--dsw-alias-border-l1); }
.mh-kv-label { flex:0 0 84px; font-size:12px; color: var(--dsw-alias-label-secondary); }
.mh-kv-value { flex:1; min-width:0; display:flex; align-items:center; gap:6px; justify-content:flex-start; }
.mh-kv-value .mh-mono { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-mono { font-family: var(--dsh-font-family-code, ui-monospace, monospace); font-size:12px;
  color: var(--dsw-alias-label-primary); }
.mh-chip { font-size:11px; padding:2px 9px; border-radius:999px; white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-tertiary); }
.mh-chip-ok { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
pre.mh-code { margin:6px 0 0; white-space:pre-wrap; word-break:break-all; resize:none; }
.mh-code { width:100%; box-sizing:border-box; padding:10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font-family: var(--dsh-font-family-code, ui-monospace, monospace); font-size:11px; line-height:1.5; resize:vertical; }
.mh-prog { display:flex; flex-direction:column; gap:6px; padding:10px 12px; border-radius:10px;
  background: var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); }
.mh-prog-head { display:flex; align-items:center; justify-content:space-between; gap:12px; font-size:12px;
  color: var(--dsw-alias-label-secondary); flex-wrap:wrap; }
.mh-bar { height:6px; border-radius:999px; background: var(--dsw-alias-fill-l2); overflow:hidden; }
.mh-bar-fill { height:100%; border-radius:999px; background: var(--dsw-static-deepseek-500, #4d6bfe);
  transition: width .3s ease; }
.mh-bar-indeterminate { background: linear-gradient(90deg, transparent, var(--dsw-static-deepseek-500, #4d6bfe), transparent);
  background-size: 50% 100%; animation: mh-slide 1.1s linear infinite; }
@keyframes mh-slide { from { background-position: -50% 0; } to { background-position: 150% 0; } }
.mh-prog-wrap { display:flex; align-items:center; gap:8px; flex:1; min-width:140px; align-self:center; }
.mh-prog-inline { width:140px; flex:none; height:8px; border-radius:999px;
  background: var(--dsw-alias-fill-l2);
  border:1px solid var(--dsw-alias-border-l2); overflow:hidden; box-sizing:border-box; }
.mh-prog-count { font-size:11px; color: var(--dsw-alias-label-tertiary); white-space:nowrap;
  font-variant-numeric: tabular-nums; }
.mh-count { font-size:11px; color: var(--dsw-alias-label-tertiary); white-space:nowrap;
  align-self:center; font-variant-numeric: tabular-nums; }
.mh-notice { padding:9px 12px; border-radius:9px; font-size:12px; line-height:1.55;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2);
  border-left:3px solid var(--dsw-static-deepseek-500, var(--dsw-alias-brand-primary)); }
.mh-error { color: var(--dsw-alias-state-error-primary); }
/* 「自动」开关：挂在输入框左侧模式区（GenUI / 专家那一排）。
   三条硬约束（用户点名）：
     1) 颜色/字号/圆角全部走宿主主题变量，看起来就是宿主自己的工具条按钮；
     2) 宽度自适应：工具条变窄时折叠成状态点，绝不挤压或覆盖官方模型选择器；
     3) 关闭时不改变宿主任何控件（锁只作用于开启期间）。 */
.mh-auto-model { display:inline-flex; align-items:center; justify-content:center; gap:5px;
  height:24px; padding:0 9px; margin:0; border-radius:var(--dsw-radius-4, 8px);
  font-family:inherit; font-size:12px; font-weight:500; line-height:1; letter-spacing:0;
  cursor:pointer; white-space:nowrap; flex:0 0 auto; min-width:0; max-width:100%;
  box-sizing:border-box; border:1px solid transparent;
  background: var(--dsw-alias-button-tool-bar-fill-invisible, transparent);
  color: var(--dsw-alias-label-secondary);
  transition: background .15s, border-color .15s, color .15s; }
.mh-auto-model:hover:not(:disabled) {
  background: var(--dsw-alias-button-tool-bar-hover, var(--dsw-alias-interactive-bg-hover)); }
.mh-auto-model:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.mh-auto-model:disabled { opacity:.6; cursor:default; }
.mh-auto-model[aria-pressed='true'] {
  border-color: var(--dsw-alias-button-ghost-active-border, transparent);
  background: var(--dsw-alias-button-ghost-active-fill, var(--dsw-alias-interactive-bg-active));
  color: var(--dsw-alias-label-primary); }
.mh-auto-label { overflow:hidden; text-overflow:ellipsis; }
.mh-auto-dot { width:6px; height:6px; border-radius:50%; background:currentColor; opacity:.5; flex:none; }
.mh-auto-model[aria-pressed='true'] .mh-auto-dot {
  opacity:1; background: var(--dsw-alias-state-success-primary, currentColor);
  animation: mh-auto-pulse 1.8s ease-in-out infinite; }
@keyframes mh-auto-pulse { 0%,100% { opacity:1; } 50% { opacity:.35; } }
/* 折叠态：只留状态点，固定 22px —— 窄输入框下列即使多也不会把邻居挤走 */
.mh-auto-model.mh-auto-compact { width:22px; padding:0; gap:0; }
.mh-auto-model.mh-auto-compact .mh-auto-label { display:none; }
@media (prefers-reduced-motion: reduce) {
  .mh-auto-model[aria-pressed='true'] .mh-auto-dot { animation:none; }
}
/* 自动按钮菜单：会话级模型池选择。挂在 body 下、position:fixed，样式只用主题变量，跟随明暗主题。 */
.mh-auto-wrap { position:relative; display:inline-flex; flex:0 0 auto; min-width:0; }
.mh-auto-portal { position:static; width:0; height:0; overflow:visible; }
.mh-auto-menu { position:fixed; z-index:1100; width:272px; pointer-events:auto;
  max-height:min(60vh, 340px); overflow:auto; padding:6px; box-sizing:border-box;
  border-radius:12px; border:1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  box-shadow: 0 12px 30px rgba(0,0,0,.18); }
.mh-auto-menu-head { display:flex; align-items:center; justify-content:space-between; gap:8px;
  padding:6px 8px; font-size:12px; color: var(--dsw-alias-label-secondary); }
.mh-auto-menu-label { padding:8px 8px 4px; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.mh-auto-item { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%;
  padding:7px 8px; box-sizing:border-box; border:0; border-radius:8px; background:transparent;
  color:inherit; font-family:inherit; font-size:12px; text-align:left; cursor:pointer; }
.mh-auto-item:hover:not(:disabled) { background: var(--dsw-alias-fill-l2); }
.mh-auto-item[data-active='1'] { color: var(--dsw-static-deepseek-500, #4d6bfe); font-weight:600; }
.mh-auto-item:disabled { opacity:.55; cursor:default; }
.mh-auto-item-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-auto-item-meta { flex:none; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.mh-auto-item[data-active='1'] .mh-auto-item-meta { color: inherit; }
/* 开关本体：这一行是「开/关」而不是「选一项」，所以画一个真开关，
   否则只看得到一行灰字（已关闭），用户会以为这里没有可点的控件。 */
.mh-auto-item-state { flex:none; display:inline-flex; align-items:center; gap:8px; }
.mh-auto-switch { position:relative; flex:none; width:30px; height:17px; border-radius:999px;
  background: var(--dsw-alias-fill-l2); border:1px solid var(--dsw-alias-border-l2);
  box-sizing:border-box; transition: background .15s ease, border-color .15s ease; }
.mh-auto-switch[data-on='1'] {
  background: var(--dsw-static-deepseek-500, #4d6bfe);
  border-color: var(--dsw-static-deepseek-500, #4d6bfe); }
.mh-auto-knob { position:absolute; top:2px; left:2px; width:11px; height:11px; border-radius:50%;
  background: var(--dsw-alias-bg-layer-1, #fff); transition: transform .15s ease; }
.mh-auto-switch[data-on='1'] .mh-auto-knob { transform: translateX(13px); }
.mh-auto-switch[data-forced='1'] { opacity:.65; }
.mh-auto-empty { padding:6px 8px; font-size:11px; line-height:1.6; color: var(--dsw-alias-label-tertiary); }
/* 会话内「模型已自动切换」提示：只在真的切换过之后出现，12 秒后自动收起。
   放在输入框上方的 dock 区，不占输入框工具条的横向空间，因此不会遮挡任何按钮。 */
.mh-switchbar { display:flex; align-items:center; gap:6px; max-width:100%; min-width:0; overflow:hidden; }
.mh-switch-chip { display:inline-flex; align-items:center; gap:6px; max-width:100%; min-width:0;
  height:22px; padding:0 9px; border-radius:999px; box-sizing:border-box;
  font-family:inherit; font-size:11px; line-height:1;
  border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary); cursor:pointer; }
.mh-switch-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }
.mh-switch-text { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-switch-chip[data-tone='warn'] { border-color: var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
/* 模型池：保留成员行 + 显式暂停/恢复/重试/移出确认，不把「已选」当「可用」。 */
.mh-pool-row { align-items:flex-start; flex-wrap:wrap; }
.mh-pool-detail { font-size:11px; line-height:1.5; color: var(--dsw-alias-label-tertiary); margin-top:2px; overflow-wrap:anywhere; }
.mh-pool-actions { display:inline-flex; align-items:center; gap:8px; flex:none; margin-left:auto; }
.mh-pool-actions .mh-btn { flex:none; }
.mh-pool-confirm { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:10px 14px;
  border-top:1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
.mh-pool-confirm-text { flex:1 1 220px; min-width:0; font-size:11px; line-height:1.5; color: var(--dsw-alias-state-warn-primary, #d88600); }
.mh-pool-add { padding:10px 14px 0; border-top:1px solid var(--dsw-alias-border-l1); }
.mh-pool-add-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
.mh-pool-add-actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.mh-check { width:15px; height:15px; flex:none; cursor:pointer; accent-color: var(--dsw-static-deepseek-500, var(--dsw-alias-brand-primary)); }
.mh-pool-add-title { font-size:12px; font-weight:600; color: var(--dsw-alias-label-primary); }
.mh-pool-add-note { font-size:11px; line-height:1.5; color: var(--dsw-alias-label-tertiary); padding:4px 0 6px; }
.mh-pool-add .mh-row { padding:8px 0; border-top:1px solid var(--dsw-alias-border-l1); }
`

    async function request(path, init) {
      const res = await fetch(API + path, { headers: { 'content-type': 'application/json' }, ...init })
      const text = await res.text()
      let payload
      try {
        payload = text ? JSON.parse(text) : {}
      } catch {
        payload = { error: text.slice(0, 200) }
      }
      if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`)
      return payload
    }

    const formatTime = (ms) => {
      if (!ms) return ''
      try {
        return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    const formatElapsed = (ms) => {
      const total = Math.max(0, Math.round(ms / 1000))
      if (total < 60) return total + ' 秒'
      return Math.floor(total / 60) + " 分 " + (total % 60) + " 秒"
    }
    const formatCtx = (n) => (n >= 1000000 ? `${Math.round(n / 100000) / 10}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n))

    const STATE_LABEL = {
      ok: 'stateOk',
      invalid: 'stateInvalid',
      throttled: 'stateThrottled',
      timeout: 'stateTimeout',
      error: 'stateError',
      unknown: 'stateUnknown',
      unchecked: 'stateUnchecked',
    }
    const STATE_TONE = { ok: 'mh-ok', invalid: 'mh-bad', throttled: 'mh-warn', timeout: 'mh-warn', error: 'mh-bad', unknown: 'mh-unknown' }

    function Panel(props) {
      const t = props.t ?? ((key) => key)
      const [snapshot, setSnapshot] = useState(null)
      const [busy, setBusy] = useState(false)
      const [pulling, setPulling] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const pollRef = useRef(null)

      const stopPoll = useCallback(() => {
        if (pollRef.current) {
          clearInterval(pollRef.current)
          pollRef.current = null
        }
      }, [])

      // 打开页面只读状态，绝不触发检测
      const load = useCallback(async () => {
        try {
          const next = await request('/state')
          setSnapshot(next)
          setError('')
          return next
        } catch (failure) {
          setError(String(failure.message ?? failure))
          return null
        }
      }, [])

      const startPoll = useCallback(() => {
        stopPoll()
        pollRef.current = setInterval(async () => {
          const next = await load()
          if (next && !next.running) {
            stopPoll()
            setBusy(false)
          }
        }, 1200)
      }, [load, stopPoll])

      useEffect(() => {
        load()
        return stopPoll
      }, [load, stopPoll])

      // 面板打开时若检测已在运行（例如新会话触发的自动检测），也要持续刷新
      useEffect(() => {
        if (snapshot?.running) {
          if (!pollRef.current) startPoll()
        } else {
          stopPoll()
        }
      }, [snapshot?.running, startPoll, stopPoll])

      const test = async (providerId) => {
        setBusy(true)
        setNotice('')
        try {
          await request('/test', { method: 'POST', body: JSON.stringify(providerId ? { providerId } : {}) })
          startPoll()
        } catch (failure) {
          setError(String(failure.message ?? failure))
          setBusy(false)
        }
      }

      const pull = async (providerId) => {
        setPulling(providerId)
        setNotice('')
        try {
          const next = await request('/discover', { method: 'POST', body: JSON.stringify({ providerId }) })
          setSnapshot(next)
          const outcome = (next.results ?? []).find((r) => r.providerId === providerId) ?? {}
          if (outcome.error) setError(String(outcome.error))
          else if (outcome.configured !== undefined) {
            const dropped = (outcome.dropped ?? []).length
            setNotice(t('pulled', { count: outcome.configured }) + (dropped ? t('pulledDropped', { count: dropped }) : ''))
          } else if (outcome.skipped) {
            setNotice(`${providerId}: ${outcome.skipped}`)
          }
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setPulling('')
        }
      }

      // 乐观更新：点下开关立刻翻转本地状态，再用服务端快照校正；失败则重新拉取真实状态。
      const applyEnabledLocal = (providerId, ids, enabled) => {
        const wanted = new Set(ids)
        setSnapshot((prev) => {
          if (!prev || !Array.isArray(prev.providers)) return prev
          return {
            ...prev,
            providers: prev.providers.map((provider) => provider.id !== providerId
              ? provider
              : {
                  ...provider,
                  models: provider.models.map((model) => wanted.has(model.id) ? { ...model, enabled, pending: true } : model),
                }),
          }
        })
      }

      const toggle = async (providerId, modelId, enabled) => {
        applyEnabledLocal(providerId, [modelId], enabled)
        try {
          const next = await request('/toggle', { method: 'POST', body: JSON.stringify({ providerId, modelId, enabled }) })
          setSnapshot(next)
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
          await load()
        }
      }

      const toggleProvider = async (providerId, enabled) => {
        const provider = (snapshot?.providers ?? []).find((item) => item.id === providerId)
        if (!provider) return
        const ids = provider.models
          .filter((model) => model.configured !== false && Boolean(model.enabled) !== enabled)
          .map((model) => model.id)
        if (ids.length === 0) return
        applyEnabledLocal(providerId, ids, enabled)
        setNotice(t('poolToggling'))
        try {
          const keys = ids.map((id) => providerId + '/' + id)
          await request('/toggle', { method: 'POST', body: JSON.stringify({ keys, enabled }) })
          await load()
          setNotice(t(enabled ? 'poolNoticeDefaultOn' : 'poolNoticeDefaultOff', { n: ids.length }))
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
          await load()
        }
      }

      const providers = snapshot?.providers ?? []
      const lastRun = snapshot?.lastRunAt
      const running = Boolean(snapshot?.running) || busy
      const progress = snapshot?.progress ?? null
      const totals = snapshot?.totals ?? null
      const listing = Boolean(progress && progress.active && progress.phase === 'listing')
      const unknownTotal = !progress || !(progress.total > 0)
      const indeterminate = listing || unknownTotal
      const runningLabel = listing
        ? t('preparing')
        : progress && progress.active && progress.total > 0
          ? t('testingProgress', { done: progress.done, total: progress.total })
          : t('testing')

      return h(
        'div',
        { className: 'mh-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'mh-head' },
          h(
            'div',
            null,
            h('div', { className: 'mh-title' }, t('title')),
            h('div', { className: 'mh-sub' }, t('subtitle')),
            h(
              'div',
              { className: 'mh-meta' },
              lastRun ? t('lastRun', { time: formatTime(lastRun) }) : t('never'),
              snapshot?.settings?.filterCatalog ? ' · 过滤已开启' : ' · 过滤已关闭',
              snapshot?.settings?.autoTestOnSession
                ? ` · ${t('autoNote', { minutes: snapshot.settings.throttleMinutes })}`
                : '',
            ),
          ),
          h(
            'div',
            { className: 'mh-actions' },
            h('button', { className: 'mh-btn mh-btn-primary', disabled: running, onClick: () => test() }, running ? runningLabel : t('testAll')),
            h('button', { className: 'mh-btn', disabled: running, onClick: () => load() }, t('refresh')),
            running
              ? null
              : h('span', { className: 'mh-count' }, totals ? t('enabledCount', { enabled: totals.enabled, total: totals.total }) : ''),
            running
              ? h(
                  'div',
                  { className: 'mh-prog-wrap' },
                  h(
                    'div',
                    { className: 'mh-prog-inline' },
                    h('div', {
                      className: indeterminate ? 'mh-bar-fill mh-bar-indeterminate' : 'mh-bar-fill',
                      style: {
                        width: indeterminate
                          ? '100%'
                          : (progress && progress.total > 0
                              ? Math.min(100, Math.round((progress.done / progress.total) * 100))
                              : 0) + '%',
                      },
                    }),
                  ),
                  h(
                    'span',
                    { className: 'mh-count' },
                    totals ? t('enabledCount', { enabled: totals.enabled, total: totals.total }) : '',
                  ),
                  h(
                    'span',
                    { className: 'mh-prog-count' },
                    listing
                      ? t('preparing')
                      : unknownTotal
                        ? (progress ? progress.done : 0) + ' / —'
                        : (progress ? progress.done : 0) + '/' + progress.total,
                  ),
                )
              : null,
          ),
        ),
        error ? h('div', { className: 'mh-notice mh-error' }, t('loadFailed', { message: error })) : null,
        notice ? h('div', { className: 'mh-notice' }, notice) : null,
        // [@ 2026-10-28T23:58:00+08:00 | 外部应用区上移,一键检测下方,检测驱动自动入区 | 项目 | client.js#L427-L432]
        // 顺序按用户要求：紧接标题/一键检测，先看外部应用池，再看厂商清单。
        h(ModelPools, { key: 'model-pools', t }),
        h(FeatureSwitches, { key: 'feature-switches', t }),
        h(BridgePanel, { key: 'bridge', t }),
        h(Consumers, { key: 'consumers', t }),
        h(
          'div',
          { className: 'mh-card', key: 'add-note' },
          h(
            'div',
            { style: { padding: '12px 14px' } },
            h('div', { className: 'mh-provider' }, t('addTitle')),
            h('div', { className: 'mh-pmeta' }, t('addHint')),
          ),
        ),
        snapshot && providers.length === 0 ? h('div', { className: 'mh-notice' }, t('empty')) : null,
        providers.map((provider) => {
          // [@ 2026-11-17T23:39:00+08:00 | 行内「可用」与外部应用候选同口径 | 修复 | client.js#L487"]
          // 可用 = 探测通过 且 厂商目录里还在（enabled 已经包含这两条），
          // 否则面板说可用、外部应用池里却没有它，两个数又对不上。
          const okCount = provider.models.filter((model) => model.state === 'ok' && model.enabled).length
          return h(
            'div',
            { className: 'mh-card', key: provider.id },
            h(
              'div',
              { className: 'mh-card-head' },
              h(
                'div',
                { style: { minWidth: 0 } },
                h('div', { className: 'mh-provider' }, provider.name),
                h(
                  'div',
                  { className: 'mh-pmeta' },
                  provider.models.length === 0 ? t('providerEmpty') : t('providerOk', { ok: okCount, total: provider.models.length }),
                  provider.configuredCount ? ` · 已按上游配置 ${provider.configuredCount} 个` : '',
                  provider.lastRunAt ? ` · ${t('lastRun', { time: formatTime(provider.lastRunAt) })}` : '',
                ),
                provider.error ? h('div', { className: 'mh-pmeta mh-error' }, t('providerError', { message: provider.error })) : null,
                provider.configurable && provider.models.length === 0
                  ? h('div', { className: 'mh-pmeta' }, t('pullHint'))
                  : null,
              ),
              h(
                'div',
                { className: 'mh-actions' },
                h(
                  'button',
                  {
                    className: 'mh-btn mh-btn-sm',
                    disabled: running || pulling === provider.id || !provider.models.some((model) => model.configured !== false && !model.enabled),
                    onClick: () => toggleProvider(provider.id, true),
                  },
                  t('poolToggleAllOn', { n: provider.models.filter((model) => model.configured !== false && !model.enabled).length }),
                ),
                h(
                  'button',
                  {
                    className: 'mh-btn mh-btn-sm',
                    disabled: running || pulling === provider.id || !provider.models.some((model) => model.configured !== false && model.enabled),
                    onClick: () => toggleProvider(provider.id, false),
                  },
                  t('poolToggleAllOff', { n: provider.models.filter((model) => model.configured !== false && model.enabled).length }),
                ),
                provider.configurable
                  ? h(
                      'button',
                      { className: 'mh-btn mh-btn-sm', disabled: running || pulling === provider.id, onClick: () => pull(provider.id) },
                      pulling === provider.id ? t('pulling') : t('pull'),
                    )
                  : null,
                h(
                  'button',
                  { className: 'mh-btn mh-btn-sm', disabled: running || pulling === provider.id, onClick: () => test(provider.id) },
                  running ? t('testing') : t('pullAndTest'),
                ),
              ),
            ),
            provider.models.map((model) =>
              h(
                'div',
                { className: 'mh-row', key: `${provider.id}:${model.id}` },
                h(
                  'div',
                  { className: 'mh-model' },
                  h('div', { className: 'mh-model-name' }, model.name),
                  h(
                    'div',
                    { className: 'mh-model-id' },
                    model.id,
                    model.contextWindow ? ` · ${t('ctxWindow', { n: formatCtx(model.contextWindow) })}` : '',
                    model.manual ? ` · ${t('manual')}` : '',
                  ),
                ),
                h('span', { className: `mh-badge ${STATE_TONE[model.state] ?? 'mh-unknown'}` }, t(STATE_LABEL[model.state] ?? 'stateUnknown')),
                model.state === 'ok' && model.latencyMs ? h('span', { className: 'mh-detail' }, `${model.latencyMs}ms`) : null,
                model.state !== 'ok' && model.message ? h('span', { className: 'mh-detail', title: model.message }, model.message) : null,
                h(
                  'button',
                  {
                    className: 'mh-switch',
                    role: 'switch',
                    'aria-checked': model.enabled ? 'true' : 'false',
                    disabled: model.pending === true,
                    title: model.pending === true ? t('poolToggling') : model.enabled ? t('enabled') : t('disabled'),
                    onClick: () => toggle(provider.id, model.id, !model.enabled),
                  },
                  h('span', { className: 'mh-knob' }),
                ),
              ),
            ),
          )
        }),
      )
    }

    // [@ 2026-12-07T15:05:00+08:00 | 通用模型池面板,搜索/厂商筛选/批量选择 | 重构 | client.js#PetPool]
    // 模型池 = 一组 provider/model。默认池固定是「全部可用模型」，
    // 其它池由用户自建；受管应用（桌面助手、自动化面板）读的也是默认池，插件不预设任何产品。
    //
    // 便捷性（用户明确要求）：几百个模型 / 几十个厂商时不能让人滚着找。
    // 因此这里是「搜索 + 厂商筛选 + 状态筛选 + 排序 + 批量勾选/取消」，
    // 批量操作只作用于**当前筛选结果**，所见即所得，不会误改看不见的模型。
    function FeatureSwitches(props) {
      const t = props.t ?? ((key) => key)
      const [prefs, setPrefs] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')

      const load = useCallback(async () => {
        try {
          const out = await request('/prefs')
          setPrefs(out?.prefs ?? null)
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const flip = async (key, value) => {
        setBusy(key)
        try {
          const out = await request('/prefs', { method: 'POST', body: JSON.stringify({ [key]: value }) })
          setPrefs(out?.prefs ?? null)
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy('')
        }
      }

      const rows = [
        { key: 'failover', name: t('switchFailover'), hint: t('switchFailoverHint') },
        { key: 'autoContinue', name: t('switchContinue'), hint: t('switchContinueHint') },
        { key: 'healthScan', name: t('switchScan'), hint: t('switchScanHint') },
      ]

      return h(
        'div',
        { className: 'mh-card', key: 'feature-switches' },
        h(
          'div',
          { className: 'mh-card-head' },
          h(
            'div',
            { style: { minWidth: 0, flex: '1 1 auto' } },
            h('div', { className: 'mh-provider' }, t('switchTitle')),
            h('div', { className: 'mh-pmeta' }, t('switchSubtitle')),
          ),
        ),
        h(
          'div',
          { className: 'mh-switch-rows' },
          rows.map((row) => {
            const on = prefs ? prefs[row.key] !== false : true
            return h(
              'div',
              { className: 'mh-switch-row', key: row.key },
              h(
                'div',
                { className: 'mh-switch-copy' },
                h('div', { className: 'mh-switch-name' }, row.name),
                h('div', { className: 'mh-switch-hint' }, row.hint),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mh-btn',
                  'aria-pressed': on ? 'true' : 'false',
                  'data-on': on ? '1' : '0',
                  disabled: !prefs || busy === row.key,
                  onClick: () => flip(row.key, !on),
                },
                on ? t('switchOn') : t('switchOff'),
              ),
            )
          }),
        ),
        error ? h('div', { className: 'mh-notice mh-error' }, t('loadFailed', { message: error })) : null,
      )
    }

    function ModelPools(props) {
      const t = props.t ?? ((key) => key)
      const [poolName, setPoolName] = useState('session')
      const [data, setData] = useState(null)
      const [poolList, setPoolList] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [query, setQuery] = useState('')
      const [provider, setProvider] = useState('')
      // 默认显示全部成员，否则暂停/关闭/全局不可用的行会被藏起来，看起来像被移出了。
      const [status, setStatus] = useState('all')
      const [sortBy, setSortBy] = useState('tier')
      const [newName, setNewName] = useState('')
      const [limit, setLimit] = useState(200)
      const [confirmRemove, setConfirmRemove] = useState(null)
      const [addSelected, setAddSelected] = useState([])
      const [removeSelected, setRemoveSelected] = useState([])
      const loadSeq = useRef(0)

      const loadList = useCallback(async () => {
        try {
          const out = await request('/pools')
          setPoolList(Array.isArray(out?.pools) ? out.pools : [])
        } catch {
          // 列表失败不影响当前池渲染
        }
      }, [])

      const load = useCallback(async (name) => {
        const seq = ++loadSeq.current
        try {
          const out = await request('/pools?name=' + encodeURIComponent(name))
          if (seq !== loadSeq.current) return
          const snap = snapshotOf(out)
          if (snap) setData(snap)
          setError('')
        } catch (failure) {
          if (seq !== loadSeq.current) return
          setError(String(failure.message ?? failure))
        }
      }, [])

      useEffect(() => {
        loadList()
      }, [loadList])

      useEffect(() => {
        load(poolName)
      }, [poolName, load])

      const isDefaultPool = poolName === 'session' || Boolean(data?.default)

      // 仅池设置（autoMode / enforce / tierLock）仍用旧 flags 写法；成员操作不再走 models/remove 覆写。
      const save = async (payload) => {
        setBusy(true)
        setNotice('')
        try {
          const out = await request('/pools', {
            method: 'POST',
            body: JSON.stringify({ name: poolName, ...payload }),
          })
          const snap = snapshotOf(out)
          if (snap) setData(snap)
          setNotice(describeOutcome(out, { action: 'flag', name: poolName, requested: [], t, defaultPool: isDefaultPool }))
          setError('')
          await load(poolName)
          loadList()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }
      const setFlag = (key, value) => save({ [key]: value })

      // 默认池的开关只切换模型自己的启用状态，和厂商清单里的开关是同一个动作；绝不发命名池的移除。
      const setEnabled = async (keys, enabled, message) => {
        const payload = buildTogglePayload(keys, enabled)
        if (!payload) return
        setBusy(true)
        setNotice('')
        try {
          const out = await request('/toggle', {
            method: 'POST',
            body: JSON.stringify(payload),
          })
          // 服务端在响应里带回权威快照（rows/counts）：立即上屏，不用等下一次拉取。
          const snap = snapshotOf(out)
          if (snap) setData(snap)
          setNotice(message ?? t(payload.enabled ? 'poolNoticeDefaultOn' : 'poolNoticeDefaultOff', { n: payload.keys.length }))
          setError('')
          if (!snap) await load(poolName)
          loadList()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      // 命名池的成员动作只发 {name, action, keys[, why]}；暂停保留成员，恢复/重试/加入都不等于实测可用。
      const runAction = async (action, keys, options = {}) => {
        const payload = buildActionPayload(poolName, action, keys, options)
        if (!payload) return
        setBusy(true)
        setNotice('')
        try {
          const out = await request('/pools', {
            method: 'POST',
            body: JSON.stringify(payload),
          })
          const snap = snapshotOf(out)
          if (snap) setData(snap)
          if (payload.action === 'add') {
            // 已加入的从勾选里移除，剩余勾选保留，方便继续多次单个/批量加入。
            setAddSelected((prev) => prev.filter((key) => !payload.keys.includes(key)))
          }
          if (payload.action === 'remove') {
            setRemoveSelected((prev) => prev.filter((key) => !payload.keys.includes(key)))
          }
          setNotice(describeOutcome(out, {
            action: payload.action,
            name: poolName,
            requested: payload.keys,
            t,
            defaultPool: false,
          }))
          setError('')
          await load(poolName)
          loadList()
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
          setConfirmRemove(null)
        }
      }

      // 真正的移出请求只从这里发出，而且必须已有用户点过「确认移出」留下的待确认项。
      const confirmRemoval = async () => {
        if (busy || !confirmRemove) return
        const keys = Array.isArray(confirmRemove.keys) ? confirmRemove.keys : []
        const why = typeof confirmRemove.why === 'string' && confirmRemove.why !== '' ? confirmRemove.why : 'user'
        if (keys.length === 0) {
          setConfirmRemove(null)
          return
        }
        await runAction('remove', keys, { why })
      }

      const createPool = async () => {
        const name = newName.trim().toLowerCase()
        if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,31}$/u.test(name)) {
          setError(t('poolBadName'))
          return
        }
        // 立即落盘：只在本地切 tab 的话，空池没有保存入口，重启就消失。
        setBusy(true)
        setConfirmRemove(null)
        try {
          await request('/pools', { method: 'POST', body: JSON.stringify({ name }) })
          setNewName('')
          setPoolName(name)
          setData(null)
          setNotice(t('poolCreated', { name }))
          setError('')
          await loadList()
          await load(name)
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const canDelete = Boolean(poolName) && poolName !== 'session'

      const deletePool = async () => {
        if (!canDelete) return
        const ask = typeof window !== 'undefined' ? window.confirm : undefined
        if (typeof ask === 'function' && !ask(t('poolDeleteConfirm', { name: poolName }))) return
        setBusy(true)
        setConfirmRemove(null)
        try {
          await request('/pools', { method: 'POST', body: JSON.stringify({ name: poolName, delete: true }) })
          const gone = poolName
          setData(null)
          setPoolName('session')
          setLimit(200)
          setNotice(t('poolDeleted', { name: gone }))
          setError('')
          await loadList()
          await load('session')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const rows = normalizeRows(data, { defaultPool: isDefaultPool })
      const counts = poolCounts(data, { defaultPool: isDefaultPool })
      const providers = Array.from(new Set(rows.map((row) => String(row.providerId)).filter(Boolean))).sort()
      const filtered = filterRows(rows, { query, provider, status, sortBy, defaultPool: isDefaultPool })
      const shown = filtered.slice(0, limit)
      const onPlan = planBatch(filtered, 'on', { defaultPool: true })
      const offPlan = planBatch(filtered, 'off', { defaultPool: true })
      const pausePlan = planBatch(filtered, 'pause', { defaultPool: false })
      const resumePlan = planBatch(filtered, 'resume', { defaultPool: false })
      const retryPlan = planBatch(filtered, 'retry', { defaultPool: false })
      const removePlan = planBatch(filtered, 'remove', { defaultPool: false })
      // 旧的 selected-only 配置没有完整候选清单；没有显式 candidates 就不显示加入区。
      const hasCandidateList = !isDefaultPool && Boolean(data && typeof data === 'object' && Array.isArray(data.candidates))
      const addables = hasCandidateList ? addableRows(data) : []
      const addablesView = hasCandidateList
        ? filterRows(addables, { query, provider, status: 'all', sortBy })
        : []
      const addPlan = planBatch(addablesView, 'add', { defaultPool: false })
      // 自行勾选多个可用候选，一次批量加入（勾选只保留仍在可加入列表里的 key）。
      const addableKeySet = new Set(addables.map((row) => row.key))
      const selectedAddKeys = addSelected.filter((key) => addableKeySet.has(key))
      const toggleAddSelect = (key) => {
        setAddSelected((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
      }
      // 自行勾选多个池内成员，一次批量移出（先确认再执行）。
      const removableKeySet = new Set(
        rows.filter((row) => canRemoveRow(row, { defaultPool: isDefaultPool })).map((row) => row.key),
      )
      const selectedRemoveKeys = removeSelected.filter((key) => removableKeySet.has(key))
      const toggleRemoveSelect = (key) => {
        setRemoveSelected((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]))
      }

      const openRemove = (keys, why) => {
        if (busy || !Array.isArray(keys) || keys.length === 0) return
        setNotice('')
        setConfirmRemove({ keys: keys.slice(), why })
      }

      const batchButton = (key, label, onClick, disabled, title) =>
        h(
          'button',
          { key, type: 'button', className: 'mh-btn', disabled: busy || disabled, title, onClick },
          label,
        )

      const badgeFor = (row) => {
        const view = classifyRow(row, { defaultPool: isDefaultPool })
        const tone = view.tone === 'ok' ? 'mh-ok' : view.tone === 'bad' ? 'mh-bad' : 'mh-warn'
        return h(
          'span',
          { className: 'mh-badge ' + tone, title: view.detail ? t(view.badgeKey) + ' · ' + view.detail : t(view.badgeKey) },
          t(view.badgeKey),
        )
      }

      const modelInfo = (row, view) =>
        h(
          'div',
          { className: 'mh-model' },
          h('div', { className: 'mh-model-name' }, row.modelId || row.key),
          h(
            'div',
            { className: 'mh-model-id' },
            row.providerId,
            row.latencyMs !== null && row.latencyMs !== undefined ? ` · ${row.latencyMs}ms` : '',
            row.tier && row.tier !== 'unknown' ? ` · ${row.tier}` : '',
          ),
          view.detail ? h('div', { className: 'mh-pool-detail' }, view.detail) : null,
        )

      const actionLabel = (action) =>
        action === 'pause'
          ? t('poolActionPause')
          : action === 'resume'
            ? t('poolActionResume')
            : action === 'retry'
              ? t('poolActionRetry')
              : action === 'add'
                ? t('poolActionAdd')
                : ''

      return h(
        'div',
        { className: 'mh-card', key: 'model-pools' },
        h(
          'div',
          { className: 'mh-card-head' },
          h(
            'div',
            { style: { minWidth: 0, flex: '1 1 auto' } },
            h('div', { className: 'mh-provider' }, t('poolTitle')),
            h('div', { className: 'mh-pmeta' }, t('poolSubtitle')),
            h(
              'div',
              { className: 'mh-pmeta' },
              t('poolCount', {
                n: dash(counts.enabledCount),
                ok: dash(counts.availableCount),
                paused: dash(counts.disabledCount),
                total: dash(counts.memberCount),
              }),
            ),
          ),
        ),
        // 池切换 + 新建 + 删除：默认池永远排第一，且不能被删
        h(
          'div',
          { className: 'mh-pool-tabs' },
          (poolList.length > 0 ? poolList : [{ name: 'session', count: 0, default: true }])
            .slice()
            .sort((a, b) => (b.default ? 1 : 0) - (a.default ? 1 : 0))
            .map((item) => {
              const summary = summaryCounts(item)
              return h(
                'button',
                {
                  type: 'button',
                  key: 'pool:' + item.name,
                  className: 'mh-pool-tab',
                  'aria-pressed': item.name === poolName ? 'true' : 'false',
                  disabled: busy,
                  title: t('poolTabHint', {
                    name: item.name,
                    n: dash(summary.enabledCount),
                    total: dash(summary.memberCount),
                    ok: dash(summary.availableCount),
                  }),
                  onClick: () => {
                    if (busy || item.name === poolName) return
                    setPoolName(item.name)
                    setData(null)
                    setLimit(200)
                    setProvider('')
                    setNotice('')
                    setError('')
                    setConfirmRemove(null)
                    setAddSelected([])
                    setRemoveSelected([])
                  },
                },
                item.default ? t('poolAllModels') : item.name,
                h('span', { className: 'mh-pool-tab-count' }, String(summary.display)),
              )
            }),
          h('input', {
            className: 'mh-input mh-pool-new',
            placeholder: t('poolNewPlaceholder'),
            value: newName,
            onChange: (event) => setNewName(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter' && !busy) createPool()
            },
          }),
          h(
            'button',
            { type: 'button', className: 'mh-btn', disabled: busy || !newName.trim(), onClick: createPool },
            t('poolCreate'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'mh-btn mh-pool-del',
              disabled: busy || !canDelete,
              title: canDelete ? t('poolDeleteHint', { name: poolName }) : t('poolDeleteReserved'),
              onClick: deletePool,
            },
            t('poolDelete'),
          ),
        ),
        h('div', { className: 'mh-pmeta', style: { padding: '0 14px 10px' } }, t('poolDefaultHint')),
        isDefaultPool
          ? null
          : h('div', { className: 'mh-pmeta', style: { padding: '0 14px 10px' } }, t('poolRetainedHint')),
        // 搜索 / 厂商 / 状态 / 排序 / 批量动作
        h(
          'div',
          { className: 'mh-pool-filters' },
          h('input', {
            className: 'mh-input mh-pool-search',
            placeholder: t('poolSearchPlaceholder'),
            value: query,
            onChange: (event) => {
              setQuery(event.target.value)
              setLimit(200)
            },
          }),
          h(
            'select',
            {
              className: 'mh-input mh-pool-select',
              value: provider,
              onChange: (event) => {
                setProvider(event.target.value)
                setLimit(200)
              },
            },
            h('option', { value: '' }, t('poolAllProviders', { n: providers.length })),
            providers.map((item) => h('option', { value: item, key: 'p:' + item }, item)),
          ),
          h(
            'select',
            {
              className: 'mh-input mh-pool-select',
              value: status,
              onChange: (event) => {
                setStatus(event.target.value)
                setLimit(200)
              },
            },
            h('option', { value: 'all' }, t('poolStatusAll')),
            h('option', { value: 'usable' }, t('poolStatusUsable')),
            h('option', { value: 'enabled' }, t('poolStatusEnabled')),
            h('option', { value: 'unselected' }, t('poolStatusUnselected')),
            h('option', { value: 'paused' }, t('poolStatusPaused')),
            h('option', { value: 'auto' }, t('poolStatusAutoPaused')),
            h('option', { value: 'manual' }, t('poolStatusManualPaused')),
            h('option', { value: 'unavailable' }, t('poolStatusUnavailable')),
            h('option', { value: 'global' }, t('poolStatusGlobal')),
          ),
          h(
            'select',
            {
              className: 'mh-input mh-pool-select',
              value: sortBy,
              onChange: (event) => {
                setSortBy(event.target.value)
                setLimit(200)
              },
            },
            h('option', { value: 'tier' }, t('poolSortTier')),
            h('option', { value: 'latency' }, t('poolSortLatency')),
            h('option', { value: 'name' }, t('poolSortName')),
          ),
          isDefaultPool
            ? batchButton(
                'batch-on',
                t('poolBatchOn', { n: onPlan.count }),
                () => {
                  if (onPlan.count > 0) void setEnabled(onPlan.keys, onPlan.enabled, t('poolNoticeDefaultOn', { n: onPlan.count }))
                },
                onPlan.count === 0,
                t('poolTitleDefaultOn'),
              )
            : batchButton(
                'batch-pause',
                t('poolBatchPause', { n: pausePlan.count }),
                () => {
                  if (pausePlan.count > 0) void runAction('pause', pausePlan.keys)
                },
                pausePlan.count === 0,
                t('poolTitlePause'),
              ),
          isDefaultPool
            ? batchButton(
                'batch-off',
                t('poolBatchOff', { n: offPlan.count }),
                () => {
                  if (offPlan.count > 0) void setEnabled(offPlan.keys, offPlan.enabled, t('poolNoticeDefaultOff', { n: offPlan.count }))
                },
                offPlan.count === 0,
                t('poolTitleDefaultOff'),
              )
            : batchButton(
                'batch-resume',
                t('poolBatchResume', { n: resumePlan.count }),
                () => {
                  if (resumePlan.count > 0) void runAction('resume', resumePlan.keys)
                },
                resumePlan.count === 0,
                t('poolTitleResume'),
              ),
          isDefaultPool
            ? null
            : batchButton(
                'batch-retry',
                t('poolBatchRetry', { n: retryPlan.count }),
                () => {
                  if (retryPlan.count > 0) void runAction('retry', retryPlan.keys)
                },
                retryPlan.count === 0,
                t('poolTitleRetry'),
              ),
          isDefaultPool
            ? null
            : batchButton(
                'batch-remove-selected',
                t('poolBatchRemoveSelected', { n: selectedRemoveKeys.length }),
                () => {
                  if (selectedRemoveKeys.length > 0) openRemove(selectedRemoveKeys, 'selected')
                },
                selectedRemoveKeys.length === 0,
                t('poolActionRemove'),
              ),
          isDefaultPool
            ? null
            : batchButton(
                'batch-remove',
                t('poolBatchRemove', { n: removePlan.count }),
                () => openRemove(removePlan.keys, 'batch'),
                removePlan.count === 0,
                t('poolTitleRemove'),
              ),
        ),
        h(
          'div',
          { className: 'mh-pmeta mh-pool-count' },
          t('poolShowing', { shown: shown.length, total: filtered.length }),
          data?.enforce ? ` · ${t('poolEnforceOn')}` : '',
          data?.autoMode ? ` · ${t('poolAutoOn')}` : '',
        ),
        // 池设置（受管池语义由池字段表达，不预设任何产品）
        h(
          'div',
          { className: 'mh-pool-settings' },
          h(
            'label',
            { className: 'mh-pool-flag' },
            h(
              'button',
              {
                type: 'button',
                className: 'mh-switch',
                role: 'switch',
                'aria-checked': data?.autoMode ? 'true' : 'false',
                disabled: busy,
                onClick: () => setFlag('autoMode', !data?.autoMode),
              },
              h('span', { className: 'mh-knob' }),
            ),
            t('poolFlagAuto'),
          ),
          h(
            'label',
            { className: 'mh-pool-flag' },
            h(
              'button',
              {
                type: 'button',
                className: 'mh-switch',
                role: 'switch',
                'aria-checked': data?.enforce ? 'true' : 'false',
                disabled: busy,
                onClick: () => setFlag('enforce', !data?.enforce),
              },
              h('span', { className: 'mh-knob' }),
            ),
            t('poolFlagEnforce'),
          ),
          h(
            'label',
            { className: 'mh-pool-flag' },
            h(
              'button',
              {
                type: 'button',
                className: 'mh-switch',
                role: 'switch',
                'aria-checked': data?.tierLock === 'off' ? 'false' : 'true',
                disabled: busy,
                onClick: () => setFlag('tierLock', data?.tierLock === 'off' ? 'prefer' : 'off'),
              },
              h('span', { className: 'mh-knob' }),
            ),
            t('poolFlagTier'),
          ),
        ),
        h('div', { className: 'mh-pmeta mh-pool-count' }, t('poolFlagsHint')),
        error ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 10px' } }, error) : null,
        notice ? h('div', { className: 'mh-pmeta', role: 'status', style: { padding: '0 14px 10px' } }, notice) : null,
        confirmRemove && Array.isArray(confirmRemove.keys) && confirmRemove.keys.length > 0
          ? h(
              'div',
              { className: 'mh-pool-confirm', role: 'alertdialog' },
              h(
                'div',
                { className: 'mh-pool-confirm-text' },
                h('div', null, t('poolRemoveConfirm', { n: confirmRemove.keys.length })),
                h('div', { className: 'mh-pool-detail' }, confirmRemove.keys.join(' · ')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mh-btn mh-btn-sm',
                  disabled: busy,
                  onClick: () => {
                    if (!busy) setConfirmRemove(null)
                  },
                },
                t('poolActionCancel'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mh-btn mh-btn-sm',
                  disabled: busy,
                  onClick: () => void confirmRemoval(),
                },
                t('poolActionConfirmRemove'),
              ),
            )
          : null,
        rows.length === 0
          ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 12px' } }, t('poolEmpty'))
          : shown.length === 0
            ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 12px' } }, t('poolNoMatch'))
            : h(
                'div',
                { className: 'mh-pet-rows' },
                shown.map((row) => {
                  const view = classifyRow(row, { defaultPool: isDefaultPool })
                  const op = rowOperation(row, { defaultPool: isDefaultPool })
                  const removable = canRemoveRow(row, { defaultPool: isDefaultPool })
                  const verb = !isDefaultPool && op.kind === 'member' ? actionLabel(op.action) : ''
                  return h(
                    'div',
                    { className: 'mh-row mh-pool-row', key: row.key },
                    isDefaultPool
                      ? null
                      : h('input', {
                          type: 'checkbox',
                          className: 'mh-check',
                          checked: selectedRemoveKeys.includes(row.key),
                          disabled: busy || !removable,
                          'aria-label': row.key,
                          title: t('poolActionRemove'),
                          onChange: () => toggleRemoveSelect(row.key),
                        }),
                    modelInfo(row, view),
                    badgeFor(row),
                    h(
                      'span',
                      { className: 'mh-pool-actions' },
                      verb
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'mh-btn mh-btn-sm',
                              disabled: busy,
                              title: t(op.titleKey),
                              onClick: () => {
                                if (!busy) void runAction(op.action, [row.key])
                              },
                            },
                            verb,
                          )
                        : null,
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'mh-switch',
                          role: 'switch',
                          'aria-checked': row.enabled ? 'true' : 'false',
                          'aria-label': (row.modelId || row.key) + ' · ' + t(op.titleKey),
                          disabled: busy || op.action === null,
                          title: t(op.titleKey),
                          onClick: () => {
                            if (busy || op.action === null) return
                            if (isDefaultPool) {
                              if (op.kind === 'toggle') {
                                void setEnabled(
                                  [row.key],
                                  op.enabled,
                                  t(op.enabled ? 'poolNoticeDefaultOn' : 'poolNoticeDefaultOff', { n: 1 }),
                                )
                              }
                              return
                            }
                            if (op.kind === 'member') void runAction(op.action, [row.key])
                          },
                        },
                        h('span', { className: 'mh-knob' }),
                      ),
                      removable
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'mh-btn mh-btn-sm',
                              disabled: busy,
                              title: t('poolTitleRemove'),
                              onClick: () => {
                                if (!busy) openRemove([row.key], 'user')
                              },
                            },
                            t('poolActionRemove'),
                          )
                        : null,
                    ),
                  )
                }),
                filtered.length > shown.length
                  ? h(
                      'div',
                      { className: 'mh-pool-more' },
                      h(
                        'button',
                        { type: 'button', className: 'mh-btn', disabled: busy, onClick: () => setLimit(limit + 300) },
                        t('poolShowMore', { rest: filtered.length - shown.length }),
                      ),
                    )
                  : null,
              ),
        hasCandidateList
          ? h(
              'div',
              { className: 'mh-pool-add' },
              h(
                'div',
                { className: 'mh-pool-add-head' },
                h('div', { className: 'mh-pool-add-title' }, t('poolAddTitle')),
                h(
                  'div',
                  { className: 'mh-pool-add-actions' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'mh-btn mh-btn-sm',
                      disabled: busy || selectedAddKeys.length === 0,
                      title: t('poolTitleAdd'),
                      onClick: () => {
                        if (!busy && selectedAddKeys.length > 0) void runAction('add', selectedAddKeys)
                      },
                    },
                    t('poolBatchAddSelected', { n: selectedAddKeys.length }),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'mh-btn mh-btn-sm',
                      disabled: busy || addPlan.count === 0,
                      title: t('poolTitleAdd'),
                      onClick: () => {
                        if (!busy && addPlan.count > 0) void runAction('add', addPlan.keys)
                      },
                    },
                    t('poolBatchAdd', { n: addPlan.count }),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'mh-pool-add-note' },
                addables.length === 0 ? t('poolNoAddable') : addablesView.length === 0 ? t('poolNoMatch') : t('poolAddHint'),
              ),
              addablesView.length > 0
                ? h(
                    'div',
                    { className: 'mh-pet-rows' },
                    addablesView.map((row) => {
                      const view = classifyRow(row, { defaultPool: false })
                      return h(
                        'div',
                        { className: 'mh-row', key: 'add:' + row.key },
                        h('input', {
                          type: 'checkbox',
                          className: 'mh-check',
                          checked: selectedAddKeys.includes(row.key),
                          disabled: busy,
                          'aria-label': row.key,
                          title: t('poolActionAdd'),
                          onChange: () => toggleAddSelect(row.key),
                        }),
                        modelInfo(row, view),
                        badgeFor(row),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'mh-btn mh-btn-sm',
                            disabled: busy,
                            title: t('poolTitleAdd'),
                            onClick: () => {
                              if (!busy) void runAction('add', [row.key])
                            },
                          },
                          t('poolActionAdd'),
                        ),
                      )
                    }),
                  )
                : null,
            )
          : null,
      )
    }

    function BridgePanel(props) {
      const t = props.t ?? ((key) => key)
      const [data, setData] = useState(null)
      const [stats, setStats] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [portText, setPortText] = useState('')
      const [lanPortText, setLanPortText] = useState('')
      const [showKey, setShowKey] = useState(false)
      const [showLanKey, setShowLanKey] = useState(false)
      const [confirm, setConfirm] = useState('')

      const load = useCallback(async () => {
        try {
          const config = await request('/bridge/config')
          setData(config)
          setPortText((prev) => (prev === '' ? String(config.port ?? 0) : prev))
          setLanPortText((prev) => (prev === '' ? String(config.lan?.port ?? 0) : prev))
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
        try {
          setStats(await request('/bridge/stats'))
        } catch {
          // 统计是锦上添花，读不到不影响配置
        }
      }, [])

      useEffect(() => {
        load()
        const timer = setInterval(load, 20000)
        return () => clearInterval(timer)
      }, [load])

      const save = async (patch, message) => {
        setBusy(true)
        try {
          const next = await request('/bridge/config', { method: 'POST', body: JSON.stringify(patch) })
          setData(next)
          setError('')
          setNotice(message ?? '')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const copy = async (text) => {
        const value = String(text ?? '')
        try {
          await navigator.clipboard.writeText(value)
          setNotice(t('fwdCopied'))
          return
        } catch {}
        try {
          const area = document.createElement('textarea')
          area.value = value
          document.body.appendChild(area)
          area.select()
          document.execCommand('copy')
          document.body.removeChild(area)
          setNotice(t('fwdCopied'))
        } catch {
          setNotice(t('fwdCopyFailed'))
        }
      }

      const regenerate = (which) => {
        if (confirm !== which) {
          setConfirm(which)
          setNotice(t('fwdRegenConfirm'))
          setTimeout(() => setConfirm(''), 4000)
          return
        }
        setConfirm('')
        save({ regenerate: which }, t('fwdRegenDone'))
      }

      const baseUrl = data?.baseUrl || t('fwdNotListening')
      const lan = data?.lan ?? {}
      const key = showKey ? data?.key ?? '' : data?.keyMasked ?? ''
      const lanKey = showLanKey ? lan.key ?? '' : lan.keyMasked ?? ''
      const sample = [
        `curl ${data?.baseUrl || 'http://127.0.0.1:<端口>/v1'}/chat/completions \\`,
        '  -H "authorization: Bearer <API KEY>" \\',
        '  -H "content-type: application/json" \\',
        `  -d '{"model":"${(stats?.lastModel ?? 'auto').split('/').pop() || 'auto'}","messages":[{"role":"user","content":"hi"}]}'`,
      ].join('\n')

      const kv = (label, value, actions) =>
        h(
          'div',
          { className: 'mh-kv' },
          h('div', { className: 'mh-kv-label' }, label),
          h(
            'div',
            { className: 'mh-kv-value' },
            h('span', { className: 'mh-mono', title: value }, value),
            actions,
          ),
        )
      const action = (label, onClick, options = {}) =>
        h(
          'button',
          { className: 'mh-btn mh-btn-sm', onClick, disabled: busy || options.disabled === true },
          label,
        )

      return h(
        'div',
        { className: 'mh-card', key: 'bridge' },
        h(
          'div',
          { className: 'mh-card-head' },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { className: 'mh-provider' }, t('fwdTitle')),
            h('div', { className: 'mh-pmeta' }, t('fwdSubtitle')),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h(
              'span',
              { className: 'mh-chip' + (data?.listening ? ' mh-chip-ok' : '') },
              data?.listening ? t('fwdListening') : t('fwdStopped'),
            ),
            data
              ? action(data.enabled ? t('fwdStop') : t('fwdStart'), () => save({ enabled: !data.enabled }, ''))
              : null,
          ),
        ),
        error ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 10px' } }, error) : null,
        notice ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 10px' } }, notice) : null,
        data?.errors?.local
          ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 10px' } }, t('fwdPortError', { error: data.errors.local }))
          : null,
        data
          ? h(
              'div',
              null,
              kv(t('fwdListenAddr'), '127.0.0.1', null),
              h(
                'div',
                { className: 'mh-kv' },
                h('div', { className: 'mh-kv-label' }, t('fwdPort')),
                h(
                  'div',
                  { className: 'mh-kv-value' },
                  h('input', {
                    className: 'mh-input mh-mono',
                    style: { width: 88, textAlign: 'right' },
                    value: portText,
                    inputMode: 'numeric',
                    onChange: (event) => setPortText(String(event.target.value).replace(/[^0-9]/g, '').slice(0, 5)),
                  }),
                  action(t('fwdApply'), () => save({ port: Number(portText) || 0 }, t('fwdSaved')), {
                    disabled: String(data.port) === String(Number(portText) || 0),
                  }),
                ),
              ),
              h('div', { className: 'mh-pmeta', style: { padding: '0 14px 4px' } }, t('fwdPortHint')),
              kv(t('fwdApp'), baseUrl, action(t('fwdCopy'), () => copy(baseUrl), { disabled: !data.listening })),
              kv(
                t('fwdApiKey'),
                key || '—',
                h(
                  'div',
                  { style: { display: 'flex', gap: 6 } },
                  action(showKey ? t('fwdHide') : t('fwdShow'), () => setShowKey(!showKey)),
                  action(t('fwdCopy'), () => copy(data.key), { disabled: !data.key }),
                  action(confirm === 'local' ? t('fwdConfirm') : t('fwdRegenerate'), () => regenerate('local')),
                ),
              ),
              h(
                'div',
                { style: { padding: '4px 14px 12px' } },
                h('div', { className: 'mh-kv-label' }, t('fwdSample')),
                h('pre', { className: 'mh-code' }, sample),
                h(
                  'div',
                  { style: { marginTop: 6 } },
                  action(t('fwdCopySample'), () => copy(sample)),
                ),
              ),
            )
          : null,
        data
          ? h(
              'div',
              { style: { borderTop: '1px solid var(--dsw-alias-border-l1)', padding: '10px 14px 12px' } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 } },
                h(
                  'div',
                  { style: { minWidth: 0 } },
                  h('div', { className: 'mh-provider', style: { fontSize: 13 } }, t('fwdLanTitle')),
                  h('div', { className: 'mh-pmeta' }, t('fwdLanSubtitle')),
                ),
                data
                  ? action(lan.enabled ? t('fwdLanDisable') : t('fwdLanEnable'), () =>
                      save({ lanEnabled: !lan.enabled }, t('fwdLanSaved')), {})
                  : null,
              ),
              h(
                'div',
                { className: 'mh-kv' },
                h('div', { className: 'mh-kv-label' }, t('fwdLanPort')),
                h(
                  'div',
                  { className: 'mh-kv-value' },
                  h('input', {
                    className: 'mh-input mh-mono',
                    style: { width: 88, textAlign: 'right' },
                    value: lanPortText,
                    inputMode: 'numeric',
                    onChange: (event) => setLanPortText(String(event.target.value).replace(/[^0-9]/g, '').slice(0, 5)),
                  }),
                  action(t('fwdApplyLan'), () => save({ lanPort: Number(lanPortText) || 0 }, t('fwdSaved')), {
                    disabled: String(lan.port) === String(Number(lanPortText) || 0),
                  }),
                ),
              ),
              h('div', { className: 'mh-pmeta', style: { padding: '0 14px 4px' } }, t('fwdLanPortHint')),
              lan.listening
                ? kv(t('fwdLanAddress'), lan.baseUrl, action(t('fwdCopy'), () => copy(lan.baseUrl)))
                : null,
              lan.listening && (lan.addresses ?? []).length > 1
                ? h(
                    'div',
                    { className: 'mh-pmeta', style: { padding: '0 14px 4px' } },
                    t('fwdLanOther', { list: lan.addresses.slice(1).join('  ') }),
                  )
                : null,
              data?.errors?.lan
                ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 4px' } }, t('fwdPortError', { error: data.errors.lan }))
                : null,
              kv(
                t('fwdLanKey'),
                lanKey || '—',
                h(
                  'div',
                  { style: { display: 'flex', gap: 6 } },
                  action(showLanKey ? t('fwdHide') : t('fwdShow'), () => setShowLanKey(!showLanKey)),
                  action(t('fwdCopy'), () => copy(lan.key), { disabled: !lan.key }),
                  action(confirm === 'lan' ? t('fwdConfirm') : t('fwdRegenerate'), () => regenerate('lan')),
                ),
              ),
              h('div', { className: 'mh-pmeta mh-warn', style: { padding: '2px 14px 0', lineHeight: 1.7 } }, t('fwdLanWarning')),
            )
          : null,
        stats
          ? h(
              'div',
              { style: { padding: '0 14px 12px' } },
              h(
                'div',
                { className: 'mh-pmeta' },
                t('bridgeHealthy', { n: stats.healthy ?? 0, p: (stats.providers ?? []).length }) +
                  ' · ' +
                  t('bridgeCalls', { calls: stats.calls ?? 0, ok: stats.ok ?? 0, fail: stats.failed ?? 0 }) +
                  (stats.lastModel
                    ? ' · ' + t('bridgeLast', { model: stats.lastModel, time: formatTime(stats.lastAt) })
                    : ''),
              ),
            )
          : null,
      )
    }

    // [@ 2026-12-08T04:30:00+08:00 | 接入方可见,插件/应用/侧桥登记 | 项目 | client.js#L1159 | 关联:index.js#/v1/consumers,lib/consumers.js]
    // 「接入方」区：谁在调本插件。没有这块之前，插件 inject 了服务、外部应用接了侧桥，
    // 面板上一点痕迹都没有，只能去读源码或翻日志。现在每个接入方一行，含通道、次数、最近一次。
    function Consumers(props) {
      const t = props.t ?? ((key) => key)
      const [data, setData] = useState(null)
      const [error, setError] = useState('')

      const load = useCallback(async () => {
        try {
          setData(await request('/v1/consumers'))
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }, [])

      useEffect(() => {
        load()
        const timer = setInterval(load, 15000)
        return () => clearInterval(timer)
      }, [load])

      const rows = Array.isArray(data?.consumers) ? data.consumers : []
      const summary = data?.summary ?? null
      const shown = rows.slice(0, 30)
      return h(
        'div',
        { className: 'mh-card', key: 'consumers' },
        h(
          'div',
          { className: 'mh-card-head' },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { className: 'mh-provider' }, t('consumersTitle')),
            h('div', { className: 'mh-pmeta' }, t('consumersSubtitle')),
          ),
          h('button', { className: 'mh-btn mh-btn-sm', onClick: load }, t('refresh')),
        ),
        error ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 10px' } }, error) : null,
        summary
          ? h(
              'div',
              { className: 'mh-pmeta', style: { padding: '0 14px 10px' } },
              t('consumersSummary', { total: summary.total ?? 0, active: summary.active ?? 0 }),
            )
          : null,
        rows.length === 0
          ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 12px' } }, t('consumersEmpty'))
          : h(
              'div',
              { style: { padding: '0 14px 12px' } },
              shown.map((row) =>
                h(
                  'div',
                  {
                    key: row.id,
                    style: {
                      display: 'flex',
                      gap: 10,
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      padding: '6px 0',
                      borderTop: '1px solid var(--dsw-alias-border-l1)',
                    },
                  },
                  h(
                    'div',
                    { style: { minWidth: 0 } },
                    h('div', { className: 'mh-pmeta', style: { color: 'var(--dsw-alias-text-1)' } }, row.id),
                    h(
                      'div',
                      { className: 'mh-pmeta' },
                      [row.kind, row.channel, row.pool ? `pool ${row.pool}` : '', row.lastAction]
                        .filter(Boolean)
                        .join(' · '),
                    ),
                    row.label ? h('div', { className: 'mh-pmeta' }, row.label) : null,
                  ),
                  h(
                    'div',
                    { style: { textAlign: 'right', whiteSpace: 'nowrap' } },
                    h('div', { className: 'mh-pmeta' }, t('consumersCalls', { n: row.calls ?? 0 })),
                    h('div', { className: 'mh-pmeta' }, row.lastSeenAt ? formatTime(row.lastSeenAt) : ''),
                  ),
                ),
              ),
            ),
      )
    }

    function AutoProbe() {
      useEffect(() => {
        const run = async () => {
          try {
            await request('/auto', { method: 'POST', body: '{}' })
          } catch {
            // 自动检测是尽力而为
          }
        }
        run()
      }, [])
      return null
    }

    // [@ 2026-10-22T03:26:00+08:00 | Auto模型按钮,输入框模型区,自动换模型开关 | 项目 | client.js#L500-L540 | 关联:index.js#auto-mode,failover.js#setAuto]
    // 输入框模型选择区里的「自动」开关：开启后该会话由 failover 全权接管路由，
    // 任何模型故障都自动换下一个可用模型继续跑，用户不需要选具体模型。
    function AutoModelSwitch(props) {
      const ownerProps = props ?? {}
      const t = ownerProps.t ?? ((key) => key)
      const sessionId =
        ownerProps.sessionId ??
        ownerProps.session?.sessionId ??
        ownerProps.session?.id ??
        ownerProps.ownerSessionId
      const [enabled, setEnabled] = useState(false)
      // 外部应用工作区的会话：Auto 由插件强制接管，按钮不可关、官方选择器常锁
      const [petSession, setPetSession] = useState(false)
      // enforce（池硬隔离）与 poolAuto（池自带自动）必须分开：前者禁用开关，后者允许用户点掉
      const [petEnforce, setPetEnforce] = useState(false)
      const [poolAuto, setPoolAuto] = useState(false)
      const [busy, setBusy] = useState(false)
      // [@ 2026-12-08T07:20:00+08:00 | 自动菜单可选池,会话级绑池 | 项目 | client.js#L1558 | 关联:index.js#switch-status.bound]
      // 用户要的是：在某个会话的输入框「自动」里直接挑一个模型池，让这个会话（或这个插件）
      // 只在自己的池子里自动切换。池是全局的，绑定是会话级的；菜单只是把 POST /v1/bind 暴露出来。
      const [menuOpen, setMenuOpen] = useState(false)
      const [pools, setPools] = useState([])
      const [bound, setBound] = useState(null)
      const [resolvedPool, setResolvedPool] = useState(null)
      const [menuBusy, setMenuBusy] = useState(false)
      // 浮层宿主：菜单挂到 body 下（输入框卡片的 backdrop-filter 会把它变成 fixed 的包含块并裁掉）。
      const [portalHost, setPortalHost] = useState(null)
      // 输入框工具条太窄时折叠成状态点：宽度自适应，绝不挤压宿主自己的控件。
      const [compact, setCompact] = useState(false)
      const seatRef = useRef(null)
      const menuRef = useRef(null)
      // 重定位入口：滚动/缩放时调用同一套测量逻辑（不重新渲染，避免闪烁）
      const placeRef = useRef(null)

      useEffect(() => {
        const el = seatRef.current
        if (!el) return undefined
        const measure = () => {
          try {
            // 取「我们所在工具条」的宽度。宿主在窄窗口下会先缩模型名，
            // 我们再进一步缩成圆点，顺序与宿主一致。
            const bar = el.parentElement?.parentElement ?? el.parentElement
            const width = bar?.getBoundingClientRect?.().width ?? 0
            setCompact(width > 0 && width < 360)
          } catch {
            setCompact(false)
          }
        }
        measure()
        let observer
        try {
          const bar = el.parentElement?.parentElement ?? el.parentElement
          if (bar && typeof ResizeObserver === 'function') {
            observer = new ResizeObserver(measure)
            observer.observe(bar)
          }
        } catch {}
        const onResize = () => measure()
        try {
          window.addEventListener('resize', onResize)
        } catch {}
        const timer = setInterval(measure, 2000)
        return () => {
          try {
            observer?.disconnect()
          } catch {}
          try {
            window.removeEventListener('resize', onResize)
          } catch {}
          clearInterval(timer)
        }
      }, [sessionId])

      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        const read = () => {
          const q = encodeURIComponent(String(sessionId))
          request('/auto-mode?sessionId=' + q)
            .then((payload) => {
              if (alive) setEnabled(payload?.enabled === true)
            })
            .catch(() => {})
          // 这个会话是不是被某个「受管池」接管：决定下面按钮能不能关、选择器锁不锁
          request('/pet-scope?sessionId=' + q)
            .then((payload) => {
              if (!alive) return
              // forced = 该池要求强制 Auto（autoMode）或硬隔离（enforce）。
              // 没有配置任何池时服务端返回 forced:false，宿主行为与原生完全一致。
              // 注意：**不能**把兼容字段 `pet` 也算进来 —— 0.3.2 起默认池也会返回
              // pet:true（那是给外部应用老客户端探活用的）。把它当「被接管」会让
              // 每个会话的「自动」开关都变灰不可点、选择器一直被锁（0.3.2 实测问题）。
              setPetSession(payload?.forced === true)
              // [@ 2026-12-09T23:59:00+08:00 | 池自带的自动被误当成硬强制,开关永远点不动 | 修复 | client.js#L2009]
              // forced 是 `autoMode || enforce` 的合并口径，但两者语义不同：
              //   enforce=true  → 池真的隔离（池外模型不让用），开关必须禁用；
              //   autoMode=true → 只是「选这个池就顺手打开自动」，用户当然可以关掉它。
              // 用户实测：绑了带 autoMode 的池后，「本会话自动切换」一直是灰的，只能去模型池里改。
              // 现在把两者分开记：强制态只认 enforce，autoMode 走「点开关 = 取消该池绑定」。
              setPoolAuto(payload?.autoMode === true && payload?.enforce !== true)
              setPetEnforce(payload?.enforce === true)
              // 排障：把这个判定结果留给信标，报「还是能手动关」时一眼看出是服务没取到、会话没查到、还是路径没对上
              try {
                window.__MH_PET_SCOPE__ = payload
              } catch {}
            })
            .catch(() => {})
          // 这个会话手选了哪个池（bound）与最终解析到哪个池（pool）——菜单里要显示当前状态。
          request('/switch-status?sessionId=' + q)
            .then((payload) => {
              if (!alive) return
              setBound(payload?.bound ?? null)
              setResolvedPool(payload?.pool ?? null)
            })
            .catch(() => {})
        }
        read()
        // [@ 2026-10-29T00:52:00+08:00 | Auto状态轮询,外部应用会话强制开启UI不同步 | 修复 | client.js#L690-L715]
        // 服务端会把外部应用工作区的会话强制置为 Auto（failover 里的 pool pin），
        // 只在挂载时读一次的话按钮会一直显示「关」、下面那条锁选择器的规则也不会触发。
        // 所以补一个轻量轮询（4s，页面隐藏时跳过）+ 回到窗口时立刻刷新。
        const timer = setInterval(() => {
          try {
            if (document.visibilityState === 'hidden') return
          } catch {}
          read()
        }, 4000)
        const onVisible = () => read()
        try {
          document.addEventListener('visibilitychange', onVisible)
          window.addEventListener('focus', onVisible)
        } catch {}
        return () => {
          alive = false
          clearInterval(timer)
          try {
            document.removeEventListener('visibilitychange', onVisible)
            window.removeEventListener('focus', onVisible)
          } catch {}
        }
      }, [sessionId])

      const toggle = useCallback(async () => {
        if (!sessionId || busy) return
        setBusy(true)
        try {
          const payload = await request('/auto-mode', {
            method: 'POST',
            body: JSON.stringify({ sessionId: String(sessionId), enabled: !enabled }),
          })
          setEnabled(payload?.enabled === true)
        } catch {
          // 网络失败时保持原状态，等用户重试
        } finally {
          setBusy(false)
        }
      }, [sessionId, enabled, busy])

      // 池自带的「自动」不该是不可逆的：点开关 = 取消该池绑定并把自动关掉。
      // （池表里的 autoMode 只是「绑定时就打开」的默认值，不是「永远不能关」。）
      const clearPoolAuto = useCallback(async () => {
        if (!sessionId) return
        setMenuBusy(true)
        try {
          await request('/v1/bind', {
            method: 'POST',
            body: JSON.stringify({ sessionId: String(sessionId), pool: null }),
          })
          const auto = await request('/auto-mode', {
            method: 'POST',
            body: JSON.stringify({ sessionId: String(sessionId), enabled: false }),
          })
          setEnabled(auto?.enabled === true)
          setBound(null)
          setResolvedPool(null)
          setPoolAuto(false)
          setPetSession(false)
        } catch {
          // 失败就保持原样，用户可以直接重试
        } finally {
          setMenuBusy(false)
        }
      }, [sessionId])

      // 打开菜单时才拉池列表：不打开就不请求，也不影响输入框性能。
      const openMenu = useCallback(async () => {
        if (busy) return
        const next = !menuOpen
        setMenuOpen(next)
        if (!next) return
        try {
          const payload = await request('/v1/pools')
          setPools(Array.isArray(payload?.pools) ? payload.pools : [])
        } catch {}
        try {
          const payload = await request('/switch-status?sessionId=' + encodeURIComponent(String(sessionId)))
          setBound(payload?.bound ?? null)
          setResolvedPool(payload?.pool ?? null)
        } catch {}
      }, [busy, menuOpen, sessionId])

      const applyPool = useCallback(
        async (name) => {
          if (!sessionId) return
          setMenuBusy(true)
          try {
            await request('/v1/bind', {
              method: 'POST',
              body: JSON.stringify({ sessionId: String(sessionId), pool: name || null }),
            })
            // 选了池就顺手把自动打开：池的意义是「在这些模型里自动换」，
            // 绑了池却不开自动，用户会以为没生效。
            if (name) {
              const auto = await request('/auto-mode', {
                method: 'POST',
                body: JSON.stringify({ sessionId: String(sessionId), enabled: true }),
              })
              setEnabled(auto?.enabled === true)
            }
            setBound(name || null)
            setResolvedPool(name || null)
            setMenuOpen(false)
          } catch {
            // 失败时保持菜单打开，用户可以直接重试
          } finally {
            setMenuBusy(false)
          }
        },
        [sessionId],
      )

      useEffect(() => {
        if (!menuOpen) return undefined
        const onDown = (event) => {
          try {
            // 浮层已 portal 到 body 下，不再在 .mh-auto-wrap 里面：两个都要放行，否则点菜单项会先被关掉。
            if (event.target?.closest?.('.mh-auto-wrap, .mh-auto-menu')) return
          } catch {}
          setMenuOpen(false)
        }
        // 只跟随重定位，不再「任何滚动就关闭」：会话流式输出时聊天区一直滚动，
        // 旧逻辑会让菜单刚出现就被关掉（用户看到的「点一下没了」）。
        let frame = 0
        const reposition = () => {
          if (frame) return
          try {
            frame = requestAnimationFrame(() => {
              frame = 0
              try {
                placeRef.current?.()
              } catch {}
            })
          } catch {
            frame = 0
          }
        }
        const onScroll = (event) => {
          try {
            if (event.target?.closest?.('.mh-auto-menu')) return
          } catch {}
          reposition()
        }
        document.addEventListener('mousedown', onDown, true)
        window.addEventListener('resize', reposition)
        window.addEventListener('scroll', onScroll, true)
        return () => {
          if (frame) {
            try {
              cancelAnimationFrame(frame)
            } catch {}
          }
          document.removeEventListener('mousedown', onDown, true)
          window.removeEventListener('resize', reposition)
          window.removeEventListener('scroll', onScroll, true)
        }
      }, [menuOpen])

      // 浮层宿主：常驻 body，只创建不销毁（见文件顶部 MENU_HOST_ATTR 的事故说明）。
      // 每次打开只把按钮上解析后的主题变量搬过去，关闭时什么都不删。
      useEffect(() => {
        if (!menuOpen) return
        const host = menuHost()
        if (!host) return
        try {
          const seat = seatRef.current
          if (seat && typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(seat)
            for (const name of MENU_THEME_VARS) {
              const value = cs.getPropertyValue(name)
              if (value) host.style.setProperty(name, String(value).trim())
            }
          }
        } catch {}
        setPortalHost(host)
      }, [menuOpen])

      // 浮层定位：优先开在按钮上方，上方放不下再翻到下方；整块夹进视口，必要时限高内部滚动。
      // 不用 state 驱动（会多一轮渲染并闪烁），直接写 DOM；量不到就保持隐藏，绝不留在未知位置。
      const placeMenu = () => {
        const menu = menuRef.current
        const seat = seatRef.current
        if (!menu || !seat) return
        try {
          const vw = window.innerWidth || document.documentElement?.clientWidth || 1024
          const vh = window.innerHeight || document.documentElement?.clientHeight || 768
          const margin = 8
          const gap = 6
          const rect = seat.getBoundingClientRect()
          const width = Math.max(180, Math.min(272, vw - margin * 2))
          // scrollHeight 是内容自然高度（不受当前 max-height 限制），用它判断两侧够不够
          const natural = Math.max(menu.scrollHeight || 0, 0)
          const roomAbove = rect.top - gap - margin
          const roomBelow = vh - rect.bottom - gap - margin
          const cap = Math.max(160, Math.min(340, Math.round(vh * 0.6)))
          const fitsAbove = natural > 0 && natural <= roomAbove
          const fitsBelow = natural > 0 && natural <= roomBelow
          const openAbove = fitsAbove || (!fitsBelow && roomAbove >= roomBelow)
          const maxHeight = Math.max(120, Math.min(cap, openAbove ? roomAbove : roomBelow))
          const height = Math.min(natural || maxHeight, maxHeight)
          const left = Math.max(margin, Math.min(rect.left, vw - width - margin))
          const top = openAbove
            ? Math.max(margin, rect.top - gap - height)
            : Math.min(vh - margin - height, rect.bottom + gap)
          const style = menu.style
          style.width = width + 'px'
          style.maxHeight = maxHeight + 'px'
          style.left = left + 'px'
          style.top = top + 'px'
          // 万一 body 侧仍有包含块偏移（宿主给 body/包裹层加 transform），按实测差值抵消一次。
          const placed = menu.getBoundingClientRect()
          const dx = Math.round(placed.left - left)
          const dy = Math.round(placed.top - top)
          if (dx !== 0 || dy !== 0) {
            style.left = left - dx + 'px'
            style.top = top - dy + 'px'
          }
          style.visibility = 'visible'
        } catch {
          try {
            menu.style.visibility = 'visible'
          } catch {}
        }
      }
      useLayoutEffect(() => {
        placeRef.current = placeMenu
        if (!menuOpen) return
        placeMenu()
      })

      // [@ 2026-10-24T01:50:00+08:00 | Auto开启锁定模型选择器,关闭才可手选 | 项目 | client.js#L520-L580]
      // 用户明确要求：Auto 开着时不允许手动选模型，只有关掉 Auto 才能选。
      // 官方选择器不是我们的组件，只能在 DOM 上锁：pointer-events + aria-disabled + title 提示，
      // 并在捕获阶段拦掉 mousedown/click（键盘/程序触发也一并挡住）。
      useEffect(() => {
        const hint = typeof t === 'function' ? t(petSession ? 'autoForcedHint' : 'autoLockHint') : 'Auto 模式已开启'
        // 外部应用工作区的会话常锁：即使 Auto 被关掉也不解锁（模型来源只能是外部应用池）
        const locked = enabled || petSession
        // [@ 2026-10-29T00:58:00+08:00 | 选择器定位改槽位容器,按钮非button | 修复 | client.js#L723-L734]
        // 两条实测教训：
        //   1) 旧代码优先找 .wq12jW_trigger —— 该类名在当前构建里已不存在（asar 0 命中），锁静默失效；
        //   2) 选择器触发器不一定是 <button>（客户端信标的全局扫描里就没有它），所以按槽位容器锁最稳：
        //      pointer-events 会被子元素继承，元素类型无关。
        const findTrigger = () => {
          const direct =
            document.querySelector('[data-slot="conversation.input.model"]') ||
            document.querySelector('[data-slot="conversation.input.model"] button') ||
            document.querySelector('[aria-label*="选择模型"]')
          if (direct) return direct
          // 兜底：不依赖槽位名/哈希类名，直接从我们自己按钮所在的工具条里找「模型」那个控件。
          // 宿主不同版本对这块的名字改过好几次（旧类名 wq12jW_trigger 已消失），
          // 但「它和我们的按钮在同一行」这一点是稳定的。
          try {
            let node = document.querySelector('.mh-auto-model')?.parentElement
            for (let depth = 0; depth < 4 && node; depth += 1, node = node.parentElement) {
              const hit = Array.from(
                node.querySelectorAll('[aria-label],[aria-haspopup],[role="button"],button'),
              ).find((el) => {
                const label = el.getAttribute('aria-label') || ''
                return /选择模型/.test(label) && !el.classList.contains('mh-auto-model')
              })
              if (hit) return hit
            }
          } catch {}
          return null
        }
        const unlock = (trigger) => {
          if (!trigger) return
          trigger.removeAttribute('aria-disabled')
          trigger.removeAttribute('data-mh-locked')
          if (trigger.dataset.mhTitleSaved) {
            trigger.setAttribute('title', trigger.dataset.mhTitleSaved)
            delete trigger.dataset.mhTitleSaved
          }
          if (trigger.dataset.mhTabSaved) {
            trigger.setAttribute('tabindex', trigger.dataset.mhTabSaved)
            delete trigger.dataset.mhTabSaved
          } else {
            trigger.removeAttribute('tabindex')
          }
          trigger.style.pointerEvents = ''
          trigger.style.opacity = ''
          trigger.style.cursor = ''
        }
        const sync = () => {
          const trigger = findTrigger()
          if (!trigger) return
          if (!locked) {
            unlock(trigger)
            return
          }
          if (!trigger.dataset.mhTitleSaved) trigger.dataset.mhTitleSaved = trigger.getAttribute('title') || ''
          if (!trigger.dataset.mhTabSaved) trigger.dataset.mhTabSaved = trigger.getAttribute('tabindex') || ''
          trigger.setAttribute('aria-disabled', 'true')
          trigger.setAttribute('data-mh-locked', '1')
          trigger.setAttribute('title', hint)
          trigger.setAttribute('tabindex', '-1')
          trigger.style.pointerEvents = 'none'
          trigger.style.opacity = '0.55'
          trigger.style.cursor = 'not-allowed'
        }
        const block = (event) => {
          if (!locked) return
          const trigger = findTrigger()
          if (!trigger) return
          if (trigger === event.target || trigger.contains(event.target)) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
        sync()
        if (!locked) return undefined
        document.addEventListener('mousedown', block, true)
        document.addEventListener('click', block, true)
        // 键盘路径同样要堵：聚焦后按 Enter/Space 能打开原生下拉，
        // 只堵鼠标等于「锁了但没锁全」。tabindex 已置 -1，这里再兜一层。
        document.addEventListener('keydown', block, true)
        const timer = setInterval(sync, 800)
        return () => {
          document.removeEventListener('mousedown', block, true)
          document.removeEventListener('click', block, true)
          document.removeEventListener('keydown', block, true)
          clearInterval(timer)
          unlock(findTrigger())
        }
      }, [enabled, petSession])

      if (!sessionId) return null
      const poolLabel = (pool) => pool?.label || pool?.name || ''
      // 有 createPortal 就挂到常驻宿主下；拿不到时退化为就地渲染，定位逻辑仍会把浮层夹进视口。
      const portalize = (node) => {
        const host = portalHost || menuHost()
        return createPortal && host ? createPortal(node, host) : node
      }
      // 点击按钮不抢焦点：一旦编辑器失焦，宿主的输入卡片会收起（用户看到的「输入框闪退」），
      // 我们自己也会被重挂载。preventDefault 只挡默认聚焦，click 仍然照常触发。
      const keepFocus = (event) => {
        try {
          event.preventDefault()
        } catch {}
      }
      return h(
        'span',
        { className: 'mh-auto-wrap' },
        h(
          'button',
          {
            type: 'button',
            ref: seatRef,
            className: compact ? 'mh-auto-model mh-auto-compact' : 'mh-auto-model',
            'aria-pressed': enabled || petSession ? 'true' : 'false',
            'aria-haspopup': 'menu',
            'aria-expanded': menuOpen ? 'true' : 'false',
            'aria-label': petSession
              ? t('autoForcedHint')
              : enabled
                ? t('autoOnHint')
                : t('autoOffHint'),
            title: petSession ? t('autoForcedHint') : enabled ? t('autoOnHint') : t('autoOffHint'),
            disabled: busy,
            onMouseDown: keepFocus,
            onClick: openMenu,
          },
          h('span', { className: 'mh-auto-dot' }),
          h('span', { className: 'mh-auto-label' }, t('autoLabel')),
        ),
        menuOpen
          ? h(
              MenuBoundary,
              null,
              portalize(
              h(
                'div',
                { ref: menuRef, className: 'mh-auto-menu', role: 'menu', style: HIDDEN_MENU_STYLE, onMouseDown: keepFocus },
              h(
                'div',
                { className: 'mh-auto-menu-head' },
                h('span', null, t('autoMenuTitle')),
                h('span', null, petSession ? t('autoMenuForcedRow') : enabled ? t('autoMenuOn') : t('autoMenuOff')),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mh-auto-item',
                  role: 'switch',
                  'aria-checked': enabled || petSession ? 'true' : 'false',
                  'aria-disabled': petEnforce ? 'true' : undefined,
                  title: petEnforce
                    ? t('autoMenuForcedHint')
                    : poolAuto
                      ? t('autoMenuPoolAutoHint')
                      : t('autoMenuSwitchHint'),
                  disabled: petEnforce || menuBusy,
                  onClick: petEnforce ? undefined : poolAuto ? clearPoolAuto : toggle,
                },
                h('span', { className: 'mh-auto-item-name' }, t('autoMenuSwitch')),
                h(
                  'span',
                  { className: 'mh-auto-item-state' },
                  h('span', { className: 'mh-auto-item-meta' }, petSession ? t('autoMenuForced') : enabled ? t('autoMenuOn') : t('autoMenuOff')),
                  h(
                    'span',
                    {
                      className: 'mh-auto-switch',
                      'data-on': enabled || petSession ? '1' : '0',
                      'data-forced': petEnforce ? '1' : '0',
                    },
                    h('span', { className: 'mh-auto-knob' }),
                  ),
                ),
              ),
              petSession ? h('div', { className: 'mh-auto-empty' }, t('autoMenuForcedHint')) : null,
              poolAuto && !petEnforce ? h('div', { className: 'mh-auto-empty' }, t('autoMenuPoolAutoHint')) : null,
              h('div', { className: 'mh-auto-menu-label' }, t('autoMenuPool')),
              h(
                'button',
                {
                  type: 'button',
                  className: 'mh-auto-item',
                  'data-active': bound ? '0' : '1',
                  disabled: menuBusy,
                  onClick: () => applyPool(null),
                },
                h('span', { className: 'mh-auto-item-name' }, t('autoMenuFollow')),
                h(
                  'span',
                  { className: 'mh-auto-item-meta' },
                  bound
                    ? resolvedPool || ''
                    : resolvedPool
                      ? `${t('autoMenuDefault')} · ${resolvedPool}`
                      : t('autoMenuAll'),
                ),
              ),
              (pools ?? [])
                .filter((pool) => pool && pool.name && pool.name !== 'session')
                .map((pool) =>
                  h(
                    'button',
                    {
                      key: pool.name,
                      type: 'button',
                      className: 'mh-auto-item',
                      'data-active': bound === pool.name ? '1' : '0',
                      disabled: menuBusy,
                      onClick: () => applyPool(pool.name),
                    },
                    h('span', { className: 'mh-auto-item-name' }, poolLabel(pool)),
                    h(
                      'span',
                      { className: 'mh-auto-item-meta' },
                      t('autoMenuPoolMeta', { n: pool.count ?? 0 }) +
                        (pool.autoMode ? ' · ' + t('autoMenuForced') : ''),
                    ),
                  ),
                ),
              (pools ?? []).length === 0
                ? h('div', { className: 'mh-auto-empty' }, t('autoMenuEmpty'))
                : null,
              h('div', { className: 'mh-auto-empty' }, t('autoMenuHint')),
              ),
            ),
          )
          : null,
      )
    }

    // 会话内「模型已自动切换」提示。
    // 落点固定在输入框上方的 dock，不占工具条横向空间 ⇒ 不会遮挡任何宿主控件。
    // 只在最近真的发生过切换时出现，且可点掉；绝不常驻。
    function SwitchNotice(props) {
      const ownerProps = props ?? {}
      const t = ownerProps.t ?? ((key) => key)
      const sessionId = ownerProps.sessionId ?? ownerProps.session?.sessionId ?? ownerProps.session?.id
      const [row, setRow] = useState(null)
      const [dismissedAt, setDismissedAt] = useState(0)

      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        const read = () => {
          request('/switch-status?sessionId=' + encodeURIComponent(String(sessionId)))
            .then((payload) => {
              if (alive) setRow(payload?.last ?? null)
            })
            .catch(() => {})
        }
        read()
        const timer = setInterval(() => {
          try {
            if (document.visibilityState === 'hidden') return
          } catch {}
          read()
        }, 3000)
        const onVisible = () => read()
        try {
          window.addEventListener('focus', onVisible)
        } catch {}
        return () => {
          alive = false
          clearInterval(timer)
          try {
            window.removeEventListener('focus', onVisible)
          } catch {}
        }
      }, [sessionId])

      if (!sessionId || !row) return null
      const fresh = typeof row.at === 'number' && Date.now() - row.at < 120_000
      if (!fresh || row.at <= dismissedAt) return null
      const modelOf = (text) => {
        const value = String(text ?? '')
        const cut = value.lastIndexOf('/')
        return cut > 0 ? value.slice(cut + 1) : value
      }
      const from = modelOf(row.from)
      const to = modelOf(row.to)
      const blocked = row.kind === 'blocked' || row.blocked === true
      const label = blocked
        ? t('switchBlocked')
        : from && to
          ? t('switchDone', { from, to })
          : t('switchDoneSimple')
      const detail = blocked
        ? `${row.pool ?? ''} ${row.why ?? ''}`.trim()
        : `${row.code ?? ''} ${row.pool ?? ''} ${row.from ?? ''} → ${row.to ?? ''}`.trim()
      return h(
        'div',
        { className: 'mh-switchbar' },
        h(
          'button',
          {
            type: 'button',
            className: 'mh-switch-chip',
            'data-tone': blocked ? 'warn' : 'info',
            title: detail,
            onClick: () => setDismissedAt(Date.now()),
          },
          h('span', { className: 'mh-switch-text' }, label),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 自证：client.js 到底有没有跑、Auto 座位到底有没有挂上。
        // 只写服务端的 beacon 文件，不影响 UI；排障时一眼就能看出来。
        // 顺手把「自动」按钮所在工具条上的同级控件记下来：
        // 用来在服务端自证官方模型选择器仍然在、没有被我们接管或隐藏。
        const describeBar = () => {
          try {
            const seat = document.querySelector('.mh-auto-model')
            if (!seat) return null
            const seen = new Set()
            const items = []
            let node = seat.parentElement
            // 我们只占一个 slot 容器，真正的输入框工具条在更外层：逐级上溯直到看见别的控件。
            for (let depth = 0; depth < 4 && node; depth += 1, node = node.parentElement) {
              for (const el of node.querySelectorAll('button,[role="button"],select,[aria-haspopup]')) {
                const text = String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)
                const label = String(el.getAttribute('aria-label') || el.getAttribute('title') || '')
                  .trim()
                  .replace(/\s+/g, ' ')
                  .slice(0, 40)
                const key = `${el.tagName}|${el.className}|${text}|${label}`
                if (seen.has(key)) continue
                seen.add(key)
                items.push({ t: text, a: label, c: String(el.className || '').slice(0, 60) })
              }
              if (items.length >= 4) break
            }
            return items.slice(0, 16)
          } catch {
            return null
          }
        }
        // 全页扫一遍可点的控件（不过滤），用来看清输入框周围到底有哪些官方控件。
        const probeModelPicker = () => {
          try {
            const hit = []
            const seen = new Set()
            const all = document.querySelectorAll('button,[role="button"],[aria-haspopup],[aria-label],select')
            for (const el of all) {
              if (hit.length >= 40) break
              const raw = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.innerText || el.textContent || ''}`
              const text = raw.replace(/\s+/g, ' ').trim().slice(0, 48)
              if (!text) continue
              const key = `${text}|${el.className}`
              if (seen.has(key)) continue
              seen.add(key)
              hit.push({ t: text, c: String(el.className || '').slice(0, 40) })
            }
            return hit
          } catch {
            return null
          }
        }
        // 当前画面的一小段文字，用来判断 beacon 采集时到底停在哪个界面
        const screenText = () => {
          try {
            return String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240)
          } catch {
            return null
          }
        }
        // 只在 mount / t3 / t12 上报会漏掉一个很常见的情况：插件挂载时还没打开会话，
        // 用户之后才点进会话，按钮才真正渲染出来 —— beacon 却一直停在 dom:false，
        // 看着像「按钮没挂上」。所以补一路「状态真的变了才写盘」的低频轮询。
        let seatSig = ''
        const seatSignature = () => {
          try {
            const el = document.querySelector('.mh-auto-model')
            const rect = el ? el.getBoundingClientRect() : null
            return [
              window.__MODEL_HEALTH_AUTO_SEAT__ ?? 'unset',
              el ? 'mounted' : 'absent',
              el?.getAttribute('aria-pressed') ?? '-',
              document.querySelector('[data-mh-locked="1"]') ? 'locked' : 'free',
              rect ? `${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.x)}` : '-',
            ].join('|')
          } catch {
            return ''
          }
        }
        const reportSeat = (phase) => {
          let sig = ''
          try {
            sig = seatSignature()
          } catch {}
          // 轮询只在可见状态变化时写：既不漏「后来才渲染出来」，也不每 5 秒刷一次文件
          if (phase === 'poll' && (!sig || sig === seatSig)) return
          seatSig = sig
          let seat = 'unknown'
          let dom = false
          let error = null
          try {
            seat = window.__MODEL_HEALTH_AUTO_SEAT__ ?? 'unset'
          } catch (e) {
            error = String(e && e.message)
          }
          try {
            dom = Boolean(document.querySelector('.mh-auto-model'))
          } catch {}
          try {
            fetch(API + '/client-loaded', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                phase,
                seat,
                dom,
                state: sig,
                error,
                slot: (() => {
                  try {
                    return window.__MODEL_HEALTH_AUTO_SEAT_SLOT__ ?? null
                  } catch {
                    return null
                  }
                })(),
                bar: describeBar(),
                probe: probeModelPicker(),
                // 锁的落地情况：下回报障时直接看这三项，不用再猜选择器有没有命中
                lock: (() => {
                  try {
                    return {
                      slotEl: Boolean(document.querySelector('[data-slot="conversation.input.model"]')),
                      ariaEl: Boolean(document.querySelector('[aria-label*="选择模型"]')),
                      locked: Boolean(document.querySelector('[data-mh-locked="1"]')),
                    }
                  } catch {
                    return null
                  }
                })(),
                screen: screenText(),
                // 上一次 /pet-scope 的结果（pet / workspace / cwd / hadSessions / hadSession）
                scope: (() => {
                  try {
                    return window.__MH_PET_SCOPE__ ?? null
                  } catch {
                    return null
                  }
                })(),
              }),
            }).catch(() => {})
          } catch {}
        }
        try {
          reportSeat('mount')
          setTimeout(() => reportSeat('t3'), 3000)
          setTimeout(() => reportSeat('t12'), 12000)
        } catch {}

        // 纯诊断：5 秒看一眼「自动」座位是否真的在页面上，状态变了才写 beacon。
        ctx.effect(() => {
          const timer = setInterval(() => {
            try {
              if (document.visibilityState !== 'visible') return
              reportSeat('poll')
            } catch {}
          }, 5000)
          return () => clearInterval(timer)
        }, 'model-health: seat beacon')

        ctx.effect(() => {
          const disposers = [ctx.locale.register(NS, DICT)]
          for (const id of ['zh-CN', 'zh-Hans', 'zh-Hant']) {
            try {
              disposers.push(ctx.locale.register(NS, id, DICT.zh))
            } catch {
              // 该语言未在此部署声明，忽略
            }
          }
          return () => {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {}
            }
          }
        }, 'model-health: dictionaries')

        // 「自动」按钮挂在输入框模型区，那里不在设置页的 Panel 里，
        // 所以样式必须注入到 document 而不是靠 Panel 内联渲染。
        ctx.effect(() => {
          try {
            const el = document.createElement('style')
            el.setAttribute('data-dsh-model-health', 'global')
            el.textContent = CSS
            document.head.appendChild(el)
            return () => {
              try {
                el.remove()
              } catch {}
            }
          } catch {
            return () => {}
          }
        }, 'model-health: global styles')
        const serviceT = ctx.locale.bind(NS)
        const format = (text, params) =>
          params === undefined
            ? text
            : text.replace(/\{(\w+)\}/g, (whole, key) =>
                params[key] === undefined ? whole : String(params[key]),
              )
        const preferZh = (() => {
          try {
            const probe = String(serviceT("stateOk"))
            if (/[\u4e00-\u9fff]/.test(probe)) return false
            const langs = [
              typeof document !== "undefined" ? document.documentElement?.lang : undefined,
              typeof navigator !== "undefined" ? navigator.language : undefined,
              ...(typeof navigator !== "undefined" ? navigator.languages ?? [] : []),
            ]
            void langs
            // 界面语言是中文但字典链未命中时默认中文；服务若已本地化会在上方直接返回
            return true
          } catch {
            return true
          }
        })()
        const t = (key, params) => {
          let text
          try {
            text = serviceT(key)
          } catch {
            text = undefined
          }
          const localized = text && text !== key ? String(text) : ""
          if (localized && /[\u4e00-\u9fff]/.test(localized)) return format(localized, params)
          const fallback = preferZh ? DICT.zh[key] ?? DICT.en[key] : DICT.en[key] ?? DICT.zh[key]
          return format(String(fallback ?? key), params)
        }

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'model-health', order: 45, label: () => t('nav'), locale: NS, inject: () => ({ t }) },
            (ownerProps = {}) => h(Panel, { ...ownerProps, t }),
          ),
        )

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'model-health-auto', order: 999 }, () => h(AutoProbe)),
        )

        // 「已自动切换」提示：dock 区（输入框上方），与工具条互不争位。
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'model-health-switch-notice',
              order: 998,
              locale: NS,
              inject: (sessionId) => ({ sessionId }),
            },
            (ownerProps = {}) => h(SwitchNotice, { ...ownerProps, t }),
          ),
        )

        // 「自动」按钮的落点：**绝不能**用 conversation.input.model。
        // 那是官方模型选择器的专属槽位，单例渲染 —— 我们一占上去，官方选择器就被挤没了，
        // 用户会发现输入框里只剩「自动」、再也选不了模型（实测确认过 DOM：
        // <div data-slot="conversation.input.model"><button class="mh-auto-model">自动</button></div>）。
        // 也不能挤在它旁边：放在右侧尾部会把模型名挤成纯图标（模型名比我们的标签重要）。
        // 所以挂到左侧模式区（GenUI / 专家那一排）—— 「自动」本来就是个模式开关。
        ctx.effect(() => {
          const disposes = []
          let placed = null
          for (const name of ['conversation.input.left', 'conversation.input.right']) {
            try {
              const dispose = ctx.slots.inject(name, () => {
                try {
                  return ctx.slots.register(
                    {
                      name,
                      id: 'model-health-auto-model',
                      // 必须靠左：这一排随窗口变窄整体溢出、从右往左被裁掉。
                      // 原先 order 900（排最后）在 1296px 窗口下直接看不见「自动」。
                      order: 100,
                      locale: NS,
                      inject: (sessionId) => ({ sessionId }),
                    },
                    (ownerProps = {}) => h(AutoModelSwitch, { ...ownerProps, t }),
                  )
                } catch (error) {
                  try {
                    window.__MODEL_HEALTH_AUTO_SEAT_ERROR__ = String(error && error.message)
                  } catch {}
                  return undefined
                }
              })
              disposes.push(dispose)
              placed = name
              break
            } catch (error) {
              try {
                window.__MODEL_HEALTH_AUTO_SEAT_ERROR__ = String(error && error.message)
              } catch {}
            }
          }
          try {
            window.__MODEL_HEALTH_AUTO_SEAT__ = placed ? 'ok' : 'rejected'
            window.__MODEL_HEALTH_AUTO_SEAT_SLOT__ = placed
          } catch {}
          return () => {
            for (const dispose of disposes) {
              try {
                dispose()
              } catch {}
            }
          }
        }, 'model-health: auto model seat')
      },
    }
  },
})

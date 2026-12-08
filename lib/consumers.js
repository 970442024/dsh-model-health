/**
 * Consumer registry — who is attached to this plugin.
 *
 * Why it exists
 * -------------
 * Attaching was previously invisible: a plugin could `inject: ['modelHealth']` or point an
 * OpenAI SDK at the bridge and nobody — not the user, not support — could tell which of the
 * three channels was in use, or by whom. That made "is honcho actually using the pool?" a
 * question you could only answer by reading source.
 *
 * So every touch is recorded here: explicit `attach({ id })` from a plugin, any HTTP request
 * that names itself (`x-mh-client`), and any bridge call. The panel and `GET /v1/consumers`
 * then show a list instead of a guess.
 *
 * Rules
 * -----
 * 1. **Pure.** No I/O, no clocks read directly; `now` is always passed in.
 * 2. **Bounded.** Stale entries expire, the table is capped, so a long-lived host cannot
 *    grow `state.json` forever (the Auto table taught us that lesson).
 * 3. **Merging never erases.** A later call that only knows the id must not wipe the label
 *    or kind an earlier call registered.
 */

export const CONSUMER_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** "Currently attached" window used by the summary; a month-long TTL is for history. */
export const CONSUMER_ACTIVE_MS = 5 * 60 * 1000
export const MAX_CONSUMERS = 200

export const CONSUMER_CHANNELS = Object.freeze(['in-process', 'http', 'bridge'])
export const CONSUMER_KINDS = Object.freeze(['plugin', 'agent', 'app', 'service', 'unknown'])

/** Ids end up in JSON and in the panel, so strip control characters and cap the length. */
export function normalizeConsumerId(value) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
  return text.slice(0, 64)
}

function pickFrom(list, value) {
  const text = String(value ?? '').trim().toLowerCase()
  return list.includes(text) ? text : ''
}

function shortLabel(value) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
  return text.slice(0, 80)
}

export function normalizeConsumer(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const id = normalizeConsumerId(raw.id)
  if (!id) return undefined
  const firstSeenAt = Number(raw.firstSeenAt) || Number(raw.lastSeenAt) || 0
  return {
    id,
    kind: pickFrom(CONSUMER_KINDS, raw.kind) || 'unknown',
    channel: pickFrom(CONSUMER_CHANNELS, raw.channel) || 'http',
    label: shortLabel(raw.label),
    pool: normalizeConsumerId(raw.pool),
    calls: Math.max(0, Number(raw.calls) || 0),
    firstSeenAt,
    lastSeenAt: Number(raw.lastSeenAt) || firstSeenAt,
    lastAction: shortLabel(raw.lastAction).slice(0, 40),
  }
}

/** Dedupe by id (keeping the freshest), then drop expired entries and cap the table. */
export function normalizeConsumers(list, options = {}) {
  const now = Number(options.now) || Date.now()
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : CONSUMER_TTL_MS
  const max = Number(options.max) > 0 ? Math.floor(Number(options.max)) : MAX_CONSUMERS
  const byId = new Map()
  for (const item of Array.isArray(list) ? list : []) {
    const entry = normalizeConsumer(item)
    if (!entry) continue
    if (now - entry.lastSeenAt > ttlMs) continue
    const previous = byId.get(entry.id)
    if (!previous || entry.lastSeenAt >= previous.lastSeenAt) byId.set(entry.id, entry)
  }
  return [...byId.values()].sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id)).slice(0, max)
}

/**
 * Record one touch. Returns `{ list, entry, created, changed }`.
 *
 * `changed` is what the host uses to decide whether persisting is worth a disk write;
 * a pure heartbeat still counts as changed, because `calls` moved.
 */
export function touchConsumers(list, input = {}, options = {}) {
  const now = Number(options.now) || Date.now()
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : CONSUMER_TTL_MS
  const max = Number(options.max) > 0 ? Math.floor(Number(options.max)) : MAX_CONSUMERS
  const base = normalizeConsumers(list, { now, ttlMs, max })
  const id = normalizeConsumerId(input?.id)
  if (!id) return { list: base, entry: undefined, created: false, changed: false }

  const kind = pickFrom(CONSUMER_KINDS, input.kind)
  const channel = pickFrom(CONSUMER_CHANNELS, input.channel)
  const label = shortLabel(input.label)
  const pool = normalizeConsumerId(input.pool)
  const action = shortLabel(input.action).slice(0, 40)

  const index = base.findIndex((item) => item.id === id)
  if (index === -1) {
    const entry = {
      id,
      kind: kind || 'unknown',
      channel: channel || 'http',
      label,
      pool,
      calls: 1,
      firstSeenAt: now,
      lastSeenAt: now,
      lastAction: action,
    }
    return {
      list: [entry, ...base].sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id)).slice(0, max),
      entry,
      created: true,
      changed: true,
    }
  }

  const previous = base[index]
  // Only replace what the caller actually knows: a bare heartbeat must not blank the label.
  const entry = {
    ...previous,
    kind: kind || previous.kind,
    channel: channel || previous.channel,
    label: label || previous.label,
    pool: pool || previous.pool,
    calls: previous.calls + 1,
    firstSeenAt: previous.firstSeenAt || now,
    lastSeenAt: now,
    lastAction: action || previous.lastAction,
  }
  const next = base.slice()
  next[index] = entry
  next.sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id))
  return { list: next, entry, created: false, changed: true }
}

export function summarizeConsumers(list, options = {}) {
  const now = Number(options.now) || Date.now()
  const activeMs = Number(options.activeMs) > 0 ? Number(options.activeMs) : CONSUMER_ACTIVE_MS
  const rows = Array.isArray(list) ? list : []
  let active = 0
  let lastAt = 0
  for (const row of rows) {
    if (now - Number(row?.lastSeenAt ?? 0) <= activeMs) active += 1
    lastAt = Math.max(lastAt, Number(row?.lastSeenAt ?? 0) || 0)
  }
  return { total: rows.length, active, lastAt }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ui from '../lib/pool-ui.js'

// These tests are pure/static only. They do not mount React and do not prove
// anything about a live browser or the backend.
const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const libSrc = fs.readFileSync(path.join(root, 'lib', 'pool-ui.js'), 'utf8')
const clientSrc = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
const BEGIN = '/* pool-ui:begin */'
const END = '/* pool-ui:end */'
const helperBlock = (src) => {
  const a = src.indexOf(BEGIN)
  const b = src.indexOf(END, a)
  assert.ok(a >= 0 && b > a, 'helper markers present')
  return src.slice(a, b + END.length)
}
const helper = helperBlock(libSrc)
const a = clientSrc.indexOf('    function ModelPools(props) {')
const b = clientSrc.indexOf('    function BridgePanel(props) {', a)
assert.ok(a >= 0 && b > a, 'ModelPools component present')
const component = clientSrc.slice(a, b)
function between(text, from, to) {
  const x = text.indexOf(from)
  assert.ok(x >= 0, 'missing anchor: ' + from)
  const y = text.indexOf(to, x + from.length)
  assert.ok(y > x, 'missing end anchor: ' + to)
  return text.slice(x, y)
}
const dictStart = clientSrc.indexOf('const DICT = {')
const cssStart = clientSrc.indexOf('const CSS = `', dictStart)
assert.ok(dictStart >= 0 && cssStart > dictStart, 'DICT and CSS present')
const dictText = clientSrc.slice(dictStart, cssStart)
const dict = new Function('return (' + dictText.slice('const DICT = '.length).trim().replace(/;\s*$/, '') + ')')()
const css = clientSrc.slice(cssStart + 'const CSS = `'.length, clientSrc.indexOf('`', cssStart + 'const CSS = `'.length))

const rawT = (key, params) => key + (params ? JSON.stringify(params) : '')
const localized = (locale) => (key, params = {}) => {
  const text = dict[locale][key]
  assert.equal(typeof text, 'string', `missing ${locale} text for ${key}`)
  return text.replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `«missing:${name}»`)
}
const named = (rows, extra = {}) => ({ default: false, rows, ...extra })
const R = (extra = {}) => ({
  key: 'acme/alpha', providerId: 'acme', modelId: 'alpha', usable: true,
  enabled: true, available: true, inPool: true, ...extra,
})

test('exports the documented helper API', () => {
  assert.deepEqual(Object.keys(ui).sort(), [
    'POOL_MESSAGE_KEYS', 'addableRows', 'buildActionPayload', 'buildTogglePayload',
    'canRemoveRow', 'classifyRow', 'countValue', 'dash', 'describeOutcome',
    'filterRows', 'measureOutcome', 'normalizeRows', 'planBatch', 'poolCounts',
    'rowOperation', 'snapshotOf', 'summaryCounts',
  ])
})

test('client carries a verbatim inline helper block without an ESM require', () => {
  assert.equal(helperBlock(clientSrc), helper)
  assert.ok(!/require\(\s*['"]\.\/lib\/pool-ui(\.js)?['"]\s*\)/.test(clientSrc))
  assert.ok(!/\b(export|import)\s/.test(helper.split('\n').filter((line) => !line.trim().startsWith('*')).join('\n')))
  assert.equal((clientSrc.match(/\/\* pool-ui:begin \*\//g) || []).length, 1)
  assert.equal((clientSrc.match(/\/\* pool-ui:end \*\//g) || []).length, 1)
})

test('zh/en dictionaries are flat, same-sized, duplicate-free, and cover every message key', () => {
  assert.deepEqual(Object.keys(dict), ['zh', 'en'])
  assert.equal(Object.keys(dict.zh).length, Object.keys(dict.en).length)
  const lines = dictText.split(/\r?\n/)
  const seen = { zh: new Map(), en: new Map() }
  let locale = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const header = /^ {6}(zh|en): \{\s*$/.exec(line)
    if (header) { locale = header[1]; continue }
    if (/^ {4}\},?\s*$/.test(line)) { locale = null; continue }
    const entry = /^ {8}([A-Za-z_$][\w$]*):/.exec(line)
    if (locale && entry) {
      assert.ok(!seen[locale].has(entry[1]), `duplicate ${locale} key ${entry[1]} at line ${i + 1}`)
      seen[locale].set(entry[1], i + 1)
    }
  }
  assert.deepEqual([...seen.zh.keys()].sort(), Object.keys(dict.zh).sort())
  assert.deepEqual([...seen.en.keys()].sort(), Object.keys(dict.en).sort())
  for (const key of ui.POOL_MESSAGE_KEYS) {
    for (const language of ['zh', 'en']) {
      assert.equal(typeof dict[language][key], 'string', `${language}.${key}`)
      assert.ok(dict[language][key].trim().length > 0, `${language}.${key} is not empty`)
    }
  }
})

test('every pool* literal used by the helpers or component has zh and en text', () => {
  const literals = new Set()
  for (const m of (helper + '\n' + component).matchAll(/'([^'\n]+)'|"([^"\n]+)"/g)) {
    const value = m[1] ?? m[2]
    if (/^pool[A-Z][A-Za-z0-9]*$/.test(value)) literals.add(value)
  }
  assert.ok(literals.size > 60, 'literal scan found the pool keys')
  for (const key of literals) {
    for (const language of ['zh', 'en']) {
      assert.equal(typeof dict[language][key], 'string', `${language}.${key}`)
      assert.ok(dict[language][key].trim().length > 0)
    }
  }
})

test('appended pool styles exist without removing the old badge tone rules', () => {
  for (const selector of [
    '.mh-pool-row {', '.mh-pool-detail {', '.mh-pool-actions {', '.mh-pool-actions .mh-btn {',
    '.mh-pool-confirm {', '.mh-pool-confirm-text {', '.mh-pool-add {', '.mh-pool-add-head {',
    '.mh-pool-add-title {', '.mh-pool-add-note {', '.mh-pool-add .mh-row {',
    '.mh-ok {', '.mh-bad {', '.mh-warn {', '.mh-badge {', '.mh-pet-rows {',
  ]) assert.ok(css.includes(selector), 'missing CSS ' + selector)
  const open = (css.match(/\{/g) || []).length
  const close = (css.match(/\}/g) || []).length
  assert.equal(open, close)
})

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('countValue reads arrays, numbers and counters only', () => {
  assert.equal(ui.countValue([1, 2, 3]), 3)
  assert.equal(ui.countValue([]), 0)
  assert.equal(ui.countValue(4.9), 4)
  assert.equal(ui.countValue(0), 0)
  assert.equal(ui.countValue({ count: 7 }), 7)
  assert.equal(ui.countValue({ count: 0 }), 0)
  assert.equal(ui.countValue({ a: 1, b: 2 }), 2)
  assert.equal(ui.countValue('3'), null)
  assert.equal(ui.countValue(true), null)
  assert.equal(ui.countValue(-1), null)
  assert.equal(ui.countValue(Infinity), null)
  assert.equal(ui.countValue(NaN), null)
  assert.equal(ui.countValue(null), null)
  assert.equal(ui.countValue(undefined), null)
})

test('dash only substitutes nullish values', () => {
  assert.equal(ui.dash(null), '—')
  assert.equal(ui.dash(undefined), '—')
  assert.equal(ui.dash(0), 0)
  assert.equal(ui.dash(''), '')
  assert.equal(ui.dash(false), false)
})

test('snapshotOf accepts only row/candidate snapshots at top level or under snapshot', () => {
  assert.equal(ui.snapshotOf(null), null)
  assert.equal(ui.snapshotOf(undefined), null)
  assert.equal(ui.snapshotOf({ ok: true }), null)
  const direct = { rows: [] }
  assert.equal(ui.snapshotOf(direct), direct)
  const candidates = { candidates: [] }
  assert.equal(ui.snapshotOf(candidates), candidates)
  const nested = { snapshot: { rows: [], notice: 'x' } }
  assert.equal(ui.snapshotOf(nested), nested.snapshot)
  assert.equal(ui.snapshotOf({ rows: [], snapshot: {} }), null)
  assert.equal(ui.snapshotOf({ rows: [], snapshot: [] }), null)
  assert.equal(ui.snapshotOf({ rows: [], snapshot: { candidates: [] } }).candidates.length, 0)
})

test('measureOutcome prefers top-level metrics, falls back to nested, keeps zero', () => {
  assert.deepEqual(ui.measureOutcome(null), { verified: null, failed: null, retried: null, pending: null, removed: null, added: null })
  assert.deepEqual(ui.measureOutcome({ verified: 2, failed: 0, pending: [1, 2], retried: { count: 3 } }),
    { verified: 2, failed: 0, retried: 3, pending: 2, removed: null, added: null })
  assert.deepEqual(ui.measureOutcome({ verified: 2, snapshot: { verified: 9, failed: 1, pending: 0, added: [1] } }),
    { verified: 2, failed: 1, retried: null, pending: 0, removed: null, added: 1 })
  assert.deepEqual(ui.measureOutcome({ verified: -1, snapshot: { verified: 4 } }).verified, 4)
  assert.equal(ui.measureOutcome({ retried: '3' }).retried, null)
})

test('normalizeRows keeps every new row, including paused/offline/global/non-members', () => {
  const input = {
    default: false,
    rows: [
      null, 7, {}, { key: '' }, { key: 42 },
      { key: 'vendor/model-v1', enabled: true, usable: true, available: true },
      { key: 'acme/idle', enabled: false, disabled: true, disabledBy: 'manual', disabledReason: 'user', disabledAt: 123, usable: true, available: false, inPool: true },
      { key: 'acme/wait', enabled: false, disabled: true, disabledBy: 'auto', disabledReason: 'timeout', usable: true, available: true, globalDisabled: true, globalDisabledBy: 'auto' },
      { key: 'acme/outside', enabled: true, usable: true, available: true, inPool: false },
    ],
  }
  const snapshot = structuredClone(input)
  const rows = ui.normalizeRows(input)
  assert.deepEqual(input, snapshot, 'input is not mutated')
  assert.deepEqual(rows.map((row) => row.key), ['vendor/model-v1', 'acme/idle', 'acme/wait', 'acme/outside'])
  const [derived, idle, wait, outside] = rows
  assert.equal(derived.providerId, 'vendor')
  assert.equal(derived.modelId, 'model-v1')
  assert.equal(derived.provider, 'vendor')
  assert.equal(derived.model, 'model-v1')
  assert.equal(derived.enabled, true)
  assert.equal(derived.legacy, false)
  assert.equal(idle.enabled, false)
  assert.equal(idle.disabled, true)
  assert.equal(idle.disabledBy, 'manual')
  assert.equal(idle.disabledReason, 'user')
  assert.equal(idle.disabledAt, 123)
  assert.equal(idle.available, false)
  // A global gate is not a local pause: enabled/disabled stay about local enablement.
  assert.equal(wait.enabled, false)
  assert.equal(wait.disabledBy, 'auto')
  assert.equal(wait.globalDisabled, true)
  assert.equal(wait.globalDisabledBy, 'auto')
  assert.equal(wait.available, true, 'normalization does not clear the raw server gate')
  assert.equal(outside.inPool, false)
})

test('normalizeRows marks new rows unavailable unless the server says available', () => {
  const rows = ui.normalizeRows({ rows: [
    { key: 'a/omitted', usable: true },
    { key: 'a/false', usable: true, available: false },
    { key: 'a/true-unprobed', usable: undefined, available: true },
    { key: 'a/legacy-usable', usable: true, available: true, legacy: true },
  ] })
  assert.deepEqual(rows.map((row) => row.available), [false, false, true, true])
  assert.equal(rows[0].usable, true, 'raw usable is preserved, not invented')
  assert.ok(rows.every((row) => row.legacy === false))
  assert.equal(ui.classifyRow(rows[2], { defaultPool: false }).badgeKey, 'poolBadgeNotAvailable')
  assert.equal(ui.classifyRow(rows[3], { defaultPool: false }).badgeKey, 'poolBadgeAvailable')
})

test('normalizeRows legacy default accepts loose usable and only explicit available false blocks', () => {
  const rows = ui.normalizeRows({ default: true, candidates: [
    { key: 'a/one', usable: true },
    { key: 'a/two', usable: undefined },
    { key: 'a/three', usable: false },
    { key: 'a/four', usable: true, available: false },
    { key: 'a/five', usable: true, available: true },
  ] })
  assert.ok(rows.every((row) => row.legacy === true && row.enabled === true && row.inPool === true))
  assert.deepEqual(rows.map((row) => row.available), [true, false, false, false, true])
  assert.equal(ui.classifyRow(rows[0], { defaultPool: true }).kind, 'available')
  assert.equal(ui.classifyRow(rows[1], { defaultPool: true }).kind, 'enabled-unavailable')
  assert.equal(ui.classifyRow(rows[2], { defaultPool: true }).kind, 'enabled-unavailable')
})

test('normalizeRows legacy named is narrowed to selected and treats them as retained members', () => {
  const rows = ui.normalizeRows({ candidates: [
    { key: 'a/selected', provider: 'a', model: 'selected', usable: true, disabled: true, enabled: false, inPool: false },
    { key: 'a/not-selected', provider: 'a', model: 'other', usable: true },
  ], selected: ['a/selected', 'a/ghost'] }, { defaultPool: false })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key, 'a/selected')
  assert.equal(rows[0].legacy, true)
  assert.equal(rows[0].inPool, true)
  assert.equal(rows[0].enabled, true, 'old local enable is not the authoritative disabled flag')
  assert.equal(rows[0].disabled, false)
  assert.equal(ui.normalizeRows({ candidates: [{ key: 'a/x', available: true }] }, { defaultPool: false }).length, 0)
})

test('normalizeRows turns absent/invalid input into an empty list and maps state fallback', () => {
  for (const value of [null, undefined, 1, 'x', [], {}, { rows: 'nope' }, { rows: [], candidates: [] }]) {
    assert.deepEqual(ui.normalizeRows(value), [])
  }
  const [row] = ui.normalizeRows({ rows: [{ key: 'p/m', state: 'timeout', reason: null, message: null, rawState: undefined }] })
  assert.equal(row.rawState, 'timeout')
  assert.equal(row.reason, '')
  assert.equal(row.message, '')
  assert.equal(row.provider, 'p')
  assert.equal(row.globalDisabledBy, '')
  assert.equal(row.disabledBy, '')
})

test('addableRows requires both rows and candidates and strict healthy catalog rows outside the roster', () => {
  assert.deepEqual(ui.addableRows(null), [])
  assert.deepEqual(ui.addableRows({ candidates: [{ key: 'a/x', usable: true }] }), [])
  assert.deepEqual(ui.addableRows({ rows: [{ key: 'a/x' }] }), [])
  const good = { key: 'a/new', usable: true, enabled: true, available: true }
  const bare = { key: 'a/bare', usable: true }
  const data = {
    default: false,
    rows: [
      { key: 'a/member', usable: true, available: true },
      { key: 'a/roster-outside', usable: true, available: true, inPool: false },
    ],
    candidates: [
      good, bare,
      { key: '', usable: true },
      { key: 1, usable: true },
      null,
      { key: 'a/member', usable: true },
      { key: 'a/roster-outside', usable: true, inPool: true },
      { key: 'a/inpool', usable: true, inPool: true },
      { key: 'a/global', usable: true, globalDisabled: true },
      { key: 'a/enabledfalse', usable: true, enabled: false },
      { key: 'a/disabled', usable: true, disabled: true },
      { key: 'a/usablefalse', usable: false },
      { key: 'a/usablemissing' },
      { key: 'a/usable-string', usable: 'true' },
      { key: 'a/unavailable', usable: true, available: false },
      { key: 'a/nullavailable', usable: true, available: null },
      { key: 'a/probed-healthy', usable: true, available: true, enabled: true, rank: 4 },
    ],
  }
  const snapshot = structuredClone(data)
  const addable = ui.addableRows(data)
  assert.deepEqual(data, snapshot, 'input is not mutated')
  assert.deepEqual(addable.map((row) => row.key), ['a/new', 'a/bare', 'a/probed-healthy'])
  assert.ok(addable.every((row) => row.addable === true && row.inPool === false && row.legacy === false))
  assert.equal(addable[0].providerId, 'a')
  assert.equal(ui.rowOperation(addable[0], { defaultPool: false }).action, 'add')
  assert.equal(ui.canRemoveRow(addable[0], { defaultPool: false }), false)
})

test('poolCounts returns nulls rather than inventing zeroes without rows or counters', () => {
  const nulls = {
    memberCount: null, totalCount: null, enabledCount: null, availableCount: null, disabledCount: null,
    autoDisabledCount: null, manualDisabledCount: null, rowsCount: null, authoritative: false,
  }
  assert.deepEqual(ui.poolCounts(null), nulls)
  assert.deepEqual(ui.poolCounts(undefined), nulls)
  assert.deepEqual(ui.poolCounts({}), { ...nulls, autoDisabledCount: null, manualDisabledCount: null })
  const partial = ui.poolCounts({ enabledCount: 2, counts: { memberCount: 5, availableCount: 0 } })
  assert.equal(partial.enabledCount, 2)
  assert.equal(partial.memberCount, 5)
  assert.equal(partial.availableCount, 0)
  assert.equal(partial.disabledCount, null)
  assert.equal(partial.authoritative, false)
})

test('poolCounts derives strict counts from rows and does not call unusable/global rows available', () => {
  const data = { default: false, rows: [
    R({ key: 'a/ok' }),
    R({ key: 'a/no-usable', usable: undefined }),
    R({ key: 'a/manual', enabled: false, disabled: true, disabledBy: 'manual', available: false }),
    R({ key: 'a/auto', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
    R({ key: 'a/global', globalDisabled: true, globalDisabledBy: 'auto' }),
    R({ key: 'a/notavailable', available: false }),
    R({ key: 'a/outside', inPool: false }),
  ] }
  const counts = ui.poolCounts(data)
  assert.deepEqual(counts, {
    memberCount: 7, totalCount: 7, enabledCount: 4, availableCount: 1, disabledCount: 3,
    autoDisabledCount: 1, manualDisabledCount: 1, rowsCount: 7, authoritative: true,
  })
})

test('poolCounts gives real counters precedence over rows, including counters that disagree', () => {
  const rows = [R({ key: 'a/ok' }), R({ key: 'a/paused', enabled: false, disabled: true, disabledBy: 'auto', available: false })]
  assert.deepEqual(ui.poolCounts({ rows, memberCount: 9, enabledCount: 8, availableCount: 7, disabledCount: 6 }), {
    memberCount: 9, totalCount: 9, enabledCount: 8, availableCount: 7, disabledCount: 6,
    autoDisabledCount: 1, manualDisabledCount: 0, rowsCount: 2, authoritative: true,
  })
  const nested = ui.poolCounts({ rows, counts: { memberCount: 4, totalCount: 8, enabledCount: 3, availableCount: 2, disabledCount: 1 } })
  assert.equal(nested.memberCount, 4)
  assert.equal(nested.enabledCount, 3)
  assert.equal(nested.availableCount, 2)
  assert.equal(nested.disabledCount, 1)
  // A present zero is authoritative and is not replaced by a derived count.
  const zero = ui.poolCounts({ rows, enabledCount: 0, availableCount: 0, disabledCount: 0 })
  assert.equal(zero.enabledCount, 0)
  assert.equal(zero.availableCount, 0)
  assert.equal(zero.disabledCount, 0)
})

test('poolCounts legacy default and selected snapshots use only provable availability', () => {
  const fallback = ui.poolCounts({ default: true, candidates: [
    { key: 'a/healthy', usable: true },
    { key: 'a/broken', usable: false },
    { key: 'a/flagged', usable: true, available: false },
    { key: 'a/probed', usable: true, available: true },
  ] }, { defaultPool: true })
  assert.equal(fallback.memberCount, 4)
  assert.equal(fallback.enabledCount, 4)
  assert.equal(fallback.availableCount, 2)
  assert.equal(fallback.disabledCount, 0)
  const legacyNamed = ui.poolCounts({ candidates: [
    { key: 'a/chosen', usable: true },
    { key: 'a/unchosen', usable: true, available: true },
  ], selected: ['a/chosen'] }, { defaultPool: false })
  assert.equal(legacyNamed.memberCount, 1)
  assert.equal(legacyNamed.enabledCount, 1)
  assert.equal(legacyNamed.availableCount, 0, 'being selected is not health evidence')
  assert.equal(legacyNamed.disabledCount, 0, 'no explicit pause exists in the old selected list')
})

test('summaryCounts uses enabledCount for the badge and legacy count only as a fallback', () => {
  assert.deepEqual(ui.summaryCounts(null), { enabledCount: null, memberCount: null, availableCount: null, disabledCount: null, display: 0, legacy: true })
  assert.deepEqual(ui.summaryCounts({ name: 'old', count: 9 }), { enabledCount: null, memberCount: null, availableCount: null, disabledCount: null, display: 9, legacy: true })
  assert.deepEqual(ui.summaryCounts({ enabledCount: 2, totalCount: 5, availableCount: 1, disabledCount: 3, count: 99 }),
    { enabledCount: 2, memberCount: 5, availableCount: 1, disabledCount: 3, display: 2, legacy: false })
  assert.equal(ui.summaryCounts({ enabledCount: 0, count: 99 }).display, 0)
  assert.equal(ui.summaryCounts({ enabledCount: 0, count: 99 }).legacy, false)
  assert.equal(ui.summaryCounts({ enabledCount: '2', count: 9 }).display, 9)
})

test('classifyRow reports model-wide gates first with manual/auto/unknown badges', () => {
  const expected = { manual: ['poolBadgeGlobalManual', 'manual'], auto: ['poolBadgeGlobalAuto', 'auto'], other: ['poolBadgeGlobalUnknown', 'unknown'], missing: ['poolBadgeGlobalUnknown', 'unknown'] }
  for (const [source, [badgeKey, by]] of Object.entries(expected)) {
    const value = source === 'other' ? 'robot' : source === 'missing' ? undefined : source
    const view = ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: true, disabled: false, disabledBy: 'manual', globalDisabled: true, globalDisabledBy: value, disabledMessage: 'gate message', disabledReason: 'gate reason', message: 'other' }, { defaultPool: false })
    assert.equal(view.badgeKey, badgeKey)
    assert.equal(view.by, by)
    assert.equal(view.kind, 'global-disabled')
    assert.equal(view.group, 'global')
    assert.equal(view.tone, 'bad')
    assert.equal(view.detail, 'gate message')
    assert.equal(ui.classifyRow({ key: 'x', globalDisabled: true, globalDisabledBy: value }, { defaultPool: true }).badgeKey, badgeKey)
  }
})

test('classifyRow separates default-off from named manual/auto/unknown pauses and hides raw user reason', () => {
  const base = { key: 'a/x', enabled: false, disabled: true, available: true, usable: true }
  for (const [by, badgeKey, kind] of [
    ['manual', 'poolBadgePausedManual', 'paused-manual'],
    ['auto', 'poolBadgePausedAuto', 'paused-auto'],
    ['robot', 'poolBadgePausedUnknown', 'paused-unknown'],
    [undefined, 'poolBadgePausedUnknown', 'paused-unknown'],
  ]) {
    const view = ui.classifyRow({ ...base, disabledBy: by, disabledReason: 'user' }, { defaultPool: false })
    assert.equal(view.badgeKey, badgeKey)
    assert.equal(view.kind, kind)
    assert.equal(view.group, 'paused')
    assert.equal(view.tone, 'warn')
    assert.equal(view.detail, '', 'raw "user" is not shown as an explanatory detail')
    const off = ui.classifyRow({ ...base, disabledBy: by, disabledReason: 'user' }, { defaultPool: true })
    assert.equal(off.badgeKey, 'poolModelOff')
    assert.equal(off.kind, 'off')
    assert.equal(off.group, 'off')
    assert.equal(off.badgeKey === 'poolBadgeAvailable', false)
  }
  assert.equal(ui.classifyRow({ ...base, disabledBy: 'manual', disabledReason: 'user', message: 'paused by operator' }).detail, 'paused by operator')
  assert.equal(ui.classifyRow({ ...base, disabledBy: 'auto', disabledReason: 'timeout' }).detail, 'timeout')
  assert.equal(ui.classifyRow({ ...base, disabledBy: 'auto', disabledReason: 'timeout', disabledMessage: '探测器超时' }).detail, '探测器超时')
  assert.equal(ui.classifyRow({ key: 'a/enablefalse', enabled: false, rawState: 'timeout' }).badgeKey, 'poolBadgePausedUnknown')
  assert.equal(ui.classifyRow({ key: 'a/disabled', disabled: true }).badgeKey, 'poolBadgePausedUnknown')
})

test('classifyRow requires strict availability for current rows and keeps legacy loose usable', () => {
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: true }).badgeKey, 'poolBadgeAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: undefined }).badgeKey, 'poolBadgeNotAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: 'true' }).badgeKey, 'poolBadgeNotAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: false }).badgeKey, 'poolBadgeNotAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: undefined, legacy: true }).badgeKey, 'poolBadgeAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: false, legacy: true }).badgeKey, 'poolBadgeNotAvailable')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: true, globalDisabled: true, globalDisabledBy: 'auto' }).badgeKey, 'poolBadgeGlobalAuto')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: false, available: true, usable: true }).badgeKey, 'poolBadgePausedUnknown')
})

test('classifyRow maps every unavailable reason, prefers reason over raw state, with honest detail', () => {
  const table = {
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
  for (const [code, [badgeKey, reason]] of Object.entries(table)) {
    const view = ui.classifyRow({ key: 'a/x', enabled: true, available: false, usable: true, reason: code, rawState: 'timeout' })
    assert.equal(view.badgeKey, badgeKey, code)
    assert.equal(view.reason, reason, code)
    assert.equal(view.kind, 'enabled-unavailable')
    assert.equal(view.group, 'unavailable')
    assert.equal(view.tone, 'warn')
    assert.equal(view.detail, '')
  }
  const stateOnly = ui.classifyRow({ key: 'a/x', enabled: true, available: false, usable: true, reason: '', rawState: 'offline', message: 'catalog says offline' })
  assert.equal(stateOnly.badgeKey, 'poolBadgeOffline')
  assert.equal(stateOnly.detail, 'catalog says offline')
  const unmapped = ui.classifyRow({ key: 'a/x', enabled: true, available: false, usable: true, reason: 'new-reason', rawState: 'timeout', disabledReason: 'why', message: 'msg', disabledMessage: 'detail' })
  assert.equal(unmapped.badgeKey, 'poolBadgeNotAvailable')
  assert.equal(unmapped.reason, 'not-available')
  assert.equal(unmapped.detail, 'detail')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: false, reason: 'mystery', message: 'msg', disabledReason: 'why' }).detail, 'msg')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: false, reason: 'mystery', disabledReason: 'why' }).detail, 'why')
  assert.equal(ui.classifyRow({ key: 'a/x', enabled: true, available: true, usable: true, message: 'ignored when healthy' }).detail, '')
})

test('rowOperation only toggles local enablement in default pool, even for gated or outside rows', () => {
  assert.deepEqual(ui.rowOperation({ key: 'a/x', enabled: true, globalDisabled: true, inPool: false }, { defaultPool: true }),
    { kind: 'toggle', action: 'toggle', enabled: false, titleKey: 'poolTitleDefaultOff' })
  assert.deepEqual(ui.rowOperation({ key: 'a/x', enabled: false, disabledBy: 'auto', available: false }, { defaultPool: true }),
    { kind: 'toggle', action: 'toggle', enabled: true, titleKey: 'poolTitleDefaultOn' })
  assert.equal(ui.rowOperation({ key: 'a/x', enabled: true, inPool: false, addable: true }, { defaultPool: true }).action, 'toggle')
})

test('rowOperation gives named rows only pause/resume/retry/add or a blocked result', () => {
  assert.deepEqual(ui.rowOperation(R(), { defaultPool: false }), { kind: 'member', action: 'pause', titleKey: 'poolTitlePause' })
  assert.deepEqual(ui.rowOperation(R({ available: false, reason: 'throttled' }), { defaultPool: false }), { kind: 'member', action: 'pause', titleKey: 'poolTitlePause' })
  assert.deepEqual(ui.rowOperation(R({ enabled: false, disabled: true, disabledBy: 'manual' }), { defaultPool: false }), { kind: 'member', action: 'resume', titleKey: 'poolTitleResume' })
  assert.deepEqual(ui.rowOperation(R({ enabled: false, disabled: true, disabledBy: 'auto' }), { defaultPool: false }), { kind: 'member', action: 'retry', titleKey: 'poolTitleRetry' })
  assert.deepEqual(ui.rowOperation({ key: 'a/x', enabled: false, disabled: true }, { defaultPool: false }), { kind: 'blocked', action: null, disabled: true, titleKey: 'poolTitleBlocked' })
  assert.deepEqual(ui.rowOperation({ key: 'a/x', enabled: false, disabledBy: 'robot' }, { defaultPool: false }), { kind: 'blocked', action: null, disabled: true, titleKey: 'poolTitleBlocked' })
  assert.deepEqual(ui.rowOperation(R({ inPool: false, addable: true }), { defaultPool: false }), { kind: 'member', action: 'add', titleKey: 'poolTitleAdd' })
  assert.deepEqual(ui.rowOperation(R({ inPool: false }), { defaultPool: false }), { kind: 'none', action: null, titleKey: 'poolTitleBlocked' })
  for (const extra of [{ globalDisabled: true }, { globalDisabled: true, inPool: false, addable: true }, { globalDisabled: true, enabled: false, disabledBy: 'auto' }, { globalDisabled: true, enabled: false, disabledBy: 'manual' }]) {
    const op = ui.rowOperation(R(extra), { defaultPool: false })
    assert.equal(op.kind, 'blocked')
    assert.equal(op.action, null)
    assert.equal(op.disabled, true)
    assert.equal(op.titleKey, 'poolTitleBlocked')
  }
})

test('canRemoveRow is explicit named-only membership, independent of pause or gate', () => {
  assert.equal(ui.canRemoveRow(R(), { defaultPool: false }), true)
  assert.equal(ui.canRemoveRow(R({ enabled: false, disabled: true, disabledBy: 'auto' }), { defaultPool: false }), true)
  assert.equal(ui.canRemoveRow(R({ globalDisabled: true }), { defaultPool: false }), true)
  assert.equal(ui.canRemoveRow(R({ available: false, usable: false }), { defaultPool: false }), true)
  assert.equal(ui.canRemoveRow(R({ inPool: false }), { defaultPool: false }), false)
  assert.equal(ui.canRemoveRow(R(), { defaultPool: true }), false)
  assert.equal(ui.canRemoveRow(R(), {}), true, 'only defaultPool===true excludes removal')
})

test('buildActionPayload builds only named explicit actions with unique non-empty string keys', () => {
  for (const action of ['pause', 'resume', 'retry', 'remove', 'add']) {
    assert.deepEqual(ui.buildActionPayload('work', action, ['a/x', 'a/x', '', null, 3, 'b/y']), { name: 'work', action, keys: ['a/x', 'b/y'] })
  }
  for (const name of ['', 'session', null, undefined, 7, '   ']) {
    if (name === '   ') {
      assert.deepEqual(ui.buildActionPayload(name, 'pause', ['a/x']), { name: '   ', action: 'pause', keys: ['a/x'] })
    } else {
      assert.equal(ui.buildActionPayload(name, 'pause', ['a/x']), null)
    }
  }
  for (const action of ['on', 'off', 'toggle', 'save', 'DELETE', '', null]) {
    assert.equal(ui.buildActionPayload('work', action, ['a/x']), null)
  }
  for (const keys of [[], ['', 1, null], null, undefined, 'a/x']) {
    assert.equal(ui.buildActionPayload('work', 'pause', keys), null)
  }
  assert.deepEqual(ui.buildActionPayload('work', 'remove', ['a/x'], { why: 'user' }), { name: 'work', action: 'remove', keys: ['a/x'], why: 'user' })
  assert.deepEqual(ui.buildActionPayload('work', 'remove', ['a/x'], { why: '', other: 'ignored', models: ['evil'] }), { name: 'work', action: 'remove', keys: ['a/x'] })
  assert.equal(Object.hasOwn(ui.buildActionPayload('work', 'pause', ['a/x'], { why: 1 }), 'why'), false)
})

test('buildTogglePayload only sends keys and strict enabled to the default-pool endpoint', () => {
  assert.deepEqual(ui.buildTogglePayload(['a/x', 'a/x', '', 2, 'b/y'], true), { keys: ['a/x', 'b/y'], enabled: true })
  assert.deepEqual(ui.buildTogglePayload(['a/x'], false), { keys: ['a/x'], enabled: false })
  assert.deepEqual(ui.buildTogglePayload(['a/x'], 1), { keys: ['a/x'], enabled: false })
  assert.deepEqual(ui.buildTogglePayload(['a/x']), { keys: ['a/x'], enabled: false })
  assert.equal(ui.buildTogglePayload([], true), null)
  assert.equal(ui.buildTogglePayload('a/x', true), null)
})

test('planBatch default on/off is a toggle plan over complete rows and never a member action', () => {
  const rows = [
    R({ key: 'a/on' }),
    R({ key: 'a/off-manual', enabled: false, disabled: true, disabledBy: 'manual', available: false }),
    R({ key: 'a/off-auto', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
    R({ key: 'a/off-global', enabled: false, disabled: true, globalDisabled: true, disabledBy: '' }),
    R({ key: 'a/on-global', globalDisabled: true }),
    R({ key: 'a/no-enabled-field', enabled: undefined }),
  ]
  const snapshot = structuredClone(rows)
  assert.deepEqual(ui.planBatch(rows, 'on', { defaultPool: true }),
    { kind: 'toggle', action: 'on', enabled: true, keys: ['a/off-manual', 'a/off-auto', 'a/off-global'], count: 3, needsConfirm: false })
  assert.deepEqual(ui.planBatch(rows, 'add', { defaultPool: true }), { kind: 'toggle', action: 'on', enabled: true, keys: ['a/off-manual', 'a/off-auto', 'a/off-global'], count: 3, needsConfirm: false })
  assert.deepEqual(ui.planBatch(rows, 'off', { defaultPool: true }),
    { kind: 'toggle', action: 'off', enabled: false, keys: ['a/on', 'a/on-global'], count: 2, needsConfirm: false })
  assert.deepEqual(ui.planBatch(rows, 'remove', { defaultPool: true }),
    { kind: 'toggle', action: 'off', enabled: false, keys: ['a/on', 'a/on-global'], count: 2, needsConfirm: false })
  for (const action of ['pause', 'resume', 'retry', 'wat', undefined]) {
    assert.deepEqual(ui.planBatch(rows, action, { defaultPool: true }), { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false })
  }
  assert.deepEqual(rows, snapshot, 'planning does not mutate rows')
})

test('planBatch named pause excludes gated/non-members/unpaused; resume and retry stay separate', () => {
  const list = ui.normalizeRows({ default: false, rows: [
    R({ key: 'a/active' }),
    R({ key: 'a/unavailable', available: false }),
    R({ key: 'a/manual', enabled: false, disabled: true, disabledBy: 'manual', available: false }),
    R({ key: 'a/auto', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
    R({ key: 'a/unknown', enabled: false, disabled: true, disabledBy: 'robot', available: false }),
    R({ key: 'a/global-on', globalDisabled: true }),
    R({ key: 'a/global-manual', enabled: false, disabled: true, disabledBy: 'manual', globalDisabled: true }),
    R({ key: 'a/global-auto', enabled: false, disabled: true, disabledBy: 'auto', globalDisabled: true }),
    R({ key: 'a/outside', inPool: false }),
  ] })
  assert.deepEqual(ui.planBatch(list, 'pause', { defaultPool: false }),
    { kind: 'action', action: 'pause', keys: ['a/active', 'a/unavailable'], count: 2, needsConfirm: false })
  assert.deepEqual(ui.planBatch(list, 'resume', { defaultPool: false }),
    { kind: 'action', action: 'resume', keys: ['a/manual'], count: 1, needsConfirm: false })
  assert.deepEqual(ui.planBatch(list, 'retry', { defaultPool: false }),
    { kind: 'action', action: 'retry', keys: ['a/auto'], count: 1, needsConfirm: false })
  assert.deepEqual(ui.planBatch(list, 'remove', { defaultPool: false }),
    { kind: 'action', action: 'remove', keys: ['a/active', 'a/unavailable', 'a/manual', 'a/auto', 'a/unknown', 'a/global-on', 'a/global-manual', 'a/global-auto'], count: 8, needsConfirm: true })
  assert.deepEqual(ui.planBatch(list, 'add', { defaultPool: false }),
    { kind: 'action', action: 'add', keys: [], count: 0, needsConfirm: false })
})

test('planBatch named add only targets explicit healthy addable non-members', () => {
  const data = {
    rows: [R({ key: 'a/member' }), R({ key: 'a/out', inPool: false })],
    candidates: [
      { key: 'a/new', usable: true, available: true },
      { key: 'a/new-noavail', usable: true },
      { key: 'a/sick', usable: false, available: true },
      { key: 'a/globally-off', usable: true, available: true, globalDisabled: true },
    ],
  }
  const addable = ui.addableRows(data)
  assert.deepEqual(ui.planBatch(addable, 'add', { defaultPool: false }),
    { kind: 'action', action: 'add', keys: ['a/new'], count: 1, needsConfirm: false })
  // A health/available flag alone on a raw row is not an add plan.
  assert.deepEqual(ui.planBatch([{ key: 'a/unmarked', usable: true, available: true, inPool: false }], 'add', { defaultPool: false }).keys, [])
  assert.deepEqual(ui.planBatch(list9(), 'add', { defaultPool: false }).keys, [])
})
function list9() {
  return ui.normalizeRows({ default: false, rows: [R({ key: 'a/member' }), R({ key: 'a/outside', inPool: false })] })
}

test('planBatch rejects unknown actions and handles non-arrays without mutating input', () => {
  const rows = Object.freeze([Object.freeze(R({ key: 'a/one' }))])
  for (const action of ['on', 'off', 'save', 'wat', '', null]) {
    assert.deepEqual(ui.planBatch(rows, action, { defaultPool: false }), { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false })
  }
  assert.deepEqual(ui.planBatch(null, 'pause', { defaultPool: false }), { kind: 'none', action: null, keys: [], count: 0, needsConfirm: false })
  assert.deepEqual(ui.planBatch([], 'remove', { defaultPool: false }), { kind: 'action', action: 'remove', keys: [], count: 0, needsConfirm: true })
  assert.deepEqual(ui.planBatch([], 'on', { defaultPool: true }), { kind: 'toggle', action: 'on', enabled: true, keys: [], count: 0, needsConfirm: false })
})

test('filterRows searches and filters without changing input or inventing availability', () => {
  const rows = ui.normalizeRows({ default: false, rows: [
    R({ key: 'acme/Alpha', modelId: 'Alpha', model: 'Alpha', rank: 3, latencyMs: 100 }),
    R({ key: 'beta/alpha-mini', providerId: 'beta', provider: 'beta', modelId: 'Alpha-Mini', model: 'Alpha-Mini', rank: 1, latencyMs: 20, available: false, usable: undefined }),
    R({ key: 'acme/beta', modelId: 'beta', model: 'beta', rank: 2, latencyMs: 80, available: false, usable: true, reason: 'timeout' }),
    R({ key: 'acme/manual', modelId: 'manual', model: 'manual', enabled: false, disabled: true, disabledBy: 'manual', available: false, usable: true }),
    R({ key: 'acme/auto', modelId: 'auto', model: 'auto', enabled: false, disabled: true, disabledBy: 'auto', available: false, usable: true }),
    R({ key: 'acme/global', modelId: 'global', model: 'global', globalDisabled: true, globalDisabledBy: 'auto' }),
    R({ key: 'acme/outside', modelId: 'outside', model: 'outside', inPool: false }),
  ] })
  const snapshot = structuredClone(rows)
  const keys = (options) => ui.filterRows(rows, options).map((row) => row.key)
  // Default tier sort: rank descending (strongest first), then unknown latency/key.
  assert.deepEqual(keys({}),
    ['acme/Alpha', 'acme/beta', 'beta/alpha-mini', 'acme/auto', 'acme/global', 'acme/manual', 'acme/outside'])
})

test('filterRows status buckets and search/provider matching', () => {
  const rows = ui.normalizeRows({ default: false, rows: [
    R({ key: 'acme/ok', modelId: 'ok', model: 'ok', rank: 4 }),
    R({ key: 'acme/unverified', modelId: 'unverified', model: 'unverified', available: false, usable: undefined, rank: 3 }),
    R({ key: 'acme/unavailable', modelId: 'unavailable', model: 'unavailable', available: false, usable: true, reason: 'timeout', rank: 2 }),
    R({ key: 'acme/manual', modelId: 'manual', model: 'manual', enabled: false, disabled: true, disabledBy: 'manual', available: false, usable: true, rank: 1 }),
    R({ key: 'beta/auto', providerId: 'beta', provider: 'beta', modelId: 'auto', model: 'auto', enabled: false, disabled: true, disabledBy: 'auto', available: false, usable: true, rank: 0 }),
    R({ key: 'beta/global', providerId: 'beta', provider: 'beta', modelId: 'global', model: 'global', globalDisabled: true, globalDisabledBy: 'auto', rank: 5 }),
    R({ key: 'gamma/outside', providerId: 'gamma', provider: 'gamma', modelId: 'outside', model: 'outside', inPool: false, rank: 6 }),
    R({ key: 'gamma/empty-state', providerId: 'gamma', provider: 'gamma', modelId: 'empty-state', model: 'empty-state', enabled: false, disabled: true, disabledBy: '', rank: 7 }),
  ] })
  const keys = (options) => ui.filterRows(rows, options).map((row) => row.key)
  const all = keys({ status: 'all' })
  assert.equal(all.length, 8)
  assert.deepEqual(keys({ status: 'usable' }), ['acme/ok'])
  assert.deepEqual(keys({ status: 'selected' }), ['gamma/outside', 'beta/global', 'acme/ok', 'acme/unverified', 'acme/unavailable'])
  assert.deepEqual(keys({ status: 'enabled' }), keys({ status: 'selected' }))
  const off = keys({ status: 'unselected' })
  assert.deepEqual(new Set(off), new Set(['acme/manual', 'beta/auto', 'gamma/empty-state']))
  assert.deepEqual(keys({ status: 'disabled' }), off)
  assert.deepEqual(new Set(keys({ status: 'paused' })), new Set(['acme/manual', 'beta/auto', 'gamma/empty-state']))
  assert.deepEqual(keys({ status: 'auto' }), ['beta/auto'])
  assert.deepEqual(keys({ status: 'autoPaused' }), ['beta/auto'])
  assert.deepEqual(keys({ status: 'manual' }), ['acme/manual'])
  assert.deepEqual(keys({ status: 'manualPaused' }), ['acme/manual'])
  assert.deepEqual(new Set(keys({ status: 'unavailable' })), new Set(['acme/unverified', 'acme/unavailable']))
  assert.deepEqual(keys({ status: 'global' }), ['beta/global'])
  assert.equal(keys({ status: 'future-bucket' }).length, 8)
  assert.deepEqual(keys({ query: '  UNAVAILABLE ' }), ['acme/unavailable'])
  assert.deepEqual(keys({ query: 'state' }), ['gamma/empty-state'])
  assert.deepEqual(keys({ query: 'beta/GLOB' }), ['beta/global'], 'search covers key')
  assert.deepEqual(keys({ query: 'beta', provider: 'acme' }).filter((key) => key.startsWith('beta/')), [], 'provider is exact, query alone spans providers')
  assert.deepEqual(keys({ provider: 'beta' }), ['beta/global', 'beta/auto'])
  assert.deepEqual(keys({ provider: 'nope' }), [])
  assert.deepEqual(keys({ status: 'paused', provider: 'acme' }), ['acme/manual'])
  assert.deepEqual(keys({ status: 'unavailable', query: 'unavailable' }), ['acme/unavailable'])
})

test('filterRows default pool pause buckets follow the off badge, not named pauses', () => {
  const rows = ui.normalizeRows({ default: true, rows: [
    R({ key: 'a/on', modelId: 'on', model: 'on' }),
    R({ key: 'a/off', modelId: 'off', model: 'off', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
    R({ key: 'a/global', modelId: 'global', model: 'global', globalDisabled: true }),
  ] })
  const keys = (options) => ui.filterRows(rows, { ...options, defaultPool: true }).map((row) => row.key)
  assert.deepEqual(keys({ status: 'selected' }), ['a/global', 'a/on'])
  assert.deepEqual(keys({ status: 'unselected' }), ['a/off'])
  assert.deepEqual(keys({ status: 'paused' }), [])
  assert.deepEqual(keys({ status: 'auto' }), [])
  assert.deepEqual(keys({ status: 'usable' }), ['a/global', 'a/on'])
  assert.deepEqual(keys({ status: 'global' }), ['a/global'])
})

test('filterRows sorts name, latency (null last), and tier without mutating caller order', () => {
  const rows = [
    R({ key: 'p/zeta', model: 'zeta', rank: 2, latencyMs: null }),
    R({ key: 'p/beta', model: 'beta', rank: 3, latencyMs: 80 }),
    R({ key: 'p/alpha2', model: 'alpha', rank: 1, latencyMs: 50 }),
    R({ key: 'p/alpha1', model: 'alpha', rank: 4, latencyMs: 200 }),
    R({ key: 'p/gamma', model: 'gamma', rank: 2, latencyMs: 50 }),
    R({ key: 'p/missing', model: 'missing', rank: 2, latencyMs: undefined }),
    R({ key: 'p/string', model: 'string', rank: 2, latencyMs: '1' }),
    R({ key: 'p/infinite', model: 'infinite', rank: 2, latencyMs: Infinity }),
    R({ key: 'p/nan', model: 'nan', rank: 2, latencyMs: NaN }),
  ]
  const before = structuredClone(rows)
  const names = (options) => ui.filterRows(rows, options).map((row) => row.key)
  assert.deepEqual(names({ sortBy: 'name' }), ['p/alpha1', 'p/alpha2', 'p/beta', 'p/gamma', 'p/infinite', 'p/missing', 'p/nan', 'p/string', 'p/zeta'])
  assert.deepEqual(names({ sortBy: 'latency' }), ['p/alpha2', 'p/gamma', 'p/beta', 'p/alpha1', 'p/infinite', 'p/missing', 'p/nan', 'p/string', 'p/zeta'])
  assert.deepEqual(names({ sortBy: 'tier' }), ['p/alpha1', 'p/beta', 'p/gamma', 'p/infinite', 'p/missing', 'p/nan', 'p/string', 'p/zeta', 'p/alpha2'])
  assert.deepEqual(names({}), names({ sortBy: 'tier' }))
  assert.equal(ui.filterRows(rows, { sortBy: 'name' })[0], rows[3], 'returns the same row objects')
  assert.deepEqual(rows, before, 'caller order and rows untouched')
  assert.deepEqual(ui.filterRows(null, {}), [])
  assert.deepEqual(ui.filterRows('x', {}), [])
})

test('tier sorting breaks equal rank by finite latency, unknown latency last, then key', () => {
  const rows = [
    R({ key: 'p/z-unknown', rank: 2, latencyMs: null }),
    R({ key: 'p/b-same', rank: 2, latencyMs: 75 }),
    R({ key: 'p/a-same', rank: 2, latencyMs: 75 }),
    R({ key: 'p/c-slow', rank: 2, latencyMs: 300 }),
    R({ key: 'p/a-unknown', rank: 2, latencyMs: Infinity }),
    R({ key: 'p/fast-low-rank', rank: 1, latencyMs: 1 }),
    R({ key: 'p/no-rank', latencyMs: 1 }),
  ]
  const keys = ui.filterRows(rows, { sortBy: 'tier' }).map((row) => row.key)
  assert.deepEqual(keys.slice(0, 5), ['p/a-same', 'p/b-same', 'p/c-slow', 'p/a-unknown', 'p/z-unknown'])
  assert.deepEqual(keys.slice(5), ['p/fast-low-rank', 'p/no-rank'])
})

// ---------------------------------------------------------------------------
// describeOutcome: text is derived from the returned snapshot, never the request
// ---------------------------------------------------------------------------

test('describeOutcome passes a raw server notice through, trimmed, before counting anything', () => {
  assert.equal(ui.describeOutcome({ notice: '  服务端已处理  ', rows: [] }, { action: 'remove', requested: ['a/x'], t: rawT }), '服务端已处理')
  assert.equal(ui.describeOutcome({ snapshot: { notice: '  inner  ', rows: [] } }, { action: 'retry', requested: ['a/x'], t: rawT }), 'inner')
  assert.equal(ui.describeOutcome({ notice: 7, rows: [] }, { action: 'retry', requested: ['a/x'], t: rawT }), 'poolNoticeUnconfirmed')
})

test('save/flag notices report enabledCount or admit that nothing is confirmed', () => {
  for (const action of ['save', 'flag']) {
    assert.equal(ui.describeOutcome(null, { action, t: rawT }), 'poolSavedUnknown')
    assert.equal(ui.describeOutcome({ ok: true, notice: '  ' }, { action, t: rawT }), 'poolSavedUnknown')
    assert.equal(ui.describeOutcome({ rows: [], enabledCount: 0, availableCount: 0 }, { action, t: rawT }), 'poolSaved' + JSON.stringify({ name: '', n: 0, total: 0, ok: 0 }))
    assert.equal(ui.describeOutcome({ enabledCount: 2 }, { action, t: rawT }), 'poolSaved' + JSON.stringify({ name: '', n: 2, total: '—', ok: '—' }))
    const out = { rows: [R({ key: 'a/ok' }), R({ key: 'a/paused', enabled: false, disabled: true, disabledBy: 'auto', available: false })], memberCount: 4, availableCount: 0 }
    assert.equal(ui.describeOutcome(out, { action, name: '风控池', t: rawT }), 'poolSaved' + JSON.stringify({ name: '风控池', n: 1, total: 4, ok: 0 }))
  }
  assert.equal(ui.describeOutcome({ rows: [], enabledCount: 0 }, { t: rawT }), 'poolSaved' + JSON.stringify({ name: '', n: 0, total: 0, ok: 0 }), 'default action is save')
  assert.equal(ui.describeOutcome({ candidates: [{ key: 'a/x', usable: true }] }, { action: 'flag', defaultPool: true, t: rawT }), 'poolSaved' + JSON.stringify({ name: '', n: 1, total: 1, ok: 1 }))
  assert.equal(ui.describeOutcome({ candidates: [{ key: 'a/x', usable: true }] }, { action: 'flag', t: rawT }), 'poolSavedUnknown')
})

test('pause notice reports the snapshot total of paused/off rows, not the number requested', () => {
  const rows = [
    R({ key: 'a/on' }),
    R({ key: 'a/earlier-manual', enabled: false, disabled: true, disabledBy: 'manual', available: false }),
    R({ key: 'a/earlier-auto', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
    R({ key: 'a/off-missing-reason', enabled: false, disabled: true, available: false }),
    R({ key: 'a/global-only', globalDisabled: true }),
  ]
  const out = { ...named(rows), enabledCount: 2, memberCount: 5, availableCount: 1 }
  assert.deepEqual(JSON.parse(ui.describeOutcome(out, { action: 'pause', name: 'p', requested: ['a/on'], t: rawT }).slice('poolNoticePaused'.length)),
    { n: 3, requested: 1, name: 'p', enabled: 2, total: 5, ok: 1 })
  const derived = ui.describeOutcome(named(rows), { action: 'pause', requested: ['a/on', 'a/evil'], t: rawT })
  assert.deepEqual(JSON.parse(derived.slice('poolNoticePaused'.length)), { n: 3, requested: 2, name: '', enabled: 1, total: 5, ok: 1 })
  assert.equal(ui.describeOutcome(null, { action: 'pause', requested: ['a/on', 'a/two'], t: rawT }),
    'poolNoticeAccepted' + JSON.stringify({ n: 2, action: 'pause' }))
  assert.equal(ui.describeOutcome({ ok: true }, { action: 'pause', requested: ['a/on'], t: rawT }),
    'poolNoticeAccepted' + JSON.stringify({ n: 1, action: 'pause' }))
})

test('resume/retry without a snapshot or requested keys only report acceptance', () => {
  for (const action of ['resume', 'retry']) {
    assert.equal(ui.describeOutcome(null, { action, requested: ['a/x'], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 1, action }))
    assert.equal(ui.describeOutcome({ ok: true }, { action, requested: ['a/x'], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 1, action }))
    assert.equal(ui.describeOutcome(named([R({ key: 'a/x' })]), { action, requested: [], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 0, action }))
    assert.equal(ui.describeOutcome(named([R({ key: 'a/x' })]), { action, t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 0, action }))
    assert.equal(ui.describeOutcome({ snapshot: {} }, { action, requested: ['a/x'], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 1, action }))
  }
})

test('resume says all/some/none restored based on local enablement, with pending never reported as recovered', () => {
  const resumed = named([R({ key: 'a/x' }), R({ key: 'a/y' })])
  assert.equal(ui.describeOutcome(resumed, { action: 'resume', requested: ['a/x'], t: rawT }), 'poolNoticeResumedAll' + JSON.stringify({ n: 1 }))
  assert.equal(ui.describeOutcome({ ...resumed, pending: 4 }, { action: 'resume', requested: ['a/x', 'a/y'], t: rawT }), 'poolNoticeResumedAll' + JSON.stringify({ n: 2 }))
  const some = named([
    R({ key: 'a/x', available: false, usable: true, reason: 'timeout' }),
    R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'manual', available: false }),
  ])
  assert.equal(ui.describeOutcome(some, { action: 'resume', requested: ['a/x', 'a/y'], t: rawT }), 'poolNoticeResumedSome' + JSON.stringify({ n: 1, rest: 1 }))
  assert.equal(ui.describeOutcome({ ...some, pending: 2, verified: 1, failed: 1, retried: 2 }, { action: 'resume', requested: ['a/x', 'a/y'], t: rawT }), 'poolNoticeResumedSome' + JSON.stringify({ n: 1, rest: 1 }))
  const pending = named([R({ key: 'a/x', enabled: false, disabled: true, disabledBy: 'manual', available: false }), R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'manual', available: false })])
  assert.equal(ui.describeOutcome({ ...pending, pending: 2, retried: 1, verified: 0, failed: 0 }, { action: 'resume', requested: ['a/x', 'a/y'], t: rawT }),
    'poolNoticeRetryPending' + JSON.stringify({ rest: 2, pending: 2, retried: 1 }))
  assert.equal(ui.describeOutcome(some, { action: 'resume', requested: ['a/y'], t: rawT }), 'poolNoticeNotResumed' + JSON.stringify({ rest: 1 }))
  assert.equal(ui.describeOutcome({ ...pending, pending: 0, retried: 0 }, { action: 'resume', requested: ['a/x'], t: rawT }), 'poolNoticeNotResumed' + JSON.stringify({ rest: 1 }))
})

test('retry reports recovered/failed/pending metrics honestly and never turns a gate into recovery', () => {
  const mixed = named([
    R({ key: 'a/recovered', available: false, usable: true, reason: 'unprobed' }),
    R({ key: 'a/still-auto', enabled: false, disabled: true, disabledBy: 'auto', available: false }),
  ])
  const retry = ui.describeOutcome({ ...mixed, verified: 2, failed: 0, retried: 3, pending: 1 }, { action: 'retry', requested: ['a/recovered', 'a/still-auto'], t: rawT })
  assert.equal(retry, 'poolNoticeRetryRecovered' + JSON.stringify({ rest: 1, n: 1, verified: 2, failed: 0, retried: 3, pending: 1 }))
  const pendingRows = named([
    R({ key: 'a/x', enabled: false, disabled: true, disabledBy: 'auto' }),
    R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'auto' }),
  ])
  assert.equal(ui.describeOutcome({ ...pendingRows, pending: 2, retried: 2, verified: 0, failed: 99 }, { action: 'retry', requested: ['a/x', 'a/y'], t: rawT }),
    'poolNoticeRetryPending' + JSON.stringify({ rest: 2, pending: 2, retried: 2 }))
  assert.equal(ui.describeOutcome({ ...pendingRows, pending: 1 }, { action: 'retry', requested: ['a/x'], t: rawT }),
    'poolNoticeRetryPending' + JSON.stringify({ rest: 1, pending: 1, retried: '—' }))
  assert.equal(ui.describeOutcome({ ...pendingRows, pending: 0, verified: 0, failed: 2, retried: 1 }, { action: 'retry', requested: ['a/x', 'a/y'], t: rawT }),
    'poolNoticeRetryNone' + JSON.stringify({ rest: 2, n: 0, verified: 0, failed: 2, retried: 1, pending: 0 }))
  assert.equal(ui.describeOutcome(pendingRows, { action: 'retry', requested: ['a/x'], t: rawT }),
    'poolNoticeRetryNone' + JSON.stringify({ rest: 1, n: 0, verified: '—', failed: '—', retried: '—', pending: '—' }))
  const gated = named([R({ key: 'a/gated', globalDisabled: true, globalDisabledBy: 'auto' })])
  assert.equal(ui.describeOutcome(gated, { action: 'retry', requested: ['a/gated'], t: rawT }),
    'poolNoticeRetryNone' + JSON.stringify({ rest: 1, n: 0, verified: '—', failed: '—', retried: '—', pending: '—' }))
  assert.equal(ui.describeOutcome({ ...gated, pending: 1, retried: 1 }, { action: 'resume', requested: ['a/gated'], t: rawT }),
    'poolNoticeRetryPending' + JSON.stringify({ rest: 1, pending: 1, retried: 1 }))
})

test('retry outcome metrics can live inside the snapshot while the outer payload only carries it', () => {
  const snapshot = {
    rows: [R({ key: 'a/x' }), R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'auto', available: false })],
    verified: 3, failed: 0, retried: 4, pending: 1, notice: '',
  }
  const retry = ui.describeOutcome({ snapshot, verified: 5 }, { action: 'retry', requested: ['a/x', 'a/y'], t: rawT })
  assert.equal(retry, 'poolNoticeRetryRecovered' + JSON.stringify({ rest: 1, n: 1, verified: 5, failed: 0, retried: 4, pending: 1 }))
})

test('resume/retry with any requested key missing from the snapshot admit it is unconfirmed', () => {
  for (const action of ['resume', 'retry']) {
    const out = { rows: [R({ key: 'a/present' })], verified: 1, pending: 5 }
    assert.equal(ui.describeOutcome(out, { action, requested: ['a/present', 'a/missing'], t: rawT }), 'poolNoticeUnconfirmed')
    assert.equal(ui.describeOutcome(out, { action, requested: ['a/missing'], t: rawT }), 'poolNoticeUnconfirmed')
    assert.equal(ui.describeOutcome(out, { action, requested: ['a/missing'], t: (key, params) => key + (params ? JSON.stringify(params) : '') }), 'poolNoticeUnconfirmed', 'no parameters leak into this sentence')
    assert.equal(ui.describeOutcome({ rows: [] }, { action, requested: ['a/present'], t: rawT }), 'poolNoticeUnconfirmed')
  }
})

test('remove outcome counts only requested keys still present as members in the snapshot', () => {
  const rows = [
    R({ key: 'a/kept' }),
    R({ key: 'a/paused-kept', enabled: false, disabled: true, disabledBy: 'auto' }),
    R({ key: 'a/marked-out', inPool: false }),
    R({ key: 'a/unrelated' }),
  ]
  assert.equal(ui.describeOutcome(null, { action: 'remove', requested: ['a/kept', 'a/x'], t: rawT }), 'poolNoticeRemoveRequested' + JSON.stringify({ n: 2 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'remove', requested: [], t: rawT }), 'poolNoticeRemoveRequested' + JSON.stringify({ n: 0 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'remove', requested: ['a/kept', 'a/paused-kept'], t: rawT }), 'poolNoticeNotRemoved' + JSON.stringify({ n: 2 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'remove', requested: ['a/marked-out', 'a/absent'], t: rawT }), 'poolNoticeRemovedAll' + JSON.stringify({ n: 2 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'remove', requested: ['a/kept', 'a/marked-out', 'a/absent'], t: rawT }), 'poolNoticeRemoved' + JSON.stringify({ n: 2, rest: 1 }))
  assert.equal(ui.describeOutcome({ rows: [] }, { action: 'remove', requested: ['a/x'], t: rawT }), 'poolNoticeRemovedAll' + JSON.stringify({ n: 1 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'remove', requested: ['a/kept', 'a/kept'], t: rawT }), 'poolNoticeNotRemoved' + JSON.stringify({ n: 1 }), 'duplicate requests are counted once')
  assert.equal(ui.describeOutcome({ ...named(rows), notice: '已持久化' }, { action: 'remove', requested: ['a/kept'], t: rawT }), '已持久化')
})

test('add outcome counts confirmed roster membership and reports current availability separately', () => {
  const rows = [
    R({ key: 'a/joined', enabled: true, usable: true, available: false, reason: 'unprobed' }),
    R({ key: 'a/outside', inPool: false }),
  ]
  assert.equal(ui.describeOutcome(null, { action: 'add', requested: ['a/joined'], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 1, action: 'add' }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'add', requested: [], t: rawT }), 'poolNoticeAccepted' + JSON.stringify({ n: 0, action: 'add' }))
  assert.equal(ui.describeOutcome({ ...named(rows), availableCount: 0 }, { action: 'add', requested: ['a/joined'], t: rawT }), 'poolNoticeAdded' + JSON.stringify({ n: 1, rest: 0, ok: 0 }))
  assert.equal(ui.describeOutcome({ ...named(rows), availableCount: 0 }, { action: 'add', requested: ['a/joined', 'a/outside', 'a/missing'], t: rawT }), 'poolNoticeAdded' + JSON.stringify({ n: 1, rest: 2, ok: 0 }))
  assert.equal(ui.describeOutcome(named(rows), { action: 'add', requested: ['a/outside', 'a/missing'], t: rawT }), 'poolNoticeAddNone' + JSON.stringify({ n: 2 }))
  assert.equal(ui.describeOutcome(named([R({ key: 'a/other' })]), { action: 'add', requested: ['a/new'], t: rawT }), 'poolNoticeAddNone' + JSON.stringify({ n: 1 }))
  assert.equal(ui.describeOutcome({ rows: [R({ key: 'a/joined', available: true, usable: true })] }, { action: 'add', requested: ['a/joined'], t: rawT }), 'poolNoticeAdded' + JSON.stringify({ n: 1, rest: 0, ok: 1 }), 'ok comes from the snapshot availability count')
})

test('unknown actions fall back to an unconfirmed acceptance sentence', () => {
  assert.equal(ui.describeOutcome(named([R({ key: 'a/x' })]), { action: 'future', requested: ['a/x', 'a/y'], t: rawT }),
    'poolNoticeAccepted' + JSON.stringify({ n: 2, action: 'future' }))
})

test('every outcome branch formats real zh/en copy without unresolved placeholders', () => {
  const pendingRows = named([R({ key: 'a/x', enabled: false, disabled: true, disabledBy: 'auto', available: false })])
  const calls = [
    [{ rows: [R({ key: 'a/x' })] }, { action: 'save', name: 'x' }],
    [{}, { action: 'flag' }],
    [{ ...named([R({ key: 'a/x' })]), enabledCount: 2, memberCount: 3, availableCount: 1 }, { action: 'pause', name: 'x', requested: ['a/x'] }],
    [null, { action: 'pause', requested: ['a/x'], name: 'x' }],
    [named([R({ key: 'a/x' })]), { action: 'resume', requested: ['a/x'] }],
    [named([R({ key: 'a/x' }), R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'manual' })]), { action: 'resume', requested: ['a/x', 'a/y'] }],
    [named([R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'manual' })]), { action: 'resume', requested: ['a/y'] }],
    [{ ...pendingRows, pending: 1, retried: 0, verified: 0, failed: 0 }, { action: 'resume', requested: ['a/x'] }],
    [{ ...pendingRows, pending: 1, retried: 0, verified: 0, failed: 0 }, { action: 'retry', requested: ['a/x'] }],
    [named([R({ key: 'a/x' }), R({ key: 'a/y', enabled: false, disabled: true, disabledBy: 'auto' })]), { action: 'retry', requested: ['a/x', 'a/y'], }],
    [{ ...pendingRows, verified: 0, failed: 1, retried: 1, pending: 0 }, { action: 'retry', requested: ['a/x'] }],
    [named([R({ key: 'a/x' }), R({ key: 'a/y' })]), { action: 'retry', requested: ['a/x', 'a/missing'] }],
    [named([R({ key: 'a/y' })]), { action: 'remove', requested: ['a/x'] }],
    [named([R({ key: 'a/x' }), R({ key: 'a/y' })]), { action: 'remove', requested: ['a/x', 'a/y'] }],
    [named([R({ key: 'a/x' })]), { action: 'add', requested: ['a/x', 'a/y'] }],
    [named([R({ key: 'a/other' })]), { action: 'add', requested: ['a/x'] }],
    [null, { action: 'add', requested: ['a/x'] }],
    [null, { action: 'remove', requested: ['a/x'] }],
    [{ rows: [] }, { action: 'future', requested: ['a/x'] }],
  ]
  const texts = new Set()
  for (const locale of ['zh', 'en']) {
    const t = localized(locale)
    for (const [out, options] of calls) {
      for (const action of options.action === 'save' ? ['save'] : options.action === 'flag' ? ['flag'] : options.action === 'future' ? ['future'] : [options.action]) {
        const text = ui.describeOutcome(out, { ...options, action, t })
        assert.ok(text.length > 0, locale + ' ' + action)
        assert.ok(!text.includes('«missing:'), locale + ' ' + action + ' unresolved placeholder in ' + text)
        assert.ok(!/\{\w+\}/.test(text), locale + ' ' + action + ' raw placeholder in ' + text)
        assert.ok(!/^pool[A-Z]/.test(text), locale + ' ' + action + ' fell back to raw key ' + text)
        texts.add(text)
      }
    }
  }
  assert.ok(texts.size >= 30)
})

// ---------------------------------------------------------------------------
// Static wiring checks for the real component (not a rendered UI test)
// ---------------------------------------------------------------------------

test('ModelPools uses the shared helper API and explicit all-status default', () => {
  for (const fn of ['normalizeRows', 'addableRows', 'poolCounts', 'summaryCounts', 'classifyRow', 'rowOperation', 'canRemoveRow', 'filterRows', 'planBatch', 'buildActionPayload', 'buildTogglePayload', 'snapshotOf', 'describeOutcome', 'dash']) {
    assert.ok(component.includes(fn + '('), 'component calls ' + fn)
  }
  assert.ok(component.includes("useState('all')"))
  assert.ok(!component.includes('models: next'))
  assert.ok(!component.includes('save({ remove'))
  assert.ok(!component.includes('save({ add'))
  assert.ok(!component.includes('save({ models'))
  assert.ok(component.includes("useState(null)"), 'no pre-confirmed removal state')
})

test('default pool toggles send only /toggle and named pools never use it for membership', () => {
  const setEnabled = between(component, 'const setEnabled = async', '// 命名池的成员动作只发')
  assert.ok(setEnabled.includes("request('/toggle'"))
  assert.ok(setEnabled.includes('JSON.stringify(payload)'))
  assert.ok(setEnabled.includes('buildTogglePayload(keys, enabled)'))
  assert.ok(!setEnabled.includes("request('/pools'"))
  assert.ok(!setEnabled.includes('remove'))
  assert.equal((component.match(/request\('\/toggle'/g) || []).length, 1)
  assert.equal((component.match(/request\('\/pools'/g) || []).length, 5, 'five /pools call sites: list GET, flag save, runAction, create, delete')
  // Row switches only consult rowOperation, and default switches only call setEnabled.
  const rowSwitch = between(component, 'if (isDefaultPool) {', 'if (op.kind === \'member\') void runAction(op.action, [row.key])')
  assert.ok(rowSwitch.includes("op.kind === 'toggle'"))
  assert.ok(rowSwitch.includes('void setEnabled('))
  assert.ok(!rowSwitch.includes("'remove'"))
  // Named batch buttons must never call setEnabled / send a toggle plan.
  assert.equal((component.match(/setEnabled\(/g) || []).length, 3, 'setEnabled calls: default batch on/off and row switch only')
  assert.ok(component.includes("runAction('pause', pausePlan.keys)"))
  assert.ok(component.includes("runAction('resume', resumePlan.keys)"))
  assert.ok(component.includes("runAction('retry', retryPlan.keys)"))
  assert.ok(component.includes("openRemove(removePlan.keys, 'batch')"))
})

test('named member actions go through buildActionPayload -> runAction -> POST /pools only', () => {
  const runAction = between(component, 'const runAction = async', '// 真正的移出请求只从这里发出')
  assert.ok(runAction.includes('buildActionPayload(poolName, action, keys, options)'))
  assert.ok(runAction.includes("request('/pools'"))
  assert.ok(runAction.includes('JSON.stringify(payload)'))
  assert.ok(runAction.includes('describeOutcome(out'))
  assert.ok(runAction.includes('requested: payload.keys'))
  assert.ok(runAction.includes('defaultPool: false'))
  assert.ok(!runAction.includes('setEnabled'))
  assert.ok(!runAction.includes('save('))
  assert.equal((component.match(/runAction\('(pause|resume|retry|remove|add)'/g) || []).length, 7)
  assert.ok(component.includes("runAction('add', selectedAddKeys)"), 'multi-selected available candidates can be added in one batch')
  const labels = ['pause', 'resume', 'retry', 'remove', 'add']
  for (const action of labels) assert.ok(component.includes('runAction(\'' + action + '\''), 'missing wired named action ' + action)
  assert.ok(!/runAction\('(on|off|toggle)'/.test(component))
})

test('flags keep the old POST /pools flag body but do not claim a saved flag without counters', () => {
  const save = between(component, 'const save = async', 'const setFlag =')
  assert.ok(save.includes('JSON.stringify({ name: poolName, ...payload })'))
  assert.ok(save.includes('const snap = snapshotOf(out)'))
  assert.ok(save.includes('if (snap) setData(snap)'))
  assert.ok(save.includes("describeOutcome(out, { action: 'flag'"))
  assert.ok(!save.includes('poolSaved\'') || save.includes('action: \'flag\''), 'notice decided by describeOutcome')
  assert.ok(component.includes('const setFlag = (key, value) => save({ [key]: value })'))
  for (const flag of ["setFlag('autoMode', !data?.autoMode)", "setFlag('enforce', !data?.enforce)", "setFlag('tierLock', data?.tierLock === 'off' ? 'prefer' : 'off')"]) {
    assert.ok(component.includes(flag), 'missing flag toggle ' + flag)
  }
  assert.equal((component.match(/setFlag\(/g) || []).length, 3, 'three flag switches')
})

test('create and delete keep reserved names, exact POST bodies, and confirmation before delete', () => {
  const create = between(component, 'const createPool = async', 'const canDelete =')
  assert.ok(create.includes("newName.trim().toLowerCase()"))
  assert.ok(create.includes('/^[\\p{L}\\p{N}][\\p{L}\\p{N}._-]{0,31}$/u'))
  assert.ok(create.includes("request('/pools', { method: 'POST', body: JSON.stringify({ name }) })"))
  assert.ok(create.includes("setNotice(t('poolCreated', { name }))"))
  assert.ok(create.includes('await loadList()'))
  assert.ok(create.includes('await load(name)'))
  assert.ok(component.includes("const canDelete = Boolean(poolName) && poolName !== 'session'"))
  const del = between(component, 'const deletePool = async', 'const rows = normalizeRows')
  assert.ok(del.includes("const ask = typeof window !== 'undefined' ? window.confirm : undefined"))
  assert.ok(del.includes("if (typeof ask === 'function' && !ask(t('poolDeleteConfirm', { name: poolName }))) return"))
  assert.ok(del.includes("request('/pools', { method: 'POST', body: JSON.stringify({ name: poolName, delete: true }) })"))
  assert.ok(del.includes("const gone = poolName"))
  assert.ok(del.includes("setNotice(t('poolDeleted', { name: gone }))"))
  assert.ok(del.includes("await loadList()"))
  assert.ok(del.includes("await load('session')"))
})

test('removing a member merely opens an inline confirmation; only confirmRemoval can send it', () => {
  const confirm = between(component, 'const confirmRemoval = async', 'const createPool =')
  assert.ok(confirm.includes('if (busy || !confirmRemove) return'))
  assert.ok(confirm.includes("confirmRemove.why !== '' ? confirmRemove.why : 'user'"))
  assert.ok(confirm.includes("await runAction('remove', keys, { why })"))
  assert.ok(!confirm.includes('request('))
  const open = between(component, 'const openRemove =', 'const batchButton =')
  assert.ok(open.includes('setConfirmRemove({ keys: keys.slice(), why })'))
  assert.ok(!open.includes('request(') && !open.includes('runAction(') && !open.includes('save('))
  assert.ok(component.includes("openRemove([row.key], 'user')"))
  assert.ok(component.includes('openRemove(removePlan.keys, \'batch\')'))
  assert.ok(component.includes("await runAction('remove', [row.key]") === false, 'row action switch must not remove directly')
  // Inline dialog exists with both buttons wired to cancel/confirm, and rendered before any row switch.
  assert.ok(component.includes("role: 'alertdialog'"))
  assert.ok(component.includes("t('poolRemoveConfirm', { n: confirmRemove.keys.length })"))
  assert.ok(component.includes('void confirmRemoval()'))
  assert.ok(component.includes('if (!busy) setConfirmRemove(null)'))
  assert.ok(component.indexOf("className: 'mh-pool-confirm'") < component.indexOf("className: 'mh-row mh-pool-row'"))
  // Row remove button only opens the confirmation.
  const rowRemove = between(component, "title: t('poolTitleRemove')", 'filtered.length > shown.length')
  assert.ok(rowRemove.includes('openRemove([row.key]'))
  assert.ok(!rowRemove.includes('runAction') && !rowRemove.includes('request(') && !rowRemove.includes('confirmRemoval'))
  // Switching pools or refreshing clears the pending confirmation.
  assert.ok(component.includes('setConfirmRemove(null)'))
  assert.equal((component.match(/useEffect\(/g) || []).length, 2, 'only list and current-pool effects')
})

test('candidate add UI is explicit, conditional, and feeds the same add action', () => {
  assert.ok(component.includes('addableRows(data)'))
  assert.ok(component.includes('Array.isArray(data.candidates)'))
  assert.ok(component.includes('const hasCandidateList = !isDefaultPool'))
  assert.ok(component.includes('hasCandidateList\n          ? h('), 'candidate area is gated')
  assert.ok(component.includes("runAction('add', addPlan.keys)"))
  assert.ok(component.includes("runAction('add', [row.key])"))
  assert.ok(component.includes("className: 'mh-pool-add'"))
  const addSection = component.slice(component.indexOf("className: 'mh-pool-add'"))
  assert.ok(!addSection.includes('setEnabled') && !addSection.includes("runAction('remove'") && !addSection.includes('openRemove'))
  assert.ok(!addSection.includes('mh-row mh-pool-row'), 'addable rows are never rendered as pool members')
  assert.ok(!addSection.includes('mh-switch'), 'addable candidates do not get member switches')
})

test('rendering stays snapshot-driven: counts, badges, open confirmation, and honest notices', () => {
  assert.ok(component.includes("t('poolCount', {"))
  assert.ok(component.includes('n: dash(counts.enabledCount)'))
  assert.ok(component.includes('ok: dash(counts.availableCount)'))
  assert.ok(component.includes('paused: dash(counts.disabledCount)'))
  assert.ok(component.includes('total: dash(counts.memberCount)'))
  assert.ok(component.includes('const summary = summaryCounts(item)'))
  assert.ok(component.includes("n: dash(summary.enabledCount)"))
  assert.ok(component.includes('String(summary.display)'))
  assert.ok(component.includes('const view = classifyRow(row, { defaultPool: isDefaultPool })'))
  assert.ok(component.includes('const tone = view.tone === \'ok\' ? \'mh-ok\' : view.tone === \'bad\' ? \'mh-bad\' : \'mh-warn\''))
  assert.ok(component.includes('t(view.badgeKey)'))
  assert.ok(component.includes("role: 'status'"), 'notice region is marked as a status')
  assert.ok(component.includes('notice ? h(') && component.includes('error ? h('))
  assert.ok(component.includes('await load(poolName)'), 'actions refresh current pool')
  assert.ok(component.includes('setNotice(describeOutcome(out'), 'named outcome comes from the helper')
  // No stale placeholder success notice may bypass describeOutcome.
  assert.ok(!component.includes("setNotice(t('poolSaved'"))
  assert.ok(!component.includes("setData(out)"), 'POST responses are not blindly installed as snapshots')
  assert.ok(component.includes('setData(snap)'))
  // Tabs derive enabled badge from the summary helper and hint carries all four counts.
  assert.ok(component.includes("aria-pressed': item.name === poolName ? 'true' : 'false'"))
  assert.ok(component.includes("n: dash(summary.enabledCount)"))
  assert.ok(component.includes('ok: dash(summary.availableCount)'))
  assert.ok(component.includes('total: dash(summary.memberCount)'))
})

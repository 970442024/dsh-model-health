import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONSUMER_TTL_MS,
  MAX_CONSUMERS,
  normalizeConsumerId,
  normalizeConsumer,
  normalizeConsumers,
  touchConsumers,
  summarizeConsumers,
} from '../lib/consumers.js'

const now = 1_796_670_000_000

test('ids are trimmed, stripped of control characters and capped', () => {
  assert.equal(normalizeConsumerId('  honcho \n'), 'honcho')
  assert.equal(normalizeConsumerId('a\u0000b'), 'ab')
  assert.equal(normalizeConsumerId('x'.repeat(200)).length, 64)
  assert.equal(normalizeConsumerId(undefined), '')
  // 中文 id 合法：这是用户可见的名字，不是内部枚举。
  assert.equal(normalizeConsumerId('桌宠服务'), '桌宠服务')
})

test('the first touch creates an entry', () => {
  const out = touchConsumers([], { id: 'honcho', kind: 'app', channel: 'bridge', label: 'Honcho' }, { now })
  assert.equal(out.created, true)
  assert.equal(out.changed, true)
  assert.deepEqual(out.list, [
    {
      id: 'honcho',
      kind: 'app',
      channel: 'bridge',
      label: 'Honcho',
      pool: '',
      calls: 1,
      firstSeenAt: now,
      lastSeenAt: now,
      lastAction: '',
    },
  ])
})

test('a later heartbeat increments calls but never erases what is known', () => {
  const first = touchConsumers([], { id: 'honcho', kind: 'app', channel: 'bridge', label: 'Honcho' }, { now })
  const second = touchConsumers(first.list, { id: 'honcho' }, { now: now + 1000 })
  const entry = second.list[0]
  assert.equal(entry.calls, 2)
  assert.equal(entry.kind, 'app', 'a bare heartbeat must not reset kind')
  assert.equal(entry.channel, 'bridge', 'a bare heartbeat must not reset channel')
  assert.equal(entry.label, 'Honcho', 'a bare heartbeat must not blank the label')
  assert.equal(entry.firstSeenAt, now)
  assert.equal(entry.lastSeenAt, now + 1000)
})

test('an explicit value wins over the remembered one', () => {
  const first = touchConsumers([], { id: 'x', kind: 'app' }, { now })
  const second = touchConsumers(first.list, { id: 'x', kind: 'plugin', channel: 'in-process' }, { now: now + 5 })
  assert.equal(second.list[0].kind, 'plugin')
  assert.equal(second.list[0].channel, 'in-process')
})

test('unknown kinds and channels fall back instead of being stored raw', () => {
  const out = touchConsumers([], { id: 'x', kind: 'vibes', channel: 'carrier-pigeon' }, { now })
  assert.equal(out.list[0].kind, 'unknown')
  assert.equal(out.list[0].channel, 'http')
})

test('missing id is a no-op, not an entry named "undefined"', () => {
  const out = touchConsumers([], { kind: 'app' }, { now })
  assert.equal(out.changed, false)
  assert.equal(out.created, false)
  assert.deepEqual(out.list, [])
})

test('stale entries expire and the table stays bounded', () => {
  const old = { id: 'ancient', kind: 'app', channel: 'http', calls: 4, firstSeenAt: 0, lastSeenAt: now - CONSUMER_TTL_MS - 1 }
  const fresh = { id: 'fresh', kind: 'app', channel: 'http', calls: 1, firstSeenAt: now, lastSeenAt: now }
  assert.deepEqual(
    normalizeConsumers([old, fresh], { now }).map((row) => row.id),
    ['fresh'],
  )

  const many = []
  for (let i = 0; i < MAX_CONSUMERS + 25; i += 1) {
    many.push({ id: `c${i}`, kind: 'app', channel: 'http', calls: 1, firstSeenAt: now, lastSeenAt: now + i })
  }
  const capped = normalizeConsumers(many, { now: now + 1000 })
  assert.equal(capped.length, MAX_CONSUMERS)
  // 新的留下，旧的先丢
  assert.equal(capped[0].id, `c${MAX_CONSUMERS + 24}`)
  assert.equal(capped.some((row) => row.id === 'c0'), false)
})

test('duplicate ids collapse to the freshest record', () => {
  const list = [
    { id: 'dup', kind: 'app', channel: 'http', calls: 1, firstSeenAt: now, lastSeenAt: now },
    { id: 'dup', kind: 'plugin', channel: 'in-process', calls: 9, firstSeenAt: now, lastSeenAt: now + 500 },
  ]
  const out = normalizeConsumers(list, { now: now + 1000 })
  assert.equal(out.length, 1)
  assert.equal(out[0].calls, 9)
  assert.equal(out[0].kind, 'plugin')
})

test('summary counts only what was active recently', () => {
  const list = [
    { id: 'a', kind: 'app', calls: 1, firstSeenAt: now, lastSeenAt: now },
    { id: 'b', kind: 'app', calls: 1, firstSeenAt: now - 3_600_000, lastSeenAt: now - 3_600_000 },
  ]
  const summary = summarizeConsumers(list, { now })
  assert.equal(summary.total, 2)
  assert.equal(summary.active, 1)
  assert.equal(summary.lastAt, now)
})

test('a malformed record is dropped rather than stored half-baked', () => {
  assert.equal(normalizeConsumer({ id: '' }), undefined)
  assert.equal(normalizeConsumer(null), undefined)
  assert.equal(normalizeConsumer('nope'), undefined)
})

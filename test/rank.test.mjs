import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TIERS,
  tierById,
  tierOfScore,
  scoreModel,
  rankModels,
  sameBand,
  preferSameBand,
} from '../lib/rank.js'

test('tiers are ordered and have stable ids', () => {
  assert.deepEqual(
    TIERS.map((tier) => tier.id),
    ['unknown', 'weak', 'light', 'standard', 'good', 'strong'],
  )
  assert.ok(TIERS.every((tier, i) => i === 0 || tier.rank > TIERS[i - 1].rank))
})

test('tierById accepts ids, numeric ranks and rejects junk', () => {
  assert.equal(tierById('strong').id, 'strong')
  assert.equal(tierById('GOOD').id, 'good')
  assert.equal(tierById(4).id, 'good')
  assert.equal(tierById(0).id, 'unknown')
  assert.equal(tierById('nonsense'), null)
})

test('tierOfScore maps thresholds and clamps non-finite input to unknown', () => {
  assert.equal(tierOfScore(0).id, 'weak')
  assert.equal(tierOfScore(39).id, 'weak')
  assert.equal(tierOfScore(40).id, 'light')
  assert.equal(tierOfScore(80).id, 'standard')
  assert.equal(tierOfScore(400).id, 'strong')
  assert.equal(tierOfScore(NaN).id, 'unknown')
})

test('deterministic: same input produces identical output', () => {
  const input = { id: 'some-flagship-pro', contextWindow: 200000, pricing: { input: 3 } }
  assert.deepEqual(scoreModel(input, { providerId: 'p' }), scoreModel(input, { providerId: 'p' }))
})

test('flagship hints outrank lightweight hints', () => {
  const big = scoreModel({ id: 'model-opus-pro', contextWindow: 200000 }, { providerId: 'p' })
  const small = scoreModel({ id: 'model-mini-flash', contextWindow: 8000 }, { providerId: 'p' })
  assert.ok(big.rank > small.rank, `${big.tier} should outrank ${small.tier}`)
  assert.ok(big.score > small.score)
})

test('latency can never cross a tier boundary', () => {
  const base = { id: 'plain-model', contextWindow: 100000 }
  const slow = scoreModel(base, { providerId: 'p', latencyMs: 60_000 })
  const fast = scoreModel(base, { providerId: 'p', latencyMs: 1 })
  assert.equal(slow.tier, fast.tier)
  assert.ok(fast.score - slow.score <= 12)
})

test('free models are capped at light by default', () => {
  const out = scoreModel({ id: 'flagship-opus-max', contextWindow: 1_000_000 }, { providerId: 'p', freeProviderPattern: '^p$' })
  assert.equal(out.free, true)
  assert.ok(out.rank <= 2, `free model tier must be <= light, got ${out.tier}`)
  const uncapped = scoreModel(
    { id: 'flagship-opus-max', contextWindow: 1_000_000 },
    { providerId: 'p', freeProviderPattern: '^p$', freeNeverStrong: false },
  )
  assert.ok(uncapped.rank > out.rank)
})

test('free detection covers name, id, suffix and zero price', () => {
  assert.equal(scoreModel({ id: 'x-free' }).free, true)
  assert.equal(scoreModel({ id: 'x', pricing: { input: 0 } }).free, true)
  assert.equal(scoreModel({ id: 'x' }, { providerId: 'p', providers: { p: { free: true } } }).free, true)
  assert.equal(scoreModel({ id: 'x', pricing: { input: 3 } }).free, false)
})

test('provider tierMax caps the tier', () => {
  const out = scoreModel(
    { id: 'opus-max', contextWindow: 1_000_000, pricing: { input: 9 } },
    { providerId: 'p', providers: { p: { tierMax: 'good' } } },
  )
  assert.ok(out.rank <= 4)
  assert.ok(out.reasons.includes('provider:tierMax'))
})

test('explicit overrides win over heuristics', () => {
  const out = scoreModel(
    { id: 'nano-mini-flash' },
    { providerId: 'p', overrides: { 'p/nano-mini-flash': { tier: 'strong' } } },
  )
  assert.equal(out.tier, 'strong')
  assert.ok(out.reasons.includes('override:tier'))
})

test('excluded models sort last but are preserved for explanation', () => {
  const rows = rankModels(
    [
      { provider: 'p', id: 'opus' },
      { provider: 'p', id: 'broken', excluded: true },
    ],
    { overrides: { 'p/broken': { exclude: true } } },
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].modelId, 'opus')
  assert.equal(rows[1].excluded, true)
  assert.ok(rows[1].reasons.includes('override:excluded'))
})

test('rankModels is stable and honours key order as final tie-breaker', () => {
  const rows = rankModels([
    { provider: 'b', id: 'same' },
    { provider: 'a', id: 'same' },
  ])
  assert.deepEqual(rows.map((row) => row.key), ['a/same', 'b/same'])
})

test('sameBand rejects unknown rank and accepts +/-1', () => {
  assert.equal(sameBand(4, 4), true)
  assert.equal(sameBand(4, 3), true)
  assert.equal(sameBand(4, 5), true)
  assert.equal(sameBand(4, 2), false)
  assert.equal(sameBand(0, 0), false)
  assert.equal(sameBand(undefined, 3), false)
})

test('preferSameBand falls back when nobody shares the band', () => {
  const rows = [{ rank: 2 }, { rank: 2 }]
  const fallback = preferSameBand(rows, 5)
  assert.equal(fallback.fallback, true)
  assert.equal(fallback.rows.length, 2)

  const hit = preferSameBand([{ rank: 2 }, { rank: 5 }], 5)
  assert.equal(hit.fallback, false)
  assert.deepEqual(hit.rows, [{ rank: 5 }])
})

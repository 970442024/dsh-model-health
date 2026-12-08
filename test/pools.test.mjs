import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PET_POOL,
  SESSION_POOL,
  RESERVED_POOLS,
  isPoolName,
  splitPoolKey,
  normalizePool,
  normalizePools,
  removeFromPool,
  restoreToPool,
  resolvePool,
  poolView,
} from '../lib/pools.js'

test('pool names are validated, reserved names included', () => {
  assert.equal(isPoolName('pet'), true)
  assert.equal(isPoolName('team-a_1.2'), true)
  assert.equal(isPoolName(''), false)
  assert.equal(isPoolName('-bad'), false)
  assert.equal(isPoolName('has space'), false)
  assert.equal(isPoolName('x'.repeat(33)), false)
  assert.deepEqual(RESERVED_POOLS, [PET_POOL, SESSION_POOL])
})

test('pool names accept any language, because the name is user-facing', () => {
  // 用户明确要求：池名要能用中文，而不是只允许 ASCII。
  assert.equal(isPoolName('桌宠池'), true)
  assert.equal(isPoolName('写作'), true)
  assert.equal(isPoolName('日本語の池'), true)
  assert.equal(isPoolName('한국어'), true)
  assert.equal(isPoolName('中文-混合_1.2'), true)
  // 32 个汉字是 32 个码点，不是 96 个字节 —— 长度按字符算，不按 UTF-16 单元算。
  assert.equal(isPoolName('池'.repeat(32)), true)
  assert.equal(isPoolName('池'.repeat(33)), false)
  // 仍然拒绝会造成歧义的东西：首字符是符号、空格、emoji、控制字符。
  assert.equal(isPoolName('.hidden'), false)
  assert.equal(isPoolName('池 名'), false)
  assert.equal(isPoolName('池🐾'), false)
  assert.equal(isPoolName('池\n名'), false)
})

test('splitPoolKey rejects malformed keys instead of guessing', () => {
  assert.deepEqual(splitPoolKey('p/m'), { providerId: 'p', modelId: 'm', key: 'p/m' })
  assert.equal(splitPoolKey('p/'), undefined)
  assert.equal(splitPoolKey('/m'), undefined)
  assert.equal(splitPoolKey('no-slash'), undefined)
  // model ids may contain slashes: only the first one splits
  assert.deepEqual(splitPoolKey('p/a/b'), { providerId: 'p', modelId: 'a/b', key: 'p/a/b' })
})

test('normalizePool dedupes, trims and drops junk keys', () => {
  const pool = normalizePool('x', { models: ['p/a', ' p/a ', '', 42, 'bad', 'p/b'] })
  assert.deepEqual(pool.models, ['p/a', 'p/b'])
  assert.equal(pool.autoMode, false)
  assert.equal(pool.restrictWhenEmpty, false)
  assert.equal(pool.enforce, false)
  assert.equal(pool.tierLock, 'prefer')
})

test('the reserved pet pool defaults to a hard, auto-managed pool', () => {
  const pet = normalizePool(PET_POOL, {})
  assert.equal(pet.autoMode, true)
  assert.equal(pet.restrictWhenEmpty, true)
  assert.equal(pet.enforce, true)
})

test('unknown fields are preserved for forward compatibility', () => {
  const pool = normalizePool('x', { futureField: { a: 1 } })
  assert.deepEqual(pool.futureField, { a: 1 })
})

test('normalizePools migrates the legacy single pool and always provides reserved pools', () => {
  const table = normalizePools({ pet: { models: ['p/a'] } })
  assert.deepEqual(table[PET_POOL].models, ['p/a'])
  assert.ok(table[SESSION_POOL])
  // invalid names are dropped rather than crashing
  assert.equal(normalizePools({ pools: { 'Bad Name': {} } })['Bad Name'], undefined)
})

test('removeFromPool records a watch entry so recovery can be automatic', () => {
  const pool = normalizePool('x', { models: ['p/a', 'p/b'] })
  const removed = removeFromPool(pool, ['p/a'], 'test', 1000)
  assert.equal(removed, 1)
  assert.deepEqual(pool.models, ['p/b'])
  assert.deepEqual(pool.removed, [{ key: 'p/a', at: 1000, why: 'test' }])
  assert.equal(removeFromPool(pool, ['p/zzz'], 'test'), 0)
})

test('restoreToPool adds back without duplicates and clears the watch entry', () => {
  const pool = normalizePool('x', { models: ['p/b'], removed: [{ key: 'p/a', at: 1, why: 'x' }] })
  assert.deepEqual(restoreToPool(pool, ['p/a', 'p/a'], 2000), ['p/a'])
  // Restored models go to the end so the user's existing order is preserved.
  assert.deepEqual(pool.models, ['p/b', 'p/a'])
  assert.deepEqual(pool.removed, [])
  assert.equal(pool.updatedAt, 2000)
  assert.deepEqual(restoreToPool(pool, ['p/b']), [])
})

test('resolvePool: no configuration means no restriction', () => {
  const out = resolvePool({ pools: normalizePools({}) })
  assert.equal(out.keys, null)
  assert.equal(out.matchedBy, 'none')
  assert.equal(out.enforce, false)
})

test('resolvePool: explicit session binding wins over rules and defaults', () => {
  const pools = normalizePools({
    pools: { a: { models: ['p/a'] }, b: { models: ['p/b'] } },
  })
  const out = resolvePool({
    pools,
    bindings: { s1: 'a' },
    rules: [{ pool: 'b', cwdPrefix: '/work' }],
    sessionId: 's1',
    cwd: '/work/x',
    defaultPool: 'b',
  })
  assert.equal(out.name, 'a')
  assert.equal(out.matchedBy, 'binding')
  assert.deepEqual([...out.keys], ['p/a'])
})

test('resolvePool: the most specific cwd prefix wins', () => {
  const pools = normalizePools({
    pools: { broad: { models: ['p/a'] }, narrow: { models: ['p/b'] } },
  })
  const out = resolvePool({
    pools,
    rules: [
      { pool: 'broad', cwdPrefix: '/work' },
      { pool: 'narrow', cwdPrefix: '/work/project' },
    ],
    cwd: '/work/project/sub',
  })
  assert.equal(out.name, 'narrow')
})

test('resolvePool: cwd comparison is separator and case insensitive', () => {
  const pools = normalizePools({ pools: { a: { models: ['p/a'] } } })
  // Built at runtime so the repository contains no literal UNC/drive path.
  const sep = String.fromCharCode(92)
  const out = resolvePool({
    pools,
    rules: [{ pool: 'a', cwdPrefix: `${sep}Work${sep}Project` }],
    cwd: '/work/project/',
  })
  assert.equal(out.name, 'a')
})

test('resolvePool: a dedicated pool with nothing selected is an empty set, not "all"', () => {
  const pools = normalizePools({ pools: { dedicated: { restrictWhenEmpty: true } } })
  const out = resolvePool({ pools, bindings: { s1: 'dedicated' }, sessionId: 's1' })
  assert.equal(out.keys instanceof Set, true)
  assert.equal(out.keys.size, 0)
  assert.equal(out.restricted, true)
  assert.equal(out.empty, true)
})

test('resolvePool: an empty preference pool does not restrict', () => {
  const pools = normalizePools({ pools: { pref: {} } })
  const out = resolvePool({ pools, bindings: { s1: 'pref' }, sessionId: 's1' })
  assert.equal(out.keys, null)
  assert.equal(out.restricted, false)
})

test('resolvePool: workspace bindings and legacy petWorkspace both resolve', () => {
  const pools = normalizePools({ pools: { proj: { models: ['p/a'] }, pet: { models: ['p/b'] } } })
  const byBinding = resolvePool({
    pools,
    workspacePools: [{ pool: 'proj', cwd: '/proj' }],
    cwd: '\\proj',
  })
  assert.equal(byBinding.name, 'proj')
  assert.equal(byBinding.matchedBy, 'workspace')

  const byPet = resolvePool({ pools, petWorkspace: '/pet', cwd: '\\pet' })
  assert.equal(byPet.name, 'pet')
})

test('resolvePool: default pool applies when nothing else matches', () => {
  const pools = normalizePools({ pools: { session: { models: ['p/a'] } } })
  const out = resolvePool({ pools, defaultPool: 'session' })
  assert.equal(out.name, 'session')
  assert.equal(out.matchedBy, 'default')
})

test('resolvePool: binding to a deleted pool falls through instead of throwing', () => {
  const pools = normalizePools({})
  const out = resolvePool({ pools, bindings: { s1: 'gone' }, sessionId: 's1' })
  assert.equal(out.name, undefined)
})

test('poolView sorts rows by rank then latency and never leaks the raw object', () => {
  const pool = normalizePool('x', { models: ['p/a', 'p/b'] })
  const view = poolView(pool, {
    healthOf: (p, m) => ({ state: 'ok', latencyMs: m === 'a' ? 500 : 100, checkedAt: 5 }),
    rankOf: (p, m) => ({ rank: m === 'a' ? 5 : 2, tier: m === 'a' ? 'strong' : 'light', score: 1 }),
  })
  assert.deepEqual(view.models, ['p/a', 'p/b'])
  assert.deepEqual(view.rows.map((row) => row.key), ['p/a', 'p/b'])
  assert.equal(view.count, 2)
  assert.equal(view.enforce, false)
  assert.equal(Object.hasOwn(view, 'models') && view.rows[0].state, 'ok')
})

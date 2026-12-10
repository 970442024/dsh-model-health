import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  composePanel,
  panelView,
  stripText,
  splitKey,
  TIER_RANK,
  isDefaultPool,
  poolLabel,
  shortModel,
} from '../lib/index.js'

test('TIER_RANK 与引擎保持一致', () => {
  assert.deepEqual(TIER_RANK, { strong: 5, good: 4, standard: 3, light: 2, weak: 1, unknown: 0 })
})

test('splitKey 解析 provider/model', () => {
  assert.deepEqual(splitKey('openai/gpt-4o'), { providerId: 'openai', modelId: 'gpt-4o' })
  assert.equal(splitKey('no-slash'), undefined)
  assert.equal(splitKey('a/'), undefined)
})

test('isDefaultPool 与 poolLabel', () => {
  assert.equal(isDefaultPool('session'), true)
  assert.equal(isDefaultPool(null), true)
  assert.equal(isDefaultPool('my-pool'), false)
  assert.equal(poolLabel('session', 'zh-CN'), '默认（全部可用）')
  assert.equal(poolLabel('session', 'en-US'), 'Default (all available)')
  assert.equal(poolLabel('cheap', 'zh-CN'), 'cheap')
})

test('shortModel 截断', () => {
  assert.equal(shortModel('abcdefghijklmnopqrstuvwxyz', 10), 'abcdefghi…')
  assert.equal(shortModel('short', 10), 'short')
})

test('composePanel 输出引擎不可用时的提示数据', () => {
  const data = composePanel({ state: { ok: false, body: null } }, { locale: 'zh-CN' })
  assert.equal(data.engineOk, false)
  assert.equal(data.autoText, '关')
  assert.equal(data.usableText, '0/0')
})

test('composePanel 排序按档位优先', () => {
  const input = {
    state: { ok: true, body: { running: false } },
    prefs: { ok: true, body: { prefs: {} } },
    pools: { ok: true, body: { pools: [] } },
    models: { ok: true, body: { models: [
      { key: 'p/weak', name: 'weak', provider: 'p', tier: 'weak', enabled: true, usable: true, latencyMs: 10 },
      { key: 'p/strong', name: 'strong', provider: 'p', tier: 'strong', enabled: true, usable: true, latencyMs: 100 },
    ] } },
    consumers: { ok: true, body: { consumers: [] } },
    failover: { ok: true, body: { stats: {}, cooldowns: [] } },
    bridge: { ok: true, body: {} },
    bridgeStats: { ok: true, body: {} },
    switchStatus: { ok: true, body: { history: [] } },
    auto: true,
    scope: { ok: true, body: { pool: null } },
  }
  const data = composePanel(input, { memo: { sortKey: 'tier' } })
  assert.equal(data.modelRows[0].title, 'strong')
  assert.equal(data.usableText, '2/2')
})

test('panelView 引擎不可用时置顶 callout', () => {
  const view = panelView({ engineOk: false }, 'zh-CN')
  assert.equal(view.children[0].type, 'callout')
  assert.equal(view.children[0].tone, 'bad')
})

test('stripText 未开自动', () => {
  const out = stripText({ auto: false }, 'zh-CN')
  assert.equal(out.text, '○手动·已关闭')
})

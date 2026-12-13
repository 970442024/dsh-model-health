import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  composePanel,
  panelView,
  stripText,
  splitKey,
  splitName,
  reasonText,
  TITLE_CHARS,
  TIER_RANK,
  isDefaultPool,
  poolLabel,
  shortModel,
  selectModels,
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

test('stripText 切换闪示写成 A→B，且绝不超桥接 24 字上限', () => {
  const cases = [
    ['raccoon/sn-glm-5-3-flash', 'sensenova/sensenova-6.8-flash'],
    ['custom-openrouter/nvidia/nemotron-3.5-super-vl:free', 'custom-sensenova/deepseek-flash'],
    ['buddy/deepseek-v4.1-flash-1017', 'trae/doubao-2.0-mini'],
  ]
  for (const [from, to] of cases) {
    const out = stripText({ auto: true, activeModel: to, switchFrom: from, switchTo: to }, 'zh-CN')
    assert.ok([...out.text].length <= 24, `超长：${out.text}`)
    assert.match(out.text, /→/, '必须看得出从哪切到哪')
    assert.equal(out.icon, 'sparkle')
  }
  // 裸模型名（无 provider 前缀）不能抛错 —— splitKey 对这种 key 返回 undefined
  const bare = stripText({ auto: true, activeModel: 'glm-5.3', switchFrom: 'glm-5.3', switchTo: 'deepseek-flash' }, 'zh-CN')
  assert.match(bare.text, /glm-5\.3→deepseek-flash/)
  // 只有 to 时也要有内容
  const only = stripText({ auto: true, activeModel: 'x', switchTo: 'custom-sensenova/deepseek-flash' }, 'zh-CN')
  assert.match(only.text, /deepseek-flash/)
})

test('splitName 把超长模型名拆成两段，拼回等于原文', () => {
  // 短名不拆
  assert.deepEqual(splitName('glm-5.3-flash'), { first: 'glm-5.3-flash', rest: '' })
  assert.deepEqual(splitName('openrouter/free'), { first: 'openrouter/free', rest: '' })
  // 长名拆开，且两段拼回原文 —— 这是「两行显示完整名字」的底线
  for (const name of [
    'nvidia/nemotron-3.5-super-vl:free',
    'sn-sensenova-6-8-flash',
    'DeepSeek-V4-Flash-1017-batch',
    'x'.repeat(45),
  ]) {
    const { first, rest } = splitName(name)
    assert.ok(rest !== '', `该拆却没拆：${name}`)
    // 断点处的分隔符被吃掉，所以拼回时允许中间少几个分隔符字符 —— 但不许少字母。
    assert.ok(name.startsWith(first), `前段不是原文开头：${name} -> ${first}`)
    assert.ok(name.endsWith(rest), `后段不是原文结尾：${name} -> ${rest}`)
    const gap = name.slice(first.length, name.length - rest.length)
    assert.match(gap, /^[-._:/]*$/u, `被吃掉的只能是分隔符，实际是「${gap}」`)
    assert.ok([...first].length <= TITLE_CHARS, `前段超长：${first}`)
  }
  // 有自然断点时优先在断点处切，且前后段都不留悬空的分隔符
  const cut = splitName('nvidia/nemotron-3.5-super-vl:free')
  assert.doesNotMatch(cut.first, /[-._:/]$/u, `前段不该以分隔符结尾：${cut.first}`)
  assert.doesNotMatch(cut.rest, /^[-._:/]/u, `后段不该以分隔符开头：${cut.rest}`)
  // 空值与超短输入不抛错
  assert.deepEqual(splitName(''), { first: '', rest: '' })
  assert.deepEqual(splitName(undefined), { first: '', rest: '' })
})

test('reasonText 把英文失败原因归成一眼能懂的短词', () => {
  assert.equal(reasonText('buddy: credential expired and refresh failed', 'failed'), '凭证失效')
  assert.equal(reasonText('trae: no usable credential; log in first', 'failed'), '凭证失效')
  assert.equal(reasonText('HTTP 429 rate limit', 'throttled'), '额度不足')
  assert.equal(reasonText('404 not found', 'failed'), '模型不存在')
  assert.equal(reasonText('connect ECONNREFUSED', 'failed'), '连不上')
  assert.equal(reasonText('HTTP 403 forbidden', 'failed'), '无权限 403')
  assert.equal(reasonText('Request timed out', 'timeout'), '超时')
  assert.equal(reasonText('', 'ok'), '')
  assert.equal(reasonText(undefined, undefined), '')
  // 认不出的原文兜底截 12 字，不会把整段英文塞进去
  assert.ok([...reasonText('weird vendor specific message', 'failed')].length <= 12)
})

// ---------------------------------------------------------------- 面板结构（适配 dsh-go 原生界面）

const engineUp = () => ({
  status: {},
  state: { body: { totals: { total: 2, enabled: 2, ok: 2 }, providers: [] } },
  prefs: { body: { prefs: { failover: true, autoContinue: true, healthScan: true } } },
  pools: { body: { pools: [{ name: 'session', label: '默认池', default: true, count: 2 }] } },
  models: {
    body: {
      models: [
        { key: 'a/one', provider: 'a', model: 'one', name: 'one', tier: 'strong', latencyMs: 10, enabled: true, usable: true },
        { key: 'a/two', provider: 'a', model: 'two', name: 'two', tier: 'light', latencyMs: 20, enabled: true, usable: true },
      ],
    },
  },
  consumers: { body: { consumers: [] } },
  failover: { body: { stats: {}, cooldowns: [], pins: [] } },
  bridge: { body: {} },
  bridgeStats: { body: {} },
  switchStatus: { body: { history: [] } },
  poolDetail: { body: null },
  auto: true,
  activeModel: 'one',
})

test('面板分区齐全：8 个 tab，标题固定', () => {
  const view = panelView(undefined, 'zh-CN')
  const tabs = view.children[1]
  assert.equal(tabs.type, 'tabs')
  assert.deepEqual(
    tabs.items.map((item) => item.label),
    ['概览', '模型', '模型池', '厂商', '开关', '桥接', '历史', '接入方'],
  )
})

test('面板每个绑定都能在 data 里取到值（没有空绑定 → 不显示「—」）', () => {
  const data = composePanel(engineUp(), { locale: 'zh-CN', memo: {} })
  const paths = []
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    if (typeof n.$ === 'string') paths.push(n.$.replace(/^data\./, ''))
    for (const [k, v] of Object.entries(n)) if (k !== '$') walk(v)
  }
  walk(panelView(undefined, 'zh-CN'))
  const missing = paths.filter((p) => {
    const v = p.split('.').reduce((o, key) => (o == null ? o : o[key]), data)
    return v === undefined || v === null || v === ''
  })
  assert.deepEqual(missing, [])
})

test('面板输入控件的绑定字段都在 data 里（否则写完读不回）', () => {
  const data = composePanel(engineUp(), { locale: 'zh-CN', memo: {} })
  const binds = []
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(walk)
    if (typeof n.bind === 'string') binds.push(n.bind.replace(/^data\./, ''))
    for (const [k, v] of Object.entries(n)) if (k !== 'bind') walk(v)
  }
  walk(panelView(undefined, 'zh-CN'))
  assert.deepEqual(binds.filter((p) => data[p] === undefined), [])
})

test('桥接区给出可直接粘走的调用示例', () => {
  const data = composePanel(
    {
      ...engineUp(),
      bridge: { body: { baseUrl: 'http://127.0.0.1:19387/v1', boundPort: 19387 } },
      bridgeStats: { body: { lastModel: 'codearts/GLM-5.1' } },
    },
    { locale: 'zh-CN', memo: {} },
  )
  assert.match(data.bridgeCurl, /chat\/completions/)
  assert.match(data.bridgeCurl, /"model":"GLM-5\.1"/)
})

test('模型行带上下文窗口与失败原因', () => {
  const input = engineUp()
  input.state.body.providers = [
    { id: 'a', name: 'A', models: [{ id: 'one', contextWindow: 131072, state: 'ok' }] },
  ]
  input.models.body.models[1].message = 'no usable credential'
  const data = composePanel(input, { locale: 'zh-CN', memo: {} })
  assert.match(data.modelRows[0].subtitle, /窗口 128K/)
  // 失败原因归成短标签（原来是半句英文，一行放不下也没信息量）
  assert.match(data.modelRows[1].subtitle, /凭证失效/)
})

test('池设置开关写进 data，默认池不带 flag', () => {
  const input = engineUp()
  input.poolDetail = { body: { name: 'cheap', autoMode: false, enforce: true, tierLock: 'off', selected: [], candidates: [] } }
  const data = composePanel(input, { locale: 'zh-CN', memo: {} })
  assert.equal(data.poolAutoText, '关')
  assert.equal(data.poolEnforceText, '开')
  assert.equal(data.poolTierText, '关')
})

test('selectModels 与界面筛选/排序一致', () => {
  const rows = [
    { key: 'a/1', provider: 'a', model: '1', name: 'one', tier: 'strong', usable: true, inPool: true },
    { key: 'a/2', provider: 'a', model: '2', name: 'two', tier: 'light', usable: false, inPool: false, enabled: false },
    { key: 'b/3', provider: 'b', model: '3', name: 'three', tier: 'weak', usable: true, inPool: false },
  ]
  // 档位降序：strong(5) > light(2) > weak(1)
  assert.deepEqual(selectModels(rows, { sortKey: 'tier' }).map((r) => r.key), ['a/1', 'a/2', 'b/3'])
  assert.deepEqual(selectModels(rows, { filterKey: 'usable' }).map((r) => r.key), ['a/1', 'b/3'])
  assert.deepEqual(selectModels(rows, { filterKey: 'off' }).map((r) => r.key), ['a/2'])
  // 出池筛选按档位排序（strong > light > weak）
  assert.deepEqual(selectModels(rows, { filterKey: 'out' }).map((r) => r.key), ['a/2', 'b/3'])
  assert.deepEqual(selectModels(rows, { search: 'b' }).map((r) => r.key), ['b/3'])
})

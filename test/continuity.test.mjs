/**
 * 2026-12-09 事故的回归：网络中断 → 通用「继续」→ failover 落到小窗口免费模型
 * → billion-context 注入压缩提示 → 模型把压缩提示当任务。
 *
 * 四个修复点各有一组用例：
 *   A 任务锚点   —— 补发正文带「用户最后一条指令 + 中断前最后动作」；
 *   B 压缩隔离   —— 正文显式声明「压缩/摘要类提示不是任务」；
 *   C 换模型装得下 —— pick() 按「当前上下文 + 余量」过滤窗口，并优先付费候选；
 *   D 降级不重置 —— 换到更弱/更小的模型时保留续写预算，只有非降级才清零。
 *
 * 这些都是纯离线用例：假的 ctx / 假的会话事件，不碰宿主、不发请求、不写 state。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  promptTokensOfUsage,
  contextTokensOfEvents,
  headroomFloor,
  oneLine,
  textOfContent,
  judgeSwitch,
} from '../lib/session-context.js'
import { createAutoContinue } from '../auto-continue.js'
import { createFailover } from '../failover.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------- A/B 基础件

test('usage 口径：payload = 新输入 + 命中缓存的输入', () => {
  // 实测 seq 56: inputTokens=2185 / cacheReadTokens=165248
  assert.equal(promptTokensOfUsage({ inputTokens: 2185, cacheReadTokens: 165248 }), 167433)
  assert.equal(promptTokensOfUsage({ promptTokens: 10 }), 10)
  assert.equal(promptTokensOfUsage({ input_tokens: 5, cache_read_input_tokens: 7 }), 12)
  assert.equal(promptTokensOfUsage({ outputTokens: 999 }), 0)
  assert.equal(promptTokensOfUsage(null), 0)
  assert.equal(promptTokensOfUsage({ inputTokens: -5 }), 0)
})

test('上下文大小取最近一条带 usage 的 assistant/message', () => {
  const events = [
    { type: 'assistant/message', data: { usage: { inputTokens: 1000 } } },
    { type: 'tool/result', data: {} },
    { type: 'assistant/message', data: { usage: { inputTokens: 240000, cacheReadTokens: 0 } } },
    { type: 'turn/end', data: {} },
    { type: 'assistant/message', data: { usage: {} } }, // 脏数据不能把读数清零
  ]
  assert.equal(contextTokensOfEvents(events), 240000)
  assert.equal(contextTokensOfEvents(undefined), 0)
  assert.equal(contextTokensOfEvents([{ type: 'assistant/message', data: {} }]), 0)
})

test('窗口下限 = 上下文 + 输出余量（贴着窗口会立刻触发压缩 nudge）', () => {
  assert.equal(headroomFloor(240000, 32768), 272768)
  assert.equal(headroomFloor(0, 32768), 0)
  assert.equal(headroomFloor(100, undefined), 100)
})

test('oneLine 压平空白并截断，textOfContent 只取文本片段', () => {
  assert.equal(oneLine('  a\n\n b\tc  ', 100), 'a b c')
  assert.equal(oneLine('abcdefg', 4), 'abc…')
  assert.equal(oneLine('abc', 0), 'abc')
  assert.equal(textOfContent(' hi '), 'hi')
  assert.equal(textOfContent([{ type: 'text', text: 'x' }, { type: 'image', url: 'u' }]), 'x')
  assert.equal(textOfContent(undefined), '')
})

// ---------------------------------------------------------------- D judgeSwitch

test('judgeSwitch：窗口装不下 / 明显缩小 / 档位下降 / 免费替代付费', () => {
  const prev = { window: 1_000_000, rank: 5, free: false }
  assert.deepEqual(
    judgeSwitch(prev, { window: 262_144, rank: 1, free: true }, { contextTokens: 240_000, headroomTokens: 32_768 }).reasons,
    ['window-tight', 'window-shrink', 'rank-drop', 'free-model'],
  )
  // 同档、窗口更大：不是降级
  assert.equal(
    judgeSwitch(prev, { window: 1_000_000, rank: 5, free: false }, { contextTokens: 240_000 }).downgrade,
    false,
  )
  // 只缩小 10%（< 容差 15%）：不算容量降级
  assert.equal(judgeSwitch({ window: 100_000, rank: 3 }, { window: 95_000, rank: 3 }).downgrade, false)
})

test('judgeSwitch：信息不足时返回 unknown，不硬判降级', () => {
  assert.deepEqual(judgeSwitch(undefined, { window: 1 }).unknown, true)
  assert.deepEqual(judgeSwitch({}, {}).unknown, true)
  // 旧模型什么都不知道：保持旧行为（调用方照旧清零）
  assert.equal(judgeSwitch({}, { window: 262_144, rank: 1 }).downgrade, false)
  assert.equal(judgeSwitch({}, { window: 262_144, rank: 1 }).unknown, true)
})

// ---------------------------------------------------------------- A/B auto-continue

function makeAutoContext() {
  const handlers = new Map()
  const ctx = {
    on: (name, fn) => {
      handlers.set(name, fn)
      return () => handlers.delete(name)
    },
    get: () => undefined,
    logger: { info() {}, warn() {}, debug() {} },
  }
  const emit = (session, event) => {
    const fn = handlers.get('session/event')
    assert.equal(typeof fn, 'function', 'auto-continue 必须订阅 session/event')
    fn(session, event)
  }
  return { ctx, emit }
}

function newAuto(overrides = {}, deps = {}) {
  const { ctx, emit } = makeAutoContext()
  const ac = createAutoContinue(ctx, {
    makeMessage: (input) => ({ ...input }),
    noDiag: true,
    ...deps,
  })
  if (Object.keys(overrides).length > 0) ac.update(overrides)
  return { ac, emit, ctx }
}

const human = (text) => ({
  type: 'user/message',
  data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'u1' },
})

test('锚点：采集用户最后一条指令、最后一次工具调用与结果', () => {
  const { ac, emit } = newAuto()
  const session = { id: 's1' }
  emit(session, { ...human('把这个 shim 实测一遍'), seq: 11, time: 1000 })
  emit(session, {
    type: 'tool/call',
    data: { callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ description: '跑 shim 实测', command: 'x' }) },
    seq: 12,
    time: 1001,
  })
  const afterCall = ac.anchorOf('s1')
  assert.equal(afterCall.task, '把这个 shim 实测一遍')
  assert.match(afterCall.step, /调用 pwsh（跑 shim 实测）/)

  emit(session, {
    type: 'tool/result',
    data: { callId: 'c1', toolCallId: 'c1', message: { content: [{ type: 'text', text: 'exit code 0' }], isError: false } },
    seq: 13,
    time: 1002,
  })
  const afterResult = ac.anchorOf('s1')
  assert.match(afterResult.step, /pwsh → 成功：exit code 0/)
})

test('锚点：失败的工具结果必须记成失败（isError 在 message 里）', () => {
  const { ac, emit } = newAuto()
  const session = { id: 's2' }
  emit(session, { ...human('跑一下'), seq: 1, time: 1 })
  emit(session, { type: 'tool/call', data: { callId: 'c9', name: 'pwsh', arguments: '{}' }, seq: 2, time: 2 })
  emit(session, {
    type: 'tool/result',
    data: { toolCallId: 'c9', message: { content: [{ type: 'text', text: 'denied' }], isError: true } },
    seq: 3,
    time: 3,
  })
  assert.match(ac.anchorOf('s2').step, /pwsh → 失败：denied/)
})

test('锚点：插件自己注入的消息不算任务，新的人类消息会清掉上一轮动作', () => {
  const { ac, emit } = newAuto()
  const session = { id: 's3' }
  emit(session, { ...human('任务甲'), seq: 1, time: 1 })
  emit(session, { type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: '{}' }, seq: 2, time: 2 })

  // 插件补发的「继续」不带 source.kind === 'user'
  emit(session, {
    type: 'user/message',
    data: { content: [{ type: 'text', text: '【任务锚点】…' }], source: { kind: 'plugin:dsh-model-health' } },
    seq: 3,
    time: 3,
  })
  assert.equal(ac.anchorOf('s3').task, '任务甲')

  emit(session, { ...human('任务乙'), seq: 4, time: 4 })
  const anchor = ac.anchorOf('s3')
  assert.equal(anchor.task, '任务乙')
  assert.equal(anchor.step, '')
  assert.equal(anchor.calls.length, 0)
})

test('锚点：冷启动从会话事件流补建（插件重启后不丢任务）', () => {
  const { ac, emit } = newAuto()
  const session = {
    id: 's4',
    snapshotEvents: () => [
      { ...human('把 0.3.3 的静态检查跑一遍'), seq: 1, time: 10 },
      { type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: '{}' }, seq: 2, time: 11 },
    ],
  }
  // 任意进锚点分支的事件都会触发一次补建
  emit(session, { type: 'tool/call', data: { callId: 'c2', name: 'read', arguments: '{}' }, seq: 3, time: 12 })
  assert.equal(ac.anchorOf('s4').task, '把 0.3.3 的静态检查跑一遍')
  assert.equal(ac.stats.anchorSeeded, 1)
})

test('补发正文：任务锚点 + 上下文管理提示不是任务', () => {
  const { ac } = newAuto()
  const text = ac.composeContinueText({
    anchor: { task: '把 shim 实测一遍', step: 'pwsh → 成功：exit code 0' },
  })
  assert.match(text, /用户最后一条指令：把 shim 实测一遍/)
  assert.match(text, /中断前最后动作：pwsh → 成功：exit code 0/)
  assert.match(text, /compressible ranges/)
  assert.match(text, /不是任务/)
  assert.match(text, /已完成的部分不要重做/)
})

test('补发正文：两段增强都能单独关掉', () => {
  const { ac } = newAuto({ anchor: false, isolation: false })
  const text = ac.composeContinueText({ anchor: { task: '任务甲', step: '步骤乙' } })
  assert.equal(text.includes('【任务锚点】'), false)
  assert.equal(text.includes('压缩'), false)
  assert.ok(text.length > 0)
  // 没锚点时不该出现空的锚点段
  const { ac: ac2 } = newAuto()
  assert.equal(ac2.composeContinueText({ anchor: { task: '', step: '' } }).includes('【任务锚点】'), false)
})

// ---------------------------------------------------------------- D 预算

const INFO = {
  'good/a': { provider: 'good', model: 'a', window: 1_000_000, rank: 5, free: false },
  'free/b': { provider: 'free', model: 'b', window: 262_144, rank: 1, free: true },
  'good/c': { provider: 'good', model: 'c', window: 1_000_000, rank: 5, free: false },
}

function bigContextSession(id) {
  return {
    id,
    snapshotEvents: () => [{ type: 'assistant/message', data: { usage: { inputTokens: 240_000 } } }],
  }
}

async function pumpOnce(ac, emit, session) {
  // turn/end(max-tokens) → 补发一次；假的 followup 会立刻抛一个更大的 turn/start 当「已唤醒」
  emit(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'max-tokens' } }, seq: 50, time: 50 })
  await sleep(600)
}

test('降级不重置续写预算：旗舰→免费小模型保留预算，回升才清零', async () => {
  const { ctx, emit } = makeAutoContext()
  const sent = []
  const session = bigContextSession('s10')
  const agent = {
    status: 'idle',
    followup: (message) => {
      sent.push(message)
      emit(session, { type: 'turn/start', data: { turn: 2 }, seq: 90, time: 90 })
    },
  }
  ctx.get = (name) => (name === 'agents' ? { get: (id) => (id === 's10' ? agent : undefined) } : undefined)
  const ac = createAutoContinue(ctx, {
    makeMessage: (input) => ({ ...input }),
    noDiag: true,
    modelInfoOf: (provider, model) => INFO[`${provider}/${model}`],
  })

  emit(session, { ...human('把这个 shim 实测一遍'), seq: 10, time: 10 })
  emit(session, { type: 'model/selection', data: { provider: 'good', model: 'a' }, seq: 11, time: 11 })
  await pumpOnce(ac, emit, session)

  const afterInject = ac.status().chains.find((row) => row.sessionId === 's10')
  assert.equal(afterInject.count, 1, '补发一次后预算用掉 1')
  assert.equal(sent.length, 1)
  // 补发正文里必须带任务锚点，否则弱模型只能从压缩提示里猜任务
  assert.match(sent[0].content[0].text, /用户最后一条指令：把这个 shim 实测一遍/)

  // good/a → free/b：窗口更小、档位更低、还是免费模型 ⇒ 降级，预算不许清零
  emit(session, { type: 'model/selection', data: { provider: 'free', model: 'b' }, seq: 12, time: 12 })
  const afterDowngrade = ac.status().chains.find((row) => row.sessionId === 's10')
  assert.equal(afterDowngrade.count, 1, '降级不算新开始，预算必须保留')
  assert.equal(ac.stats.downgrades, 1)
  const note = ac.recent.find((item) => item.action === 'downgrade-keep-budget')
  assert.ok(note, '降级必须留痕（recent 里有 downgrade-keep-budget）')
  assert.ok(note.reasons.includes('window-tight'), `事故直接触发条件必须被识别，实际 ${note.reasons}`)

  // free/b → good/c：档位更高、窗口更大 ⇒ 非降级，清零重新计数
  emit(session, { type: 'model/selection', data: { provider: 'good', model: 'c' }, seq: 13, time: 13 })
  assert.equal(ac.status().chains.length, 0, '非降级切换必须清零（count>0 的链不再列出）')
  assert.equal(ac.stats.upgraded, 1)
})

test('resetOnDowngrade=true 可精确回退成旧行为（模型一变就清零）', () => {
  const { ac, emit } = newAuto({ resetOnDowngrade: true }, { modelInfoOf: (p, m) => INFO[`${p}/${m}`] })
  const session = bigContextSession('s11')
  emit(session, { ...human('任务'), seq: 1, time: 1 })
  emit(session, { type: 'model/selection', data: { provider: 'good', model: 'a' }, seq: 2, time: 2 })
  emit(session, { type: 'model/selection', data: { provider: 'free', model: 'b' }, seq: 3, time: 3 })
  assert.equal(ac.stats.downgrades, 0)
})

// ---------------------------------------------------------------- E 错误轮硬上限

// 2026-12-13 事故（session-c66b5a8e）：每轮 turn/end 都是 MODEL_SWITCH_COMPACTION_FAILED，
// failover 随即切一次模型，model/selection 落盘后 judgeSwitch 因信息缺失返回 unknown，
// 旧代码把 unknown 也当成「新开始」清零 ⇒ count 恒为 1，2 次上限形同虚设，任务无限续下去。
// 日志实证：turn 53→57 每条 injected 的 count 都是 1。
const errEnd = (turn) => ({
  type: 'turn/end',
  data: { turn, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'compaction failed' } } },
  seq: 100 + turn,
  time: 100 + turn,
})

function errorLoopHarness(sessionId, { onInject } = {}) {
  const { ctx, emit } = makeAutoContext()
  const session = { id: sessionId, snapshotEvents: () => [] }
  const sent = []
  const agent = {
    status: 'idle',
    followup: (message) => {
      sent.push(message)
      if (onInject) onInject(sent.length)
    },
  }
  ctx.get = (name) => (name === 'agents' ? { get: (id) => (id === sessionId ? agent : undefined) } : undefined)
  return { ctx, emit, session, sent, agent }
}

test('信息不足的模型切换不再清零续写预算（unknown ≠ 升级）', async () => {
  const { ctx, emit, session } = errorLoopHarness('s20')
  const ac = createAutoContinue(ctx, { makeMessage: (input) => ({ ...input }), noDiag: true })
  emit(session, { ...human('跑完这个任务'), seq: 10, time: 10 })
  emit(session, { type: 'model/selection', data: { provider: 'x', model: 'y' }, seq: 11, time: 11 })
  // 模型信息全缺 ⇒ judgeSwitch 返回 unknown；旧代码在这里 resetChain
  emit(session, { type: 'model/selection', data: { provider: 'p', model: 'q' }, seq: 12, time: 12 })
  const note = ac.recent.find((item) => item.action === 'switch-unknown-keep-budget')
  assert.ok(note, 'unknown 切换必须留痕，不能再静默清零')
  assert.equal(ac.stats.upgraded, 0, 'unknown 不能被算成升级')
  assert.equal(ac.stats.reset, 0, 'unknown 切换不允许清零')
})

test('错误轮硬上限：模型切换清零 count 也拦不住循环时，必须自己停下', async () => {
  const sessionId = 's21'
  const { ctx, emit, session, sent } = errorLoopHarness(sessionId)
  const ac = createAutoContinue(ctx, { makeMessage: (input) => ({ ...input }), noDiag: true })
  ac.update({ maxErrorTurns: 3, maxContinuations: 2 })

  emit(session, { ...human('把这个跑完'), seq: 10, time: 10 })
  // 每轮：错误结束 → 切一次模型（模拟 failover）→ 继续
  for (let turn = 1; turn <= 6; turn += 1) {
    emit(session, errEnd(turn))
    await sleep(60)
    emit(session, { type: 'model/selection', data: { provider: `p${turn}`, model: `m${turn}` }, seq: 200 + turn, time: 200 + turn })
  }
  await sleep(1200)

  const hard = ac.recent.filter((item) => item.action === 'error-capped-hard')
  assert.equal(hard.length, 1, `硬上限必须触发且只触发一次，实际 ${hard.length}`)
  assert.ok(hard[0].errorTurns > 3, `errorTurns 应超过上限，实际 ${hard[0].errorTurns}`)
  assert.equal(ac.stats.errorCappedHard, 1)
  // 触发之后不允许再补发：注入次数必须停在硬上限附近，不能跑满 6 轮
  assert.ok(sent.length <= 4, `硬上限后不许继续补发，实际补发 ${sent.length} 次`)
})

test('硬上限触发后，正常收尾能把错误轮计数清零（用户接管即翻篇）', async () => {
  const { ctx, emit, session, sent } = errorLoopHarness('s22')
  const ac = createAutoContinue(ctx, { makeMessage: (input) => ({ ...input }), noDiag: true })
  ac.update({ maxErrorTurns: 1, maxContinuations: 9 })
  emit(session, { ...human('任务'), seq: 1, time: 1 })
  emit(session, errEnd(1))
  await sleep(700)
  emit(session, errEnd(2))
  await sleep(200)
  assert.equal(ac.stats.errorCappedHard, 1, '连续第 2 轮失败就该触发硬上限')
  const before = sent.length
  // 正常收尾 = 这条链翻篇，计数回到 0，下一轮错误还能接续
  emit(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'done' } }, seq: 90, time: 90 })
  emit(session, errEnd(4))
  await sleep(700)
  assert.ok(sent.length > before, '正常收尾后错误轮应能重新接续')
})

// ---------------------------------------------------------------- C failover pick

function makeFailover({ catalog, rank, settings = {}, resolveModelInfo } = {}) {
  const providers = Object.keys(catalog).map((id) => ({ id }))
  const ctx = {
    llm: {
      listProviders: () => providers,
      ...(resolveModelInfo ? { resolveModelInfo } : {}),
    },
    on: () => () => {},
    sessions: { get: () => undefined },
    logger: { info() {}, warn() {} },
  }
  return createFailover(ctx, {
    settings: { failover: { allowCrossProvider: true, ...settings } },
    state: { providers: {} },
    catalogOf: async (id) => catalog[id] ?? [],
    rankOf: rank ?? (() => ({ rank: 3, tier: 'standard', free: false })),
    persist: () => {},
    logger: ctx.logger,
  })
}

test('pick：上下文 + 余量装不下的模型绝不选（事故落点 256k / 240k 上下文）', async () => {
  const failover = makeFailover({
    catalog: { p1: [{ id: 'big', contextWindow: 500_000 }, { id: 'small', contextWindow: 262_144 }] },
  })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' }, { minWindow: 272_768 })
  assert.equal(picked.model, 'big')
  assert.ok(failover.status().stats.windowFiltered >= 1)
})

test('pick：一个都装得下就返回 undefined 并记 windowGap（不乱塞）', async () => {
  const failover = makeFailover({ catalog: { p1: [{ id: 'small', contextWindow: 262_144 }] } })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' }, { minWindow: 272_768 })
  assert.equal(picked, undefined)
  assert.equal(failover.status().stats.windowGap, 1)
})

test('pick：目录没给窗口的候选在落地前核验，装不下就不选', async () => {
  const failover = makeFailover({
    catalog: { p1: [{ id: 'mystery' }] },
    resolveModelInfo: async () => ({ context: { contextWindow: 100_000 } }),
  })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' }, { minWindow: 272_768 })
  assert.equal(picked, undefined)
  assert.equal(failover.status().stats.windowChecked, 1)
  assert.equal(failover.status().stats.windowGap, 1)
})

test('pick：核验结果说装得下就照常选它（不因为「未知」就否掉候选）', async () => {
  const failover = makeFailover({
    catalog: { p1: [{ id: 'mystery' }] },
    resolveModelInfo: async () => ({ context: { contextWindow: 500_000 } }),
  })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' }, { minWindow: 272_768 })
  assert.equal(picked.model, 'mystery')
  assert.equal(failover.status().stats.windowChecked, 1)
  assert.equal(failover.status().stats.windowGap, 0)
})

test('pick：任何窗口下限都不给时保持旧行为（可用性优先）', async () => {
  const failover = makeFailover({ catalog: { p1: [{ id: 'small', contextWindow: 262_144 }] } })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' })
  assert.equal(picked.model, 'small')
})

test('pick：只有「刚好装得下、没有余量」的候选时兜底选它（不把任务卡死）', async () => {
  const failover = makeFailover({ catalog: { p1: [{ id: 'tight', contextWindow: 262_144 }] } })
  const picked = await failover.pickRoute(
    { provider: 'p1', model: 'cur' },
    { minWindow: 272_768, hardWindow: 240_000 },
  )
  assert.equal(picked.model, 'tight')
  assert.equal(failover.status().stats.windowTightPicks, 1)
  assert.equal(failover.status().stats.windowGap, 0)
})

test('pick：连装都装不下（窗口 < 上下文）时绝不选，记 windowGap', async () => {
  const failover = makeFailover({ catalog: { p1: [{ id: 'tiny', contextWindow: 200_000 }] } })
  const picked = await failover.pickRoute(
    { provider: 'p1', model: 'cur' },
    { minWindow: 272_768, hardWindow: 240_000 },
  )
  assert.equal(picked, undefined)
  assert.equal(failover.status().stats.windowGap, 1)
  assert.equal(failover.status().stats.windowTightPicks, 0)
})

test('pick：当前不是免费模型时，有付费候选就不选免费模型', async () => {
  const rank = (_p, model) => ({
    rank: 3,
    free: String(model).includes(':free'),
    tier: 'standard',
  })
  const failover = makeFailover({
    catalog: {
      p1: [{ id: 'cur' }],
      p2: [{ id: 'nvidia/nemotron:free' }, { id: 'claude-sonnet' }],
    },
    rank,
  })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur' })
  assert.equal(picked.model, 'claude-sonnet')
  assert.ok(failover.status().stats.paidPreferred >= 1)
})

test('pick：当前本身就是免费模型时不套用付费优先（不把用户的选择往上硬拽）', async () => {
  const rank = (_p, model) => ({ rank: 1, free: String(model).includes(':free'), tier: 'weak' })
  const failover = makeFailover({
    catalog: { p1: [{ id: 'mine:free' }, { id: 'paid-pro' }] },
    rank,
  })
  const picked = await failover.pickRoute({ provider: 'p1', model: 'cur:free' })
  assert.ok(picked, '必须有候选')
  assert.equal(failover.status().stats.paidPreferred, 0)
})

test('failover 状态里能看见窗口/付费策略（排障可见）', () => {
  const failover = makeFailover({
    catalog: { p1: [{ id: 'm', contextWindow: 128_000 }] },
    // index.js 的 rankOf 直接来自 scoreModel，带 contextWindow
    rank: () => ({ rank: 3, tier: 'standard', free: false, contextWindow: 128_000 }),
  })
  const status = failover.status()
  assert.equal(status.windowHeadroomTokens, 32_768)
  assert.equal(status.preferPaidModels, true)
  assert.equal(status.maxWindowChecks, 3)
  assert.equal(typeof failover.infoOf('p1', 'm'), 'object')
  assert.equal(failover.infoOf('p1', 'm').window, 128_000)
})

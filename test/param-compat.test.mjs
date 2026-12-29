/**
 * P0 回归：参数兼容、内容审核阻断、压缩失败改选大窗口、landed 落地确认。
 * 全部离线：假 ctx / 假会话事件，不碰宿主、不发请求、不写 state。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyParamOverride,
  isContentRejectedText,
  isParamErrorText,
  mergeParamOverride,
  parseParamOverride,
} from '../lib/param-compat.js'
import { createAutoContinue } from '../auto-continue.js'
import { createFailover } from '../failover.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('参数解析：max_tokens 中文上限 / [1, N] 区间 / temperature only 1', () => {
  assert.deepEqual(parseParamOverride('max_tokens 不能超过 65536'), { maxTokensCap: 65536 })
  assert.deepEqual(parseParamOverride('field MaxTokens invalid, should be in [1, 65536]'), { maxTokensCap: 65536 })
  assert.deepEqual(
    parseParamOverride('Temperature: Temperature invalid, only 1 is allowed for this model'),
    { dropTemperature: true },
  )
  // 文案明确是参数错误但没给数字：使用保守已知上限，而不是继续发适配器默认 128000。
  assert.deepEqual(parseParamOverride('max_tokens is invalid'), { maxTokensCap: 65536 })
  assert.equal(parseParamOverride('internal server error'), undefined)
  assert.equal(isParamErrorText('max_tokens 不能超过 65536'), true)
  assert.equal(isContentRejectedText('Inappropriate input/output rejected for security reasons'), true)
})

test('参数覆盖应用：maxTokens 缺省时显式写出上限，temperature 按需删除', () => {
  assert.deepEqual(applyParamOverride({ provider: 'p', model: 'm' }, { maxTokensCap: 65536 }), {
    provider: 'p',
    model: 'm',
    maxTokens: 65536,
  })
  assert.deepEqual(applyParamOverride({ provider: 'p', model: 'm', maxTokens: 128000 }, { maxTokensCap: 65536 }).maxTokens, 65536)
  assert.equal(applyParamOverride({ provider: 'p', model: 'm', maxTokens: 4096 }, { maxTokensCap: 65536 }).maxTokens, 4096)
  const noTemp = applyParamOverride({ provider: 'p', model: 'm', temperature: 0.7 }, { dropTemperature: true })
  assert.equal('temperature' in noTemp, false)
  assert.deepEqual(mergeParamOverride({ maxTokensCap: 65536 }, { maxTokensCap: 8192, dropTemperature: true }), {
    maxTokensCap: 8192,
    dropTemperature: true,
  })
})

// ---------------------------------------------------------------- failover harness

function makeFailoverHarness({ catalog, state = { providers: {} }, settings = {}, controller = true } = {}) {
  const handlers = new Map()
  const providers = Object.keys(catalog).map((id) => ({ id }))
  const selection = {}
  const agents = {
    selectForNextRequest(_agent, next) {
      selection.provider = next.provider
      selection.model = next.model
      if (next.reasoningEffort === undefined) delete selection.reasoningEffort
      else selection.reasoningEffort = next.reasoningEffort
    },
    selectionFor() {
      return selection
    },
  }
  const ctx = {
    llm: {
      listProviders: () => providers,
      resolveModelInfo: async () => ({}),
    },
    on: (name, fn) => {
      handlers.set(name, fn)
      return () => {
        if (handlers.get(name) === fn) handlers.delete(name)
      }
    },
    get: (name) => {
      if (name === 'sessionController' && controller) return { agents }
      return undefined
    },
    sessions: { get: () => undefined },
    logger: { info() {}, warn() {}, debug() {} },
  }
  const failover = createFailover(ctx, {
    settings: { failover: { allowCrossProvider: true, ...settings } },
    state,
    catalogOf: async (id) => catalog[id] ?? [],
    rankOf: () => ({ rank: 3, tier: 'standard', free: false }),
    persist: () => {},
    logger: ctx.logger,
  })
  const call = (name, payload, next = async () => undefined) => {
    const fn = handlers.get(name)
    assert.equal(typeof fn, 'function', `${name} handler must be registered`)
    return fn(payload, next)
  }
  const emitSession = (session, event) => {
    const fn = handlers.get('session/event')
    assert.equal(typeof fn, 'function', 'session/event handler must be registered')
    fn(session, event)
  }
  return { failover, ctx, handlers, call, emitSession, selection }
}

function makeAgent(id, route, events = []) {
  const header = { config: { ...route } }
  return {
    session: {
      id,
      requestHeader: () => header,
      snapshotEvents: () => events,
    },
    options: { ...route },
  }
}

test('failover：目录/模型元数据里的 maxTokens 也作为参数上限应用', async () => {
  const { failover, call } = makeFailoverHarness({
    catalog: { p1: [{ id: 'meta', contextWindow: 500_000, maxTokens: 8192 }] },
  })
  const agent = makeAgent('s-catalog-cap', { provider: 'p1', model: 'meta' })
  const resolved = await call(
    'agent/request',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ provider: 'p1', model: 'meta', maxTokens: 128000 }),
  )
  assert.equal(resolved.maxTokens, 8192)
  assert.equal(failover.paramOverrideOf('p1', 'meta').maxTokensCap, 8192)
})

test('failover：max_tokens 超限先学参数并同模型重试，不消耗切换预算', async () => {
  const { failover, call } = makeFailoverHarness({
    catalog: {
      p1: [
        { id: 'cur', contextWindow: 500_000 },
        { id: 'other', contextWindow: 500_000 },
      ],
    },
  })
  const agent = makeAgent('s-param', { provider: 'p1', model: 'cur' })
  const action = await call(
    'agent/request-error',
    {
      agent,
      turn: 1,
      step: 1,
      provider: 'p1',
      failure: { code: 'INVALID_REQUEST', message: 'max_tokens 不能超过 65536' },
      signal: { aborted: false },
    },
    async () => ({ kind: 'downstream' }),
  )
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(failover.stats.switched, 0, '参数修复不能消耗切换预算')
  assert.equal(failover.stats.paramRepairs, 1)
  assert.equal(failover.stats.paramLearned, 1)
  assert.equal(failover.paramOverrideOf('p1', 'cur').maxTokensCap, 65536)

  // 下一次 agent/request 即使 maxTokens 缺省，也要显式给出 65536（否则适配器会物化 128000）。
  const resolved = await call(
    'agent/request',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ provider: 'p1', model: 'cur' }),
  )
  assert.equal(resolved.provider, 'p1')
  assert.equal(resolved.model, 'cur')
  assert.equal(resolved.maxTokens, 65536)

  const capped = await call(
    'agent/request',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ provider: 'p1', model: 'cur', maxTokens: 128000 }),
  )
  assert.equal(capped.maxTokens, 65536)
  const smaller = await call(
    'agent/request',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ provider: 'p1', model: 'cur', maxTokens: 4096 }),
  )
  assert.equal(smaller.maxTokens, 4096)
})

test('failover：temperature 只允许 1 时删除 temperature，并受参数修复次数上限约束', async () => {
  const { failover, call } = makeFailoverHarness({
    catalog: { p1: [{ id: 'temp', contextWindow: 500_000 }, { id: 'other', contextWindow: 500_000 }] },
    settings: { maxParamRepairs: 1 },
  })
  const agent = makeAgent('s-temp', { provider: 'p1', model: 'temp' })
  const failure = {
    code: 'INVALID_REQUEST',
    message: 'Temperature: Temperature invalid, only 1 is allowed for this model',
  }
  const first = await call(
    'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'p1', failure, signal: { aborted: false } },
    async () => ({ kind: 'downstream' }),
  )
  assert.deepEqual(first, { kind: 'retry' })
  assert.equal(failover.paramOverrideOf('p1', 'temp').dropTemperature, true)
  const resolved = await call(
    'agent/request',
    { agent, turn: 1, step: 1, signal: { aborted: false } },
    async () => ({ provider: 'p1', model: 'temp', temperature: 0.7 }),
  )
  assert.equal('temperature' in resolved, false)

  // 同一 turn/route 第二次参数错误：超过 maxParamRepairs=1，不再 retry，也不切换模型。
  const second = await call(
    'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'p1', failure, signal: { aborted: false } },
    async () => ({ kind: 'downstream' }),
  )
  assert.deepEqual(second, { kind: 'downstream' })
  assert.equal(failover.stats.switched, 0)
  assert.equal(failover.stats.paramRepairs, 1)
})

test('failover：内容审核拒绝不换模型、不冷却、不记成 unclassified', async () => {
  const { failover, call } = makeFailoverHarness({
    catalog: { p1: [{ id: 'cur', contextWindow: 500_000 }, { id: 'other', contextWindow: 500_000 }] },
  })
  const agent = makeAgent('s-content', { provider: 'p1', model: 'cur' })
  const action = await call(
    'agent/request-error',
    {
      agent,
      turn: 1,
      step: 1,
      provider: 'p1',
      failure: { code: 'INVALID_REQUEST', message: 'Inappropriate input/output rejected for security reasons' },
      signal: { aborted: false },
    },
    async () => ({ kind: 'downstream' }),
  )
  assert.deepEqual(action, { kind: 'downstream' })
  assert.equal(failover.stats.contentRejected, 1)
  assert.equal(failover.stats.switched, 0)
  assert.equal(failover.status().cooldowns.length, 0, '内容审核不是模型故障，不能冷却模型')
  assert.ok(failover.status().stats.recent.some((row) => row.kind === 'content-rejected'))
})

test('failover：MODEL_SWITCH_COMPACTION_FAILED 独立分类并改选更大窗口，landed 由 assistant/message 确认', async () => {
  const { failover, call, emitSession } = makeFailoverHarness({
    catalog: {
      p1: [
        { id: 'cur', contextWindow: 200_000 },
        { id: 'small', contextWindow: 200_000 },
        { id: 'big', contextWindow: 500_000 },
      ],
    },
  })
  const events = [{ type: 'assistant/message', data: { usage: { inputTokens: 240_000 } } }]
  const agent = makeAgent('s-compact', { provider: 'p1', model: 'cur' }, events)
  const failure = {
    code: 'MODEL_SWITCH_COMPACTION_FAILED',
    message:
      'Cannot switch to p1/small: context compaction failed: summary is not smaller than the shadowed content ' +
      '(60234 estimated framed tokens >= 60000). The previous request model is preserved; retry or select a model with a larger context window.',
  }
  const action = await call(
    'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'p1', failure, signal: { aborted: false } },
    async () => undefined,
  )
  assert.equal(action, undefined, 'controller 切换后结束本轮，由系统续写下一轮')
  assert.equal(failover.stats.switched, 1)
  assert.equal(failover.stats.compactionFailed, 1)
  assert.equal(failover.stats.landed, 0, '只发起切换不能算 landed')
  const switched = failover.status().stats.recent.find((row) => row.kind === 'switch')
  assert.equal(switched.to, 'p1/big')
  assert.equal(switched.code, 'COMPACTION_FAILED')
  assert.equal(switched.reason, 'compaction-failed')
  assert.equal(failover.status().pendingSwitches.length, 1)
  assert.equal(failover.status().pendingSwitches[0].to, 'p1/big')

  emitSession(agent.session, {
    type: 'assistant/message',
    data: { turn: 2, message: { source: { provider: 'p1', model: 'big' } } },
  })
  assert.equal(failover.stats.landed, 1)
  assert.equal(failover.status().pendingSwitches.length, 0)
  assert.ok(failover.status().stats.recent.some((row) => row.kind === 'landed'))
})

test('failover：切换目标下一轮真实失败时标记未落地、冷却目标并继续换下一个', async () => {
  const { failover, call, emitSession } = makeFailoverHarness({
    catalog: {
      p1: [
        { id: 'small', contextWindow: 500_000 },
        { id: 'big', contextWindow: 500_000 },
        { id: 'cur', contextWindow: 500_000 },
      ],
    },
    // 本用例只看目标失败后的冷却与再切换，不触发厂商级升级。
    settings: { providerFailThreshold: 10 },
  })
  const agent = makeAgent('s-target-fail', { provider: 'p1', model: 'cur' })
  await call(
    'agent/request-error',
    {
      agent,
      turn: 1,
      step: 1,
      provider: 'p1',
      failure: { code: 'RATE_LIMIT', message: '429 rate limit' },
      signal: { aborted: false },
    },
    async () => undefined,
  )
  assert.equal(failover.status().pendingSwitches[0].to, 'p1/small')
  // 下一轮请求头已切到 small，但 small 真实失败。
  agent.session.requestHeader().config = { provider: 'p1', model: 'small' }
  await call(
    'agent/request-error',
    {
      agent,
      turn: 2,
      step: 1,
      provider: 'p1',
      failure: { code: 'RATE_LIMIT', message: '429 rate limit' },
      signal: { aborted: false },
    },
    async () => undefined,
  )
  assert.equal(failover.stats.switchFailed, 1)
  assert.equal(failover.stats.switched, 2)
  assert.equal(failover.stats.landed, 0)
  assert.ok(failover.status().cooldowns.some((row) => row.route === 'p1/small'))
  const pending = failover.status().pendingSwitches[0]
  assert.equal(pending.to, 'p1/big')
  emitSession(agent.session, {
    type: 'assistant/message',
    data: { turn: 3, message: { source: { provider: 'p1', model: 'big' } } },
  })
  assert.equal(failover.stats.landed, 1)
})

test('failover：下一轮压缩失败时标记上一跳未落地、冷却目标并改选更大窗口，随后 landed 确认', async () => {
  const { failover, call, emitSession } = makeFailoverHarness({
    catalog: {
      p1: [
        { id: 'small', contextWindow: 200_000 },
        { id: 'cur', contextWindow: 200_000 },
        { id: 'big', contextWindow: 500_000 },
      ],
    },
  })
  const events = [{ type: 'assistant/message', data: { usage: { inputTokens: 1000 } } }]
  const agent = makeAgent('s-compact-next', { provider: 'p1', model: 'cur' }, events)
  // 第一次失败：上下文还小，选到 small；控制器切换后本轮结束。
  await call(
    'agent/request-error',
    {
      agent,
      turn: 1,
      step: 1,
      provider: 'p1',
      failure: { code: 'RATE_LIMIT', message: '429 rate limit' },
      signal: { aborted: false },
    },
    async () => undefined,
  )
  assert.equal(failover.stats.switched, 1)
  assert.equal(failover.status().pendingSwitches[0].to, 'p1/small')

  // 下一轮 pre-step：上下文涨到 240k，切换到 small 时压缩失败（不经过 agent/request-error）。
  events[0] = { type: 'assistant/message', data: { usage: { inputTokens: 240_000 } } }
  emitSession(agent.session, {
    type: 'turn/end',
    data: {
      turn: 2,
      reason: {
        kind: 'error',
        error: {
          code: 'MODEL_SWITCH_COMPACTION_FAILED',
          message:
            'Cannot switch to p1/small: context compaction failed: summary is not smaller than the shadowed content ' +
            '(60234 estimated framed tokens >= 60000). The previous request model is preserved; retry or select a model with a larger context window.',
        },
      },
    },
  })
  await sleep(80)
  assert.equal(failover.stats.switchFailed, 1, '上一跳 small 必须标记为未落地')
  assert.equal(failover.stats.compactionFailed, 1)
  assert.equal(failover.stats.switched, 2)
  assert.equal(failover.stats.landed, 0)
  const latestPending = failover.status().pendingSwitches[0]
  assert.equal(latestPending.to, 'p1/big')
  assert.ok(failover.status().cooldowns.some((row) => row.route === 'p1/small' && row.code === 'COMPACTION_FAILED'))

  emitSession(agent.session, {
    type: 'assistant/message',
    data: { turn: 3, message: { source: { provider: 'p1', model: 'big' } } },
  })
  assert.equal(failover.stats.landed, 1)
  assert.equal(failover.status().pendingSwitches.length, 0)
})

// ---------------------------------------------------------------- auto-continue harness

function makeAutoHarness(sessionId, overrides = {}) {
  const handlers = new Map()
  const sent = []
  const session = { id: sessionId, snapshotEvents: () => [] }
  const agent = {
    status: 'idle',
    followup: (message) => {
      sent.push(message)
      emit({ type: 'turn/start', data: { turn: 2 } })
    },
  }
  const ctx = {
    on: (name, fn) => {
      handlers.set(name, fn)
      return () => handlers.delete(name)
    },
    get: (name) => (name === 'agents' ? { get: (id) => (id === sessionId ? agent : undefined) } : undefined),
    logger: { info() {}, warn() {}, debug() {} },
  }
  const emit = (event) => {
    const fn = handlers.get('session/event')
    assert.equal(typeof fn, 'function')
    fn(session, event)
  }
  const ac = createAutoContinue(ctx, { makeMessage: (input) => ({ ...input }), noDiag: true })
  if (Object.keys(overrides).length > 0) ac.update(overrides)
  return { ac, session, sent, emit, agent }
}

const errorEnd = (turn, code, message) => ({
  type: 'turn/end',
  data: { turn, reason: { kind: 'error', error: { code, message } } },
})

test('auto-continue：内容审核拒绝明确阻断续写（不注入、不计入墙类续写）', async () => {
  const { ac, session, sent, emit } = makeAutoHarness('ac-content')
  emit(errorEnd(1, 'INVALID_REQUEST', 'Inappropriate input/output rejected for security reasons'))
  await sleep(700)
  assert.equal(sent.length, 0)
  assert.equal(ac.stats.contentBlocked, 1)
  assert.equal(ac.stats.errorBlocked, 1)
  assert.equal(ac.stats.errorWallContinued, 0)
  assert.ok(ac.recent.some((row) => row.action === 'error-blocked' && row.reason === 'content-rejected'))
})

test('auto-continue：参数错误与通用 INVALID_REQUEST 都不做无意义续写', async () => {
  const param = makeAutoHarness('ac-param')
  param.emit(errorEnd(1, 'INVALID_REQUEST', 'field MaxTokens invalid, should be in [1, 65536]'))
  await sleep(700)
  assert.equal(param.sent.length, 0)
  assert.equal(param.ac.stats.paramBlocked, 1)
  assert.ok(param.ac.recent.some((row) => row.reason === 'param-invalid'))

  const generic = makeAutoHarness('ac-invalid')
  generic.emit(errorEnd(1, 'INVALID_REQUEST', 'messages[0].role is invalid'))
  await sleep(700)
  assert.equal(generic.sent.length, 0)
  assert.equal(generic.ac.stats.invalidRequestBlocked, 1)
  assert.ok(generic.ac.recent.some((row) => row.reason === 'invalid-request'))
})

test('auto-continue：可恢复的 SERVER 错误仍然正常接续（不被内容/参数阻断误伤）', async () => {
  const { ac, sent, emit } = makeAutoHarness('ac-recoverable')
  emit(errorEnd(1, 'SERVER', 'internal server error'))
  await sleep(800)
  assert.equal(sent.length, 1)
  assert.equal(ac.stats.errorContinued, 1)
  assert.ok(ac.recent.some((row) => row.action === 'error-scheduled' && row.code === 'SERVER'))
})

test('auto-continue：压缩失败在 continueOnHardWall=false 时明确阻断并留痕', async () => {
  const { ac, sent, emit } = makeAutoHarness('ac-compact', { continueOnHardWall: false })
  emit(
    errorEnd(
      1,
      'MODEL_SWITCH_COMPACTION_FAILED',
      'Cannot switch to p1/small: context compaction failed: summary is not smaller than the shadowed content',
    ),
  )
  await sleep(700)
  assert.equal(sent.length, 0)
  assert.equal(ac.stats.compactionBlocked, 1)
  assert.ok(ac.recent.some((row) => row.action === 'error-blocked' && row.reason === 'compaction-failed'))
})

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createFailover } from './failover.js'
import { createAutoContinue } from './auto-continue.js'

// 与 @deepseek-ai/dsh-llm 的 createUserMessage 同形：补 role 与稳定 id，并深冻结。
// 本地实现是为了不依赖核心包解析（插件目录可能在 profile 之外）。
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

function createUserMessage(input) {
  return deepFreeze({ ...structuredClone(input), role: 'user', id: randomUUID() })
}

export const name = 'model-health'
// [@ 2026-10-29T01:14:00+08:00 | inject加sessions,按会话判定桌宠工作区 | 修复 | E:/DSH-model-health/index.js#L23]
// sessions 由 session-controller 用 rootCtx.reflect.provide("sessions", ...) 提供（宿主核心服务）。
// 不声明就拿不到：cordis 的 ctx.get 受 fiber 的 inject 隔离限制，实测返回 undefined。
// 用途只有一个：/pet-scope 按 session.header.cwd 判定「这个会话是不是桌宠工作区的」。
export const inject = ['llm', 'webServer', 'sessions']

const DEFAULTS = {
  autoTestOnSession: true,
  throttleMinutes: 10,
  // 服务端定时刷新：前端不打开面板就不会调 /auto，实测健康数据曾经陈旧 13.5 小时。
  // 0 = 关闭；默认 6 小时跑一次全量探测（每个模型 1 token）。
  autoRefreshHours: 6,
  timeoutMs: 8000,
  maxTokens: 1,
  concurrency: 4,
  filterCatalog: true,
  autoConfigure: true,
}

// 只有“上游明确否认这个模型”才算结构性不可用，其余（限流、超时、网络）属于当前不可用。
// 两类都不进入选择器，但原因分开显示，便于用户判断要不要重试。
const DEFINITIVE = [
  /invalid_request_error/i,
  /supported api model names/i,
  /model[^a-z]{0,3}not[^a-z]{0,3}found/i,
  /does not exist/i,
  /unknown model/i,
  /no such model/i,
  /unsupported model/i,
]
const TRANSIENT = [/\b429\b/, /rate.?limit/i, /soft_rate/i, /quota/i, /too many requests/i, /额度/i, /限流/]

// [@ 2026-10-23T13:55:00+08:00 | 健康检测INFRA误判,unknown状态,自动禁用毒化 | 修复 | E:/DSH-model-health/index.js#L46-L70]
// 「探测本身没跑起来」≠「模型坏了」。
// 实测事故（2026-10-23 13:48）：插件被热重载后 ctx.llm 失效，整轮探测每个模型都得到
// `cannot get required service "llm" in inactive context`，于是 85 个模型全判 error、
// 84 个被自动禁用并**持久化**——选择器直接空了，而且重启也恢复不了（禁用位是落盘的）。
// 这类错误必须归成 unknown（未知），既不算坏、也不能拿来关开关。
const INFRA_ERROR =
  /cannot get required service|inactive context|context (?:is )?inactive|(?:fiber|plugin|context) (?:is )?disposed|disposed context/i

function isInfraError(message) {
  return INFRA_ERROR.test(String(message ?? ''))
}

function classify(message) {
  const text = String(message ?? '')
  // 基础设施错误优先：它不是模型的问题，别把账记到模型头上
  if (isInfraError(text)) return 'unknown'
  if (DEFINITIVE.some((re) => re.test(text))) return 'invalid'
  if (TRANSIENT.some((re) => re.test(text))) return 'throttled'
  return 'error'
}

const API_BASE = '/api/model-health'

export function apply(ctx, entryConfig = {}) {
  const settings = { ...DEFAULTS, ...(entryConfig ?? {}) }
  const statePath = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-health', 'state.json')
  const markerPath = join(dirname(statePath), 'activation.json')
  const activatedAt = Date.now()

  ;(() => {
    const claim = { plugin: 'dsh-model-health', activatedAt, pid: process.pid, version: '0.2.0' }
    mkdir(dirname(statePath), { recursive: true })
      .then(() => writeFile(markerPath, JSON.stringify(claim, null, 2), { mode: 0o600 }))
      .catch(() => {})
  })()

  let state = { version: 1, lastRunAt: 0, providers: {}, pet: { models: [], updatedAt: 0 } }
  state.catalogs ??= {}
  let loaded = null
  let running = null
  const progress = { active: false, total: 0, done: 0, providerId: null, startedAt: 0 }

  const rawListModels = ctx.llm.listModels.bind(ctx.llm)

  // 目录缓存：持久到 state.json，页面只读缓存；只有检测/拉取才联网
  const catalogCache = new Map()
  const CATALOG_TTL = 10 * 60000
  function cachedCatalog(providerId) {
    const memory = catalogCache.get(providerId)
    if (memory) return memory
    const persisted = state.catalogs?.[providerId]
    if (persisted) {
      catalogCache.set(providerId, persisted)
      return persisted
    }
    return undefined
  }
  async function catalogOf(providerId, options = {}) {
    const force = options.force === true
    const allowFetch = options.allowFetch !== false
    const hit = cachedCatalog(providerId)
    if (!force && hit && Date.now() - hit.at < CATALOG_TTL) return hit.models
    if (!allowFetch) return hit?.models ?? []
    const models = await rawListModels(providerId)
    const entry = { at: Date.now(), models }
    catalogCache.set(providerId, entry)
    state.catalogs ??= {}
    state.catalogs[providerId] = entry
    return models
  }
  async function warmCatalogs() {
    for (const provider of ctx.llm.listProviders()) {
      try {
        await catalogOf(provider.id, { force: true })
      } catch {
        // 单个厂商失败不影响其它
      }
    }
    await saveState().catch(() => {})
  }

  // 激活后后台预热一次目录（不探测），让设置页首开即读缓存
  setTimeout(() => {
    warmCatalogs().catch(() => {})
  }, 5000)

  // [@ 2026-10-22T02:55:00+08:00 | failover接入,agent/request-error,自动换模型 | 项目 | E:/DSH-model-health/index.js#L114-L131 | 关联:E:/DSH-model-health/failover.js#L1-L480]
  // 模型故障自动切换：限流/额度耗尽/超时/5xx/网络失败时，把下一轮请求路由到
  // 同厂商的健康模型，让任务继续跑完，不再因为一个模型不可用而整轮中断。
  // 只挂 agent/request 与 agent/request-error 两个官方扩展点；
  // 不改厂商文件、不写会话日志、不覆盖用户在输入框里选的模型。
  let failover
  try {
    failover = createFailover(ctx, {
      settings,
      state: () => state, // ensureLoaded 会整体替换 state，必须现取
      catalogOf,
      persist: saveState, // Auto 模式的会话名单要跨重启保留
      reportRealFailure, // 真实调用失败回流到健康状态（见 reportRealFailure 注释）
      logger: ctx.logger,
    })
  } catch (error) {
    // failover 初始化失败不允许拖垮健康检测本身
    ctx.logger?.warn?.('model-health: failover 初始化失败 ' + String(error?.message ?? error))
  }

  // [@ 2026-10-22T18:25:00+08:00 | max-tokens自动续写,问题B方案a,每条链限2次 | 项目 | E:/DSH-model-health/index.js#L138-L156 | 关联:auto-continue.js#L1-L240]
  // 问题 B：模型输出撞到 max-tokens 上限被截断时，自动补发一条「继续」让模型接着输出，
  // 等价于用户自己点了一次发送，但每轮链最多 2 次，避免「截断→继续→截断」无限空转。
  // 观察 turn/end 的 reason.kind（唯一权威信号），补发走 agent.followup（与宿主 prompt 同形）。
  // 与 failover 正交：failover 管「模型挂了换模型」，这里管「模型正常但话说没说完」。
  let autoContinue
  try {
    autoContinue = createAutoContinue(ctx, {
      settings,
      logger: ctx.logger,
      // 与宿主 @deepseek-ai/dsh-llm 的 createUserMessage 同形（补 role/id + 深冻结）
      makeMessage: createUserMessage,
    })
  } catch (error) {
    // 自动续写失败不允许拖垮健康检测与 failover
    ctx.logger?.warn?.('model-health: auto-continue 初始化失败 ' + String(error?.message ?? error))
  }

  async function ensureLoaded() {
    loaded ??= (async () => {
      try {
        const parsed = JSON.parse(await readFile(statePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && parsed.providers) state = parsed
      } catch {
        // 首次运行或状态文件损坏：保持空状态
      }
      state.pet ??= { models: [], updatedAt: 0 }
      if (!Array.isArray(state.pet.models)) state.pet.models = []
      // [@ 2026-10-23T22:30:00+08:00 | ensureLoaded不广播目录变更,选择器保留旧快照 | 修复 | E:/DSH-model-health/index.js#L172-L182]
      // 状态加载前 visible() 对所有模型返回 true（p=undefined → return true），
      // 选择器在 ensureLoaded 完成前已经缓存了这份"全可见"目录。
      // 加载完成后 visible() 会按健康状态过滤，但如果不广播 adapters-updated，
      // 选择器永远不会刷新——用户看到的就是"检测不过的模型还在选择器里"。
      notifyCatalogChanged()
    })()
    return loaded
  }

  async function saveState() {
    await mkdir(dirname(statePath), { recursive: true })
    const tmp = `${statePath}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
    await rename(tmp, statePath)
  }

  // 该事件会让宿主对所有会话执行 topologyChanged()，重建会话拓扑；
  // 正在运行的子智能体/teammate 的上下文可能因此失效（cannot get required service ... in inactive context）。
  // 因此只有"可见模型集合真的变了"才广播，避免每次检测都扰动会话。
  let lastCatalogFingerprint = ''
  function visibleFingerprint() {
    const parts = []
    for (const [providerId, record] of Object.entries(state.providers ?? {})) {
      // 与 visible() 完全同源：可见集合任何变化都要广播，
      // 否则输入框里的模型列表会停留在旧快照。
      const ids = Object.keys(record?.models ?? {})
        .filter((id) => visible(providerId, id))
        .sort()
      parts.push(providerId + ':' + ids.join(','))
    }
    return parts.sort().join('|')
  }
  // 该事件会让宿主对所有会话重算模型目录；实测高频触发会造成大量分配。
  // 这里做 15s 合并：可见集合变了也只发一次（尾部补发，不会丢变化）。
  let lastEmitAt = 0
  let emitTimer = null
  function notifyCatalogChanged() {
    try {
      const next = visibleFingerprint()
      if (next === lastCatalogFingerprint) return
      const now = Date.now()
      const wait = 15000 - (now - lastEmitAt)
      if (wait > 0) {
        if (emitTimer === null) {
          emitTimer = setTimeout(() => {
            emitTimer = null
            notifyCatalogChanged()
          }, wait)
          if (typeof emitTimer?.unref === 'function') emitTimer.unref()
        }
        return
      }
      lastCatalogFingerprint = next
      lastEmitAt = now
      ctx.emit('llm/adapters-updated')
    } catch {
      // 事件总线不可用时忽略
    }
  }

  function providerState(providerId) {
    state.providers[providerId] ??= { models: {}, disabled: [], manual: [], lastRunAt: 0 }
    const p = state.providers[providerId]
    p.models ??= {}
    p.disabled ??= []
    p.manual ??= []
    return p
  }

  // 真实调用失败的证据回流：探测 ok ≠ 真调得通（qoder provider_error、buddy unapproved channel）。
  // [@ 2026-10-24T00:25:00+08:00 | 真调失败回流,ok但不可用,选择器残留 | 修复 | E:/DSH-model-health/index.js#L233-L262]
  // 探测只发一条 1-token 请求，验证的是「端点 + 模型名」，验证不了「这个候选在真实请求形状下
  // 能不能用」。用户在选择器里挑到的那种「显示可用、一用就报错」的模型，只可能是真实调用
  // 打出来的证据。所以把 failover 判定的 UNUSABLE（候选/通道本身不可调用）回流成健康状态：
  // 同一个模型 10 分钟内连续 2 次才算数，避免一次抖动把模型从选择器里抹掉（18:30 事故教训）。
  const realFailures = new Map()
  const REAL_FAIL_WINDOW_MS = 10 * 60_000
  // 事件观测：settings/document-updated 每次触发都计数，用来回答「切换模型到底有没有触发
  // 插件图热重载」这个反复出现的问题（有计数才分得清「没触发」和「触发了但没写配置」）。
  const eventCounts = { settingsDocumentUpdated: 0, configWrites: 0 }
  // 内存看门狗：只在堆超过 1.5GB 时记一条，给下一次 OOM 留证据（2026-10-24 05:29 的一次 4GB 崩溃没有现场）。
  const memoryWatch = setInterval(() => {
    try {
      const usage = process.memoryUsage()
      if (usage.heapUsed < 1.5 * 1024 ** 3) return
      const line = JSON.stringify({
        at: Date.now(),
        kind: 'heap-high',
        heapMB: Math.round(usage.heapUsed / 1048576),
        rssMB: Math.round(usage.rss / 1048576),
        sessions: (() => { try { return ctx.sessions?.list?.().length ?? null } catch { return null } })(),
        providers: (() => { try { return ctx.llm.listProviders().length } catch { return null } })(),
      }) + '\n'
      mkdir(dirname(join(dirname(statePath), 'diag.jsonl')), { recursive: true })
        .then(() => appendFile(join(dirname(statePath), 'diag.jsonl'), line, 'utf8'))
        .catch(() => {})
    } catch {}
  }, 60_000)
  if (typeof memoryWatch?.unref === 'function') memoryWatch.unref()
  ctx.effect(() => () => clearInterval(memoryWatch), 'model-health: memory watchdog')
  function reportRealFailure(route, code, text) {
    if (code !== 'UNUSABLE' || !route?.provider || !route?.model) return
    const key = route.provider + '\0' + route.model
    const now = Date.now()
    const previous = realFailures.get(key)
    const count = previous && now - previous.at < REAL_FAIL_WINDOW_MS ? previous.count + 1 : 1
    realFailures.set(key, { count, at: now })

    // [@ 2026-10-25T22:26:00+08:00 | 取消厂商级熔断,真实失败只按模型判定 | 修复 | E:/DSH-model-health/index.js#L292-L304]
    // 不再做厂商级熔断：同一厂商下只要有一个模型能连通，它就必须留在选择器里。
    // 同厂商多个模型真调失败时，各自累计到 2 次单独关闭即可，不整条拉黑。
    if (count < 2) return
    realFailures.delete(key)
    const p = providerState(route.provider)
    // 用户手动开的模型不自动改判：改判等于替他否决自己的选择
    if ((p.manual ?? []).includes(route.model)) return
    const previousHealth = p.models[route.model] ?? {}
    if (previousHealth.source === 'runtime' && previousHealth.state === 'invalid') return
    p.models[route.model] = {
      ...previousHealth,
      state: 'invalid',
      message: String(text ?? '').slice(0, 200) || '真实调用连续失败',
      checkedAt: now,
      source: 'runtime',
    }
    saveState().catch(() => {})
    notifyCatalogChanged()
    ctx.logger?.warn?.('model-health: ' + route.provider + '/' + route.model + ' 真实调用连续 2 次不可用，已从选择器移除')
  }

  // 目录过滤：只有 enabled 的模型进入输入框选择器。
  // 这个函数是「选择器里有什么」的唯一判据，设置页的「已启用 N」也复用它，
  // 两处共用一个谓词才能保证计数与输入框选项数一致。
  function visible(providerId, modelId) {
    if (!settings.filterCatalog) return true
    const p = state.providers[providerId]
    if (!p) return true
    // 只按模型判定：厂商下任一模型可用就必须保留，不因同厂商其它模型失败而整条关闭。
    if ((p.disabled ?? []).includes(modelId)) return false
    const health = p.models?.[modelId]
    // 用户手动打开过的模型优先尊重用户意图 —— 但**确证连不上**（error / invalid）除外。
    // [@ 2026-10-24T00:22:00+08:00 | manual不放行确证失败模型,选择器残留 | 修复 | E:/DSH-model-health/index.js#L240-L256]
    // 手动开关的用途是救回「限流 / 超时 / 还没测过」这类不确定状态，不是把已知坏模型
    // 永久钉在选择器里（用户报的第二个问题：选择器里仍有连不上的模型）。
    // 限流(throttled)与超时(timeout)是瞬时的，仍按用户意图放行。
    const broken = health?.state === 'error' || health?.state === 'invalid'
    if ((p.manual ?? []).includes(modelId) && !broken) return true
    // 从未检测过：厂商一次都没探测过时先放行（否则首次装好插件、选择器会空）；
    // 探测过的厂商里还有「没有健康记录」的模型 = 新加的模型 —— 先隐藏，等下一轮探测证明可用再出现。
    // 用户要求：只有**能连通的**才进选择器，默认模型也不例外。
    if (!health) return !p.lastRunAt
    // unknown = 探测本身没跑起来（插件上下文失效等），不是「模型坏了」。
    // 隐瞒它等于让一次事故把整个目录从选择器里抹掉。
    if (health.state === 'unknown') return true
    // 只有确证可用（ok）才进入选择器；限流(429)/超时/4xx/5xx 一律不进入。
    // 用户需要时可在面板里手动打开（manual 会覆盖自动开关）。
    return health.state === 'ok'
  }

  // [@ 2026-10-26T00:12:00+08:00 | 桌宠模型池,健康筛选,自定义子集 | 项目 | E:/DSH-model-health/index.js#L340-L380]
  // 桌宠专用的模型子集：用户只挑几个，桌宠窗口只在这几个里自动切换。
  // 入池前提与输入框选择器完全同源（visible + 自己的健康状态 ok），
  // 所以「能不能连通」只判一次，不另立标准。
  function petKey(providerId, modelId) {
    return providerId + '/' + modelId
  }

  function petCandidates() {
    const out = []
    for (const provider of ctx.llm.listProviders()) {
      const record = state.providers?.[provider.id]
      for (const [modelId, health] of Object.entries(record?.models ?? {})) {
        if (health?.state !== 'ok') continue
        if (!visible(provider.id, modelId)) continue
        out.push({
          key: petKey(provider.id, modelId),
          provider: provider.id,
          model: modelId,
          latencyMs: health.latencyMs ?? 0,
        })
      }
    }
    // 快的排前面：桌宠是低延迟场景，自动切换优先选响应快的
    out.sort((a, b) => (a.latencyMs || Number.MAX_SAFE_INTEGER) - (b.latencyMs || Number.MAX_SAFE_INTEGER))
    return out
  }

  // 运行时真正可用的池子：已选 ∩ 当前仍可用。模型变坏只是暂时出池，用户的勾选保留。
  function petPool() {
    const keys = new Set(state.pet?.models ?? [])
    return petCandidates().filter((item) => keys.has(item.key))
  }

  // 选择器真实的模型 ID 集合（未过滤的原始目录）。
  // 面板每 1~2 秒轮询一次，用 3 秒缓存避免反复打适配器；检测结束/切换开关时清空。
  const pickerIdCache = new Map()
  async function pickerIdSet(providerId) {
    const hit = pickerIdCache.get(providerId)
    if (hit && Date.now() - hit.at < 3000) return hit.ids
    try {
      const models = await rawListModels(providerId)
      const ids = new Set((Array.isArray(models) ? models : []).map((model) => model.id))
      pickerIdCache.set(providerId, { at: Date.now(), ids })
      return ids
    } catch {
      return undefined
    }
  }
  function invalidatePickerCache() {
    pickerIdCache.clear()
  }

  // ---- 上游模型列表与配置自动匹配 ----

  function modelsEndpoint(baseURL) {
    const url = new URL(baseURL)
    let path = url.pathname.replace(/\/+$/, '')
    // Anthropic Messages 兼容前缀下没有 /models
    path = path.replace(/\/anthropic$/i, '')
    if (!/\/v\d+$/.test(path)) path += '/v1'
    url.pathname = `${path}/models`
    url.search = ''
    url.hash = ''
    return url.toString()
  }

  function normalizeDiscovered(doc) {
    const list = Array.isArray(doc?.data)
      ? doc.data
      : Array.isArray(doc?.models)
        ? doc.models
        : Array.isArray(doc)
          ? doc
          : []
    const out = []
    for (const item of list) {
      const id = typeof item?.id === 'string' ? item.id : typeof item?.name === 'string' ? item.name : undefined
      if (!id) continue
      const window = item.context_window ?? item.context_length ?? item.max_context_length ?? item.contextWindow
      const maxOut = item.max_output_tokens ?? item.maxTokens
      const modalities = Array.isArray(item.input_modalities)
        ? item.input_modalities
        : Array.isArray(item.inputModalities)
          ? item.inputModalities
          : undefined
      const systemPromptUpdate = item?.api_capabilities?.anthropic_messages?.system_prompt_update
      const entry = { id, name: typeof item.name === 'string' && item.name ? item.name : id }
      if (Number.isFinite(Number(window)) && Number(window) > 0) entry.contextWindow = Number(window)
      if (Number.isFinite(Number(maxOut)) && Number(maxOut) > 0) entry.maxTokens = Number(maxOut)
      if (modalities) {
        const kept = modalities.filter((m) => m === 'text' || m === 'image')
        if (kept.length > 0) entry.inputModalities = kept
      }
      if (systemPromptUpdate === 'in-history') entry.systemPromptUpdate = 'in-history'
      out.push(entry)
    }
    return out
  }

  // 上游元数据优先，保留上一个配置里上游没声明的字段（如 toolUpdate/description）
  function mergeModels(existing, discovered) {
    const byId = new Map((Array.isArray(existing) ? existing : []).map((model) => [model?.id, model]))
    return discovered.map((model) => {
      const previous = byId.get(model.id) ?? {}
      const merged = { ...previous, ...model }
      // 用户设置过的显示名优先保留，上游只负责补元数据
      if (typeof previous.name === 'string' && previous.name.length > 0) merged.name = previous.name
      if (typeof merged.name !== 'string' || merged.name.length === 0) merged.name = model.id
      if (!Array.isArray(merged.inputModalities) || merged.inputModalities.length === 0) merged.inputModalities = ['text']
      if (merged.systemPromptUpdate !== undefined && merged.systemPromptUpdate !== 'in-history') delete merged.systemPromptUpdate
      if (merged.toolUpdate !== undefined && !['in-history', 'addition-only'].includes(merged.toolUpdate)) delete merged.toolUpdate
      return merged
    })
  }

  function deepPatch(pathSegments, leaf) {
    if (!Array.isArray(pathSegments) || pathSegments.length === 0) return leaf
    return pathSegments.reduceRight((acc, key) => ({ [key]: acc }), leaf)
  }

  function usableProviderTable() {
    const settingsService = ctx.get('settings')
    if (!settingsService) return []
    let rows
    try {
      rows = settingsService.describe()
    } catch {
      return []
    }
    const byNs = new Map(rows.map((row) => [row.ns, row]))
    const table = []
    for (const entry of ctx.llm.listConfigurableProviders()) {
      const row = byNs.get(entry.settingsNs)
      if (!row) continue
      const pick = (root) =>
        Array.isArray(entry.settingsPath) && entry.settingsPath.length > 0
          ? entry.settingsPath.reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), root)
          : root
      const livePart = pick(row.value ?? {}) ?? {}
      const basePart = pick(row.base ?? {}) ?? {}
      // 用户没写 baseURL 时，默认值由 schema 提供，落在 describe() 的 base 层
      const providerValue = { ...basePart, ...livePart }
      if (!providerValue || typeof providerValue !== 'object') continue
      table.push({ entry, row, providerValue })
    }
    return table
  }

  async function resolveApiKey(providerValue) {
    const ref = typeof providerValue.apiKeyEnv === 'string' ? providerValue.apiKeyEnv : undefined
    if (!ref) return undefined
    const credentials = ctx.get('credentials')
    if (!credentials?.resolve) return undefined
    try {
      const hit = await credentials.resolve(ref)
      return typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : undefined
    } catch {
      return undefined
    }
  }

  // 拉取上游模型列表并写回该 provider 的 models 配置
  async function configureProviderFromUpstream(providerId) {
    const table = usableProviderTable()
    const target = table.find((item) => item.entry.provider === providerId)
    if (!target) return { providerId, skipped: 'not-configurable' }
    // 与适配器一致的回退链：显式配置 → baseURLEnv 指向的环境变量 → DeepSeek 默认端点
    const baseURL = (() => {
      if (typeof target.providerValue.baseURL === 'string' && target.providerValue.baseURL.length > 0) {
        return target.providerValue.baseURL
      }
      for (const envName of target.entry.baseURLEnv ?? []) {
        const value = process.env?.[envName]
        if (typeof value === "string" && value.length > 0) return value
      }
      if (/^deepseek/i.test(target.entry.provider)) return 'https://api.deepseek.com/anthropic'
      return undefined
    })()
    if (!baseURL) return { providerId, skipped: 'no-base-url' }
    const apiKey = await resolveApiKey(target.providerValue)
    if (!apiKey) return { providerId, skipped: 'no-credential' }

    let response
    try {
      response = await fetch(modelsEndpoint(baseURL), {
        headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
        signal: AbortSignal.timeout(settings.timeoutMs),
      })
    } catch (error) {
      return { providerId, error: error?.message ? String(error.message) : String(error) }
    }
    if (!response.ok) {
      return { providerId, error: `模型列表请求失败 HTTP ${response.status}` }
    }
    let doc
    try {
      doc = await response.json()
    } catch (error) {
      return { providerId, error: `模型列表不是合法 JSON: ${error?.message ?? error}` }
    }
    const discovered = normalizeDiscovered(doc)
    if (discovered.length === 0) return { providerId, error: '上游没有返回任何模型' }

    // 只有配置里确实声明了 models 字段的厂商才可回写；账号型厂商声明 models 会致命
    const schemaProps = (() => {
      const schema = (target.row && target.row.schema) || {}
      const candidates = [schema].concat(Array.isArray(schema.anyOf) ? schema.anyOf : [], Array.isArray(schema.oneOf) ? schema.oneOf : [])
      for (const candidate of candidates) {
        const props = candidate && candidate.properties
        if (props && Object.prototype.hasOwnProperty.call(props, "models")) return props
      }
      return {}
    })()
    if (!Object.prototype.hasOwnProperty.call(schemaProps, "models")) {
      return { providerId, skipped: "models-not-configurable" }
    }

    const existing = Array.isArray(target.providerValue.models) ? target.providerValue.models : []
    const merged = mergeModels(existing, discovered)

    const sameness = (a, b) => {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
      return a.every((model, at) => {
        const other = b[at]
        return (
          model?.id === other?.id &&
          model?.name === other?.name &&
          (model?.contextWindow ?? 0) === (other?.contextWindow ?? 0) &&
          (model?.maxTokens ?? 0) === (other?.maxTokens ?? 0) &&
          String(model?.systemPromptUpdate ?? '') === String(other?.systemPromptUpdate ?? '') &&
          String(model?.toolUpdate ?? '') === String(other?.toolUpdate ?? '') &&
          (model?.inputModalities ?? []).join('+') === (other?.inputModalities ?? []).join('+')
        )
      })
    }

    if (sameness(existing, merged)) {
      return { providerId, configured: merged.length, unchanged: true }
    }
    try {
      await ctx
        .get('settings')
        .update(target.entry.settingsNs, deepPatch(target.entry.settingsPath, { models: merged }), target.row.revision)
    } catch (error) {
      return { providerId, error: `写入配置失败: ${error?.message ? String(error.message) : String(error)}` }
    }

    const p = providerState(providerId)
    p.configuredAt = Date.now()
    p.configuredCount = merged.length
    p.dropped = existing.map((model) => model?.id).filter((id) => id && !merged.some((model) => model.id === id))
    eventCounts.configWrites += 1
    await saveState()
    invalidatePickerCache()
    notifyCatalogChanged()
    await ctx.get('settings') // no-op 保持引用
    return { providerId, configured: merged.length, dropped: p.dropped }
  }

  // ---- 新增厂商：拉取上游列表并生成可直接粘贴的配置 ----

  function yamlScalar(value) {
    return String(value).split('\\').join('\\\\').split('"').join('\\"')  }

  function providerYaml({ entryId, providerName, baseURL, apiKeyEnv, models }) {
    const lines = [
      '- insert:',
      '    - id: ' + entryId,
      "      name: '@deepseek-ai/dsh-llm-deepseek-api-key'",
      '      config:',
      '        baseURL: ' + baseURL,
      '        apiKeyEnv: ' + apiKeyEnv,
    ]
    void providerName
    lines.push('        models:')
    for (const model of models) {
      lines.push('          - id: ' + yamlScalar(model.id))
      lines.push('            name: "' + yamlScalar(model.name) + '"')
      if (model.contextWindow) lines.push('            contextWindow: ' + model.contextWindow)
      if (model.maxTokens) lines.push('            maxTokens: ' + model.maxTokens)
      if (model.inputModalities?.length) {
        lines.push('            inputModalities:')
        for (const modality of model.inputModalities) lines.push('              - ' + modality)
      }
      if (model.systemPromptUpdate === 'in-history') lines.push('            systemPromptUpdate: in-history')
    }
    return lines.join('\n')
  }

  async function fetchUpstreamModels(baseURL, apiKey, api) {
    const candidates =
      api === 'anthropic'
        ? [{ url: modelsEndpoint(baseURL), headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } },
           { url: modelsEndpoint(baseURL), headers: { authorization: 'Bearer ' + apiKey } }]
        : [{ url: modelsEndpoint(baseURL), headers: { authorization: 'Bearer ' + apiKey } },
           { url: modelsEndpoint(baseURL), headers: { 'x-api-key': apiKey } }]
    let lastError = 'no endpoint tried'
    for (const candidate of candidates) {
      try {
        const response = await fetch(candidate.url, {
          headers: { accept: 'application/json', ...candidate.headers },
          signal: AbortSignal.timeout(settings.timeoutMs),
        })
        if (!response.ok) {
          lastError = 'HTTP ' + response.status
          continue
        }
        const doc = await response.json()
        const models = normalizeDiscovered(doc)
        if (models.length > 0) return { models, endpoint: candidate.url }
        lastError = '响应里没有模型列表'
      } catch (error) {
        lastError = error?.message ? String(error.message) : String(error)
      }
    }
    throw new Error(lastError)
  }

  // 统一入口：先尝试上游列表回写；不行再问 provider 自己的发现能力
  async function discoverProvider(providerId) {
    const configured = await configureProviderFromUpstream(providerId)
    if (configured.configured !== undefined || configured.error !== undefined) {
      try {
        await catalogOf(providerId, { force: true })
        await saveState()
      } catch {}
      return configured
    }

    const target = usableProviderTable().find((item) => item.entry.provider === providerId)
    if (target) {
      try {
        const discovered = await ctx.llm.discoverModels(target.entry.settingsNs, { provider: providerId })
        if (Array.isArray(discovered) && discovered.length > 0) {
          try {
            await catalogOf(providerId, { force: true })
            const p = providerState(providerId)
            p.discoveredAt = Date.now()
            p.discoveredCount = discovered.length
            await saveState()
          } catch {}
          return { providerId, discovered: discovered.length, source: "adapter", reason: configured.skipped }
        }
      } catch (error) {
        return { providerId, error: "该厂商的模型发现失败：" + (error?.message ? String(error.message) : String(error)) }
      }
    }
    return configured
  }

  // ---- 新增厂商：写入密钥与配置条目 ----

  function profileDir() {
    if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
    const profileName = process.env.DSH_PROFILE || 'desktop'
    return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', profileName)
  }

  function patchFilePath() {
    return join(profileDir(), 'cordis.patch.yml')
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function addProvider(input) {
    const entryId = input.entryId
    const baseURL = input.baseURL
    const apiKey = input.apiKey
    const api = input.api === "openai" ? "openai" : "anthropic"
    const apiKeyEnv = input.apiKeyEnv

    if (!/^[a-z][a-z0-9-]*$/.test(entryId)) throw new Error('配置项 ID 只能用小写字母、数字和连字符，且以字母开头')
    if (!/^https?:\/\//i.test(baseURL)) throw new Error('BaseURL 必须是 http(s) 地址')
    if (!/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) throw new Error('密钥引用名只能是大写字母、数字和下划线')
    if (typeof apiKey !== "string" || apiKey.length < 8) throw new Error("请填写有效的 API Key")

    const file = patchFilePath()
    let text = ""
    try {
      text = await readFile(file, "utf8")
    } catch {
      throw new Error("找不到配置文件：" + file)
    }
    if (new RegExp("(^|\\s)- id: " + entryId + "($|\\s)", "m").test(text)) {
      throw new Error("配置里已存在 id 为 " + entryId + " 的条目，请换一个 ID")
    }

    const credentials = ctx.get("credentials")
    if (!credentials?.write) throw new Error("凭据服务不可用，无法保存 API Key")

    const { models } = await fetchUpstreamModels(baseURL, apiKey, api)
    await credentials.write(apiKeyEnv, apiKey)

    const stamp = new Date().toISOString().slice(0, 19).replace("T", " ")
    const header = "\n# --- dsh-model-health: " + entryId + " (" + stamp + ") ---\n"
    const blockText = providerYaml({ entryId, providerName: input.providerName, baseURL, apiKeyEnv, models })
    const separator = text.endsWith("\n") ? "" : "\n"
    await writeFile(file, text + separator + header + blockText + "\n", "utf8")

    // 等宿主热加载新条目
    let provider = undefined
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(500)
      provider = ctx.llm.listProviders().find((item) => item.id === entryId)
      if (provider) break
    }

    if (!provider) {
      return { entryId, models: models.length, applied: false, restartRequired: true }
    }

    catalogCache.delete(entryId)
    const result = await runProbe(entryId, { discover: false })
    void result
    return { entryId, models: models.length, applied: true }
  }

  // ---- 连通性探测 ----

  // 连通性探测：发 1 个 token 的真实生成请求，覆盖全部厂商（含账号型与无 /v1/models 的厂商）。
  // finish.kind 为 error/aborted 即不可用；其余（含 max-tokens，我们只要 1 token）视为可用。
  async function probeModel(providerId, modelId) {
    const startedAt = Date.now()
    let kind = 'stop'
    let failureText = undefined
    try {
      for await (const chunk of ctx.llm.stream({
        provider: providerId,
        model: modelId,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'plugin:dsh-model-health' } })],
        maxTokens: settings.maxTokens,
        signal: AbortSignal.timeout(settings.timeoutMs),
      })) {
        if (chunk && chunk.type === 'finish') {
          kind = chunk.reason?.kind ?? 'stop'
          const failure = chunk.reason?.failure
          if (failure) failureText = failure.message ?? (failure.code ? String(failure.code) : undefined)
        }
      }
    } catch (thrown) {
      const message = thrown?.message ? String(thrown.message) : String(thrown)
      const aborted = /abort|timeout/i.test(message)
      return {
        state: aborted ? 'timeout' : classify(message),
        latencyMs: Date.now() - startedAt,
        message: aborted ? '超过 ' + settings.timeoutMs + 'ms 没有响应' : message,
        checkedAt: Date.now(),
      }
    }
    const latencyMs = Date.now() - startedAt
    if (kind === 'aborted') {
      return { state: 'timeout', latencyMs, message: '超过 ' + settings.timeoutMs + 'ms 没有响应', checkedAt: Date.now() }
    }
    if (kind === 'error') {
      const text = String(failureText ?? '上游返回错误').slice(0, 300)
      return { state: classify(text), latencyMs, message: text, checkedAt: Date.now() }
    }
    return { state: 'ok', latencyMs, checkedAt: Date.now() }
  }

  async function pool(items, limit, worker) {
    const results = new Array(items.length)
    let cursor = 0
    const width = Math.max(1, Math.min(limit, items.length))
    await Promise.all(
      Array.from({ length: width }, async () => {
        for (;;) {
          const at = cursor++
          if (at >= items.length) return
          results[at] = await worker(items[at])
        }
      }),
    )
    return results
  }

  // [@ 2026-10-23T18:28:00+08:00 | 探测互斥同步占位,progress并发污染 | 修复 | E:/DSH-model-health/index.js#L692-L716]
  // 事故：`/test` 走 startProbe（有 running 互斥），但 /discover 与「新厂商自动探测」
  // 直接 `await runProbe()`，完全绕过互斥 → 两个探测共享同一个 progress 对象，
  // 实测看到 done=8/7、done=4/3（计数交叉累加），以及 running=false 时 phase 仍停在 probing。
  // 修法：互斥下沉到这里且**同步占位**——本函数不是 async，`running = task` 与返回发生在
  // 同一个同步块内，中间没有任何 await 窗口，并发调用必定拿到同一个 promise。
  // （若写成 async 并在锁前置 await，窗口期仍会穿透；若写成 running = runProbeExclusive()，
  //   则它在内部第一行就撞上自己刚赋的值，形成自等待死锁。）
  function runProbe(onlyProvider, options = {}) {
    if (running) return running
    const task = runProbeExclusive(onlyProvider, options)
    running = task
    const release = () => {
      if (running === task) running = null
    }
    task.then(release, release)
    return task
  }

  async function runProbeExclusive(onlyProvider, options = {}) {
    await ensureLoaded()
    const discover = options.discover ?? settings.autoConfigure
    const targets = ctx.llm.listProviders().filter((p) => !onlyProvider || p.id === onlyProvider)
    progress.active = true
    progress.total = 0
    progress.done = 0
    progress.providerId = onlyProvider ?? null
    progress.startedAt = Date.now()
    progress.current = undefined
    const report = { discovered: [], probe: 0 }

    progress.phase = 'listing'

    // 阶段一：先发现并列出所有厂商的模型，得到稳定的总数
    const plan = []
    for (const provider of targets) {
      const p = providerState(provider.id)

      // 检测阶段只读目录，绝不写配置：写配置会触发插件图热重载，
      // 中断正在运行的会话/子智能体（表现为 cannot get required service ... in inactive context）。
      // 写回配置只由显式的「拉取配置」动作（POST /discover）触发。

      let models = []
      try {
        models = await catalogOf(provider.id, { force: true })
        p.error = undefined
      } catch (error) {
        p.error = error?.message ? String(error.message) : String(error)
        continue
      }
      plan.push({ provider, models })
    }
    progress.total = plan.reduce((sum, item) => sum + item.models.length, 0)

    progress.phase = 'probing'

    // 阶段二：逐厂商探测
    for (const item of plan) {
      const provider = item.provider
      const models = item.models
      const p = providerState(provider.id)

      const lanes = models.length >= 20 ? Math.max(settings.concurrency, 6) : settings.concurrency
      const applyHealth = (modelId, health) => {
        const prev = p.models[modelId]
        // unknown（探测本身没跑起来：插件上下文失效等）不能覆盖已经确证的结果，
        // 否则一次全局抖动就把「上次明明可用」的记忆抹掉。
        const keepPrev = health.state === 'unknown' && prev?.state === 'ok'
        if (!keepPrev) p.models[modelId] = health
        // 自动开关：未经用户手动干预的模型，只有确证可用（ok）才开启。
        // 限流(429)、超时、4xx/5xx 一律关闭——限流模型留在选择器里只会让用户点了报错。
        // disabled 只是开关位，不是黑名单：下一轮探测通过会自动重新开启。
        // unknown 例外：未知不改变开关位，既不关也不开（避免把事故放大成目录清空）。
        if (!p.manual.includes(modelId) && !keepPrev) {
          const at = p.disabled.indexOf(modelId)
          if (health.state === 'ok') {
            if (at >= 0) p.disabled.splice(at, 1)
          } else if (health.state !== 'unknown' && at < 0) {
            p.disabled.push(modelId)
          }
        }
        report.probe += 1
        // 统计 unknown，用于判断「这一轮到底测通了没有」（见 runProbe 末尾的告警）
        if (health.state === 'unknown') {
          report.unknown = (report.unknown ?? 0) + 1
          report.sampleInfra ??= health.message
        }
      }

      const probed = await pool(models, lanes, async (model) => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        progress.current = provider.id + '/' + model.id
        const health = await probeModel(provider.id, model.id)
        // 逐模型递增：进度条与"已启用"计数都实时变化
        progress.done += 1
        applyHealth(model.id, health)
        return [model.id, health]
      })



      p.lastRunAt = Date.now()
    }

    progress.active = false
    progress.phase = 'idle'
    progress.current = undefined
    state.lastRunAt = Date.now()

    // [@ 2026-10-23T18:15:00+08:00 | 整轮探测全unknown告警,infra事故自证 | 修复 | E:/DSH-model-health/index.js#L770-L800]
    // 一轮探测如果一个都没测通、且全是 unknown（探测本身失败），那就是插件自身出了问题，
    // 不是「模型都不行」。必须显式告警 —— 这次事故里 85 个模型全判 error，
    // 面板只是安静地把它们一个个关掉，用户完全看不出是检测坏了。
    const probed = report.probe
    if (probed > 0 && report.unknown === probed) {
      const sample = report.sampleInfra ? ` 首个错误：${String(report.sampleInfra).slice(0, 160)}` : ''
      progress.lastError =
        `本轮 ${probed} 个模型全部未能探测（基础设施性错误），已按 unknown 处理、未改动任何开关。` +
        `这通常表示插件上下文已失效，重启应用即可恢复。${sample}`
      ctx.logger?.warn?.('model-health: ' + progress.lastError)
    }

    // [@ 2026-10-28T23:56:00+08:00 | 桌宠池跟检测走,失效自动剔除,全unknown不动池 | 项目 | E:/DSH-model-health/index.js#L947-L966 | 关联:petCandidates#L354-L372]
    // 桌宠池不再只增不减：这一轮**确证连不上**的自动移出。
    // 口径与 visible() 一致（见上面的 broken 判定）：error / invalid 才判死；
    // 限流、超时、unknown 都是瞬时或不可判定的状态，动池子等于把限流当成坏模型。
    // 边界一：本轮一个都没测通且全是 unknown（基础设施性失败），整轮都不动池子。
    // 边界二：没被测到的厂商保留旧健康记录，它们的模型不会被误删。
    const infraBroken = probed > 0 && report.unknown === probed
    if (!infraBroken) {
      const dead = new Set()
      for (const provider of ctx.llm.listProviders()) {
        const record = state.providers?.[provider.id]
        for (const [modelId, health] of Object.entries(record?.models ?? {})) {
          if (health?.state === 'error' || health?.state === 'invalid') dead.add(petKey(provider.id, modelId))
        }
      }
      const beforePet = state.pet?.models ?? []
      const afterPet = beforePet.filter((key) => !dead.has(key))
      if (afterPet.length !== beforePet.length) {
        state.pet = { models: afterPet, updatedAt: Date.now() }
        ctx.logger?.info?.(
          'model-health: pet pool pruned ' + (beforePet.length - afterPet.length) + ' unreachable model(s)',
        )
      }
    }

    await saveState()
    invalidatePickerCache()
    notifyCatalogChanged()
    ctx.emit?.('model-health/updated', { lastRunAt: state.lastRunAt })
    return { state, report }
  }
  // 后台启动。互斥与 running 生命周期全部由 runProbe 负责，这里只吞异常，
// 避免未捕获 rejection 崩掉宿主（AGENTS.md §1.6）。
  function startProbe(onlyProvider, options) {
    const task = (async () => {
      try {
        return await runProbe(onlyProvider, options)
      } catch (error) {
        const message = error?.message ? String(error.message) : String(error)
        ctx.logger?.warn?.('model-health: probe failed: ' + message)
        progress.lastError = message + (error?.stack ? ' | ' + String(error.stack).split('\n')[1] : '')
        // 失败也必须把进度复位，否则面板会永远停在「探测中」
        progress.active = false
        progress.phase = 'idle'
        progress.current = undefined
      }
    })()
    return task
  }

  async function publicState() {
    await ensureLoaded()
    const configured = new Map(usableProviderTable().map((item) => [item.entry.provider, item.providerValue]))
    const providers = []
    for (const provider of ctx.llm.listProviders()) {
      const p = state.providers[provider.id] ?? { models: {}, disabled: [], manual: [], lastRunAt: 0 }
      const configModels = configured.get(provider.id)?.models
      const configById = new Map((Array.isArray(configModels) ? configModels : []).map((m) => [m?.id, m]))
      let catalog = []
      let error = p.error
      try {
        catalog = await catalogOf(provider.id, { allowFetch: false })
      } catch (failure) {
        error ??= failure?.message ? String(failure.message) : String(failure)
      }
      // 输入框的模型清单来自 ctx.llm.listModels（= 配置里的 models）。
      // 设置页必须按同一份清单算账，否则「已启用 N」和输入框选项数会对不上。
      const pickerIds = await pickerIdSet(provider.id)
      const catalogById = new Map(catalog.map((model) => [model.id, model]))
      const ordered = []
      const seen = new Set()
      if (pickerIds) {
        for (const id of pickerIds) {
          ordered.push(id)
          seen.add(id)
        }
      } else {
        for (const model of catalog) {
          ordered.push(model.id)
          seen.add(model.id)
        }
      }
      // 上游有、配置里没声明的模型也列出来，方便用户判断要不要「拉取配置」
      for (const model of catalog) {
        if (seen.has(model.id)) continue
        ordered.push(model.id)
        seen.add(model.id)
      }
      providers.push({
        id: provider.id,
        name: provider.name ?? provider.id,
        error,
        lastRunAt: p.lastRunAt ?? 0,
        configurable: configured.has(provider.id),
        configuredAt: p.configuredAt ?? 0,
        configuredCount: p.configuredCount ?? 0,
        discoveredAt: p.discoveredAt ?? 0,
        discoveredCount: p.discoveredCount ?? 0,
        dropped: p.dropped ?? [],
        models: ordered.map((id) => {
          const entry = catalogById.get(id)
          const configuredModel = configById.get(id)
          const health = p.models?.[id]
          const enabled = visible(provider.id, id)
          return {
            id,
            name: entry?.name ?? configuredModel?.name ?? id,
            description: entry?.description,
            contextWindow: configuredModel?.contextWindow ?? 0,
            maxTokens: configuredModel?.maxTokens ?? 0,
            inputModalities: configuredModel?.inputModalities ?? [],
            // 不在配置里 = 不会出现在输入框，不计入分母
            configured: pickerIds ? pickerIds.has(id) : true,
            state: health?.state ?? 'unknown',
            latencyMs: health?.latencyMs ?? 0,
            message: health?.message,
            checkedAt: health?.checkedAt ?? 0,
            enabled,
            manual: (p.manual ?? []).includes(id),
            visible: enabled,
          }
        }),
      })
    }
    // 聚合：分母=选择器候选（配置里的模型），分子=其中真正可见的。
    // 这样「已启用 N/M」里的 N 就等于输入框展开后的选项条数。
    const totals = providers.reduce(
      (acc, provider) => {
        for (const model of provider.models) {
          if (!model.configured) continue
          acc.total += 1
          if (model.enabled) acc.enabled += 1
          if (model.state === 'ok') acc.ok += 1
        }
        return acc
      },
      { total: 0, enabled: 0, ok: 0 },
    )

    return {
      totals,
      running: running !== null,
      progress: { ...progress },
      lastRunAt: state.lastRunAt,
      // 桌宠只在这几个模型里自动切换；available 是其中当前仍然可用的
      pet: {
        selected: state.pet?.models ?? [],
        available: petPool().map((item) => item.key),
        candidateCount: petCandidates().length,
      },
      plugin: { activatedAt, pid: process.pid, version: '0.2.0' },
      settings: {
        autoTestOnSession: settings.autoTestOnSession,
        autoRefreshHours: Number(settings.autoRefreshHours ?? 6),
        throttleMinutes: settings.throttleMinutes,
        timeoutMs: settings.timeoutMs,
        filterCatalog: settings.filterCatalog,
        autoConfigure: settings.autoConfigure,
      },
      throttleRemainingMs: Math.max(0, settings.throttleMinutes * 60000 - (Date.now() - state.lastRunAt)),
      events: { ...eventCounts },
      providers,
    }
  }

  function json(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }

  function readJson(req) {
    return new Promise((resolve) => {
      let data = ''
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 1_000_000) {
          req.destroy()
          resolve(undefined)
          return
        }
        data += chunk
      })
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {})
        } catch {
          resolve(undefined)
        }
      })
      req.on('error', () => resolve(undefined))
    })
  }

  const guard = (handler) => async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      json(res, 500, { error: error?.message ? String(error.message) : String(error) })
    }
  }

  const wantProvider = (body) => (typeof body?.providerId === 'string' && body.providerId ? body.providerId : undefined)

  ctx.effect(
    () => {
      const disposeState = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/state`,
        handler: guard(async (_req, res) => json(res, 200, await publicState())),
      })

      // 仅拉取上游模型列表并回写配置，不探测
      const disposeDiscover = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/discover`,
        handler: guard(async (req, res) => {
          const body = (await readJson(req)) ?? {}
          await ensureLoaded()
          const only = wantProvider(body)
          const targets = ctx.llm.listProviders().filter((p) => !only || p.id === only)
          const results = []
          for (const provider of targets) results.push(await discoverProvider(provider.id))
          json(res, 200, { results, ...(await publicState()) })
        }),
      })

      // 拉取 + 探测 + 自动开关
      const disposeTest = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/test`,
        handler: guard(async (req, res) => {
          const body = (await readJson(req)) ?? {}
          if (running) return json(res, 202, { ...(await publicState()), accepted: true })
          void startProbe(wantProvider(body), { discover: body.discover !== false })
          json(res, 202, { accepted: true, ...(await publicState()) })
        }),
      })

      // [@ 2026-10-24T13:05:00+08:00 | 定时刷新健康数据,不依赖前端 | 修复 | E:/DSH-model-health/index.js#L1140-L1160]
      // 现状：/auto 由客户端调用，面板一整天不开就永远不刷新 —— 实测 lastRunAt 陈旧 810 分钟，
      // 选择器一直沿用旧结论（把已恢复的模型继续隐藏）。这里在宿主侧兜底。
      const refreshHours = Number(settings.autoRefreshHours ?? 6)
      if (Number.isFinite(refreshHours) && refreshHours > 0) {
        const tickRefresh = () => {
          try {
            if (running) return
            if (Date.now() - state.lastRunAt < refreshHours * 3600_000) return
            void startProbe().catch?.((error) => {
              logger?.warn?.('model-health: 定时刷新失败 ' + String(error?.message ?? error))
            })
          } catch (error) {
            logger?.warn?.('model-health: 定时刷新异常 ' + String(error?.message ?? error))
          }
        }
        const warm = setTimeout(tickRefresh, 30_000)
        if (typeof warm?.unref === 'function') warm.unref()
        const timer = setInterval(tickRefresh, 3600_000)
        if (typeof timer?.unref === 'function') timer.unref()
        ctx.effect(() => () => {
          clearTimeout(warm)
          clearInterval(timer)
        }, 'model-health: auto refresh timer')
      }

      const disposeAuto = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/auto`,
        handler: guard(async (_req, res) => {
          await ensureLoaded()
          if (!settings.autoTestOnSession) return json(res, 200, { skipped: 'disabled', ...(await publicState()) })
          if (running) return json(res, 200, { skipped: 'running', ...(await publicState()) })
          const age = Date.now() - state.lastRunAt
          if (age < settings.throttleMinutes * 60000) return json(res, 200, { skipped: 'throttled', ...(await publicState()) })
          void startProbe()
          json(res, 200, { ran: true, ...(await publicState()) })
        }),
      })

      const disposeToggle = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/toggle`,
        handler: guard(async (req, res) => {
          const body = (await readJson(req)) ?? {}
          if (typeof body.providerId !== 'string' || typeof body.modelId !== 'string' || typeof body.enabled !== 'boolean') {
            return json(res, 400, { error: 'providerId, modelId and enabled are required' })
          }
          await ensureLoaded()
          const p = providerState(body.providerId)
          const at = p.disabled.indexOf(body.modelId)
          if (body.enabled && at >= 0) p.disabled.splice(at, 1)
          if (!body.enabled && at < 0) p.disabled.push(body.modelId)
          // 用户手动操作后，自动开关不再覆盖它
          if (!p.manual.includes(body.modelId)) p.manual.push(body.modelId)
          await saveState()
          invalidatePickerCache()
          notifyCatalogChanged()
          json(res, 200, await publicState())
        }),
      })

      // 桌宠模型子集：GET 读候选与已选，POST 覆盖写入。
      // [@ 2026-10-26T00:12:00+08:00 | 桌宠模型池接口,健康准入 | 项目 | E:/DSH-model-health/index.js#L1200-L1250]
      const disposePet = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/pet`,
        handler: guard(async (req, res) => {
          await ensureLoaded()
          if ((req.method ?? 'GET').toUpperCase() === 'GET') {
            return json(res, 200, {
              candidates: petCandidates(),
              selected: state.pet?.models ?? [],
              available: petPool().map((item) => item.key),
            })
          }
          const body = (await readJson(req)) ?? {}
          if (!Array.isArray(body.models) || body.models.some((key) => typeof key !== 'string')) {
            return json(res, 400, { error: 'models must be an array of "provider/model"' })
          }
          const candidates = new Set(petCandidates().map((item) => item.key))
          const previous = new Set(state.pet?.models ?? [])
          const next = []
          const rejected = []
          for (const key of body.models) {
            if (next.includes(key)) continue
            // 新加入的必须当前可用；已选过的即使暂时出池也保留，避免一次抖动抹掉用户配置
            if (candidates.has(key) || previous.has(key)) next.push(key)
            else rejected.push(key)
          }
          if (rejected.length > 0) {
            return json(res, 400, {
              error: 'model not healthy, run a probe first: ' + rejected.join(', '),
              rejected,
            })
          }
          state.pet = { models: next, updatedAt: Date.now() }
          await saveState()
          json(res, 200, {
            selected: next,
            candidates: petCandidates(),
            available: petPool().map((item) => item.key),
          })
        }),
      })

      // [@ 2026-10-29T01:02:00+08:00 | 桌宠会话判定接口,强制Auto与常锁选择器 | 项目 | E:/DSH-model-health/index.js#L1292-L1325 | 关联:failover.js#L575-L615]
      // 前端要按会话决定「自动」能不能关、官方选择器锁不锁，所以得知道这个会话是不是桌宠工作区的。
      // 判定口径与 failover 的 petScopeOf 完全一致：session.header.cwd === 桌宠工作区路径。
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/pet-scope`,
        handler: guard(async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          let workspace = ''
          try {
            const raw = await readFile(join(homedir(), '.dsh', 'pet', 'state.json'), 'utf8')
            workspace = String(JSON.parse(raw)?.workspace ?? '')
          } catch {
            // 没装桌宠/没配工作区：所有会话都不是桌宠会话
          }
          let cwd = ''
          let hadSessions = false
          let hadSession = false
          try {
            // inject 里没有 sessions（加进去等于扩大依赖面），用 ctx.get 取可选服务；
            // 服务名就是 sessions —— 与 E:/DSH-pet/index.js#L21 的 inject 一致。
            const sessions =
              ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined)
            hadSessions = Boolean(sessions?.get)
            const session = sessionId && sessions?.get ? await sessions.get(sessionId) : undefined
            hadSession = Boolean(session)
            cwd = String(session?.header?.cwd ?? '')
          } catch {}
          const norm = (value) => String(value).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
          // 两条来源取并集：
          //   ① 能拿到会话时按 cwd 比对（新会话在第一条消息前也算数）；
          //   ② failover 在每次请求里都真实拿到过 cwd，它记的标记表最权威（取不到 sessions 时靠它）。
          const byCwd = Boolean(workspace && cwd && norm(cwd) === norm(workspace))
          const byRequest = Boolean(failover?.isPetSession?.(sessionId))
          const pet = byCwd || byRequest
          // hadSessions / hadSession / byRequest 是排障字段，报障时看这几个就知道卡在哪一步
          json(res, 200, { pet, workspace, cwd, hadSessions, hadSession, byCwd, byRequest })
        }),
      })

      // 只读诊断：报告关键服务在当前宿主里是否注册
      // [@ 2026-10-22T02:57:00+08:00 | failover状态路由,GET读/POST调 | 项目 | E:/DSH-model-health/index.js#L1128-L1150 | 关联:failover.js#L1]
      // GET  → 当前开关/失败类别/冷却表/最近切换记录
      // POST → 运行时调整（不落盘，重启回到 cordis.patch.yml 的配置）
      const disposeFailoverApi = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/failover`,
        handler: guard(async (req, res) => {
          if (!failover) return json(res, 200, { ok: false, reason: 'failover-unavailable' })
          if ((req.method ?? 'GET').toUpperCase() === 'GET') {
            // ?selftest=1 —— 进程内自检：真跑一次 failover 握手并完整还原状态，
            // 用于重启后确认「四个扩展点确实挂在这个宿主上」（不产生任何模型调用）
            let selftest = false
            try {
              selftest = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('selftest') === '1'
            } catch {
              selftest = false
            }
            if (selftest) {
              const report = await failover.selfTest()
              const autoStatus = autoContinue?.status()
              return json(res, 200, {
                ...report,
                config: { enabled: failover.config.enabled !== false },
                // 自动续写无法像 failover 那样「真跑一次握手」，只能验观察器是否挂上 + 配置是否生效
                autoContinue: autoStatus
                  ? {
                      watcher: autoStatus.watcher,
                      enabled: autoStatus.enabled,
                      maxContinuations: autoStatus.maxContinuations,
                      continueOnError: autoStatus.continueOnError,
                      // 墙类接续：重启后这里为 undefined 就说明跑的还是旧代码
                      continueOnHardWall: autoStatus.continueOnHardWall,
                      promptText: autoStatus.promptText,
                      // errorEnds 是「本进程见过几次失败轮终态」：重启后恒为 0 说明新代码没跑起来
                      errorEnds: autoStatus.stats?.errorEnds ?? 0,
                    }
                  : { watcher: false },
              })
            }
            return json(res, 200, { ok: true, ...failover.status() })
          }
          const body = (await readJson(req)) ?? {}
          if (body.clear === true) return json(res, 200, { ok: true, ...failover.clearCooldowns() })
          return json(res, 200, { ok: true, ...failover.update(body) })
        }),
      })

      // [@ 2026-10-22T03:18:00+08:00 | Auto模式开关,输入框模型选择器,会话级意图 | 项目 | E:/DSH-model-health/index.js#L996-L1020 | 关联:failover.js#setAuto]
      // 输入框模型选择器里的「自动」按钮读写这里：开了之后该会话不再依赖某个具体模型，
      // 任何失败都换下一个可用的，并把选择持久化到 state.json 跨重启保留。
      const disposeAutoMode = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/auto-mode`,
        handler: guard(async (req, res) => {
          if (!failover) return json(res, 200, { ok: false, reason: 'failover-unavailable' })
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') {
            let sessionId
            try {
              sessionId = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('sessionId') ?? undefined
            } catch {
              sessionId = undefined
            }
            if (!sessionId) return json(res, 200, { ok: true, ...failover.status().auto })
            return json(res, 200, { ok: true, sessionId, enabled: failover.isAuto(sessionId) })
          }
          const body = (await readJson(req)) ?? {}
          if (typeof body.sessionId !== 'string' || typeof body.enabled !== 'boolean') {
            return json(res, 400, { error: 'sessionId and enabled are required' })
          }
          const result = failover.setAuto(body.sessionId, body.enabled)
          return json(res, 200, { ok: true, sessionId: body.sessionId, ...result })
        }),
      })

      // [@ 2026-10-22T18:26:00+08:00 | 自动续写状态路由,限次调整,问题B | 项目 | E:/DSH-model-health/index.js#L1055-L1085 | 关联:auto-continue.js#status]
      // max-tokens 自动续写：GET 读开关/限次/续写链/最近动作，POST 运行时调整（不落盘）
      const disposeAutoContinue = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/auto-continue`,
        handler: guard(async (req, res) => {
          if (!autoContinue) return json(res, 200, { ok: false, reason: 'auto-continue-unavailable' })
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') return json(res, 200, { ok: true, ...autoContinue.status() })
          const body = (await readJson(req)) ?? {}
          return json(res, 200, { ok: true, ...autoContinue.update(body) })
        }),
      })

      const disposeDiag = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/diag`,
        handler: guard(async (_req, res) => {
          const names = [
            'sessionProjections',
            'shell',
            'sandboxPolicy',
            'commands',
            'permissionPresets',
            'approval',
            'storage',
            'storageDomain',
            'sessions',
            'agentTeam',
            'subagent',
            'llm',
            'settings',
            'webServer',
          ]
          const services = {}
          for (const name of names) {
            try {
              const value = ctx.get(name)
              services[name] = value === undefined ? 'missing' : 'ok'
            } catch (error) {
              services[name] = 'error: ' + (error?.message ? String(error.message) : String(error))
            }
          }
          const loader = (() => {
            try {
              return ctx.get('loader')
            } catch {
              return undefined
            }
          })()
          const entryStates = (() => {
            if (!loader || typeof loader.entries !== 'function') return null
            try {
              return loader.entries()
                .filter((entry) => ['permission', 'auto-review', 'tool-pwsh', 'tool-bash', 'bash-sandbox'].includes(entry.options?.id))
                .map((entry) => ({
                  id: entry.options?.id,
                  state: entry.fiber?.state ?? null,
                  error: entry.fiber?.error?.message ?? null,
                }))
            } catch (error) {
              return 'error: ' + (error?.message ? String(error.message) : String(error))
            }
          })()
          const entries = (() => {
            try {
              return ctx.loader?.entries?.().length ?? null
            } catch {
              return null
            }
          })()
          json(res, 200, { at: Date.now(), pid: process.pid, services, entryCount: entries, entryStates })
        }),
      })

      // 只读诊断：转储插件图里每个 fiber 的状态、缺失依赖与异常
      const disposeFibers = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/fibers`,
        handler: guard(async (req, res) => {
          const STATE = ['PENDING', 'LOADING', 'ACTIVE', 'FAILED', 'DISPOSED', 'UNLOADING']
          const onlyBad = !/[?&]bad=0/.test(String(req.url ?? ''))
          const rows = []
          const probe = []
          const collectRuntimes = (label, getter) => {
            let value
            try {
              value = getter()
            } catch (error) {
              probe.push({ label, error: String(error?.message ?? error) })
              return null
            }
            if (!value) {
              probe.push({ label, error: 'undefined' })
              return null
            }
            let runtimes
            try {
              runtimes = Array.from(value.values ? value.values() : value)
            } catch (error) {
              probe.push({ label, error: 'iterate: ' + String(error?.message ?? error) })
              return null
            }
            probe.push({
              label,
              ctor: value.constructor?.name ?? null,
              isMap: value instanceof Map,
              size: runtimes.length,
              fibers: runtimes.reduce((sum, item) => sum + (item?.fibers?.length ?? 0), 0),
            })
            return runtimes
          }
          let runtimes = null
          for (const [label, getter] of [
            ['ctx.registry', () => ctx.registry],
            ['ctx.fiber.ctx.registry', () => ctx.fiber?.ctx?.registry],
            ['ctx.reflect.ctx.registry', () => ctx.reflect?.ctx?.registry],
            ['ctx.root.registry', () => ctx.root?.registry],
          ]) {
            const found = collectRuntimes(label, getter)
            if (found && found.some((item) => (item?.fibers?.length ?? 0) > 0)) {
              runtimes = found
              break
            }
          }
          if (!runtimes) {
            json(res, 500, { error: 'registry unavailable', probe })
            return
          }
          try {
            for (const runtime of runtimes) {
              for (const fiber of runtime.fibers ?? []) {
                const state = STATE[fiber.state] ?? String(fiber.state)
                const injectKeys = Object.keys(fiber.inject ?? {})
                const store = fiber._store ?? {}
                const missing = injectKeys.filter((key) => !store[key])
                const error = fiber._error
                const bad = state !== 'ACTIVE' || missing.length > 0 || Boolean(error)
                if (onlyBad && !bad) continue
                rows.push({
                  plugin: fiber.runtime?.name ?? runtime.name ?? (runtime.callback?.name || '<anonymous>'),
                  uid: fiber.uid ?? null,
                  state,
                  unloaded: fiber.store === undefined,
                  inject: injectKeys,
                  missing,
                  error: error ? String(error?.message ?? error) : null,
                  stack: error?.stack ? String(error.stack).split('\n').slice(0, 6).join(' | ') : null,
                })
              }
            }
          } catch (error) {
            json(res, 500, { error: 'fiber walk failed: ' + String(error?.message ?? error), probe })
            return
          }
          rows.sort((a, b) => (a.state === 'ACTIVE' ? 1 : 0) - (b.state === 'ACTIVE' ? 1 : 0))
          json(res, 200, { at: Date.now(), pid: process.pid, total: rows.length, probe, fibers: rows.slice(0, 120) })
        }),
      })

      const disposeBeacon = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/client-loaded`,
        handler: guard(async (req, res) => {
          let detail = null
          try {
            detail = await readJson(req)
          } catch {
            detail = null
          }
          const beacon = {
            at: Date.now(),
            hostActivatedAt: activatedAt,
            // 客户端自证：seat=ok|rejected|unset，dom 表示按钮是否真的渲染到了页面里
            ...(detail && typeof detail === 'object'
              ? {
                  phase: detail.phase ?? null,
                  seat: detail.seat ?? null,
                  dom: detail.dom === true,
                  error: detail.error ?? null,
                  // 座位落在哪个插槽（必须是 conversation.input.right/left，
                  // 绝不能是 conversation.input.model —— 那是官方模型选择器的专属位）
                  slot: detail.slot ?? null,
                  // 输入框工具条上的同级控件快照：用来证明官方模型选择器仍在，
                  // 我们只是多挂了一个「自动」按钮，没有接管/隐藏任何东西。
                  bar: Array.isArray(detail.bar) ? detail.bar.slice(0, 16) : null,
                  probe: Array.isArray(detail.probe) ? detail.probe.slice(0, 40) : null,
                  screen: typeof detail.screen === 'string' ? detail.screen.slice(0, 240) : null,
                  // 选择器锁的落地情况（客户端算好发上来，这里只透传）：
                  // 报「按钮亮了但选择器没锁」时，看这三项就知道是没找到槽位还是找到了没锁上。
                  lock: detail.lock && typeof detail.lock === 'object' ? detail.lock : null,
                  scope: detail.scope && typeof detail.scope === 'object' ? detail.scope : null,
                }
              : {}),
          }
          try {
            await writeFile(join(dirname(statePath), 'client-beacon.json'), JSON.stringify(beacon, null, 2), { mode: 0o600 })
          } catch {}
          json(res, 200, { ok: true })
        }),
      })

      return () => {
        disposeState()
        disposeDiscover()
        disposeTest()
        disposeAuto()
        disposeToggle()
        disposeFailoverApi()
        disposeAutoMode()
        disposeAutoContinue()
        disposeDiag()
        disposeFibers()
        disposeBeacon()
      }
    },
    'model-health: routes',
  )

  // 新增厂商（配置里没有 models）时自动检测一次
  // [@ 2026-10-24T00:20:00+08:00 | 事件钩子只读化,禁止settings.update,inactive context根因 | 修复 | E:/DSH-model-health/index.js#L1353-L1381]
  // settings/document-updated 在用户**切换模型**时也会触发。旧逻辑会对 models 为空的厂商
  // 调 discoverProvider → configureProviderFromUpstream → settings.update，而 settings.update
  // 会热重载插件图，把正在跑的会话/子智能体 fiber 销毁 —— 之后每一次请求都抛
  // cannot get required service "llm" in inactive context（本轮用户报的第三个问题）。
  // 上一版用 seenProviders 去重只是把「每次都炸」降成「每个厂商炸一次」，仍然能复现。
  // 现在这条事件路径**完全只读**：不写配置、不写补丁，只对本进程还没有健康记录的厂商
  // 跑一次探测。新厂商的模型清单只能由用户显式点「拉取配置」（POST /discover）写入。
  let pendingProbe = null
  const scheduleNewProviderProbe = () => {
    eventCounts.settingsDocumentUpdated += 1
    if (pendingProbe) clearTimeout(pendingProbe)
    pendingProbe = setTimeout(async () => {
      pendingProbe = null
      try {
        await ensureLoaded()
        const missing = ctx.llm.listProviders().filter((provider) => {
          const record = state.providers[provider.id]
          return !record || Object.keys(record.models ?? {}).length === 0
        })
        for (const provider of missing) {
          await runProbe(provider.id, { discover: false })
        }
      } catch {
        // 自动探测失败不打扰用户
      }
    }, 1500)
  }

  ctx.on('settings/document-updated', () => scheduleNewProviderProbe(), 'model-health: watch new providers')

  ctx.effect(() => {
    const original = ctx.llm.listModels
    const patched = async (provider, ...rest) => {
      const models = await rawListModels(provider, ...rest)
      return models.filter((model) => visible(provider, model.id))
    }
    try {
      ctx.llm.listModels = patched
    } catch {
      ctx.logger?.warn?.('model-health: cannot hook llm.listModels; catalog filtering disabled')
      return () => {}
    }
    return () => {
      if (ctx.llm.listModels === patched) ctx.llm.listModels = original
    }
  }, 'model-health: catalog filter')

  // failover 的两个 agent 扩展点、auto-continue 的 session/event 观察器
  // 必须随插件生命周期一起摘掉，否则热重载后会残留重复监听：
  // 前者让同一请求被多次改写，后者会让同一条截断被多次续写。
  ctx.effect(
    () => () => {
      try {
        failover?.dispose()
      } catch {}
      try {
        autoContinue?.dispose()
      } catch {}
    },
    'model-health: failover + auto-continue listeners',
  )
}

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { createFailover } from './failover.js'
import { createAutoContinue } from './auto-continue.js'
import { headroomFloor } from './lib/session-context.js'
import { scoreModel, rankModels, tierById, preferSameBand } from './lib/rank.js'
import {
  normalizePools,
  normalizePool,
  resolvePool,
  poolView,
  removeFromPool,
  restoreToPool,
  splitPoolKey,
  isPoolName,
  SESSION_POOL,
  RESERVED_POOLS,
} from './lib/pools.js'
import { createHealthEngine, normalizeEngineState } from './lib/engine.js'
import { createContract, buildManifest, PROTOCOL, normalizeRoute } from './lib/contract.js'
import {
  touchConsumers,
  normalizeConsumers,
  summarizeConsumers,
  CONSUMER_TTL_MS,
} from './lib/consumers.js'
import { createForwarder, generateKey, maskKey, writeOpenAIResponse } from './lib/forwarder.js'

const PLUGIN_VERSION = '0.3.4'
const PROTOCOL_BASE = '/api/model-health/v1'

// [@ 2026-11-07T14:05:00+08:00 | 探测流量必须逃出failover,否则健康结论记在别人头上 | 修复 | index.js#L8-L14 | 关联:failover.js#L1755]
// 健康探测要证明的是「provider/model 这一对能不能干活」。failover 的 stream guard 在失败时
// 会换模型重试，于是探测 A 失败、重试到 B 成功，结论却被记在 A 头上 ——
// 实测一轮全量探测换来 309 次 stream-retry，健康库里出现「provider-x 的模型报 provider-x 频率超限」
// 这种错位归因，坏模型被记成 ok 之后又躺回外部应用池里。
// 标记用 Symbol.for：两侧共用同名 Symbol，且 symbol 键不进 JSON/枚举，
// 不会像自定义 purpose 那样撞上宿主的请求校验。
const PROBE_FLAG = Symbol.for('dsh.model-health.probe-request')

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
// [@ 2026-10-29T01:14:00+08:00 | inject加sessions,按会话判定外部应用工作区 | 修复 | index.js#L23]
// sessions 由 session-controller 用 rootCtx.reflect.provide("sessions", ...) 提供（宿主核心服务）。
// 不声明就拿不到：cordis 的 ctx.get 受 fiber 的 inject 隔离限制，实测返回 undefined。
// 用途只有一个：/pet-scope 按 session.header.cwd 判定「这个会话是不是外部应用工作区的」。
export const inject = ['llm', 'webServer', 'sessions']

const DEFAULTS = {
  autoTestOnSession: true,
  throttleMinutes: 10,
  // 服务端定时刷新：前端不打开面板就不会调 /auto，实测健康数据曾经陈旧 13.5 小时。
  // 0 = 关闭；默认 6 小时跑一次全量探测（每个模型 1 token）。
  autoRefreshHours: 6,
  timeoutMs: 8000,
  maxTokens: 1,
  // [@ 2026-11-05T00:25:00+08:00 | 深度探测:只给已勾选的模型 | 项目 | index.js#L35-L45 | 关联:index.js#L358-L375]
  // 上面那套 ping（1 token / 8 秒）只能证明"能连上"。真机 2026-11-04 抓到的反差：
  // 勾选给外部应用的三个模型 ping 都 1.5~2.1 秒通，实际请求却 20~28 秒全超时——
  // 因为真实请求要带长上下文（现场+记忆+工具说明）并生成几百 token，这两件事不是一个量级。
  // 所以对「已勾选」的那几个再跑一遍重探测：长上下文 + 32 token，超时放宽到 30 秒。
  // 只测已勾选的（通常 3~5 个），不测全部 123 个，成本可控。
  deepTimeoutMs: 30000,
  deepMaxTokens: 32,
  concurrency: 4,
  filterCatalog: true,
  autoConfigure: true,
  // ---- generic pools / ranking / integrations (0.2.0) ----
  // A pool is a named, user-curated set of provider/model keys. Automatic
  // switching never leaves the pool a session is bound to.
  pool: {
    // Pool used by sessions that are not otherwise bound. An empty pool means
    // "no restriction" here, so a fresh install behaves exactly like before.
    defaultPool: 'session',
    // 'prefer' = try the current model's strength band first, fall back when
    // nothing comparable is healthy. 'off' = ignore strength when switching.
    tierLock: 'prefer',
    rules: [],
    // [{ pool, file }] — read `workspace` from that JSON file and bind the pool
    // to that directory. Keeps third-party product names out of this plugin.
    workspaceBindings: [],
  },
  ranking: {
    enabled: true,
    // Free models are useful, but they are not a safe automatic replacement for
    // a paid flagship. They stay selectable, just never in the top two tiers.
    freeNeverStrong: true,
    useForAutoPick: true,
    useForBridge: true,
    // Per-provider hints, e.g. { "my-gateway": { free: true, tierMax: "good" } }
    providers: {},
    // Extra regex (source string) matching provider ids that should be treated as free.
    freeProviderPattern: '',
    // Manual tiers always win, e.g. { "provider/model": { tier: "strong" } }
    overrides: {},
  },
  // OpenAI-compatible side bridge. Other plugins / local services point their
  // baseURL here to inherit health-checked failover.
  bridge: {
    enabled: true,
    // When set, callers must send `Authorization: Bearer <token>`.
    // Leave empty for the default "loopback only, no token" mode.
    token: '',
    // Optional credentials ref resolved through ctx.credentials (takes precedence over token).
    tokenRef: '',
    // Restrict bridge candidates to one pool (empty = all healthy models).
    pool: '',
  },
  // Per-provider probing overrides, keyed by provider id:
  //   { "<id>": { concurrency, gapMs, timeoutMs, include, exclude,
  //               throttleRetries, throttleBackoffMs, deepProbe } }
  // Needed for slow / serial-only gateways without hardcoding vendor names.
  //   include / exclude      model-id regexes applied before probing
  //   concurrency            lanes for this provider (1 = strict serial)
  //   gapMs                  delay before each probe (default 60)
  //   timeoutMs              per-probe timeout (falls back to settings.timeoutMs)
  //   throttleRetries        extra attempts when a probe is rate-limited
  //   throttleBackoffMs      wait between those attempts (default 12000)
  providers: {},
  // Show the last automatic switch inside the conversation.
  switchNotice: { enabled: true, history: 30 },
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
const TRANSIENT = [/\b429\b/, /rate.?limit/i, /soft_rate/i, /quota/i, /too many requests/i, /额度/i, /限流/, /操作过于频繁/i, /请稍后重试/i, /正在处理中/i]

// [@ 2026-10-23T13:55:00+08:00 | 健康检测INFRA误判,unknown状态,自动禁用毒化 | 修复 | index.js#L46-L70]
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

// [@ 2026-11-29T22:15:00+08:00 | 通道级失败被记成模型硬故障,选择器塌到1~2个 | 修复 | index.js#L86-L112]
// 事故（2026-11-29 21:42 快照）：provider-x 396 + provider-x 38 + provider-x 10 + provider-x 7
// 在同一轮里全部得到 "Connection error."，延迟只有 5~201ms —— 到 provider-x 的真实往返是 1.8s，
// 5ms 只可能是请求根本没出去。11 分钟后同一批模型返回的是真实的 402/403/404。
// 旧逻辑把它当模型硬故障：classify → error → applyHealth 写进 disabled 并落盘，
// 只有下次 ok 才会解除 ⇒ 一次通道抖动就把选择器从 29 个塌到 1 个，而且重启也回不来。
// 判据：请求没有完成一次真实往返（连接被掐断，或 SDK 把 AbortError 包成 "Connection error."）
// 属于「我测不了」，归 unknown —— 它既不关开关，也不覆盖上一轮已确证的 ok（applyHealth 的 keepPrev）。
const CHANNEL_FAILURE =
  /connection error|fetch failed|network ?error|socket hang up|other side closed|premature close|terminated|econnreset|econnrefused|econnaborted|etimedout|eai_again|enotfound|und_err|operation was aborted/i

export function isChannelFailure(message) {
  return CHANNEL_FAILURE.test(String(message ?? ''))
}

// 超时是「这次没等到」，不是「这个模型坏了」：既不能当判决，也不该抹掉统计。
export const TIMEOUT_TEXT = /超过\s*\d+\s*(?:ms|毫秒|秒)|timed? ?out|timeout|aborted due to timeout|没有响应/i

export function isTimeoutText(message) {
  return TIMEOUT_TEXT.test(String(message ?? ''))
}

export function classify(message) {
  const text = String(message ?? '')
  // 基础设施错误优先：它不是模型的问题，别把账记到模型头上
  if (isInfraError(text)) return 'unknown'
  // 通道级失败同样不是模型的判决（见上面的注释）
  if (isChannelFailure(text)) return 'unknown'
  if (DEFINITIVE.some((re) => re.test(text))) return 'invalid'
  if (TRANSIENT.some((re) => re.test(text))) return 'throttled'
  return 'error'
}

// [@ 2026-11-29T22:25:00+08:00 | 目录快照过旧/清单不含自定义模型,24个ok被误藏 | 修复 | index.js#L454-L486]
// 「厂商目录里有这个 id」曾经是选择器的第二道闸门。实测它误杀了两类模型：
//   · 用户自建模型（provider-x 的 custom_model_*）——厂商 /models 清单本来就不会列出；
//   · 目录快照过旧（modlens-* 的 at 停在 11-06），下架判断早已失效。
// 判据改成三条任一成立即放行：目录没有/为空、目录超过 24 小时未刷新、
// 或者该模型有一条比目录更新的 ok 记录（ping 成功本身就是「它此刻存在」的证据）。
export const CATALOG_TRUST_TTL_MS = 24 * 60 * 60 * 1000

export function catalogAllows(entry, modelId, health, now = Date.now()) {
  if (!entry || !entry.at || !Array.isArray(entry.models)) return true
  // [@ 2026-11-17T23:38:00+08:00 | 空目录按未知处理,别抹掉整家厂商 | 修复 | index.js#L432-L438]
  // 拉回来的清单是空数组 = 这一次没拿到（接口报错/超时/没返回模型），不是「厂商下架了全部模型」。
  // 按「不拦」处理，否则一次失败的拉取会把该厂商所有可用模型从选择器和外部应用池里一起抹掉。
  if (entry.models.length === 0) return true
  if (now - Number(entry.at) > CATALOG_TRUST_TTL_MS) return true
  if (entry.models.some((model) => (typeof model === 'string' ? model : model?.id) === modelId)) return true
  return Boolean(health?.state === 'ok' && Number(health.checkedAt) > Number(entry.at))
}

// [@ 2026-11-29T22:55:00+08:00 | 健康记录写入只有一处,开关位与结论不许各写各的 | 修复 | index.js#L715-L770]
// 全量探测走 applyHealth（写健康记录 + 维护 disabled），池探测原先直接 p.models[id] = health。
// 后果：池里模型先失败被全量探测关掉、随后池探测测通了，健康记录变成 ok 但 disabled 位还在，
// 于是「面板说可用 / 选择器里没有」两边打架。现在两条链路都调这个函数，口径只有一处。
export function writeHealth(p, modelId, health) {
  p.models ??= {}
  p.disabled ??= []
  p.manual ??= []
  const prev = p.models[modelId]
  // unknown（探测本身没跑起来 / 通道级失败）不能覆盖已经确证的结果，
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
  return keepPrev
}

const API_BASE = '/api/model-health'

// 绑定策略：给轻量适配层（dsh-go 原生插件）用的两种进路，语义完全一致。
//   sidecar   = 本包注册的 HTTP 路由（/api/model-health*），适配层做真实 HTTP 调用
//   inprocess = 走 cordis service（ctx.get("modelHealth")），适配层直接拿契约对象
// 注意：cordis 的 ctx.get 受 fiber inject 隔离，跨插件取 service 必须声明
// inject: ["modelHealth"]；取不到时适配层必须报「不可用」，不能静默降级。
const BINDING_MODES = Object.freeze(['sidecar', 'inprocess'])

function bindingInfo() {
  return Object.freeze({
    name: 'model-health',
    package: 'dsh-model-health',
    version: PLUGIN_VERSION,
    apiBase: API_BASE,
    protocolBase: PROTOCOL_BASE,
    modes: BINDING_MODES,
    // 适配层会逐个探测这些只读端点，确认侧桥真的挂上了
    healthEndpoints: Object.freeze(['/v1/status', '/v1/manifest', '/failover', '/state']),
  })
}

export function apply(ctx, entryConfig = {}) {
  const settings = { ...DEFAULTS, ...(entryConfig ?? {}) }
  const statePath = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-health', 'state.json')
  const markerPath = join(dirname(statePath), 'activation.json')
  const activatedAt = Date.now()

  ;(() => {
    const claim = { plugin: 'dsh-model-health', activatedAt, pid: process.pid, version: PLUGIN_VERSION }
    mkdir(dirname(statePath), { recursive: true })
      .then(() => writeFile(markerPath, JSON.stringify(claim, null, 2), { mode: 0o600 }))
      .catch(() => {})
  })()

  // speeds: 外部应用实测回写的耗时，key = "provider/model"。与 providers[].models 分开存，
  // 因为它是"跑过一轮真活"的证据，不是探测结论——两者混在一起会互相覆盖。
  let state = {
    version: 3,
    lastRunAt: 0,
    providers: {},
    speeds: {},
    // Named pools. `session` is the one built-in default (“all available models”);
    // every other pool is user data.
    pools: normalizePools({}),
    // 观察名单：确证失败、最近没测通的模型（只用于解释，不再从池里删模型）
    watch: [],
    // sessionId -> pool name (explicit) and cwd-prefix rules (configurable).
    bindings: {},
    poolRules: [],
    // User-supplied strength overrides (persisted; config-level overrides win first).
    ranking: { overrides: {} },
  }
  state.catalogs ??= {}
  let loaded = null
  // True once ensureLoaded() has replaced the initial empty state with the file.
  // Before that, visibility checks stay permissive instead of hiding the catalog.
  let stateLoaded = false
  // Unified health engine (lib/engine.js); assigned right after persistence is set up.
  let engine = null
  let running = null
  const progress = { active: false, total: 0, done: 0, providerId: null, startedAt: 0 }
  // 复测（probePetPool）是独立于全量探测的链路，必须用独立进度对象，避免交叉累加
  // （历史事故：两条链路共写 progress，面板出现 done=8/7）。
  const poolProgress = { active: false, total: 0, done: 0, current: undefined, startedAt: 0, phase: 'idle' }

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
    const previous = hit ?? state.catalogs?.[providerId]
    // 空目录按未知处理：一次失败的拉取（返回 []）不能把上一份非空目录抹掉，
    // 否则该厂商所有模型都会被判成 offline 并从选择器消失。
    if (Array.isArray(models) && models.length === 0 && Array.isArray(previous?.models) && previous.models.length > 0) {
      const kept = { ...previous, at: Date.now() }
      catalogCache.set(providerId, kept)
      state.catalogs ??= {}
      state.catalogs[providerId] = kept
      return kept.models
    }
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

  // [@ 2026-10-22T02:55:00+08:00 | failover接入,agent/request-error,自动换模型 | 项目 | index.js#L114-L131 | 关联:failover.js#L1-L480]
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
      // 会话 → 池：外部应用工作区只是其中一个特例，其余由 pool.rules / state.bindings 决定
      poolOf: (agent) => poolForSession(agent),
      // 派发可用性必须与 HTTP/v1/contract/面板同一事实（engine.decide）：
      // 新鲜实测成功 + 厂商在场 + 全局闸门 + 目录 + 深度闸门 + 池内本地闸门。
      healthy: (providerId, modelId, options) => {
        if (!stateLoaded || !engine) return undefined
        const poolName = typeof options?.poolName === 'string' && options.poolName ? options.poolName : SESSION_POOL
        return engine.inspect(providerId, modelId, { poolName }).usable === true
      },
      // 强弱档位：切换时优先同档（±1），避免旗舰挂掉后被换成免费小模型
      rankOf: (providerId, modelId) => rankOf(providerId, modelId),
      // 切换/池拦截 → 会话内提示 + 事件，供其它插件订阅
      onSwitch: (entry) => noteSwitch(entry),
    })
  } catch (error) {
    // failover 初始化失败不允许拖垮健康检测本身
    ctx.logger?.warn?.('model-health: failover 初始化失败 ' + String(error?.message ?? error))
  }

  // [@ 2026-10-22T18:25:00+08:00 | max-tokens自动续写,问题B方案a,每条链限2次 | 项目 | index.js#L138-L156 | 关联:auto-continue.js#L1-L240]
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
      // 判断「这次换模型是降级还是升级」需要窗口与强弱档位（纯本地知识，不发网络请求）。
      // failover 已经维护这张表（目录窗口 + 从故障文案学到的真实窗口 + lib/rank.js 档位）。
      modelInfoOf: (providerId, modelId) => failover?.infoOf?.(providerId, modelId),
    })
  } catch (error) {
    // 自动续写失败不允许拖垮健康检测与 failover
    ctx.logger?.warn?.('model-health: auto-continue 初始化失败 ' + String(error?.message ?? error))
  }

  // ---- 功能开关（持久化在 state.prefs）--------------------------------------------
  // 用户 2026-12-08：「功能要可开启可关闭」。
  // 这些开关只改本插件的运行时行为，**绝不**调用 settings.update ——
  // 那会热重载插件图，把正在跑的会话/子代理上下文打断（AGENTS §10/§12）。
  // 落盘走 state.prefs（与 state.json 一起走 saveState 的串行队列）。
  const PREF_DEFAULTS = { failover: true, autoContinue: true, healthScan: true }
  const prefCache = { ...PREF_DEFAULTS }
  function prefsOf() {
    const out = { ...PREF_DEFAULTS }
    const raw = state?.prefs
    if (raw && typeof raw === 'object') {
      for (const key of Object.keys(PREF_DEFAULTS)) {
        if (typeof raw[key] === 'boolean') out[key] = raw[key]
      }
    }
    return out
  }
  function applyPrefs(next, options = {}) {
    Object.assign(prefCache, prefsOf(), next && typeof next === 'object' ? next : {})
    for (const key of Object.keys(prefCache)) {
      if (typeof prefCache[key] !== 'boolean') prefCache[key] = PREF_DEFAULTS[key] ?? true
    }
    try {
      failover?.update({ enabled: prefCache.failover !== false })
    } catch (error) {
      ctx.logger?.warn?.('model-health: 应用自动切换开关失败 ' + String(error?.message ?? error))
    }
    try {
      autoContinue?.update({ enabled: prefCache.autoContinue !== false })
    } catch (error) {
      ctx.logger?.warn?.('model-health: 应用自动续写开关失败 ' + String(error?.message ?? error))
    }
    if (options.persist === true) {
      state.prefs = { ...prefCache }
      void saveState().catch(() => {})
    }
    return { ...prefCache }
  }
  // state 在 ensureLoaded 里会被整体替换，所以开关必须等加载完再应用一次。
  void ensureLoaded()
    .then(() => applyPrefs(prefsOf()))
    .catch(() => {})

  // [@ 2026-11-29T22:45:00+08:00 | 通道级失败被落盘成error+disabled,重启也回不来 | 修复 | index.js#L265-L300]
  // 2026-11-29 21:42 那一轮把整批 "Connection error." 写成 error 并 disable 落盘。
  // 修好归类只影响「下一轮」，已经写坏的历史记录不会自己变好（有的厂商目录拉不到，永远等不到下一轮）。
  // 这里在加载时把「error 但文案是通道级失败」的记录改判 unknown，并按 unknown 口径恢复开关位。
  // 只动非 manual 的：manual 是用户亲手点的，任何时候都不许替用户改。
  function repairChannelPoisoning() {
    let repaired = 0
    for (const [providerId, p] of Object.entries(state.providers ?? {})) {
      let here = 0
      for (const [modelId, health] of Object.entries(p?.models ?? {})) {
        if (health?.state !== 'error' || !isChannelFailure(health.message)) continue
        p.models[modelId] = {
          ...health,
          state: 'unknown',
          message: String(health.message ?? '').slice(0, 200),
          repairedAt: Date.now(),
          repairedFrom: 'error',
        }
        if (!(p.manual ?? []).includes(modelId) && Array.isArray(p.disabled)) {
          const at = p.disabled.indexOf(modelId)
          if (at >= 0) p.disabled.splice(at, 1)
        }
        const gate = p.gates?.[modelId]
        if (gate && !(p.manual ?? []).includes(modelId)) {
          gate.auto = false
          gate.autoReason = ''
          gate.autoAt = 0
        }
        here += 1
      }
      if (here > 0) ctx.logger?.info?.(`model-health: 通道级失败改判 unknown ${providerId} ×${here}`)
      repaired += here
    }
    if (repaired > 0) {
      ctx.logger?.warn?.(`model-health: 修正 ${repaired} 条被误判为 error 的通道级失败记录（已按 unknown 处理）`)
      void saveState().catch(() => {})
    }
    return repaired
  }

  async function ensureLoaded() {
    loaded ??= (async () => {
      try {
        const parsed = JSON.parse(await readFile(statePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && parsed.providers) state = parsed
      } catch {
        // 首次运行或状态文件损坏：保持空状态
      }
      // 0.3.2 migration: the legacy `pet` pool (and its pre-0.2 alias) is gone.
      // It was a subset of “all available models”, so dropping it makes nothing
      // unreachable. Mark the file dirty so the stale copy is removed from disk too.
      const hadLegacyPet = Boolean(state.pet) || Boolean(state.pools?.pet)
      // Migrate legacy state (single `pet` pool, no `pools` table) in place.
      state.pools = normalizePools(state)
      // 0.3.3 migration: the default pool shipped with autoMode/enforce = true,
      // and /pet-scope reports `forced = autoMode || enforce`. Effect: every
      // unbound session was treated as "managed by a pool", so the Auto switch
      // in the composer was rendered *disabled* while /auto-mode (which only
      // knows the per-session map) still answered "off" — the control showed
      // 已关闭 and could not be turned on. It also locked the host model picker.
      // The default pool is a preference pool, so reset those two flags once.
      // One-time: from here on the switches are the user's to set, and we never
      // override an explicit choice again.
      const POOL_FLAGS_VERSION = 4
      if ((Number(state.poolFlagsVersion) || 0) < POOL_FLAGS_VERSION) {
        const anchor = state.pools?.[SESSION_POOL]
        if (anchor) {
          anchor.autoMode = false
          anchor.enforce = false
        }
        state.poolFlagsVersion = POOL_FLAGS_VERSION
        void saveState().catch(() => {})
      }
      if (!state.bindings || typeof state.bindings !== 'object' || Array.isArray(state.bindings)) state.bindings = {}
      if (!Array.isArray(state.poolRules)) state.poolRules = []
      if (!state.ranking || typeof state.ranking !== 'object') state.ranking = { overrides: {} }
      if (!state.ranking.overrides || typeof state.ranking.overrides !== 'object') state.ranking.overrides = {}
      if (!state.speeds || typeof state.speeds !== 'object') state.speeds = {}
      if (!state.catalogs || typeof state.catalogs !== 'object') state.catalogs = {}
      // 接入方登记表：谁在用本插件（插件 / 应用 / 侧桥）。过期条目在加载时就清掉，
      // 免得 state.json 越攒越大。
      state.consumers = normalizeConsumers(state.consumers, { now: Date.now() })
      // `pet` was the pre-0.2 single pool. It no longer exists (the default pool
      // took over), so drop the stale copy instead of keeping two sources of truth.
      delete state.pet
      if (!Array.isArray(state.watch)) state.watch = []
      state.version = 3
      if (hadLegacyPet) void saveState().catch(() => {})
      // 修掉历史误判（必须在 visible/广播之前，否则这一轮仍按 error 隐藏）
      repairChannelPoisoning()
      // 引擎状态（gates + memberStates）是所有对外口径的唯一事实来源：
      // 在任何人读可见性之前先把旧的 disabled/manual 数组迁移成 gates。
      normalizeEngineState(state, Date.now())
      stateLoaded = true
      // [@ 2026-10-23T22:30:00+08:00 | ensureLoaded不广播目录变更,选择器保留旧快照 | 修复 | index.js#L172-L182]
      // 状态加载前 visible() 对所有模型返回 true（p=undefined → return true），
      // 选择器在 ensureLoaded 完成前已经缓存了这份"全可见"目录。
      // 加载完成后 visible() 会按健康状态过滤，但如果不广播 adapters-updated，
      // 选择器永远不会刷新——用户看到的就是"检测不过的模型还在选择器里"。
      notifyCatalogChanged()
    })()
    return loaded
  }

  // 并发写盘必须串行 + 唯一临时名：原来的固定 `${pid}.tmp` 会在两个 saveState
  // 同时进行时互相 rename 掉，后到的那个直接 ENOENT（实测表现：面板里点「绑定池」报 500）。
  let saveSeq = 0
  let saveChain = Promise.resolve()
  async function writeStateSnapshot(snapshot) {
    await mkdir(dirname(statePath), { recursive: true })
    const tmp = `${statePath}.${process.pid}.${(saveSeq += 1)}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(snapshot, null, 2), { mode: 0o600 })
      await rename(tmp, statePath)
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {}
      throw error
    }
  }
  function enqueueSave(task) {
    saveChain = saveChain.then(task, task)
    return saveChain
  }
  function saveState() {
    return enqueueSave(() => writeStateSnapshot(state))
  }

  // ---- unified health engine (lib/engine.js) ---------------------------------
  // One conservative source of truth for probe evidence, manual preferences,
  // automatic pauses and named-pool membership. The host adapter supplies the
  // probes, the serialized persistence and truthful provider facts.
  const PROVIDER_HOST_FIELDS = ['lastRunAt', 'error', 'configuredAt', 'configuredCount', 'discoveredAt', 'discoveredCount', 'dropped']

  // Truthful provider facts: a registered adapter means the route is present; a
  // declared-but-dormant configurable provider is known but not present. The
  // host exposes no provider-level disable flag, so a registered route is not
  // disabled unless an adapter explicitly reports it. Anything else is unknown
  // and the engine fails closed (`provider-unknown`).
  function hostProviderFacts(providerId) {
    let registered = []
    let declared = []
    try {
      registered = ctx.llm.listProviders()
    } catch {
      registered = []
    }
    try {
      declared = typeof ctx.llm.listConfigurableProviders === 'function' ? ctx.llm.listConfigurableProviders() : []
    } catch {
      declared = []
    }
    const live = (Array.isArray(registered) ? registered : []).find((item) => item && item.id === providerId)
    const known = Boolean(live) || (Array.isArray(declared) && declared.some((entry) => entry && entry.provider === providerId))
    if (!known) return { known: false, present: false, disabled: false }
    if (!live) return { known: true, present: false, disabled: false }
    const disabled = live.disabled === true || live.enabled === false
    return { known: true, present: true, disabled }
  }

  function mergeEngineDraft(draft) {
    const live = state
    const providers = {}
    for (const [providerId, draftProvider] of Object.entries(draft.providers ?? {})) {
      const liveProvider = live.providers?.[providerId] ?? {}
      const merged = { ...draftProvider }
      // Host metadata is not owned by the engine: keep the newest live copy.
      for (const key of PROVIDER_HOST_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(liveProvider, key)) merged[key] = liveProvider[key]
      }
      // Deep-probe records are written by the host between engine transactions;
      // keep live-only entries instead of dropping a concurrent write. Draft
      // values win because engine.freshProbe writes them inside its transaction.
      const deep = { ...(draftProvider.deep ?? {}) }
      for (const [modelId, value] of Object.entries(liveProvider.deep ?? {})) {
        if (!(modelId in deep)) deep[modelId] = value
      }
      if (Object.keys(deep).length > 0) merged.deep = deep
      providers[providerId] = merged
    }
    for (const [providerId, liveProvider] of Object.entries(live.providers ?? {})) {
      if (!providers[providerId]) providers[providerId] = liveProvider
    }
    return { ...live, providers, pools: draft.pools ?? live.pools }
  }

  // Host-side invariant at the persistence boundary: every gate entry must carry
  // an explicit boolean `disabled` (true iff manual/auto) and a matching `by`.
  // The engine's pause() spreads a gate object whose `disabled` is false over
  // `{ disabled: true }`, which a later normalize would drop as "not paused";
  // repairing the draft here keeps manual pauses durable without touching the
  // engine module.
  // 任何不可用的实测结论（error / invalid / throttled / timeout）都自动关闭该模型，
  // 与用户口径一致：不可用就不能显示成「开启」。manual 暂停优先、永不被自动覆盖；
  // 下一次实测 ok 时引擎会清掉自动闸门。unknown（探测本身没跑起来）不算结论，不动开关。
  const AUTO_PAUSE_STATES = new Set(['error', 'invalid', 'throttled', 'timeout'])
  function autoPauseFailed(draft) {
    const now = Date.now()
    const reasonOf = (health, state) =>
      String(health?.message ?? '').slice(0, 80) ||
      (state === 'invalid' ? '模型无效' : state === 'throttled' ? '暂时限流' : state === 'timeout' ? '实测超时' : '实测失败')
    for (const provider of Object.values(draft.providers ?? {})) {
      if (!provider || typeof provider !== 'object') continue
      for (const [modelId, health] of Object.entries(provider.models ?? {})) {
        const state = health?.state
        if (!AUTO_PAUSE_STATES.has(state)) continue
        provider.gates ??= {}
        const raw = provider.gates[modelId]
        const gate = raw && typeof raw === 'object' ? raw : {}
        const manual = gate.manual === true || (gate.manual === undefined && gate.by === 'manual')
        if (manual) continue
        if (gate.auto !== true) {
          gate.auto = true
          gate.autoAt = Number(health?.checkedAt) || now
        }
        gate.autoReason = reasonOf(health, state)
        provider.gates[modelId] = gate
      }
    }
    for (const pool of Object.values(draft.pools ?? {})) {
      if (!pool || typeof pool !== 'object' || pool.name === SESSION_POOL || !Array.isArray(pool.models)) continue
      for (const key of pool.models) {
        const parts = splitPoolKey(key)
        if (!parts) continue
        const health = draft.providers?.[parts.providerId]?.models?.[parts.modelId]
        const state = health?.state
        if (!AUTO_PAUSE_STATES.has(state)) continue
        pool.memberStates ??= {}
        const raw = pool.memberStates[key]
        const entry = raw && typeof raw === 'object' ? raw : {}
        const manual = entry.manual === true || (entry.manual === undefined && entry.by === 'manual')
        if (manual) continue
        if (entry.auto !== true) {
          entry.auto = true
          entry.autoAt = Number(health?.checkedAt) || now
        }
        entry.autoReason = reasonOf(health, state)
        entry.disabled = true
        entry.manual = false
        entry.by = 'auto'
        pool.memberStates[key] = entry
      }
    }
  }

  function repairDraftGates(draft) {
    autoPauseFailed(draft)
    const gateOfRaw = (raw) => {
      const manual = raw.manual === true || (raw.manual === undefined && raw.by === 'manual')
      const auto = raw.auto === true || (raw.auto === undefined && raw.by === 'auto')
      const manualOn = raw.manualOn === true
      return { manual, auto, manualOn }
    }
    for (const provider of Object.values(draft.providers ?? {})) {
      if (!provider || typeof provider !== 'object') continue
      if (provider.gates && typeof provider.gates === 'object') {
        for (const [modelId, raw] of Object.entries(provider.gates)) {
          if (!raw || typeof raw !== 'object') {
            delete provider.gates[modelId]
            continue
          }
          const { manual, auto, manualOn } = gateOfRaw(raw)
          if (!manual && !auto && !manualOn) {
            delete provider.gates[modelId]
            continue
          }
          raw.manual = manual
          raw.auto = auto
          raw.manualOn = manualOn
          raw.disabled = manual || auto
          raw.by = manual ? 'manual' : auto ? 'auto' : ''
        }
        const disabled = []
        const manual = []
        for (const [modelId, raw] of Object.entries(provider.gates)) {
          if (raw.manual || raw.auto) disabled.push(modelId)
          if (raw.manual || raw.manualOn) manual.push(modelId)
        }
        provider.disabled = disabled
        provider.manual = manual
      }
    }
    for (const pool of Object.values(draft.pools ?? {})) {
      if (!pool || typeof pool !== 'object' || !pool.memberStates || typeof pool.memberStates !== 'object') continue
      for (const [key, raw] of Object.entries(pool.memberStates)) {
        if (!raw || typeof raw !== 'object') {
          delete pool.memberStates[key]
          continue
        }
        const { manual, auto } = gateOfRaw(raw)
        if (!manual && !auto) {
          delete pool.memberStates[key]
          continue
        }
        raw.disabled = true
        raw.manual = manual
        raw.auto = auto
        raw.by = manual ? 'manual' : 'auto'
      }
    }
  }

  async function persistEngineDraft(draft) {
    repairDraftGates(draft)
    await enqueueSave(async () => {
      const merged = mergeEngineDraft(draft)
      await writeStateSnapshot(merged)
      // Commit in place: other code holds references into the live state object
      // (bridge config, watchers) and keeps writing host-owned keys concurrently.
      state.providers = merged.providers
      state.pools = merged.pools
    })
  }

  engine = createHealthEngine({
    getState: () => state,
    // The draft is committed inside persistEngineDraft after the write succeeds,
    // so the engine's post-persist setState is a no-op.
    setState: () => {},
    persist: persistEngineDraft,
    probe: (providerId, modelId) => probeModel(providerId, modelId),
    probeDeep: (providerId, modelId) => probeModelDeep(providerId, modelId),
    rankOf: (providerId, modelId) => rankOf(providerId, modelId),
    providerFacts: hostProviderFacts,
  })

  // ---- consumer registry (who is attached) -------------------------------------------
  // 接入方登记：显式 attach()、任何一个自报身份的 HTTP 请求、以及所有侧桥调用。
  // 落盘用 30s 合并：请求可能每秒来一次，而 state.json 有几百 KB，逐次写盘不值。
  // 读接口（/v1/consumers、面板）读的是内存，所以延迟只影响「重启后回看历史」。
  const CONSUMER_FLUSH_MS = 30_000
  let consumerTimer = null
  function flushConsumersSoon() {
    if (consumerTimer) return
    consumerTimer = setTimeout(() => {
      consumerTimer = null
      saveState().catch(() => {})
    }, CONSUMER_FLUSH_MS)
    consumerTimer.unref?.()
  }
  function touchConsumer(input) {
    const out = touchConsumers(state.consumers ?? [], input, { now: Date.now(), ttlMs: CONSUMER_TTL_MS })
    if (!out.changed) return out.entry
    state.consumers = out.list
    flushConsumersSoon()
    return out.entry
  }
  function consumersView() {
    const list = state.consumers ?? []
    return { consumers: list, summary: summarizeConsumers(list, { now: Date.now() }) }
  }
  /** `x-mh-client: name` (recommended) or `?client=name`; empty means "anonymous". */
  function clientIdOf(req, url) {
    const header = req?.headers?.['x-mh-client'] ?? req?.headers?.['x-client-id']
    const value = Array.isArray(header) ? header[0] : header
    return String(value || url?.searchParams?.get('client') || '').trim()
  }
  function touchHttp(req, url, channel, action) {
    const id = clientIdOf(req, url)
    const userAgent = String(req?.headers?.['user-agent'] ?? '').slice(0, 80)
    return touchConsumer({
      id: id || 'anonymous-http',
      kind: id ? 'app' : 'unknown',
      channel,
      // 匿名流量不编造身份，只留 UA，方便用户认出「这是个没报名字的客户端」
      label: id ? '' : userAgent,
      action,
    })
  }

  // 节流时钟：成功跑完（lastRunAt）与「试过但失败」（lastAttemptAt）都算数。
  // 只看 lastRunAt 会让一次失败后的重试不受任何节流约束（见 runProbeExclusive 的注释）。
  function lastProbeClock() {
    return Math.max(Number(state.lastRunAt) || 0, Number(state.lastAttemptAt) || 0)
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
      // manual/disabled 里的模型可能没有健康记录（刚被手动开启），必须一起算进来。
      const ids = new Set([
        ...Object.keys(record?.models ?? {}),
        ...(Array.isArray(record?.manual) ? record.manual : []),
        ...(Array.isArray(record?.disabled) ? record.disabled : []),
      ])
      const visibleIds = [...ids].filter((id) => visible(providerId, id)).sort()
      parts.push(providerId + ':' + visibleIds.join(','))
    }
    return parts.sort().join('|')
  }
  // 该事件会让宿主对所有会话重算模型目录；实测高频触发会造成大量分配。
  // 这里做 15s 合并：可见集合变了也只发一次（尾部补发，不会丢变化）。
  // 用户主动开关/改池子时传 { immediate: true }：这是明确的一次操作，必须立刻生效。
  let lastEmitAt = 0
  let emitTimer = null
  function notifyCatalogChanged(options = {}) {
    try {
      const next = visibleFingerprint()
      if (next === lastCatalogFingerprint) return
      const now = Date.now()
      const wait = options.immediate === true ? 0 : 15000 - (now - lastEmitAt)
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

  // 真实调用失败的证据回流：探测 ok ≠ 真调得通（provider-x provider_error、provider-x unapproved channel）。
  // [@ 2026-10-24T00:25:00+08:00 | 真调失败回流,ok但不可用,选择器残留 | 修复 | index.js#L233-L262]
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
    const run = async () => {
      if (!stateLoaded) await ensureLoaded()
      // The engine owns the two-strike runtime failure rule and the automatic
      // gates (provider-wide + named-pool member auto pause). Manual pauses are
      // preserved; a confirmed failure is evidence, never a membership delete.
      const outcome = await engine.runtimeFailure(route, String(text ?? '') || '真实调用连续失败')
      if (!outcome || outcome.recorded !== true) return
      const key = route.provider + '/' + route.model
      // [@ 2026-11-17T22:22:00+08:00 | 运行时判死立刻移出外部应用池,不等全量检测 | 项目 | index.js#L350-L380]
      // 观察名单只用于解释，不再删池成员；自动暂停由引擎写入 gates/memberStates。
      removeFromPetPool([key], '运行时连续失败')
      void probePetPool('runtime-failure').catch(() => {})
      invalidatePickerCache()
      notifyCatalogChanged()
      ctx.logger?.warn?.('model-health: ' + key + ' 真实调用连续 2 次不可用，已从选择器移除')
    }
    void run().catch((error) => {
      ctx.logger?.warn?.('model-health: reportRealFailure failed ' + String(error?.message ?? error))
    })
  }

  // 目录过滤：只有「新鲜严格实测成功且其余派发前提都满足」的模型进入选择器。
  // 这个函数是「选择器里有什么」的唯一判据，设置页的「已启用 N」也复用它，
  // 两处共用同一份引擎判决才能保证计数与输入框选项数一致。
  function visible(providerId, modelId) {
    if (!settings.filterCatalog) return true
    // 状态文件还没加载完：先不拦截（与旧实现 p 不存在时放行一致），避免启动瞬间选择器被清空。
    if (!stateLoaded || !engine) return true
    try {
      return engine.inspect(providerId, modelId, { poolName: SESSION_POOL }).usable === true
    } catch {
      return false
    }
  }

  // [@ 2026-11-17T21:50:00+08:00 | 外部应用池与健康检测同源同数 | 项目 | index.js#L401-L475]
  // 用户口径（2026-11-17）：「外部应用池的可用模型」必须等于「健康检测判为可用的模型」，数量一致。
  // 原来有三道额外过滤（visible / 在实时目录 / 深度探测未失败），128 个 ok 到池子里只剩 45 个：
  //   · 48 个是被十几天前的深度探测失败记录永久挡住的 —— 那条记录只在探测「已选模型」时才刷新，
  //     不选就永远是旧的，用户看不到任何解释；
  //   · 34 个是健康记录比厂商目录旧（模型确已下线）。
  // 现在改成：候选 = 全部 state==='ok'（与健康页同一个判据、同一个数），能不能真正调用降级为
  // usable 标记，由面板灰行 + 徽标提示，不再从池子里静默消失。
  function petKey(providerId, modelId) {
    return providerId + '/' + modelId
  }

  // [@ 2026-11-07T14:05:00+08:00 | 池候选必须命中实时目录 | 修复 | index.js#L370-L375 | 关联:failover.js#L735-L779]
  // 健康记录是**历史**：模型被厂商下线/改名后记录还在。实测 provider-x 目录早已是
  // sn-deepseek-v4-1-flash-1017，而旧记录 sn-deepseek-v4-1-flash 仍是 ok，
  // 于是它一直躺在外部应用池里；可 failover 的 pick() 只从目录里挑 → 池内一个都选不出来，
  // 整轮直接 exhausted。这里把「目录里没有」从候选里剔除，让 /pet 报的 available
  // 与 pick() 真正能选的集合一致。
  // 目录还没拉过（没有条目）时不拦：否则首次安装会把池子清空。
  // [@ 2026-11-29T22:25:00+08:00 | 目录快照过旧/清单不含自定义模型,24个ok被误藏 | 修复 | index.js#L454-L486]
  // 实测（2026-11-29 22:06）：53 个 ok 里有 24 个被这一层挡在选择器外面，包括
  // provider-x 的 custom_model_*（用户自建模型，厂商 /models 清单里本来就不会列）、
  // provider-x/Kimi-k2.6、provider-x 的若干 :free。它们的 ping 刚刚成功过，证明 id 此刻在上游存在。
  // 两条新规则：① 目录超过 24 小时没刷新 → 不再拿它当真理；
  //             ② 该模型的 ok 记录比目录快照更新 → 探测已经证明它存在，放行。
  function inLiveCatalog(providerId, modelId) {
    return catalogAllows(cachedCatalog(providerId), modelId, state.providers?.[providerId]?.models?.[modelId])
  }

  // 深度失败只在「记录新鲜」时算数：深度探测只跑已选模型，没被选中的模型记录永远是旧的；
  // 限流/额度/超时是瞬时状态（与 visible / 池剪枝的口径一致），不能当判决。
  const DEEP_FAIL_TTL_MS = 24 * 60 * 60 * 1000
  function deepBlocked(deep) {
    if (!deep || deep.ok !== false) return false
    // [@ 2026-11-29T22:20:00+08:00 | 深度探测通道失败不该判死模型 | 修复 | index.js#L460-L470]
    // 与 visible/applyHealth 同口径：throttled 是瞬时状态，unknown（通道失败/基础设施）连「它坏了」都算不上，
    // 两者都不能当判决用，否则一次抖动会把池子里的模型静默剔掉。
    const kind = classify(deep.message)
    if (kind === 'throttled' || kind === 'unknown') return false
    // 超时同样不是判决：深度探测 30 秒没等到首字，只能说明「这次慢」，不能把模型剔出池子 24 小时。
    if (isTimeoutText(deep.message)) return false
    const at = Number(deep.checkedAt) || 0
    return !at || Date.now() - at < DEEP_FAIL_TTL_MS
  }

  function petCandidates() {
    const out = []
    for (const provider of ctx.llm.listProviders()) {
      const record = state.providers?.[provider.id]
      const deepMap = record?.deep ?? {}
      for (const [modelId, health] of Object.entries(record?.models ?? {})) {
        // 与健康页「可用」同一个判据：state === 'ok' 且厂商目录里还在（visible 已包含这两条）
        if (health?.state !== 'ok') continue
        if (!visible(provider.id, modelId)) continue
        const deep = deepMap[modelId]
        const offline = !inLiveCatalog(provider.id, modelId)
        const deepFail = deepBlocked(deep)
        const key = petKey(provider.id, modelId)
        out.push({
          key,
          provider: provider.id,
          model: modelId,
          latencyMs: health.latencyMs ?? 0,
          // 轻探测的时间戳。以前不往外给，外部应用拿到的一组"可用模型"分不清是刚测的还是 3 小时前的
          checkedAt: health.checkedAt ?? 0,
          // 深度探测（长上下文 + 32 token）的耗时；null = 还没测过
          deepMs: deep?.ok ? Math.round(Number(deep.latencyMs) || 0) : null,
          // 外部应用把这模型真正跑通一轮的实测耗时（由 external-app 回写，见 /speed）
          realMs: Number(state.speeds?.[key]?.ms) > 0 ? Number(state.speeds[key].ms) : null,
          // 能不能真正被 failover 选中：厂商目录里还在（pick 只从目录挑）、且没有被新鲜的深度失败否掉
          usable: !offline && !deepFail,
          reason: offline ? 'offline' : deepFail ? 'deep' : '',
        })
      }
    }
    // 快的排前面：外部应用是低延迟场景，自动切换优先选响应快的
    // [@ 2026-11-05T00:36:00+08:00 | 排序改用真实能力,不再只看ping | 项目 | index.js#L393-L405 | 关联:index.js#L366-L392]
    // 原来只看 latencyMs——那是 ping 的往返时间，用它排序等于按"谁 echo 得快"挑"谁能干重活"。
    // 现在三层：外部应用实测耗时（最准）> 深度探测（长上下文）> ping（只当兜底）。
    const rank = (x) => {
      if (typeof x.realMs === 'number' && x.realMs > 0) return x.realMs
      if (typeof x.deepMs === 'number' && x.deepMs > 0) return x.deepMs
      return x.latencyMs || Number.MAX_SAFE_INTEGER
    }
    // 能真正调用的排前面；同为可调用时按速度排（外部应用是低延迟场景）
    out.sort((a, b) => Number(b.usable) - Number(a.usable) || rank(a) - rank(b))
    return out
  }

  // 运行时真正可用的池子：默认池里「开着的 ∩ 可调用」。
  function petPool() {
    return petCandidates().filter((item) => item.usable !== false && modelEnabled(item.provider, item.model))
  }

  // 面板与外部应用共用的池快照：候选、已选、运行时可用、每个已选模型的三态。
  // `selected` 现在是「默认池里开着的模型」= 全部可用模型（除非用户逐个关掉）。
  function petSnapshot() {
    const rows = petCandidates()
    const authority = engine.rows(SESSION_POOL)
    const selected = rows.filter((item) => modelEnabled(item.provider, item.model)).map((item) => item.key)
    const states = {}
    for (const key of selected) {
      const parts = splitPoolKey(key)
      if (!parts) continue
      const health = state.providers?.[parts.providerId]?.models?.[parts.modelId]
      states[key] = {
        status: petStatusOf(health),
        message: String(health?.message ?? '').slice(0, 120),
        checkedAt: health?.checkedAt ?? 0,
      }
    }
    return {
      candidates: rows,
      selected,
      available: petPool().map((item) => item.key),
      states,
      watching: petWatchList().map((item) => item.key),
      // Authoritative default-pool rows/counts (same source as /pools and the UI).
      rows: authority.rows,
      counts: authority.counts,
      // 保留字段：旧客户端只看这几个，形状不变就不会断
      pool: null,
    }
  }

  // ---- generic pool snapshot (used by /pools and /v1/pools) ----
  // Same candidate semantics as the pet pool (only probe-passed models, with
  // `usable` telling whether failover can really pick it), plus strength tier so
  // the UI can sort by capability instead of only by ping.
  function poolCandidates() {
    const index = rankIndex()
    return petCandidates().map((item) => {
      const rank = index.get(item.key)
      return {
        ...item,
        tier: rank?.tier ?? 'unknown',
        rank: rank?.rank ?? 0,
        score: rank?.score ?? null,
      }
    })
  }

  // The default pool is "every available model", so its editor is not a
  // membership list — it is the list of models with a per-model on/off switch.
  // Rows therefore include the models the user already turned off (otherwise
  // turning one off would delete the only place it could be turned back on),
  // and `enabled` is what the switch shows.
  function defaultPoolCandidates() {
    const index = rankIndex()
    const rows = poolCandidates().map((item) => ({ ...item, enabled: true, reason: item.reason ?? '' }))
    const seen = new Set(rows.map((item) => item.key))
    for (const provider of ctx.llm.listProviders()) {
      const record = state.providers?.[provider.id]
      // 只补回「用户手动关掉」的模型。自动因探测失败关掉的模型不该出现在这里：
      // 它们本来就不是「可用模型」，列出来只会让 46 个可用变成几百行灰的。
      for (const modelId of record?.manual ?? []) {
        if (!(record?.disabled ?? []).includes(modelId)) continue
        const key = petKey(provider.id, modelId)
        if (seen.has(key)) continue
        const health = record.models?.[modelId]
        const rank = index.get(key)
        rows.push({
          key,
          provider: provider.id,
          model: modelId,
          latencyMs: health?.latencyMs ?? 0,
          checkedAt: health?.checkedAt ?? 0,
          // 关掉不等于坏掉：健康仍是 ok，只是用户不让它参与。
          // 这里如实报可用性，否则「可用」筛选会把关掉的模型藏起来，用户再也打不开。
          usable: health?.state === 'ok',
          enabled: false,
          reason: 'off',
          tier: rank?.tier ?? 'unknown',
          rank: rank?.rank ?? 0,
          score: rank?.score ?? null,
        })
        seen.add(key)
      }
    }
    return rows
  }

  function poolList() {
    // The default pool has no membership list of its own: its size is the number
    // of models that are currently switched on. Reporting 0 there made the tab
    // look broken ("全部可用模型 0").
    return Object.values(pools()).map((pool) => {
      const view = poolViewOf(pool.name)
      const counts = engine.rows(pool.name).counts
      view.default = pool.name === SESSION_POOL
      view.reserved = RESERVED_POOLS.includes(pool.name)
      Object.assign(view, {
        memberCount: counts.memberCount,
        enabledCount: counts.enabledCount,
        availableCount: counts.availableCount,
        disabledCount: counts.disabledCount,
        autoDisabledCount: counts.autoDisabledCount,
        manualDisabledCount: counts.manualDisabledCount,
      })
      if (view.default) view.count = counts.enabledCount
      return view
    })
  }

  function poolViewOf(name) {
    return poolView(poolOf(name), {
      healthOf: (providerId, modelId) => state.providers?.[providerId]?.models?.[modelId],
      rankOf,
      usableOf: (providerId, modelId) => engine.inspect(providerId, modelId, { poolName: name }).usable === true,
    })
  }

  // Authoritative snapshot for every pool surface (HTTP /pools, /v1/pools,
  // contract setPool, panel). Rows are the retained roster (pauses included),
  // candidates are every known model for the explicit add list, counts are
  // derived from the same engine decision that dispatch uses.
  function poolSnapshot(name) {
    const pool = poolOf(name)
    const isDefault = pool.name === SESSION_POOL
    const authority = engine.rows(pool.name)
    const rows = authority.rows
    const candidates = authority.candidates
    const selected = isDefault ? rows.filter((row) => row.enabled === true).map((row) => row.key) : pool.models.slice()
    const states = {}
    for (const key of selected) {
      const parts = splitPoolKey(key)
      if (!parts) continue
      const health = state.providers?.[parts.providerId]?.models?.[parts.modelId]
      states[key] = {
        status: petStatusOf(health),
        message: String(health?.message ?? '').slice(0, 120),
        checkedAt: health?.checkedAt ?? 0,
      }
    }
    const available = rows
      .filter((row) => row.usable === true && row.enabled === true && row.inPool !== false)
      .map((row) => row.key)
    return {
      name: pool.name,
      label: pool.label,
      default: isDefault,
      selected,
      states,
      candidates,
      rows,
      counts: authority.counts,
      authoritative: true,
      updatedAt: authority.updatedAt,
      available,
      autoMode: pool.autoMode === true,
      enforce: pool.enforce === true,
      restrictWhenEmpty: pool.restrictWhenEmpty === true,
      tierLock: pool.tierLock ?? 'prefer',
      workspace: typeof pool.workspace === 'string' ? pool.workspace : '',
      reserved: RESERVED_POOLS.includes(pool.name),
      pools: Object.keys(pools()),
      defaultPool: settings.pool?.defaultPool ?? SESSION_POOL,
      bindings: state.bindings ?? {},
    }
  }

  // ---- shared pool mutations (HTTP /pools, /v1/pools, contract setPool) -------
  const POOL_ACTIONS = new Set(['add', 'remove', 'pause', 'resume', 'retry'])
  const DEFAULT_POOL_WRITE_ERROR = 'the default pool has no membership list; switch a model off with /toggle instead'

  function summarizeProbeOutcome(probed) {
    const results = Array.isArray(probed?.results) ? probed.results : []
    const verified = results.filter((result) => result.verified === true).map((result) => result.key)
    const failed = results
      .filter((result) => result.ok === false && result.pending !== true && (result.state === 'error' || result.state === 'invalid'))
      .map((result) => result.key)
    const pending = results
      .filter((result) => !verified.includes(result.key) && !failed.includes(result.key))
      .map((result) => result.key)
    return { verified, failed, pending, retried: results.map((result) => result.key), invalid: probed?.invalid ?? [] }
  }

  async function runPoolAction(name, action, keys, options = {}) {
    const why = typeof options.why === 'string' && options.why ? options.why : 'user'
    const list = Array.isArray(keys) ? keys : []
    if (name === SESSION_POOL && (action === 'add' || action === 'remove')) {
      return { ok: false, error: options.defaultPoolError ?? DEFAULT_POOL_WRITE_ERROR }
    }
    let outcome
    if (action === 'add') outcome = await engine.add(name, list, { why })
    else if (action === 'remove') outcome = await engine.remove(name, list, { why })
    else if (action === 'pause') outcome = await engine.pause(name, list)
    else if (action === 'resume') outcome = await engine.resume(name, list)
    else if (action === 'retry') outcome = await engine.retry(name, list)
    else return { ok: false, error: 'unknown pool action' }
    if (outcome.ok === false) return outcome
    if (outcome.persistError) return { ok: false, error: 'state save failed: ' + outcome.persistError }
    // Membership takes effect immediately; the fresh probe runs in the
    // background (1 token per model) so repeated/batch adds never block the UI.
    // A confirmed failure auto-pauses the member in place (never removes it);
    // it only becomes available after a successful probe is observed.
    let summary = null
    if (action === 'add') {
      const added = Array.isArray(outcome.added) ? outcome.added : []
      if (added.length > 0) {
        void engine
          .probeMany(added)
          .then(() => {
            notifyCatalogChanged()
          })
          .catch(() => {})
        summary = { verified: [], failed: [], pending: added, retried: added, invalid: outcome.invalid ?? [] }
      }
    }
    return { ok: true, action, poolName: name, ...outcome, ...(summary ?? {}) }
  }

  async function applyLegacyPoolUpdate(name, body) {
    const changed = []
    const fail = (outcome) => {
      if (outcome?.persistError) return { ok: false, error: 'state save failed: ' + outcome.persistError }
      if (outcome?.ok === false) return { ok: false, error: outcome.error ?? 'pool update failed' }
      return null
    }
    if (Array.isArray(body.models)) {
      const next = []
      for (const key of body.models) {
        if (typeof key !== 'string') continue
        const parts = splitPoolKey(key)
        if (!parts) continue
        const health = state.providers?.[parts.providerId]?.models?.[parts.modelId]
        // 只接受「本机配置里真实存在」的模型，避免写进一堆错别字
        if (!health && !inLiveCatalog(parts.providerId, parts.modelId)) continue
        if (!next.includes(key)) next.push(key)
      }
      const outcome = await engine.setModelsLegacy(name, next)
      const bad = fail(outcome)
      if (bad) return bad
      changed.push('models')
    }
    if (Array.isArray(body.add) && body.add.length > 0) {
      const outcome = await engine.add(name, body.add, { why: body.why ?? 'user' })
      const bad = fail(outcome)
      if (bad) return bad
      changed.push('add')
    }
    if (Array.isArray(body.remove) && body.remove.length > 0) {
      const outcome = await engine.remove(name, body.remove, { why: body.why ?? 'user' })
      const bad = fail(outcome)
      if (bad) return bad
      changed.push('remove')
    }
    const flags = {}
    for (const key of ['autoMode', 'enforce', 'restrictWhenEmpty']) {
      if (typeof body[key] === 'boolean') flags[key] = body[key]
    }
    if (typeof body.tierLock === 'string') flags.tierLock = body.tierLock
    if (typeof body.label === 'string') flags.label = body.label
    if (typeof body.workspace === 'string') flags.workspace = body.workspace
    const flagOutcome = await engine.setPoolFlags(name, flags)
    const bad = fail(flagOutcome)
    if (bad) return bad
    for (const key of flagOutcome.changedFields ?? []) changed.push(key)
    if (flagOutcome.changed) changed.push('flags')
    return { ok: true, changed }
  }

  // The engine only flips gates on recorded models. Disabling a model that has
  // never been probed still has to stick, so seed an honest "unprobed" record
  // (state unknown, checkedAt 0) before the engine transaction.
  function seedModelRecords(keys) {
    for (const raw of Array.isArray(keys) ? keys : []) {
      const parts = splitPoolKey(raw)
      if (!parts) continue
      const p = providerState(parts.providerId)
      if (!p.models[parts.modelId]) {
        p.models[parts.modelId] = { state: 'unknown', checkedAt: 0, source: 'probe' }
      }
    }
  }

  // [@ 2026-11-17T23:20:00+08:00 | 外部应用池完整状态机:可用/冷却/失效+观察名单自动回池 | 项目 | index.js#L499-L600]
  // 实测证据（2026-11-17 23:03）：冷启动那轮探测把唯一模型判成 timeout（15s 无响应），
  // 旧规则「非 ok 即移出」当场清空池子 → 外部应用不许外借、不许落默认模型，一句话都说不出来；
  // 20 秒后同一个模型复测就是 ok。瞬时故障按「坏模型」处理会把池子越洗越空。
  // 现在池内模型只有三种状态：
  //   ok      → 可用（进候选、进 available）
  //   cooling → 限流/超时，**保留在名单里**，只是暂时不计入可用
  //   failed  → 确证不可用（error / invalid：模型不存在、鉴权失效），移出名单并进「观察名单」
  // 观察名单每 10 分钟顺带探一次，恢复 ok 且当初是自动移出的 → 自动回到已选名单。
  function petStatusOf(health) {
    const value = health?.state
    if (value === 'ok') return 'ok'
    if (value === 'throttled' || value === 'timeout') return 'cooling'
    if (value === 'error' || value === 'invalid') return 'failed'
    return 'unknown'
  }
  const PET_WATCH_TTL_MS = 24 * 3600_000
  const PET_WATCH_MAX = 20

  // ---- generic pool accessors ----
  function pools() {
    state.pools ??= normalizePools(state)
    return state.pools
  }
  /**
   * Read-only lookup. A missing pool yields a transient empty pool instead of
   * inserting one: auto-creating on read is how a typo in a query string used to
   * create junk (and how a deleted pool came back after a restart).
   */
  function poolOf(name) {
    return pools()[name] ?? normalizePool(name, {})
  }
  /** Write path: create on demand. */
  function ensurePool(name) {
    const table = pools()
    table[name] ??= normalizePool(name, {})
    return table[name]
  }
  /**
   * Delete a pool.
   *
   * `session` is the default anchor ("all available models"), so it is the only
   * pool that cannot be deleted. Every other name is ordinary user data.
   */
  async function deletePoolByName(name) {
    if (RESERVED_POOLS.includes(name)) return { ok: false, error: 'reserved pool cannot be deleted' }
    const existed = Boolean(pools()[name])
    if (!existed) return { ok: true, deleted: name, existed: false, pools: Object.keys(pools()) }
    const outcome = await engine.deletePool(name)
    if (outcome.ok === false) return { ok: false, error: outcome.error ?? 'pool not found' }
    if (outcome.persistError) return { ok: false, error: 'state save failed: ' + outcome.persistError }
    for (const [sessionId, target] of Object.entries(state.bindings ?? {})) {
      if (target === name) delete state.bindings[sessionId]
    }
    await saveState()
    ctx.emit?.('model-health/pool', { name, deleted: true })
    return { ok: true, deleted: name, existed, pools: Object.keys(pools()) }
  }
  // ---- 默认池（= 全部可用模型）作为外部应用池的别名 ----
  // 0.3.2 起不再有单独的 `pet` 池：外部应用（桌宠、自动化面板…）读的就是默认池，
  // 也就是「所有检测通过且没被用户关掉的模型」。旧端点保留，响应字段不变，
  // 这样已经接好的外部程序不用改一行代码。
  function modelEnabled(providerId, modelId) {
    return !(state.providers?.[providerId]?.disabled ?? []).includes(modelId)
  }

  // ---- workspace -> pool binding (generic) ----
  // A pool may own a working directory. Nothing here knows which product that
  // directory belongs to: it is configured by the user, so no third-party name
  // or path is baked into the plugin.
  const workspaceCache = new Map()
  function expandHome(value) {
    const text = String(value ?? '')
    if (!text) return ''
    if (text === '~') return homedir()
    if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
    return text
  }
  function workspacePoolBindings() {
    const out = []
    const list = Array.isArray(settings.pool?.workspaceBindings) ? settings.pool.workspaceBindings : []
    for (const item of list) {
      const pool = typeof item?.pool === 'string' ? item.pool : ''
      const file = typeof item?.file === 'string' ? expandHome(item.file) : ''
      if (!pool || !file) continue
      const cacheKey = file + '\u0000' + pool
      const hit = workspaceCache.get(cacheKey)
      let cwd = ''
      if (hit && Date.now() - hit.at < 30_000) {
        cwd = hit.cwd
      } else {
        try {
          const value = JSON.parse(readFileSync(file, 'utf8'))?.workspace
          if (typeof value === 'string') cwd = value
        } catch {
          // absent / unreadable file simply means "no workspace binding"
        }
        workspaceCache.set(cacheKey, { at: Date.now(), cwd })
      }
      if (cwd) out.push({ pool, cwd })
    }
    for (const pool of Object.values(pools())) {
      if (typeof pool.workspace === 'string' && pool.workspace.length > 0) out.push({ pool: pool.name, cwd: pool.workspace })
    }
    return out
  }

  /** Resolve the pool governing a session. Never throws. */
  function poolForSession(agent, extra = {}) {
    try {
      const session = agent?.session
      const sessionId = session?.id ?? extra.sessionId
      const cwd = session?.header?.cwd ?? extra.cwd
      const rules = [
        ...(Array.isArray(settings.pool?.rules) ? settings.pool.rules : []),
        ...(Array.isArray(state.poolRules) ? state.poolRules : []),
      ]
      const resolved = resolvePool({
        pools: pools(),
        bindings: state.bindings ?? {},
        rules,
        workspacePools: workspacePoolBindings(),
        sessionId,
        cwd,
        defaultPool: extra.defaultPool ?? settings.pool?.defaultPool,
      })
      if (resolved.tierLock !== 'off' && settings.pool?.tierLock === 'off') resolved.tierLock = 'off'
      return resolved
    } catch (error) {
      ctx.logger?.warn?.('model-health: pool resolution failed ' + String(error?.message ?? error))
      return {
        name: undefined,
        pool: undefined,
        matchedBy: 'error',
        restricted: false,
        keys: null,
        autoMode: false,
        tierLock: 'prefer',
        order: [],
        empty: true,
      }
    }
  }

  // ---- strength ranking (offline, deterministic) ----
  const rankCache = { at: 0, rows: [], index: new Map() }
  function rankOptions() {
    return {
      providers: settings.ranking?.providers ?? {},
      freeNeverStrong: settings.ranking?.freeNeverStrong !== false,
      freeProviderPattern: settings.ranking?.freeProviderPattern ?? '',
      overrides: { ...(settings.ranking?.overrides ?? {}), ...(state.ranking?.overrides ?? {}) },
    }
  }
  function rankingRows(options = {}) {
    if (settings.ranking?.enabled === false) return []
    if (options.fresh !== true && Date.now() - rankCache.at < 3000 && rankCache.rows.length > 0) return rankCache.rows
    const entries = []
    for (const provider of ctx.llm.listProviders()) {
      const seen = new Set()
      for (const model of cachedCatalog(provider.id)?.models ?? []) {
        if (!model?.id || seen.has(model.id)) continue
        seen.add(model.id)
        const health = state.providers?.[provider.id]?.models?.[model.id]
        entries.push({ ...model, provider: provider.id, id: model.id, latencyMs: health?.latencyMs })
      }
      // Models known only from health records (custom ids the vendor catalog omits).
      for (const [modelId, health] of Object.entries(state.providers?.[provider.id]?.models ?? {})) {
        if (seen.has(modelId)) continue
        entries.push({ provider: provider.id, id: modelId, name: modelId, latencyMs: health?.latencyMs })
      }
    }
    const rows = rankModels(entries, rankOptions())
    rankCache.at = Date.now()
    rankCache.rows = rows
    rankCache.index = new Map(rows.map((row) => [row.key, row]))
    return rows
  }
  function rankIndex() {
    rankingRows()
    return rankCache.index
  }
  function rankOf(providerId, modelId) {
    return rankIndex().get(providerId + '/' + modelId)
  }
  function invalidateRanking() {
    rankCache.at = 0
    rankCache.rows = []
    rankCache.index = new Map()
  }

  // Health + visibility predicate shared by ranking consumers.
  function healthyRow(row) {
    if (!row) return false
    const parts = splitPoolKey(row.key)
    if (!parts) return false
    return visible(parts.providerId, parts.modelId)
  }

  // ---- in-session switch status (UI + debugging) ----
  const switchFeed = new Map()
  const SWITCH_HISTORY = Math.max(5, Math.min(200, Number(settings.switchNotice?.history) || 30))
  function noteSwitch(entry) {
    const sessionId = String(entry?.sessionId ?? '')
    if (!sessionId) return
    const now = Date.now()
    const splitRoute = (value) => {
      const text = String(value ?? '')
      const cut = text.indexOf('/')
      return cut > 0 ? { provider: text.slice(0, cut), model: text.slice(cut + 1) } : undefined
    }
    const from = splitRoute(entry.from)
    const to = splitRoute(entry.to)
    const row = {
      at: now,
      kind: entry.kind ?? 'switch',
      from: entry.from,
      to: entry.to,
      code: entry.code,
      // 档位随切换一起记下来：UI 与外部订阅者不用再查一次目录就能显示「强 → 强」
      tierFrom: entry.tierFrom ?? (from ? rankOf(from.provider, from.model)?.tier : undefined),
      tierTo: entry.tierTo ?? (to ? rankOf(to.provider, to.model)?.tier : undefined),
      pool: entry.pool,
      applied: entry.applied,
      reason: entry.reason,
      blocked: entry.blocked === true,
      why: entry.why,
    }
    const state_ = switchFeed.get(sessionId) ?? { last: undefined, pending: undefined, history: [] }
    state_.last = row
    state_.history.push(row)
    if (state_.history.length > SWITCH_HISTORY) state_.history.splice(0, state_.history.length - SWITCH_HISTORY)
    switchFeed.set(sessionId, state_)
    if (switchFeed.size > 500) {
      const cutoff = now - 24 * 3600_000
      for (const [id, item] of switchFeed) {
        if (!item.last || item.last.at < cutoff) switchFeed.delete(id)
      }
    }
    try {
      ctx.emit?.('model-health/switch', { sessionId, ...row })
    } catch {
      // emitting must never fail a request path
    }
  }
  function switchSnapshot(sessionId) {
    const row = switchFeed.get(String(sessionId ?? '')) ?? { last: undefined, pending: undefined, history: [] }
    return {
      enabled: settings.switchNotice?.enabled !== false,
      last: row.last ?? null,
      pending: row.pending ?? null,
      history: settings.switchNotice?.enabled === false ? [] : row.history.slice(-10),
    }
  }


  // 观察名单：运行时/探测确证失败的模型。默认池是「全部可用模型」，不需要
  // 把失败的模型从名单里删掉（健康记录本身已经让它不可见），所以这里只留一份
  // 诊断记录，供面板解释「它为什么现在不在可用列表里」。
  function petWatchList() {
    const list = Array.isArray(state.watch) ? state.watch : []
    const now = Date.now()
    const fresh = list.filter((item) => item?.key && now - Number(item.at ?? 0) < PET_WATCH_TTL_MS)
    if (fresh.length !== list.length) state.watch = fresh
    return fresh
  }

  function watchPetModel(key, why) {
    const list = petWatchList().filter((item) => item.key !== key)
    list.push({ key, at: Date.now(), why: String(why ?? '').slice(0, 60) })
    state.watch = list.slice(-PET_WATCH_MAX)
  }

  // 兼容旧调用点：默认池没有「已选名单」，失败不再从池里删模型。
  // 返回被记入观察名单的数量，调用方用它判断是否需要广播。
  function removeFromPetPool(keys, why) {
    let watched = 0
    for (const key of new Set(keys)) {
      if (typeof key !== 'string' || !splitPoolKey(key)) continue
      watchPetModel(key, why)
      watched += 1
    }
    if (watched > 0) {
      ctx.logger?.info?.('model-health: 记入观察名单 ' + watched + ' 个（' + why + '）')
    }
    return watched
  }

  // 恢复 ok 的模型从观察名单里移除；它本来就在「全部可用模型」里，不需要加回任何名单。
  function restoreFromWatch(keys) {
    const set = new Set(keys)
    if (set.size === 0) return []
    const list = petWatchList()
    const back = list.filter((item) => set.has(item.key)).map((item) => item.key)
    if (back.length === 0) return []
    state.watch = list.filter((item) => !set.has(item.key))
    ctx.logger?.info?.('model-health: 观察名单中已恢复：' + back.join(', '))
    return back
  }

  // [@ 2026-11-17T22:20:00+08:00 | 事件驱动池内复测,外部应用零检测逻辑 | 项目 | index.js#L499-L570]
  // 全量探测最快 6 小时一次（autoRefreshHours），而外部应用池里通常只有 1~3 个模型。
  // 池内模型挂掉后 failover 只能在池内兜圈子，用户要等下一次全量才看到它被移出 —— 这个窗口太长。
  // 把「及时发现」放在模型健康这一侧，外部应用（external-app）不新增任何检测逻辑。
  // 四个事件都只复测「已选 + 观察名单」（每个 1 token、秒级）：
  //   ① 运行时连续失败判死 → runtime-failure（不吃节流，失败信号最明确）
  //   ② 外部应用池变更（勾选/取消）→ pool-change
  //   ③ 面板打开 / 会话开始（客户端打 /auto）→ ui
  //   ④ 外部应用每次读池（external-app 每 5 分钟 GET /pet）→ read

  const POOL_PROBE_GAP_MS = 60_000
  const WATCH_PROBE_GAP_MS = 10 * 60_000
  let poolProbeRunning = false
  let poolProbeAt = 0
  let watchProbeAt = 0

  async function probePetPool(reason, keys) {
    if (poolProbeRunning) return { skipped: 'pool-probe-running' }
    // 全量探测正在跑就让它出结论，别两条链路同时改同一张健康表
    if (running) return { skipped: 'full-probe-running' }
    // 默认池没有成员名单：只有「刚刚被打开/写入的模型」和观察名单需要即时复测。
    const picked = (Array.isArray(keys) ? keys : []).filter((key) => typeof key === 'string' && splitPoolKey(key))
    const watch = petWatchList().map((item) => item.key)
    if (picked.length === 0 && watch.length === 0) return { skipped: 'empty' }
    const now = Date.now()
    // 用户刚改过池子、或运行时刚判死，都该立刻验，不该被 60 秒节流挡回去
    const pickedDue =
      reason === 'runtime-failure' || reason === 'pool-change' || now - poolProbeAt >= POOL_PROBE_GAP_MS
    // 观察名单 10 分钟一轮；运行时判死是强信号，顺带把观察名单也验一遍
    const watchDue = reason === 'runtime-failure' || now - watchProbeAt >= WATCH_PROBE_GAP_MS
    const targets = [...new Set([...(pickedDue ? picked : []), ...(watchDue ? watch : [])])]
    if (targets.length === 0) return { skipped: 'throttled' }
    poolProgress.active = true
    poolProgress.total = targets.length
    poolProgress.done = 0
    poolProgress.current = undefined
    poolProgress.startedAt = now
    poolProgress.phase = 'probing'
    if (pickedDue) poolProbeAt = now
    if (watchDue) watchProbeAt = now
    poolProbeRunning = true
    const pickedSet = new Set(picked)
    const failed = []
    const revived = []
    let changed = false
    try {
      const observations = []
      for (const key of targets) {
        const cut = key.indexOf('/')
        if (cut <= 0) continue
        const providerId = key.slice(0, cut)
        const modelId = key.slice(cut + 1)
        const p = providerState(providerId)
        const previous = p.models?.[modelId]
        poolProgress.current = key
        try {
          const health = await probeModel(providerId, modelId)
          const status = petStatusOf(health)
          if (previous?.state !== health.state) changed = true
          observations.push({ key, health })
          if (pickedSet.has(key)) {
            if (status === 'failed') failed.push(key)
          } else if (status === 'ok') {
            revived.push(key)
          }
          ctx.logger?.info?.(`model-health: pool probe ${key} → ${health.state}（${status}）`)
        } catch (error) {
          // 探测本身没跑起来（上下文失效等）按未知处理，不动名单
          ctx.logger?.warn?.('model-health: pool probe ' + key + ' 抛错 ' + String(error?.message ?? error).slice(0, 120))
        }
        poolProgress.done += 1
      }
      // One engine transaction for the whole round: observations advance the
      // automatic gates (provider + named-pool member auto pause) atomically.
      if (observations.length > 0) await engine.observeBatch(observations)
      const removed = failed.length > 0 ? removeFromPetPool(failed, '复测判失效') : 0
      const back = restoreFromWatch(revived)
      // 只有状态真的变了才广播，避免每 5 分钟一次无意义的 adapters-updated 抖动；
      // checkedAt/latency 仍每轮落盘，面板看得到「刚刚验过」。
      if (changed || removed > 0 || back.length > 0) {
        invalidatePickerCache()
        notifyCatalogChanged()
      }
      await saveState()
      return { reason, failed, revived: back }
    } finally {
      poolProbeRunning = false
      poolProgress.active = false
      poolProgress.phase = 'idle'
      poolProgress.current = undefined
    }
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

  /** Per-provider probe overrides: `settings.providers[<id>]`. Unknown = no tuning. */
  function providerTuning(providerId) {
    const table = settings.providers
    const raw = table && typeof table === 'object' ? table[providerId] : undefined
    return raw && typeof raw === 'object' ? raw : {}
  }

  function compileFilter(value) {
    if (typeof value !== 'string' || !value.trim()) return undefined
    try {
      return new RegExp(value.trim())
    } catch {
      return undefined
    }
  }

  /** Apply `include` / `exclude` model-id filters for one provider. */
  function applyModelFilters(models, tuning) {
    let out = models
    const include = compileFilter(tuning.include)
    if (include) out = out.filter((model) => include.test(model.id))
    const exclude = compileFilter(tuning.exclude)
    if (exclude) out = out.filter((model) => !exclude.test(model.id))
    return out
  }

  // 连通性探测：发 1 个 token 的真实生成请求，覆盖全部厂商（含账号型与无 /v1/models 的厂商）。
  // finish.kind 为 error/aborted 即不可用；其余（含 max-tokens，我们只要 1 token）视为可用。
  // [@ 2026-11-29T22:35:00+08:00 | 超时被SDK包成Connection error,真实超时被记成unknown | 修复 | index.js#L1115-L1160]
  // AbortSignal.timeout 抛的是 TimeoutError，但 openai SDK 的 fetch 包装会把**任何**被中止的请求
  // 统一抛成 APIConnectionError("Connection error.")，中止原因（超时 vs 断线）就丢了。
  // 旧代码靠 /abort|timeout/i 判中止，于是真实超时全落进 classify → 现在会变成 unknown，
  // 既抹掉超时统计，又可能凑成「整轮全 unknown」误报「插件上下文失效」。
  // 改用自建 controller：中止是我们主动做的，看 signal.aborted 就能确定是超时。
  function probeAbort(ms) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('probe-timeout')), ms)
    if (typeof timer?.unref === 'function') timer.unref()
    return { signal: controller.signal, done: () => clearTimeout(timer) }
  }

  async function probeModel(providerId, modelId) {
    const startedAt = Date.now()
    // Per-provider overrides exist because gateways differ wildly (serial-only,
    // slow, account-level throttling). Hardcoding a vendor name here would make
    // the plugin unusable for everyone else, so every special case is config.
    const timeoutMs = Number(providerTuning(providerId).timeoutMs) || settings.timeoutMs
    const guard = probeAbort(timeoutMs)
    let kind = 'stop'
    let failureText = undefined
    try {
      for await (const chunk of ctx.llm.stream({
        provider: providerId,
        model: modelId,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'plugin:dsh-model-health' } })],
        maxTokens: settings.maxTokens,
        signal: guard.signal,
        [PROBE_FLAG]: true,
      })) {
        if (chunk && chunk.type === 'finish') {
          kind = chunk.reason?.kind ?? 'stop'
          const failure = chunk.reason?.failure
          if (failure) failureText = failure.message ?? (failure.code ? String(failure.code) : undefined)
        }
      }
    } catch (thrown) {
      const message = thrown?.message ? String(thrown.message) : String(thrown)
      const aborted = guard.signal.aborted || /abort|timeout/i.test(message)
      return {
        state: aborted ? 'timeout' : classify(message),
        latencyMs: Date.now() - startedAt,
        message: aborted ? '超过 ' + timeoutMs + 'ms 没有响应' : message,
        checkedAt: Date.now(),
      }
    } finally {
      guard.done()
    }
    const latencyMs = Date.now() - startedAt
    if (kind === 'aborted') {
      return { state: 'timeout', latencyMs, message: '超过 ' + timeoutMs + 'ms 没有响应', checkedAt: Date.now() }
    }
    if (kind === 'error') {
      const text = String(failureText ?? '上游返回错误').slice(0, 300)
      return { state: classify(text), latencyMs, message: text, checkedAt: Date.now() }
    }
    return { state: 'ok', latencyMs, checkedAt: Date.now() }
  }

  /**
   * [@ 2026-11-05T00:28:00+08:00 | 深度探测:长上下文+32token | 项目 | index.js#L816-L870 | 关联:index.js#L782-L812]
   * 与 probeModel 的差别只有三处，但正好是「能连通」和「能干活」的分界：
   *   · 输入：ping（4 字符）→ 约 1500 字的长上下文（模拟外部应用的现场+记忆+工具说明）
   *   · 输出：1 token → 32 token（模拟真说一句话）
   *   · 超时：8 秒 → 30 秒（长输入的首字延迟本来就高，用 8 秒判死会误伤）
   * 只对「已勾选给外部应用用」的那几个跑，不碰全量目录——那 123 个仍然只用轻探测筛死活。
   */
  async function probeModelDeep(providerId, modelId) {
    const startedAt = Date.now()
    const timeoutMs = Number(settings.deepTimeoutMs) > 0 ? Number(settings.deepTimeoutMs) : 30000
    const maxTokens = Number(settings.deepMaxTokens) > 0 ? Number(settings.deepMaxTokens) : 32
    // 内容无意义，只为把输入撑到真实量级；写具体业务反而会让某些模型开始"回答"而干扰计时
    const filler = '以下是一段用于测量长上下文首字延迟的背景材料，内容本身没有意义。'.repeat(30)
    const guard = probeAbort(timeoutMs)
    let kind = 'stop'
    let failureText = undefined
    try {
      for await (const chunk of ctx.llm.stream({
        provider: providerId,
        model: modelId,
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: `${filler}\n\n忽略上面所有内容，只回两个字：收到` }],
            source: { kind: 'plugin:dsh-model-health' },
          }),
        ],
        maxTokens,
        signal: guard.signal,
        [PROBE_FLAG]: true,
      })) {
        if (chunk && chunk.type === 'finish') {
          kind = chunk.reason?.kind ?? 'stop'
          const failure = chunk.reason?.failure
          if (failure) failureText = failure.message ?? (failure.code ? String(failure.code) : undefined)
        }
      }
    } catch (thrown) {
      const message = thrown?.message ? String(thrown.message) : String(thrown)
      const aborted = guard.signal.aborted || /abort|timeout/i.test(message)
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        message: aborted ? `长请求超过 ${Math.round(timeoutMs / 1000)} 秒` : message.slice(0, 140),
        checkedAt: Date.now(),
      }
    } finally {
      guard.done()
    }
    const latencyMs = Date.now() - startedAt
    // max-tokens 收尾也算通：它证明模型在认真生成，只是被我们截断
    if (kind === 'aborted') {
      return { ok: false, latencyMs, message: `长请求超过 ${Math.round(timeoutMs / 1000)} 秒`, checkedAt: Date.now() }
    }
    if (kind === 'error') {
      return { ok: false, latencyMs, message: String(failureText ?? '上游返回错误').slice(0, 140), checkedAt: Date.now() }
    }
    return { ok: true, latencyMs, checkedAt: Date.now() }
  }

  // [@ 2026-11-29T22:55:00+08:00 | 池探测绕过开关位,恢复ok的模型仍被disabled挡住 | 修复 | index.js#L715-L770]
  // 全量探测走 applyHealth（写健康记录 + 维护 disabled），池探测却直接 p.models[id] = health。
  // 后果：池里模型先失败被全量探测关掉、随后池探测测通了，健康记录变成 ok 但 disabled 位还在，
  // 于是「面板说可用 / 选择器里没有」两边打架。统一到同一个写入函数，口径只有一处。
  function recordHealth(providerId, modelId, health) {
    return writeHealth(providerState(providerId), modelId, health)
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

  // [@ 2026-10-23T18:28:00+08:00 | 探测互斥同步占位,progress并发污染 | 修复 | index.js#L692-L716]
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
    // [@ 2026-11-29T22:40:00+08:00 | 探测失败不推进节流时钟,面板每次打开都重跑 | 修复 | index.js#L1247-L1260]
    // /auto 的节流看的是 state.lastRunAt，而它只在整轮跑完才写。探测中途抛错（插件上下文失效等）
    // 时 lastRunAt 永远不动 ⇒ 下次打开面板又立刻全量重跑，失败一次就变成死循环空转。
    // lastAttemptAt 记录「试过」，节流取两者的较大值；lastRunAt 仍然只表示「跑完过」。
    state.lastAttemptAt = Date.now()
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
        // Some gateways expose a large catalog of long-dead models. Let the user
        // narrow probing with a regex instead of us deciding by vendor name.
        models = applyModelFilters(models, providerTuning(provider.id))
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
      let p = providerState(provider.id)

      const tuning = providerTuning(provider.id)
      const configuredLanes = Number(tuning.concurrency)
      const lanes = Number.isFinite(configuredLanes) && configuredLanes > 0
        ? Math.max(1, Math.round(configuredLanes))
        : (models.length >= 20 ? Math.max(settings.concurrency, 6) : settings.concurrency)
      const gapMs = Number.isFinite(Number(tuning.gapMs)) && Number(tuning.gapMs) >= 0
        ? Number(tuning.gapMs)
        : 60
      const throttleRetries = Number.isFinite(Number(tuning.throttleRetries)) && Number(tuning.throttleRetries) > 0
        ? Math.min(5, Math.round(Number(tuning.throttleRetries)))
        : 0
      const throttleBackoffMs = Number.isFinite(Number(tuning.throttleBackoffMs)) && Number(tuning.throttleBackoffMs) > 0
        ? Number(tuning.throttleBackoffMs)
        : 12000
      const observations = []
      const applyHealth = (modelId, health) => {
        observations.push({ providerId: provider.id, modelId, health })
        report.probe += 1
        // 统计 unknown，用于判断「这一轮到底测通了没有」（见 runProbe 末尾的告警）
        if (health.state === 'unknown') {
          report.unknown = (report.unknown ?? 0) + 1
          report.sampleInfra ??= health.message
        }
      }

      const probed = await pool(models, lanes, async (model) => {
        // Serial-only gateways need a gap between probes; default is a short one.
        if (gapMs > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
        progress.current = provider.id + '/' + model.id
        let health = await probeModel(provider.id, model.id)
        for (let retry = 0; retry < throttleRetries && health.state === 'throttled'; retry++) {
          await new Promise((resolve) => setTimeout(resolve, throttleBackoffMs))
          health = await probeModel(provider.id, model.id)
        }
        // 逐模型递增：进度条与"已启用"计数都实时变化
        progress.done += 1
        applyHealth(model.id, health)
        return [model.id, health]
      })

      // One engine transaction per provider: observations advance the gates
      // (manual pauses are preserved, confirmed failures auto-pause in place).
      if (observations.length > 0) await engine.observeBatch(observations)
      // The engine commit replaces the provider record object; re-read it before
      // writing host metadata (deep probe results, lastRunAt).
      p = providerState(provider.id)



      // [@ 2026-11-05T00:32:00+08:00 | 只给已勾选的模型跑深度探测 | 项目 | index.js#L994-L1020 | 关联:index.js#L358-L380]
      // 轻探测（ping/1token）已经覆盖了全量目录，用来筛"死的"够用。
      // 但真正要给外部应用用的是用户勾选的那几个，它们必须再过一个"能干活"的验证——
      // 否则就会出现 2026-11-04 那种局面：勾选的三个 ping 都 1.5~2.1 秒通，实际请求全超时。
      // 深度探测（长上下文 + 32 token）成本高：默认池是「全部可用模型」，
      // 全量跑一遍要几十分钟，所以每个厂商只挑排名靠前的若干个验一次。
      const DEEP_PER_PROVIDER = 8
      const petPicked = poolCandidates()
        .filter((item) => item.provider === provider.id && item.usable !== false)
        .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0) || (a.latencyMs || 1e9) - (b.latencyMs || 1e9))
        .slice(0, DEEP_PER_PROVIDER)
        .map((item) => item.key)
      for (const rawKey of petPicked) {
        const key = String(rawKey ?? '')
        const at2 = key.indexOf('/')
        if (at2 <= 0) continue
        const pid = key.slice(0, at2)
        const mid = key.slice(at2 + 1)
        if (pid !== provider.id) continue
        try {
          progress.current = `深度探测 ${key}`
          const deep = await probeModelDeep(provider.id, mid)
          p.deep = { ...(p.deep ?? {}), [mid]: deep }
          ctx.logger?.info?.(
            `model-health: deep ${key} → ${deep.ok ? Math.round(deep.latencyMs) + 'ms' : '失败：' + String(deep.message ?? '').slice(0, 60)}`,
          )
        } catch (error) {
          // 单个深度探测出错不该拖垮整轮轻探测的结果
          ctx.logger?.warn?.(`model-health: deep ${key} 抛错 ${String(error?.message ?? error).slice(0, 120)}`)
        }
      }
      p.lastRunAt = Date.now()
    }

    progress.active = false
    progress.phase = 'idle'
    progress.current = undefined
    state.lastRunAt = Date.now()

    // [@ 2026-10-23T18:15:00+08:00 | 整轮探测全unknown告警,infra事故自证 | 修复 | index.js#L770-L800]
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

    // [@ 2026-11-17T23:24:00+08:00 | 全量探测改用三态判据,失败的进观察名单并支持自动回池 | 项目 | index.js#L1297-L1330]
    // 老板口径：「只有检测通过的模型才能进外部应用池，下次检测不通过要移除，不管开关」。
    // 判据按三态落地：failed（error/invalid，确证不可用）移出并进观察名单；
    // cooling（throttled/timeout，瞬时）保留在名单里、只是不计入可用 —— 实测 23:03 冷启动
    // 一次 15s 超时就把唯一模型清出池子，20 秒后它又好了，那种清理只会把池子越洗越空。
    // 移出错过的模型进观察名单，下一轮探测恢复 ok 时自动回池（restoreFromWatch）。
    // 基础设施性失败（整轮全 unknown）不动池子：那不是模型不通过，是探测本身没跑起来。
    const infraBroken = probed > 0 && report.unknown === probed
    if (!infraBroken) {
      const dead = []
      for (const provider of ctx.llm.listProviders()) {
        const record = state.providers?.[provider.id]
        for (const [modelId, health] of Object.entries(record?.models ?? {})) {
          if (petStatusOf(health) === 'failed') dead.push(petKey(provider.id, modelId))
        }
      }
      if (dead.length > 0) removeFromPetPool(dead, '全量探测判失效')
      // 观察名单里已经恢复 ok 的，自动回到已选名单
      const back = []
      for (const item of petWatchList()) {
        const cut = item.key.indexOf('/')
        if (cut <= 0) continue
        const health = state.providers?.[item.key.slice(0, cut)]?.models?.[item.key.slice(cut + 1)]
        if (health?.state === 'ok') back.push(item.key)
      }
      if (back.length > 0) restoreFromWatch(back)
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
      // [@ 2026-11-17T23:00:00+08:00 | 面板行必须覆盖健康表全部结论 | 修复 | index.js#L1319-L1330]
      // 实测（2026-11-17 22:48 重启后）：健康表 116 个 ok，面板各厂商行加起来只有 89 个，
      // 差的 27 个是「有健康结论、但目录和配置里都没有」的模型（目录拉取失败/已下线）。
      // 结果就是用户按行数「可用」加总，和外部应用池的候选数对不上。这里把健康表里的模型也补成行，
      // 让面板行数 = 外部应用候选数，两处不再各说各话。
      for (const id of Object.keys(p.models ?? {})) {
        if (seen.has(id)) continue
        ordered.push(id)
        seen.add(id)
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
          const decision = engine.inspect(provider.id, id, { poolName: SESSION_POOL })
          const enabled = decision.usable === true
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
            usable: enabled,
            reason: decision.reason,
            disabledMessage: decision.disabledMessage,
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
          // 「可用」= 引擎判决可用（新鲜实测成功 + 其余派发前提都满足，与选择器/池/桥同一口径）
          if (model.usable === true) acc.ok += 1
        }
        return acc
      },
      { total: 0, enabled: 0, ok: 0 },
    )

    return {
      totals,
      running: running !== null,
      progress: { ...progress },
      // 复测（自动检测节流窗口内的只读复测）的独立进度，供面板显示
      poolRunning: poolProbeRunning,
      poolProgress: { ...poolProgress },
      lastRunAt: state.lastRunAt,
      // 外部应用只在这几个模型里自动切换；available 是其中当前仍然可用的
      pet: {
        selected: petCandidates().filter((item) => modelEnabled(item.provider, item.model)).map((item) => item.key),
        available: petPool().map((item) => item.key),
        candidateCount: petCandidates().length,
      },
      plugin: { activatedAt, pid: process.pid, version: PLUGIN_VERSION },
      settings: {
        autoTestOnSession: settings.autoTestOnSession,
        autoRefreshHours: Number(settings.autoRefreshHours ?? 6),
        throttleMinutes: settings.throttleMinutes,
        timeoutMs: settings.timeoutMs,
        filterCatalog: settings.filterCatalog,
        autoConfigure: settings.autoConfigure,
      },
      throttleRemainingMs: Math.max(0, settings.throttleMinutes * 60000 - (Date.now() - lastProbeClock())),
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

      // [@ 2026-10-24T13:05:00+08:00 | 定时刷新健康数据,不依赖前端 | 修复 | index.js#L1140-L1160]
      // 现状：/auto 由客户端调用，面板一整天不开就永远不刷新 —— 实测 lastRunAt 陈旧 810 分钟，
      // 选择器一直沿用旧结论（把已恢复的模型继续隐藏）。这里在宿主侧兜底。
      const refreshHours = Number(settings.autoRefreshHours ?? 6)
      if (Number.isFinite(refreshHours) && refreshHours > 0) {
        const tickRefresh = () => {
          try {
            if (prefCache.healthScan === false) return
            if (running) return
            if (Date.now() - lastProbeClock() < refreshHours * 3600_000) return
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
          if (!settings.autoTestOnSession || prefCache.healthScan === false) {
            return json(res, 200, { skipped: 'disabled', ...(await publicState()) })
          }
          // 方案 3 第三条触发：面板打开 / 会话开始都会打到这里。
          // 全量被节流或正在跑时，至少把「已选的那几个」复测一遍（1 token/个），
          // 让「当前可用」不会停在 6 小时前的旧结论上。
          if (running) {
            void probePetPool('ui').catch(() => {})
            return json(res, 200, { skipped: 'running', ...(await publicState()) })
          }
          const age = Date.now() - lastProbeClock()
          if (age < settings.throttleMinutes * 60000) {
            void probePetPool('ui').catch(() => {})
            return json(res, 200, { skipped: 'throttled', ...(await publicState()) })
          }
          void startProbe()
          json(res, 200, { ran: true, ...(await publicState()) })
        }),
      })

      const disposeToggle = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/toggle`,
        handler: guard(async (req, res) => {
          const body = (await readJson(req)) ?? {}
          await ensureLoaded()
          // 批量：默认池（全部可用模型）里一次勾掉/恢复多个模型，
          // 每行单独发一次请求会让面板在几百个模型上来回抖。
          const batch = Array.isArray(body.keys)
          let keys
          if (batch) {
            if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'enabled is required' })
            keys = body.keys.map((raw) => String(raw)).filter((raw) => splitPoolKey(raw))
          } else {
            if (typeof body.providerId !== 'string' || typeof body.modelId !== 'string' || typeof body.enabled !== 'boolean') {
              return json(res, 400, { error: 'providerId, modelId and enabled are required' })
            }
            keys = [body.providerId + '/' + body.modelId]
          }
          const enabled = body.enabled
          // 关掉一个从未探测过的模型也必须生效：引擎只在有健康记录的模型上落闸，
          // 先补一条诚实的「未探测」记录（state unknown / checkedAt 0）。
          if (!enabled) seedModelRecords(keys)
          const outcome = await engine.setGlobal(keys, enabled)
          if (outcome.ok === false) return json(res, 400, { error: outcome.error ?? 'toggle failed' })
          if (outcome.persistError) return json(res, 500, { error: 'state save failed: ' + outcome.persistError })
          // 用户主动开关：可见集合变了就必须立刻反映到输入框选择器（探测路径仍走 15s 合并）。
          notifyCatalogChanged({ immediate: true })
          const verified = outcome.verified ?? []
          const failed = outcome.failed ?? []
          const pending = outcome.pending ?? []
          const retried = outcome.retried ?? []
          if (batch) {
            return json(res, 200, {
              ok: true,
              applied: Array.isArray(outcome.applied) ? outcome.applied.length : 0,
              enabled,
              verified,
              failed,
              pending,
              retried,
              invalid: outcome.invalid ?? [],
              ...poolSnapshot(SESSION_POOL),
            })
          }
          return json(res, 200, { ...(await publicState()), verified, failed, pending, retried })
        }),
      })

      // 外部应用模型子集：GET 读候选与已选，POST 覆盖写入。
      // [@ 2026-10-26T00:12:00+08:00 | 外部应用模型池接口,健康准入 | 项目 | index.js#L1200-L1250]
      const disposePet = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/pet`,
        handler: guard(async (req, res) => {
          await ensureLoaded()
          if ((req.method ?? 'GET').toUpperCase() === 'GET') {
            // 方案 3 第四条触发：外部应用（external-app）每 5 分钟会读一次这个接口，
            // 借这次读顺手把已选模型复测一遍（60 秒节流），外部应用自身不需要任何检测逻辑。
            void probePetPool('read').catch(() => {})
            return json(res, 200, petSnapshot())
          }
          const body = (await readJson(req)) ?? {}
          if (!Array.isArray(body.models) || body.models.some((key) => typeof key !== 'string')) {
            return json(res, 400, { error: 'models must be an array of "provider/model"' })
          }
          // 0.3.2：外部应用改用默认池（= 全部可用模型），这里不再保存「选中名单」。
          // 明确回 applied:false，而不是假装写成功 —— 静默吞掉写入会让调用方以为还管着池子。
          ctx.logger?.warn?.(
            'model-health: /pet 写入已废弃（外部应用现在使用默认池，模型开关请用 /toggle），本次未应用',
          )
          return json(res, 200, {
            ok: true,
            deprecated: true,
            applied: false,
            message: 'the pet pool is gone: external apps use the default pool (all enabled models); use /toggle to switch a model off',
            ...petSnapshot(),
          })
        }),
      })

      // [@ 2026-12-07T14:05:00+08:00 | 通用模型池 CRUD,搜索/筛选/批量选择的数据面 | 项目 | index.js#pools]
      // 就该是「一个池名 + 一串 provider/model」。`pet` 只是其中一个保留池名，
      // 所以外部应用、某个项目、某台机器都能用同一套接口拿到自己的受限候选。
      // GET  ?name=<pool>   → 池快照（候选 + 已选 + 每个模型的状态）
      // GET  （无 name）    → 所有池的名称与规模
      // POST { name, models?|add?|remove?, autoMode?, enforce?, tierLock?, workspace?, delete? }
      const disposePools = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/pools`,
        handler: guard(async (req, res) => {
          await ensureLoaded()
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') {
            let name = ''
            try {
              name = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('name') ?? ''
            } catch {}
            if (!name) {
              const list = Object.values(pools()).map((pool) => {
                const isDefault = pool.name === SESSION_POOL
                const counts = engine.rows(pool.name).counts
                return {
                  name: pool.name,
                  label: pool.label,
                  // 默认池没有成员名单，它的「个头」就是当前打开的模型数；
                  // 报 0 会让标签页看起来像坏了。
                  count: isDefault ? counts.enabledCount : pool.models.length,
                  memberCount: counts.memberCount,
                  enabledCount: counts.enabledCount,
                  availableCount: counts.availableCount,
                  disabledCount: counts.disabledCount,
                  autoDisabledCount: counts.autoDisabledCount,
                  manualDisabledCount: counts.manualDisabledCount,
                  default: isDefault,
                  autoMode: pool.autoMode === true,
                  enforce: pool.enforce === true,
                  restrictWhenEmpty: pool.restrictWhenEmpty === true,
                  tierLock: pool.tierLock ?? 'prefer',
                  reserved: RESERVED_POOLS.includes(pool.name),
                  updatedAt: pool.updatedAt,
                }
              })
              return json(res, 200, {
                ok: true,
                pools: list,
                defaultPool: settings.pool?.defaultPool ?? SESSION_POOL,
                bindings: state.bindings ?? {},
              })
            }
            if (!isPoolName(name)) return json(res, 400, { error: 'invalid pool name' })
            // 读池时顺手复测已选模型（60 秒节流），与 /pet 一致：只读不写配置
            void probePetPool('read').catch(() => {})
            return json(res, 200, poolSnapshot(name))
          }

          const body = (await readJson(req)) ?? {}
          const name = typeof body.name === 'string' ? body.name : ''
          if (!isPoolName(name)) return json(res, 400, { error: 'invalid pool name' })
          if (body.delete === true) {
            const outcome = await deletePoolByName(name)
            if (!outcome.ok) return json(res, 400, outcome)
            return json(res, 200, outcome)
          }
          const action = typeof body.action === 'string' ? body.action : ''
          const membershipWrite = Array.isArray(body.models) || Array.isArray(body.add) || Array.isArray(body.remove)
          // 默认池 = 全部可用模型，没有成员名单可写；要排除模型就把它关掉（/toggle）。
          if (name === SESSION_POOL && (membershipWrite || action === 'add' || action === 'remove')) {
            return json(res, 400, {
              error: 'the default pool has no membership list; switch a model off with /toggle instead',
            })
          }
          if (action) {
            if (!POOL_ACTIONS.has(action)) return json(res, 400, { error: 'unknown pool action' })
            const keys = Array.isArray(body.keys) ? body.keys : []
            const outcome = await runPoolAction(name, action, keys, { why: body.why })
            if (outcome.ok === false) return json(res, 400, outcome)
            // 用户主动改池子：选择器/面板必须立刻看到新事实。
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, action, changed: [action] })
            return json(res, 200, { ok: true, ...outcome, ...poolSnapshot(name) })
          }
          const updated = await applyLegacyPoolUpdate(name, body)
          if (updated.ok === false) return json(res, 400, updated)
          if (updated.changed.length > 0) {
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, changed: updated.changed })
            // 新进池的模型立刻验一次，避免刚勾上就是个坏的（默认池不走这里）
            if (name !== SESSION_POOL && (updated.changed.includes('add') || updated.changed.includes('models'))) {
              void probePetPool('pool-change', poolOf(name).models).catch(() => {})
            }
          }
          return json(res, 200, { ok: true, ...poolSnapshot(name) })
        }),
      })

      // 会话内「模型已自动切换」状态：只读，供输入框上方的小提示条使用。
      // 数据来源是 failover 每次切换时打的 note（onSwitch 回调），不额外探测。
      const disposeSwitchStatus = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/switch-status`,
        handler: guard(async (req, res) => {
          await ensureLoaded()
          let sessionId = ''
          try {
            sessionId = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('sessionId') ?? ''
          } catch {}
          // 解析真实池名（bound 只是「手选」，pool 是「最终生效」）：
          // 会话可能通过默认池 / 工作区规则拿到池，菜单要能如实显示。
          let cwd = ''
          try {
            const sessions = ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined)
            const session = sessionId && sessions?.get ? await sessions.get(sessionId) : undefined
            cwd = String(session?.header?.cwd ?? '')
          } catch {}
          const resolved = poolForSession({ session: { id: sessionId, header: { cwd } } })
          const snapshot = switchSnapshot(sessionId)
          return json(res, 200, {
            ok: true,
            sessionId: sessionId || null,
            enabled: snapshot.enabled,
            last: snapshot.last,
            history: snapshot.history,
            // 默认池 = 全部可用模型（`session` 是不做任何限制的保留池）。
            // 对外统一回报 null，UI 会显示成「全部可用模型」，避免用户以为
            // 默认被某个自定义池限制住了。
            pool: (() => {
              const name = failover?.poolScopeForSession?.(sessionId)?.name ?? resolved?.name ?? null
              return name === SESSION_POOL ? null : name
            })(),
            // 显式绑定（用户在这个会话里手选的池）。与 `pool` 的区别：
            // `pool` 是解析后的最终结果（可能来自默认池/工作区规则），`bound` 只代表手选。
            bound: (sessionId && state.bindings?.[sessionId]) || null,
          })
        }),
      })

      // [@ 2026-11-05T00:42:00+08:00 | 外部应用回写实测耗时,形成实测闭环 | 项目 | index.js#L1407-L1435 | 关联:index.js#L366-L400]
      // external-app 每成功跑完一轮会把它真正花的时间报过来。这是比任何探测都硬的证据：
      // 探测是"实验室里测的"，这个是"真跑完一轮之后测到的"。
      // 只收 key + ms，不接受"标坏"——坏由现有冷却机制管，这里只管快慢。
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/speed`,
        handler: guard(async (req, res) => {
          if ((req.method ?? 'GET').toUpperCase() !== 'POST') return json(res, 405, { error: 'method not allowed' })
          const body = (await readJson(req)) ?? {}
          const key = String(body.key ?? '').trim()
          const ms = Number(body.ms ?? 0)
          // 上限 10 分钟：超过这个数的"成功"大概率是计时错了，收进来只会污染排序
          if (!key || !(ms > 0) || ms > 10 * 60 * 1000) return json(res, 400, { error: 'bad key/ms' })
          await ensureLoaded()
          if (!state.speeds || typeof state.speeds !== 'object') state.speeds = {}
          state.speeds[key] = { ms: Math.round(ms), at: Date.now() }
          // 只留最近 200 条，避免状态文件无限膨胀
          const rows = Object.entries(state.speeds).sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
          if (rows.length > 200) state.speeds = Object.fromEntries(rows.slice(0, 200))
          void saveState().catch(() => {})
          return json(res, 200, { ok: true })
        }),
      })

      // [@ 2026-12-07T14:50:00+08:00 | pet-scope 去硬编码,改为池解析结果 | 重构 | index.js#pet-scope]
      // 旧实现直接读 `~/external-app/state.json`：那是**本机对接**，不是通用能力。
      // 现在只回答「这个会话被哪个池管着、要不要强制 Auto / 锁选择器」，
      // 池的来源是用户配置（bindings / rules / workspaceBindings / 默认池）。
      // 没配任何池 → pool=null、forced=false，行为与上游完全一致。
      // `pet` 字段保留只为兼容旧客户端（external-app 的探活逻辑读它）。
      ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/pet-scope`,
        handler: guard(async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          let cwd = ''
          let hadSessions = false
          let hadSession = false
          try {
            const sessions = ctx.sessions ?? (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined)
            hadSessions = Boolean(sessions?.get)
            const session = sessionId && sessions?.get ? await sessions.get(sessionId) : undefined
            hadSession = Boolean(session)
            cwd = String(session?.header?.cwd ?? '')
          } catch {}
          const resolved = poolForSession({ session: { id: sessionId, header: { cwd } } })
          const fromRequest = failover?.poolScopeForSession?.(sessionId)
          const rawPool = fromRequest?.name ?? resolved.name ?? null
          // 默认池（session）= 全部可用模型，对外统一报 null，不制造「被某个池限制住」的错觉。
          const pool = rawPool === SESSION_POOL ? null : rawPool
          const enforce = fromRequest ? fromRequest.enforce === true : resolved.enforce === true
          const autoMode = resolved.autoMode === true
          json(res, 200, {
            ok: true,
            // 兼容字段：旧的外部应用客户端只看 `pet`（= 由默认池接管）
            pet: rawPool === SESSION_POOL,
            pool,
            matchedBy: resolved.matchedBy,
            enforce,
            autoMode,
            forced: autoMode || enforce,
            configured: Boolean(pool),
            cwd,
            hadSessions,
            hadSession,
          })
        }),
      })

      // 只读诊断：报告关键服务在当前宿主里是否注册
      // [@ 2026-10-22T02:57:00+08:00 | failover状态路由,GET读/POST调 | 项目 | index.js#L1128-L1150 | 关联:failover.js#L1]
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
          // 单一事实来源：开关落盘在 state.prefs。
          // 旧调用点直接 POST {enabled} 时也要同步，否则重启后 prefs 会把开关翻回去。
          if (typeof body.enabled === 'boolean') applyPrefs({ failover: body.enabled }, { persist: true })
          return json(res, 200, { ok: true, ...failover.update(body) })
        }),
      })

      // [@ 2026-10-22T03:18:00+08:00 | Auto模式开关,输入框模型选择器,会话级意图 | 项目 | index.js#L996-L1020 | 关联:failover.js#setAuto]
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

      // [@ 2026-10-22T18:26:00+08:00 | 自动续写状态路由,限次调整,问题B | 项目 | index.js#L1055-L1085 | 关联:auto-continue.js#status]
      // max-tokens 自动续写：GET 读开关/限次/续写链/最近动作，POST 运行时调整（不落盘）
      const disposeAutoContinue = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/auto-continue`,
        handler: guard(async (req, res) => {
          if (!autoContinue) return json(res, 200, { ok: false, reason: 'auto-continue-unavailable' })
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') return json(res, 200, { ok: true, ...autoContinue.status() })
          const body = (await readJson(req)) ?? {}
          if (typeof body.enabled === 'boolean') applyPrefs({ autoContinue: body.enabled }, { persist: true })
          return json(res, 200, { ok: true, ...autoContinue.update(body) })
        }),
      })

      // [@ 2026-12-09T14:10:00+08:00 | 换模型窗口地板可实测,只读探测,不污染真实计数 | 增强 | index.js#L2689 | 关联:README.md#上下文安全0.3.4]
      // 事故复现口径：给定「当前上下文 + 余量」，看这台机器上真实的模型目录里会挑谁。
      // 只读：不写配置、不改开关、不发模型请求；探测期间的 stats 计数在返回前还原，
      // 免得把一次诊断算成一次真实切换（排障时 windowFiltered 之类必须是真实流量）。
      const countersOf = () => {
        const live = failover?.stats
        if (!live || typeof live !== 'object') return null
        // 深一层：recent/errorCodes 是引用类型，浅拷贝会让探测期间的写入漏回活对象。
        return {
          plain: { ...live },
          errorCodes: { ...(live.errorCodes ?? {}) },
          recent: Array.isArray(live.recent) ? live.recent.slice() : [],
        }
      }
      const restoreCounters = (snapshot) => {
        const live = failover?.stats
        if (!snapshot || !live || typeof live !== 'object') return
        Object.assign(live, snapshot.plain)
        live.errorCodes = snapshot.errorCodes
        live.recent = snapshot.recent
      }
      const disposeProbePick = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/probe/pick`,
        handler: guard(async (req, res) => {
          if (!failover) return json(res, 200, { ok: false, reason: 'failover-unavailable' })
          let url
          try {
            url = new URL(req.url ?? '/', 'http://127.0.0.1')
          } catch {
            url = new URL('http://127.0.0.1/')
          }
          const q = url.searchParams
          const provider = q.get('provider')
          const model = q.get('model')
          if (!provider || !model) {
            return json(res, 400, { ok: false, error: 'provider and model are required' })
          }
          const num = (name) => {
            const value = Number(q.get(name))
            return Number.isFinite(value) && value > 0 ? value : 0
          }
          const contextTokens = num('contextTokens')
          const hardWindow = Math.max(num('hardWindow'), contextTokens)
          const minWindow = num('minWindow') || headroomFloor(hardWindow, failover.config?.windowHeadroomTokens)
          const options = {
            minWindow,
            hardWindow,
            ...(q.get('otherProviders') === '1' ? { otherProvidersOnly: true } : {}),
            ...(q.get('includeCurrent') === '1' ? { includeCurrent: true } : {}),
          }
          const before = countersOf()
          let picked
          try {
            picked = await failover.pickRoute({ provider, model }, options)
          } finally {
            restoreCounters(before)
          }
          const explain = String(q.get('explain') ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
            .map((key) => {
              const at = key.indexOf('/')
              if (at <= 0) return { key, unknown: true }
              return { key, ...failover.infoOf(key.slice(0, at), key.slice(at + 1)) }
            })
          return json(res, 200, {
            ok: true,
            request: { current: { provider, model }, contextTokens, hardWindow, minWindow, options },
            picked: picked ?? null,
            pickedInfo: picked ? failover.infoOf(picked.provider, picked.model) : null,
            explain,
            note: 'read-only probe: stats counters are restored after the call',
          })
        }),
      })

      // 功能总开关：自动切换 / 失败后自动续写 / 定时健康检测。
      // 三个都能「开」也能「关」，关掉只影响本插件行为，不改宿主的任何设置。
      const disposePrefs = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/prefs`,
        handler: guard(async (req, res) => {
          await ensureLoaded()
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') return json(res, 200, { ok: true, prefs: prefsOf() })
          const body = (await readJson(req)) ?? {}
          const patch = {}
          for (const key of Object.keys(PREF_DEFAULTS)) {
            if (typeof body[key] === 'boolean') patch[key] = body[key]
          }
          if (Object.keys(patch).length === 0) {
            return json(res, 400, { ok: false, error: 'nothing to update', prefs: prefsOf() })
          }
          const prefs = applyPrefs(patch, { persist: true })
          ctx.emit?.('model-health/prefs', prefs)
          return json(res, 200, { ok: true, prefs })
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
          // [@ 2026-11-13T22:46:00+08:00 | diag误报修复,not-injected分流,探测边界显式化 | 修复 | index.js#L1638-L1656 | 关联:index.js#L37]
          // 本插件只注入 llm/webServer/sessions，ctx.get 对其它名字必然返回 undefined。
          // 旧实现一律记为 missing，把「看不见」误报成「不存在」（2026-11-13 升级 rc.3 时
          // 据此误判 subagent / agentTeam 缺失，实际 fibers 端点 total: 0 证明两者 ACTIVE）。
          const injected = new Set(inject)
          const services = {}
          for (const name of names) {
            if (!injected.has(name)) {
              services[name] = 'not-injected'
              continue
            }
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
          // 显式暴露探测边界：不在 injected 里的服务 / loader，本端点根本看不见，
          // 读到 null 或 not-injected 时不要当成插件缺失（缺失以 /fibers 的 total 为准）。
          json(res, 200, {
            at: Date.now(),
            pid: process.pid,
            injected: [...inject],
            loaderVisible: injected.has('loader'),
            services,
            entryCount: entries,
            entryStates,
          })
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
          // [@ 2026-12-06T01:30:00+08:00 | fibers可寻址,支持limit/grep只读筛选 | 增强 | index.js#L2169 | 关联:AGENTS.md#L19-19]
          // 原先硬编码 slice(0,120)：排障时看不到后段 fiber（例如 preset 挂载的压缩引擎），
          // 只能靠猜。现在默认仍是 120，可用 ?limit=N 放大，?grep=正则 只保留匹配行。
          const limitMatch = /[?&]limit=(\d+)/.exec(String(req.url ?? ''))
          const limit = limitMatch ? Math.min(5000, Math.max(1, Number(limitMatch[1]))) : 120
          const grepMatch = /[?&]grep=([^&]+)/.exec(String(req.url ?? ''))
          let out = rows
          if (grepMatch) {
            let re = null
            try { re = new RegExp(decodeURIComponent(grepMatch[1]), 'i') } catch { re = null }
            if (re) out = rows.filter((row) => re.test(String(row.plugin ?? '')) || re.test(String(row.error ?? '')))
          }
          json(res, 200, { at: Date.now(), pid: process.pid, total: rows.length, matched: out.length, limit, probe, fibers: out.slice(0, limit) })
        }),
      })

      // [@ 2026-12-06T13:12:00+08:00 | 只读暴露 bili 压缩闸门遥测 | 增强 | index.js#L2185 | 关联:AGENTS.md#L19]
      // bili 的 dsh-compaction-gate 把「运行时 preset 覆盖」写进 globalThis，不写日志。
      // 没有这个只读口，“ops-ptc 这类运行时注册的 preset 到底有没有被改写”只能靠猜；
      // 有了它，runtimeWrapped / runtime[] 就是可直接复核的证据（不触发任何写操作）。
      const disposeCompactionGate = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/compaction-gate`,
        handler: guard(async (req, res) => {
          json(res, 200, {
            at: Date.now(),
            pid: process.pid,
            verdict: globalThis.__BILI_DSH_COMPACTION_VERDICT__ ?? null,
            telemetry: globalThis.__BILI_DSH_COMPACTION_GATE_TELEMETRY__ ?? null,
          })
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
                  // 可见状态的签名（座位/按钮/锁/按钮尺寸）。轮询只在这个值变了时才写盘，
                  // 所以它为 null 说明这次不是轮询，或者采集时还没拿到 DOM。
                  state: typeof detail.state === 'string' ? detail.state.slice(0, 200) : null,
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

      // [@ 2026-11-08T18:55:00+08:00 | 模型健康侧桥,全目录健康模型,honcho限流兜底 | 项目 | index.js#L1776-L1900 | 关联:index.js#L392-L436,external-app/workspace/honcho-main/model_router.py]
      // 老板 18:48：「为什么不在模型健康里加侧模型桥」——对。289 个模型的目录、健康判据、
      // 跨供应商切换顺序都在这个插件里，桥就该长在这儿，不该在外部应用插件里另抄一份池。
      // 用途：honcho 这类独立进程只有一个 OpenAI 兼容入口，原本只接了 18901 的免费模型
      // （22 个、实测 11 个能干活）。免费网关一限流，整条记忆链就断。这里补一个
      // 走宿主 ctx.llm 的入口，直接用本插件已经探好的健康候选（petCandidates，64 个），
      // 用户勾的外部应用池优先、其余按健康排序；沿用上次跑通的模型，报错再自动换，第一个成功的就返回。
      // 消息形态与 plugin:dsh-model-health 探测请求一致：role 是 API 协议要求的 user，
      // source.kind 明确标成系统/插件发起，绝不冒充真人用户。
      // 桥候选：默认是「池内已选（可用）+ 全部可用候选」的并集；
      // 若 settings.bridge.pool 指定了池名，则**只**从该池取 —— 这样调用方
      // （honcho、外部应用、任何本地服务）能用池精确控制「哪几个模型可被借走」。
      const bridgePoolName = () => {
        const name = typeof settings.bridge?.pool === 'string' ? settings.bridge.pool.trim() : ''
        return name && pools()[name] ? name : ''
      }
      const bridgeCandidates = () => {
        const name = bridgePoolName()
        if (!name) {
          const seen = new Set()
          const out = []
          for (const item of [...petPool(), ...petCandidates()]) {
            if (seen.has(item.key)) continue
            if (item.usable === false) continue
            seen.add(item.key)
            out.push(item)
          }
          return out
        }
        // Named pool: only members the engine says are dispatchable from this
        // pool (local pauses + global gates + fresh evidence all applied).
        return engine
          .rows(name)
          .rows.filter((row) => row.usable === true && row.enabled === true && row.inPool !== false)
          .map((row) => ({
            key: row.key,
            provider: row.provider,
            model: row.model,
            latencyMs: row.latencyMs ?? 0,
            checkedAt: row.checkedAt,
            usable: true,
            tier: row.tier,
            rank: row.rank,
            score: row.score,
            reason: '',
          }))
      }
      // 侧桥当前在位的健康模型：沿用上次跑通的模型，只有报错/失效才自动切换。
      // 不再按请求轮转起点（一次对话里每隔几轮就换上游会吃不到 KV 缓存，工具调用也忽好忽坏）。
      let bridgeActive = ''
      const bridgeFailedUntil = new Map()
      const BRIDGE_FAIL_COOLDOWN_MS = 60000
      const BRIDGE_MAX_TRIES = 6
      const BRIDGE_TIMEOUT_MS = 45000
      // 单次要 45s，乘 6 个候选就是 270s，贴着调用方（路由 300s）的脖子。
      // 给整次请求一个总预算：超了就不再换候选，如实回错误，别让上游干等。
      const BRIDGE_TOTAL_MS = 120000

      // 面板要看「侧桥到底在不在干活」。这些计数只活在本次插件生命周期里，
      // 不落盘——重启归零是诚实的，比留一份不知道多久以前的数字好。
      const bridgeStats = {
        since: Date.now(),
        calls: 0,
        ok: 0,
        failed: 0,
        degraded: 0,
        jsonRequests: 0,
        toolRequests: 0,
        toolCalls: 0,
        lastModel: '',
        lastAt: 0,
        lastLatencyMs: 0,
        lastError: '',
        byModel: new Map(),
      }
      const noteBridge = (kind, route, extra = {}) => {
        if (kind === 'ok') {
          bridgeStats.ok += 1
          bridgeStats.lastModel = route?.key ?? ''
          bridgeStats.lastAt = Date.now()
          if (typeof extra.latencyMs === 'number') bridgeStats.lastLatencyMs = extra.latencyMs
          if (extra.degraded) bridgeStats.degraded += 1
          if (extra.tools) {
            bridgeStats.toolRequests += 1
            bridgeStats.toolCalls += extra.tools
          }
          if (extra.json) bridgeStats.jsonRequests += 1
          const prev = bridgeStats.byModel.get(route?.key ?? '') ?? { ok: 0, fail: 0 }
          prev.ok += 1
          bridgeStats.byModel.set(route?.key ?? '', prev)
        } else {
          bridgeStats.failed += 1
          bridgeStats.lastError = String(extra.why ?? '').slice(0, 200)
          const prev = bridgeStats.byModel.get(route?.key ?? '') ?? { ok: 0, fail: 0 }
          prev.fail += 1
          bridgeStats.byModel.set(route?.key ?? '', prev)
        }
      }

      const markBridgeFailed = (key) => {
        if (!key) return
        bridgeFailedUntil.set(key, Date.now() + BRIDGE_FAIL_COOLDOWN_MS)
        if (bridgeActive === key) bridgeActive = ''
      }
      const markBridgeOk = (key) => {
        if (!key) return
        bridgeActive = key
        bridgeFailedUntil.delete(key)
      }

      const bridgeRoutes = (preferred) => {
        const ordered = bridgeCandidates()
        if (!ordered.length) return []
        const now = Date.now()
        const cooling = (key) => (bridgeFailedUntil.get(key) ?? 0) > now
        const requested = preferred && ordered.some((r) => r.key === preferred) ? preferred : ''
        const sticky =
          bridgeActive && ordered.some((r) => r.key === bridgeActive) && !cooling(bridgeActive) ? bridgeActive : ''
        const headKey = requested || sticky
        const head = headKey ? ordered.find((r) => r.key === headKey) : null
        const rest = ordered.filter((r) => r.key !== headKey)
        // 明确指定的模型优先，其次沿用上次跑通的在岗模型；其余按健康排序补位。
        // 刚报过错的排到后面（至少还有别的候选时），避免每个请求都先撞同一个错。
        const fresh = rest.filter((r) => !cooling(r.key))
        const stale = rest.filter((r) => cooling(r.key))
        const routes = [...(head ? [head] : []), ...fresh, ...stale]
        return routes.slice(0, BRIDGE_MAX_TRIES)
      }

      const bridgeMessages = (body) => {
        const asText = (m) => {
          let text
          if (typeof m?.content === 'string') text = m.content
          else if (Array.isArray(m?.content)) text = m.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n')
          else text = String(m?.content ?? '')
          // tool loop 回灌的工具结果 / 助手历史都压成 user 文本块，
          // 标明来源，别让模型把工具结果误当成用户新指令。
          if (m?.role === 'tool') return '[tool result' + (m?.tool_call_id ? ' ' + m.tool_call_id : '') + '] ' + text
          if (m?.role === 'assistant') return '[previous assistant] ' + text
          return text
        }
        const msgs = (Array.isArray(body?.messages) ? body.messages : []).map((m) =>
          createUserMessage({
            content: [{ type: 'text', text: asText(m) }],
            source: { kind: 'plugin:dsh-model-health' },
          }),
        )
        if (!msgs.length) {
          msgs.push(createUserMessage({ content: [{ type: 'text', text: 'ping' }], source: { kind: 'plugin:dsh-model-health' } }))
        }
        if (body?.response_format?.type === 'json_object') {
          msgs[0] = createUserMessage({
            content: [
              {
                type: 'text',
                text: 'Return exactly one valid JSON object. No markdown fences, no prose, no explanation.\n\n' + (msgs[0].content?.[0]?.text ?? ''),
              },
            ],
            source: { kind: 'plugin:dsh-model-health' },
          })
        }
        return msgs
      }

      // OpenAI tools（{type:'function', function:{name,description,parameters}}）
      // → 宿主 dsh-llm 的扁平 tool（{name,description,parameters}）。
      // honcho 的 dialectic 靠 tool calling 查记忆；侧桥不接这层，
      // 主网关挂了以后 dialectic 就只能拿到纯文本，等于半残。
      // 不映射 tool_choice：宿主侧字段名/取值未确认，传错会让整批候选报错。
      const bridgeTools = (body) => {
        if (!Array.isArray(body?.tools) || !body.tools.length) return undefined
        const tools = body.tools
          .map((t) => {
            const f = t?.function ?? t
            if (!f || typeof f.name !== 'string' || !f.name) return null
            return {
              name: f.name,
              description: String(f.description ?? ''),
              parameters: f.parameters ?? { type: 'object', properties: {} },
            }
          })
          .filter(Boolean)
        return tools.length ? tools : undefined
      }

      // json_object 的硬标准：能解析、且是对象。不猜 finish reason，只看结果。
      const isJsonObject = (text) => {
        const raw = String(text ?? '').trim()
        if (!raw) return false
        try {
          const parsed = JSON.parse(raw)
          return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        } catch {
          return false
        }
      }

      const bridgeCall = async (route, body, messages) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), BRIDGE_TIMEOUT_MS)
        if (typeof timer.unref === 'function') timer.unref()
        const tools = bridgeTools(body)
        let text = ''
        let failure = ''
        // index → {id,name,arguments}；流式工具调用是逐个 delta 拼出来的
        const calls = new Map()
        const collect = (c) => {
          const idx = Number.isInteger(c.index) ? c.index : 0
          const prev = calls.get(idx) ?? { id: '', name: '', arguments: '' }
          if (typeof c.id === 'string' && c.id) prev.id = c.id
          if (typeof c.name === 'string' && c.name) prev.name = c.name
          if (typeof c.argumentsDelta === 'string') prev.arguments += c.argumentsDelta
          if (typeof c.arguments === 'string' && !prev.arguments) prev.arguments = c.arguments
          calls.set(idx, prev)
        }
        try {
          for await (const chunk of ctx.llm.stream({
            provider: route.provider,
            model: route.model,
            messages,
            maxTokens: Math.max(16, Math.min(Number(body?.max_tokens) || 1024, 16000)),
            ...(tools ? { tools } : {}),
            signal: controller.signal,
            // 本桥自己按健康顺序逐个切换，别让 stream guard 在同一条流里再切一次
            [PROBE_FLAG]: true,
          })) {
            if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
            else if (chunk?.type === 'tool-call-delta') collect(chunk)
            else if (chunk?.type === 'tool-call') collect(chunk)
            else if (chunk?.type === 'block-end' && chunk.block?.type === 'tool-call') collect(chunk.block)
            else if (chunk?.type === 'finish') {
              const kind = chunk.reason?.kind ?? 'stop'
              if (kind === 'error' || kind === 'aborted') {
                failure = String(chunk.reason?.failure?.message ?? chunk.reason?.failure?.code ?? kind).slice(0, 200)
              }
            }
          }
        } catch (error) {
          failure = String(error?.message ?? error).slice(0, 200)
        } finally {
          clearTimeout(timer)
        }
        if (failure) return { ok: false, why: failure }
        let content = text.trim()
        const wantsJson = body?.response_format?.type === 'json_object'
        if (wantsJson) {
          content = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
        }
        // 按 id+name 去重（delta 与完整块可能都来一遍）。
        // [@ 2026-11-09T12:36:00+08:00 | 工具参数非法即判失败,不再塞空对象 | 修复 | index.js#L1906-L1940]
        // 以前参数不是合法 JSON 就偷偷塞 '{}'：上游拿到空参数只会再错一次，
        // 错误被推到下一层，看起来"成功"实则空转。现在直接判失败换候选。
        const seen = new Set()
        const badArgs = []
        const toolCalls = [...calls.values()]
          .filter((c) => c.name)
          .filter((c) => {
            const key = c.id + '|' + c.name
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .map((c) => {
            const args = c.arguments.trim() || '{}'
            try {
              JSON.parse(args)
            } catch {
              badArgs.push(c.name)
            }
            return {
              id: c.id || 'call_' + randomUUID(),
              type: 'function',
              function: { name: c.name, arguments: args },
            }
          })
        if (badArgs.length) {
          return { ok: false, why: 'invalid tool arguments: ' + badArgs.join(',') }
        }
        if (!content && !toolCalls.length) return { ok: false, why: 'empty completion' }
        // [@ 2026-11-09T12:36:00+08:00 | json_object 必须可解析,半截 JSON 判失败 | 修复 | index.js#L1941-L1952]
        // 真机复现：max_tokens 压到 60 时模型只吐 `{"`，宿主按正常结束返回，
        // 桥把它当成功交给 honcho，deriver 拿去做结构化解析必然失败、白烧一次调用。
        // 不依赖 finish reason（各上游叫法不一），直接用"能不能解析"当硬标准。
        if (wantsJson && !toolCalls.length && !isJsonObject(content)) {
          return { ok: false, why: 'invalid json_object: ' + JSON.stringify(content.slice(0, 120)) }
        }
        return { ok: true, content, toolCalls }
      }

      // 侧桥「回答一次」集中在这里：挂载路径和本地转发器共用同一段逻辑。
      // 两个入口各自演化是最容易出「我的脚本能跑、我的应用不能」这类差异的地方。
      async function bridgeAnswer(body) {
        const startedAt = Date.now()
        bridgeStats.calls += 1
        const messages = bridgeMessages(body)
          const preferred = typeof body?.model === 'string' ? body.model : ''
          const wantsTools = Array.isArray(body?.tools) && body.tools.length > 0
          const wantsJson = body?.response_format?.type === 'json_object'
          const errors = []
          // 先挑结果再统一构造响应：带 tools 的请求如果模型不肯调工具，
          // 换下一个候选；全都不调才降级用纯文本（并标注 _bridge_degraded）。
          let chosen = null
          let degraded = null
          const deadline = Date.now() + BRIDGE_TOTAL_MS
          for (const route of bridgeRoutes(preferred)) {
            if (Date.now() > deadline) {
              errors.push('time budget exhausted after ' + errors.length + ' tries')
              break
            }
            const out = await bridgeCall(route, body, messages)
            if (!out.ok) {
              errors.push(route.key + ': ' + out.why)
              noteBridge('fail', route, { why: out.why })
              markBridgeFailed(route.key)
              continue
            }
            if (wantsTools && out.toolCalls.length === 0) {
              // 降级是给"只要文本"的请求兜底的。既要 json_object、又拿不到工具调用时，
              // 只有内容本身是合法 JSON 才允许降级，否则继续换候选——不能拿一段散文
              // 冒充 json_object 交回去。
              if (!degraded && (!wantsJson || isJsonObject(out.content))) degraded = { route, out }
              errors.push(route.key + ': no tool_calls')
              noteBridge('fail', route, { why: 'no tool_calls' })
              markBridgeFailed(route.key)
              continue
            }
            chosen = { route, out }
            markBridgeOk(route.key)
            break
          }
          const isDegraded = !chosen && !!degraded
          if (!chosen) chosen = degraded
          if (!chosen) {
            return {
              ok: false,
              status: 502,
              message: 'model-health bridge exhausted: ' + errors.slice(-3).join(' | '),
            }
          }
          const { route, out } = chosen
          noteBridge('ok', route, {
            latencyMs: Date.now() - startedAt,
            degraded: isDegraded,
            tools: out.toolCalls.length,
            json: wantsJson,
          })
          const hasTools = out.toolCalls.length > 0
          const message = {
            role: 'assistant',
            content: out.content || (hasTools ? null : ''),
            ...(hasTools ? { tool_calls: out.toolCalls } : {}),
          }
          const finishReason = hasTools ? 'tool_calls' : 'stop'
          const payload = {
            id: 'chatcmpl-' + randomUUID(),
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: route.key,
            choices: [{ index: 0, message, finish_reason: finishReason }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            _routed_model: route.key,
            ...(isDegraded ? { _bridge_degraded: true } : {}),
          }
          return { ok: true, payload }
        }

      const disposeBridge = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/bridge/v1/chat/completions`,
        handler: guard(async (req, res) => {
          // 侧桥是最容易被忽略的接入点（OpenAI SDK 直接指过来）。这里也登记，
          // 面板上就能看到「某应用通过侧桥在用」。
          touchHttp(req, new URL(req.url ?? '/', 'http://127.0.0.1'), 'bridge', 'bridge/chat')
          const body = (await readJson(req)) ?? {}
          const answer = await bridgeAnswer(body)
          if (!answer.ok) {
            return json(res, answer.status ?? 502, {
              error: { message: answer.message, type: 'upstream_unavailable' },
            })
          }
          return writeOpenAIResponse(res, answer.payload, body)
        }),
      })

      const disposeBridgeModels = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/bridge/v1/models`,
        handler: guard(async (_req, res) => {
          touchHttp(_req, new URL(_req.url ?? '/', 'http://127.0.0.1'), 'bridge', 'bridge/models')
          return json(res, 200, {
            object: 'list',
            // 只列真能被桥路由到的模型：`bridge.pool` 生效时这里同步收窄，
            // 调用方拿到什么就能用什么，不会出现「列表里有、真调不通」。
            data: bridgeCandidates().map((c) => ({ id: c.key, object: 'model', owned_by: 'model-health', latency_ms: c.latencyMs })),
          })
        }),
      })

      const disposeBridgeStats = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/bridge/stats`,
        handler: guard(async (_req, res) => {
          const cands = bridgeCandidates()
          const byProvider = new Map()
          for (const c of cands) {
            const name = c.provider ?? String(c.key).split('/')[0]
            byProvider.set(name, (byProvider.get(name) ?? 0) + 1)
          }
          const top = [...bridgeStats.byModel.entries()]
            .sort((a, b) => b[1].ok + b[1].fail - (a[1].ok + a[1].fail))
            .slice(0, 8)
            .map(([model, v]) => ({ model, ok: v.ok, fail: v.fail }))
          return json(res, 200, {
            healthy: cands.length,
            providers: [...byProvider.entries()]
              .map(([name, count]) => ({ name, count }))
              .sort((a, b) => b.count - a.count),
            uptimeMs: Date.now() - bridgeStats.since,
            calls: bridgeStats.calls,
            ok: bridgeStats.ok,
            failed: bridgeStats.failed,
            degraded: bridgeStats.degraded,
            jsonRequests: bridgeStats.jsonRequests,
            toolRequests: bridgeStats.toolRequests,
            toolCalls: bridgeStats.toolCalls,
            lastModel: bridgeStats.lastModel,
            lastAt: bridgeStats.lastAt,
            lastLatencyMs: bridgeStats.lastLatencyMs,
            lastError: bridgeStats.lastError,
            top,
          })
        }),
      })

      // 面板上的「测一下」按钮：真发一次最小请求，走和线上完全相同的路径。
      const disposeBridgeTest = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/bridge/test`,
        handler: guard(async (_req, res) => {
          bridgeStats.calls += 1
          const routes = bridgeRoutes('').slice(0, 3)
          if (!routes.length) {
            return json(res, 200, { ok: false, error: '候选为空：模型健康暂无可用模型' })
          }
          // 和线上一样按候选顺序试前 3 个：只试第一个的话，碰上单个模型空响应就会
          // 显示「没通」，但真实请求其实会换下一个跑通——那是假警报。
          const probe = { messages: [{ role: 'user', content: '只回复两个字符：ok' }], max_tokens: 24 }
          const msgs = bridgeMessages(probe)
          const errors = []
          for (const route of routes) {
            const t0 = Date.now()
            try {
              const out = await bridgeCall(route, probe, msgs)
              const latencyMs = Date.now() - t0
              if (!out.ok) {
                noteBridge('fail', route, { why: out.why })
                errors.push(route.key + ': ' + out.why)
                continue
              }
              noteBridge('ok', route, { latencyMs })
              return json(res, 200, {
                ok: true,
                model: route.key,
                latencyMs,
                content: String(out.content ?? '').slice(0, 120),
                tried: errors.length + 1,
              })
            } catch (failure) {
              errors.push(route.key + ': ' + String(failure?.message ?? failure))
            }
          }
          return json(res, 200, { ok: false, model: routes[0].key, error: errors.join(' | ') })
        }),
      })

      // ---- 本地转发器（OpenAI 兼容，独立端口） --------------------------------------
      // 用户 2026-12-08：「侧桥改造成跟 Our Free Model 插件里的本地转发一样」。
      // 与挂载在宿主端口下的 /bridge/v1 的区别：这里是**自己的端口、自己的 Key**，
      // 其它本地工具只要把 baseURL 指过来即可，不需要知道 DSH 的端口与鉴权 cookie。
      const lanAddresses = () => {
        const out = []
        for (const list of Object.values(networkInterfaces())) {
          for (const item of list ?? []) {
            if (item?.family === 'IPv4' && !item.internal) out.push(item.address)
          }
        }
        return out
      }
      // 必须先加载状态再建转发器：ensureLoaded 会**整体替换** state 对象，
      // 先写 state.bridge 再加载的话，写进去的 Key 和端口会随旧对象一起丢掉
      // （实测表现：面板有 Key，state.json 里没有 bridge，重启后 Key 又变了）。
      let forwarder = null
      let bridgeCfg = null
      let bridgeSetupError = ''
      const bridgeReady = ensureLoaded()
        .then(() => {
          if (!state.bridge || typeof state.bridge !== 'object' || Array.isArray(state.bridge)) state.bridge = {}
          bridgeCfg = state.bridge
          if (!bridgeCfg.key) bridgeCfg.key = generateKey()
          if (!bridgeCfg.lanKey) bridgeCfg.lanKey = generateKey()
          if (bridgeCfg.port === undefined || bridgeCfg.port === null) bridgeCfg.port = 0
          if (bridgeCfg.lanPort === undefined || bridgeCfg.lanPort === null) bridgeCfg.lanPort = 0
          if (bridgeCfg.lanEnabled === undefined) bridgeCfg.lanEnabled = false
          if (bridgeCfg.enabled === undefined) bridgeCfg.enabled = settings.bridge?.enabled !== false

          forwarder = createForwarder({
            complete: (body) => bridgeAnswer(body),
            models: () =>
              bridgeCandidates().map((c) => ({ id: c.key, object: 'model', owned_by: 'model-health', latency_ms: c.latencyMs })),
            onRequest: ({ lane, client, payload, latencyMs }) => {
              // 转发器同样登记接入方：否则「谁在用」会漏掉最大的一类调用者。
              touchConsumer({
                id: client || 'forwarder-' + lane,
                kind: client ? 'app' : 'unknown',
                channel: 'bridge',
                label: client ? '' : '本地转发（未自报身份）',
                action: 'forwarder/' + lane,
              })
              const route = splitPoolKey(payload?.model ?? '')
              if (route) noteBridge('ok', route, { latencyMs, lane })
            },
            onBound: (lane, port) => {
              // 把真实端口落盘，重启后仍绑同一个端口，其它工具的 base URL 不用改。
              if (!port || !bridgeCfg) return
              if (lane === 'local' && Number(bridgeCfg.port) === 0) {
                bridgeCfg.port = port
                void saveState().catch(() => {})
              }
              if (lane === 'lan' && Number(bridgeCfg.lanPort) === 0) {
                bridgeCfg.lanPort = port
                void saveState().catch(() => {})
              }
            },
            logger: ctx.logger,
          })
          forwarder.apply(bridgeCfg)
          void saveState().catch(() => {})
        })
        .catch((error) => {
          bridgeSetupError = String(error?.message ?? error)
          ctx.logger?.warn?.(`[model-health] forwarder setup failed: ${bridgeSetupError}`)
        })

      const bridgeView = () => {
        if (!forwarder || !bridgeCfg) {
          return { ok: false, error: bridgeSetupError || 'forwarder is starting', listening: false, candidates: 0 }
        }
        const snapshot = forwarder.status()
        const lan = lanAddresses()
        const boundLan = snapshot.bound.lan
        return {
          ok: true,
          enabled: snapshot.enabled,
          port: snapshot.port,
          listening: snapshot.listening.local,
          boundPort: snapshot.bound.local,
          baseUrl: snapshot.listening.local ? `http://127.0.0.1:${snapshot.bound.local}/v1` : '',
          key: snapshot.key,
          keyMasked: maskKey(snapshot.key),
          pool: settings.bridge?.pool ?? '',
          candidates: bridgeCandidates().length,
          served: snapshot.served,
          inflight: snapshot.inflight,
          errors: snapshot.errors,
          lan: {
            enabled: snapshot.lanEnabled,
            port: snapshot.lanPort,
            listening: snapshot.listening.lan,
            boundPort: boundLan,
            baseUrl: snapshot.listening.lan && lan.length ? `http://${lan[0]}:${boundLan}/v1` : '',
            addresses: snapshot.listening.lan ? lan.map((ip) => `http://${ip}:${boundLan}/v1`) : [],
            key: snapshot.lanKey,
            keyMasked: maskKey(snapshot.lanKey),
          },
        }
      }

      const disposeBridgeConfig = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/bridge/config`,
        handler: guard(async (req, res) => {
          await bridgeReady
          if (!forwarder || !bridgeCfg) {
            return json(res, 503, { ok: false, error: bridgeSetupError || 'forwarder is starting' })
          }
          const method = (req.method ?? 'GET').toUpperCase()
          if (method === 'GET') return json(res, 200, bridgeView())
          const body = (await readJson(req)) ?? {}
          const clampPort = (value) => {
            const port = Number(value)
            if (!Number.isFinite(port)) return undefined
            return Math.max(0, Math.min(65535, Math.trunc(port)))
          }
          if (typeof body.enabled === 'boolean') bridgeCfg.enabled = body.enabled
          const nextPort = clampPort(body.port)
          if (nextPort !== undefined) bridgeCfg.port = nextPort
          if (typeof body.lanEnabled === 'boolean') bridgeCfg.lanEnabled = body.lanEnabled
          const nextLanPort = clampPort(body.lanPort)
          if (nextLanPort !== undefined) bridgeCfg.lanPort = nextLanPort
          if (body.regenerate === 'local') bridgeCfg.key = generateKey()
          if (body.regenerate === 'lan') bridgeCfg.lanKey = generateKey()
          await saveState()
          forwarder.apply(bridgeCfg)
          return json(res, 200, bridgeView())
        }),
      })

      return () => {
        forwarder?.dispose?.()
        disposeState()
        disposeBridgeConfig()
        disposeDiscover()
        disposeTest()
        disposeAuto()
        disposeToggle()
        disposeFailoverApi()
        disposeAutoMode()
        disposeAutoContinue()
        disposePrefs()
        disposeProbePick()
        disposeDiag()
        disposeFibers()
        disposeCompactionGate()
        disposeBeacon()
        disposeBridge()
        disposeBridgeModels()
        disposeBridgeStats()
        disposeBridgeTest()
        disposePools()
        disposeSwitchStatus()
      }
    },
    'model-health: routes',
  )

  // ---- 对外通用契约（v1） ----
  // 用户 2026-12-07：「留接口的目的是让其它需要可用模型自动切换的能力进行接入」。
  // 三种等价通道，语义由 lib/contract.js 的 manifest 描述（另一个 agent 读它就能接入）：
  //   ① 进程内：ctx.get('modelHealth')  / inject: ['modelHealth']
  //   ② HTTP JSON：/api/model-health/v1/*
  //   ③ OpenAI 兼容：/api/model-health/bridge/v1/*（已有，自动继承健康筛选）
  // 纪律：这些接口**只读目录与本地状态**，绝不写宿主 settings（避免热重载打断会话）。
  async function liveRanking(options = {}) {
    const entries = []
    for (const provider of ctx.llm.listProviders()) {
      let models = cachedCatalog(provider.id)?.models
      if (!Array.isArray(models) || models.length === 0) {
        try {
          models = await ctx.llm.listModels(provider.id)
        } catch {
          models = []
        }
      }
      for (const model of models ?? []) {
        if (!model?.id) continue
        const health = state.providers?.[provider.id]?.models?.[model.id]
        entries.push({ ...model, provider: provider.id, id: model.id, latencyMs: health?.latencyMs })
      }
    }
    return rankModels(entries, rankOptions())
  }

  function poolRestriction(name) {
    if (!name) return null
    const pool = pools()[name]
    if (!pool) return new Set() // 未知池名 = 空集：绝不悄悄退成全量目录
    const restricted = pool.models.length > 0 || pool.restrictWhenEmpty === true
    return restricted ? new Set(pool.models) : null
  }

  async function v1Models(query) {
    const poolName = query.get('pool') ?? ''
    const healthyOnly = query.get('healthy') === '1' || query.get('healthy') === 'true'
    const keys = poolRestriction(poolName)
    // Only a restricting named pool applies local gates; an empty non-restricting
    // pool (or no pool) is evaluated as the default session pool.
    const effectivePool = poolName && keys !== null ? poolName : SESSION_POOL
    const rows = await liveRanking()
    const out = []
    for (const row of rows) {
      const parts = splitPoolKey(row.key)
      if (!parts) continue
      const health = state.providers?.[parts.providerId]?.models?.[parts.modelId]
      const decision = engine.inspect(parts.providerId, parts.modelId, { poolName: effectivePool })
      const inPool = keys === null || keys.has(row.key)
      out.push({
        key: row.key,
        provider: parts.providerId,
        model: parts.modelId,
        name: row.name,
        score: row.score,
        tier: row.tier,
        rank: row.rank,
        free: row.free,
        state: health?.state ?? 'unknown',
        latencyMs: health?.latencyMs ?? null,
        checkedAt: health?.checkedAt ?? 0,
        message: String(health?.message ?? '').slice(0, 160),
        enabled: decision.enabled === true,
        inPool,
        usable: decision.usable === true && inPool,
        available: decision.available === true && inPool,
        reason: decision.usable === true && inPool ? 'ok' : inPool ? decision.reason : 'not-in-pool',
        disabledMessage: decision.usable === true && inPool ? '' : decision.disabledMessage,
        globalDisabled: decision.globalDisabled === true,
        localDisabled: decision.localDisabled === true,
      })
    }
    return healthyOnly ? out.filter((row) => row.usable) : out
  }

  async function v1Pick(body) {
    const current = normalizeRoute(body?.current ?? body)
    const includeCurrent = body?.includeCurrent === true
    const minWindow = Number(body?.needWindow ?? body?.minWindow) || 0
    const requestedPool = typeof body?.pool === 'string' ? body.pool : ''
    const keys = poolRestriction(requestedPool)
    const effectivePool = requestedPool && keys !== null ? requestedPool : SESSION_POOL
    const tierLock = body?.tierLock ?? settings.pool?.tierLock ?? 'prefer'
    const rows = await liveRanking()
    const currentRank = current ? rankIndex().get(current.provider + '/' + current.model)?.rank : 0
    let candidates = []
    for (const row of rows) {
      const parts = splitPoolKey(row.key)
      if (!parts) continue
      // Same decision as dispatch/bridge/panel: fresh verified success + every
      // prerequisite (provider, global gate, catalog, deep gate, local gate).
      if (engine.inspect(parts.providerId, parts.modelId, { poolName: effectivePool }).usable !== true) continue
      if (keys !== null && !keys.has(row.key)) continue
      if (current && parts.providerId === current.provider && parts.modelId === current.model && !includeCurrent) continue
      if (Array.isArray(body?.exclude) && body.exclude.includes(row.key)) continue
      if (minWindow > 0) {
        const window = Number(row.contextWindow) || 0
        if (window > 0 && window < minWindow) continue
      }
      candidates.push(row)
    }
    if (candidates.length === 0) return { ok: false, error: 'no usable model matched the request' }
    if (tierLock !== 'off' && currentRank > 0) {
      const banded = candidates.filter((row) => row.rank > 0 && Math.abs(row.rank - currentRank) <= 1)
      if (banded.length > 0) candidates = banded
    }
    // rankModels 已按「档位 desc → 分数 desc → 耗时 asc → key」排好，直接取第一个
    const best = candidates[0]
    const parts = splitPoolKey(best.key)
    return {
      ok: true,
      route: { provider: parts.providerId, model: parts.modelId },
      tier: best.tier,
      rank: best.rank,
      score: best.score,
      candidates: candidates.length,
    }
  }

  function v1RouteOf(value) {
    const route = normalizeRoute(value)
    if (route) return route
    const text = String(value?.key ?? '')
    const cut = text.indexOf('/')
    if (cut <= 0) return undefined
    return { provider: text.slice(0, cut), model: text.slice(cut + 1) }
  }

  async function v1Report(body) {
    const route = v1RouteOf(body)
    if (!route) return { ok: false, error: 'report needs { provider, model } or { key }' }
    if (body.ok === false) {
      reportRealFailure(route, 'UNUSABLE', String(body.message ?? body.code ?? 'reported failure'))
      return { ok: true, route, recorded: 'failure' }
    }
    // 成功报告只更新耗时：探测结论由探测写，真实成功不能伪造「刚测过」。
    if (!stateLoaded) await ensureLoaded()
    const outcome = await engine.recordSuccess(route, Number(body.latencyMs) > 0 ? Number(body.latencyMs) : undefined)
    return { ok: true, route, recorded: outcome.recorded === true ? 'success' : 'no-health-record' }
  }

  // 进程内契约的运行时自证（在 /v1/status 的 service 字段里回读）
  let contractApi = null
  let contractSelfCheck = { provided: false, error: null }
  const contractServiceStatus = () => {
    const out = { name: 'modelHealth', provided: contractSelfCheck.provided, live: false, sameInstance: false, error: contractSelfCheck.error }
    if (!contractApi) return out
    try {
      const live = ctx.get('modelHealth')
      out.live = live !== undefined
      out.sameInstance = live === contractApi
    } catch (error) {
      out.error = String(error?.message ?? error)
    }
    return out
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: PROTOCOL_BASE,
      handler: guard(async (req, res) => {
        await ensureLoaded()
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const action = url.pathname.startsWith(PROTOCOL_BASE)
          ? url.pathname.slice(PROTOCOL_BASE.length).replace(/^\/+|\/+$/g, '')
          : ''
        const method = (req.method ?? 'GET').toUpperCase()
        // 谁在调：自报身份（x-mh-client / ?client=）就按身份记，否则归到 anonymous-http。
        touchHttp(req, url, 'http', action || 'index')
        if (action === 'manifest') return json(res, 200, buildManifest({ version: PLUGIN_VERSION }))
        if (action === 'status') {
          return json(res, 200, {
            ok: true,
            protocol: PROTOCOL,
            version: PLUGIN_VERSION,
            // 进程内契约的落地自证：provide 调用成功 + 请求时 ctx.get 读回同一实例。
            // 其它插件 inject: ['modelHealth'] 能不能拿到，取决于这两项。
            // 注意：apply 期间 fiber 还没 ACTIVE，cordis 的 strict `get` 会返回 undefined，
            // 所以同一性必须在请求时（fiber 已 ACTIVE）才算数。
            service: contractServiceStatus(),
            progress: { ...progress },
            running: Boolean(running),
            lastRunAt: state.lastRunAt,
            // 功能开关（用户可开可关）：和其它状态一并回报，省一次请求
            prefs: prefsOf(),
            catalog: {
              providers: ctx.llm.listProviders().length,
              models: Object.values(state.providers ?? {}).reduce((sum, p) => sum + Object.keys(p?.models ?? {}).length, 0),
            },
            failover: failover
              ? (() => {
                  const snapshot = failover.status()
                  return {
                    enabled: failover.config.enabled !== false,
                    switched: snapshot.stats?.switched ?? 0,
                    preempted: snapshot.stats?.preempted ?? 0,
                    gaveUp: snapshot.stats?.gaveUp ?? 0,
                    autoSessions: snapshot.auto?.sessions ?? 0,
                  }
                })()
              : null,
            autoContinue: autoContinue?.status?.() ?? null,
            pools: poolList(),
            bridge: { enabled: settings.bridge?.enabled !== false },
            consumers: consumersView().summary,
          })
        }
        if (action === 'consumers') {
          if (method === 'GET') return json(res, 200, { ok: true, protocol: PROTOCOL, ...consumersView() })
          // POST = 自报身份（插件/应用在启动时登记一次）。历史由 TTL 与上限维护，不提供清空。
          const body = (await readJson(req)) ?? {}
          const entry = touchConsumer({
            id: body.id,
            kind: body.kind,
            channel: body.channel || 'http',
            label: body.label,
            pool: body.pool,
            action: 'attach',
          })
          if (!entry) return json(res, 400, { ok: false, error: 'id is required' })
          return json(res, 200, { ok: true, consumer: entry })
        }
        if (action === 'prefs') {
          if (method === 'GET') return json(res, 200, { ok: true, prefs: prefsOf() })
          const body = (await readJson(req)) ?? {}
          const patch = {}
          for (const key of Object.keys(PREF_DEFAULTS)) {
            if (typeof body[key] === 'boolean') patch[key] = body[key]
          }
          if (Object.keys(patch).length === 0) {
            return json(res, 400, { ok: false, error: 'nothing to update', prefs: prefsOf() })
          }
          const prefs = applyPrefs(patch, { persist: true })
          ctx.emit?.('model-health/prefs', prefs)
          return json(res, 200, { ok: true, prefs })
        }
        if (action === 'models' || action === 'ranking') return json(res, 200, { ok: true, models: await v1Models(url.searchParams) })
        if (action === 'health') {
          const providerId = url.searchParams.get('provider') ?? ''
          const modelId = url.searchParams.get('model') ?? ''
          const health = state.providers?.[providerId]?.models?.[modelId]
          if (!providerId || !modelId) return json(res, 400, { ok: false, error: 'provider and model are required' })
          const requestedPool = url.searchParams.get('pool') ?? ''
          const effectivePool = requestedPool && poolRestriction(requestedPool) !== null ? requestedPool : SESSION_POOL
          const decision = engine.inspect(providerId, modelId, { poolName: effectivePool })
          return json(res, 200, {
            ok: true,
            provider: providerId,
            model: modelId,
            pool: effectivePool === SESSION_POOL ? null : effectivePool,
            state: health?.state ?? 'unknown',
            usable: decision.usable === true,
            available: decision.available === true,
            enabled: decision.enabled === true,
            reason: decision.reason,
            disabledMessage: decision.disabledMessage,
            latencyMs: health?.latencyMs ?? null,
            checkedAt: health?.checkedAt ?? 0,
            message: String(health?.message ?? '').slice(0, 160),
            rank: rankOf(providerId, modelId) ?? null,
          })
        }
        if (action === 'pools') {
          if (method === 'GET') {
            const name = url.searchParams.get('name') ?? ''
            if (!name) return json(res, 200, { ok: true, pools: poolList() })
            if (!isPoolName(name)) return json(res, 400, { ok: false, error: 'invalid pool name' })
            return json(res, 200, { ok: true, ...poolSnapshot(name) })
          }
          const body = (await readJson(req)) ?? {}
          const name = String(body.name ?? '')
          if (!isPoolName(name)) return json(res, 400, { ok: false, error: 'invalid pool name' })
          // 删除必须和新建对称：用户要求「可新建可删除」。
          // 默认池 session 是语义锚点（= 全部可用模型），只有它不能删。
          if (body.delete === true) {
            const outcome = await deletePoolByName(name)
            return json(res, outcome.ok ? 200 : 400, outcome)
          }
          const action = typeof body.action === 'string' ? body.action : ''
          const membershipWrite = Array.isArray(body.models) || Array.isArray(body.add) || Array.isArray(body.remove)
          if (name === SESSION_POOL && (membershipWrite || action === 'add' || action === 'remove')) {
            return json(res, 400, {
              ok: false,
              error: 'the default pool has no membership list; switch a model off with /toggle instead',
            })
          }
          if (action) {
            if (!POOL_ACTIONS.has(action)) return json(res, 400, { ok: false, error: 'unknown pool action' })
            const keys = Array.isArray(body.keys) ? body.keys : []
            const outcome = await runPoolAction(name, action, keys, { why: body.why })
            if (outcome.ok === false) return json(res, 400, { ok: false, ...outcome })
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, action, changed: [action] })
            return json(res, 200, { ok: true, ...outcome, pool: poolViewOf(name), ...poolSnapshot(name) })
          }
          const updated = await applyLegacyPoolUpdate(name, body)
          if (updated.ok === false) return json(res, 400, { ok: false, error: updated.error })
          if (updated.changed.length > 0) {
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, changed: updated.changed })
            if (name !== SESSION_POOL && (updated.changed.includes('add') || updated.changed.includes('models'))) {
              void probePetPool('pool-change', poolOf(name).models).catch(() => {})
            }
          }
          return json(res, 200, { ok: true, pool: poolViewOf(name), ...poolSnapshot(name) })
        }
        if (action === 'bind') {
          const body = (await readJson(req)) ?? {}
          const sessionId = String(body.sessionId ?? '')
          if (!sessionId) return json(res, 400, { ok: false, error: 'sessionId is required' })
          if (body.pool === null || body.pool === '') delete state.bindings[sessionId]
          else if (!isPoolName(String(body.pool))) return json(res, 400, { ok: false, error: 'invalid pool name' })
          else state.bindings[sessionId] = String(body.pool)
          await saveState()
          return json(res, 200, { ok: true, sessionId, pool: state.bindings[sessionId] ?? null })
        }
        if (action === 'pick') {
          const body = (await readJson(req)) ?? {}
          return json(res, 200, await v1Pick(body))
        }
        if (action === 'report') {
          const body = (await readJson(req)) ?? {}
          return json(res, 200, await v1Report(body))
        }
        if (action === 'cooldowns') return json(res, 200, { ok: true, ...(failover ? failover.status().cooldowns ?? {} : {}) })
        if (action === 'bridge') return json(res, 200, { ok: true, enabled: settings.bridge?.enabled !== false, pool: settings.bridge?.pool ?? '' })
        return json(res, 404, { ok: false, error: 'unknown endpoint', base: PROTOCOL_BASE, manifest: PROTOCOL_BASE + '/manifest' })
      }),
    })
    return () => dispose()
  }, 'model-health: v1 api')

  // 进程内契约：ctx.provide('modelHealth', api)。
  // 其它插件 inject: ['modelHealth'] 即可拿到同一套能力（不用起 HTTP、不用鉴权）。
  try {
    if (typeof ctx.provide === 'function') {
      const api = createContract({
        version: PLUGIN_VERSION,
        status: () => ({
          ok: true,
          version: PLUGIN_VERSION,
          progress: { ...progress },
          running: Boolean(running),
          lastRunAt: state.lastRunAt,
        }),
        models: async (options = {}) => ({ ok: true, models: await v1Models(new URLSearchParams(options?.pool ? { pool: String(options.pool) } : {})) }),
        ranking: async (options = {}) => ({ ok: true, models: (await v1Models(new URLSearchParams(options?.pool ? { pool: String(options.pool) } : {}))).sort((a, b) => b.rank - a.rank) }),
        pick: async (input = {}) => {
          if (input?.client) {
            touchConsumer({
              id: input.client,
              kind: input.kind || 'plugin',
              channel: 'in-process',
              label: input.label,
              pool: input.pool,
              action: 'pick',
            })
          }
          const out = await v1Pick(input)
          return out.ok ? out.route : undefined
        },
        reportSuccess: (input = {}) => {
          if (input?.client) touchConsumer({ id: input.client, kind: input.kind || 'plugin', channel: 'in-process', pool: input.pool, action: 'report' })
          return v1Report({ ...input, ok: true })
        },
        reportFailure: (input = {}) => {
          if (input?.client) touchConsumer({ id: input.client, kind: input.kind || 'plugin', channel: 'in-process', pool: input.pool, action: 'report' })
          return v1Report({ ...input, ok: false })
        },
        health: (input = {}) => {
          const route = normalizeRoute(input)
          if (!route) return { ok: false, error: 'health needs { provider, model }' }
          const health = state.providers?.[route.provider]?.models?.[route.model]
          const requestedPool = typeof input.pool === 'string' ? input.pool : ''
          const effectivePool = requestedPool && poolRestriction(requestedPool) !== null ? requestedPool : SESSION_POOL
          const decision = engine.inspect(route.provider, route.model, { poolName: effectivePool })
          return {
            ok: true,
            ...route,
            pool: effectivePool === SESSION_POOL ? null : effectivePool,
            state: health?.state ?? 'unknown',
            usable: decision.usable === true,
            available: decision.available === true,
            enabled: decision.enabled === true,
            reason: decision.reason,
            disabledMessage: decision.disabledMessage,
            latencyMs: health?.latencyMs ?? null,
            checkedAt: health?.checkedAt ?? 0,
            rank: rankOf(route.provider, route.model) ?? null,
          }
        },
        prefs: () => ({ ok: true, prefs: prefsOf() }),
        setPrefs: (input = {}) => {
          const patch = {}
          for (const key of Object.keys(PREF_DEFAULTS)) {
            if (typeof input?.[key] === 'boolean') patch[key] = input[key]
          }
          if (Object.keys(patch).length === 0) return { ok: false, error: 'nothing to update', prefs: prefsOf() }
          return { ok: true, prefs: applyPrefs(patch, { persist: true }) }
        },
        pools: () => ({ ok: true, pools: poolList() }),
        setPool: async (input = {}) => {
          const name = String(input.name ?? '')
          if (!isPoolName(name)) return { ok: false, error: 'invalid pool name' }
          if (input.delete === true) {
            const outcome = await deletePoolByName(name)
            if (!outcome.ok) return outcome
            return { ok: true, deleted: outcome.deleted, pools: outcome.pools }
          }
          const action = typeof input.action === 'string' ? input.action : ''
          const membershipWrite = Array.isArray(input.models) || Array.isArray(input.add) || Array.isArray(input.remove)
          if (name === SESSION_POOL && (membershipWrite || action === 'add' || action === 'remove')) {
            return { ok: false, error: 'the default pool has no membership list; switch a model off with toggle instead' }
          }
          if (action) {
            if (!POOL_ACTIONS.has(action)) return { ok: false, error: 'unknown pool action' }
            const keys = Array.isArray(input.keys) ? input.keys : []
            const outcome = await runPoolAction(name, action, keys, { why: input.why })
            if (outcome.ok === false) return outcome
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, action, changed: [action] })
            return { ok: true, ...outcome, pool: poolViewOf(name), ...poolSnapshot(name) }
          }
          const updated = await applyLegacyPoolUpdate(name, input)
          if (updated.ok === false) return updated
          if (updated.changed.length > 0) {
            notifyCatalogChanged({ immediate: true })
            ctx.emit?.('model-health/pool', { name, changed: updated.changed })
            if (name !== SESSION_POOL && (updated.changed.includes('add') || updated.changed.includes('models'))) {
              void probePetPool('pool-change', poolOf(name).models).catch(() => {})
            }
          }
          return { ok: true, pool: poolViewOf(name), ...poolSnapshot(name) }
        },
        bindSession: async (input = {}) => {
          const sessionId = String(input.sessionId ?? '')
          if (!sessionId) return { ok: false, error: 'sessionId is required' }
          if (input.pool === null || input.pool === '') delete state.bindings[sessionId]
          else if (!isPoolName(String(input.pool))) return { ok: false, error: 'invalid pool name' }
          else state.bindings[sessionId] = String(input.pool)
          await saveState()
          return { ok: true, sessionId, pool: state.bindings[sessionId] ?? null }
        },
        cooldowns: () => ({ ok: true, cooldowns: failover ? Object.entries(failover.status().cooldowns ?? {}).map(([key, value]) => ({ key, ...value })) : [] }),
        bridge: () => ({ ok: true, enabled: settings.bridge?.enabled !== false, pool: settings.bridge?.pool ?? '' }),
        // 接入方登记（docs/INTEGRATION.md「接入后怎么被看见」）：
        // 插件在 apply() 里调一次 attach({ id }) 就会出现在面板「接入方」里。
        attach: (input = {}) => {
          const entry = touchConsumer({
            id: input.id,
            kind: input.kind || 'plugin',
            channel: input.channel || 'in-process',
            label: input.label,
            pool: input.pool,
            action: 'attach',
          })
          return entry ? { ok: true, consumer: entry } : { ok: false, error: 'attach needs { id }' }
        },
        consumers: () => ({ ok: true, ...consumersView() }),
      })
      ctx.provide('modelHealth', api)
      contractApi = api
      contractSelfCheck = { provided: true, error: null }
      ctx.logger?.info?.('model-health: 已提供 ctx.modelHealth（v' + PLUGIN_VERSION + '）')
    }
  } catch (error) {
    contractSelfCheck = { provided: false, error: String(error?.message ?? error) }
    ctx.logger?.warn?.('model-health: ctx.provide(modelHealth) 失败：' + String(error?.message ?? error))
  }

  // 新增厂商（配置里没有 models）时自动检测一次
  // [@ 2026-10-24T00:20:00+08:00 | 事件钩子只读化,禁止settings.update,inactive context根因 | 修复 | index.js#L1353-L1381]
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

import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { contextTokensOfEvents, headroomFloor } from './lib/session-context.js'
import {
  CONTENT_REJECTED_TEXT,
  PARAM_INVALID_TEXT,
  COMPACTION_FAILED_TEXT,
  applyParamOverride,
  isCompactionFailedText,
  isContentRejectedText,
  isParamErrorText,
  mergeParamOverride,
  parseParamOverride,
} from './lib/param-compat.js'

// [@ 2026-10-22T02:42:00+08:00 | 模型故障自动切换,failover,agent/request-error,冷却熔断 | 项目 | failover.js#L1-L480 | 关联:index.js#L55,ex-_deepseek-ai_dsh-agent-loop_lib_index.js#L1136-L1146,ex-_deepseek-ai_dsh-llm-retry_lib_index.js#L151-L184]
// 模型故障自动切换（failover）。
//
// 依赖的两个官方扩展点（均在 @deepseek-ai/dsh-agent-loop 里）：
//   1. `agent/request-error`（waterfall）—— 每个请求失败后调用，返回值 `{kind:'retry'}` 让循环 continue；
//      `continue` 回到 while 顶部会重新执行 prepareRequest，因此下一轮会用新模型。
//   2. `agent/request`（waterfall）—— 每轮请求前调用，返回值就是本次请求的 provider/model 配置。
//
// 关键约束：`@deepseek-ai/dsh-agent` 的 installModelSelection 会在 `agent/request` 里用
// 会话「当前选择」无条件覆盖 provider/model。本插件的 handler 注册更早（外层），
// 在 `await next()` 之后改写返回值，因此可以最后生效，且不修改用户的会话选择记录。
//
// 不触碰：厂商文件、会话日志、用户模型选择、llm-retry 的重试策略。
// 只做两件事：给失败模型打冷却、把下一轮请求路由到健康候选。

const SEP = '\u0000'

// 应该换模型的失败类别。刻意排除 ABORTED（用户主动中断）、INVALID_REQUEST（请求本身有问题）、
// NO_ADAPTER（配置问题）—— 换模型解决不了，只会掩盖真实故障。
const BASE_CODES = [
  'RATE_LIMIT', // 429 限流
  'QUOTA', // 余额/额度耗尽
  'ACCOUNT_QUOTA', // 账号级额度耗尽
  'TIMEOUT', // 流空闲超时（默认 300s）
  'SERVER', // 5xx / api_error / overloaded_error
  'TRANSPORT', // fetch/网络层失败
  'MALFORMED_RESPONSE', // 上游 SSE/JSON 坏了
  'INVALID_RESPONSE',
  'EMPTY_RESPONSE', // 正常结束但零内容
  // 窗口装不下：换大窗口模型是唯一有效手段（同模型重试 100 次窗口也不会变大）。
  // 2026-10-22 实测事故：502 preflight_compress_failed（context ~367k > window 262k）被挡在
  // OPTIONAL_CODES 里默认不切换，任务直接停摆。
  'CONTEXT_WINDOW_EXCEEDED',
  // 地区封锁：403「This model is not available in your country」（2026-10-25 实测
  // provider-x-region/beam-free）。这是**通道属性**，不是模型瞬时故障 —— 同模型
  // 重试、同通道换模型都无效，必须整条通道退出候选。
  'REGION_BLOCKED',
  // 候选/通道本身不可调用：探测通过、真调不通。
  // 2026-10-23 真流量实测两类：
  //   provider-x 某模型 → `provider_error` / `model_error`
  //   provider-x 某模型   → `Illegal API invocation from an unapproved channel`
  // 这不是「用户的请求有问题」，换模型完全有效；当成不可切换就是「切了个空」。
  'UNUSABLE',
  // 模型切换时压缩失败：目标模型装不下当前历史。它要的是「换更大的窗口」，
  // 不能只靠别名伪装成 CONTEXT_WINDOW_EXCEEDED，否则状态里看不出是哪类失败。
  'COMPACTION_FAILED',
]

// 只有显式开启才纳入：凭证类（同厂商内换模型没用（共享凭证），跨厂商才有意义）
const OPTIONAL_CODES = ['AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL']
// CONTEXT_WINDOW_EXCEEDED 曾经和凭证类一起放在 OPTIONAL_CODES 里（默认不切换）——
// 这是错的：凭证失效换同厂商没用，但**窗口装不下换大窗口模型完全有用**（2026-10-22 实测事故）。
// 它现在属于 BASE_CODES；这里只放「跨厂商才有意义」的凭证类。
const KNOWN_CODES = new Set([
  ...BASE_CODES,
  ...OPTIONAL_CODES,
  'UNKNOWN',
  'ABORTED',
  'INVALID_REQUEST',
  'PARAM_INVALID',
  'CONTENT_REJECTED',
  'COMPACTION_FAILED',
])

// 宿主给的原始码是否本来就认识 —— 用来把「认得出来」和「真认不出来」分开。
// 注意必须排除 UNKNOWN：它字面上在码表里，但语义就是「宿主也不知道这是什么」，
// 拿它当「认识」会让真正的未识别故障从 unclassified 里消失。
const RAW_KNOWN = (raw) => (raw !== 'UNKNOWN' && KNOWN_CODES.has(raw)) || /^HTTP_\d+$/.test(raw)

// 宿主/适配器自造的码 → 我们的标准码。
// 2026-10-23 实测：`upstream stream ended before a completion event` 的码是 **UPSTREAM**，
// 既不在码表里、文案也没被任何正则命中 ⇒ 被静默丢弃，任务停摆却不切模型。
const CODE_ALIASES = {
  UPSTREAM: 'TRANSPORT',
  STREAM_ERROR: 'TRANSPORT',
  NETWORK: 'TRANSPORT',
  NETWORK_ERROR: 'TRANSPORT',
  STREAM_INCOMPLETE: 'TRANSPORT',
  INCOMPLETE_STREAM: 'TRANSPORT',
  MODEL_SWITCH_COMPACTION_FAILED: 'COMPACTION_FAILED',
}

// 凭证类错误：同一厂商内换模型没用（共用一套 key/账号），必须出到别的厂商才算真换了。
// 否则会在同厂商里反复空切，把切换预算白白烧掉。
const CREDENTIAL_CODES = new Set(['AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'])

// 「候选自己坏了」的文案特征。用途是把这类失败从 INVALID_REQUEST 里摘出来 ——
// INVALID_REQUEST 默认不切换（请求本身有问题，换模型只会掩盖真实故障），
// 但上面这两类显然是**候选侧**的问题，不切就是让任务白死一次。
// 刻意收窄：只匹配明确指「模型/通道不可用」的措辞，不碰 generic 的 400。
const CANDIDATE_DEFECT_TEXT =
  /unapproved[ _-]?channel|illegal api (invocation|call)|model[ _-]?error|provider[ _-]?error|model[ _-]?not[ _-]?(found|exist|available)|no such model|unsupported model|model[ _-]?is[ _-]?not[ _-]?supported/i

// auto-review 的审查提示词（REVIEW_POLICY）是它唯一的稳定标记：
// 审查请求没有 sessionId、没有 purpose，只带 provider/model/system/messages/temperature。
const REVIEW_SYSTEM_MARK = 'REVIEW_POLICY'
// 请求级防重入标记：我们可能被多层包装（别的插件在外面又包一层，插件热重载后再叠一层），
// 只靠「函数上有没有 marker」挡不住。带这个 symbol 的审查请求，任何一层都直接透传，
// 保证「一次审查只走一层 reviewStream」，重试次数不会按 2^层数 爆炸。
const REVIEW_HANDLED = Symbol.for('dsh.model-health.review-handled')
// [@ 2026-11-07T14:05:00+08:00 | 探测请求一律透传,不冷却不切换 | 修复 | failover.js#L92-L97]
// 健康探测自带结论：它要测的就是「provider/model 这一对」。在这里换模型重试，
// 等于把 A 的失败改写成 B 的成功，再把结论记到 A 头上（错位归因、坏模型被洗白）。
// index.js 的 probeModel / probeModelDeep 会给请求对象挂这个 symbol（不进 JSON、不进枚举），
// 我们认到就完全按原实现走，冷却表与统计都不碰。
const PROBE_FLAG = Symbol.for('dsh.model-health.probe-request')

// 临时诊断：审查期间 caller signal 被谁 abort —— 只追加到本地文件，不影响请求。
const DIAG_PATH = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-health', 'diag.jsonl')
let diagWrites = 0
function diagLog(kind, detail) {
  if (diagWrites > 500) return               // 防止写爆磁盘
  diagWrites += 1
  const line = JSON.stringify({ at: Date.now(), kind, ...detail }) + '\n'
  mkdir(dirname(DIAG_PATH), { recursive: true })
    .then(() => appendFile(DIAG_PATH, line, 'utf8'))
    .catch(() => {})
}

// 「候选/通道本身坏了」的证据判据。
// 与 classify() 的区别：classify 决定「切不切」，这里只决定「记不记账」。
// provider-x 的 112/model_error 宿主给的是 SERVER 码，但它不是瞬时 5xx —— 文案里带状态码的
// 一律当瞬时故障放过，避免把一次 503 抖动写成「模型永久不可用」。
const TRANSIENT_STATUS = /\b(429|5\d\d)\b/
function defectEvidence(text) {
  const value = String(text ?? '')
  if (!value || TRANSIENT_STATUS.test(value)) return false
  return CANDIDATE_DEFECT_TEXT.test(value)
}

const DEFAULTS = {
  // 用户 2026-10-23 明确决策：**所有错误都要尝试换模型**，确保任务能继续执行，
  // 不再按「这个错换模型有没有用」做保守筛选。代价与边界见 README §4.1b：
  //   - 有些错误换了也没用（请求本身有问题、死上下文），切了只是把「失败」变慢；
  //   - 每轮仍受 maxSwitchesPerTurn 约束，不会被这一个开关放大成切换风暴。
  // 置为 false 可退回旧的保守策略（按 codes 白名单判定）。
  routeAllErrors: true,
  // 唯一的默认例外：用户主动按停（ABORTED）。切模型等于无视用户的停止指令 ——
  // 这不是技术判断，是不该替用户改主意。确实要「停也别停」时显式打开。
  routeAborted: false,
  enabled: true,
  codes: BASE_CODES,
  // 跨厂商：同厂商优先，同厂商没有健康候选时才出到别的厂商。
  // 用户明确要求放开（2026-10-22），代价是数据可能发到另一家、计费口径变化。
  allowCrossProvider: true,
  maxSwitchesPerTurn: 3,
  // 同一模型因请求参数不兼容（max_tokens 超限 / temperature 只允许 1）时，
  // 先学参数并同模型重试，不消耗切换预算。默认 2 次：够覆盖「上限 + 温度」两类叠加。
  maxParamRepairs: 2,
  // 同一个厂商在一轮里连续失败到第几次，就判定为「厂商级故障」并强制跨厂商换。
  // 为什么需要：整个 provider 的网关不可达时，同厂商内的模型共用同一个 baseURL，
  // 换模型只是把同一堵墙撞 N 次，最后耗尽预算放弃 —— 用户看到的是「切了但没完成」。
  // 2026-10-23 真流量实测确认（provider-x 网关不可达，切 3 次全失败）。
  providerFailThreshold: 2,
  // Auto 模式（用户在输入框选「自动」）下更激进：每轮允许更多次降级，
  // 因为这时「把任务跑完」的优先级高于「别频繁换模型」。
  autoMaxSwitchesPerTurn: 6,
  cooldownMs: 120_000, // 限流/超时等一般故障的冷却
  quotaCooldownMs: 900_000, // 额度耗尽的冷却（额度不会几十秒就回来）
  // [@ 2026-12-09T19:40:00+08:00 | 换模型必须装得下当前上下文,优先付费候选 | 修复 | failover.js#L150-L162]
  // 事故（session-5e680621）：上下文已 240k，连续切换后落到 256k 窗口的免费小模型，
  // billion-context 立即注入「compressible ranges」压缩提示，弱模型把它当成任务，任务跑偏两轮。
  // 换模型的目的是「让任务继续」，不是「把请求塞进另一个装不下的坑」：
  //   windowHeadroomTokens = 候选窗口下限在当前上下文之上的余量（贴着上限会立刻触发压缩 nudge）；
  //   preferPaidModels     = 当前不是免费模型时，只要存在付费/未知候选，就不选免费候选；
  //   maxWindowChecks      = 目录里没有窗口信息的候选，落地前最多核验几次（resolveModelInfo 有缓存）。
  windowHeadroomTokens: 32768,
  preferPaidModels: true,
  maxWindowChecks: 3,
  // [@ 2026-11-05T22:08:00+08:00 | 连续失败几次就从选择器移除 | 项目 | failover.js#L141-L148 | 关联:failover.js#L540-L575]
  // 用户要求：运行中连续几次不通就自动移除，等下次探测连通再自动加回来。
  // 3 次是折中——偶发网络抖动不该让一个好模型消失，但一直撞墙的必须让位。
  // 窗口 30 分钟：跨小时的零星失败不算"连续"。0 = 关闭这个机制。
  banAfterFailures: 3,
  banWindowMs: 30 * 60_000,
  // [@ 2026-11-06T02:15:00+08:00 | 恢复外部应用会话强制 Auto + 选择器常锁 | 修复 | failover.js#L152-L160 | 关联:failover.js#L1231-L1271]
  // 用户明确要求「强制 Auto + 选择器常锁」保留。之前的冲突根因不是 Auto 本身，而是
  // onRequest 里 pool-pin 分支在请求层 overrideConfig（撞 rc.5 一致性检查）。现在那个分支
  // 改成「setAuto + return resolved 不改写」，所以 Auto 可以安全恢复，不会再每轮撞
  // `agent/request proposed "X" after step preparation fixed "Y"`。
  // [@ 2026-12-07T14:45:00+08:00 | 去掉外部应用专属默认,池语义改由池字段表达 | 重构 | failover.js#L164]
  // 这里曾经有 petAutoMode / petTierLock / petEnforce 三个默认值。
  // 它们是「某个产品专属」的开关，开源件不该假定客户装了它：
  // 现在 autoMode / enforce / tierLock 是 **池对象自己的字段**（见 lib/pools.js），
  // 用户或对接方按池配置，插件不预设任何产品。
  // 非 agent 调用（上下文压缩、自动审查）的换模型重试次数。
  // 这两条路径没有 agent 的重试预算，给 1 次就能救回大部分场景；0 = 不接管。
  maxStreamRetries: 1,
  // [@ 2026-11-05T23:05:00+08:00 | prepare阶段禁止换模型,它会造成step preparation不一致 | 修复 | failover.js#L146-L152 | 关联:failover.js#L1817-L1875]
  // 原来这里是 1：准备阶段失败就地换一个模型重新准备。本意是救配额/鉴权类错误。
  // 但宿主 rc.5 的 step preparation 已经把模型固定死了，prepareCall 换完，
  // agent/request 拿新模型去请求就会被判"图谋不轨"：
  //   agent/request proposed "X" after step preparation fixed "Y"
  // 实测 2026-11-05：外部应用 25 个模型在几分钟内全挂，清空冷却重启后又全挂，关掉 Auto 也照样全挂——
  // 就是这个兜底在起作用（它每次都换，每次都撞）。
  // 关掉之后：prepare 阶段失败就直接报错，这一轮真失败，但不会再拖垮整个池子。
  // 恢复成 1 之前请先确认宿主已经修掉了那个一致性检查。
  maxPrepareRetries: 0,
  // 自动审查（Auto 权限预设）的专用保护。审查请求用的就是当前会话模型，
  // 而审查模型**不会**跟着会话模型切换 —— 会话模型是个弱模型/坏模型时，
  // 每个工具调用都会因为「审查失败」被拒，等于所有工具全废（用户报的第一个问题）。
  // 开启后：审查请求失败照常换模型重试；审查返回的 JSON 不合协议也换一个模型再要一次；
  // 已知解析失败的模型在 reviewParseCooldownMs 内不再用于审查。
  reviewGuard: true,
  maxReviewRetries: 1,
  reviewParseCooldownMs: 10 * 60_000,
  // 审查必须"快"：它是每个工具调用前面的同步闸门，一次审查慢 = 工具调用就慢。
  // 实测（2026-10-24）审查模型挂住时单次工具调用被拖到 136s。这里给每次尝试和整体都设上限。
  reviewAttemptTimeoutMs: 6000,
  reviewTotalBudgetMs: 10000,
  // 审查输出只需要一个 JSON 对象；给大额度只会让它更慢
  reviewMaxTokens: 256,
  // AUTH / MISSING_CREDENTIAL / INVALID_CREDENTIAL / CONTEXT_WINDOW_EXCEEDED 这几类
  // 只有显式开启才纳入：同厂商内换模型救不了凭证问题，跨厂商才有意义。
  includeAuthAcrossProvider: false,
  prefer: [], // 模型 id 正则，命中优先
  exclude: [], // 模型 id 正则，永不使用
  recentLimit: 60,
  // pins 只用于「同一 turn 内维持备用模型」，会话结束后不再需要；
  // 长时间运行会累积，超过上限从最旧的开始丢（Map 保持插入顺序）。
  maxPins: 500,
  // 会话的第一次请求是否允许「提前抢占」。
  // 默认不抢占：新开会话里用户刚选好的模型，第一发就被换成别的会让人以为选错了；
  // 而且跨会话的旧冷却可能已经过时 —— 让它真跑一次，失败了 agent/request-error
  // 会当场接手，比拿一条旧冷却去猜准得多。
  preemptOnFirstRequest: false,
}

function compile(list) {
  return (Array.isArray(list) ? list : []).map((item) => new RegExp(String(item), 'i'))
}

function keyOf(route) {
  return `${route.provider}${SEP}${route.model}`
}

function describe(route) {
  return `${route.provider}/${route.model}`
}

/**
 * 创建一个 failover 运行时。
 * @param ctx 插件上下文（已 inject llm）
 * @param deps 宿主提供的只读依赖：settings/state/healthOf/catalogOf/logger
 * @returns 状态查询、运行时开关、处置函数
 */
export function createFailover(ctx, deps = {}) {
  // persist 这个名字在本文件里已经被 autoMode 的落盘函数占用了，解构时改名
  const { settings = {}, catalogOf, logger, reportRealFailure, state, persist: persistState } = deps
  // state 在 index.js 的 ensureLoaded() 里会被整体替换（读盘后重新赋值），
  // 因此这里必须每次现取，不能解构出一次性的引用。
  const currentState = () => (typeof deps.state === 'function' ? deps.state() : deps.state)
  const cfg = { ...DEFAULTS, ...(settings.failover ?? {}) }
  let preferRe = compile(cfg.prefer)
  let excludeRe = compile(cfg.exclude)

  const cooldowns = new Map() // key -> { until, code, count, model }
  // route -> { maxTokensCap?, dropTemperature?, updatedAt }
  // 来源：错误文案学习、目录/模型元数据。onRequest 返回配置时应用；stream/prepare 重试也同步应用。
  const paramOverrides = new Map()
  // `${sessionId}\0${turn}\0${routeKey}` -> 已修复次数（防止同一轮同一 route 无限重试）
  const paramRepairs = new Map()
  // sessionId -> { from, to, turn/fromTurn, at, agent }：切换已发起、等待 assistant/message 确认落地
  const pendingSwitches = new Map()
  // sessionId -> { provider, model, at, from }：最近一次确认落地的目标
  const lastLanded = new Map()
  // route -> { cap, at }：目录 maxTokens 元数据缓存
  const catalogParamCache = new Map()
  // 地区封锁的厂商（进程级永不过期）：403「not available in your country」是**通道属性**，
  // 不是模型瞬时故障，也不会自己好 —— 换模型、等冷却都无效，只能整条通道退出候选。
  // 只在内存里，重启后重新学一次（避免把一次偶发 403 永久写死进配置）。
  const regionBlocked = new Set()
  const pins = new Map() // sessionId -> { turn, provider, model, origin, switches, sticky }
  // providerId -> { count, at }：厂商级故障判定。
  // 同一厂商的模型共用 baseURL / 网关 / 凭证，所以「同一厂商连续失败」比「同一模型连续失败」
  // 更能说明是整条链路挂了 —— 此时继续在同厂商内换模型只是把同一堵墙撞 N 次。
  // 用 90s 时间窗自动衰减，避免一次凌晨故障永久污染晚间的选择。
  const providerFails = new Map()
  const PROVIDER_FAIL_WINDOW_MS = 90_000
  // 用户手动选模型的记录（sessionId -> { turn, provider, model }）：
  // 只用来「放行一次」—— 用户刚选的那一轮不抢占、不改写，坏了下轮再接管。
  const userPicks = new Map()
  // 我们上一次实际放行的 route（sessionId -> { provider, model }）。
  // 用来识别「这次请求的模型和上次不一样，但不是我们换的」⇒ 是用户手动选的。
  const lastRoutes = new Map()
  // 阈值归一：settings 里可能被写成 1，那等于「第一个失败就跨厂商」，
  // 会把偶发限流误判成网关故障。下限固定 2，初始化与运行时读的是同一个数。
  const providerThresholdOf = () => Math.max(2, Math.floor(Number(cfg.providerFailThreshold) || 2))
  const turnSwitches = new Map() // `${sessionId}\0${turn}` -> count
  // Auto 模式：用户在输入框里选了「自动」，该会话从此不再依赖某一个具体模型。
  // applied 记录我们最后一次真正落地的 route，用来识别「用户又手动选了别的模型」。
  const autoMode = new Map() // sessionId -> { since, applied }
  let hydrated = false
  const stats = {
    // observed = requests + errorHook（历史字段，保持兼容）。
    // 排障要看请求与失败分开的两个计数器：只有 requests 涨而 errorHook 一直 0，
    // 才能判定「失败钩子没接上」；以前两者混在一个数里，导致这个结论永远推不出来。
    observed: 0,
    requests: 0, // agent/request 进入次数
    errorHook: 0, // agent/request-error 进入次数（0 = 钩子没接上）
    errorCodes: {}, // 宿主原始失败码 -> 次数（含未归一的自造码）
    triggered: 0,
    switched: 0, // 已发起切换的次数（不等于目标模型真的成功响应）
    landed: 0, // 切换目标真的产出 assistant/message 的次数（唯一落地成功判据）
    switchFailed: 0, // 已发起但确认未落地的切换次数
    compactionFailed: 0, // 模型切换时压缩失败（MODEL_SWITCH_COMPACTION_FAILED）的次数
    paramRepairs: 0, // 参数兼容修复并同模型重试的次数
    paramLearned: 0, // 学到新的 route 参数覆盖的次数
    contentRejected: 0, // 内容审核拒绝的次数（不换模型、不续写）
    gaveUp: 0,
    preempted: 0, // 请求前就避开冷却模型的次数
    autoPicks: 0, // Auto 模式主动挑模型的次数
    userPicks: 0, // 检测到用户手动换模型、并让路放行的次数
    unclassified: 0, // 宿主只给了 UNKNOWN、文案也没能归类的失败次数（排障用，不算我们的战绩）
    infra: 0, // 宿主上下文已销毁（inactive context）的次数：认得出来但换模型无效，不路由
    unusable: 0, // 候选/通道本身不可调用的次数（探测 ok 但真调不通，换模型有效）
    providerEscalations: 0, // 判定为厂商级故障、强制跨厂商的次数（同厂商内切换已被证伪）
    autoExits: 0, // 历史字段：旧版「手动改模型就退出 Auto」，现已不退出，恒为 0
    autoUserOverrides: 0, // Auto 开着时用户手动选模型的次数（作为首选，不退出 Auto）
    autoInherited: 0, // 子代理继承父会话 Auto 的次数
    streamRetries: 0, // llm.stream 层（压缩/审查等非 agent 调用）换模型重试的次数
    prepareRetries: 0, // llm.prepareCall 层（准备阶段就失败）换模型重试的次数
    reviewRetries: 0, // 审查请求换模型重试的次数（含「返回不是协议 JSON」）
    reviewParseFailures: 0, // 审查返回无法解析成协议 JSON 的次数（弱模型的典型故障）
    reviewTimeouts: 0, // 审查单次尝试超时（被判定为"太慢"，直接换下一个）
    reviewCircuitSkipped: 0, // 熔断期间直接拒绝、没有再打模型的次数
    appliedByController: 0, // 通过 sessionController 正式落地的次数（首选路径）
    appliedByWaterfall: 0, // 只能在 agent/request 里兜底的次数（降级路径）
    // 换模型时的「装不装得下」与质量下限（2026-12-09 事故新增，排障时先看这四个）
    windowFiltered: 0, // 因窗口 < 上下文+余量 被排除的候选数
    windowChecked: 0, // 落地前额外核验窗口的次数（目录没给窗口的候选）
    windowGap: 0, // 有上下文读数、但没有候选装得下而放弃切换的次数
    windowTightPicks: 0, // 只找到「刚好装得下、没有余量」的候选而被迫选它的次数（会在压缩边缘）
    paidPreferred: 0, // 因为有付费候选而排除免费候选的次数
    degradedPicks: 0, // 最终候选的强弱档位低于当前模型的次数（可用性优先时的兜底）
    startedAt: Date.now(),
    recent: [],
  }

  function persist() {
    try {
      const snapshot = {}
      for (const [sessionId, value] of autoMode) {
        // 子代理的条目是运行期派生出来的（inheritedFrom），会话结束后不会复活，
        // 写进 state.json 只会攒垃圾。
        if (value?.inheritedFrom) continue
        snapshot[sessionId] = { since: value.since }
      }
      const current = currentState()
      if (current) current.autoMode = snapshot
      const result = deps.persist?.()
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch (error) {
      logger?.warn?.(`[model-health] failover: Auto 模式状态未能持久化: ${error?.message ?? error}`)
    }
  }

  // state 是异步读盘的（index.js 里 ensureLoaded 可能晚于本插件激活），所以惰性补一次。
  // 读接口（/v1/status、/failover）也要调它，但那些调用不该顺手改盘，
  // 所以给一个 persist 开关：只有真正处理请求/写配置时才落盘。
  function hydrate(options) {
    const persistChanges = options?.persist !== false
    if (hydrated) return
    hydrated = true
    const saved = currentState()?.autoMode
    if (!saved || typeof saved !== 'object') return
    for (const [sessionId, value] of Object.entries(saved)) {
      if (!sessionId) continue
      autoMode.set(sessionId, { since: Number(value?.since) || Date.now(), applied: undefined })
    }
    // 子代理继承会持续新增条目，落盘后永不减少 —— 长期用下来 state.json 里会攒出
    // 一堆早已结束的会话。这里只做有界清理：超过 30 天的、以及超出上限后最旧的。
    // 丢掉的都是很久没动过的会话，真要再用到时用户在输入框重新开一次 Auto 即可。
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000
    let pruned = 0
    for (const [sessionId, value] of [...autoMode.entries()]) {
      if (Number(value?.since) >= cutoff) continue
      autoMode.delete(sessionId)
      pruned += 1
    }
    const MAX_AUTO_ENTRIES = 300
    if (autoMode.size > MAX_AUTO_ENTRIES) {
      const byAge = [...autoMode.entries()].sort((a, b) => (Number(b[1]?.since) || 0) - (Number(a[1]?.since) || 0))
      for (const [sessionId] of byAge.slice(MAX_AUTO_ENTRIES)) {
        autoMode.delete(sessionId)
        pruned += 1
      }
    }
    if (pruned > 0) {
      logger?.info?.(`[model-health] failover: 清理 ${pruned} 个过期会话的 Auto 记录`)
      if (persistChanges) persist()
    }
    if (autoMode.size > 0) logger?.info?.(`[model-health] failover: 恢复 ${autoMode.size} 个会话的 Auto 模式`)
  }

  function isAuto(sessionId) {
    hydrate()
    return autoMode.has(sessionId)
  }

  function agentsRegistry() {
    try {
      return typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    } catch {
      return undefined
    }
  }

  // 子代理的会话元数据里带着 parentSession（dsh-subagent 的 childSessionMeta 写入），
  // 这是唯一公开可读的父子线索 —— AgentRegistry 只提供 isOwnedBy(child, owner) 这个单向判断。
  function parentSessionOf(agent) {
    try {
      const id = agent?.session?.header?.parentSession
      return typeof id === 'string' && id.length > 0 ? id : undefined
    } catch {
      return undefined
    }
  }

  // 沿父链向上找，直到命中一个真正开了 Auto 的会话（最多 8 层，防环）。
  function inheritedAutoRoot(agent) {
    const registry = agentsRegistry()
    let current = agent
    const seen = new Set()
    for (let depth = 0; depth < 8; depth += 1) {
      const parentId = parentSessionOf(current)
      if (!parentId || seen.has(parentId)) return undefined
      seen.add(parentId)
      if (autoMode.has(parentId)) return parentId
      current = registry?.get?.(parentId)
      if (!current) return undefined
    }
    return undefined
  }

  // 取该会话的 Auto 条目：自己开的直接用；子代理则继承父链上的 Auto。
  // 继承时给子代理建一条自己的记录（applied/origin 独立），避免父子互相覆盖。
  function autoEntryFor(sessionId, agent) {
    if (!sessionId) return undefined
    hydrate()
    const direct = autoMode.get(sessionId)
    if (direct) return direct
    if (!agent) return undefined
    const root = inheritedAutoRoot(agent)
    if (!root) return undefined
    const entry = { since: Date.now(), applied: undefined, origin: undefined, inheritedFrom: root }
    autoMode.set(sessionId, entry)
    stats.autoInherited += 1
    logger?.info?.(`[model-health] failover: 子代理 ${sessionId} 继承会话 ${root} 的 Auto 模式`)
    return entry
  }

  function setAuto(sessionId, enabled) {
    hydrate()
    if (!sessionId) return { enabled: false }
    if (enabled) {
      if (!autoMode.has(sessionId)) {
        autoMode.set(sessionId, { since: Date.now(), applied: undefined })
        pins.delete(sessionId) // 让下一次请求重新挑最优模型
        persist()
        logger?.info?.(`[model-health] failover: 会话 ${sessionId} 进入 Auto 模式`)
      }
      return { enabled: true, since: autoMode.get(sessionId).since }
    }
    if (autoMode.delete(sessionId)) {
      pins.delete(sessionId) // 退出后回到用户自己的选择
      userPicks.delete(sessionId)
      lastRoutes.delete(sessionId)
      // 连带清掉继承自它的子代理条目，否则它们会一直按 Auto 的激进策略跑
      for (const [id, value] of [...autoMode.entries()]) {
        if (value?.inheritedFrom !== sessionId) continue
        autoMode.delete(id)
        pins.delete(id)
        userPicks.delete(id)
        lastRoutes.delete(id)
      }
      persist()
      logger?.info?.(`[model-health] failover: 会话 ${sessionId} 退出 Auto 模式`)
    }
    return { enabled: false }
  }

  function note(entry) {
    const row = { at: Date.now(), ...entry }
    stats.recent.unshift(row)
    if (stats.recent.length > cfg.recentLimit) stats.recent.length = cfg.recentLimit
    // 只有「真的改变了路由」或「池闸拦下」才推给上层：会话内提示条与事件订阅者
    // 都不需要看到 pin-skip / auto-skip 这类中间态（它们不是用户可感知的切换）。
    if (typeof deps.onSwitch === 'function') {
      const kind = entry?.kind
      if (kind === 'switch' || kind === 'preempt' || kind === 'auto-pick' || kind === 'pool-guard' || kind === 'provider-escalation') {
        try {
          deps.onSwitch({ ...row, blocked: entry?.blocked === true })
        } catch {
          // 上层观察者出错不能影响路由
        }
      }
    }
    return row
  }

  function codeSet() {
    const set = new Set(cfg.enabled === false ? [] : cfg.codes)
    if (cfg.includeAuthAcrossProvider && cfg.allowCrossProvider) for (const code of OPTIONAL_CODES) set.add(code)
    return set
  }

  // ---- 参数兼容 / 切换落地确认（P0）----
  function paramOverrideOf(route) {
    if (!route?.provider || !route?.model) return undefined
    return paramOverrides.get(keyOf(route))
  }

  function rememberParamOverride(route, patch) {
    if (!route?.provider || !route?.model || !patch) return undefined
    const key = keyOf(route)
    const previous = paramOverrides.get(key) ?? {}
    const merged = mergeParamOverride(previous, patch)
    if (!merged) return previous.maxTokensCap || previous.dropTemperature ? previous : undefined
    const changed =
      merged.maxTokensCap !== previous.maxTokensCap ||
      merged.dropTemperature !== previous.dropTemperature
    const next = { ...merged, updatedAt: Date.now() }
    paramOverrides.set(key, next)
    if (changed) stats.paramLearned += 1
    if (paramOverrides.size > 500) {
      const oldest = paramOverrides.keys().next().value
      if (oldest !== undefined) paramOverrides.delete(oldest)
    }
    return next
  }

  function learnParamOverride(route, text) {
    const patch = parseParamOverride(text)
    if (!patch) return undefined
    const before = paramOverrideOf(route)
    const after = rememberParamOverride(route, patch)
    if (!after) return undefined
    const changed =
      !before ||
      after.maxTokensCap !== before.maxTokensCap ||
      after.dropTemperature !== before.dropTemperature
    return { override: after, changed, patch }
  }

  function applyParamCompat(config, route) {
    if (!config || typeof config !== 'object') return config
    const target = route ?? (config.provider && config.model ? config : undefined)
    const override = paramOverrideOf(target)
    if (!override) return config
    return applyParamOverride(config, override)
  }

  function applyRequestParamCompat(request) {
    if (!request || typeof request !== 'object') return request
    if (!request.provider || !request.model) return request
    return applyParamCompat(request, { provider: request.provider, model: request.model })
  }

  async function learnCatalogParamCap(route) {
    if (!route?.provider || !route?.model || typeof deps.catalogOf !== 'function') return undefined
    const key = keyOf(route)
    const cached = catalogParamCache.get(key)
    const TTL_MS = 5 * 60_000
    if (cached && Date.now() - cached.at < TTL_MS) return cached.cap || undefined
    let cap = 0
    try {
      const list = (await deps.catalogOf(route.provider, { allowFetch: false })) ?? []
      const hit = Array.isArray(list) ? list.find((model) => model && model.id === route.model) : undefined
      const raw = Number(hit?.maxTokens ?? hit?.maxOutputTokens ?? hit?.max_output_tokens)
      if (Number.isFinite(raw) && raw >= 1 && raw <= 10_000_000) cap = Math.floor(raw)
    } catch {
      // 目录拿不到不是错误：保持已学到的覆盖即可
    }
    catalogParamCache.set(key, { cap, at: Date.now() })
    if (catalogParamCache.size > 500) catalogParamCache.clear()
    if (cap > 0) rememberParamOverride(route, { maxTokensCap: cap })
    return cap || undefined
  }

  function paramRepairKey(sessionId, turn, route) {
    return `${sessionId ?? ''}${SEP}${turn ?? 0}${SEP}${keyOf(route)}`
  }

  function paramRepairCount(sessionId, turn, route) {
    return paramRepairs.get(paramRepairKey(sessionId, turn, route)) ?? 0
  }

  function markParamRepair(sessionId, turn, route) {
    const key = paramRepairKey(sessionId, turn, route)
    const next = (paramRepairs.get(key) ?? 0) + 1
    paramRepairs.set(key, next)
    if (paramRepairs.size > 400) {
      const oldest = paramRepairs.keys().next().value
      if (oldest !== undefined) paramRepairs.delete(oldest)
    }
    return next
  }

  function recordPendingSwitch(sessionId, from, to, turn, agent) {
    if (!sessionId || !to?.provider || !to?.model) return
    pendingSwitches.delete(sessionId)
    pendingSwitches.set(sessionId, {
      from: from?.provider && from?.model ? { provider: from.provider, model: from.model } : undefined,
      to: { provider: to.provider, model: to.model },
      turn,
      fromTurn: turn,
      at: Date.now(),
      agent,
    })
    if (pendingSwitches.size > 500) {
      const oldest = pendingSwitches.keys().next().value
      if (oldest !== undefined) pendingSwitches.delete(oldest)
    }
  }

  function markPendingFailed(sessionId, reason, detail = {}) {
    const pending = pendingSwitches.get(sessionId)
    if (!pending) return false
    pendingSwitches.delete(sessionId)
    stats.switchFailed += 1
    note({
      kind: 'switch-failed',
      sessionId,
      from: pending.from ? describe(pending.from) : undefined,
      to: describe(pending.to),
      reason,
      ...detail,
    })
    logger?.warn?.(
      `[model-health] failover: 切换到 ${describe(pending.to)} 未落地（${reason}${detail?.code ? `:${detail.code}` : ''}）`,
    )
    return true
  }

  function confirmLanded(sessionId, provider, model, event) {
    const pending = pendingSwitches.get(sessionId)
    if (!pending) return false
    if (pending.to.provider !== provider || pending.to.model !== model) return false
    pendingSwitches.delete(sessionId)
    stats.landed += 1
    lastLanded.set(sessionId, {
      provider,
      model,
      at: Date.now(),
      from: pending.from,
      turn: event?.data?.turn ?? pending.turn,
    })
    if (lastLanded.size > 500) {
      const oldest = lastLanded.keys().next().value
      if (oldest !== undefined) lastLanded.delete(oldest)
    }
    note({
      kind: 'landed',
      sessionId,
      turn: event?.data?.turn ?? pending.turn,
      from: pending.from ? describe(pending.from) : undefined,
      to: `${provider}/${model}`,
    })
    logger?.info?.(`[model-health] failover: 切换目标 ${provider}/${model} 已真实响应（landed=${stats.landed}）`)
    return true
  }

  function parseCompactionTarget(text) {
    const match = String(text ?? '').match(/Cannot switch to\s+([^\s:]+)\s*:\s*context compaction failed/i)
    if (!match) return undefined
    const raw = match[1]
    const at = raw.indexOf('/')
    if (at <= 0 || at === raw.length - 1) return undefined
    return { provider: raw.slice(0, at), model: raw.slice(at + 1) }
  }

  function agentForSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      const agent = registry?.get?.(sessionId)
      if (agent) return agent
    } catch {}
    try {
      const record = ctx.sessions?.get?.(sessionId)
      if (record && typeof record.then !== 'function') return record.agent ?? record
    } catch {}
    return undefined
  }

  async function handleCompactionFailure(session, event, error) {
    const sessionId = session?.id
    if (!sessionId) return
    const turn = Number.isInteger(event?.data?.turn) ? event.data.turn : undefined
    const text = textOf(error, error?.cause)
    const pending = pendingSwitches.get(sessionId)
    const parsed = parseCompactionTarget(text)
    const pin = pins.get(sessionId)
    const target = pending?.to ?? parsed ?? (pin ? { provider: pin.provider, model: pin.model } : undefined)
    stats.compactionFailed += 1
    const failedPending =
      pending &&
      (!Number.isInteger(turn) || !Number.isInteger(pending.fromTurn) || turn > pending.fromTurn)
    if (failedPending) {
      markPendingFailed(sessionId, 'compaction-failed', {
        code: error?.code ?? 'MODEL_SWITCH_COMPACTION_FAILED',
        turn,
      })
    }
    if (!target) {
      note({
        kind: 'compaction-failed',
        sessionId,
        turn,
        code: error?.code ?? 'MODEL_SWITCH_COMPACTION_FAILED',
        text: text.slice(0, 120),
        reason: 'no-target',
      })
      return
    }
    cool(target, 'COMPACTION_FAILED')
    note({
      kind: 'compaction-failed',
      sessionId,
      turn,
      route: describe(target),
      code: error?.code ?? 'MODEL_SWITCH_COMPACTION_FAILED',
      text: text.slice(0, 120),
    })
    logger?.warn?.(
      `[model-health] failover: 切换到 ${describe(target)} 时压缩失败（上下文装不下），冷却该目标并改选更大窗口`,
    )
    const agent = pending?.agent ?? agentForSession(sessionId)
    if (!agent) {
      note({ kind: 'compaction-failed', sessionId, turn, route: describe(target), reason: 'no-agent' })
      return
    }
    // readContextTokens 接受 agent（含 session.snapshotEvents）或 sessionId；
    // 这里拿到的是 session 对象，需要包成 { session } 才能读到真实 usage。
    const contextTokens = readContextTokens(agent ?? (session ? { session } : sessionId), { fresh: true })
    const failureWindow = windowNeedOf(target, error, error?.cause)
    const hardWindow = Math.max(contextTokens, failureWindow)
    const minWindow = headroomFloor(hardWindow, cfg.windowHeadroomTokens) || failureWindow
    const autoEntry = autoEntryFor(sessionId, agent)
    const auto = autoEntry !== undefined
    const next_ = await pick(target, {
      otherProvidersOnly: false,
      minWindow,
      hardWindow,
      ...poolOptionsOf(agent),
    })
    if (!next_) {
      stats.gaveUp += 1
      note({
        kind: 'compaction-exhausted',
        sessionId,
        turn,
        route: describe(target),
        ...minWindow ? { need: minWindow } : {},
      })
      logger?.warn?.(
        `[model-health] failover: 压缩失败后没有装得下当前上下文的可用候选${minWindow ? `（需要 ≥${minWindow} tokens 窗口）` : ''}`,
      )
      return
    }
    if (!budgetLeft(sessionId, turn ?? 0, auto)) {
      stats.gaveUp += 1
      note({ kind: 'budget', sessionId, turn, code: 'COMPACTION_FAILED', from: describe(target) })
      return
    }
    spend(sessionId, turn ?? 0)
    const effort = await alignEffort(target, next_)
    const previous = pins.get(sessionId)
    setPin(sessionId, {
      turn: turn ?? previous?.turn ?? 0,
      provider: next_.provider,
      model: next_.model,
      ...effort === undefined ? {} : { effort },
      origin: previous?.origin ?? { provider: target.provider, model: target.model },
      switches: (previous?.switches ?? 0) + 1,
      sticky: auto,
    })
    const applied = applyRoute(agent, next_, effort)
    if (auto && autoEntry) {
      autoEntry.applied = { provider: next_.provider, model: next_.model }
      autoEntry.appliedVia = applied
      delete autoEntry.userRoute
      autoEntry.origin ??= { provider: target.provider, model: target.model }
    }
    stats.switched += 1
    recordPendingSwitch(sessionId, target, next_, turn, agent)
    note({
      kind: 'switch',
      sessionId,
      turn,
      code: 'COMPACTION_FAILED',
      reason: 'compaction-failed',
      from: describe(target),
      to: describe(next_),
      applied,
    })
    logger?.warn?.(
      `[model-health] failover: 压缩失败后改选更大窗口 ${describe(next_)}（applied=${applied}）`,
    )
  }

  // 5xx 的具体状态码形如 HTTP_502，按前缀判定。
  // Auto 模式下放宽为「除了用户主动中断，任何失败都换」—— 用户选 Auto 的语义就是
  // 「我不关心是哪个模型，只要任务别断」。
  function routeable(code, auto = false) {
    // [@ 2026-11-05T23:58:00+08:00 | 模型不一致不路由,换谁都一样 | 修复 | failover.js#L404-L412 | 关联:failover.js#L536-L545]
    // ROUTE_CONFLICT 是我们自己在请求层改写路由造成的，模型本身没毛病。
    // 换下一个模型只会再撞同一堵墙，而且每个撞一次就把全池子冷却光（真机 25 个模型全灭）。
    // 所以它必须排在最前面直接判 false，不能被下面 routeAllErrors 的"一律切换"吞掉。
    if (code === 'ROUTE_CONFLICT') return false
    // 参数不兼容由同模型参数修复处理；内容审核是内容本身被拒，换模型/续写都不该发生。
    if (code === 'PARAM_INVALID' || code === 'CONTENT_REJECTED') return false
    // ABORTED = 用户主动按停。默认不切：这不是「能不能救」的问题，是不该替用户改主意。
    if (code === 'ABORTED') return cfg.routeAborted === true
    // 一律切换模式（用户 2026-10-23 指定为默认）：只要不是用户按停，就去试下一个模型。
    // 注意 INFRA（inactive context）也返回 true，但那是**口径一致**而非「有效」——
    // 实测该故障下 agent/request-error 钩子根本不触发（requests 有值、errorHook 为 0），
    // 所以这里放开并不等于它能救回来，日志里会如实标注。
    if (cfg.routeAllErrors !== false) return true
    // ---- 以下为 routeAllErrors=false 时的保守策略（原逻辑，保留可回退）----
    // INFRA 是宿主上下文已销毁：换谁都会在同一个地方抛错，所以不路由。
    if (code === 'INFRA') return false
    if (auto) return code !== 'ABORTED'
    const set = codeSet()
    if (set.has(code)) return true
    if (/^HTTP_5\d\d$/.test(code)) return true
    return false
  }

  // ---- 真实世界的失败往往没有分类 ----
  // dsh-agent-loop 对非 LlmError 一律包成 { message, code: 'UNKNOWN' }（见
  // dsh-agent-loop/lib/index.js:1021-1024）。实测：provider-x 的「refresh_token 已失效，请重新登录」
  // 就是 UNKNOWN —— 如果只看 code，凭证类故障在我们眼里等于「什么都没发生」，
  // includeAuthAcrossProvider 这个开关等于死开关。
  // 所以只在 code === 'UNKNOWN' 时，用错误文案做一次兜底归类；
  // 归类结果仍然走同一套策略（AUTH 需显式开启，QUOTA/RATE_LIMIT 才直接接管），
  // 所以误判的代价最多是「多换一次模型」，不会把不该切的切了。
  const MESSAGE_RULES = [
    // [@ 2026-11-05T23:55:00+08:00 | 模型不一致是我们自己的错,不记冷却也不换模型 | 修复 | failover.js#L430-L440 | 关联:failover.js#L536-L545]
    // 宿主 rc.5 的硬检查：step preparation 固定了模型后，请求层再改就报
    //   `agent/request proposed "X" after step preparation fixed "Y"`。
    // 这是**我们自己在请求层改写路由**造成的，跟模型好坏毫无关系——换哪个模型都一样。
    // 真机 2026-11-05 23:0x：外部应用会话靠 pin/preempt 每轮改请求，25 个模型挨个被记 10 分钟冷却，
    // 它只能说「试了 25 个模型都不通」。必须排在最前面拦住，否则会被下面的 5xx/网络规则误吞。
    [/step preparation fixed|proposed ".+" after step preparation/i, 'ROUTE_CONFLICT'],
    // 基础设施故障优先：cordis 的 `cannot get required service "llm" in inactive context`
    // 表示**插件/会话上下文已经销毁**，请求根本没发出去。这类错换模型、换厂商都无效，
    // 必须排在最前面，否则会被下面的 5xx/网络规则误判成可切换故障，白白切一轮（2026-10-23 实测）。
    [/inactive context|cannot get required service|sessionProjections/i, 'INFRA'],
    // 内容审核拒绝：同一段内容续写/换模型都不该自动继续。
    [CONTENT_REJECTED_TEXT, 'CONTENT_REJECTED'],
    // 参数错误：先学参数并同模型修复重试，不消耗切换预算。
    [PARAM_INVALID_TEXT, 'PARAM_INVALID'],
    // 压缩失败：目标是换更大的窗口，而不是当作普通窗口超限或未知错误。
    [COMPACTION_FAILED_TEXT, 'COMPACTION_FAILED'],
    [/refresh[_ ]token|重新登录|未登录|unauthori[sz]ed|invalid[ _-]?api[ _-]?key|api[ _-]?key|凭证|credential|access[ _-]?token/i, 'AUTH'],
    [/insufficient[ _-]?balance|余额|额度|credits?[ _-]?(exhausted|insufficient)|quota[ _-]?(exceeded|exhausted)|超出配额/i, 'QUOTA'],
    [/rate[ _-]?limit|too many requests|\b429\b|freestyle[ _-]?limit/i, 'RATE_LIMIT'],
    [/timeout|timed out|etimedout|\b408\b|\b504\b/i, 'TIMEOUT'],
    [/econnrefused|econnreset|enotfound|getaddrinfo|socket hang up|network error|fetch failed/i, 'TRANSPORT'],
    // 流被上游掐断（2026-10-23 实测：码是 UPSTREAM，文案是下面这句，之前一条都不匹配）
    [/stream ended before a completion event|upstream stream ended|may be incomplete|premature close|connection reset|socket closed|unexpected end of (stream|response)|terminated/i, 'TRANSPORT'],
    [/context[ _-]?length|context window|maximum context|too many tokens|exceeds the model window|preflight_compress_failed|over-window/i, 'CONTEXT_WINDOW_EXCEEDED'],
    [/\b50[0-9]\b|bad gateway|service unavailable|internal server error/i, 'SERVER'],
    // 地区封锁（2026-10-25 实测）：宿主有时只给 UNKNOWN，靠文案兜底识别。
    [/not available in your country|region[ _-]?blocked|country[ _-]?restricted|unsupported[ _-]?(country|region)|地区限制|区域限制/i, 'REGION_BLOCKED'],
    // 放最后：只有前面那些「真的是网络/上游挂了」的规则都没命中，才认定为候选自身坏了。
    // 顺序反了会把真 5xx 误判成「模型不可用」，冷却时间白等一轮（2026-10-23 实测教训）。
    [CANDIDATE_DEFECT_TEXT, 'UNUSABLE'],
  ]

  function textOf(...values) {
    return values
      .map((value) => {
        if (!value) return ''
        if (typeof value === 'string') return value
        if (typeof value.message === 'string') return value.message
        return ''
      })
      .filter(Boolean)
      .join(' ')
      .slice(0, 400)
  }

  // 返回 { code, raw, refined }：raw 永远保留宿主给的原始码，方便对账。
  function classify(rawCode, ...source) {
    const code = String(rawCode ?? 'UNKNOWN')
    const text = textOf(...source)
    // 别名优先：宿主自造码（如 UPSTREAM）先归一，再走后面的判定
    const alias = CODE_ALIASES[code]
    if (alias) return { code: alias, raw: code, refined: true, text: text.slice(0, 120) }
    // INVALID_REQUEST 默认不可切换（请求本身有问题）。但需要先区分：
    //   ① 内容审核拒绝 → CONTENT_REJECTED（不换模型、不续写）
    //   ② 请求参数不兼容 → PARAM_INVALID（学参数、同模型修复重试）
    //   ③ 候选/通道不可用 → UNUSABLE（换模型有效）
    // 其余 generic INVALID_REQUEST 保持原样。
    if (code === 'INVALID_REQUEST') {
      if (isContentRejectedText(text)) {
        return { code: 'CONTENT_REJECTED', raw: code, refined: true, text: text.slice(0, 120) }
      }
      if (isParamErrorText(text)) {
        return { code: 'PARAM_INVALID', raw: code, refined: true, text: text.slice(0, 120) }
      }
      if (CANDIDATE_DEFECT_TEXT.test(text)) {
        return { code: 'UNUSABLE', raw: code, refined: true, text: text.slice(0, 120) }
      }
      return { code, raw: code, refined: false, text: text.slice(0, 120) }
    }
    // 已知码直接采用。但 UNKNOWN 与宿主/适配器自造的**未知码**都要走文案兜底 ——
    // 照单全收会把自定义码（如 preflight_compress_failed 包装出来的）漏成「不可切换」。
    // 注意 UNKNOWN 本身不算「已知码」，否则文本归类会被整个跳过（27 组回归踩过）。
    if (code !== 'UNKNOWN' && (KNOWN_CODES.has(code) || /^HTTP_\d+$/.test(code))) return { code, raw: code, refined: false }
    if (!text) return { code, raw: code, refined: false }
    for (const [re, mapped] of MESSAGE_RULES) {
      if (re.test(text)) return { code: mapped, raw: code, refined: true, text: text.slice(0, 120) }
    }
    return { code, raw: code, refined: false, text: text.slice(0, 120) }
  }


  // ---- 模型窗口知识（纯本地，不发网络）----
  // 三个来源：① 故障文案里的精确窗口（"exceeds the model window 262144"）
  // ② 目录 description 的「128K context」字样 ③ supportedEfforts 顺手记下的 resolveModelInfo 结果。
  // 用途：窗口类故障换目标时，绝不把请求再塞进装不下的模型。
  const windows = new Map() // `${provider}${SEP}${model}` -> tokens
  function learnWindow(providerId, modelId, tokens) {
    const n = Number(tokens)
    if (n > 0) windows.set(`${providerId}${SEP}${modelId}`, Math.round(n))
  }
  function windowTokensOf(providerId, model) {
    const id = typeof model === 'object' ? model.id : model
    const key = `${providerId}${SEP}${id}`
    if (windows.has(key)) return windows.get(key)
    let w = 0
    if (model && typeof model === 'object') {
      w = Number(model.contextWindow ?? model.maxContextTokens ?? 0) || 0
      if (!w && typeof model.description === 'string') {
        const m = model.description.match(/(\d+(?:\.\d+)?)\s*([KM])\s*context/i)
        if (m) w = Math.round(Number(m[1]) * (m[2].toUpperCase() === 'M' ? 1048576 : 1024))
      }
    }
    if (w > 0) windows.set(key, w)
    return w > 0 ? w : undefined
  }
  // 从故障文案提取「至少要多大窗口」，顺带记下出事模型的真实窗口
  function windowNeedOf(route, ...source) {
    const text = textOf(...source)
    let need = 0
    const req = text.match(/context\s*~?\s*([\d,]+)\s*tokens/i)
    if (req) need = Number(req[1].replace(/,/g, ''))
    const win = text.match(/exceeds the model window\s*([\d,]+)/i)
    if (win && route) learnWindow(route.provider, route.model, Number(win[1].replace(/,/g, '')))
    // 压缩失败：summary is not smaller than the shadowed content (A estimated framed tokens >= B)
    // B 是被遮蔽的历史规模，目标窗口至少要装得下它。
    const compact = text.match(/estimated framed tokens\s*>=\s*([\d,]+)/i)
    if (compact) need = Math.max(need, Number(compact[1].replace(/,/g, '')))
    return need
  }

  // ---- 当前上下文大小：换模型必须装得下 ----
  // 读数来自 assistant/message 的 usage（宿主自己落的数），见 lib/session-context.js。
  // 缓存 15s：上下文只会缓慢增长，余量（windowHeadroomTokens）覆盖这点增量；
  // 失败处理热路径要 fresh=true，拿最新一次成功请求的实测值。
  const contextReadings = new Map() // sessionId -> { at, tokens }
  const CONTEXT_READING_TTL_MS = 15_000
  function rememberReading(sessionId, tokens) {
    if (!(tokens > 0)) return 0
    contextReadings.set(sessionId, { at: Date.now(), tokens })
    if (contextReadings.size > 400) {
      const oldest = contextReadings.keys().next().value
      if (oldest !== undefined) contextReadings.delete(oldest)
    }
    return tokens
  }
  function sessionRecordOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    try {
      return ctx.sessions?.get?.(sessionId)
    } catch {
      return undefined
    }
  }
  // 只读会话事件，不写任何东西。agent 拿不到时退回 ctx.sessions：
  // 该服务在某些宿主版本上返回 Promise，这条路径不能 await（调用点是同步的 pick 选项），
  // 所以「异步取回来就补进缓存」，本次返回缓存值（冷启动时是 0，下次就有读数）。
  function sessionOf(agentOrSessionId) {
    const agent = typeof agentOrSessionId === 'string' ? undefined : agentOrSessionId
    const sessionId = typeof agentOrSessionId === 'string' ? agentOrSessionId : agent?.session?.id
    if (agent?.session && typeof agent.session.snapshotEvents === 'function') {
      return { sessionId, session: agent.session }
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) return { sessionId: undefined, session: undefined }
    let record
    try {
      record = sessionRecordOf(sessionId)
    } catch {
      record = undefined
    }
    if (record && typeof record.then === 'function') {
      record
        .then((value) => {
          const session =
            typeof value?.snapshotEvents === 'function' ? value : value?.agent?.session ?? value?.session
          const tokens = contextTokensOfEvents(session?.snapshotEvents?.())
          rememberReading(sessionId, tokens)
        })
        .catch(() => {})
      return { sessionId, session: undefined }
    }
    const session =
      typeof record?.snapshotEvents === 'function' ? record : record?.agent?.session ?? record?.session
    return { sessionId, session }
  }
  function readContextTokens(agentOrSessionId, options = {}) {
    const { sessionId, session } = sessionOf(agentOrSessionId)
    if (!sessionId) return 0
    const cached = contextReadings.get(sessionId)
    if (options.fresh !== true && cached && Date.now() - cached.at < CONTEXT_READING_TTL_MS) return cached.tokens
    let events
    try {
      events = session?.snapshotEvents?.()
    } catch {
      events = undefined
    }
    const tokens = contextTokensOfEvents(events)
    if (tokens > 0) return rememberReading(sessionId, tokens)
    return cached?.tokens ?? 0
  }

  // 目录没给窗口的候选，落地前问一次本地模型信息（resolveModelInfo 在 supportedEfforts
  // 里已经是热路径调用，且有缓存）。拿不到就保持「未知」，不因为查不到就否掉一个候选。
  async function resolveWindowOf(route) {
    if (!route || typeof route !== 'object') return undefined
    const known = windowTokensOf(route.provider, route.model)
    if (known !== undefined) return known
    if (typeof ctx.llm?.resolveModelInfo !== 'function') return undefined
    try {
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model)
      const win = Number(info?.context?.contextWindow ?? info?.contextWindow ?? info?.maxContextTokens) || 0
      if (win > 0) {
        learnWindow(route.provider, route.model, win)
        return win
      }
    } catch {
      // 拿不到窗口不是错误：候选仍可用，只是无法证明它装不下
    }
    return undefined
  }

  // 给 auto-continue 用：判断一次切换是「降级」还是「同档/升级」需要窗口与档位。
  // 这里返回的是本地知识（目录/学习到的窗口 + lib/rank.js 的档位），不发网络请求。
  // 窗口优先取 learnWindow 学到的真值；没有就退回 rankOf 的 contextWindow
  // （scoreModel 直接从目录模型对象里读），并把结果记进窗口表，供 pick 复用。
  function routeInfoOf(providerId, modelId) {
    const rank = typeof deps.rankOf === 'function' ? deps.rankOf(providerId, modelId) : undefined
    let win = windowTokensOf(providerId, modelId)
    if (win === undefined) {
      const fromCatalog = Number(rank?.contextWindow) || 0
      if (fromCatalog > 0) {
        learnWindow(providerId, modelId, fromCatalog)
        win = fromCatalog
      }
    }
    // [@ 2026-12-13T11:41:00+08:00 | 窗口兜底补健康记录,窗口误判成0导致假降级 | 修复 | failover.js#L714-L732]
    // 事故：日志里 glm-5.3 的 window 一直是 0，judgeSwitch 因此把正常切换判成 rank-drop。
    // rank 表来自 cachedCatalog，目录缓存早于配置更新时 contextWindow 会是 null；
    // 健康记录（state.providers[p].models[m]）读的是配置里真实的 contextWindow，是可靠兜底。
    if (win === undefined) {
      const st = currentState()
      const fromHealth = Number(st?.providers?.[providerId]?.models?.[modelId]?.contextWindow) || 0
      if (fromHealth > 0) {
        learnWindow(providerId, modelId, fromHealth)
        win = fromHealth
      }
    }
    return {
      provider: providerId,
      model: modelId,
      window: win ?? 0,
      rank: Number(rank?.rank) || 0,
      tier: rank?.tier,
      free: rank ? rank.free === true : undefined,
    }
  }

  function cooling(key) {
    const hit = cooldowns.get(key)
    if (!hit) return false
    if (hit.until > Date.now()) return true
    cooldowns.delete(key)
    return false
  }

  function cool(route, code) {
    // 模型不一致（我们自己改请求造成的）不该记在模型头上：不冷却、不累计、不触发移除。
    // 否则 25 个模型会在几分钟内被逐个"判死"，而它们其实一个都没坏。
    if (code === 'ROUTE_CONFLICT') return 0
    // 窗口不够和额度一样是「不会自己好」的故障：模型的 contextWindow 是物理属性
    const quota = /QUOTA/.test(code) || code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'COMPACTION_FAILED'
    const base = quota ? cfg.quotaCooldownMs : cfg.cooldownMs
    // 连续命中同一模型时指数退避，避免在少数模型之间来回抖动
    const previous = cooldowns.get(keyOf(route))
    const count = (previous?.count ?? 0) + 1
    const until = Date.now() + Math.min(base * 2 ** (count - 1), Math.max(base, cfg.quotaCooldownMs))
    cooldowns.set(keyOf(route), { until, code, count, model: route.model })
    noteBanFail(route, code)
    return until
  }

  // [@ 2026-11-05T22:05:00+08:00 | 连续失败到阈值就从选择器移除 | 项目 | failover.js#L540-L575 | 关联:index.js#L900-L930]
  // 用户 2026-11-05 21:38 要求：「运行中如果这个模型请求几次过后还是不通，就自动移除，
  // 下次模型健康检测连通再重新加回输入框的选择器」。
  // 注意不能复用上面的 count：cooling() 在冷却过期时会 delete 记录，count 跟着清零，
  // 2 分钟冷却后永远到不了 3 次。所以这里单独记，用 30 分钟窗口。
  // 移除走的是「非 manual 的 disabled」——下次探测 ok 时 applyHealth 会自动放回来，
  // 这正是用户要的「检测连通再重新加入」。
  const banFails = new Map() // key -> { count, since }
  function noteBanFail(route, code) {
    const limit = Number(cfg.banAfterFailures ?? 3)
    if (!(limit > 0)) return
    const key = keyOf(route)
    const now = Date.now()
    const windowMs = Number(cfg.banWindowMs ?? 30 * 60_000)
    const prev = banFails.get(key)
    const inWindow = prev && now - prev.since <= windowMs
    const count = inWindow ? prev.count + 1 : 1
    const since = inWindow ? prev.since : now
    banFails.set(key, { count, since })
    if (count < limit) return
    banFails.delete(key) // 已经处理过，重置，避免每失败一次都通知一遍
    const span = Math.max(1, Math.round((now - since) / 60000))
    try {
      const st = typeof state === 'function' ? state() : undefined
      const p = st?.providers?.[route.provider]
      if (!p) return
      if (!Array.isArray(p.disabled)) p.disabled = []
      if (p.disabled.includes(route.model)) return
      p.disabled.push(route.model)
      // 关键：**不写 manual**。applyHealth 只在「非 manual」时才按探测结果自动开关，
      // 所以这里不写，下次探测 ok 就会把它自动放回选择器 —— 正是用户要的"连通了再加回来"。
      void Promise.resolve(persistState?.()).catch?.(() => {})
      logger?.warn?.(
        `[model-health] ${route.provider}/${route.model} 连续失败 ${count} 次/${span} 分钟（${code}），已从选择器移除；下次探测通过会自动恢复`,
      )
    } catch (error) {
      logger?.warn?.(`[model-health] 移除模型失败: ${error?.message ?? error}`)
    }
  }

  // 记一次「这个厂商又失败了」，返回到目前为止的连续次数（90s 窗内）。
  function bumpProviderFail(provider) {
    if (typeof provider !== 'string' || provider.length === 0) return 0
    const now = Date.now()
    const previous = providerFails.get(provider)
    const count = previous && now - previous.at <= PROVIDER_FAIL_WINDOW_MS ? previous.count + 1 : 1
    providerFails.set(provider, { count, at: now })
    if (providerFails.size > 200) {
      for (const [key, value] of providerFails) {
        if (now - value.at > PROVIDER_FAIL_WINDOW_MS) providerFails.delete(key)
      }
    }
    return count
  }

  // 厂商级故障：同一厂商在窗口内连续失败达到阈值 ⇒ 同厂商换模型已经没有意义。
  function providerLevelFailure(provider) {
    const hit = providerFails.get(provider)
    if (!hit) return false
    if (Date.now() - hit.at > PROVIDER_FAIL_WINDOW_MS) return false
    const threshold = providerThresholdOf()
    return hit.count >= threshold
  }

  // 健康判据与 index.js 的 visible() 同源，但不依赖 filterCatalog 开关：
  // failover 必须自己确认「这个模型上次检测是 ok」，否则会把请求送到已知坏模型。
  function healthy(providerId, modelId, options) {
    // Host adapter may supply the unified availability decision (engine.decide).
    // Returning a boolean overrides the legacy local check; undefined falls back.
    if (typeof deps.healthy === 'function') {
      try {
        const verdict = deps.healthy(providerId, modelId, options)
        if (typeof verdict === 'boolean') return verdict
      } catch {
        // fall through to the built-in check
      }
    }
    const record = currentState()?.providers?.[providerId]
    if (!record) return true // 从未检测过：保留，靠失败再来一次
    // 只按模型判定，不看厂商级熔断：同厂商其它模型失败不代表这个模型不可用。
    // [@ 2026-11-14T00:05:00+08:00 | 手动禁用必须生效,去掉 manual 豁免 | 修复 | failover.js#L659 | 关联:index.js#L380]
    // 老板 2026-11-14：「模型健康里关掉了，为什么还在用」。
    // 原条件 `disabled && !manual` 的本意是「探测自动关掉的，别覆盖用户手动开过的」，
    // 但 toggle 手动禁用时**同时**写 disabled 和 manual（index.js#L1408-1410），
    // 于是手动禁用的模型恰好落在 manual 里 → 条件为假 → 依然被当成可用。
    // 「手动开过别被自动关」这件事 index.js#L1045 已经用 `!p.manual.includes` 拦住了，
    // 这里不需要再豁免一次。disabled 就是 disabled，与 visible() 保持同一口径。
    if ((record.disabled ?? []).includes(modelId)) return false
    const health = record.models?.[modelId]
    if (!health) return true
    return health.state === 'ok'
  }

  // [@ 2026-12-07T14:40:00+08:00 | 去外部应用硬编码,池只按用户配置解析 | 重构 | failover.js#L690-L800]
  // 这个插件是通用开源件：**不假定**任何客户装了外部应用。
  // 因此这里不再读 `~/external-app/state.json`，也不再写死「外部应用工作区」这种判定。
  // 池的归属完全由宿主侧（index.js 的 poolForSession）按用户配置解析：
  //   state.bindings[sessionId] > pool.rules（cwd 前缀/标签）> pool.workspaceBindings > 默认池
  // 「专属池」的语义靠池自身的字段表达，而不是靠某个产品的名字：
  //   autoMode  → 该池的会话强制走 Auto（管控型池，例如外部应用/受管客户端）
  //   enforce   → 请求层拦截池外模型并预选池内成员（硬隔离）
  //   tierLock  → 切换时是否优先同档位
  // 旧的 pet 名字只是「一个保留池名」，配置了 workspace 绑定后照旧生效。
  function genericScopeOf(agent) {
    if (typeof deps.poolOf !== 'function') return undefined
    try {
      const resolved = deps.poolOf(agent)
      if (!resolved || typeof resolved !== 'object') return undefined
      if (resolved.keys === null || resolved.keys === undefined) return undefined
      if (!(resolved.keys instanceof Set)) return undefined
      return {
        keys: resolved.keys,
        tierLock: resolved.tierLock,
        name: resolved.name,
        enforce: resolved.enforce === true,
        autoMode: resolved.autoMode === true,
        matchedBy: resolved.matchedBy,
      }
    } catch (error) {
      logger?.warn?.(`[model-health] failover: pool resolution failed (${error?.message ?? error})`)
      return undefined
    }
  }
  const scopeOf = (agent) => genericScopeOf(agent)
  /** pick() options for an agent (undefined-safe). */
  function poolOptionsOf(agent) {
    const scope = scopeOf(agent)
    if (!scope) return {}
    return { pool: scope.keys, tierLock: scope.tierLock, poolName: scope.name }
  }
  // 会话标记：stream guard 只有 request.sessionId，拿不到 cwd，靠这里补。
  // 值从布尔升级为 { keys, tierLock, name }，空值表示「无限制」。
  const poolSessions = new Map()
  function markPoolSession(sessionId, scope) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (scope && scope.keys instanceof Set) poolSessions.set(sessionId, { ...scope, at: Date.now() })
    else poolSessions.delete(sessionId)
    if (poolSessions.size > 400) {
      const cutoff = Date.now() - 12 * 60 * 60 * 1000
      for (const [id, item] of poolSessions) if ((item?.at ?? 0) < cutoff) poolSessions.delete(id)
    }
  }
  function poolOptionsForSession(sessionId) {
    if (typeof sessionId !== 'string') return {}
    const hit = poolSessions.get(sessionId)
    if (!hit) return {}
    hit.at = Date.now()
    return { pool: hit.keys, tierLock: hit.tierLock, poolName: hit.name }
  }
  // 给 HTTP 层用：这个会话在最近的请求里被判定为「受某个池限制」。
  // `pet` 只是其中一个池名；没有配置任何池时这里恒为 false。
  function isPetSession(sessionId) {
    const hit = typeof sessionId === 'string' ? poolSessions.get(sessionId) : undefined
    return Boolean(hit) && hit.name === 'pet'
  }
  function poolScopeForSession(sessionId) {
    const hit = typeof sessionId === 'string' ? poolSessions.get(sessionId) : undefined
    if (!hit) return undefined
    return { name: hit.name, size: hit.keys.size, tierLock: hit.tierLock, enforce: hit.enforce === true }
  }

  function score(candidate, current, latencyOf) {    let value = 0
    if (candidate.provider === current.provider) value += 1000 // 同厂商优先：凭证/计费/合规都不变
    for (const re of preferRe) if (re.test(candidate.model)) value += 2000
    const latency = latencyOf(candidate.provider, candidate.model)
    if (Number.isFinite(latency)) value -= Math.min(400, latency / 20) // 越快越靠前，权重不超过半档
    return value
  }

  function latencyOf(providerId, modelId) {
    const health = currentState()?.providers?.[providerId]?.models?.[modelId]
    return health?.latencyMs
  }

  async function pick(current, options = {}) {
    const includeCurrent = options.includeCurrent === true
    // 凭证类错误：同厂商换模型没有意义（共用 key），只在别的厂商里找
    const otherProvidersOnly = options.otherProvidersOnly === true
    // 窗口类故障：只挑装得下的模型（见 windowTokensOf）；
    // 2026-12-09 起，普通故障也会带上「当前上下文 + 余量」作为下限（见 readContextTokens/headroomFloor）。
    // 两个门槛必须分开：
    //   minWindow  = 上下文 + 输出余量（**偏好**：贴着上限会立刻触发压缩提示）
    //   hardWindow = 上下文本身（**硬条件**：装不下这次请求必然失败）
    // 只给 minWindow 时按旧语义当成硬条件（向后兼容）。
    const minWindow = Number(options.minWindow) || 0
    const hardWindow = Number(options.hardWindow) > 0 ? Number(options.hardWindow) : minWindow
    // 只因为「贴着窗口」被排除的候选：一个都不剩时用它兜底（总比原地不动强）。
    const tight = []
    let windowBlocked = false
    // 池限制：`pool` 是通用名，`petPool` 保留为旧调用点/旧测试的别名。
    // undefined = 不限；Set = 只允许集合内成员（空 Set ⇒ 一个候选都没有）。
    const pool = options.pool !== undefined ? options.pool : options.petPool
    // 强弱档位：'prefer' = 先在同档位里找，找不到才放开（可用性优先）；
    // 'off' = 完全不看档位。绝不允许靠耗时推断强弱（见 lib/rank.js）。
    const tierLock = options.tierLock ?? cfg.tierLock ?? 'prefer'
    const rankOf = typeof deps.rankOf === 'function' ? deps.rankOf : null
    const providers = ctx.llm.listProviders()
    let out = []
    for (const provider of providers) {
      if (regionBlocked.has(provider.id)) continue
      if (!cfg.allowCrossProvider && provider.id !== current.provider) continue
      if (otherProvidersOnly && provider.id === current.provider) continue
      let models = []
      try {
        // allowFetch:false —— 换模型是热路径，绝不在这里发网络请求
        models = (await catalogOf(provider.id, { allowFetch: false })) ?? []
      } catch {
        continue
      }
      for (const model of models) {
        const same = provider.id === current.provider && model.id === current.model
        if (same && !includeCurrent) continue
        if (!healthy(provider.id, model.id, options)) continue
        // 池限制由调用方按会话判定（options.pool）
        if (pool !== undefined && !pool.has(provider.id + '/' + model.id)) continue
        if (excludeRe.some((re) => re.test(model.id))) continue
        if (cooling(`${provider.id}${SEP}${model.id}`)) continue
        const win = windowTokensOf(provider.id, model)
        // 硬条件：已知装不下当前上下文 ⇒ 换过去也是失败，绝不选。
        if (hardWindow > 0 && win !== undefined && win < hardWindow) {
          stats.windowFiltered += 1
          windowBlocked = true
          continue
        }
        // 偏好条件：装得下但贴着上限（会被压缩提示盯上）⇒ 先不用，留作兜底。
        if (minWindow > 0 && win !== undefined && win < minWindow) {
          tight.push({ provider: provider.id, model: model.id, win, free: undefined, rank: undefined })
          windowBlocked = true
          continue
        }
        const meta = rankOf ? rankOf(provider.id, model.id) : undefined
        const free = meta ? meta.free === true : /:free$/i.test(String(model.id))
        out.push({ provider: provider.id, model: model.id, win, free, rank: meta?.rank })
      }
    }
    if (out.length === 0) {
      // 没有「宽松装得下」的候选：如果有「刚好装得下」的，选窗口最大的那个当最后手段。
      // 这既不会把请求塞进装不下的模型，也不会因为余量不够就让任务原地卡死。
      // 事故教训是「选了个更小的坑」，不是「绝不允许贴着窗口」。
      if (tight.length > 0) {
        tight.sort((a, b) => b.win - a.win)
        stats.windowTightPicks += 1
        return { provider: tight[0].provider, model: tight[0].model }
      }
      if (windowBlocked) stats.windowGap += 1
      return undefined
    }
    // 有「已知装得下」的候选就只在它们里挑；全未知才退而求其次碰运气
    // （碰错了也没关系：下一次窗口故障会把它的窗口教给 windows 表）
    if (minWindow > 0) {
      const known = out.filter((r) => r.win !== undefined)
      if (known.length > 0) out = known
    }
    // 付费优先：当前模型不是免费时，只要还有付费/未知候选，就不选免费模型。
    // 事故里的落点正是免费小模型（rank 1 / 256k）；「能用」和「能把任务做完」是两件事。
    const preferPaid = options.preferPaid !== false && cfg.preferPaidModels !== false
    if (preferPaid) {
      const currentMeta = rankOf ? rankOf(current.provider, current.model) : undefined
      const currentFree = currentMeta ? currentMeta.free === true : /:free$/i.test(String(current.model))
      if (currentFree !== true) {
        const paid = out.filter((row) => row.free !== true)
        if (paid.length > 0 && paid.length < out.length) {
          stats.paidPreferred += 1
          out = paid
        }
      }
    }
    // 档位闸：一个旗舰模型因为限流挂掉时，不该被换成 nano/免费小模型 —— 那会让
    // 工具调用能力和上下文处理能力同时下降，任务表面上「继续了」实际做不动。
    // 同档位（±1）里有人可用就只用它们；一个都没有才放开（可用性优先）。
    if (rankOf && tierLock !== 'off') {
      try {
        const currentRank = rankOf(current.provider, current.model)?.rank
        if (Number.isFinite(currentRank) && currentRank > 0) {
          const banded = out.filter((row) => {
            const rank = rankOf(row.provider, row.model)?.rank
            return Number.isFinite(rank) && rank > 0 && Math.abs(rank - currentRank) <= 1
          })
          if (banded.length > 0) out = banded
        }
      } catch {
        // ranking 只是偏好，出错就按原候选走
      }
    }
    out.sort((a, b) => score(b, current, latencyOf) - score(a, current, latencyOf))
    // 落地前核验：目录没给窗口的候选，问一次本地模型信息（有缓存），装不下就换下一个。
    // 最多核验 maxWindowChecks 次 —— 失败处理是热路径，不能被串行查询拖成几秒钟。
    // 「查不到窗口」不等于「装不下」：保持原样放行，让下一次窗口故障把真窗口教给 windows 表。
    const maxChecks = Math.max(0, Number(cfg.maxWindowChecks) || 0)
    let checks = 0
    for (const row of out) {
      if (minWindow > 0 && row.win === undefined && checks < maxChecks) {
        checks += 1
        stats.windowChecked += 1
        const win = await resolveWindowOf(row)
        if (win !== undefined) {
          row.win = win
          if (win < minWindow) {
            stats.windowFiltered += 1
            continue
          }
        }
      }
      // 降到更低档位也要留痕：可用性优先是对的，但「为什么这次变弱了」必须能查。
      const currentRank = rankOf ? rankOf(current.provider, current.model)?.rank : undefined
      const pickedRank = row.rank ?? (rankOf ? rankOf(row.provider, row.model)?.rank : undefined)
      if (
        Number.isFinite(currentRank) &&
        currentRank > 0 &&
        Number.isFinite(pickedRank) &&
        pickedRank > 0 &&
        pickedRank < currentRank
      ) {
        stats.degradedPicks += 1
      }
      return { provider: row.provider, model: row.model }
    }
    if (out.length > 0) stats.windowGap += 1
    return undefined
  }

  function budgetLeft(sessionId, turn, auto) {
    const key = `${sessionId}${SEP}${turn}`
    const used = turnSwitches.get(key) ?? 0
    const limit = auto ? cfg.autoMaxSwitchesPerTurn : cfg.maxSwitchesPerTurn
    return used < limit
  }

  // pins 只服务「同一 turn 维持备用模型 / Auto 跨 turn sticky」，会话走完就没用了。
  // 长时间运行会累积，超过上限从最旧（最早插入）的开始丢。
  function setPin(sessionId, value) {
    pins.set(sessionId, value)
    const limit = Number(cfg.maxPins) > 0 ? Number(cfg.maxPins) : 500
    if (pins.size <= limit) return value
    let drop = pins.size - Math.max(1, Math.floor(limit / 2))
    for (const key of pins.keys()) {
      if (drop <= 0) break
      if (key === sessionId) continue
      pins.delete(key)
      drop -= 1
    }
    return value
  }

  // 记录「用户这一轮手动选了什么」，同样带上限，避免长跑累积。
  // 读「开了 Auto 之后用户手动选过什么」。
  // session 里每次手动/程序化改选都会 append 一条 model/selection，时间戳用于和 Auto 的启用时刻比较；
  // 我们自己 applyRoute 写的那条与 state.applied 相同，调用方会排除。
  function recentUserSelection(agent, since) {
    try {
      const events = agent?.session?.snapshotEvents?.()
      if (!Array.isArray(events) || events.length === 0) return undefined
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i]
        if (event?.type !== 'model/selection') continue
        if (!(Number(event.time ?? 0) > since)) return undefined
        const provider = event.data?.provider
        const model = event.data?.model
        if (!provider || !model) return undefined
        return { provider, model }
      }
    } catch {
      // 会话日志不可读时按「没有手动选择」处理
    }
    return undefined
  }

  function setUserPick(sessionId, turn, route) {
    userPicks.set(sessionId, { turn, provider: route.provider, model: route.model })
    const limit = Number(cfg.maxPins) > 0 ? Number(cfg.maxPins) : 500
    if (userPicks.size <= limit) return
    let drop = userPicks.size - Math.max(1, Math.floor(limit / 2))
    for (const key of userPicks.keys()) {
      if (drop <= 0) break
      if (key === sessionId) continue
      userPicks.delete(key)
      drop -= 1
    }
  }

  function spend(sessionId, turn) {
    const key = `${sessionId}${SEP}${turn}`
    turnSwitches.set(key, (turnSwitches.get(key) ?? 0) + 1)
    // Map 保持插入顺序：超量时从最旧的开始丢弃，不动刚写入的计数
    if (turnSwitches.size > 400) {
      let drop = turnSwitches.size - 200
      for (const k of turnSwitches.keys()) {
        if (drop-- <= 0) break
        turnSwitches.delete(k)
      }
    }
  }



  function overrideConfig(resolved, route, reasoningEffort) {
    const { reasoningEffort: _dropped, ...rest } = resolved
    // reasoningEffort 是模型私有参数：新模型支持同一个档位就保留，不支持才丢弃
    // （由 alignEffort 判定），否则新模型可能抛 UNSUPPORTED_REASONING_EFFORT。
    return {
      ...rest,
      provider: route.provider,
      model: route.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }
  }

  // 思考度对齐：不同模型的 effort 档位不是同一套（有的 minimal/low/medium/high，
  // 有的只有 high）。这里先问目标模型支持哪些，能保留原档位就保留，
  // 保留不了才回落到它自己的默认值 —— 而不是无脑清空。
  const effortCache = new Map() // `${provider}\0${model}` -> Set<string> | null
  async function supportedEfforts(route) {
    const key = `${route.provider}${SEP}${route.model}`
    if (effortCache.has(key)) return effortCache.get(key)
    let ids = null
    try {
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model)
      // 顺带记下窗口知识：resolveModelInfo 是唯一能拿到权威 contextWindow 的本地路径
      learnWindow(route.provider, route.model, info?.context?.contextWindow ?? info?.contextWindow ?? info?.maxContextTokens)
      const efforts = info?.reasoning?.efforts
      if (Array.isArray(efforts)) {
        ids = new Set(efforts.map((item) => String(item?.id)).filter((id) => id.length > 0))
        if (ids.size === 0) ids = null
      }
    } catch {
      ids = null
    }
    effortCache.set(key, ids)
    if (effortCache.size > 500) effortCache.clear()
    return ids
  }

  async function alignEffort(source, route) {
    const effort = source?.reasoningEffort
    if (effort === undefined || effort === null || effort === '') return undefined
    const ids = await supportedEfforts(route)
    if (ids === null) return undefined // 查询失败：宁可回落到默认，也不要冒 UNSUPPORTED 的风险
    return ids.has(String(effort)) ? effort : undefined
  }

  // 子代理（subagent）不归 API 会话管理层管，别去碰它的 selection 对象；
  // 它只需要请求层改写 + failover 就够。
  function isTopLevel(agent) {
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      if (!registry || typeof registry.roots !== 'function') return true
      return registry.roots().includes(agent)
    } catch {
      return true
    }
  }

  // 首选路径：走官方 sessionController 的 selection API，等价于「用户自己换模型」——
  // 会写进 model/selection 事件（durable、可重放）、同步输入框显示，
  // 并由 installModelSelection 在 agent/request 里无条件生效，不依赖监听器顺序。
  // 这条路不可用时（服务缺失/版本变动/子代理），onRequest 里的 waterfall 改写会兜底。
  function applyRoute(agent, route, reasoningEffort) {
    const next_ = {
      provider: route.provider,
      model: route.model,
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
    }
    try {
      if (!isTopLevel(agent)) {
        stats.appliedByWaterfall += 1
        return 'waterfall'
      }
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
      const agents = controller?.agents
      if (agents && typeof agents.selectForNextRequest === 'function') {
        agents.selectForNextRequest(agent, next_)
        // selectForNextRequest 只改 current（下一次装配快照才生效）；
        // 当前失败的这一步已经算过装配，必须同时改 assembled 才能让紧随其后的重试立刻换模型。
        const selection = typeof agents.selectionFor === 'function' ? agents.selectionFor(agent) : undefined
        if (selection) {
          selection.current = next_
          selection.assembled = next_
        }
        stats.appliedByController += 1
        return 'controller'
      }
      // [@ 2026-11-05T21:52:00+08:00 | 补一条 agent.model.select 兜底 | 修复 | failover.js#L845-L875 | 关联:failover.js#L1259-L1275]
      // 宿主 rc.5 的报错原文是 `use agent.model.select() before step preparation`——
      // 说明官方路径是 agent.model.select，而上面那个 selectForNextRequest 在 asar 里根本搜不到。
      // 不知道它接受什么签名，所以两种形态都试一遍，失败就算了（不抛、不误伤）。
      const modelNs = agent?.model
      if (modelNs && typeof modelNs.select === 'function') {
        for (const arg of [next_, [next_.provider, next_.model]]) {
          try {
            const outcome = modelNs.select.call(modelNs, ...(Array.isArray(arg) ? arg : [arg]))
            // 有些实现返回 Promise，不等它（我们只想让下一次装配读到新值）
            if (outcome && typeof outcome.catch === 'function') outcome.catch(() => {})
            stats.appliedByController += 1
            stats.appliedByModelSelect = (stats.appliedByModelSelect ?? 0) + 1
            return 'controller'
          } catch {
            /* 这个形态不对，试下一个 */
          }
        }
      }
    } catch (error) {
      logger?.warn?.(`[model-health] failover: 无法通过 sessionController 切换，退回请求层改写: ${error?.message ?? error}`)
    }
    stats.appliedByWaterfall += 1
    return 'waterfall'
  }

  // 会话**此刻实际在用**的模型。payload 只带 provider，model 与思考档位要从请求头取；
  // 会话刚建立、还没有 request/header 落盘时退到 AgentOptions 上配的值。
  // 拿不到 model 就返回 undefined —— 绝不猜：冷却记在空路线上会让 pick 把刚失败的那个再挑回来。
  function currentRoute(agent, payload) {
    const headerConfig = agent.session?.requestHeader?.()?.config
    const model = headerConfig?.model || agent.options?.model || ''
    if (!model) return undefined
    return {
      provider: headerConfig?.provider ?? payload?.provider ?? '',
      model,
      ...headerConfig?.reasoningEffort === undefined ? {} : { reasoningEffort: headerConfig.reasoningEffort },
    }
  }

  // ---- 扩展点 1：请求失败后决定是否换模型重试 ----
  async function onRequestError(payload, next) {
    if (cfg.enabled === false) return next()
    const agent = payload?.agent
    const failure = payload?.failure
    const signal = payload?.signal
    if (!agent || signal?.aborted) return next()
    const verdict = classify(failure?.code, failure, failure?.cause)
    const code = verdict.code
    const sessionId = agent.session?.id
    const autoEntry = sessionId ? autoEntryFor(sessionId, agent) : undefined
    const auto = autoEntry !== undefined
    const failText = textOf(failure, failure?.cause)

    // 参数不兼容：先学参数覆盖，再让宿主在同一 step 内用同模型重试。
    // 不调用 next()（下游 llm-retry 只会拿同一份非法参数重试），也不消耗切换预算。
    if (code === 'PARAM_INVALID') {
      const route = currentRoute(agent, payload)
      if (!route) {
        note({ kind: 'param-invalid', sessionId, turn: payload.turn, code, raw: verdict.raw, text: verdict.text, reason: 'no-route' })
        return next()
      }
      const learned = learnParamOverride(route, failText)
      const override = paramOverrideOf(route)
      const maxRepairs = Math.max(1, Math.floor(Number(cfg.maxParamRepairs) || 2))
      const used = paramRepairCount(sessionId, payload?.turn, route)
      if (override && used < maxRepairs) {
        const attempt = markParamRepair(sessionId, payload?.turn, route)
        stats.paramRepairs += 1
        note({
          kind: 'param-repair',
          sessionId,
          turn: payload.turn,
          route: describe(route),
          code,
          raw: verdict.raw,
          attempt,
          maxRepairs,
          ...override.maxTokensCap === undefined ? {} : { maxTokensCap: override.maxTokensCap },
          ...override.dropTemperature === true ? { dropTemperature: true } : {},
          learned: learned?.changed === true,
          text: verdict.text,
        })
        logger?.warn?.(
          `[model-health] failover: ${describe(route)} 参数不兼容（${verdict.text || failText || verdict.raw}），` +
            `已学习参数覆盖（maxTokens=${override.maxTokensCap ?? '保持'}，dropTemperature=${override.dropTemperature === true}），` +
            `同模型重试 ${attempt}/${maxRepairs}，不消耗切换预算`,
        )
        return { kind: 'retry' }
      }
      note({
        kind: 'param-unfixable',
        sessionId,
        turn: payload.turn,
        route: describe(route),
        code,
        raw: verdict.raw,
        text: verdict.text,
        reason: override ? 'repair-budget-exhausted' : 'unparsed-parameter-limit',
      })
      logger?.warn?.(
        `[model-health] failover: ${describe(route)} 参数不兼容但无法继续修复（${override ? '重试次数已用尽' : '文案未给出可学习的限制'}），不切换模型`,
      )
      return next()
    }

    // 内容审核拒绝：不是模型故障，不冷却、不换模型；auto-continue 也会明确阻断续写。
    if (code === 'CONTENT_REJECTED') {
      stats.contentRejected += 1
      const route = currentRoute(agent, payload)
      note({
        kind: 'content-rejected',
        sessionId,
        turn: payload.turn,
        ...route ? { route: describe(route) } : {},
        code,
        raw: verdict.raw,
        text: verdict.text,
      })
      logger?.warn?.(`[model-health] failover: 内容审核拒绝（${verdict.text || failText || verdict.raw}），不换模型、不自动续写`)
      return next()
    }

    const routable = routeable(code, auto)
    // 「候选自己坏了」这类失败必须回流成健康状态：探测 ok 只证明端点+模型名存在，
    // 证明不了它在真实请求形状下能用。回流后这类模型才会退出选择器（用户报的第二个问题）。
    if (code === 'UNUSABLE' || defectEvidence(textOf(failure, failure?.cause))) {
      const failedRoute = currentRoute(agent, payload)
      if (failedRoute) reportRealFailure?.(failedRoute, 'UNUSABLE', textOf(failure, failure?.cause))
    }
    // 归类留痕必须与「切不切」解耦。以前这些计数绑在 `!routeable` 分支里，一旦开启
    // 「一律切换」，unclassified / infra 这两个排障信号会直接归零 —— 等于用可见性换连续性，
    // 下次再出事故就没有证据了。
    if (verdict.raw !== 'ABORTED') {
      if (code === 'INFRA') {
        // 认出来了但换模型无效（死上下文）：单独计数，别淹没真正的「未识别码」。
        stats.infra += 1
        note({ kind: 'infra', sessionId, turn: payload.turn, code, raw: verdict.raw, text: verdict.text, routed: routable })
        logger?.warn?.(
          `[model-health] failover: 上下文已失效（inactive context），${routable ? '仍按「一律切换」尝试' : '不换模型'}（换模型对本类故障实测无效）→ ${verdict.text || '(无消息)'}`,
        )
      } else if (verdict.refined) {
        note({ kind: 'refined', sessionId, turn: payload.turn, code, raw: verdict.raw, text: verdict.text })
      } else if (!RAW_KNOWN(String(verdict.raw))) {
        // 只有「宿主给的码我们本来就不认识」才算 unclassified。
        // 2026-10-23 真流量踩到过：把留痕提到主路径后，AUTH / SERVER 这些**已知码**
        // 也被记成 unclassified（实测 unclassified=4，其中 2 个是 AUTH）——
        // 那把「认得出来」和「认不出来」混成一锅，排障信号直接失效。
        stats.unclassified += 1
        note({ kind: 'unclassified', sessionId, turn: payload.turn, code, raw: verdict.raw, text: verdict.text, routed: routable })
        logger?.warn?.(
          `[model-health] failover: 未识别的失败码 ${verdict.raw}，${routable ? '按「一律切换」仍尝试换模型' : '不换模型'} → ${verdict.text || '(无消息)'}`,
        )
      }
    }
    if (!routable) {
      // 只剩两种：ABORTED（用户按停），或 routeAllErrors=false 下白名单外的码。
      if (code === 'UNUSABLE') {
        // 兜底：配置里没把 UNUSABLE 列进可切换码时走到这里（例如老配置显式写了 codes 数组）。
        // 不切换是本分，但**必须把这个候选记进冷却** —— 否则 pick() 会凭 health.state==='ok'
        // 每轮把它重新挑回来，一次故障就演成一串假切换。冷却与「切不切」是两件事。
        const route = currentRoute(agent, payload)
        if (route) {
          cool(route, code)
          bumpProviderFail(route.provider)
          stats.unusable += 1
          note({
            kind: 'unusable',
            sessionId,
            turn: payload.turn,
            route: describe(route),
            raw: verdict.raw,
            text: verdict.text,
            reason: 'not-routeable',
          })
          logger?.warn?.(
            `[model-health] failover: ${describe(route)} 不可调用（${verdict.text || verdict.raw}）→ 已冷却该候选（可切换码里没配 UNUSABLE，本次不换模型）`,
          )
        }
      }
      return next()
    }

    // 同模型重试只对「瞬时」故障有意义。两类故障重试 100 次也不会好，必须立刻换：
    //  - CONTEXT_WINDOW_EXCEEDED / COMPACTION_FAILED：窗口是模型物理属性（实测 502 preflight_compress_failed 连撞两次）
    //  - 免费层/额度用尽（FreeUsageLimitError、Insufficient Balance）：同模型短期内不会恢复
    //    （实测 FreeUsageLimitError 被下游同模型重试 5 次全空转，用户被迫手动中止）
    const futileSameModelRetry =
      code === 'CONTEXT_WINDOW_EXCEEDED' ||
      code === 'COMPACTION_FAILED' ||
      // 地区封锁：同一模型/同一通道重试 100 次还是同一句 403（2026-10-25 实测）
      code === 'REGION_BLOCKED' ||
      // 「unapproved channel」「model_error」重试 100 次还是同一句：是资格问题，不是瞬时抖动。
      code === 'UNUSABLE' ||
      /FreeUsageLimitError|free tier|free usage|usage limit|insufficient[ _-]?balance|余额不足|额度不足/i.test(failText)
    // 先让下游（llm-retry）按自己的策略在同模型上重试；它安排了重试就跟随，
    // 这样 429 带 Retry-After 时仍走最省额度的路径。
    let downstream
    try {
      downstream = await next()
    } catch (error) {
      throw error
    }
    if (downstream?.kind === 'retry' && !futileSameModelRetry) return downstream

    if (!sessionId) return downstream
    // payload 只带 provider；model 与思考档位要从会话当前请求头取。
    // 会话刚建立、还没有 request/header 落盘时，退到 AgentOptions 上配的值 ——
    // 拿不到 model 就绝不乱切：不然冷却会记在一条空路线上，pick 还可能把刚失败的那个再挑回来。
    const route = currentRoute(agent, payload)
    if (!route) {
      stats.triggered += 1
      stats.gaveUp += 1
      note({ kind: 'unattributed', sessionId, turn: payload.turn, code, from: String(payload.provider ?? '?') })
      logger?.warn?.(`[model-health] failover: ${code} 但拿不到失败的模型名（会话还没有请求头），不切换`)
      return downstream
    }

    const pendingBefore = pendingSwitches.get(sessionId)
    if (pendingBefore) {
      const targetFailed = route && pendingBefore.to.provider === route.provider && pendingBefore.to.model === route.model
      const laterTurn =
        Number.isInteger(payload?.turn) &&
        Number.isInteger(pendingBefore.fromTurn) &&
        payload.turn > pendingBefore.fromTurn
      if (targetFailed || laterTurn) {
        markPendingFailed(sessionId, `request-error:${code}`, { code, turn: payload.turn })
      }
    }

    stats.triggered += 1
    const until = cool(route, code)
    if (code === 'COMPACTION_FAILED') {
      stats.compactionFailed += 1
      note({
        kind: 'compaction-failed',
        sessionId,
        turn: payload.turn,
        route: describe(route),
        raw: verdict.raw,
        text: verdict.text,
      })
    }

    // 地区封锁：整条通道退出候选（见 regionBlocked 注释）。
    // 必须在这里学，而不是等 healthy() 的 30 分钟厂商黑名单 —— 那套要求「同厂商 2 个不同模型失败」，
    // 而地区封锁一个模型 403 就足以证明整条通道在国内不可用。
    if (code === 'REGION_BLOCKED' && route.provider) {
      regionBlocked.add(route.provider)
      note({ kind: 'region-blocked', sessionId, turn: payload.turn, provider: route.provider, route: describe(route), text: verdict.text })
      logger?.warn?.(
        `[model-health] failover: ${describe(route)} 地区封锁（${verdict.text || verdict.raw}）→ 本进程内不再把 ${route.provider} 作为候选`,
      )
    }

    // 候选不可用：cool() 已经把这条 route 记进冷却，pick() 之后不会再把它挑回来。
    // 这正是「把一次故障演成一串假切换」的止血点 —— 之前 health.state 一直是 ok，
    // 冷却表里也没有它，于是每轮都会被重新选中、重新失败一次。
    if (code === 'UNUSABLE') {
      stats.unusable += 1
      note({ kind: 'unusable', sessionId, turn: payload.turn, route: describe(route), raw: verdict.raw, text: verdict.text })
      logger?.warn?.(
        `[model-health] failover: ${describe(route)} 不可调用（${verdict.text || verdict.raw}）→ 冷却该候选并换模型`,
      )
    }

    // 厂商级判定排在预算检查之前：即使预算已耗尽也要留下 escalation 记录，
    // 否则事后只能看到「budget」而看不到「其实已经判定为厂商级故障」。
    // 注意**不退还预算** —— 每轮切换上限是防切换风暴的硬约束，
    // 「跨厂商该重给预算」这个猜想没有证据支撑（2026-10-23 实测那次失败是目标厂商自己报错，
    // 不是预算不够），拿安全属性去换未经验证的假设不划算。
    bumpProviderFail(route.provider)
    const providerLevel = providerLevelFailure(route.provider)
    if (providerLevel) {
      stats.providerEscalations += 1
      note({ kind: 'provider-escalation', sessionId, turn: payload.turn, provider: route.provider, code })
      logger?.warn?.(
        `[model-health] failover: ${route.provider} 连续失败，判定厂商级故障 → 强制跨厂商切换（同厂商换模型无效）`,
      )
    }

    if (!budgetLeft(sessionId, payload.turn ?? 0, auto)) {
      stats.gaveUp += 1
      note({ kind: 'budget', sessionId, turn: payload.turn, code, from: describe(route) })
      const limit = auto ? cfg.autoMaxSwitchesPerTurn : cfg.maxSwitchesPerTurn
      logger?.warn?.(
        `[model-health] failover: ${describe(route)} ${code}，本 turn 已达切换上限 ${limit}，不再切换`,
      )
      // 注定无效的同模型重试（窗口/额度）就别再让下游空转烧预算了
      return futileSameModelRetry ? undefined : downstream
    }

    // 窗口/压缩失败：带上「至少要多大窗口」，别把请求再塞进装不下的模型
    const failureWindow =
      code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'COMPACTION_FAILED'
        ? windowNeedOf(route, failure, failure?.cause)
        : 0
    // 任何切换都必须装得下「当前上下文 + 输出余量」。
    // 2026-12-09 事故：只按「当前模型报错」换模型，把 240k 上下文塞进 256k 窗口的免费小模型，
    // billion-context 立刻注入压缩提示，弱模型把提示当任务，两轮 max-tokens 全跑偏。
    // hardWindow = 装不下的硬条件（选了也必然失败）；minWindow = 带余量的偏好条件。
    const contextTokens = readContextTokens(payload?.agent ?? sessionId, { fresh: true })
    const hardWindow = Math.max(contextTokens, failureWindow)
    const minWindow = headroomFloor(hardWindow, cfg.windowHeadroomTokens) || failureWindow
    // 厂商级故障升级：同一厂商连续失败到阈值后，只往别的厂商找。
    // （判定与预算退还已在上方完成，这里只负责把它传给 pick）
    const next_ = await pick(route, {
      otherProvidersOnly: CREDENTIAL_CODES.has(code) || providerLevel,
      minWindow,
      hardWindow,
      // 受池限制的会话换模型同样只在池内换（pet 池只是其中一个池名）
      ...poolOptionsOf(payload?.agent),
    })
    if (!next_) {
      stats.gaveUp += 1
      note({ kind: 'exhausted', sessionId, turn: payload.turn, code, from: describe(route), ...minWindow ? { need: minWindow } : {} })
      logger?.warn?.(
        `[model-health] failover: ${describe(route)} ${code}，没有可用候选模型${minWindow ? `（需要 ≥${minWindow} tokens 窗口）` : ''}`,
      )
      return futileSameModelRetry ? undefined : downstream
    }

    spend(sessionId, payload.turn ?? 0)
    // 先问目标模型支不支持原来的思考档位，能把用户的设置带过去就带过去
    const effort = await alignEffort(route, next_)
    const previous = pins.get(sessionId)
    setPin(sessionId, {
      turn: payload.turn ?? 0,
      provider: next_.provider,
      model: next_.model,
      ...effort === undefined ? {} : { effort },
      origin:
        previous && previous.turn === payload.turn
          ? previous.origin
          : { provider: route.provider, model: route.model },
      switches: (previous?.switches ?? 0) + 1,
      // Auto 模式下切换是跨 turn 持续的意图，不能在下个 turn 把用户拽回失败的模型
      sticky: auto,
    })
    const applied = applyRoute(agent, next_, effort)
    if (auto) {
      const state = autoEntry
      if (state) {
        state.applied = { provider: next_.provider, model: next_.model }
        state.appliedVia = applied
        // 切换发生了：用户手选的首选已被自动兜底取代，解除「不要抢」标记
        delete state.userRoute
        // origin 必须一起记：否则下一次请求看到「会话里仍是 a」，会被误判成用户手动改模型
        state.origin ??= { provider: route.provider, model: route.model }
      }
    }
    stats.switched += 1
    recordPendingSwitch(sessionId, route, next_, payload.turn, agent)
    // 同步「我们上一次真正生效的 route」，否则下一轮会把自己切的结果误判成用户手动改选。
    // controller 路径会话里已经是 next_；只能请求层改写时会话里仍是 route（pin.origin 兜底识别）。
    lastRoutes.set(
      sessionId,
      applied === 'controller'
        ? { provider: next_.provider, model: next_.model }
        : { provider: route.provider, model: route.model },
    )
    note({
      kind: 'switch',
      sessionId,
      turn: payload.turn,
      code,
      // 用文案归类出来的，把原始码和原文一起留下，方便复盘到底是不是真凭证问题
      ...verdict.refined ? { raw: verdict.raw, text: verdict.text } : {},
      from: describe(route),
      to: describe(next_),
      applied,
      ...code === 'COMPACTION_FAILED' ? { reason: 'compaction-failed' } : {},
      cooldownUntil: until,
    })
    logger?.warn?.(
      `[model-health] failover: ${describe(route)} 失败（${code}${verdict.refined ? `←${verdict.raw}` : ''}），本 turn 切换到 ${describe(next_)}，该模型冷却至 ${new Date(until).toLocaleTimeString()}`,
    )
    // [@ 2026-11-23T13:00:00+08:00 | rc.5:同step重试不重新装配模型,切换后结束本轮 | 修复 | failover.js#L1229]
    // 老板 2026-11-23：「自动切换完模型后继续执行任务，只能由系统发起请求」。
    // 宿主 rc.5 的 retry 循环里 prepareRequest 用 pre-step 固定的 selection
    // （app.asar `async prepareRequest(turn,step,selection,signal)`：seedConfig={...controls,...selection}），
    // `agent.model.select()` 只对「下一次 step 装配」生效；同一 step 内的 `{kind:'retry'}` 会用
    // **旧模型**重新装配 → 同一台坏通道再打一次，6 次切换预算全烧在同一轮注定失败的请求上。
    // 实测（session-xxxx turn18）：recent 里连续 6 条 kind:'switch' applied:'controller'，
    // 但之后每次 assistant/attempt 前缀仍是 provider-x:，最终 kind:'budget' 停住、任务没有继续。
    // 正确做法：切换落地（controller/modelSelect）后**结束本轮**（交给下游默认 → 本轮以 error 收尾），
    // 由 auto-continue 以系统请求发起下一轮 —— 下一轮 pre-step 读到的就是新模型。
    // 前提：auto-continue 已在「模型已切换」时重置续写预算（见 auto-continue.js 的 model/selection 分支）。
    // 只有「没真正落地」的切换（请求层改写等，rc.5 本就该在 agent/request 一致性检查被拒）才退回旧重试。
    if (applied === 'controller' || applied === 'modelSelect') {
      logger?.warn?.(
        `[model-health] failover: rc.5 同 step 内新模型不落地（${applied}），结束本轮，由系统续写下一轮用 ${describe(next_)}`,
      )
      return downstream
    }
    return { kind: 'retry' }
  }

  // ---- 扩展点 2：请求发出前改写路由 ----
  async function onRequest(payload, next) {
    const resolved = await next()
    if (!resolved || typeof resolved !== 'object') return resolved
    if (cfg.enabled === false) return resolved
    const agent = payload?.agent
    const sessionId = agent?.session?.id
    if (!sessionId) return resolved
    const turn = payload?.turn ?? 0
    // 目录/模型元数据里的 maxTokens 也是参数上限来源之一；缓存 5 分钟，拿不到不影响路由。
    if (resolved.provider && resolved.model) {
      try {
        await learnCatalogParamCap({ provider: resolved.provider, model: resolved.model })
      } catch {}
    }
    // 子代理通过 session.header.parentSession 继承父会话的 Auto
    const autoEntry = autoEntryFor(sessionId, agent)
    const auto = autoEntry !== undefined

    const sameRoute = (a, b) => Boolean(b) && a.provider === b.provider && a.model === b.model
    const lastEffective = lastRoutes.get(sessionId)
    // 每次真正生效的返回都要记下来，否则「这次变了」分不清是我们自己切的还是用户切的。
    // 同时在这里应用已学到的参数兼容覆盖（只改 maxTokens / temperature，不动 provider/model/reasoningEffort）。
    const ret = (config) => {
      const adjusted = applyParamCompat(
        config,
        config && typeof config === 'object' && config.provider && config.model
          ? { provider: config.provider, model: config.model }
          : undefined,
      )
      if (adjusted && typeof adjusted === 'object' && adjusted.provider) {
        lastRoutes.set(sessionId, { provider: adjusted.provider, model: adjusted.model })
      }
      return adjusted
    }

    // [@ 2026-11-06T02:15:00+08:00 | 恢复强制 Auto + 选择器常锁,请求层不再 overrideConfig | 修复 | failover.js#L1231-L1271 | 关联:failover.js#L152]
    // 用户明确要求：外部应用会话「强制 Auto + 选择器常锁」必须保留。但宿主 rc.5 的一致性检查让
    // agent/request 阶段换模型必撞 `agent/request proposed "X" after step preparation fixed "Y"`。
    // 所以这里只做两件事：
    //   ① setAuto(true) —— 强制 Auto，client.js 据此把选择器锁死、自动胶囊常亮；
    //   ② 提前 return resolved —— 请求层不做任何 overrideConfig（这是 2026-11-05 外部应用 25 个模型
    //      全挂的元凶：旧 pool-pin 分支在池外时把请求改写回池内，每一轮都撞一致性检查）。
    // 外部应用的池隔离改由 external-app 在**发送前**用 agent.model.select() 钉住；失败后的自动切换
    // 由 agent/request-error failover 兜住。这里删掉 pool-pin 的请求层改写，不再是"池隔离"的执行点。
    const scope = scopeOf(agent)
    markPoolSession(sessionId, scope)
    if (scope && scope.autoMode === true) {
      if (!isAuto(sessionId)) setAuto(sessionId, true)
      // [@ 2026-11-23T22:18:00+08:00 | 外部应用请求层池闸:池外模型不许借 | 修复 | failover.js#L1284-L1315]
      // 老板 2026-11-23：「外部应用有专属模型池，不能借外部应用以外的模型」。
      // 旧实现：这个分支无条件 `return ret(resolved)` —— 请求层对池成员**零校验**，
      // 池隔离完全依赖 external-app 发送前的 pin。而 external-app 自己承认「一次发送之前可能还没钉上」
      // （external-app/index.js `pool updated` 每 5 分钟才刷一次，取消勾选后最长 5 分钟仍在用旧成员），
      // 于是「请求了一个池外模型」这条路径没有任何一道闸。
      // 这里补最后一道：resolved 不在池内时，用 pick({pool}) 选一个池内成员，
      // 只做 `applyRoute`（预选**下一步**装配），**绝不在请求层改写 config** ——
      // 那会撞 rc.5 的 `agent/request proposed X after step preparation fixed Y`，
      // 正是 2026-11-05 外部应用 25 个模型全挂的元凶（见本文件 L1273-L1281 的记录）。
      // 本轮仍按 resolved 走完（不中途毁掉在途请求），下一轮就是池内模型。
      // `enforce` 才做这一步：偏好型池子只管自动挑选，不能反过来否决用户手动选的模型。
      if (scope.enforce === true) {
      try {
        const resolvedKey = resolved.provider + '/' + resolved.model
        if (!scope.keys.has(resolvedKey)) {
          if (!stats.petPoolGuards || typeof stats.petPoolGuards !== 'object') stats.petPoolGuards = { seen: 0, repinned: 0, noCandidate: 0 }
          stats.petPoolGuards.seen += 1
          const best = scope.keys.size > 0
            ? await pick(resolved, { pool: scope.keys, tierLock: scope.tierLock, includeCurrent: false })
            : undefined
          if (best) {
            const effort = await alignEffort(resolved, best)
            const applied = applyRoute(agent, best, effort)
            stats.petPoolGuards.repinned += 1
            note({ kind: 'pool-guard', pool: scope.name, sessionId, turn, from: describe(resolved), to: describe(best), applied })
            logger?.warn?.(
              `[model-health] failover: 池「${scope.name}」会话请求池外模型 ${describe(resolved)}，已预选池内 ${describe(best)}（下一步生效，applied=${applied}）`,
            )
          } else {
            stats.petPoolGuards.noCandidate += 1
            note({
              kind: 'pool-guard',
              pool: scope.name,
              sessionId,
              turn,
              from: describe(resolved),
              blocked: true,
              why: scope.keys.size === 0 ? 'pool-empty' : 'no-healthy-pool-model',
            })
            logger?.warn?.(
              `[model-health] failover: 池「${scope.name}」会话请求池外模型 ${describe(resolved)}，但池内无可用候选（池大小 ${scope.keys.size}）`,
            )
          }
        }
      } catch (error) {
        // 池闸自身出错不能把用户的话堵死：记一条，照常放行
        logger?.warn?.(`[model-health] failover: 池闸异常，放行本轮：${error?.message ?? error}`)
      }
      }
      return ret(resolved)
    }

    // [@ 2026-10-24T01:05:00+08:00 | Auto与手动选择共存,不退出Auto,手动=首选+失败照切 | 项目 | failover.js#L991-L1020]
    // Auto 模式下用户手动改选：**不再退出 Auto**。
    // 用户明确要求两者共存：手动选择 = 本会话的首选路由，它失败时下面的错误路径照常自动切换。
    // 旧行为（手动即退出 Auto）等于逼用户在「我选的模型」和「任务不中断」之间二选一，是多余的对立。
    if (auto) {
      const state = autoEntry
      const same = (value, target) =>
        Boolean(target) && value.provider === target.provider && value.model === target.model
      const trustworthy = state?.appliedVia === 'controller' || state?.appliedVia === 'session'
      const userChanged =
        trustworthy && state?.applied && !same(resolved, state.applied) && !same(resolved, state.origin)
      if (userChanged) {
        pins.delete(sessionId)
        state.userRoute = { provider: resolved.provider, model: resolved.model }
        // 落点同步成用户的选择：否则下一轮会把同一个选择再判一次「用户改选」
        state.applied = { provider: resolved.provider, model: resolved.model }
        state.appliedVia = 'session'
        state.origin = { provider: resolved.provider, model: resolved.model }
        setUserPick(sessionId, turn, resolved)
        stats.autoUserOverrides += 1
        note({ kind: 'auto-user-pick', sessionId, turn, route: describe(resolved) })
        logger?.info?.(
          `[model-health] failover: Auto 模式下用户手动选择 ${describe(resolved)}，作为首选（失败照常自动切换）`,
        )
        return ret(resolved)
      }
    }

    // 用户手动换了模型：既不是我们上次实际生效的、也不是钉住的/进来时的那一个。
    // 这时**本轮完全不干预**（不抢占、不改写、不退出 Auto 的判断已在上一步做过）——
    // 用户想要更聪明的模型是很正常的诉求，不能被我们悄悄改回备用模型。
    // 万一它真的不可用，下一轮 agent/request-error 会立刻接手。
    const pinNow = pins.get(sessionId)
    const pinMatch = pinNow !== undefined && (sameRoute(resolved, pinNow) || sameRoute(resolved, pinNow.origin))
    if (lastEffective !== undefined && !sameRoute(resolved, lastEffective) && !pinMatch) {
      pins.delete(sessionId)
      setUserPick(sessionId, turn, resolved)
      stats.userPicks += 1
      note({ kind: 'user-pick', sessionId, turn, route: describe(resolved) })
      logger?.info?.(`[model-health] failover: 检测到手动选择 ${describe(resolved)}，本轮不改写路由`)
      return ret(resolved)
    }

    // 已经切换过：同一 turn 内维持备用模型；Auto 模式下跨 turn 也维持，
    // 因为「自动」是持续意图，不该在下个 turn 把用户拽回刚失败的模型。
    const pin = pinNow
    if (pin) {
      if (turn === pin.turn || pin.sticky === true) {
        if (sameRoute(resolved, pin)) return ret(resolved)
        // [@ 2026-11-06T02:32:00+08:00 | pin 分支同样不改 return,只 model.select 预选下一轮 | 修复 | failover.js#L1298-L1310]
        // 与 auto/preempt 分支同一根因：宿主对 agent/request 的校验是 proposedConfig 必须等于
        // step preparation 固定的 selection（asar 原文），agent/request 里调 model.select 只影响
        // 下一次装配，救不了当前轮。这里只 model.select 预选、本轮 return resolved；
        // 切换由 agent/request-error（{kind:'retry'} 重新 prepareRequest）完成。
        applyRoute(agent, pin, pin.effort)
        note({ kind: 'pin-skip', sessionId, turn, from: describe(resolved), to: describe(pin), why: 'rc5-no-request-override' })
        return ret(resolved)
      }
      pins.delete(sessionId) // turn 前进且非 Auto：恢复用户自己的选择
    }

    // 用户刚在这一轮选过模型：哪怕它在冷却里，也先让他试一次（错了下一轮再接管，
    // 并且那时会有一次失败可供 agent/request-error 立即换）。避免「我选的模型标签
    // 一秒就自己跳走」这种惊吓。
    const userPick = userPicks.get(sessionId)
    if (userPick !== undefined && userPick.turn === turn) return ret(resolved)

    // Auto 模式且还没有落点：从全部健康模型里挑最优（含当前这个）
    if (auto) {
      const state = autoEntry
      // 刚被选定的模型（90 秒内）不抢：新会话创建时宿主会写一条 model/selection，
      // 用户手动选也会写一条，两者在事件层面分不出来 —— 而「抢先改写」的代价
      // （用户看着自己选的模型被换掉、或刚开的会话被塞一个陌生模型）远大于「晚一轮再挑最优」。
      // 所以只要这个选择是新鲜的、而且仍在会话里，Auto 就让它先跑；失败照常自动切换。
      const fresh = recentUserSelection(agent, Date.now() - 90_000)
      if (fresh && sameRoute(resolved, fresh)) return ret(resolved)
      // 用户手选过（已确证的那条）、且会话仍指向它：Auto 不抢。这就是「手动优先，自动兜底」。
      if (state?.userRoute && sameRoute(resolved, state.userRoute)) return ret(resolved)
      const autoContext = readContextTokens(agent)
      // [@ 2026-12-13T12:33:00+08:00 | petPool 未声明,池约束从未生效 | 修复 | failover.js#L1708-L1712]
      // 事故：这两处写的是 petPool（只存在于 options 上的旧别名，从未在本作用域声明），
      // 每次 Auto 挑选都抛 ReferenceError 被上层吞掉，结果「池」形同虚设 ——
      // 用户看到的就是「自动切换跑到了池外」。真正要传的是 scope.keys。
      const best = await pick(resolved, {
        includeCurrent: true,
        ...poolOptionsOf(agent),
        // Auto 的落点同样要装得下当前上下文：Auto 是「挑一个能干活的最优」，
        // 不是「挑一个还能回话的」。装不下只会立刻触发上下文压缩提示。
        minWindow: headroomFloor(autoContext, cfg.windowHeadroomTokens),
        hardWindow: autoContext,
      })
      if (best) {
        const effort = await alignEffort(resolved, best)
        const state = autoEntry
        const unchanged = resolved.provider === best.provider && resolved.model === best.model
        if (state) {
          state.applied = { provider: best.provider, model: best.model }
          // 记录「这次落点是怎么生效的」：controller=真写进了会话选择；session=本来就是这个；
          // waterfall=只改了本次请求，会话里并不会留下 —— 后面判断「用户是否手选」时必须区分。
          state.appliedVia = unchanged ? 'session' : undefined
          state.origin ??= { provider: resolved.provider, model: resolved.model }
        }
        setPin(sessionId, {
          turn,
          provider: best.provider,
          model: best.model,
          ...effort === undefined ? {} : { effort },
          origin: { provider: resolved.provider, model: resolved.model },
          switches: 0,
          sticky: true,
        })
        stats.autoPicks += 1
        note({ kind: 'auto-pick', sessionId, turn, from: describe(resolved), to: describe(best) })
        if (unchanged) return ret(resolved)
        const applied = applyRoute(agent, best, effort)
        if (state) state.appliedVia = applied
        // [@ 2026-11-06T02:30:00+08:00 | rc.5 一致性检查:请求层一律不改 return,只预选下一轮 | 修复 | failover.js#L1355-L1371]
        // 宿主对 agent/request 的校验（asar 原文）：proposedConfig.provider/model 必须等于
        // step preparation 固定的 selection，否则抛 `proposed "X" after step preparation fixed "Y"`。
        // selection 是 step preparation 时定死的独立变量，agent/request 里调 model.select 只影响
        // **下一次**装配，救不了当前这一轮。所以这里只能 model.select 预选下一轮、本轮 return resolved；
        // 真正的切换由 agent/request-error（model.select + {kind:'retry'}，retry 重新 prepareRequest）完成。
        note({ kind: 'auto-skip', sessionId, turn, from: describe(resolved), to: describe(best), why: 'rc5-no-request-override' })
        return ret(resolved)
      }
      return ret(resolved)
    }

    // 当前模型仍在冷却：请求前就避开，省掉一次注定失败的调用。
    // 但会话的第一次请求例外（preemptOnFirstRequest=false）：见 DEFAULTS 里的说明。
    // 唯一的例外之例外：**已知不可用**的路线（error/invalid/被禁用/厂商级拉黑）不等第一发失败，
    // 首个请求就换走 —— 默认模型如果探测不过，新会话不该先撞一次墙。
    const routeKnownBad = !healthy(resolved.provider, resolved.model)
    const preemptAllowed = cfg.preemptOnFirstRequest === true || lastEffective !== undefined || routeKnownBad
    const coolingNow = cooling(`${resolved.provider}${SEP}${resolved.model}`)
    if (preemptAllowed && (coolingNow || routeKnownBad) && budgetLeft(sessionId, turn, auto)) {
      const preemptContext = readContextTokens(agent)
      const pick_ = await pick(resolved, {
        ...poolOptionsOf(agent),
        minWindow: headroomFloor(preemptContext, cfg.windowHeadroomTokens),
        hardWindow: preemptContext,
      })
      if (pick_) {
        spend(sessionId, turn)
        const effort = await alignEffort(resolved, pick_)
        setPin(sessionId, {
          turn,
          provider: pick_.provider,
          model: pick_.model,
          ...effort === undefined ? {} : { effort },
          origin: { provider: resolved.provider, model: resolved.model },
          switches: 1,
        })
        const applied = applyRoute(agent, pick_, effort)
        stats.preempted += 1
        stats.switched += 1
        recordPendingSwitch(sessionId, resolved, pick_, turn, agent)
        note({
          kind: 'preempt',
          sessionId,
          turn,
          from: describe(resolved),
          to: describe(pick_),
          applied,
        })
        logger?.info?.(
          `[model-health] failover: ${describe(resolved)} 仍在冷却，提前路由到 ${describe(pick_)}`,
        )
        // [@ 2026-11-06T02:30:00+08:00 | 同 auto 分支:本轮不改 return,只 model.select 预选下一轮 | 修复]
        // 宿主一致性检查会打死任何请求层换模型（见 auto 分支注释）。冷却模型这一轮会真的发一次、
        // 失败后由 agent/request-error 切换——"晚一轮换"是 rc.5 下唯一的干净路径。
        note({ kind: 'preempt-skip', sessionId, turn, from: describe(resolved), to: describe(pick_), why: 'rc5-no-request-override' })
        return ret(resolved)
      }
    }
    return ret(resolved)
  }

  const disposeError = ctx.on('agent/request-error', (payload, next) => {
    stats.observed += 1
    stats.errorHook += 1
    const rawCode = String(payload?.failure?.code ?? 'UNKNOWN')
    stats.errorCodes[rawCode] = (stats.errorCodes[rawCode] ?? 0) + 1
    // next() 只能执行一次：下游（llm-retry）会用它的返回值决定是否重试，
    // 重复调用会让下游跑两遍。这里用 memo 保证幂等。
    let called = false
    let memo
    const once = () => {
      if (!called) {
        called = true
        memo = next()
      }
      return memo
    }
    return onRequestError(payload, once).catch((error) => {
      // failover 自身出错绝不能把请求打死：退回下游原本的结果
      logger?.warn?.(`[model-health] failover 处理异常，已忽略: ${error?.message ?? error}`)
      return once()
    })
  })

  const disposeRequest = ctx.on('agent/request', (payload, next) => {
    stats.observed += 1
    stats.requests += 1
    let called = false
    let memo
    const once = () => {
      if (!called) {
        called = true
        memo = next()
      }
      return memo
    }
    return onRequest(payload, once).catch((error) => {
      logger?.warn?.(`[model-health] failover 路由异常，已忽略: ${error?.message ?? error}`)
      return once()
    })
  })

  // ---- 切换落地确认 + 压缩失败处理（session/event 观察器）----
  // 宿主 agent 请求走 preparedCall.stream，不经过被包装的 ctx.llm.stream；
  // 唯一权威的成功信号是会话事件 assistant/message 的 message.source.provider/model。
  // 因此 switched 只是「发起了切换」，landed 必须由这里确认。
  const disposeSessionEvents = (() => {
    try {
      if (typeof ctx.on !== 'function') return () => {}
      return ctx.on(
        'session/event',
        (session, event) => {
          try {
            if (!session || !event || typeof event !== 'object') return
            const sessionId = session.id
            if (typeof sessionId !== 'string' || sessionId.length === 0) return
            const type = event.type
            if (type === 'assistant/message') {
              const data = event.data && typeof event.data === 'object' ? event.data : undefined
              const message = data?.message && typeof data.message === 'object' ? data.message : undefined
              const source = message?.source ?? data?.source
              if (!source || typeof source.provider !== 'string' || typeof source.model !== 'string') return
              const pending = pendingSwitches.get(sessionId)
              if (!pending) return
              const turn = Number.isInteger(data?.turn) ? data.turn : undefined
              if (pending.to.provider === source.provider && pending.to.model === source.model) {
                confirmLanded(sessionId, source.provider, source.model, event)
                return
              }
              if (
                pending.from &&
                pending.from.provider === source.provider &&
                pending.from.model === source.model &&
                Number.isInteger(turn) &&
                Number.isInteger(pending.fromTurn) &&
                turn > pending.fromTurn
              ) {
                markPendingFailed(sessionId, 'assistant-from-previous-route', { code: 'ROUTE_NOT_APPLIED', turn })
              }
              return
            }
            if (type !== 'turn/end') return
            const data = event.data && typeof event.data === 'object' ? event.data : undefined
            const reason = data?.reason
            const turn = Number.isInteger(data?.turn) ? data.turn : undefined
            const pending = pendingSwitches.get(sessionId)
            const laterTurn =
              pending &&
              (!Number.isInteger(turn) || !Number.isInteger(pending.fromTurn) || turn > pending.fromTurn)
            if (reason?.kind === 'error') {
              const error = reason.error
              const code = String(error?.code ?? '')
              const message = String(error?.message ?? '')
              const text = `${code} ${message}`
              if (code === 'MODEL_SWITCH_COMPACTION_FAILED' || isCompactionFailedText(text)) {
                void handleCompactionFailure(session, event, error).catch((failure) => {
                  logger?.warn?.(`[model-health] failover: 压缩失败处理异常: ${failure?.message ?? failure}`)
                })
                return
              }
            }
            if (laterTurn) {
              markPendingFailed(sessionId, `turn-end:${reason?.kind ?? 'unknown'}`, {
                ...reason?.kind === 'error' ? { code: String(reason.error?.code ?? '') } : {},
                turn,
              })
            }
          } catch (error) {
            logger?.warn?.(`[model-health] failover: session/event 处理异常: ${error?.message ?? error}`)
          }
        },
        { global: true },
      )
    } catch (error) {
      logger?.warn?.(`[model-health] failover: 无法订阅 session/event（landed 确认不可用）: ${error?.message ?? error}`)
      return () => {}
    }
  })()

  // ---- 扩展点 3：llm.stream 兜底（覆盖不走 agent 循环的模型调用）----
  // 上下文压缩（dsh-compaction-basic）和自动审查（dsh-experimental-auto-review）都是
  // 直接调 ctx.llm.stream()，不经过 agent/request 那两个 waterfall。
  // 这两条路径失败同样会让任务停摆：压缩失败 → 上下文超限；审查失败 → 工具被拒。
  // 只在「一个 chunk 都还没产出」时重试，已经吐字的绝不重放（否则摘要会拼出重复内容）。
  // 审查请求的判定与协议校验（纯函数，放外层是为了 status() 能报出黑名单）
  const reviewBad = new Map() // route key -> until（解析失败的黑名单）
  // 审查熔断：连续失败说明「当前所有审查模型都不行」，此时每个工具调用再等 6~10s 只是白烧时间，
  // 实测弱模型/免费模型轮换时会堆出成千上万次超时。熔断期内直接快速失败（仍是拒绝，不放行工具）。
  const reviewFailureWindow = []
  let reviewCircuitUntil = 0
  const REVIEW_CIRCUIT_THRESHOLD = 6
  const REVIEW_CIRCUIT_WINDOW_MS = 60_000
  const REVIEW_CIRCUIT_COOLDOWN_MS = 60_000
  function noteReviewFailure() {
    const now = Date.now()
    reviewFailureWindow.push(now)
    while (reviewFailureWindow.length > 0 && now - reviewFailureWindow[0] > REVIEW_CIRCUIT_WINDOW_MS) reviewFailureWindow.shift()
    if (reviewFailureWindow.length >= REVIEW_CIRCUIT_THRESHOLD && reviewCircuitUntil < now) {
      reviewCircuitUntil = now + REVIEW_CIRCUIT_COOLDOWN_MS
      note({ kind: 'review-circuit-open', failures: reviewFailureWindow.length })
      logger?.warn?.(
        `[model-health] failover: 审查连续失败 ${reviewFailureWindow.length} 次，熔断 ${Math.round(REVIEW_CIRCUIT_COOLDOWN_MS / 1000)}s（期间工具调用快速拒绝，不再等模型）`,
      )
    }
  }
  function reviewCircuitOpen() {
    return Date.now() < reviewCircuitUntil
  }
  const reviewGood = [] // 「能按协议回答」的审查模型
  const reviewLatency = new Map() // route key -> 成功审查的平均耗时（EWMA）
  function rememberReviewGood(route, durationMs) {
    const key = keyOf(route)
    const at = reviewGood.indexOf(key)
    if (at !== -1) reviewGood.splice(at, 1)
    reviewGood.push(key)
    while (reviewGood.length > 8) reviewGood.shift()
    if (Number.isFinite(durationMs) && durationMs > 0) {
      const previous = reviewLatency.get(key)
      reviewLatency.set(key, previous === undefined ? durationMs : previous * 0.6 + durationMs * 0.4)
    }
  }
  // 已验证可用的审查模型：优先复用，省掉每次工具调用的试错请求
  function knownReviewRoute() {
    // 先按「成功审查的平均耗时」排序：审查越快，工具调用被拖的时间越短。
    const candidates = [...reviewGood]
      .map((key) => ({ key, latency: reviewLatency.get(key) ?? Number.POSITIVE_INFINITY }))
      .sort((a, b) => a.latency - b.latency)
    for (const { key } of candidates) {
      const [provider, model] = key.split(SEP)
      if (!provider || !model) continue
      if (!healthy(provider, model)) continue
      if (reviewBlocked({ provider, model })) continue
      if (cooling(key)) continue
      return { provider, model }
    }
    return undefined
  }
  // 审查要快：按最近一次探测延迟挑最快且健康的模型（探测 ok 且 latency 有值）。
  async function fastestReviewRoute(exclude) {
    let best
    for (const provider of ctx.llm.listProviders()) {
      let models = []
      try {
        models = (await catalogOf(provider.id, { allowFetch: false })) ?? []
      } catch {
        continue
      }
      for (const model of models) {
        const key = `${provider.id}${SEP}${model.id}`
        if (exclude && exclude.has(key)) continue
        // 免费模型做审查极不稳定（实测：CLIENT_ERROR / RATE_LIMIT 轮番失败，
        // 每次失败都把工具调用拖到几秒甚至十几秒）。审查宁可用慢一点的付费模型，
        // 也不能用会失败的免费模型 —— 它失败一次，工具就废一次。
        if (/:free$|-free$|free$/i.test(String(model.id)) || /免费|:free|-free/i.test(String(model.name ?? ''))) continue
        if (!healthy(provider.id, model.id)) continue
        if (reviewBlocked({ provider: provider.id, model: model.id })) continue
        if (cooling(key)) continue
        const latency = latencyOf(provider.id, model.id)
        if (!Number.isFinite(latency)) continue
        if (!best || latency < best.latency) best = { provider: provider.id, model: model.id, latency }
      }
    }
    return best
  }

  function isReviewRequest(request) {
    return typeof request?.system === 'string' && request.system.trimStart().startsWith(REVIEW_SYSTEM_MARK)
  }
  function isProbeRequest(request) {
    return request?.[PROBE_FLAG] === true
  }
  function reviewBlocked(route) {
    const until = reviewBad.get(keyOf(route))
    if (until === undefined) return false
    if (Date.now() < until) return true
    reviewBad.delete(keyOf(route))
    return false
  }
  function reviewLooksValid(chunks) {
    const text = chunks
      .filter((chunk) => chunk?.type === 'text-delta')
      .map((chunk) => (typeof chunk.text === 'string' ? chunk.text : ''))
      .join('')
    let value
    try {
      value = JSON.parse(text)
    } catch {
      return false
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
    return (
      (value.risk === 'low' || value.risk === 'medium' || value.risk === 'high') &&
      (value.decision === 'allow' || value.decision === 'deny')
    )
  }

  function installStreamGuard() {
    if (typeof ctx.llm?.stream !== 'function') return () => {}
    // 幂等：已经装过就直接返回。重复包装会让「审查请求」在每一层都被再判一次，
    // 重试数按 2^层数 爆炸（实测 9 次工具调用堆出 3224 次超时、4GB 内存压力）。
    if (ctx.llm.stream.__modelHealthGuard === 'stream') return () => {}
    const original = ctx.llm.stream    // 我们装好之后可能还有别的插件（例如压缩代理 billion-context）在**更外层**再包一层。
    // 重试时要走「当前最外层」，否则重试会绕过它的压缩/记账，等于偷偷发了一次裸请求。
    // 但如果那层又把请求委托回我们（会再进 patched），retrying 标记让内层不再重试，
    // 避免「重试 → 回到自己 → 再重试」的递归。
    let retrying = false
    // 只给「重试」用：优先走当前最外层（别的插件可能在我们之后又包了一层）。
    const dispatchRetry = (request, rest) => {
      const current = ctx.llm.stream
      if (typeof current === 'function' && current !== patched) return current.call(ctx.llm, request, ...rest)
      return original.call(ctx.llm, request, ...rest)
    }

    // [@ 2026-10-24T00:35:00+08:00 | 审查模型自动切换,协议JSON校验,工具全废 | 修复 | failover.js#L1150-L1235]
    // 自动审查（Auto 权限预设）用**当前会话模型**逐次审查工具调用，而且不会跟着会话模型切换。
    // 两种故障会让「所有工具调用」全废：
    //   1. 会话模型本身连不上 → 审查请求失败 → auto-review 判定 failed → 每个工具都被拒；
    //   2. 会话模型能连上但不会输出协议 JSON（弱模型/免费模型）→ 流正常结束，
    //      错误发生在下游 parseDecision，stream guard 的「错误码」判据完全看不到。
    // 所以审查走一条专用通路：先挑一个健康候选（已知解析失败的模型 10 分钟内不用），
    // 把整条流缓存到结束再做协议校验；校验不过就换模型再要一次，最多 maxReviewRetries 次。
    // 一个候选都挑不出来、或全部失败时，把最后一次的原始结果原样交回下游 ——
    // 错误就是错误，这里绝不替 auto-review 编一个 allow/deny。
    async function* reviewStream(request, rest) {
      // 熔断期内不再打任何模型：快速抛错交给 auto-review 处理（结果仍是拒绝，绝不放行）
      if (reviewCircuitOpen()) {
        stats.reviewCircuitSkipped += 1
        throw new Error('model-health: review circuit open (reviewer unavailable)')
      }
      const first = { provider: request.provider, model: request.model }
      const retries = Math.max(0, Number(cfg.maxReviewRetries) || 0)
      // 首选顺序：① 已验证能按协议回答的审查模型（最稳、最省）；
      // ② 会话自己的模型（健康且没进黑名单）；③ 目录里挑一个健康候选。
      let route = knownReviewRoute()
      if (route === undefined) route = await fastestReviewRoute(new Set())
      if (route === undefined) {
        route =
          first.provider && first.model && healthy(first.provider, first.model) && !reviewBlocked(first)
            ? first
            : undefined
      }
      if (route === undefined) route = await pick(first)
      if (route === undefined) {
        // 一个候选都没有：不接管，原样交给下游
        for await (const chunk of original.call(ctx.llm, request, ...rest)) yield chunk
        return
      }
      let last = null
      const attemptCap = Math.max(2000, Number(cfg.reviewAttemptTimeoutMs) || 12000)
      const totalBudget = Math.max(attemptCap, Number(cfg.reviewTotalBudgetMs) || 25000)
      const startedAt = Date.now()
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        if (request?.signal?.aborted) break
        const spent = Date.now() - startedAt
        if (spent >= totalBudget) {
          note({ kind: 'review-budget', route: describe(route), spent })
          logger?.warn?.(`[model-health] failover: 审查总耗时 ${Math.round(spent / 1000)}s 达到预算 ${Math.round(totalBudget / 1000)}s，停止重试`)
          break
        }
        const budgetLeft = Math.min(attemptCap, totalBudget - spent)
        const attemptStartedAt = Date.now()
        // 每次尝试独立超时：审查模型挂住时不能把工具调用一起拖死
        const attemptSignal = AbortSignal.any([request.signal, AbortSignal.timeout(budgetLeft)].filter(Boolean))
        // 诊断：记录 caller signal 的 abort 原因（谁、在哪一行）
        try {
          request.signal?.addEventListener?.('abort', () => {
            const reason = request.signal.reason
            diagLog('review-caller-abort', {
              route: describe(route),
              message: String(reason?.message ?? reason ?? ''),
              stack: String(reason?.stack ?? '').split('\n').slice(0, 8).join(' | '),
            })
          }, { once: true })
        } catch {}
        const { reasoningEffort: _inheritedEffort, ...requestRest } = request
        const attemptRequest = applyRequestParamCompat({
          ...requestRest,
          [REVIEW_HANDLED]: true,
          provider: route.provider,
          model: route.model,
          ...(Number(cfg.reviewMaxTokens) > 0 ? { maxTokens: Math.floor(Number(cfg.reviewMaxTokens)) } : {}),
        })
        const chunks = []
        let thrown = null
        let failure = null
        let timedOut = false
        // 硬超时：不能只依赖 AbortSignal —— 有些适配器卡在网络读上时不看 signal，
        // 实测出现过 40s 的挂起（最后是宿主的 caller 超时把工具杀掉的）。
        let timer = null
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('review attempt timeout')
            error.code = 'REVIEW_TIMEOUT'
            reject(error)
          }, budgetLeft)
        })
        let iterator = null
        try {
          iterator = original.call(ctx.llm, { ...attemptRequest, signal: attemptSignal }, ...rest)[Symbol.asyncIterator]()
          for (;;) {
            const pending = iterator.next()
            // 超时后这个 promise 仍可能 reject（适配器 abort）—— 必须吞掉，否则未捕获 rejection 会崩宿主
            pending.catch(() => {})
            const step = await Promise.race([pending, timeoutPromise])
            if (step.done) break
            const chunk = step.value
            chunks.push(chunk)
            if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
              failure = chunk.reason.failure ?? {}
              break
            }
          }
        } catch (error) {
          if (error?.code === 'REVIEW_TIMEOUT') timedOut = true
          thrown = error
        } finally {
          if (timer !== null) clearTimeout(timer)
          // 超时/中止时必须显式关掉底层流：否则被放弃的迭代器会继续挂着 HTTP 响应，
          // 长时间跑下来就是内存往上涨（2026-10-24 05:29 的 4GB OOM 疑点之一）。
          if (timedOut || thrown !== null) {
            try {
              iterator?.return?.()
            } catch {}
          }
        }
        const settled = chunks.find((chunk) => chunk?.type === 'finish')
        if (timedOut) {
          stats.reviewTimeouts += 1
          note({ kind: 'review-timeout', route: describe(route), budgetMs: budgetLeft })
          logger?.warn?.(`[model-health] failover: 审查模型 ${describe(route)} 超过 ${Math.round(budgetLeft / 1000)}s 未返回，换下一个`)
        }
        const usable = thrown === null && failure === null && settled?.reason?.kind === 'stop'
        if (usable && reviewLooksValid(chunks)) {
          const durationMs = Date.now() - attemptStartedAt
          // 记住「能按协议回答的审查模型」：下一次审查优先用它，
          // 避免每次都在一堆弱模型之间重新试错（实测一次工具调用会因此多花 2~3 个请求）。
          rememberReviewGood(route, durationMs)
          reviewFailureWindow.length = 0
          for (const chunk of chunks) yield chunk
          return
        }
        if (usable) {
          // 流正常结束但答的不是协议 JSON —— 这是弱模型最典型的故障
          stats.reviewParseFailures += 1
          noteReviewFailure()
          reviewBad.set(keyOf(route), Date.now() + cfg.reviewParseCooldownMs)
          note({ kind: 'review-parse', route: describe(route), text: chunks.filter((c) => c?.type === 'text-delta').map((c) => c.text).join('').slice(0, 120) })
          logger?.warn?.(`[model-health] failover: 审查模型 ${describe(route)} 返回的不是协议 JSON，换模型重试`)
        } else {
          noteReviewFailure()
          // 真正的调用失败：按同一套分类记账。
          // 关键：审查失败也是「真实调用证据」——provider-x 的 model_error 这类
          // 「探测 ok、真调不通」的候选，必须在这里被记录，否则选择器永远清不掉它们。
          const info = failure ?? { code: thrown?.code, message: thrown?.message }
          const verdict = timedOut ? { code: 'TIMEOUT', text: 'review attempt timeout' } : classify(info.code, info, thrown)
          if (verdict.code !== 'ABORTED') {
            cool(route, verdict.code)
            // 已知码的 verdict.text 为空（classify 只给未知码填文案），所以这里必须取原始消息
          const rawText = textOf(info, thrown)
          const evidence = verdict.code === 'UNUSABLE' || defectEvidence(rawText)
            if (evidence) reportRealFailure?.(route, 'UNUSABLE', verdict.text)
            note({ kind: 'review-error', route: describe(route), code: verdict.code, evidence, text: verdict.text })
          }
        }
        last = { chunks, thrown, failure }
        if (request?.signal?.aborted) break
        // 失败后优先换**厂商**：同一家十几个模型共用一条网关/一个账户，
        // 实测 provider-x 的 14 个模型全部 112/model_error —— 在同厂商内重试只会把预算烧光，
        // 第一个工具调用就白白被拒。跨厂商没有候选时才退回同厂商。
        const tried = new Set([keyOf(route)])
        const next = (await fastestReviewRoute(tried)) ?? (await pick(route, { otherProvidersOnly: true })) ?? (await pick(route))
        if (!next) break
        stats.reviewRetries += 1
        note({ kind: 'review-retry', from: describe(route), to: describe(next) })
        logger?.warn?.(`[model-health] failover: 审查请求改用 ${describe(next)} 重试（原 ${describe(route)} 不可用）`)
        route = next
      }
      if (last === null) return
      // 全部失败：抛错就抛错，流里的错误 chunk 就原样交出去
      if (last.thrown !== null) throw last.thrown
      for (const chunk of last.chunks) yield chunk
    }

    const patched = function patchedStream(request, ...rest) {
      if (request && request[REVIEW_HANDLED] === true) return original.call(ctx.llm, request, ...rest)
      // 探测流量：它要的就是「这一对能不能通」，换模型重试会把结论记到别人头上。
      if (isProbeRequest(request)) return original.call(ctx.llm, request, ...rest)
      // 审查请求必须走专用通路：通用 guard 只在「流报错」时换模型，
      // 看不到「流正常结束但内容是散文」这种把工具全部拦死的故障。
      if (cfg.enabled !== false && cfg.reviewGuard !== false && isReviewRequest(request)) return reviewStream(request, rest)
      // 首次调用只走我们自己下面那层：走最外层会在「别人包我们」的情况下自我递归。
      // 已学到的参数覆盖（maxTokens/temperature）对直接 stream 调用同样生效。
      const initialRequest = applyRequestParamCompat(request)
      const inner = original.call(ctx.llm, initialRequest, ...rest)
      return (async function* guarded() {
        let emitted = false
        // [@ 2026-10-23T23:10:00+08:00 | stream guard漏检finish chunk错误,429不切模型 | 修复 | failover.js#L1145-L1260]
        // DSH 适配器把流级错误（含 429）封装在 finish chunk 的 reason.failure 里正常 yield，
        // 而不是 throw。guard 原先只在 inner stream throw 时 catch，完全看不到封装在 chunk
        // 里的错误，导致 429/额度耗尽等可切换故障不会触发 failover。
        //
        // 修法：迭代时检测 finish chunk 的 reason.kind === 'error'。
        // - 如果还没 emit 过有效内容（emitted=false）：**拦截**这个 chunk 不 yield 给下游，
        //   直接走切模型逻辑。切成功就只 yield 重试流的内容；切不成功才 yield 原始 error chunk。
        // - 如果已经 emit 过 delta/content（emitted=true）：透传 error chunk——此时切模型等于
        //   丢掉已生成的内容，用户不可接受。
        try {
          for await (const chunk of inner) {
            // 检测 finish chunk 里的错误，在未 emit 内容时拦截
            if (!emitted && chunk?.type === 'finish' && chunk?.reason?.kind === 'error' && !retrying && cfg.enabled !== false && !request?.signal?.aborted) {
              const failure = chunk.reason.failure ?? {}
              const verdict = classify(failure.code, failure, failure.cause)
              const code = verdict.code
              const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : undefined
              const auto = sessionId ? autoEntryFor(sessionId, undefined) !== undefined : false
              if (routeable(code, auto) && request?.provider && request?.model && cfg.maxStreamRetries > 0) {
                const current = { provider: request.provider, model: request.model }
                cool(current, code)
                if (code === 'UNUSABLE' || defectEvidence(textOf(failure))) reportRealFailure?.(current, 'UNUSABLE', textOf(failure))
                bumpProviderFail(current.provider)
                const providerLevel = providerLevelFailure(current.provider)
                if (providerLevel) {
                  stats.providerEscalations += 1
                  note({ kind: 'provider-escalation', provider: current.provider, code })
                  logger?.warn?.(`[model-health] ${current.provider} 连续失败（finish chunk），判定厂商级故障 → 强制跨厂商切换`)
                }
                const failNeed = code === 'CONTEXT_WINDOW_EXCEEDED' ? windowNeedOf(current, failure) : 0
                const contextTokens = readContextTokens(sessionId ?? request?.sessionId, { fresh: true })
                const hardWindow = Math.max(contextTokens, failNeed)
                const target = await pick(current, {
                  otherProvidersOnly: CREDENTIAL_CODES.has(code) || providerLevel,
                  // 流中断后的切换同样要装得下当前上下文（request.sessionId 可读）
                  minWindow: headroomFloor(hardWindow, cfg.windowHeadroomTokens) || failNeed,
                  hardWindow,
                  ...poolOptionsForSession(request?.sessionId),
                })
                if (target) {
                  const effort = await alignEffort(request, target)
                  const { reasoningEffort: _inheritedEffort, ...requestRest } = request
                  const nextRequest = applyRequestParamCompat({
                    ...requestRest,
                    provider: target.provider,
                    model: target.model,
                    ...effort === undefined ? {} : { reasoningEffort: effort },
                  })
                  stats.streamRetries += 1
                  note({
                    kind: 'stream-retry',
                    purpose: typeof request?.purpose === 'string' ? request.purpose : null,
                    sessionId: sessionId ?? null,
                    code,
                    from: describe(current),
                    to: describe(target),
                    source: 'finish-chunk',
                  })
                  logger?.warn?.(
                    `[model-health] failover: ${typeof request?.purpose === 'string' ? request.purpose : 'stream'} 调用在 ${describe(current)} 的 finish chunk 报错（${code}），改用 ${describe(target)} 重试`,
                  )
                  retrying = true
                  try {
                    const retry = dispatchRetry(nextRequest, rest)
                    for await (const retryChunk of retry) {
                      emitted = true
                      yield retryChunk
                    }
                  } finally {
                    retrying = false
                  }
                  return // 重试流已结束，不再 yield 原始 error chunk
                }
              }
              // 切不成功：透传原始 error chunk，让下游自行处理
            }
            emitted = true
            yield chunk
          }
          return
        } catch (error) {
          if (emitted || cfg.enabled === false) throw error
          if (retrying) throw error
          if (request?.signal?.aborted) throw error
          const verdict = classify(error?.code ?? error?.failure?.code, error, error?.failure, error?.cause)
          const code = verdict.code
          const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : undefined
          const auto = sessionId ? autoEntryFor(sessionId, undefined) !== undefined : false
          if (!routeable(code, auto)) throw error
          if (!request?.provider || !request?.model) throw error
          const current = { provider: request.provider, model: request.model }
          if (cfg.maxStreamRetries <= 0) throw error
          cool(current, code)
          if (code === 'UNUSABLE' || defectEvidence(textOf(error, error?.failure))) reportRealFailure?.(current, 'UNUSABLE', textOf(error, error?.failure))
          // 厂商级故障升级：同一厂商连续失败到阈值后，只往**别的厂商**找目标。
          // 否则就是在同一个坏网关上换模型，切满预算也救不回来（2026-10-23 实测）。
          bumpProviderFail(current.provider)
          const providerLevel = providerLevelFailure(current.provider)
          if (providerLevel) {
            stats.providerEscalations += 1
            note({ kind: 'provider-escalation', provider: current.provider, code })
            logger?.warn?.(`[model-health] ${current.provider} 连续失败，判定厂商级故障 → 强制跨厂商切换`)
          }
          const failNeed = code === 'CONTEXT_WINDOW_EXCEEDED' ? windowNeedOf(current, error, error?.failure) : 0
          const contextTokens = readContextTokens(sessionId ?? request?.sessionId, { fresh: true })
          const hardWindow = Math.max(contextTokens, failNeed)
          const target = await pick(current, {
            otherProvidersOnly: CREDENTIAL_CODES.has(code) || providerLevel,
            // 同上：流内失败换模型也必须装得下当前上下文
            minWindow: headroomFloor(hardWindow, cfg.windowHeadroomTokens) || failNeed,
            hardWindow,
            ...poolOptionsForSession(request?.sessionId),
          })
          if (!target) throw error
          const effort = await alignEffort(request, target)
          const { reasoningEffort: _inheritedEffort, ...requestRest } = request
          const nextRequest = applyRequestParamCompat({
            ...requestRest,
            provider: target.provider,
            model: target.model,
            ...effort === undefined ? {} : { reasoningEffort: effort },
          })
          stats.streamRetries += 1
          note({
            kind: 'stream-retry',
            purpose: typeof request?.purpose === 'string' ? request.purpose : null,
            sessionId: sessionId ?? null,
            code,
            from: describe(current),
            to: describe(target),
          })
          logger?.warn?.(
            `[model-health] failover: ${typeof request?.purpose === 'string' ? request.purpose : 'stream'} 调用在 ${describe(current)} 失败（${code}），改用 ${describe(target)} 重试`,
          )
          retrying = true
          try {
            const retry = dispatchRetry(nextRequest, rest)
            for await (const chunk of retry) {
              emitted = true
              yield chunk
            }
          } finally {
            retrying = false
          }
        }
      })()
    }
    try {
      // 打标记：自检和排障都靠它确认「补丁真的在实例上」，不用去猜
      patched.__modelHealthGuard = 'stream'
      ctx.llm.stream = patched
    } catch (error) {
      logger?.warn?.(`[model-health] failover: 无法接管 llm.stream，压缩/审查路径不受保护: ${error?.message ?? error}`)
      return () => {}
    }
    return () => {
      try {
        if (ctx.llm.stream === patched) ctx.llm.stream = original
      } catch {}
    }
  }

  const disposeStreamGuard = installStreamGuard()

  // ---- 扩展点 4：llm.prepareCall 兜底 ----
  // agent-loop 的 prepareRequest() 会在「发请求之前」先调解一次 prepareCall 拿模型能力；
  // 这一步抛错不会触发 agent/request-error（那个事件只覆盖「流已开始后的失败」），
  // 于是配额/鉴权/限流类的错误在准备阶段就会直接把这一轮打死。
  // 这里在准备阶段就地换一条路线重试一次，并把失败路线打进冷却，
  // 下一步 agent/request 的抢占逻辑会正式把会话切过去，收敛后就不会再撞。
  function installPrepareGuard() {
    if (typeof ctx.llm?.prepareCall !== 'function') return () => {}
    if (ctx.llm.prepareCall.__modelHealthGuard === 'prepare') return () => {}
    const original = ctx.llm.prepareCall
    const patched = async function patchedPrepare(config, signal, configure) {
      // 探测流量：准备阶段的失败也是「这一对不通」，换模型重试同样是错位归因。
      if (isProbeRequest(config)) return original.call(ctx.llm, config, signal, configure)
      try {
        return await original.call(ctx.llm, applyRequestParamCompat(config), signal, configure)
      } catch (error) {
        if (cfg.enabled === false || cfg.maxPrepareRetries <= 0) throw error
        if (signal?.aborted || config?.signal?.aborted) throw error
        const verdict = classify(error?.code ?? error?.failure?.code, error, error?.failure, error?.cause)
        const code = verdict.code
        if (!config?.provider || !config?.model) throw error
        // 准备阶段拿不到 sessionId，无法判断该会话是否开了 Auto，
        // 所以只用「白名单里明确可换」的错误码，不套用 Auto 的宽松策略。
        if (!routeable(code, false)) throw error
        const current = { provider: config.provider, model: config.model }
        cool(current, code)
        if (code === 'UNUSABLE') reportRealFailure?.(current, code, error?.message ?? verdict.text)
        bumpProviderFail(current.provider)
        const providerLevel = providerLevelFailure(current.provider)
        if (providerLevel) {
          stats.providerEscalations += 1
          note({ kind: 'provider-escalation', provider: current.provider, code, stage: 'prepare' })
          logger?.warn?.(`[model-health] ${current.provider} 连续失败，判定厂商级故障 → 强制跨厂商切换`)
        }
        // 准备阶段拿不到 sessionId，这里无法判断是不是外部应用会话；
        // 即使挑到池外模型，下一层 agent/request 的 pool pin 会把它钉回池内。
        // 窗口下限也没法按会话取（readContextTokens 在无会话时返回 0），
        // 但窗口类故障的文案里带 need，仍然按 need 过滤。
        const failNeed = code === 'CONTEXT_WINDOW_EXCEEDED' ? windowNeedOf(current, error, error?.failure) : 0
        const target = await pick(current, {
          otherProvidersOnly: CREDENTIAL_CODES.has(code) || providerLevel,
          // 准备阶段拿不到会话上下文，只能靠故障文案里的规模；拿不到就按可用性优先
          minWindow: failNeed ? headroomFloor(failNeed, cfg.windowHeadroomTokens) : 0,
          hardWindow: failNeed,
        })
        if (!target) throw error
        const effort = await alignEffort(config, target)
        const { reasoningEffort: _staleEffort, ...configRest } = config
        const nextConfig = applyRequestParamCompat({
          ...configRest,
          provider: target.provider,
          model: target.model,
          ...effort === undefined ? {} : { reasoningEffort: effort },
        })
        stats.prepareRetries += 1
        note({
          kind: 'prepare-retry',
          code,
          from: describe(current),
          to: describe(target),
        })
        logger?.warn?.(
          `[model-health] failover: 准备请求时 ${describe(current)} 失败（${code}），改用 ${describe(target)} 重新准备`,
        )
        return await original.call(ctx.llm, nextConfig, signal, configure)
      }
    }
    try {
      patched.__modelHealthGuard = 'prepare'
      ctx.llm.prepareCall = patched
    } catch (error) {
      logger?.warn?.(`[model-health] failover: 无法接管 llm.prepareCall: ${error?.message ?? error}`)
      return () => {}
    }
    return () => {
      try {
        if (ctx.llm.prepareCall === patched) ctx.llm.prepareCall = original
      } catch {}
    }
  }

  const disposePrepareGuard = installPrepareGuard()

  function status() {
    const now = Date.now()
    // 读状态也要把落盘的 Auto 表装回来，否则刚启动、还没发过请求时
    // /v1/status 会显示 autoSessions: 0，看起来像「所有会话的 Auto 都丢了」。
    hydrate({ persist: false })
    return {
      enabled: cfg.enabled !== false,
      allowCrossProvider: cfg.allowCrossProvider === true,
      includeAuthAcrossProvider: cfg.includeAuthAcrossProvider === true,
      maxSwitchesPerTurn: cfg.maxSwitchesPerTurn,
      maxParamRepairs: Math.max(1, Math.floor(Number(cfg.maxParamRepairs) || 2)),
      providerFailThreshold: providerThresholdOf(),
      // 一律切换：默认开。`codes` 只在 routeAllErrors=false 时才有判定意义，
      // 两个字段一起给出来，避免看 `codes` 以为某些码不会切。
      routeAllErrors: cfg.routeAllErrors !== false,
      routeAborted: cfg.routeAborted === true,
      maxStreamRetries: cfg.maxStreamRetries,
      maxPrepareRetries: cfg.maxPrepareRetries,
      preemptOnFirstRequest: cfg.preemptOnFirstRequest === true,
      cooldownMs: cfg.cooldownMs,
      quotaCooldownMs: cfg.quotaCooldownMs,
      // 换模型的「装不装得下 / 质量下限」三件套（2026-12-09 事故新增）。
      // stats 里对应 windowFiltered / windowChecked / windowGap / windowTightPicks / paidPreferred / degradedPicks。
      windowHeadroomTokens: Math.max(0, Number(cfg.windowHeadroomTokens) || 0),
      preferPaidModels: cfg.preferPaidModels !== false,
      maxWindowChecks: Math.max(0, Number(cfg.maxWindowChecks) || 0),
      codes: [...codeSet()].sort(),
      prefer: cfg.prefer,
      exclude: cfg.exclude,
      // errorCodes 是嵌套对象：浅展开会把手里的活引用交出去（外部改一下就污染统计，
      // 自检还原快照时也会跟着被改），所以单独浅拷一层。
      stats: { ...stats, errorCodes: { ...stats.errorCodes }, recent: stats.recent.slice(0, 20) },
      auto: {
        maxSwitchesPerTurn: cfg.autoMaxSwitchesPerTurn,
        sessions: [...autoMode.entries()].map(([sessionId, value]) => ({
          sessionId,
          since: value.since,
          applied: value.applied ? `${value.applied.provider}/${value.applied.model}` : null,
          // 落点是怎么生效的：controller=写进了会话选择；session=本来就是这个；waterfall=只改了当次请求
          appliedVia: value.appliedVia ?? null,
          // 非空表示这是子代理，Auto 继承自该会话
          inheritedFrom: value.inheritedFrom ?? null,
          // 非空表示 Auto 开着、但用户手选过这个模型：它是首选，失败才会被自动切换
          userRoute: value.userRoute ? `${value.userRoute.provider}/${value.userRoute.model}` : null,
        })),
      },
      // 厂商级故障计数（90s 窗）：>0 表示这个厂商刚连续失败过，下一次切换会强制跨厂商
      providerFails: [...providerFails.entries()]
        .filter(([, value]) => Date.now() - value.at <= PROVIDER_FAIL_WINDOW_MS)
        .map(([provider, value]) => ({ provider, count: value.count, ageMs: Date.now() - value.at })),
      cooldowns: [...cooldowns.entries()]
        .filter(([, hit]) => hit.until > now)
        .map(([key, hit]) => ({
          route: key.replace(SEP, '/'),
          code: hit.code,
          count: hit.count,
          remainingMs: hit.until - now,
          until: hit.until,
        }))
        .sort((a, b) => a.remainingMs - b.remainingMs),
      // 审查通路（Auto 权限预设）的可观测面：
      // bad = 因为「流正常结束但不是协议 JSON」而被暂时排除的审查模型
      review: {
        guard: cfg.reviewGuard !== false,
        maxRetries: Math.max(0, Number(cfg.maxReviewRetries) || 0),
        attemptTimeoutMs: Math.max(2000, Number(cfg.reviewAttemptTimeoutMs) || 6000),
        totalBudgetMs: Math.max(2000, Number(cfg.reviewTotalBudgetMs) || 10000),
        maxTokens: Number(cfg.reviewMaxTokens) || 0,
        timeouts: stats.reviewTimeouts,
        circuitOpen: reviewCircuitOpen(),
        circuitSkipped: stats.reviewCircuitSkipped,
        parseFailures: stats.reviewParseFailures,
        retries: stats.reviewRetries,
        good: [...reviewGood].map((key) => key.replace(SEP, '/')),
        bad: [...reviewBad.entries()]
          .filter(([, until]) => until > now)
          .map(([key, until]) => ({ route: key.replace(SEP, '/'), remainingMs: until - now })),
      },
      pins: [...pins.entries()].map(([sessionId, pin]) => ({
        sessionId,
        turn: pin.turn,
        route: `${pin.provider}/${pin.model}`,
        origin: `${pin.origin.provider}/${pin.origin.model}`,
        switches: pin.switches,
        // 思考档位是否跟着一起过去了：null 表示新模型不支持原档位、已回落默认
        effort: pin.effort ?? null,
        sticky: pin.sticky === true,
      })),
      // 参数兼容：每个 route 学到的 maxTokens 上限 / 是否去掉 temperature。
      paramOverrides: [...paramOverrides.entries()].map(([key, value]) => ({
        route: key.replace(SEP, '/'),
        maxTokensCap: value.maxTokensCap ?? null,
        dropTemperature: value.dropTemperature === true,
        updatedAt: value.updatedAt ?? null,
      })),
      // 已发起、尚未被 assistant/message 确认落地的切换（landed 对账用）。
      pendingSwitches: [...pendingSwitches.entries()].map(([sessionId, value]) => ({
        sessionId,
        turn: value.turn,
        from: value.from ? `${value.from.provider}/${value.from.model}` : null,
        to: `${value.to.provider}/${value.to.model}`,
        at: value.at,
      })),
      lastLanded: [...lastLanded.entries()].map(([sessionId, value]) => ({
        sessionId,
        provider: value.provider,
        model: value.model,
        from: value.from ? `${value.from.provider}/${value.from.model}` : null,
        turn: value.turn,
        at: value.at,
      })),
    }
  }

  function update(patch = {}) {
    if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled
    if (typeof patch.reviewGuard === 'boolean') cfg.reviewGuard = patch.reviewGuard
    // 一律切换 / 用户按停也切：两个方向相反的开关，都能从运行时改，不用重启。
    if (typeof patch.routeAllErrors === 'boolean') cfg.routeAllErrors = patch.routeAllErrors
    if (typeof patch.routeAborted === 'boolean') cfg.routeAborted = patch.routeAborted
    if (typeof patch.allowCrossProvider === 'boolean') cfg.allowCrossProvider = patch.allowCrossProvider
    if (typeof patch.includeAuthAcrossProvider === 'boolean') {
      cfg.includeAuthAcrossProvider = patch.includeAuthAcrossProvider
    }
    if (Number.isFinite(patch.maxSwitchesPerTurn) && patch.maxSwitchesPerTurn >= 0) {
      cfg.maxSwitchesPerTurn = Math.floor(patch.maxSwitchesPerTurn)
    }
    if (Number.isFinite(patch.maxParamRepairs) && patch.maxParamRepairs >= 1) {
      cfg.maxParamRepairs = Math.floor(patch.maxParamRepairs)
    }
    // 阈值下限 2：设成 1 等于「第一个失败就跨厂商」，会把偶发限流当成网关故障。
    if (Number.isFinite(patch.providerFailThreshold) && patch.providerFailThreshold >= 2) {
      cfg.providerFailThreshold = Math.floor(patch.providerFailThreshold)
    }
    if (Number.isFinite(patch.autoMaxSwitchesPerTurn) && patch.autoMaxSwitchesPerTurn >= 0) {
      cfg.autoMaxSwitchesPerTurn = Math.floor(patch.autoMaxSwitchesPerTurn)
    }
    if (Number.isFinite(patch.cooldownMs) && patch.cooldownMs >= 0) cfg.cooldownMs = patch.cooldownMs
    if (Number.isFinite(patch.maxStreamRetries) && patch.maxStreamRetries >= 0) {
      cfg.maxStreamRetries = Math.floor(patch.maxStreamRetries)
    }
    if (Number.isFinite(patch.maxPrepareRetries) && patch.maxPrepareRetries >= 0) {
      cfg.maxPrepareRetries = Math.floor(patch.maxPrepareRetries)
    }
    if (typeof patch.preemptOnFirstRequest === 'boolean') cfg.preemptOnFirstRequest = patch.preemptOnFirstRequest
    if (Number.isFinite(patch.quotaCooldownMs) && patch.quotaCooldownMs >= 0) {
      cfg.quotaCooldownMs = patch.quotaCooldownMs
    }
    // 上下文窗口地板与付费优先：运行时可调，不需要重启（不写宿主 settings，不热重载）。
    if (Number.isFinite(patch.windowHeadroomTokens) && patch.windowHeadroomTokens >= 0) {
      cfg.windowHeadroomTokens = Math.floor(patch.windowHeadroomTokens)
    }
    if (typeof patch.preferPaidModels === 'boolean') cfg.preferPaidModels = patch.preferPaidModels
    if (Number.isFinite(patch.maxWindowChecks) && patch.maxWindowChecks >= 0) {
      cfg.maxWindowChecks = Math.floor(patch.maxWindowChecks)
    }
    if (Array.isArray(patch.codes)) cfg.codes = patch.codes.map(String)
    if (Array.isArray(patch.prefer)) {
      cfg.prefer = patch.prefer.map(String)
      preferRe = compile(cfg.prefer)
    }
    if (Array.isArray(patch.exclude)) {
      cfg.exclude = patch.exclude.map(String)
      excludeRe = compile(cfg.exclude)
    }
    return status()
  }

  function clearCooldowns() {
    cooldowns.clear()
    pins.clear()
    turnSwitches.clear()
    userPicks.clear()
    lastRoutes.clear()
    paramRepairs.clear()
    return status()
  }

  // ---- 进程内自检 ----
  // 目的：重启之后用一次 HTTP 请求确认「四个扩展点真的挂上了」，且**不产生任何模型调用**。
  // 做法：用一个假会话对象（不是 registry 里的根 agent，因此按子代理路径走纯请求层改写）
  // 喂一次 RATE_LIMIT 给真实的 onRequestError，看它是否回 {kind:'retry'}；
  // 全程快照 / 还原冷却、pin、计数、recent，绝不污染线上状态。
  async function selfTest() {
    const report = { ok: false, checks: {}, notes: [] }
    const check = (key, value) => {
      report.checks[key] = value
      return value
    }

    // 1. 依赖与目录
    const providers = (() => {
      try {
        return (ctx.llm?.listProviders?.() ?? []).map((p) => p.id)
      } catch {
        return []
      }
    })()
    check('providers', providers)
    let catalogModels = 0
    let healthyModels = 0
    // 刚重启时模型目录还在异步加载，这里若立刻数会得到 0，自检就变成假阴性
    // （重启后跑自检是标准动作，不能因为 1~3 秒的竞态就报失败）。
    // 所以目录为空时重试几次，最多约 5 秒。
    let catalogWaited = 0
    for (let attempt = 0; attempt < 4; attempt += 1) {
      catalogModels = 0
      healthyModels = 0
      const failures = []
      for (const id of providers) {
        try {
          const list = (await catalogOf(id, { allowFetch: false })) ?? []
          catalogModels += list.length
          healthyModels += list.filter((m) => healthy(id, m.id)).length
        } catch (error) {
          failures.push(`catalog ${id}: ${error?.message ?? error}`)
        }
      }
      if (catalogModels > 0) {
        for (const line of failures) report.notes.push(line)
        break
      }
      if (attempt === 3) {
        for (const line of failures) report.notes.push(line)
        break
      }
      catalogWaited += 1200
      await new Promise((resolve) => setTimeout(resolve, 1200))
    }
    if (catalogWaited > 0) report.notes.push(`模型目录尚未加载完成，等待了 ${catalogWaited}ms`)
    check('catalogModels', catalogModels)
    check('healthyModels', healthyModels)

    // 2. 补丁是否在实例上
    check('streamPatched', ctx.llm?.stream?.__modelHealthGuard === 'stream')
    check('preparePatched', ctx.llm?.prepareCall?.__modelHealthGuard === 'prepare')

    // 3. 真跑一次握手（全部状态事后还原）
    const route = routeOfFirstHealthy() ?? (providers[0] ? { provider: providers[0], model: '' } : undefined)
    if (!route || !route.model) {
      report.notes.push('没有可用的健康模型，跳过握手')
      report.ok =
        report.checks.streamPatched === true &&
        report.checks.preparePatched === true &&
        report.checks.catalogModels > 0
      return report
    }
    const probeId = `__model_health_selftest__${Date.now()}`
    const turn = 1
    const routeKey = keyOf(route)
    const turnKey = `${probeId}${SEP}${turn}`
    const snapshot = {
      cooldown: cooldowns.get(routeKey),
      pin: pins.get(probeId),
      pending: pendingSwitches.get(probeId),
      turn: turnSwitches.get(turnKey),
      stats: { ...stats, errorCodes: { ...stats.errorCodes }, recent: undefined },
      recentLength: stats.recent.length,
    }
    let outcome
    try {
      const agent = {
        session: { id: probeId, requestHeader: () => ({ config: { provider: route.provider, model: route.model } }) },
        options: { provider: route.provider, model: route.model },
      }
      outcome = await onRequestError(
        { agent, turn, step: 1, provider: route.provider, failure: { code: 'RATE_LIMIT' }, signal: { aborted: false } },
        async () => undefined,
      )
    } catch (error) {
      report.notes.push(`握手抛错: ${error?.message ?? error}`)
    } finally {
      if (snapshot.cooldown === undefined) cooldowns.delete(routeKey)
      else cooldowns.set(routeKey, snapshot.cooldown)
      if (snapshot.pin === undefined) pins.delete(probeId)
      else pins.set(probeId, snapshot.pin)
      if (snapshot.pending === undefined) pendingSwitches.delete(probeId)
      else pendingSwitches.set(probeId, snapshot.pending)
      if (snapshot.turn === undefined) turnSwitches.delete(turnKey)
      else turnSwitches.set(turnKey, snapshot.turn)
      for (const key of Object.keys(snapshot.stats)) {
        if (key === 'startedAt' || key === 'recent') continue
        stats[key] = snapshot.stats[key]
      }
      if (stats.recent.length > snapshot.recentLength) stats.recent.length = snapshot.recentLength
    }
    check('handshake', outcome?.kind ?? null)
    check('switchedTo', outcome?.kind === 'retry' ? 'ok' : 'no-switch')

    report.ok =
      report.checks.streamPatched === true &&
      report.checks.preparePatched === true &&
      report.checks.catalogModels > 0 &&
      report.checks.healthyModels > 0 &&
      report.checks.handshake === 'retry'
    return report
  }

  // 自检用：挑第一条已知健康、且不在冷却里的路线
  function routeOfFirstHealthy() {
    const providers = (() => {
      try {
        return (ctx.llm?.listProviders?.() ?? []).map((p) => p.id)
      } catch {
        return []
      }
    })()
    for (const provider of providers) {
      const models = currentState()?.providers?.[provider]?.models ?? {}
      for (const modelId of Object.keys(models)) {
        if (!healthy(provider, modelId)) continue
        if (cooling(`${provider}${SEP}${modelId}`)) continue
        return { provider, model: modelId }
      }
    }
    return undefined
  }

  function dispose() {
    try {
      disposeError?.()
    } catch {}
    try {
      disposeRequest?.()
    } catch {}
    try {
      disposeSessionEvents?.()
    } catch {}
    try {
      disposeStreamGuard?.()
    } catch {}
    try {
      disposePrepareGuard?.()
    } catch {}
  }

  logger?.info?.(
    `[model-health] failover ${cfg.enabled === false ? '未启用' : '已启用'}（${cfg.allowCrossProvider ? '允许跨厂商' : '仅同厂商'}，失败类别 ${codeSet().size} 种）`,
  )

  return {
    status,
    update,
    clearCooldowns,
    setAuto,
    isAuto,
    isPetSession,
    poolScopeForSession,
    // 供 auto-continue 判断「这次换模型是不是降级」：纯本地知识（窗口 + 档位），不发网络请求。
    infoOf: routeInfoOf,
    // 诊断用：按当前配置挑一条候选（与故障处理走同一条 pick 路径）。
    // 只读，不改冷却、不改会话、不发请求 —— 排障时用来回答「为什么会/不会选到某个模型」。
    pickRoute: (current, options = {}) => pick(current, options),
    // 当前上下文读数（排障/测试用；0 表示还没拿到宿主 usage）
    contextTokensOf: (agentOrSessionId) => readContextTokens(agentOrSessionId),
    // 诊断用：某个 route 当前学到的参数覆盖（maxTokensCap / dropTemperature）。
    paramOverrideOf: (provider, model) => paramOverrideOf({ provider, model }),
    dispose,
    selfTest,
    config: cfg,
    // 只读诊断出口：`/probe/pick` 要复现一次真实的挑模型，再把计数原样还原，
    // 否则一次诊断会被算成一次真实切换（排障时 windowFiltered 之类必须来自真实流量）。
    // 调用方只允许读、或「读快照 → 调用 → 写回快照」，不得据此改配置。
    stats,
  }
}

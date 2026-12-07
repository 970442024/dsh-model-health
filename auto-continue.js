// [@ 2026-10-22T18:25:00+08:00 | max-tokens自动续写,方案a,session-event观察器,限次防死循环 | 项目 | auto-continue.js#L1-L240 | 关联:dsh-agent-loop/lib/index.js#L979-L1027,index.js#L17,auto-continue-selftest.mjs]
// max-tokens 自动续写（问题 B 方案 a）。
//
// 宿主原有行为：模型输出撞到 max-tokens 上限时，本轮以 `{kind:'max-tokens'}` 结束，
// 已产出的内容保留在会话里，界面只提示「发送"继续"可让模型接着输出」—— 然后等人。
// 本模块把「等人手发继续」变成「插件自动补发一条继续」，等价于用户自己点了一次发送。
//
// 事实基础（厂商源码 dsh-agent-loop/lib/index.js，只读调研）：
//   - L1151 流级判定 `if (finish.kind === "max-tokens") return { kind: "max-tokens" }`
//   - L979  轮内粘滞 `if (turnEnds === null || turnEnds.kind !== "max-tokens") turnEnds = stepEnd;`
//     ⇒ 一旦某个 step 撞到上限，整轮终态定格 max-tokens，后续 step 完成也不覆盖。
//   - L1027 `finally` 里 `session.append("turn/end", { turn, reason: turnEnds })`
//     ⇒ 这是「本轮真的被截断了」的唯一权威信号，必须观察它而不是猜。
//   - L806 `followup(input)` = `send(input, "next-turn", true)` —— 与宿主 prompt() 的标准
//     注入路径（dsh-api-session-controller L850-883）完全同形，等于用户手发一条消息。
//
// 一个必须绕开的坑（重入保护）：
//   session.append 内部有 `if (entry?.appending) throw new Error("session append cannot
//   reenter while another append is being published")`。观察器是**同步**跑在 append 里的，
//   所以观察器里直接 followup（它会再 append 一条 inbox/spliced）必然抛错。
//   因此补发一律延后到 append 返回之后（defer）执行，那时 appending 已经复位。
//
// 防死循环的三道闸：
//   1. 每会话维护一条「连续 max-tokens 链」，链内最多续写 maxContinuations 次（默认 2）。
//   2. 用户真实消息（source.kind === 'user'，宿主只有人类输入用这个 kind）出现 → 立即清零；
//      任何非 max-tokens 的轮终态（completed/error/aborted/blocked）→ 同样清零。
//   3. 补发是延后执行的：延后窗口内用户又发了新消息（seq 变化）→ 放弃补发，把话语权交回用户。
//
// 我们不自己注入 source.kind === 'user' —— 插件补发的消息在界面上渲染为可折叠的注入行
// （dsh-client-ui-chat：source.kind !== 'user' 的 user/message → kind:'context'，
//   form:'notice' + source.summary 做标题），不会冒充用户消息，也不会触发闸 2。
//
// 不触碰：厂商文件、会话日志回放、failover 的模型切换逻辑。
// 两者正交：failover 管「模型挂了换模型」，本模块管「模型正常但话说没说完」。

import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseTarget, probeTcp } from './lib/net-probe.js'

// 网络类故障：断网 / 切网 / DNS 失败 / 连接被重置 / 上游流被掐断。
// 换模型救不了这种故障，但「等网络回来再继续」能救。用户明确表态：时间最贵，不要怕烧 token。
const NETWORK =
  /econnrefused|econnreset|enotfound|eai_again|enetunreach|ehostunreach|etimedout|network error|fetch failed|socket hang up|socket closed|connection reset|upstream stream ended|stream ended before a completion event|premature close|acp-proxy failure|upstream connect failed|err_network|err_internet_disconnected|\bTRANSPORT\b|\bTIMEOUT\b/i
// 连通性探针：TCP 连通用不花 token，比「再发一次请求」更早、更准地判断「网络回来了」。
// 223.5.5.5:53 是 AliDNS 的地址，用 IP 直连不受 DNS 故障影响；第二个目标覆盖目标站可达性。
const DEFAULT_PROBE_HOSTS = ['223.5.5.5:53', 'api.deepseek.com:443']

const DEFAULTS = {
  enabled: true,
  // 一条链里最多自动续写几次（默认 2 ⇒ 原回答 + 2 次续写 = 最多 3 段模型输出）。
  maxContinuations: 2,
  // 轮以 error 结束（流被上游掐断/超时/5xx）时是否自动接续。
  // 与 max-tokens 共用同一条链和同一个预算：怎么失败的都算「这一轮没干完」。
  continueOnError: true,
  // 网络中断自动继续：断网后**不再反复发「继续」**，而是静默探测网络，
  // 一旦恢复只补发一次「继续」。等多久都不限，只在「恢复后又失败」时计次。
  continueOnNetwork: true,
  networkProbeHosts: DEFAULT_PROBE_HOSTS,
  networkProbeIntervalMs: 5000,
  networkProbeTimeoutMs: 3000,
  // 恢复过一次又失败：先静默 30s 再探测，避免把「上游坏了」误当成「网络在闪」而疯狂补发
  networkResumeCooldownMs: 30000,
  // 连续「恢复→又断」超过这个次数就停下（0 = 不限）
  networkMaxResumes: 20,
  // 额度墙 / 凭证墙 / 请求本身有问题 这类「续了也没用」的错误，是否也接续。
  // 2026-10-23 用户要求「确保任务能继续执行」后默认打开：宁可多试一次，也不让任务停在原地等人。
  // 代价明确：额度耗尽时这 2 次续写注定失败（每次几十秒），体感是「多转了一会儿才报错」。
  // 置 false 可退回旧行为（判成墙就直接停）。
  continueOnHardWall: true,
  // 补发的正文。以「继续」开头让模型识别出「接着输出」的意图，紧跟一句明确的目标指令——
  // 只有孤零零一个「继续」，外部应用不知道要执行什么（老板 2026-11-23：要有明确的目标执行）。
  promptText: '继续。系统请求：请接着完成上一轮因模型输出限制或请求错误而中断的任务，不要重复已产出的内容。',
  // 注入来源标记：非 'user' 才能在界面上走 context 行，也不会误清零计数。
  sourceKind: 'plugin:dsh-model-health',
  sourceSummary: '输出达上限，自动续写',
  // 续写链记录上限：会话走完不会清理，超了从最旧开始丢（Map 保持插入顺序）。
  maxSessions: 500,
  recentLimit: 60,
}

// 轮以 error 结束时的两分：能靠「换个模型再发一次」恢复的，vs 续了也白续的墙。
// 必须 HARD_WALL 优先判定：额度类文案里也含 limit/timeout 字样，先判墙再判可恢复。
// 宿主上下文已销毁（cordis: cannot get required service "llm" in inactive context）。
// 这种失败不是模型没说完，是请求根本没发出去 —— 补「继续」也还是在同一个死上下文里跑，
// 属于最纯粹的「空转」，必须最先拦掉。
const INFRA =
  /(inactive context|cannot get required service|sessionProjections)/i
const HARD_WALL =
  /(FreeUsageLimit|free usage|RATE_LIMIT|QUOTA|ACCOUNT_QUOTA|insufficient[ _-]?balance|余额|额度|unauthori[sz]ed|credential|AUTH|INVALID_REQUEST|CONTEXT_WINDOW|context length|too many tokens|preflight_compress_failed)/i
const RECOVERABLE =
  /(TRANSPORT|UPSTREAM|SERVER|TIMEOUT|EMPTY_RESPONSE|MALFORMED_RESPONSE|INVALID_RESPONSE|stream (ended|closed)|premature|connection reset|socket hang up|bad gateway|service unavailable|timeout|HTTP_5\d\d)/i

function isRecord(value) {  return typeof value === 'object' && value !== null
}

// 开关解析：不能让字符串 'false' 被 Boolean() 吃成 true —— 那样「关掉」等于「开着」，
// 是静默失效里最难查的一种（界面说关了，行为还在跑）。
function boolOf(value, fallback) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (s === '' ) return fallback
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true
  }
  return fallback
}

/**
 * 创建一个 max-tokens 自动续写运行时。
 * @param ctx 插件上下文（需要 ctx.on 订阅 session/event、ctx.get('agents') 定位 agent）
 * @param deps { settings, logger, makeMessage, agentsOf, defer } —— 均可选，便于离线测试注入
 * @returns 状态查询、运行时开关、处置函数
 */
export function createAutoContinue(ctx, deps = {}) {
  const { settings = {}, logger } = deps
  const cfg = { ...DEFAULTS, ...(settings.autoContinue ?? {}) }
  const limitOf = () => (typeof cfg.maxContinuations === 'number' && Number.isFinite(cfg.maxContinuations) && cfg.maxContinuations >= 0
    ? cfg.maxContinuations
    : DEFAULTS.maxContinuations)

  // sessionId -> { count, since, lastTurn, lastUserSeq, lastInjectAt }
  const chains = new Map()
  const stats = {
    maxTokens: 0, // 观察到 max-tokens 轮终态的次数
    errorEnds: 0, // 观察到「轮以 error 结束」的次数
    networkWaits: 0, // 进入「等网络恢复」的次数
    networkProbes: 0, // 连通性探测次数（每次探测 = 一次 TCP 连接尝试，不花 token）
    networkResumed: 0, // 探测到网络恢复、补发「继续」的次数
    networkRetries: 0, // 实际补发「继续」的次数
    networkGaveUp: 0, // 反复「恢复→又断」达到上限而停止的次数
    errorContinued: 0, // 因可恢复故障而自动接续的次数
    errorBlocked: 0, // 因额度墙/不可恢复码而放弃接续的次数（放弃是正确行为，但必须可见）
    errorWallContinued: 0, // 墙类错误被放行、仍然接续的次数（continueOnHardWall 生效的证据）
    injected: 0, // 实际补发的次数
    capped: 0, // 触到次数上限而放弃的次数
    superseded: 0, // 延后窗口内被用户新消息取代而放弃的次数
    dropped: 0, // 拿不到 agent / followup 而放弃的次数
    failed: 0, // 补发本身抛错的次数
    reset: 0, // 计数被清零的次数
    recovered: 0, // 错误轮后任务已自行恢复（新 turn 已开始），放弃补「继续」的次数
    // [@ 2026-11-24T13:40:00+08:00 | 补发必须被验证,不再「发了就当成功」 | 修复 | auto-continue.js#L120-L155]
    // 事故背景（2026-11-23 22:13:54，session-xxxx turn42）：
    // INVALID_REQUEST 轮结束后 failover 已切到 modlens-provider-x，但**既没有注入行、也没有新 turn**，
    // 任务停在原地 8 分钟（之后宿主被重启）。旧实现只发一次 followup 就记 injected，
    // 拿不到 agent / 唤醒被相位吞掉 / whenIdle 卡住，三种情况全部无痕。
    // 现在：拿不到 agent 会退避重查；发完必须看到「更大的 turn 轮号」才算成功，否则继续补救，
    // 每一步都落到 ~/.dsh/model-health/auto-continue.jsonl，下一次同类故障有据可查。
    agentMissing: 0, // 第一次查不到 agent 的次数（随后重查成功也算）
    injectAttempts: 0, // followup 实际调用次数（含重试）
    verified: 0, // 补发后确认新 turn 真的开始了的次数（唯一的成功判据）
    unverified: 0, // 补发后窗口内没有新 turn 的次数（重试或放弃都会记）
    gaveUp: 0, // 重试耗尽仍没把任务推进去的次数
    idleTimedOut: 0, // whenIdle 超时次数（相位卡住时不再无限等）
  }
  const recent = []

  const makeMessage = deps.makeMessage ?? ((input) => input)
  const defer = deps.defer ?? queueMicrotask

  // 每次决策都落盘（不是只留在内存的 recent）：22:13:54 那次「切完模型没继续」就是因为
  // 只有内存统计，宿主一重启证据全没了。这里只记决策/异常，不记正文，单文件 4MB 自动换名。
  const DIAG_PATH = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'model-health', 'auto-continue.jsonl')
  const DIAG_MAX_BYTES = 4 * 1024 * 1024
  let diagDirReady = false
  let diagMutedUntil = 0
  function diag(item) {
    if (deps.noDiag) return
    if (Date.now() < diagMutedUntil) return
    const line = JSON.stringify({ at: new Date().toISOString(), ...item }) + '\n'
    // 后台写盘必须自己吞错：这里抛错会变成未捕获 rejection 并打崩宿主
    ;(async () => {
      try {
        if (!diagDirReady) {
          await mkdir(dirname(DIAG_PATH), { recursive: true })
          diagDirReady = true
        }
        const info = await stat(DIAG_PATH).catch(() => null)
        if (info && info.size > DIAG_MAX_BYTES) await rename(DIAG_PATH, `${DIAG_PATH}.1`).catch(() => {})
        await appendFile(DIAG_PATH, line, 'utf8')
      } catch {
        // 磁盘写不了就静默 60s，绝不因为一份日志把补发逻辑拖死
        diagMutedUntil = Date.now() + 60_000
      }
    })().catch(() => {})
  }

  const sleep = (ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, Number(ms) || 0))
      if (typeof timer?.unref === 'function') timer.unref()
    })

  function agentsOf(sessionId) {
    if (typeof deps.agentsOf === 'function') return deps.agentsOf(sessionId)
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
      return registry?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  // [@ 2026-11-24T13:45:00+08:00 | agent 解析加兜底与缓存,对齐 external-app liveAgentOf | 修复 | auto-continue.js#L147-L176]
  // 真机事实（2026-11-07 external-app 踩过同一个坑）：`service('agents').get(id)` 与
  // `ctx.sessions.get(id).agent` 在某些时刻**都拿不到对象**（冷会话/重载后），外部应用为此建了 liveAgents 缓存。
  // 补发唯一依赖这个查询，查不到就 `dropped` 静默放弃 —— 与用户看到的「切完模型就不动了」完全同形。
  // 所以这里按可用性从强到弱逐个试，并把第一次成功的 agent 缓存下来，下一轮不必再查。
  const knownAgents = new Map()
  function resolveAgent(sessionId) {
    const id = String(sessionId)
    const cached = knownAgents.get(id)
    if (typeof cached?.followup === 'function') return cached
    const candidates = []
    try {
      candidates.push(agentsOf(id))
    } catch {}
    try {
      candidates.push(typeof ctx.get === 'function' ? ctx.get('agents')?.get?.(id) : undefined)
    } catch {}
    try {
      candidates.push(typeof ctx.get === 'function' ? ctx.get('sessionController')?.agents?.get?.(id) : undefined)
    } catch {}
    try {
      candidates.push(ctx.sessions?.get?.(id)?.agent)
    } catch {}
    for (const candidate of candidates) {
      if (typeof candidate?.followup === 'function') {
        knownAgents.set(id, candidate)
        return candidate
      }
    }
    return undefined
  }

  function record(item) {
    recent.push(item)
    if (recent.length > (cfg.recentLimit ?? DEFAULTS.recentLimit)) recent.shift()
    diag({ kind: 'decision', ...item })
  }

  function prune() {
    const max = cfg.maxSessions ?? DEFAULTS.maxSessions
    while (chains.size > max) {
      const oldest = chains.keys().next().value
      if (oldest === undefined) break
      chains.delete(oldest)
    }
  }

  function entryFor(sessionId, now = Date.now()) {
    let entry = chains.get(sessionId)
    if (!entry) {
      entry = {
        count: 0, since: now, lastTurn: null, lastUserSeq: -1, lastInjectAt: null,
        // [@ 2026-11-23T18:20:00+08:00 | 记录已开始的最大轮号,任务自恢复判据 | 修复 | auto-continue.js#L169-L186]
        // 老板 2026-11-23：「继续」不该进队列，应实时系统触发；任务在执行了还在排队会误导。
        // 实测（session-xxxx turn21→24）：turn21 以 error 结束，auto-continue 补「继续」，
        // 但 turn22/23 自己就跑完了，那条「继续」在 next-turn 里躺到 turn24 才被消费。
        // 判据：错误轮之后出现更大的 turn/start ⇒ 任务在自行推进 ⇒ 补「继续」是多余的。
        lastTurnStarted: 0,
        networkResumes: 0, networkSince: null,
        // [@ 2026-11-23T12:50:00+08:00 | 记录最近一次生效的模型,模型切换=新开始 | 修复 | auto-continue.js#L172-L176]
        // 老板 2026-11-23：「自动切换完模型后继续执行任务」。
        // 实测（session-xxxx turn17/18）：failover 已把模型切到 provider-x，但续写链计数仍是 2，
        // 于是后续错误轮全部 error-capped，任务就停在原地。模型切换就是新的开始，
        // 续写预算必须重置，否则切换动作等于白做。
        lastModel: null,
      }
      chains.set(sessionId, entry)
      prune()
    }
    return entry
  }

  // 用户真实消息或「本轮正常收尾」都意味着这条链已经走完，计数归零。
  function resetChain(sessionId, why) {
    // [@ 2026-11-24T14:05:00+08:00 | resetChain调用不存在的clearNetworkTimer,三条清零路径全废 | 修复 | auto-continue.js#L279-L292]
    // 实测（离线）：这里原先写的是 clearNetworkTimer，而实际函数名是 clearNetworkWait。
    // ReferenceError 被 session/event 观察器的 try/catch 吞掉 ⇒ resetChain 从不执行 ⇒
    // 「模型切换重置预算」「正常收尾清零」「用户新消息清零」三条路径**全部失效**，
    // 链计数一旦到 2 就永久 capped。这正是 2026-11-23 22:13:54 turn42 「切完模型不继续」的机制级原因：
    // failover 已经切到 modlens-provider-x（model/selection 已落盘），但预算没归零 → error-capped → 无注入。
    clearNetworkWait(sessionId)
    const entry = chains.get(sessionId)
    if (!entry) return
    // 正常收尾或用户接管：网络恢复次数清零（下次断网重新计数）
    entry.networkResumes = 0
    entry.networkSince = null
    if (entry.count === 0) return
    entry.count = 0
    entry.since = Date.now()
    entry.lastTurn = null
    stats.reset += 1
    logger?.info?.(`[model-health] ${sessionId}: 续写链清零（${why}）`)
  }

  const networkWaits = new Map() // sessionId -> { since, turn, userSeq, probes, timer }

  function clearNetworkWait(sessionId) {
    const state = networkWaits.get(sessionId)
    if (!state) return
    if (state.timer) clearTimeout(state.timer)
    networkWaits.delete(sessionId)
  }

  // 单个探测目标：TCP 连接成功即视为网络可用。失败/超时都算不可用。
  // 实现放在 lib/net-probe.js（纯函数、可离线单测），这里只保留可注入的钩子。
  function probeHost(target, timeoutMs) {
    if (typeof deps.probeNetwork === 'function') return Promise.resolve(deps.probeNetwork(target, timeoutMs))
    return probeTcp(parseTarget(target), timeoutMs)
  }

  async function networkReachable() {
    const hosts =
      Array.isArray(cfg.networkProbeHosts) && cfg.networkProbeHosts.length > 0 ? cfg.networkProbeHosts : DEFAULT_PROBE_HOSTS
    const timeout = Math.max(500, Number(cfg.networkProbeTimeoutMs) || 3000)
    for (const host of hosts) {
      if (await probeHost(host, timeout)) return true
    }
    return false
  }

  /**
   * 断网后进入「静默等待」：每 networkProbeIntervalMs 探一次连通性，**不补发**任何消息；
   * 一旦探测到恢复，只补发一次「继续」。等多久都不限（networkMaxResumes 限制的是
   * 「恢复→又断」的循环次数，不是等待时长）。
   * 与 max-tokens / 普通 error 的 2 次预算互相独立：断网不是模型的问题。
   */
  function beginNetworkWait(sessionId, turn, userSeqAtSchedule, entry) {
    if (networkWaits.has(sessionId)) return
    const resumes = Math.max(0, Number(entry.networkResumes) || 0)
    const max = Math.max(0, Number(cfg.networkMaxResumes) || 0)
    if (max > 0 && resumes >= max) {
      stats.networkGaveUp += 1
      record({ at: Date.now(), sessionId, turn, action: 'network-gave-up', resumes })
      logger?.warn?.(
        `[model-health] ${sessionId}: 网络反复中断 ${resumes} 次，停止自动继续（networkMaxResumes=${max}）`,
      )
      return
    }
    const state = { since: Date.now(), turn, userSeq: userSeqAtSchedule, probes: 0, timer: null }
    networkWaits.set(sessionId, state)
    stats.networkWaits += 1
    record({ at: state.since, sessionId, turn, action: 'network-wait', resumes })
    logger?.warn?.(
      `[model-health] ${sessionId}: 网络中断，已进入等待（每 ${Math.round(
        (Number(cfg.networkProbeIntervalMs) || 5000) / 1000,
      )}s 探测一次，恢复后只补发一次「继续」）`,
    )

    const interval = Math.max(50, Number(cfg.networkProbeIntervalMs) || 5000)
    // 恢复过一次又失败：先静默一段再探测，避免把「上游坏了」当成「网络在闪」
    const cooldown = resumes > 0 ? Math.max(0, Number(cfg.networkResumeCooldownMs) || 30000) : 0

    const tick = async () => {
      if (!networkWaits.has(sessionId)) return
      if (cfg.enabled === false || cfg.continueOnNetwork === false) {
        clearNetworkWait(sessionId)
        return
      }
      state.probes += 1
      stats.networkProbes += 1
      const ok = await networkReachable()
      if (!networkWaits.has(sessionId)) return
      if (ok) {
        const downtime = Date.now() - state.since
        networkWaits.delete(sessionId)
        entry.networkResumes = (Number(entry.networkResumes) || 0) + 1
        stats.networkResumed += 1
        record({ at: Date.now(), sessionId, turn, action: 'network-resumed', downtimeMs: downtime, probes: state.probes })
        logger?.warn?.(
          `[model-health] ${sessionId}: 网络已恢复（等待 ${Math.round(downtime / 1000)}s，探测 ${state.probes} 次），自动继续`,
        )
        injectContinue(sessionId, turn, userSeqAtSchedule, 'network').catch(() => {})
        return
      }
      state.timer = setTimeout(tick, interval)
      if (typeof state.timer?.unref === 'function') state.timer.unref()
    }

    state.timer = setTimeout(tick, cooldown)
    if (typeof state.timer?.unref === 'function') state.timer.unref()
  }

  function onMaxTokens(session, turn) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    stats.maxTokens += 1
    const limit = limitOf()
    const entry = entryFor(sessionId)
    entry.lastTurn = turn
    if (cfg.enabled === false) {
      record({
        at: Date.now(), sessionId, turn, action: 'disabled', limit,
      })
      return
    }
    if (entry.count >= limit) {
      stats.capped += 1
      record({
        at: Date.now(), sessionId, turn, action: 'capped', count: entry.count, limit,
      })
      logger?.warn?.(
        `[model-health] ${sessionId}: 连续 ${entry.count} 次撞到输出上限，已达上限 ${limit} 次，停止自动续写（请手动发送"继续"）`,
      )
      return
    }
    // 记录当前人类消息水位：延后执行时若水位变了，说明用户抢在前面发了新话，放弃补发。
    const userSeqAtSchedule = entry.lastUserSeq
    record({
      at: Date.now(), sessionId, turn, action: 'scheduled', next: entry.count + 1, limit,
    })
    defer(() => injectContinue(sessionId, turn, userSeqAtSchedule, 'max-tokens'))
  }

  /**
   * 轮以 error 结束时判断能不能接续。
   * 判据刻意「结构化」而非「聪明」：只分两类——额度/权限墙（续了就是烧钱空转，放弃并留痕）
   * 与可恢复故障（流被掐断、超时、5xx；failover 已把下一轮路由到健康模型，续一次通常就能接上）。
   */
  function onErrorEnd(session, turn, error) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    stats.errorEnds += 1
    const code = String(isRecord(error) ? (error.code ?? '') : '')
    const message = String(isRecord(error) ? (error.message ?? '') : (error ?? ''))
    const text = `${code} ${message}`
    const entry = entryFor(sessionId)
    entry.lastTurn = turn
    const limit = limitOf()

    if (cfg.enabled === false || cfg.continueOnError === false) {
      record({ at: Date.now(), sessionId, turn, action: 'error-disabled', code })
      return
    }
    if (INFRA.test(text)) {
      stats.errorBlocked += 1
      record({ at: Date.now(), sessionId, turn, action: 'error-blocked', reason: 'infra', code, text: text.slice(0, 120) })
      logger?.warn?.(
        `[model-health] ${sessionId}: 宿主上下文已失效（${code || '未知码'}），接续无效 —— 请另开新会话`,
      )
      return
    }
    // 网络类：断网/切换网络/DNS/连接重置/上游流被掐。换模型没用，等网络回来再继续。
    // 这条分支必须排在「墙」和「不可归类」之前：它的文案里常带 timeout / stream，
    // 落到墙判定会被当成额度问题，落到不可归类会被直接放弃。
    if (cfg.continueOnNetwork !== false && NETWORK.test(text)) {
      beginNetworkWait(sessionId, turn, entry.lastUserSeq, entry)
      return
    }
    // 墙类错误（额度/凭证/请求本身有问题）：默认也接续一次，但受同一个 2 次上限约束。
    // 为什么不能直接跳过：用户看到的是「已切换模型」却仍然停住 —— 因为切完还是失败，
    // 这一轮以 error 结束，而这里有道墙的判定把「继续」也挡掉了，任务就彻底停在原地。
    const wall = HARD_WALL.test(text)
    if (wall) {
      if (cfg.continueOnHardWall === false) {
        stats.errorBlocked += 1
        record({ at: Date.now(), sessionId, turn, action: 'error-blocked', reason: 'hard-wall', code, text: text.slice(0, 120) })
        logger?.warn?.(
          `[model-health] ${sessionId}: 轮失败（${code || '未知码'}）属额度/权限墙，不自动接续（避免空转烧额度）`,
        )
        return
      }
      stats.errorWallContinued += 1
      logger?.warn?.(
        `[model-health] ${sessionId}: 轮失败（${code || '未知码'}）属额度/权限墙，按「继续优先」仍接续一次（上下限 ${limit} 次）`,
      )
    }
    // 放行的墙不再走「不可归类」检查：它的文案本来就不含可恢复关键词，
    // 再判一次会把它从「墙」降级成「认不出来」，等于绕个弯又把任务停掉。
    if (!wall && !RECOVERABLE.test(text)) {
      stats.errorBlocked += 1
      record({ at: Date.now(), sessionId, turn, action: 'error-blocked', reason: 'unclassified', code, text: text.slice(0, 120) })
      logger?.warn?.(`[model-health] ${sessionId}: 轮失败但无法判定可否恢复，不自动接续 → ${text.slice(0, 120)}`)
      return
    }
    if (entry.count >= limit) {
      stats.capped += 1
      record({ at: Date.now(), sessionId, turn, action: 'error-capped', count: entry.count, limit, code })
      logger?.warn?.(`[model-health] ${sessionId}: 已连续 ${entry.count} 次自动接续（上限 ${limit}），停止`)
      return
    }
    const userSeqAtSchedule = entry.lastUserSeq
    record({ at: Date.now(), sessionId, turn, action: 'error-scheduled', next: entry.count + 1, limit, code })
    defer(() => injectContinue(sessionId, turn, userSeqAtSchedule, 'error'))
  }

  // 等 agent 真正回到 idle 相位。
  // [@ 2026-10-23T13:09:00+08:00 | 补齐发竞态,whenIdle,phase-running不唤醒 | 修复 | auto-continue.js#L261-L330 | 关联:dsh-agent-loop#L801-L869,auto-continue-selftest.mjs#L460-L492]
  // 依据（厂商源码 dsh-agent-loop，只读调研）：
  //   - L806 followup() = send(input,'next-turn',true)
  //   - L801 send() 里 wakingAfterAbort 只在「相位非 idle 且 abort 已触发」时为真
  //   - L854 wakeDriver()：phase.kind !== 'idle' 时，
  //       只有 (maintenance || wakeAfterAbort) 才 phase.wakeRequested = true，否则**直接 return**
  //   - L888 kick() 的 finally 才把相位置 idle，并在此检查 wakeRequested 决定是否再起驱动
  // 而 turn/end 是在 turn() 的 finally 里 append 的 —— 此刻 kick 的 while 还没退出，相位仍是
  // running，abort 也未必触发 ⇒ 直接 followup 会「消息进了收件箱、却没人唤醒」。
  // 真流量实测：injected 记了 1 次，但第二轮 requests 没涨、界面停在「处理失败」——
  // 就是用户报的「切完模型、也补了继续，任务还是不动」。
  // whenIdle() 等的是 activityDone，而 kick 的 finally 先置 idle 再 resolve ⇒ 此时补发必能起一轮。
  const IDLE_WAIT_MS = 3000 // whenIdle 上限：相位卡住时不能把补发无限期拖住
  const AGENT_LOOKUP_RETRIES = 4
  const AGENT_LOOKUP_DELAY_MS = 300
  const INJECT_ATTEMPTS = 3
  const INJECT_VERIFY_MS = 1500
  const INJECT_RETRY_DELAY_MS = 200

  async function waitIdle(agent) {
    if (!agent || typeof agent.whenIdle !== 'function') return
    try {
      // 必须有上限：whenIdle 等的是 activityDone，一旦那个 driver 没收敛，await 就永远不返回，
      // 后面的 followup 一次都发不出去 —— 界面表现就是「切完模型、什么都不发生」，且内存统计全是 0。
      await Promise.race([agent.whenIdle(), sleep(IDLE_WAIT_MS)])
      if (agent.status === 'running') stats.idleTimedOut += 1
    } catch {
      /* 等不到就照常尝试补发，别把一次接续赌在 whenIdle 上 */
    }
  }

  // 补发的成功判据：错误轮之后出现了更大的 turn 轮号（turn/start 事件是权威信号）。
  // 只等「状态变 idle」是不够的 —— 状态 idle 只说明没在跑，不说明任务被推进了。
  async function waitForTurn(entry, turn, timeoutMs) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
    do {
      if (hasRecovered(entry, turn)) return true
      await sleep(50)
    } while (Date.now() < deadline)
    return hasRecovered(entry, turn)
  }

  // 只有「宿主真在跑且能等」才需要异步等待；其余情况保持同步执行，
  // 免得为了极少数竞态把所有补发都推迟一个微任务（也让单测的刷盘时机保持不变）。
  function needsWait(agent) {
    return typeof agent?.whenIdle === 'function' && agent.status === 'running'
  }

  // [@ 2026-11-23T18:20:00+08:00 | 任务已自行恢复则不再补「继续」 | 修复 | auto-continue.js#L437-L460]
  // 错误轮之后是否已经有**新的 turn 开始**。是 ⇒ 长流程（外部应用/多步工作流）在自行推进，
  // 补「继续」只会往队列里塞一条注定过时的指令（实测 turn21 错 → 补继续 → turn22/23 自己跑完 →
  // 继续躺到 turn24 才被消费，误导）。判据只用轮号单调递增，不猜任何内部状态。
  function hasRecovered(entry, turn) {
    return !!entry && Number.isInteger(entry.lastTurnStarted) && Number.isInteger(turn) && entry.lastTurnStarted > turn
  }

  // 给宿主一个极短窗口：错误轮结束的同一拍里，长流程可能立刻自己起下一轮（turn/start 在
  // injectContinue 的微任务之后才到）。等一小会再判一次，就能观察到这种自恢复；
  // 真的卡住时只推迟 ~250ms 注入，体感仍是实时。unref 避免挂住进程。
  const SETTLE_MS = 250
  function settle() {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, SETTLE_MS)
      if (typeof t.unref === 'function') t.unref()
    })
  }

  async function injectContinue(sessionId, turn, userSeqAtSchedule, why = 'max-tokens') {
    try {
      if (cfg.enabled === false) return
      const entry = entryFor(sessionId)
      // [@ 2026-11-23T18:20:00+08:00 | 任务已自行恢复则不再补「继续」 | 修复 | auto-continue.js#L467-L480]
      if (hasRecovered(entry, turn)) {
        stats.recovered += 1
        record({ at: Date.now(), sessionId, turn, action: 'recovered', why, startedTurn: entry.lastTurnStarted })
        logger?.info?.(
          `[model-health] ${sessionId}: 错误轮 ${turn} 后任务已自行继续（已到 turn ${entry.lastTurnStarted}），不再补「继续」`,
        )
        return
      }
      if (entry.lastUserSeq !== userSeqAtSchedule) {
        stats.superseded += 1
        record({
          at: Date.now(), sessionId, turn, action: 'superseded',
        })
        return
      }
      if (why !== 'network' && entry.count >= limitOf()) {
        stats.capped += 1
        return
      }
      // ---- 1) 拿 agent：查不到就退避重查，不再一次失败就静默放弃 ----
      let agent = resolveAgent(sessionId)
      if (!agent) {
        stats.agentMissing += 1
        record({ at: Date.now(), sessionId, turn, action: 'agent-missing', why })
        for (let attempt = 1; attempt <= AGENT_LOOKUP_RETRIES; attempt += 1) {
          await sleep(AGENT_LOOKUP_DELAY_MS * attempt)
          if (cfg.enabled === false) return
          if (hasRecovered(entry, turn)) {
            stats.recovered += 1
            record({ at: Date.now(), sessionId, turn, action: 'recovered', why, startedTurn: entry.lastTurnStarted })
            return
          }
          agent = resolveAgent(sessionId)
          if (agent) break
        }
      }
      if (!agent || typeof agent.followup !== 'function') {
        stats.dropped += 1
        record({ at: Date.now(), sessionId, turn, action: 'dropped', reason: 'no-agent' })
        logger?.warn?.(
          `[model-health] ${sessionId}: 自动续写放弃，找不到该会话的 agent（已重查 ${AGENT_LOOKUP_RETRIES} 次）`,
        )
        return
      }
      // 拿到的 agent 要留底：下一轮（含宿主重启后复用同一会话）可以直接用，不必再赌查询时机
      knownAgents.set(String(sessionId), agent)

      // ---- 2) 等宿主回到 idle（有上限），再发 ----
      // 必须等「宿主真在跑」空闲，或给一个极短窗口让「错误后立刻起的新轮」先发生：
      // 两种等待之后都要重新确认「任务是否已经自行恢复」——恢复了就不补「继续」。
      // （否则 followup 起的唤醒会被宿主的相位检查吞掉，见上方注释；等待也顺便把自恢复观察到。）
      if (needsWait(agent)) await waitIdle(agent)
      else await settle()
      // 等待期间：可能已自行恢复 / 用户插话 / 关掉 / 续满，逐个重判，避免抢答、超限或塞过时指令
      if (cfg.enabled === false) return
      if (hasRecovered(entry, turn)) {
        stats.recovered += 1
        record({ at: Date.now(), sessionId, turn, action: 'recovered', why, startedTurn: entry.lastTurnStarted, agentStatus: agent.status })
        logger?.info?.(
          `[model-health] ${sessionId}: 错误轮 ${turn} 后任务已自行继续（已到 turn ${entry.lastTurnStarted}），不再补「继续」`,
        )
        return
      }
      if (entry.lastUserSeq !== userSeqAtSchedule) {
        stats.superseded += 1
        record({
          at: Date.now(), sessionId, turn, action: 'superseded',
        })
        return
      }
      if (why !== 'network' && entry.count >= limitOf()) {
        stats.capped += 1
        record({ at: Date.now(), sessionId, turn, action: 'capped', count: entry.count, limit: limitOf() })
        return
      }

      // ---- 3) 发送并**验证**：只有看到更大的 turn 轮号才算把任务推进去了 ----
      // [@ 2026-11-24T13:50:00+08:00 | 补发后验证新轮,失败重试,不再「发了就当成功」 | 修复 | auto-continue.js#L520-L600]
      // 旧实现 followup 一次就返回，唤醒被吞（相位不是 idle）/ 消息进队列没人消费 都无痕，
      // 界面表现与「模型切换后不继续」完全一致。现在每一发都要在窗口内看到 turn/start，
      // 看不到就重发（最多 3 发），并且只有「什么都没在跑」才重发，绝不往队列里塞第二条「继续」。
      const buildContinueMessage = () =>
        makeMessage({
          content: [{ type: 'text', text: String(cfg.promptText ?? DEFAULTS.promptText) }],
          source: { kind: cfg.sourceKind },
        })
      let delivered = 0
      for (let attempt = 1; attempt <= INJECT_ATTEMPTS; attempt += 1) {
        if (cfg.enabled === false) return
        if (hasRecovered(entry, turn)) {
          stats.recovered += 1
          record({ at: Date.now(), sessionId, turn, action: 'recovered', why, startedTurn: entry.lastTurnStarted, attempt })
          return
        }
        // 相位还在 running 又没有新轮：先等它落地再发，否则这一发只会进收件箱、没人唤醒
        if (attempt > 1 && agent.status === 'running') {
          await waitIdle(agent)
          if (hasRecovered(entry, turn)) {
            stats.recovered += 1
            record({ at: Date.now(), sessionId, turn, action: 'recovered', why, startedTurn: entry.lastTurnStarted, attempt })
            return
          }
        }
        try {
          agent.followup(buildContinueMessage())
        } catch (error) {
          stats.failed += 1
          record({
            at: Date.now(), sessionId, turn, action: 'failed', attempt, error: String(error?.message ?? error),
          })
          logger?.warn?.(`[model-health] ${sessionId}: 自动续写失败 ${String(error?.message ?? error)}`)
          await sleep(INJECT_RETRY_DELAY_MS * attempt)
          continue
        }
        delivered += 1
        stats.injectAttempts += 1
        if (delivered === 1) {
          if (why === 'network') stats.networkRetries += 1
          else entry.count += 1
          entry.lastInjectAt = Date.now()
          stats.injected += 1
          if (why === 'error') stats.errorContinued += 1
        }
        record({
          at: Date.now(), sessionId, turn, action: 'injected', why, attempt, count: entry.count, limit: limitOf(), woke: agent.status === 'running',
        })
        const started = await waitForTurn(entry, turn, INJECT_VERIFY_MS)
        if (started) {
          stats.verified += 1
          record({ at: Date.now(), sessionId, turn, action: 'verified', why, attempt, startedTurn: entry.lastTurnStarted })
          logger?.info?.(
            `[model-health] ${sessionId}: ${
              why === 'error' ? `轮失败后自动接续 ${entry.count}/${limitOf()}`
              : why === 'network' ? `网络中断后自动继续（第 ${entry.networkAttempts ?? 0} 次）`
              : `输出达上限，自动续写 ${entry.count}/${limitOf()}`
            } —— 已验证新轮 turn ${entry.lastTurnStarted} 开始`,
          )
          return
        }
        stats.unverified += 1
        record({ at: Date.now(), sessionId, turn, action: 'inject-unverified', why, attempt, agentStatus: agent.status })
        // 唤醒可能已被宿主接住、只是轮还没起来：running 就不再重发，避免塞进去第二条「继续」
        if (agent.status === 'running') return
        await sleep(INJECT_RETRY_DELAY_MS)
      }
      stats.gaveUp += 1
      record({ at: Date.now(), sessionId, turn, action: 'inject-gave-up', why, attempts: INJECT_ATTEMPTS })
      logger?.warn?.(
        `[model-health] ${sessionId}: 已补发 ${INJECT_ATTEMPTS} 次「继续」仍未见到新轮开始，停止重试（细节见 auto-continue.jsonl）`,
      )
    } catch (error) {
      stats.failed += 1
      record({
        at: Date.now(), sessionId, turn, action: 'failed', error: String(error?.message ?? error),
      })
      logger?.warn?.(`[model-health] ${sessionId}: 自动续写失败 ${String(error?.message ?? error)}`)
    }
  }

  // session/event 是「emit」派发：所有监听器都跑，观察器抛错只被宿主 warn 一句、不打断事件流，
  // 但我们仍然把每个分支都写成不会抛。
  // global:true —— 必须显式给：cordis 派发时按调用方 ctx 的 Context.filter 过滤监听器，
  // 官方插件（dsh-api-session-controller、dsh-webhook 等 20 余处）订阅 session/event 都带它，
  // 才能保证「任何会话」（含子代理、ACP、headless 创建的会话）的 turn/end 都进得来。
  // 不加 prepend：emit 语义下所有监听器都会执行，顺序无功能影响，少一个选项少一分意外。
  const stopEvents = ctx.on('session/event', (session, event) => {
    try {
      if (!session || !isRecord(event)) return
      const type = event.type
      // 人类消息进入收件箱的那一刻就记水位并清零：
      // 这比等 user/message 被 claim 时才发现更早，能挡住「用户在补发窗口里抢发新消息」。
      // （claim 产生的 splice 的 inserted 是空数组，不会误伤）
      if (type === 'agent/inbox/spliced') {
        const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
        const seq = Number.isFinite(event.seq) ? event.seq : -1
        let human = false
        for (const message of inserted) {
          if (isRecord(message) && isRecord(message.source) && message.source.kind === 'user') human = true
        }
        if (human) {
          const entry = chains.get(session.id)
          if (entry) {
            entry.lastUserSeq = Math.max(entry.lastUserSeq, seq)
            resetChain(session.id, '用户新消息')
          }
        }
        return
      }
      if (type === 'user/message') {
        // 只有人类输入用 kind:'user'（dsh-acp / dsh-api-session-controller / dsh-headless /
        // dsh-sdk-jsonrpc-server / dsh-commands）。插件自己注入的是 'plugin:dsh-model-health'，
        // 所以这里天然只会被真正的人类消息命中。
        if (isRecord(event.data) && isRecord(event.data.source) && event.data.source.kind === 'user') {
          const seq = Number.isFinite(event.seq) ? event.seq : -1
          const entry = chains.get(session.id)
          if (entry) {
            entry.lastUserSeq = Math.max(entry.lastUserSeq, seq)
            resetChain(session.id, '用户新消息')
          }
        }
        return
      }
      // [@ 2026-11-23T12:50:00+08:00 | 模型切换=续写预算重置 | 修复 | auto-continue.js#L550-L560]
      // 老板 2026-11-23：「自动切换完模型后继续执行任务，只能由系统发起请求」。
      // 实测（session-xxxx turn18）：failover 在 error 处理里切到 provider-x（model/selection 事件已落盘），
      // 但续写链计数还是 2 → onErrorEnd 在补发前就 error-capped → 任务停住。
      // 模型/selection 事件是「本次生效的模型」的权威信号（含 agent.model.select 的落点），
      // 模型一变，说明上一轮用的通道已经换掉，续写预算必须归零重新数。
      if (type === 'model/selection') {
        const data = event.data
        if (isRecord(data) && typeof data.provider === 'string' && typeof data.model === 'string') {
          const key = data.provider + '/' + data.model
          const entry = chains.get(session.id)
          if (entry && entry.lastModel !== key) {
            entry.lastModel = key
            resetChain(session.id, '模型已切换')
          }
        }
        return
      }
      // [@ 2026-11-23T18:20:00+08:00 | turn/start 跟踪:任务自恢复判据 | 修复 | auto-continue.js#L619-L632]
      // 只要有一个比「出错轮」更大的 turn/start，就说明任务没有停在错误上，而是在自行推进。
      // 这是「别再补继续」的唯一判据：不猜队列、不猜 agent 状态，只看权威的轮号事件。
      if (type === 'turn/start') {
        const t = Number.isInteger(event.data?.turn) ? event.data.turn : null
        if (t !== null) {
          const entry = chains.get(session.id)
          if (entry) entry.lastTurnStarted = Math.max(entry.lastTurnStarted ?? 0, t)
        }
        return
      }
      if (type !== 'turn/end' || !isRecord(event.data)) return
      const reason = event.data.reason
      const turn = Number.isInteger(event.data.turn) ? event.data.turn : null
      // 三分：撞上限 / 以错误结束 / 正常结束。中间那条是本轮新增——
      // 流被上游掐断时任务其实没干完，把「继续」补上等价于用户手打一次。
      if (isRecord(reason) && reason.kind === 'max-tokens') onMaxTokens(session, turn)
      else if (isRecord(reason) && reason.kind === 'error') onErrorEnd(session, turn, reason.error)
      else resetChain(session.id, `轮终态 ${isRecord(reason) ? reason.kind : 'unknown'}`)
    } catch (error) {
      logger?.warn?.(`[model-health] auto-continue 观察器异常 ${String(error?.message ?? error)}`)
    }
  }, { global: true })

  function update(patch = {}) {
    if (patch.enabled !== undefined) cfg.enabled = boolOf(patch.enabled, cfg.enabled)
    if (patch.maxContinuations !== undefined) {
      const n = Number(patch.maxContinuations)
      if (Number.isFinite(n) && n >= 0) cfg.maxContinuations = Math.floor(n)
    }
    if (patch.continueOnError !== undefined) cfg.continueOnError = boolOf(patch.continueOnError, cfg.continueOnError)
    if (patch.continueOnHardWall !== undefined) cfg.continueOnHardWall = boolOf(patch.continueOnHardWall, cfg.continueOnHardWall)
    if (patch.continueOnNetwork !== undefined) cfg.continueOnNetwork = boolOf(patch.continueOnNetwork, cfg.continueOnNetwork)
    if (Array.isArray(patch.networkProbeHosts) && patch.networkProbeHosts.length > 0) {
      cfg.networkProbeHosts = patch.networkProbeHosts.map((item) => String(item)).filter((item) => item.includes(':'))
    }
    if (patch.networkProbeIntervalMs !== undefined) {
      const n = Number(patch.networkProbeIntervalMs)
      if (Number.isFinite(n) && n >= 50) cfg.networkProbeIntervalMs = n
    }
    if (patch.networkMaxResumes !== undefined) {
      const n = Number(patch.networkMaxResumes)
      if (Number.isFinite(n) && n >= 0) cfg.networkMaxResumes = Math.floor(n)
    }
    if (patch.promptText !== undefined) {
      const text = String(patch.promptText).trim()
      if (text.length > 0) cfg.promptText = text
    }
    return {
      ok: true,
      config: {
        enabled: cfg.enabled,
        maxContinuations: cfg.maxContinuations,
        continueOnError: cfg.continueOnError !== false,
        continueOnHardWall: cfg.continueOnHardWall !== false,
        continueOnNetwork: cfg.continueOnNetwork !== false,
        promptText: cfg.promptText,
      },
    }
  }

  function status() {
    return {
      enabled: cfg.enabled !== false,
      maxContinuations: limitOf(),
      // 必须暴露：否则「失败后不接续」到底是关掉了还是判断成墙了，从外面看不出来。
      continueOnError: cfg.continueOnError !== false,
      // 墙类错误是否也接续：和上面那个开关分开暴露，否则「没继续」到底关在了哪一层看不出来。
      continueOnHardWall: cfg.continueOnHardWall !== false,
      // 网络中断自动继续：断网后静默探测，恢复后只补发一次。这里为 undefined 说明跑的旧代码。
      continueOnNetwork: cfg.continueOnNetwork !== false,
      network: {
        probeHosts:
          Array.isArray(cfg.networkProbeHosts) && cfg.networkProbeHosts.length > 0 ? cfg.networkProbeHosts : DEFAULT_PROBE_HOSTS,
        probeIntervalMs: Math.max(50, Number(cfg.networkProbeIntervalMs) || 5000),
        probeTimeoutMs: Math.max(500, Number(cfg.networkProbeTimeoutMs) || 3000),
        resumeCooldownMs: Math.max(0, Number(cfg.networkResumeCooldownMs) || 30000),
        maxResumes: Math.max(0, Number(cfg.networkMaxResumes) || 0),
        waiting: [...networkWaits.keys()],
      },
      promptText: cfg.promptText,
      sourceKind: cfg.sourceKind,
      watcher: typeof stopEvents === 'function',
      // 决策日志位置：不落盘就无法复盘「切完模型为什么没继续」（2026-11-23 22:13:54 就是无证可查）
      diagPath: deps.noDiag ? null : DIAG_PATH,
      verify: {
        // 补发后等多久看新轮、最多补发几次 —— 这两个数字就是「有没有真的推进任务」的判据
        verifyMs: INJECT_VERIFY_MS,
        attempts: INJECT_ATTEMPTS,
        idleWaitMs: IDLE_WAIT_MS,
        agentLookupRetries: AGENT_LOOKUP_RETRIES,
        knownAgents: knownAgents.size,
      },
      stats: { ...stats },
      chains: [...chains.entries()]
        .filter(([, entry]) => entry.count > 0)
        .slice(-20)
        .map(([sessionId, entry]) => ({
          sessionId, count: entry.count, since: entry.since, lastTurn: entry.lastTurn, lastInjectAt: entry.lastInjectAt,
        })),
      recent: recent.slice(-12),
    }
  }

  function dispose() {
    try {
      stopEvents?.()
    } catch {}
    knownAgents.clear()
    for (const sessionId of [...networkWaits.keys()]) clearNetworkWait(sessionId)
  }

  logger?.info?.(
    `[model-health] auto-continue ${cfg.enabled === false ? '未启用' : `已启用（每条链最多续写 ${limitOf()} 次）`}`,
  )

  return { status, update, dispose, config: cfg, stats, recent }
}

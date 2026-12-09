/**
 * Session context helpers — pure functions, no DSH imports.
 *
 * Why this exists
 * ---------------
 * 2026-12-09 事故（session-5e680621）：网络中断后 auto-continue 补了一句通用的「继续」，
 * failover 连切两个 400 模型后落到一个 256k 窗口的免费小模型，而当时上下文已经 240k —
 * billion-context 于是注入「compressible ranges」压缩提示，弱模型把压缩提示当成了任务，
 * 连跑两轮 max-tokens 都没回到「实测 shim」这件事上。
 *
 * 两个事实支撑这里的实现：
 *   1. `assistant/message` 事件带 `usage`（`inputTokens` / `cacheReadTokens` / `outputTokens`），
 *      是宿主自己落的数，比任何估算都可靠；
 *   2. 换模型时窗口必须装得下「当前上下文 + 输出余量」，否则换过去也只是把请求塞进下一个坑。
 *
 * 所有函数都容忍缺字段 / 脏数据，返回 0 而不是抛错 —— 它们跑在失败处理热路径上。
 */

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 一次请求真正吃掉的窗口大小。
 *
 * DSH 的 usage 把「命中缓存的输入」和「新增输入」分开记（实测 seq 56：
 * inputTokens=2185 / cacheReadTokens=165248，总 prompt ≈167k）。两者相加才是 payload。
 */
export function promptTokensOfUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const input = positive(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens)
  const cached = positive(
    usage.cacheReadTokens ??
      usage.cachedTokens ??
      usage.cache_read_input_tokens ??
      usage.cacheReadInputTokens,
  )
  const total = input + cached
  return total > 0 ? Math.round(total) : 0
}

/**
 * 从会话事件流里读「最近一次成功请求的上下文大小」。
 *
 * 只看 `assistant/message`：它带 usage；tool/result、turn/end 都没有。
 * 从后往前找，找到第一条有效 usage 就返回 —— 上下文只会增长，最近一次最接近当前值。
 */
export function contextTokensOfEvents(events, options = {}) {
  if (!Array.isArray(events)) return 0
  const limit = positive(options.limit) || 400
  let seen = 0
  for (let i = events.length - 1; i >= 0 && seen < limit; i -= 1) {
    const event = events[i]
    if (!event || event.type !== 'assistant/message') continue
    seen += 1
    const tokens = promptTokensOfUsage(event.data?.usage)
    if (tokens > 0) return tokens
  }
  return 0
}

/**
 * 换模型时的窗口下限：当前上下文 + 输出余量。
 *
 * 余量不是「多此一举」：bili（billion-context）会按「窗口 − 输出预留」判断是否注入压缩提示，
 * 贴着窗口上限的模型即使勉强装下，也会立刻收到压缩 nudge —— 而那正是这次跑偏的触发点。
 */
export function headroomFloor(contextTokens, headroomTokens) {
  const context = positive(contextTokens)
  if (context <= 0) return 0
  const headroom = Math.max(0, Number(headroomTokens) || 0)
  return Math.round(context + headroom)
}

/**
 * 去掉换行、压掉空白并截断。锚点会进补发正文，不能把一整段工具输出原样搬过去。
 * 返回的文本不带省略号之外的标记（模型不该看到插件内部格式）。
 */
export function oneLine(text, maxChars) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  const max = Math.max(0, Number(maxChars) || 0)
  if (max === 0 || value.length <= max) return value
  return value.slice(0, Math.max(1, max - 1)) + '…'
}

/**
 * 从消息 content 里取纯文本。DSH 的 user/message 可能是字符串或
 * `[{type:'text',text}]`；只有文本片段算任务，图片/文件引用不算。
 */
export function textOfContent(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (typeof part === 'string') parts.push(part)
    else if (part && typeof part === 'object' && typeof part.text === 'string') {
      if (part.type === undefined || part.type === 'text') parts.push(part.text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * 判断一次模型切换是「降级」还是「同档/升级」。
 *
 * 用途：降级时**不重置**续写预算。旧实现只要 model/selection 变了就清零，
 * 于是「旗舰限流 → 免费小模型」也会被当成新开始，一路向下切、一路续，直到任务跑进弱模型循环。
 *
 * 判据全部是本地事实（不猜、不联网）：
 *   - window-tight : 新模型窗口装不下「当前上下文 + 输出余量」——事故的直接触发条件；
 *   - window-shrink: 窗口比原来小 15% 以上（容量降级）；
 *   - rank-drop    : 强弱档位（lib/rank.js）下降；
 *   - free-model   : 原来是付费/未知、新的明确是免费模型。
 * 只有**能证明降级**才返回 downgrade:true；信息不足时返回 unknown:true，调用方保持旧行为。
 */
export function judgeSwitch(prev, next, options = {}) {
  const p = prev && typeof prev === 'object' ? prev : null
  const n = next && typeof next === 'object' ? next : null
  if (!p || !n) return { downgrade: false, unknown: true, reasons: [] }
  const prevWindow = positive(p.window)
  const nextWindow = positive(n.window)
  const prevRank = positive(p.rank)
  const nextRank = positive(n.rank)
  const known = prevWindow > 0 || prevRank > 0 || p.free === true || p.free === false
  if (!known) return { downgrade: false, unknown: true, reasons: [] }

  const context = positive(options.contextTokens)
  const headroom = Math.max(0, Number(options.headroomTokens) || 0)
  const tolerance = Math.min(0.9, Math.max(0, Number(options.windowDropTolerance ?? 0.15) || 0))
  const reasons = []
  if (nextWindow > 0 && context > 0 && nextWindow < context + headroom) reasons.push('window-tight')
  if (prevWindow > 0 && nextWindow > 0 && nextWindow < prevWindow * (1 - tolerance)) reasons.push('window-shrink')
  if (prevRank > 0 && nextRank > 0 && nextRank < prevRank) reasons.push('rank-drop')
  if (n.free === true && p.free === false) reasons.push('free-model')
  return { downgrade: reasons.length > 0, unknown: false, reasons }
}

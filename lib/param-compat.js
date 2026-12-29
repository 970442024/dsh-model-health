// 参数兼容（P0）：把上游明确报出的参数限制变成「同一模型重试时的请求配置」。
//
// 背景（2026-12-29 本机 72h 日志）：
//   - max_tokens 不能超过 65536 / field MaxTokens invalid, should be in [1, 65536]
//   - Temperature invalid, only 1 is allowed for this model
// 这类错误是请求形状问题，不是模型挂了。换模型会掩盖问题、还会消耗切换预算；
// 正确做法是记住该 route 的参数上限，在同模型重试时钳制 maxTokens / 去掉 temperature。

export const DEFAULT_MAX_TOKENS_CAP = 65536

// 参数错误文案：只匹配明确指向 max_tokens / temperature 限制的句子，避免吞掉普通 400。
export const PARAM_INVALID_TEXT =
  /(?:max[ _-]?tokens?|maxtokens)[^\n]{0,120}(?:invalid|exceed|不能超过|不得超过|must be\s*<=|should be in|limit|maximum|上限|范围)|temperature[^\n]{0,120}(?:invalid|only\s+1\s+is\s+allowed|must\s+be\s+1|仅允许\s*1|只允许\s*1|只能是\s*1)/i

// 内容审核/安全拒绝：同一段内容继续补发通常只会再次被拒，不能当可恢复故障无限续写。
export const CONTENT_REJECTED_TEXT =
  /inappropriate input\/output rejected|rejected for security reasons|content[ _-]?(?:policy|filter|moderation)|safety (?:filter|policy)|内容审核|违规内容|敏感内容/i

// 模型切换时的压缩失败：它描述的是目标模型装不下当前历史，不能简单等价于 CONTEXT_WINDOW_EXCEEDED。
export const COMPACTION_FAILED_TEXT =
  /MODEL_SWITCH_COMPACTION_FAILED|context compaction failed|summary is not smaller than the shadowed content/i

const MAX_TOKEN_PATTERNS = [
  // max_tokens 不能超过 65536 / max_tokens must be <= 65536 / max_tokens at most 65536
  /max[ _-]?tokens?[^\d]{0,80}(?:不能超过|不得超过|must be\s*(?:<=|less than or equal to)|should be\s*<=|<=|≤|at most|maximum(?: is)?|limit(?: is)?)\s*(\d{2,9})/i,
  // field MaxTokens invalid, should be in [1, 65536] / [1,65536]
  /max[ _-]?tokens?[^\d]{0,80}\[\s*\d+\s*[,，]\s*(\d{2,9})\s*\]/i,
  // MaxTokens must be in [1, 65536]
  /max[ _-]?tokens?[^\d]{0,80}(?:must|should)\s+be\s+(?:in|within)\s*\[?\s*\d+\s*[,，]\s*(\d{2,9})\s*\]?/i,
  // 最大值 / 上限 65536
  /max[ _-]?tokens?[^\d]{0,40}(?:最大值|上限|limit)[^\d]{0,20}(\d{2,9})/i,
]

const TEMPERATURE_ONLY_ONE =
  /temperature[^\n]{0,120}(?:only\s+1\s+is\s+allowed|only\s+1\b|must\s+be\s+1\b|仅允许\s*1|只允许\s*1|只能是\s*1|only allows?\s*1)/i

function positiveCap(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  const cap = Math.floor(n)
  // 只过滤非正数/明显不合理的数字；具体上限由上下文正则保证（如 [1, N]）。
  if (cap < 1 || cap > 10_000_000) return undefined
  return cap
}

/** 从错误文案中解析参数限制；解析不到返回 undefined。 */
export function parseParamOverride(text) {
  const value = String(text ?? '')
  if (!value) return undefined
  let maxTokensCap
  for (const pattern of MAX_TOKEN_PATTERNS) {
    const match = value.match(pattern)
    if (!match) continue
    maxTokensCap = positiveCap(match[1])
    if (maxTokensCap !== undefined) break
  }
  // 文案明确是 max_tokens 参数错误、但没带数字：使用已知的保守上限，避免继续发 128000 默认值。
  if (maxTokensCap === undefined && /max[ _-]?tokens?|maxtokens/i.test(value) && PARAM_INVALID_TEXT.test(value)) {
    maxTokensCap = DEFAULT_MAX_TOKENS_CAP
  }
  const dropTemperature = TEMPERATURE_ONLY_ONE.test(value)
  if (maxTokensCap === undefined && !dropTemperature) return undefined
  return {
    ...(maxTokensCap === undefined ? {} : { maxTokensCap }),
    ...(dropTemperature ? { dropTemperature: true } : {}),
  }
}

export function isParamErrorText(text) {
  const value = String(text ?? '')
  if (!value) return false
  return PARAM_INVALID_TEXT.test(value) || parseParamOverride(value) !== undefined
}

export function isContentRejectedText(text) {
  return CONTENT_REJECTED_TEXT.test(String(text ?? ''))
}

export function isCompactionFailedText(text) {
  return COMPACTION_FAILED_TEXT.test(String(text ?? ''))
}

/** 合并两份覆盖：maxTokensCap 取更小值（更安全），dropTemperature 取或。 */
export function mergeParamOverride(left, right) {
  const caps = [left?.maxTokensCap, right?.maxTokensCap]
    .map((value) => positiveCap(value))
    .filter((value) => value !== undefined)
  const maxTokensCap = caps.length > 0 ? Math.min(...caps) : undefined
  const dropTemperature = left?.dropTemperature === true || right?.dropTemperature === true
  if (maxTokensCap === undefined && !dropTemperature) return undefined
  return {
    ...(maxTokensCap === undefined ? {} : { maxTokensCap }),
    ...(dropTemperature ? { dropTemperature: true } : {}),
  }
}

/**
 * 把覆盖应用到请求配置上。
 * 关键点：当 maxTokens 缺省时也要显式写出上限 —— 否则适配器会物化自己的默认值（如 128000），
 * 下一次 requestProposal 又会把 adapterDefaults 剥掉，导致参数错误反复出现。
 */
export function applyParamOverride(config, override) {
  if (!config || typeof config !== 'object' || !override) return config
  let next = config
  const cap = positiveCap(override.maxTokensCap)
  if (cap !== undefined) {
    const current = Number(next.maxTokens)
    const target = Number.isFinite(current) && current > 0 ? Math.min(Math.floor(current), cap) : cap
    if (next.maxTokens !== target) next = { ...next, maxTokens: target }
  }
  if (override.dropTemperature === true && Object.prototype.hasOwnProperty.call(next, 'temperature')) {
    next = { ...next }
    delete next.temperature
  }
  return next
}

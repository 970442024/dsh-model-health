/**
 * Local patch policy: one availability decision for every dispatch surface.
 * Pure functions only. Membership, local switches, raw health and runtime
 * cooldowns remain separate facts; none of them deletes a retained member.
 */
import {
  autoDisableMembers,
  autoEnableMembers,
  isMemberDisabled,
  splitPoolKey,
  SESSION_POOL,
} from './pools.js'

export const POLICY_VERSION = '0.3.4-local.1'

// ---------------------------------------------------------------------------
// Failure classification. This is the single implementation used by probes,
// the deep gate and the runtime-failure reducer. A timeout or a broken channel
// is "could not decide", never evidence that the model itself is unusable.
// ---------------------------------------------------------------------------
const DEFINITIVE = [
  /invalid_request_error/i,
  /supported api model names/i,
  /model[^a-z]{0,3}not[^a-z]{0,3}found/i,
  /does not exist/i,
  /unknown model/i,
  /no such model/i,
  /unsupported model/i,
]
const TRANSIENT = [
  /\b429\b/, /rate.?limit/i, /soft_rate/i, /quota/i, /too many requests/i,
  /额度/i, /限流/, /操作过于频繁/i, /请稍后重试/i, /正在处理中/i,
]
const INFRA_ERROR =
  /cannot get required service|inactive context|context (?:is )?inactive|(?:fiber|plugin|context) (?:is )?disposed|disposed context/i
const CHANNEL_FAILURE =
  /connection error|fetch failed|network ?error|socket hang up|other side closed|premature close|terminated|econnreset|econnrefused|econnaborted|etimedout|eai_again|enotfound|und_err|operation was aborted/i
export const TIMEOUT_TEXT = /超过\s*\d+\s*(?:ms|毫秒|秒)|timed? ?out|timeout|aborted due to timeout|没有响应/i

export function isInfraError(message) {
  return INFRA_ERROR.test(String(message ?? ''))
}
export function isChannelFailure(message) {
  return CHANNEL_FAILURE.test(String(message ?? ''))
}
export function isTimeoutText(message) {
  return TIMEOUT_TEXT.test(String(message ?? ''))
}

/** Map a probe/runtime error text to a raw health state. */
export function classify(message) {
  const text = String(message ?? '')
  if (isInfraError(text)) return 'unknown'
  if (isChannelFailure(text)) return 'unknown'
  if (DEFINITIVE.some((re) => re.test(text))) return 'invalid'
  if (TRANSIENT.some((re) => re.test(text))) return 'throttled'
  return 'error'
}

const CONFIRMED_FAILURE = new Set(['error', 'invalid'])

export function isConfirmedFailure(state) {
  return CONFIRMED_FAILURE.has(state)
}

/** Whether a named preference pool restricts this key. Default is virtual. */
export function poolAllows(pool, key, name) {
  if (!name || name === SESSION_POOL || !pool) return true
  if (pool.models.length === 0 && pool.restrictWhenEmpty !== true) return true
  return pool.models.includes(key)
}

/**
 * Evaluate dispatch availability. Every prerequisite is explicit: missing or
 * non-boolean facts fail closed. `skipLocal` is only for verifying a candidate
 * before an explicit resume; it never bypasses a gate for dispatch.
 */
export function dispatchDecision(input = {}) {
  const health = input.health
  const rawState = typeof health?.state === 'string' ? health.state : 'unknown'
  const reasonText = String(health?.message ?? '').slice(0, 160)
  const fail = (reason, message) => ({
    usable: false, available: false, reason, disabledMessage: message, rawState,
    globalDisabledBy: input.globalDisabled === true ? (input.globalDisabledBy === 'manual' ? 'manual' : 'auto') : '',
  })

  // A provider's registration metadata is not proof that it is enabled. Only
  // an explicit, known host fact may open this gate.
  if (input.providerKnown !== true || typeof input.providerPresent !== 'boolean' || typeof input.providerDisabled !== 'boolean') {
    return fail('provider-unknown', '无法确认提供方当前是否启用')
  }
  if (!input.providerPresent) return fail('provider-missing', '提供方当前不在 DSH 中')
  if (input.providerDisabled) return fail('provider-disabled', '提供方已停用')
  if (typeof input.globalDisabled !== 'boolean') return fail('gate-unknown', '无法确认全局开关状态')
  const globalBy = input.globalDisabled ? (input.globalDisabledBy === 'manual' ? 'manual' : input.globalDisabledBy === 'auto' ? 'auto' : '') : ''
  if (input.globalDisabled) {
    if (!globalBy) return fail('gate-unknown', '全局开关来源不明')
    return fail('disabled-global', globalBy === 'manual' ? '已手动关闭全局开关' : '已被健康检测关闭全局开关')
  }
  if (!health) return fail('unprobed', '尚无实测记录')
  if (rawState !== 'ok') {
    if (rawState === 'throttled') return fail('throttled', '暂时限流或额度不足：' + (reasonText || '等待恢复'))
    if (rawState === 'timeout') return fail('timeout', '实测超时：' + (reasonText || '等待重试'))
    if (rawState === 'unknown') return fail('unknown', '探测未得到有效结论：' + (reasonText || '基础设施或通道问题'))
    if (isConfirmedFailure(rawState)) return fail(rawState === 'invalid' ? 'invalid' : 'error', '实测失败：' + (reasonText || rawState))
    return fail('not-ok', '尚无可用实测结论')
  }
  if (input.fresh !== true) return fail('unverified', '实测记录已过期或尚未完成，需重新实测')
  if (input.catalogFresh !== true) return fail('catalog-unknown', '当前模型目录尚未验证')
  if (input.inCatalog !== true) return fail('offline', '不在当前有效目录中')
  if (typeof input.deepBlocked !== 'boolean') return fail('deep-unknown', '无法确认深度实测状态')
  if (input.deepBlocked) return fail('deep', '长请求实测失败：' + (String(input.deepMessage ?? '').slice(0, 120) || '深度探测未通过'))
  if (!input.skipLocal) {
    if (typeof input.inPool !== 'boolean') return fail('pool-unknown', '无法确认模型池成员关系')
    if (!input.inPool) return fail('not-in-pool', '不属于此池')
    if (typeof input.localDisabled !== 'boolean') return fail('gate-unknown', '无法确认池内开关状态')
    if (input.localDisabled) {
      if (input.localDisabledBy === 'manual') return fail('paused-manual', '已在此池手动暂停' + (input.localReason ? '：' + input.localReason : ''))
      if (input.localDisabledBy === 'auto') return fail('paused-auto', '因此前的失败已自动暂停' + (input.localReason ? '：' + input.localReason : '') + '；重试成功后自动恢复')
      return fail('gate-unknown', '池内开关来源不明')
    }
  }
  return { usable: true, available: true, reason: '', disabledMessage: '', rawState, globalDisabledBy: globalBy }
}

const CLOCK_SKEW_MS = 5 * 60 * 1000
const HEALTH_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Reduce only pools which retain this member, using one fresh observation.
 * Manual pauses are never overwritten. A confirmed failure pauses automatic
 * members in place; transient, timeout, unknown and absent results do nothing.
 * enableIf is evaluated by the host with local switches ignored. A successful
 * probe is not enough to clear an automatic pause when another hard gate fails.
 */
export function reduceMembership(table, key, health, options = {}) {
  const now = Number(options.now) || Date.now()
  const state = health?.state
  const result = { paused: [], resumed: [], unchanged: [], failed: [], transient: [], manual: [] }
  const parts = splitPoolKey(key)
  if (!parts || !table || typeof table !== 'object') return result
  const checkedAt = Number(health?.checkedAt) || 0
  const ttl = Number(options.healthTtlMs) > 0 ? Number(options.healthTtlMs) : HEALTH_TTL_MS
  const fresh = checkedAt > 0 && checkedAt <= now + CLOCK_SKEW_MS && now - checkedAt <= ttl
  const pause = fresh && isConfirmedFailure(state)
  let resume = fresh && state === 'ok'
  if (resume && typeof options.enableIf === 'function') {
    try {
      resume = options.enableIf(key) === true
    } catch (error) {
      result.failed.push({ key, error: String(error?.message ?? error) })
      return result
    }
  }
  if (!pause && !resume) {
    if (state === 'ok' || state === 'throttled' || state === 'timeout' || state === 'unknown') result.transient.push(key)
    return result
  }
  const reason = String(options.reason || (state === 'invalid' ? '实测模型无效' : '实测失败')).slice(0, 80)
  for (const pool of Object.values(table)) {
    if (!pool || !Array.isArray(pool.models) || !pool.models.includes(key)) continue
    const entry = pool.memberStates?.[key]
    if (pause) {
      if (entry?.disabled === true && (entry.by === 'manual' || entry.manual === true)) {
        result.manual.push({ pool: pool.name, key })
        continue
      }
      const before = entry?.disabled === true && entry.by === 'auto' ? `${entry.autoReason ?? entry.reason ?? ''}\0${entry.autoAt ?? entry.at ?? ''}` : ''
      const changed = autoDisableMembers(pool, [key], reason, now)
      if (changed.length > 0) {
        const after = `${pool.memberStates[key].autoReason ?? pool.memberStates[key].reason ?? ''}\0${pool.memberStates[key].autoAt ?? pool.memberStates[key].at ?? ''}`
        if (before && before !== after) result.unchanged.push({ pool: pool.name, key, reasonUpdated: true })
        else result.paused.push({ pool: pool.name, key })
      } else if (isMemberDisabled(pool, key)) result.unchanged.push({ pool: pool.name, key })
    } else {
      const wasAuto = entry?.disabled === true && entry.by === 'auto'
      const enabled = autoEnableMembers(pool, [key], now)
      if (enabled.length > 0) result.resumed.push({ pool: pool.name, key })
      else if (wasAuto) result.unchanged.push({ pool: pool.name, key })
    }
  }
  return result
}

/** Stable list of dispatchable keys for change notifications and tests. */
export function snapshotAvailability(rows) {
  return (Array.isArray(rows) ? rows : []).filter((row) => row?.usable === true).map((row) => row.key).sort()
}

/**
 * Strength / quality ranking for models — pure functions, no DSH imports.
 *
 * Why this exists
 * ---------------
 * "Which model is stronger" cannot be answered reliably by latency: a fast model
 * may be a 3B flash variant, and a slow one may be the flagship. Jumping between
 * a flagship and a nano model on every failure wrecks answer quality, tool-calling
 * reliability and KV-cache prefixes. So we derive a deterministic tier from
 * local, offline evidence only:
 *
 *   1. explicit user override        (highest priority, always wins)
 *   2. catalog metadata              (context window, max output, modalities, price)
 *   3. model id / display-name hints (pro / max / opus / mini / flash …)
 *   4. measured latency              (tie-breaker only, never a tier signal)
 *
 * No network, no LLM calls, no provider-specific hardcoding. Anything that must be
 * provider-specific is passed in through `options.providers[providerId]`.
 *
 * Stability contract
 * ------------------
 * Same inputs => same output. Scores are clamped to 0..400 and tiers are derived
 * from fixed thresholds, so a ranking can be compared across processes and stored.
 */

/** Ordered from weakest to strongest. `rank` is what callers should compare. */
export const TIERS = Object.freeze([
  Object.freeze({ id: 'unknown', rank: 0, min: -Infinity, label: { zh: '未知', en: 'unknown' } }),
  Object.freeze({ id: 'weak', rank: 1, min: 0, label: { zh: '弱', en: 'weak' } }),
  Object.freeze({ id: 'light', rank: 2, min: 40, label: { zh: '轻量', en: 'light' } }),
  Object.freeze({ id: 'standard', rank: 3, min: 80, label: { zh: '标准', en: 'standard' } }),
  Object.freeze({ id: 'good', rank: 4, min: 120, label: { zh: '强', en: 'good' } }),
  Object.freeze({ id: 'strong', rank: 5, min: 160, label: { zh: '最强', en: 'strong' } }),
])

export const TIER_IDS = Object.freeze(TIERS.map((t) => t.id))
const TIER_BY_ID = new Map(TIERS.map((t) => [t.id, t]))

/** Base score of a model we know nothing about: "standard". */
export const BASE_SCORE = 80
export const MAX_SCORE = 400

/** Flagship-ish tokens. Each pattern contributes once, caps keep this bounded. */
const STRONG_PATTERNS = Object.freeze([
  [/\b(opus|sonnet)\b/i, 55, 'name:opus/sonnet'],
  [/\b(gpt-?5|gpt-?4\.?5|gpt-?4o)\b/i, 50, 'name:gpt-4o/5'],
  [/\b(o[3-9])(?:[-_.]|$)/i, 45, 'name:o-series'],
  [/\b(reasoner|reasoning|thinking|r1)\b/i, 35, 'name:reasoning'],
  [/\b(pro|max|ultra|premier|heavy|large)\b/i, 30, 'name:pro/max'],
  [/\b(70b|72b|235b|405b|671b)\b/i, 30, 'name:large-params'],
  [/\b(kimi-k2|deepseek-v[3-9]|qwen[3-9]?-max|glm-4\.[5-9]|grok-4)\b/i, 25, 'name:flagship-family'],
])

/** Small / cheap / free tokens. */
const WEAK_PATTERNS = Object.freeze([
  [/\b(nano|tiny|micro)\b/i, -45, 'name:nano/tiny'],
  [/\b(mini)\b/i, -40, 'name:mini'],
  [/\b(lite|flash|fast|speed|turbo)\b/i, -30, 'name:lite/flash'],
  [/\b(small|lightweight|light|air|edge|mobile)\b/i, -30, 'name:small'],
  [/\b(free|trial|preview|experimental)\b/i, -25, 'name:free/trial'],
  [/\b(1\.?5b|2b|3b|4b|7b|8b|9b|12b|14b)\b/i, -35, 'name:small-params'],
])

const FREE_HINT = /\b(free|trial)\b|:free\b/i

function normNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

/** Prices may legitimately be 0 (free tier) — keep 0, reject negatives / NaN. */
function normPrice(value) {
  if (value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function normPath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase()
}

function priceOf(input) {
  const raw = input?.pricing ?? input?.price ?? input?.cost
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
  const candidates = [
    raw.input,
    raw.prompt,
    raw.inputPerMillion,
    raw.promptPerMillion,
    raw.input_cost_per_1m,
    raw.inputCostPer1M,
  ]
  for (const candidate of candidates) {
    const n = normPrice(candidate)
    if (n !== undefined) return n
  }
  return undefined
}

function contextWindowOf(input) {
  return (
    normNumber(input?.contextWindow) ??
    normNumber(input?.context?.contextWindow) ??
    normNumber(input?.maxContextTokens) ??
    normNumber(input?.context_length) ??
    normNumber(input?.contextLength)
  )
}

function maxOutputOf(input) {
  return (
    normNumber(input?.maxTokens) ??
    normNumber(input?.maxOutputTokens) ??
    normNumber(input?.max_output_tokens) ??
    normNumber(input?.output?.maxTokens)
  )
}

function reasoningOf(input) {
  if (input?.reasoning === true) return true
  if (input?.supportsReasoning === true) return true
  if (input?.capabilities?.reasoning === true) return true
  if (Array.isArray(input?.reasoning?.efforts) && input.reasoning.efforts.length > 0) return true
  if (Array.isArray(input?.capabilities) && input.capabilities.includes('reasoning')) return true
  return false
}

function visionOf(input) {
  const list = input?.inputModalities ?? input?.modalities?.input
  if (Array.isArray(list)) return list.includes('image')
  if (input?.capabilities?.vision === true) return true
  return false
}

function freeOf(input, providerId, key, options) {
  const provider = options?.providers?.[providerId]
  if (provider?.free === true) return true
  if (provider?.tierMax && TIER_BY_ID.get(String(provider.tierMax).toLowerCase())?.rank <= 2) return true
  if (FREE_HINT.test(String(input?.name ?? '')) || FREE_HINT.test(String(input?.id ?? ''))) return true
  if (/:free$/i.test(String(key ?? ''))) return true
  const providerIdText = String(providerId ?? '')
  if (options?.freeProviderPattern) {
    try {
      if (new RegExp(options.freeProviderPattern, 'i').test(providerIdText)) return true
    } catch {
      // invalid user regex: ignore instead of breaking ranking
    }
  }
  const price = priceOf(input)
  return price !== undefined && price === 0
}

/** Resolve a tier id (or numeric rank) to the canonical tier object. */
export function tierById(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    let best = TIERS[0]
    for (const tier of TIERS) if (tier.rank <= value) best = tier
    return best
  }
  const key = String(value ?? '').trim().toLowerCase()
  return TIER_BY_ID.get(key) ?? null
}

/** Score -> tier. Unknown score yields the `unknown` tier. */
export function tierOfScore(score) {
  if (!Number.isFinite(score)) return TIERS[0]
  let best = TIERS[1]
  for (const tier of TIERS) {
    if (tier.rank > 0 && score >= tier.min) best = tier
  }
  return best
}

/**
 * Score one model.
 *
 * @param {object} input  { id, name, contextWindow, maxTokens, pricing, reasoning, inputModalities, capabilities }
 * @param {object} [options]
 * @param {string} [options.providerId]
 * @param {object} [options.providers]  per-provider overrides, e.g. { foo: { free: true, tierMax: 'good' } }
 * @param {string} [options.freeProviderPattern] regex source matching *free* provider ids
 * @param {boolean} [options.freeNeverStrong=true] cap free models at `light`
 * @param {object} [options.overrides]   { [key]: { tier, score, exclude } }
 * @param {string} [options.key]         "provider/model"; defaults to providerId + '/' + input.id
 * @param {number} [options.latencyMs]   tie-breaker only
 */
export function scoreModel(input = {}, options = {}) {
  const providerId = String(options.providerId ?? input.provider ?? '')
  const modelId = String(input.id ?? input.model ?? '')
  const key = String(options.key ?? (providerId ? `${providerId}/${modelId}` : modelId))
  const name = String(input.name ?? modelId)
  const reasons = []
  const overrides = options.overrides ?? {}
  const freeNeverStrong = options.freeNeverStrong !== false

  const override = overrides[key] ?? {}
  const excluded = override.exclude === true
  if (excluded) reasons.push('override:excluded')

  // Explicit tier / score override wins outright.
  const overrideTier = override.tier !== undefined ? tierById(override.tier) : null
  const overrideScore = normNumber(override.score)

  let score = BASE_SCORE
  const haystack = `${modelId} ${name}`

  for (const [re, weight, why] of STRONG_PATTERNS) {
    if (re.test(haystack)) {
      score += weight
      reasons.push(why)
    }
  }
  for (const [re, weight, why] of WEAK_PATTERNS) {
    if (re.test(haystack)) {
      score += weight
      reasons.push(why)
    }
  }

  const window = contextWindowOf(input)
  if (window !== undefined) {
    if (window >= 1_000_000) {
      score += 35
      reasons.push('context:1M+')
    } else if (window >= 200_000) {
      score += 20
      reasons.push('context:200k+')
    } else if (window >= 100_000) {
      score += 10
      reasons.push('context:100k+')
    } else if (window < 8_000) {
      score -= 35
      reasons.push('context:<8k')
    } else if (window < 32_000) {
      score -= 20
      reasons.push('context:<32k')
    }
  }

  const maxOut = maxOutputOf(input)
  if (maxOut !== undefined && maxOut >= 32_000) {
    score += 10
    reasons.push('output:32k+')
  }

  if (reasoningOf(input)) {
    score += 20
    reasons.push('capability:reasoning')
  }
  if (visionOf(input)) {
    score += 5
    reasons.push('capability:vision')
  }

  const price = priceOf(input)
  if (price !== undefined) {
    if (price === 0) {
      score -= 30
      reasons.push('price:free')
    } else if (price >= 5) {
      score += 30
      reasons.push('price:premium')
    } else if (price >= 1) {
      score += 10
      reasons.push('price:standard')
    } else if (price < 0.2) {
      score -= 10
      reasons.push('price:cheap')
    }
  }

  // Latency must never move a model across a tier; cap the contribution small.
  // It is applied to the *score* after the tier has been derived, otherwise a
  // model sitting just above a threshold could be demoted by a slow probe and
  // the tier would silently encode "this upstream was busy at 03:00".
  const latency = normNumber(options.latencyMs)
  const latencyPenalty = latency !== undefined ? Math.min(12, latency / 400) : 0

  const free = freeOf(input, providerId, key, options)
  if (free) reasons.push('model:free')

  score = Math.max(0, Math.min(MAX_SCORE, Math.round(score)))
  const tierScore = score
  score = Math.max(0, Math.min(MAX_SCORE, Math.round(score - latencyPenalty)))

  let tier = tierOfScore(tierScore)
  if (overrideScore !== undefined) {
    score = Math.max(0, Math.min(MAX_SCORE, Math.round(overrideScore)))
    tier = tierOfScore(score)
    reasons.push('override:score')
  }
  if (overrideTier) {
    tier = overrideTier
    reasons.push('override:tier')
  }

  const providerRule = options.providers?.[providerId]
  const capTier = providerRule?.tierMax !== undefined ? tierById(providerRule.tierMax) : null
  if (capTier && tier.rank > capTier.rank) {
    tier = capTier
    reasons.push('provider:tierMax')
  }
  if (free && freeNeverStrong && tier.rank > 2) {
    tier = TIER_BY_ID.get('light')
    reasons.push('free:capped')
  }

  return {
    key,
    providerId,
    modelId,
    name,
    score,
    tier: tier.id,
    rank: tier.rank,
    free,
    excluded,
    latencyMs: latency ?? null,
    contextWindow: window ?? null,
    maxTokens: maxOut ?? null,
    reasons,
  }
}

/**
 * Rank a list of models. Deterministic: score desc, then latency asc, then key.
 * `excluded` entries are kept at the end with `rank: 0` so callers can explain them.
 */
export function rankModels(entries = [], options = {}) {
  const rows = []
  for (const entry of entries) {
    if (!entry) continue
    const providerId = String(entry.provider ?? entry.providerId ?? options.providerId ?? '')
    const id = String(entry.id ?? entry.model ?? '')
    if (!id) continue
    rows.push(
      scoreModel(
        { ...entry, id },
        {
          ...options,
          providerId,
          key: providerId ? `${providerId}/${id}` : id,
          latencyMs: entry.latencyMs ?? options.latency?.(providerId, id),
        },
      ),
    )
  }
  rows.sort((a, b) => {
    if (a.excluded !== b.excluded) return a.excluded ? 1 : -1
    if (b.rank !== a.rank) return b.rank - a.rank
    if (b.score !== a.score) return b.score - a.score
    const la = a.latencyMs ?? Number.MAX_SAFE_INTEGER
    const lb = b.latencyMs ?? Number.MAX_SAFE_INTEGER
    if (la !== lb) return la - lb
    return a.key.localeCompare(b.key)
  })
  return rows
}

/** Same strength band => ±1 tier. Used to avoid flagship<->nano jumping. */
export function sameBand(a, b) {
  const ra = typeof a === 'number' ? a : a?.rank
  const rb = typeof b === 'number' ? b : b?.rank
  if (!Number.isFinite(ra) || !Number.isFinite(rb)) return false
  if (ra === 0 || rb === 0) return false
  return Math.abs(ra - rb) <= 1
}

/**
 * Filter candidates to the current model's strength band.
 * Returns `{ rows, fallback }`; fallback=true means no band peer existed and the
 * original list is returned unchanged (availability beats purity).
 */
export function preferSameBand(rows = [], currentRank, options = {}) {
  if (options.enabled === false) return { rows, fallback: false }
  if (!Number.isFinite(currentRank) || currentRank <= 0) return { rows, fallback: false }
  const banded = rows.filter((row) => sameBand(row.rank, currentRank))
  if (banded.length === 0) return { rows, fallback: true }
  return { rows: banded, fallback: false }
}

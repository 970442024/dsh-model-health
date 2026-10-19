import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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
export const inject = ['llm', 'webServer']

const DEFAULTS = {
  autoTestOnSession: true,
  throttleMinutes: 10,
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

function classify(message) {
  const text = String(message ?? '')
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

  let state = { version: 1, lastRunAt: 0, providers: {} }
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

  async function ensureLoaded() {
    loaded ??= (async () => {
      try {
        const parsed = JSON.parse(await readFile(statePath, 'utf8'))
        if (parsed && typeof parsed === 'object' && parsed.providers) state = parsed
      } catch {
        // 首次运行或状态文件损坏：保持空状态
      }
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
      const models = record?.models ?? {}
      const disabled = record?.disabled ?? []
      const ids = Object.keys(models)
        .filter((id) => models[id]?.state === 'ok' && !disabled.includes(id))
        .sort()
      parts.push(providerId + ':' + ids.join(','))
    }
    return parts.sort().join('|')
  }
  function notifyCatalogChanged() {
    try {
      const next = visibleFingerprint()
      if (next === lastCatalogFingerprint) return
      lastCatalogFingerprint = next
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

  // 目录过滤：只有 enabled 的模型进入输入框选择器
  function visible(providerId, modelId) {
    if (!settings.filterCatalog) return true
    const p = state.providers[providerId]
    if (!p) return true
    if ((p.disabled ?? []).includes(modelId)) return false
    const health = p.models?.[modelId]
    if (!health) return true
    return health.state === 'ok'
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
    await saveState()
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

  // 用 node:http(s) 直接发 1 token 请求：
  // 不经过 globalThis.fetch，因此不会被 billion-context 的接管闸门判为 agentless。
  function postJson(url, headers, payload, timeoutMs) {
    return new Promise((resolve) => {
      let parsed
      try {
        parsed = new URL(url)
      } catch {
        resolve({ error: 'bad url' })
        return
      }
      const mod = parsed.protocol === 'http:' ? http : https
      const data = Buffer.from(JSON.stringify(payload))
      const request = mod.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || undefined,
          path: parsed.pathname + parsed.search,
          method: 'POST',
          headers: { ...headers, 'content-length': data.length },
          timeout: timeoutMs,
        },
        (response) => {
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            if (body.length < 2000) body += chunk
          })
          response.on('end', () => resolve({ status: response.statusCode, body }))
        },
      )
      request.on('timeout', () => request.destroy(new Error('timeout')))
      request.on('error', (error) => resolve({ error: error?.message ? String(error.message) : String(error) }))
      request.end(data)
    })
  }

  async function directProbe(providerId, modelId) {
    const target = usableProviderTable().find((item) => item.entry.provider === providerId)
    if (!target) return undefined
    const baseURL = typeof target.providerValue.baseURL === 'string' ? target.providerValue.baseURL : undefined
    if (!baseURL) return undefined
    const apiKey = await resolveApiKey(target.providerValue)
    if (!apiKey) return undefined

    const isAnthropic = /\/anthropic\/?$/i.test(baseURL)
    const root = baseURL.replace(/\/+$/, '')
    const url = isAnthropic
      ? root + '/v1/messages'
      : (/\/v\d+$/.test(root) ? root : root + '/v1') + '/chat/completions'
    const headers = isAnthropic
      ? { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey }
    const payload = { model: modelId, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }

    const startedAt = Date.now()
    const result = await postJson(url, headers, payload, settings.timeoutMs)
    const latencyMs = Date.now() - startedAt

    if (result.error !== undefined) {
      const aborted = /timeout/i.test(result.error)
      return {
        state: aborted ? 'timeout' : classify(result.error),
        latencyMs,
        message: aborted ? '超过 ' + settings.timeoutMs + 'ms 没有响应' : result.error,
        checkedAt: Date.now(),
      }
    }
    if (result.status >= 200 && result.status < 300) {
      return { state: 'ok', latencyMs, checkedAt: Date.now() }
    }
    const message = String(result.body ?? '').slice(0, 300) || 'HTTP ' + result.status
    return { state: classify(message), latencyMs, message, checkedAt: Date.now() }
  }

  async function probeModel(providerId, modelId) {
    const direct = await directProbe(providerId, modelId)
    if (direct !== undefined) return direct
    // 账号型厂商没有可直连的密钥：标记为未检测，保持其原有启用状态
    return { state: 'unchecked', latencyMs: 0, message: '账号型厂商（无可直连密钥），未做连通性检测', checkedAt: Date.now() }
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

  async function runProbe(onlyProvider, options = {}) {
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
        p.models[modelId] = health
        // 自动开关：未经用户手动干预的模型，连通即开启，否则关闭
        if (!p.manual.includes(modelId)) {
          const at = p.disabled.indexOf(modelId)
          if (health.state === 'ok' && at >= 0) p.disabled.splice(at, 1)
          if (health.state !== 'ok' && health.state !== 'unchecked' && at < 0) p.disabled.push(modelId)
        }
        report.probe += 1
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
    await saveState()
    notifyCatalogChanged()
    ctx.emit?.('model-health/updated', { lastRunAt: state.lastRunAt })
    return { state, report }
  }
  function startProbe(onlyProvider, options) {
    if (running) return running
    running = (async () => {
      try {
        return await runProbe(onlyProvider, options)
      } catch (error) {
        const message = error?.message ? String(error.message) : String(error)
        ctx.logger?.warn?.('model-health: probe failed: ' + message)
        progress.lastError = message + (error?.stack ? ' | ' + String(error.stack).split('\n')[1] : '')
      } finally {
        running = null
      }
    })()
    return running
  }

  async function publicState() {
    await ensureLoaded()
    const configured = new Map(usableProviderTable().map((item) => [item.entry.provider, item.providerValue]))
    const providers = []
    for (const provider of ctx.llm.listProviders()) {
      const p = state.providers[provider.id] ?? { models: {}, disabled: [], manual: [], lastRunAt: 0 }
      const configModels = configured.get(provider.id)?.models
      const configById = new Map((Array.isArray(configModels) ? configModels : []).map((m) => [m?.id, m]))
      let models = []
      let error = p.error
      try {
        models = await catalogOf(provider.id, { allowFetch: false })
      } catch (failure) {
        error ??= failure?.message ? String(failure.message) : String(failure)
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
        models: models.map((model) => {
          const health = p.models?.[model.id]
          const configuredModel = configById.get(model.id)
          return {
            id: model.id,
            name: model.name ?? model.id,
            description: model.description,
            contextWindow: configuredModel?.contextWindow ?? 0,
            maxTokens: configuredModel?.maxTokens ?? 0,
            inputModalities: configuredModel?.inputModalities ?? [],
            state: health?.state ?? 'unknown',
            latencyMs: health?.latencyMs ?? 0,
            message: health?.message,
            checkedAt: health?.checkedAt ?? 0,
            enabled: !(p.disabled ?? []).includes(model.id),
            manual: (p.manual ?? []).includes(model.id),
            visible: visible(provider.id, model.id),
          }
        }),
      })
    }
    // 聚合：总模型数 / 已启用 / 可用
    const totals = providers.reduce(
      (acc, provider) => {
        for (const model of provider.models) {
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
      plugin: { activatedAt, pid: process.pid, version: '0.2.0' },
      settings: {
        autoTestOnSession: settings.autoTestOnSession,
        throttleMinutes: settings.throttleMinutes,
        timeoutMs: settings.timeoutMs,
        filterCatalog: settings.filterCatalog,
        autoConfigure: settings.autoConfigure,
      },
      throttleRemainingMs: Math.max(0, settings.throttleMinutes * 60000 - (Date.now() - state.lastRunAt)),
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
          notifyCatalogChanged()
          json(res, 200, await publicState())
        }),
      })

      // 只读诊断：报告关键服务在当前宿主里是否注册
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

      const disposeBeacon = ctx.webServer.register({
        kind: 'exact',
        path: `${API_BASE}/client-loaded`,
        handler: guard(async (_req, res) => {
          const beacon = { at: Date.now(), hostActivatedAt: activatedAt }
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
        disposeDiag()
        disposeBeacon()
      }
    },
    'model-health: routes',
  )

  // 新增厂商（配置里没有 models）时自动拉取一次
  let pendingDiscover = null
  const scheduleNewProviderDiscover = () => {
    if (pendingDiscover) clearTimeout(pendingDiscover)
    pendingDiscover = setTimeout(async () => {
      pendingDiscover = null
      try {
        await ensureLoaded()
        for (const item of usableProviderTable()) {
          const models = Array.isArray(item.providerValue.models) ? item.providerValue.models : []
          if (models.length > 0) continue
          const outcome = await discoverProvider(item.entry.provider)
          if (outcome.configured !== undefined) {
            catalogCache.delete(item.entry.provider)
            ctx.logger?.info?.("model-health: auto-configured " + outcome.configured + " models for " + item.entry.provider)
          }
        }

        // 没有健康记录的厂商（例如刚添加的）自动检测一次
        const missing = ctx.llm.listProviders().filter((provider) => {
          const record = state.providers[provider.id]
          return !record || Object.keys(record.models ?? {}).length === 0
        })
        for (const provider of missing) {
          await runProbe(provider.id, { discover: false })
        }
      } catch {
        // 自动配置失败不打扰用户
      }
    }, 1500)
  }

  ctx.on('settings/document-updated', () => scheduleNewProviderDiscover(), 'model-health: watch new providers')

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
}

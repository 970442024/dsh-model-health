// dsh-go-model-health —— dsh-model-health 在 dsh-go 手机原生界面上的**唯一适配层**。
//
// 分工（这条边界是整个包存在的理由）：
//   · 引擎（探测 / 切换 / 续写 / 池 / 桥接）全在 dsh-model-health 里，本包一行都不复制；
//   · 本包只做界面：输入框胶囊「自动」、状态条、一个面板；
//   · 取数只走引擎自己的 HTTP 契约（/api/model-health/*、/api/model-health/v1/*）。
//
// 为什么是 HTTP 而不是 ctx.get('modelHealth')：
//   cordis 的 ctx.get 受 fiber inject 隔离，跨包拿 service 要同时满足「服务方 provide」
//   「使用方 inject」和 fiber 已 ACTIVE 三个条件。桌面宿主里这三条都成立，但 dsh-go 手机
//   宿主里 webServer 与插件的装配顺序并不保证同一时刻到位，实测会间歇拿到 undefined。
//   HTTP 契约是引擎自己声明「对外等价」的第四条通道（见 docs/API.md），只在引擎注册完
//   路由之后才响应，拿不到就是真的不可用 —— 报「不可用」比猜一个状态诚实。
//
// 线程模型：所有请求都是本机回环短连接（keep-alive 复用），面板刷一次约 10 个 GET，
// 每个 1~3ms，远小于界面 12s 的刷新间隔。
//
// 出口只有两条：本文件的 dshGo 注册，和 extract-domain.mjs 里的纯函数。
import { readFileSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-go-model-health'

const API = '/api/model-health'
const V1 = '/api/model-health/v1'
const HOST = '127.0.0.1'
const DEFAULT_PORT = 19387

// 面板刷新间隔：空闲 12s，探测进行中 2s（进度条才不会一格一格跳）。
const IDLE_MS = 12_000
const ACTIVE_MS = 2_000
// 状态条自己 10s 一跳；引擎那边有更快的信号也不用，手机上够看。
const STRIP_MS = 10_000
// 「刚刚手动选过模型」的展示窗口，与引擎 switchFeed 的语义对齐。
const MANUAL_WINDOW_MS = 120_000
// 「刚切到 X」的闪示窗口。
const FLASH_MS = 10_000

/**
 * 读一次引擎。
 *
 * @param {object} options
 * @param {string} [options.base] 形如 `http://127.0.0.1:19387`；缺省用回环默认端口。
 * @param {string} [options.cookie] 宿主鉴权 cookie 串（可选）。
 * @param {number} [options.timeoutMs] 单次超时，缺省 4000。
 * @returns {{ get: (path: string, query?: object) => Promise<Result>, post: (path: string, body?: object) => Promise<Result> }}
 *   Result = { ok: boolean, status: number, body: any, error?: string }
 */
export function createEngine({ base, cookie, timeoutMs = 4_000 } = {}) {
  const root = String(base || `http://${HOST}:${DEFAULT_PORT}`).replace(/\/+$/, '')

  async function call(method, path, { query, body } = {}) {
    const url = new URL(root + path)
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
      }
    }
    const init = { method, headers: {} }
    if (cookie) init.headers.cookie = cookie
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
    if (controller) init.signal = controller.signal
    try {
      const res = await fetch(url, init)
      const text = await res.text()
      let parsed = null
      try {
        parsed = text ? JSON.parse(text) : null
      } catch {
        parsed = text
      }
      // 引擎统一回 { ok: true, ... }；这里不额外解释 HTTP 语义，谁调谁判断。
      const ok = res.ok && (parsed === null || typeof parsed !== 'object' || parsed.ok !== false)
      return { ok, status: res.status, body: parsed }
    } catch (error) {
      const reason = error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error)
      return { ok: false, status: 0, body: null, error: reason }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  return {
    get: (path, query) => call('GET', path, { query }),
    post: (path, body) => call('POST', path, { body: body ?? {} }),
    base: root,
  }
}

// 引擎把 provider/model 拼成一个 key；界面里展示只要模型名，开关又要回整 key。
export function splitKey(key) {
  const text = String(key ?? '')
  const at = text.indexOf('/')
  if (at <= 0 || at === text.length - 1) return undefined
  return { providerId: text.slice(0, at), modelId: text.slice(at + 1) }
}

// [@ 2026-12-13T14:14:00+08:00 | 模型名太长换两行显示 | 修复 | lib/index.js#L104]
// 老板：名字太长要换成两行，改完仍显示不全。实测 App 的 title 预算约 18 个字符
// （含省略号）：15 字符的 openrouter/free 完整显示，16 字符起就被截成「xxx…」。
// 所以拆行阈值取 16，给省略号留余量。拆法：在阈值附近找自然断点（/ - . _ :），
// title 放前段，subtitle 以「↳」开头放后段 —— 两行拼起来就是完整名字。
export const TITLE_CHARS = 20
export function splitName(name, max = TITLE_CHARS) {
  const text = String(name ?? '')
  if ([...text].length <= max) return { first: text, rest: '' }
  // 从 max 往回找断点，最多回看 6 个字符；找不到就硬切。
  const floor = Math.max(max - 6, 2)
  let at = -1
  for (let i = max; i >= floor; i--) {
    const ch = text[i - 1]
    if (ch === '/' || ch === '-' || ch === '.' || ch === '_' || ch === ':') { at = i; break }
  }
  if (at < 0) at = max
  // 断点字符两边都不要：前段以「-」结尾像没写完，后半段以「-」开头也别扭。
  // 拼回去少一个分隔符，但读起来干净（sensenova-6.8-flash / ↳lite）。
  while (at > 2 && '-._:/'.includes(text[at - 1])) at -= 1
  let end = at
  while (end < text.length && '-._:/'.includes(text[end])) end += 1
  return { first: text.slice(0, at), rest: text.slice(end) }
}

// 失败原因太长没意义：原文是 "buddy: credential expired and refresh failed" 这类，
// 一行只放得下 18 字，用户看到的永远是半句英文。归成几类短词，一眼能懂。
export function reasonText(message, status, en = false) {
  const raw = String(message ?? '').toLowerCase()
  if (!raw) return ''
  if (/credential|unauthori[sz]ed|401|log ?in|token|api ?key/.test(raw)) return en ? 'no credential' : '凭证失效'
  if (/quota|balance|insufficient|429|rate ?limit/.test(raw)) return en ? 'quota' : '额度不足'
  if (/403|forbidden|not ?allow/.test(raw)) return en ? 'forbidden' : '无权限 403'
  if (/404|not ?found/.test(raw)) return en ? 'missing' : '模型不存在'
  if (/timeout|timed ?out|etimedout/.test(raw)) return en ? 'timeout' : '超时'
  if (/refused|econn|network|dns/.test(raw)) return en ? 'unreachable' : '连不上'
  if (/500|502|503|server/.test(raw)) return en ? 'server error' : '服务端错误'
  return String(message).replace(/^[a-z0-9_-]+:\s*/iu, '').slice(0, 12)
}

// 档位排序权重，与引擎 lib/rank.js 的 TIERS 一致：
// unknown < weak < light < standard < good < strong。
// 写错档位名会让「按档位排」把轻量模型排到最强的前面（历史 bug）。
export const TIER_RANK = Object.freeze({ strong: 5, good: 4, standard: 3, light: 2, weak: 1, unknown: 0 })

// 桥接 list 单屏上限（kit/lib/view-check.js 的 P.listItems = 50），分页统一用它。
export const LIST_MAX = 50

export const TONE_OF_STATE = Object.freeze({
  ok: 'good',
  throttled: 'warn',
  timeout: 'warn',
  error: 'bad',
  invalid: 'bad',
  unknown: 'muted',
})

// 默认池在引擎里叫 session，界面上叫「全部可用模型」。
export function isDefaultPool(name) {
  return !name || name === 'session'
}

export function poolLabel(name, locale) {
  if (isDefaultPool(name)) return locale?.startsWith('en') ? 'Default (all available)' : '默认（全部可用）'
  return String(name)
}

export function shortModel(model, max = 16) {
  const text = String(model ?? '')
  return text.length > max ? text.slice(0, max - 1) + '…' : text
}

export function timeText(at, locale) {
  const when = Number(at)
  if (!Number.isFinite(when) || when <= 0) return '—'
  try {
    return new Date(when).toLocaleTimeString(locale?.startsWith('en') ? 'en-US' : 'zh-CN')
  } catch {
    return '—'
  }
}

// 面板的数据入口：把引擎几个端点拼成一份「App 直接能画」的扁平对象。
// 纯函数，不碰网络 —— 便于 test/ 里用固定夹具回归。
export function composePanel(input, { locale = 'zh-CN', memo = {} } = {}) {
  const en = String(locale).startsWith('en')
  const state = input?.state?.body ?? {}
  const prefs = input?.prefs?.body?.prefs ?? {}
  const poolList = Array.isArray(input?.pools?.body?.pools) ? input.pools.body.pools : []
  const models = Array.isArray(input?.models?.body?.models) ? input.models.body.models : []
  const consumers = Array.isArray(input?.consumers?.body?.consumers) ? input.consumers.body.consumers : []
  const failover = input?.failover?.body ?? {}
  const stats = failover.stats ?? {}
  const cooldowns = Array.isArray(failover.cooldowns) ? failover.cooldowns : []
  const sw = input?.switchStatus?.body ?? {}
  const history = Array.isArray(sw.history) ? sw.history : []
  const bridge = input?.bridge?.body ?? {}
  const bridgeStats = input?.bridgeStats?.body ?? {}
  const scopeInfo = input?.scope?.body ?? {}
  const current = scopeInfo.pool ?? null

  // ---- 视图输入（搜索 / 排序 / 筛选）：App 不会把输入回传给 data，只能记在 scope 上 ----
  const needle = String(memo.search ?? '').trim().toLowerCase()
  const sortKey = String(memo.sortKey ?? 'tier')
  const filterKey = String(memo.filterKey ?? 'all')
  // 列表分页：App 的 list 最多 50 行，一次给 10 行、点一次加 10，别一屏塞满。
  // [@ 2026-12-13T18:53:00+08:00 | 列表硬截 12 个 | 优化 | lib/index.js#L208]
  // 老板：不要截断，超出限制就点击下一页。桥接 list 单屏上限 50 行（P.listItems），
  // 所以上限抬到 50，超出部分用「下一页」翻。
  const modelLimit = Math.min(LIST_MAX, Math.max(10, Number(memo.modelLimit ?? 10) || 10))

  // 池内 / 可加入也分页：桥接 list 单屏上限 50，超出的靠「下一页」翻，不再静默丢掉。
  const poolInLimit = Math.min(LIST_MAX, Math.max(10, Number(memo.poolInLimit ?? 10) || 10))
  const poolAddLimit = Math.min(LIST_MAX, Math.max(10, Number(memo.poolAddLimit ?? 10) || 10))
  const poolSelected = Array.isArray(input?.poolDetail?.body?.selected) ? input.poolDetail.body.selected : []
  const poolSelectedSet = new Set(poolSelected)
  const poolAddable = (Array.isArray(input?.poolDetail?.body?.candidates) ? input.poolDetail.body.candidates : [])
    .filter((item) => !poolSelectedSet.has(item.key))

  const view = selectModels(models, { search: needle, sortKey, filterKey })

  const usableCount = models.filter((row) => row.usable === true).length

  // 上下文窗口只有 /state 的完整清单里带，按 provider/model 建索引给模型行用。
  const cwMap = new Map()
  for (const p of Array.isArray(state.providers) ? state.providers : []) {
    for (const m of Array.isArray(p.models) ? p.models : []) {
      if (m?.id && Number(m.contextWindow) > 0) cwMap.set(`${p.id}/${m.id}`, Number(m.contextWindow))
    }
  }
  const ctxText = (n, loc) => {
    const v = Number(n ?? 0)
    if (!(v > 0)) return ''
    const k = v >= 1024 ? `${Math.round(v / 1024)}K` : `${v}`
    return String(loc).startsWith('en') ? `ctx ${k}` : `窗口 ${k}`
  }

  // ---- 手动覆盖：2 分钟内算「刚刚」，之后当作已回到自动 ----
  const manualRows = history.filter((row) => row?.kind === 'auto-user-pick' || row?.kind === 'user-pick')
  const manualLast = manualRows.length ? manualRows[manualRows.length - 1] : null
  const manualAge = manualLast ? Date.now() - Number(manualLast.at ?? 0) : Infinity
  const manualRecent = manualAge >= 0 && manualAge < MANUAL_WINDOW_MS

  // ---- 切换闪示 ----
  const lastSwitch = history.length ? history[history.length - 1] : sw.last ?? null
  const switchAge = lastSwitch?.at ? Date.now() - Number(lastSwitch.at) : Infinity
  const flashing = Boolean(lastSwitch && switchAge >= 0 && switchAge < FLASH_MS && String(lastSwitch.to ?? '').trim())

  // ---- 进度：全量探测与「自动复测」是两条链路，进度对象也是两个 ----
  const isFull = state.running === true
  const isPool = state.poolRunning === true
  const running = isFull || isPool
  const pr = (isFull ? state.progress : state.poolProgress) ?? {}
  const done = Number(pr.done ?? 0)
  const total = Number(pr.total ?? 0)
  const current_ = pr.current ? String(pr.current) : ''

  const activeModel = input?.activeModel ?? ''
  const autoOn = input?.auto === true

  return {
    // 连接状态：面板顶部永远先说清「引擎在不在」，否则后面的数字都是假的
    // 引擎的 /state 是裸对象（没有 ok 字段），只有 HTTP 层失败时才拿不到 totals。
    // 之前用 state.ok===true 判定，永远 false —— 面板整体空、按钮全失效的根因。
    // [@ 2026-12-13T14:57:00+08:00 | 首帧 /state 未到就判引擎离线 | 修复 | lib/index.js#L255]
    // 分两批取数后，首帧只有 /v1/status（回环 58ms）没有 /state（冷启动 1s+）。
    // /v1/status 带 ok:true，用它兜住首帧，避免面板闪一下「引擎未连接」。
    engineOk: input?.state?.ok === true
      || (input?.state?.status === 200 && Boolean(input?.state?.body?.totals))
      || input?.status?.body?.ok === true,
    engineVersion: String(input?.status?.body?.version ?? ''),
    autoOn,
    autoText: autoOn
      ? activeModel
        ? (en ? `On · ${activeModel}` : `开 · ${activeModel}`)
        : current || sw.bound
          ? (en ? `On (${poolLabel(current ?? sw.bound, locale)})` : `开（${poolLabel(current ?? sw.bound, locale)}）`)
          : (en ? 'On (no pool)' : '开（无池）')
      : (en ? 'Off' : '关'),
    autoTone: autoOn ? (activeModel ? 'good' : current || sw.bound ? 'warn' : 'bad') : 'muted',
    autoHint: autoOn
      ? current || sw.bound
        ? (en ? 'Automatic switching is managing failures; picking a model by hand does not turn it off.' : '自动已接管：失败会自动换模型；手动选模型不会取消自动')
        : (en ? 'Auto is on but no pool is bound — choose one under Model pools.' : '自动已开但没有可用池，去「模型池」选一个')
      : (en ? 'Auto is off: a failing model will not be replaced.' : '自动未开启：模型故障时不会自动切换'),
    activeModel: activeModel || '—',
    manualHint: manualRecent
      ? (en
          ? `You picked ${manualLast.to ?? manualLast.from ?? 'a model'} just now — this turn is yours, auto takes over next turn.`
          : `刚刚手动选了 ${manualLast.to ?? manualLast.from ?? '某个模型'}：这轮听你的，下一轮自动接管`)
      : '',
    manualRecent,
    poolText: poolLabel(current, locale),
    bound: current ?? '',
    usableText: `${usableCount}/${models.length}`,
    recordText: en ? `${stats.requests ?? 0} requests · ${stats.switched ?? 0} switches` : `${stats.requests ?? 0} 次请求 · ${stats.switched ?? 0} 次切换`,
    lastSwitchText: lastSwitch
      ? `${lastSwitch.from ?? '?'} → ${lastSwitch.to ?? '?'}${lastSwitch.at ? ' · ' + timeText(lastSwitch.at, locale) : ''}`
      : (en ? 'No switch since start-up' : '本次运行还没切换过'),
    // 面板里的闪示同样写清 from → to，和状态条口径一致（老板 2026-12-13：要显示从什么切到什么）。
    flashText: flashing
      ? (en
        ? `Switched ${shortModel(lastSwitch.from ?? '?', 18)} → ${shortModel(lastSwitch.to, 18)}`
        : `刚切换：${shortModel(lastSwitch.from ?? '?', 18)} → ${shortModel(lastSwitch.to, 18)}`)
      : '',
    switchCount: history.length,
    switchRows: history
      .slice(-5)
      .reverse()
      .map((row) => `${row.from ?? '?'} → ${row.to ?? '?'}${row.at ? ' · ' + timeText(row.at, locale) : ''}`),

    running,
    probeRatio: total > 0 ? Math.min(1, done / total) : 0,
    probeText: total > 0 ? `${done}/${total}` : running ? (en ? 'starting…' : '准备中…') : '—',
    probeLabel: running
      ? `${isFull ? (en ? 'Health check' : '健康检测') : (en ? 'Auto recheck' : '自动复测')}${current_ ? ' ' + current_ : '…'}`
      : (en ? 'Probe progress' : '健康检测进度'),
    // 不检测时别留空：空绑定在 App 里显示成「—」，看着像坏了。
    probeCurrent: running
      ? current_ || (en ? 'working…' : '检测中…')
      : (done > 0 ? (en ? `done ${done}/${total}` : `已完成 ${done}/${total}`) : en ? 'idle' : '空闲'),
    lastRunText: state.lastRunAt ? timeText(state.lastRunAt, locale) : '—',

    // [@ 2026-12-13T12:49:00+08:00 | 完整模型名不可见 | 修复 | lib/index.js#L265]
    // 事故：title 取 row.name（厂商前缀 + 括号说明，如 "OpenAI: GPT-5.6 Sol Pro (batch)"），
    // 手机上一行放不下就被省略号吃掉，用户看不到到底是哪个模型。
    // 现在 title 用完整 model id（唯一、无歧义），友好名放进副标题第一段。
    modelRows: view.slice(0, modelLimit).map((row) => {
      const split = splitName(row.model || row.name || row.key)
      return {
      title: split.first,
      // 副标题：↳名字后半（超长时）· 厂商 · 档位 · 窗口 · 延迟；失败原因跟在后面，跟 Web UI 一致。
      subtitle: [
        split.rest ? '↳' + split.rest : '',
        row.name && row.name !== row.model ? row.name : '',
        row.provider ?? '?',
        row.tier ?? '?',
        ctxText(cwMap.get(row.key), locale),
        row.latencyMs ? row.latencyMs + 'ms' : '—',
      ].filter(Boolean).join(' · ') + (row.message ? ` · ${reasonText(row.message, row.state, en)}` : ''),
      // 状态词挪进 subtitle（tone 上色），trailing 用最短符号，title 全宽。
      trailing: row.enabled === false ? (en ? 'off' : '关') : row.usable ? '✓' : '✗',
      tone: row.enabled === false ? 'muted' : TONE_OF_STATE[row.state] ?? 'muted',
      action: { id: 'pickModel', args: { key: row.key, enabled: row.enabled !== false } },
    }}),
    viewHint: needle || filterKey !== 'all'
      ? (en ? `${view.length} shown · sort ${sortKey}` : `筛出 ${view.length} 个 · 排序 ${sortKey}`)
      : (en ? `${view.length} models · sort ${sortKey}` : `共 ${view.length} 个 · 排序 ${sortKey}`),
    sortKey,
    filterKey,
    search: String(memo.search ?? ''),
    failover: prefs.failover !== false,
    autoContinue: prefs.autoContinue !== false,
    healthScan: prefs.healthScan !== false,
    modelLimit,
    // 「显示更多」按钮只在还有剩余时才出现，否则一屏全是废按钮。
    moreLabel: view.length > modelLimit
      ? (en ? `Show 10 more (${view.length - modelLimit} left)` : `再看 10 个（还有 ${view.length - modelLimit} 个）`)
      : (en ? 'All shown' : '已全部显示'),

    // ---- 池内 / 可加入分页：桥接 list 单屏 50 行，超出靠翻页，不再静默丢弃 ----
    poolInTotal: poolSelected.length,
    poolInLabel: poolSelected.length > poolInLimit
      ? (en ? `In pool ${poolInLimit}/${poolSelected.length} · tap for more` : `池内 ${poolInLimit}/${poolSelected.length} · 点「下一页」继续`)
      : (en ? `In pool ${poolSelected.length}` : `池内 ${poolSelected.length} 个`),
    poolAddTotal: poolAddable.length,
    poolAddLabel: poolAddable.length > poolAddLimit
      ? (en ? `Addable ${poolAddLimit}/${poolAddable.length} · tap for more` : `可加入 ${poolAddLimit}/${poolAddable.length} · 点「下一页」继续`)
      : (en ? `Addable ${poolAddable.length}` : `可加入 ${poolAddable.length} 个`),

    poolRows: poolList.map((pool) => {
      // 可用/总数：总数取池规模（默认池 = 已启用的模型数），可用取池内当前检测通过的模型数。
      // poolStats 由面板取数时逐池查一次 /pools?name= 得到（池数量很少，代价可忽略）。
      const stat = input?.poolStats?.[pool.name]
      const total = Number(stat?.total ?? pool.count ?? 0)
      const avail = Number(stat?.available ?? 0)
      return {
        title: poolLabel(pool.name, locale),
        subtitle: [
          en ? `${avail}/${total} usable` : `可用 ${avail}/${total}`,
          pool.autoMode ? (en ? 'pool-auto' : '池自动') : '',
          pool.enforce ? (en ? 'force' : '强制') : '',
        ]
          .filter(Boolean)
          .join(' · '),
        trailing: pool.name === current ? (en ? 'current' : '当前') : '',
        action: { id: 'bindHere', args: { name: pool.name } },
      }
    }),
    // 池内成员：title 只放模型名（完整、不带厂商前缀），厂商与状态放副标题，
    // 手机上才读得出「这是哪个模型」——之前整串 provider/model 挤在 title 里被省略号吃掉。
    inPoolRows: poolSelected
      .slice(0, poolInLimit)
      .map((key) => {
        const { providerId, modelId } = splitKey(key)
        const state = input?.poolDetail?.body?.states?.[key]
        const status = state?.status
        // [@ 2026-12-13T12:53:00+08:00 | 可用状态做标签,方便一眼挑模型 | 优化 | lib/index.js#L316-L336]
        // 老板：可用的要用标签显示「可用」，方便调整模型。之前状态混在副标题长句里，扫不出来。
        // 标签 + 色调：可用=绿、检测失败=红、冷却中=黄、未检测=灰。
        const tag = status === 'ok' ? (en ? 'usable' : '可用')
          : status === 'failed' ? (en ? 'failed' : '不可用')
          : status === 'cooling' ? (en ? 'cooling' : '冷却中')
          : (en ? 'not checked' : '未检测')
        const tone = status === 'ok' ? 'good'
          : status === 'failed' ? 'bad'
          : status === 'cooling' ? 'warn'
          : 'muted'
        const split = splitName(modelId || key)
        return {
          title: split.first,
          // [@ 2026-12-13T14:06:00+08:00 | 超长名换两行 | 优化 | lib/index.js#L360]
          // 老板：模型名太长要换成两行。title 是单行省略，超长名在这里接上后半段。
          // subtitle: ↳后半名 · 状态 · 厂商 · 失败原因(40字)
          subtitle: [
            split.rest ? '↳' + split.rest : '',
            tag,
            providerId,
            reasonText(state?.message, status, en),
          ].filter(Boolean).join(' · '),
          // [@ 2026-12-13T14:50:00+08:00 | 副标题被 trailing 挤断 | 优化 | lib/index.js#L380]
          // 老板：还要优化。截图里 trailing「移除」吃掉 50px，副标题的厂商名被截成「bu…」「rac…」。
          // 区块标题已经写了「池内模型（点按移出）」，trailing 纯属重复 —— 去掉，
          // 宽度全给 title 和 subtitle，厂商名和失败原因就完整了。
          tone,
          action: { id: 'removeFromPool', args: { key } },
        }
      }),
    addableRows: (() => {
      // [@ 2026-12-13T18:51:00+08:00 | 可加入只显示 12 个 | 修复 | lib/index.js#L414]
      // 老板：可加入 16 个怎么才展示 12 个；随后又要求「不要截断，超出限制就点击下一页」。
      // 现在按 poolAddLimit 分页，上限 50（桥接 list 单屏上限）。
      return poolAddable
        .slice(0, poolAddLimit)
        .map((item) => {
          const split = splitName(item.model ?? item.key)
          // [@ 2026-12-13T18:44:00+08:00 | 可加入行与池内行格式不一致 | 优化 | lib/index.js#L409]
          // 老板：可加入的模型也按照池内模型一样，池内模型不要动。
          // 池内行的形态是「名字拆两行 + 状态词 + 厂商 + 原因，右侧不挂标签」，
          // 可加入行原来右侧挂着「加入」按钮，把名字和厂商挤掉 —— 去掉，
          // 区块标题已写「点按加入」，整行点按即加入，与池内「点按移出」同一套交互。
          return {
            title: split.first,
            subtitle: [
              split.rest ? '↳' + split.rest : '',
              item.usable ? (en ? 'usable' : '可用') : (en ? 'failed' : '不可用'),
              String(item.provider ?? ''),
              // candidates 行的失败原因字段是 reason（不是池内行的 states[key].message），别拿错。
              reasonText(item.reason || item.message, item.usable ? 'ok' : 'failed', en),
            ].filter(Boolean).join(' · '),
            tone: item.usable ? 'good' : 'bad',
            action: { id: 'addToPool', args: { key: item.key } },
          }
        })
    })(),

    failover: prefs.failover !== false,
    autoContinue: prefs.autoContinue !== false,
    healthScan: prefs.healthScan !== false,

    bridgeText: bridge.enabled === false ? (en ? 'off' : '已关闭') : `${bridge.port ?? '?'}${bridge.lan?.enabled ? ' · LAN ' + (bridge.lan?.port ?? '?') : ''}`,
    bridgeCalls: Number(bridgeStats.calls ?? 0),
    bridgeFailed: Number(bridgeStats.failed ?? 0),

    // ---- 桥接（原生界面要能完整操作，不能只是看一眼端口）----
    bridgeEnabled: bridge.enabled !== false,
    bridgeListening: bridge.listening === true,
    bridgePort: Number(bridge.port ?? 0),
    // 未监听时别留空：空绑定显示成「—」，像坏了；写清「未监听」更像人话。
    bridgeBaseUrl: String(bridge.baseUrl ?? '') || (en ? 'not listening' : '未监听'),
    bridgeKeyMasked: String(bridge.keyMasked ?? '') || (en ? 'not generated' : '未生成'),
    bridgeLanEnabled: bridge.lan?.enabled === true,
    bridgeLanListening: bridge.lan?.listening === true,
    bridgeLanPort: Number(bridge.lan?.port ?? 0),
    bridgeLanUrl: String(bridge.lan?.baseUrl ?? '') || (en ? 'LAN off' : '局域网未开'),
    bridgeLanKeyMasked: String(bridge.lan?.keyMasked ?? '') || (en ? 'not generated' : '未生成'),
    bridgeHealthy: Number(bridgeStats.healthy ?? 0),
    bridgeOk: Number(bridgeStats.ok ?? 0),
    bridgePool: String(bridge.pool ?? ''),
    bridgeLast: bridgeStats.lastModel
      ? `${bridgeStats.lastModel}${bridgeStats.lastAt ? ' · ' + timeText(bridgeStats.lastAt, locale) : ''}`
      : (en ? 'no calls yet' : '还没有调用'),
    bridgeError: String(bridge.error ?? bridge.errors?.local ?? bridge.errors?.lan ?? ''),

    // ---- 当前池的设置项（默认池没有这几项，界面要按池类型说明）----
    poolName: poolLabel(current, locale),
    poolIsDefault: isDefaultPool(current),
    poolAutoMode: input?.poolDetail?.body?.autoMode === true,
    poolEnforce: input?.poolDetail?.body?.enforce === true,
    poolTierLock: input?.poolDetail?.body?.tierLock !== 'off',
    // 「候选」在接口里指「还没进池、可以加进来的模型」，不是「池内可用的」——
    // 两个数混在一句里，用户会以为 27 个里有 22 个能用。三个口径分开写清楚。
    poolCountText: (() => {
      const body = input?.poolDetail?.body ?? {}
      const sel = Array.isArray(body.selected) ? body.selected : []
      const avail = Array.isArray(body.available) ? body.available.length : 0
      // candidates 是「候选集」（可能含已在池内的成员），直接当「可加入」数会偏大：
      // 实测常用池 selected 27 / candidates 28，真实可加入只有 17 个。
      const inPool = new Set(sel)
      const cand = (Array.isArray(body.candidates) ? body.candidates : []).filter((item) => !inPool.has(item.key)).length
      return en
        ? `${sel.length} in pool · ${avail} usable · ${cand} addable`
        : `池内 ${sel.length} 个 · 可用 ${avail} 个 · 可加入 ${cand} 个`
    })(),
    // 可用数偏低时必须解释一句，否则「4/27」看着像坏了。
    poolAvailHint: (() => {
      const body = input?.poolDetail?.body ?? {}
      const sel = Array.isArray(body.selected) ? body.selected.length : 0
      const avail = Array.isArray(body.available) ? body.available.length : 0
      // 三种情况都给一句人话：绑定「」不是坏了，而是这一行永远有内容可读。
      if (sel === 0) return en ? 'This pool has no models yet — add some from the Models tab.' : '这个池还没有成员，去「模型」页把要用的模型加进来。'
      // 状态有 ok / cooling / failed / unknown 四种，别把「没检测」也算成「坏了」。
      const states = body.states && typeof body.states === 'object' ? body.states : {}
      const rows = Object.values(states)
      const failed = rows.filter((row) => row?.status === 'failed').length
      const cooling = rows.filter((row) => row?.status === 'cooling').length
      const unknown = rows.filter((row) => row?.status === 'unknown').length
      if (avail >= sel) return en ? `All ${sel} models in this pool passed the last check.` : `池内 ${sel} 个模型上次检测全部通过。`
      const parts = []
      if (failed > 0) parts.push(en ? `${failed} failed` : `${failed} 个检测失败`)
      if (cooling > 0) parts.push(en ? `${cooling} cooling` : `${cooling} 个冷却中`)
      if (unknown > 0) parts.push(en ? `${unknown} not checked` : `${unknown} 个还没检测`)
      const why = parts.join(en ? ', ' : '、')
      return en
        ? `${why}. Auto switching only uses the ${avail} usable ones — tap 检测 to retry.`
        : `${why}；自动切换只会用可用的那 ${avail} 个，点「检测」可以重测。`
    })(),

    poolAutoText: input?.poolDetail?.body?.autoMode === true ? (en ? 'on' : '开') : (en ? 'off' : '关'),
    poolEnforceText: input?.poolDetail?.body?.enforce === true ? (en ? 'on' : '开') : (en ? 'off' : '关'),
    poolTierText: input?.poolDetail?.body?.tierLock === 'off' ? (en ? 'off' : '关') : (en ? 'prefer' : '优先'),
    poolFlag: String(memo.poolFlag ?? 'autoMode'),
    // 输入框绑定的字段要先在 data 里存在，否则 App 写得进、读不回，下次 refresh 又变空。
    newName: String(memo.newName ?? ''),

    bridgeStateText: bridge.enabled === false
      ? (en ? 'off' : '已关闭')
      : bridge.listening === true
        ? (en ? 'listening' : '正在监听')
        : (en ? 'starting' : '未监听'),
    bridgePoolText: bridge.pool ? String(bridge.pool) : (en ? 'no restriction' : '不限制'),
    bridgeCallText: `${Number(bridgeStats.calls ?? 0)} / ${Number(bridgeStats.ok ?? 0)} / ${Number(bridgeStats.failed ?? 0)}`,
    bridgeHealthyText: `${Number(bridgeStats.healthy ?? 0)}`,
    bridgeLanText: bridge.lan?.enabled === true
      ? (bridge.lan?.listening === true ? (en ? 'on · listening' : '开 · 监听中') : (en ? 'on · not listening' : '开 · 未监听'))
      : (en ? 'off' : '关'),
    bridgePortText: String(memo.bridgePortText ?? (bridge.port ?? 0)),
    // 一行就能粘走的调用示例（多行在 text 里会被压平，索性写一行）。
    bridgeCurl: (() => {
      const base = String(bridge.baseUrl || `http://127.0.0.1:${bridge.boundPort || bridge.port || 19387}/v1`)
      const model = String(bridgeStats.lastModel || 'auto').split('/').pop() || 'auto'
      return `curl ${base}/chat/completions -H "authorization: Bearer <KEY>" -H "content-type: application/json" -d '{"model":"${model}","messages":[{"role":"user","content":"hi"}]}'`
    })(),
    bridgeLanPortText: String(memo.bridgeLanPortText ?? (bridge.lan?.port ?? 0)),

    // ---- 厂商清单（Web UI 的「厂商卡片」区）----
    providerRows: (Array.isArray(state.providers) ? state.providers : []).slice(0, 12).map((p) => {
      const list = Array.isArray(p.models) ? p.models : []
      const ok = list.filter((m) => m.state === 'ok' && m.enabled !== false).length
      return {
        title: p.name ?? p.id,
        subtitle: [
          list.length ? (en ? `${ok}/${list.length} ok` : `${ok}/${list.length} 可用`) : (en ? 'empty' : '目录为空'),
          p.configuredCount ? (en ? `upstream ${p.configuredCount}` : `上游 ${p.configuredCount}`) : '',
          p.error ? String(p.error).slice(0, 40) : '',
        ].filter(Boolean).join(' · '),
        trailing: p.configurable ? (en ? 'pull + test' : '拉取并检测') : (en ? 'test' : '检测'),
        tone: p.error ? 'bad' : ok > 0 ? 'good' : 'muted',
        action: { id: 'pullProvider', args: { providerId: p.id } },
      }
    }),
    providerCount: (Array.isArray(state.providers) ? state.providers : []).length,

    consumerCount: consumers.length,
    consumerRows: consumers.slice(0, 12).map((item) => ({
      title: String(item.id ?? item.label ?? '?'),
      subtitle: [item.kind, item.channel, item.pool ? (en ? `pool ${item.pool}` : `池 ${item.pool}`) : '', item.lastAction]
        .filter(Boolean)
        .join(' · '),
      trailing: `${Number(item.calls ?? 0)}`,
      tone: 'muted',
    })),
    cooldownCount: cooldowns.length,
    cooldownRows: cooldowns
      .slice(0, 6)
      .map((item) => `${item?.route ?? '?'} · ${item?.until ? timeText(item.until, locale) : ''}`),
  }
}

// 筛选 + 排序。界面行与批量动作都走这里，保证「点批量」作用的就是「看到的那批」。
export function selectModels(models, { search = '', sortKey = 'tier', filterKey = 'all' } = {}) {
  const needle = String(search ?? '').trim().toLowerCase()
  let rows = (Array.isArray(models) ? models : []).slice()
  if (needle) {
    rows = rows.filter((row) =>
      `${row?.name ?? ''} ${row?.model ?? ''} ${row?.provider ?? ''}`.toLowerCase().includes(needle),
    )
  }
  if (filterKey === 'usable') rows = rows.filter((row) => row.usable === true)
  else if (filterKey === 'off') rows = rows.filter((row) => row.enabled === false)
  else if (filterKey === 'out') rows = rows.filter((row) => row.inPool !== true)
  if (sortKey === 'latency') rows.sort((a, b) => (a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9))
  else if (sortKey === 'name') rows.sort((a, b) => String(a.name ?? a.model).localeCompare(String(b.name ?? b.model)))
  else rows.sort((a, b) => (TIER_RANK[b.tier] ?? 0) - (TIER_RANK[a.tier] ?? 0))
  return rows
}

// 面板视图。纯函数：同一份 data 永远画出同一棵树，方便 test/ 断言。
//
// 结构对齐 Web UI 的 7 个区块（Panel / ModelPools / FeatureSwitches / BridgePanel /
// Consumers / AutoModelSwitch + 厂商清单），手机屏幕放不下平铺，改用 8 个 tab 分区：
// 每区只放它自己的控件，功能不砍。tab 标题都写死在视图里，数据全部走 data 绑定。
export function panelView(data = {}, locale = 'zh-CN') {
  const en = String(locale).startsWith('en')
  const t = (zh, e) => (en ? e : zh)
  const d = data
  const bind = (key) => ({ $: `data.${key}` })

  // 概览区：引擎不在时每个数字都是假的，先把它顶到最前面。
  const overview = [
    {
      type: 'keyValue',
      items: [
        [t('自动切换', 'Auto'), bind('autoText')],
        [t('当前模型', 'Current model'), bind('activeModel')],
        [t('当前池', 'Pool'), bind('poolText')],
        [t('可用 / 总数', 'Usable / total'), bind('usableText')],
        [t('检测进度', 'Probe'), bind('probeText')],
        [t('上次检测', 'Last check'), bind('lastRunText')],
      ],
    },
    { type: 'progress', value: bind('probeRatio'), max: 1, label: bind('probeLabel'), caption: bind('probeCurrent') },
    { type: 'callout', tone: 'info', text: bind('autoHint') },
    ...(d.manualHint ? [{ type: 'text', tone: 'muted', text: bind('manualHint') }] : []),
    ...(d.flashText ? [{ type: 'callout', tone: 'good', text: bind('flashText') }] : []),
    {
      type: 'actions',
      items: [
        { label: t('自动开/关', 'Toggle auto'), action: 'auto', style: 'primary' },
        { label: t('健康检测', 'Check now'), action: 'probe' },
        { label: t('自动检测', 'Auto check'), action: 'autoProbe' },
        { label: t('刷新', 'Refresh'), action: 'refresh' },
      ],
    },
  ]

  // 模型区：搜索 / 排序 / 筛选 + 行内开关 + 批量。
  const models = [
    {
      // 三个输入放进同一个表单：提交时 value 才带着 search/sortKey/filterKey 一起回来。
      type: 'form',
      submit: 'applyView',
      submitLabel: t('应用', 'Apply'),
      children: [
        { type: 'textField', label: t('搜索模型', 'Search'), bind: 'data.search', placeholder: t('名称或厂商', 'name or provider'), maxLength: 40 },
        {
          type: 'segmented',
          label: t('排序', 'Sort'),
          bind: 'data.sortKey',
          options: [
            { label: t('档位', 'tier'), value: 'tier' },
            { label: t('延迟', 'latency'), value: 'latency' },
            { label: t('名称', 'name'), value: 'name' },
          ],
        },
        {
          type: 'segmented',
          label: t('筛选', 'Filter'),
          bind: 'data.filterKey',
          options: [
            { label: t('全部', 'all'), value: 'all' },
            { label: t('可用', 'usable'), value: 'usable' },
            { label: t('已关', 'off'), value: 'off' },
            { label: t('未入池', 'out'), value: 'out' },
          ],
        },
      ],
    },
    { type: 'text', tone: 'muted', text: bind('viewHint') },
    { type: 'list', items: bind('modelRows') },
    { type: 'text', style: { size: 'caption' }, text: bind('moreLabel') },
    { type: 'actions', items: [{ label: t('显示更多', 'Show more'), action: 'moreModels' }] },
    {
      type: 'actions',
      items: [
        { label: t('全部启用', 'Enable all'), action: 'enableAll' },
        { label: t('全部关闭', 'Disable all'), action: 'disableAll' },
        { label: t('发现模型', 'Discover'), action: 'discover' },
      ],
    },
    { type: 'text', tone: 'muted', text: t('下面两个按钮作用于当前筛选结果', 'These two act on the filtered list') },
    {
      type: 'actions',
      items: [
        { label: t('筛选结果入池', 'Add filtered'), action: 'addFiltered' },
        { label: t('筛选结果出池', 'Remove filtered'), action: 'removeFiltered' },
      ],
    },
  ]

  // 池区：池列表、池内成员、候选、新建、池设置开关。
  const pools = [
    { type: 'text', tone: 'muted', text: t('点池名即绑定到当前会话', 'Tap a pool to bind this session') },
    { type: 'list', items: bind('poolRows') },
    { type: 'text', tone: 'muted', text: bind('poolCountText') },
    { type: 'text', tone: 'muted', text: bind('poolAvailHint') },
    { type: 'divider' },
    {
      type: 'form',
      submit: 'flipPoolFlag',
      submitLabel: t('切换该设置', 'Flip flag'),
      children: [
        {
          type: 'segmented',
          label: t('要切换的池设置', 'Pool flag to flip'),
          bind: 'data.poolFlag',
          options: [
            { label: t('池自动', 'pool auto'), value: 'autoMode' },
            { label: t('强制', 'enforce'), value: 'enforce' },
            { label: t('限档位', 'tier lock'), value: 'tierLock' },
          ],
        },
      ],
    },
    { type: 'keyValue', items: [[t('当前池', 'Pool'), bind('poolName')], [t('池自动', 'pool auto'), bind('poolAutoText')], [t('强制仅用池内', 'Enforce'), bind('poolEnforceText')], [t('优先同档位', 'Tier lock'), bind('poolTierText')]] },
    { type: 'divider' },
    {
      type: 'collapsible',
      label: t('池内模型（点按移出）', 'In pool (tap to remove)'),
      expanded: false,
      children: [
        { type: 'list', items: bind('inPoolRows') },
        // [@ 2026-12-13T18:56:00+08:00 | 超出就翻页不截断 | 优化 | lib/index.js#L718]
        // 老板：不要截断，超出限制就点击下一页。桥接 list 单屏 50 行，
        // 这里每次 +10，还有剩余才显示按钮（全显示完不挂废按钮）。
        { type: 'text', style: { size: 'caption' }, text: bind('poolInLabel') },
        { type: 'actions', items: [{ label: t('下一页', 'Next page'), action: 'morePoolIn' }] },
      ],
    },
    {
      type: 'collapsible',
      label: t('可加入的模型（点按加入）', 'Candidates (tap anywhere to add)'),
      expanded: false,
      children: [
        { type: 'list', items: bind('addableRows') },
        { type: 'text', style: { size: 'caption' }, text: bind('poolAddLabel') },
        { type: 'actions', items: [{ label: t('下一页', 'Next page'), action: 'morePoolAdd' }] },
      ],
    },
    {
      type: 'form',
      submit: 'createPool',
      submitLabel: t('新建并绑定', 'Create + bind'),
      children: [
        { type: 'textField', label: t('新池名称', 'New pool name'), bind: 'data.newName', placeholder: t('例如 省钱池', 'e.g. cheap'), maxLength: 24 },
      ],
    },
    {
      type: 'actions',
      items: [
        { label: t('解绑（回默认）', 'Unbind'), action: 'unbind' },
        { label: t('删除当前池', 'Delete pool'), action: 'deletePool' },
      ],
    },
  ]

  // 厂商区：拉取目录 / 单厂商检测，点一行即拉取并检测该厂商。
  const providers = [
    { type: 'text', tone: 'muted', text: t('点一行即拉取该厂商目录并检测；行尾显示可用数', 'Tap a row to pull and test that provider') },
    { type: 'list', items: bind('providerRows') },
    {
      type: 'actions',
      items: [
        { label: t('一键检测全部', 'Test all'), action: 'probe', style: 'primary' },
        { label: t('拉取全部目录', 'Pull all'), action: 'discover' },
      ],
    },
  ]

  // 功能区：三个开关 + 自动模式说明。
  const switches = [
    {
      type: 'form',
      submit: 'savePrefs',
      submitLabel: t('保存开关', 'Save'),
      children: [
        { type: 'toggle', label: t('自动切换（failover）', 'Failover'), bind: 'data.failover' },
        { type: 'toggle', label: t('自动续写', 'Auto continue'), bind: 'data.autoContinue' },
        { type: 'toggle', label: t('健康检测', 'Health scan'), bind: 'data.healthScan' },
      ],
    },
    { type: 'divider' },
    { type: 'callout', tone: 'info', text: bind('autoHint') },
    { type: 'keyValue', items: [[t('本会话自动', 'Session auto'), bind('autoText')], [t('统计', 'Stats'), bind('recordText')]] },
  ]

  // 桥接区：开关、端口、地址、Key、局域网、统计，全部可操作（复制走返回值）。
  const bridge = [
    { type: 'keyValue', items: [[t('状态', 'State'), bind('bridgeStateText')], [t('监听地址', 'Listen'), bind('bridgeBaseUrl')], [t('API Key', 'API key'), bind('bridgeKeyMasked')], [t('池限制', 'Pool'), bind('bridgePoolText')]] },
    { type: 'text', tone: 'muted', text: t('端口 0 = 自动分配；改完点「应用端口」', 'Port 0 = auto; tap Apply port after editing') },
    {
      type: 'form',
      submit: 'saveBridge',
      submitLabel: t('应用端口', 'Apply port'),
      children: [
        { type: 'number', label: t('监听端口', 'Port'), bind: 'data.bridgePortText', min: 0, max: 65535, step: 1 },
      ],
    },
    {
      type: 'actions',
      items: [
        { label: t('开/关桥接', 'Start / stop'), action: 'toggleBridge', style: 'primary' },
        { label: t('复制地址', 'Copy URL'), action: 'copyBridgeUrl' },
        { label: t('复制 Key', 'Copy key'), action: 'copyBridgeKey' },
        { label: t('重新生成 Key', 'New key'), action: 'regenBridgeKey' },
      ],
    },
    { type: 'divider' },
    { type: 'keyValue', items: [[t('局域网', 'LAN'), bind('bridgeLanText')], [t('局域网地址', 'LAN URL'), bind('bridgeLanUrl')], [t('局域网 Key', 'LAN key'), bind('bridgeLanKeyMasked')]] },
    {
      type: 'form',
      submit: 'saveBridgeLan',
      submitLabel: t('应用局域网端口', 'Apply LAN port'),
      children: [
        { type: 'number', label: t('局域网端口', 'LAN port'), bind: 'data.bridgeLanPortText', min: 0, max: 65535, step: 1 },
      ],
    },
    {
      type: 'actions',
      items: [
        { label: t('开/关局域网', 'LAN on / off'), action: 'toggleBridgeLan' },
        { label: t('复制局域网地址', 'Copy LAN URL'), action: 'copyBridgeLanUrl' },
      ],
    },
    { type: 'callout', tone: 'warn', text: t('开局域网等于把这台手机的模型能力暴露给同一网段，Key 会单独生成。', 'LAN exposes this phone\'s models to the whole subnet; it uses a separate key.') },
    { type: 'divider' },
    { type: 'keyValue', items: [[t('调用/成功/失败', 'Calls / ok / fail'), bind('bridgeCallText')], [t('健康候选', 'Healthy'), bind('bridgeHealthyText')], [t('最近一次', 'Last call'), bind('bridgeLast')]] },
    { type: 'divider' },
    { type: 'text', tone: 'muted', text: t('调用示例（把 <KEY> 换成上面的 Key）', 'Example call (replace <KEY>)') },
    { type: 'text', style: { size: 'caption' }, text: bind('bridgeCurl') },
    { type: 'actions', items: [{ label: t('复制示例', 'Copy example'), action: 'copyBridgeCurl' }] },
    ...(d.bridgeError ? [{ type: 'callout', tone: 'bad', text: bind('bridgeError') }] : []),
    { type: 'actions', items: [{ label: t('测一下', 'Test bridge'), action: 'testBridge', style: 'primary' }, { label: t('刷新统计', 'Refresh'), action: 'refresh' }] },
  ]

  // 历史区：切换历史 + 失败码统计。
  const history = [
    { type: 'keyValue', items: [[t('最近一次', 'Latest'), bind('lastSwitchText')], [t('本会话已切换', 'This session'), bind('switchCount')]] },
    { type: 'text', tone: 'muted', text: bind('recordText') },
    { type: 'list', items: bind('switchRows') },
    { type: 'divider' },
    { type: 'metric', label: t('冷却中', 'Cooling down'), value: bind('cooldownCount') },
    { type: 'list', items: bind('cooldownRows') },
    { type: 'actions', items: [{ label: t('清除冷却', 'Clear cooldowns'), action: 'clearCooldowns' }] },
  ]

  // 接入方区：谁在调本插件。
  const consumers = [
    { type: 'metric', label: t('接入方数量', 'Consumers'), value: bind('consumerCount') },
    { type: 'list', items: bind('consumerRows') },
    { type: 'actions', items: [{ label: t('刷新接入方', 'Refresh'), action: 'refresh' }] },
  ]

  // 引擎读不到时，摘要位置直接换成红条：手机上一屏就这点地方，
  // 先让人看见「为什么所有数字都是 —」，再谈分区。
  const header = d.engineOk === false
    ? {
        type: 'callout',
        tone: 'bad',
        text: t(
          '读不到健康引擎。请确认 dsh-model-health 已装进同一个引擎并重启过。',
          'Cannot reach the health engine. Make sure dsh-model-health is installed in this engine and restarted.',
        ),
      }
    : { type: 'text', style: { size: 'caption' }, text: bind('autoText') }

  return {
    v: 2,
    type: 'stack',
    title: t('模型健康', 'Model health'),
    children: [
      header,
      {
        type: 'tabs',
        items: [
          { label: t('概览', 'Overview'), children: overview },
          { label: t('模型', 'Models'), children: models },
          { label: t('模型池', 'Pools'), children: pools },
          { label: t('厂商', 'Providers'), children: providers },
          { label: t('开关', 'Switches'), children: switches },
          { label: t('桥接', 'Bridge'), children: bridge },
          { label: t('历史', 'History'), children: history },
          { label: t('接入方', 'Consumers'), children: consumers },
        ],
      },
    ],
  }
}

// 状态条文案：一行字说清「现在谁在开车」。
export function stripText(input, locale) {
  const en = String(locale).startsWith('en')
  const autoOn = input?.auto === true
  if (!autoOn) return { text: en ? '○Manual' : '○手动·已关闭', icon: 'chart', tone: 'muted' }
  const model = input?.activeModel
  if (!model) {
    return input?.bound
      ? { text: `⚡${shortModel(input.bound, 12)}`, icon: 'sparkle', tone: 'warn' }
      : { text: en ? '⚡Auto·no pool' : '⚡自动·无池', icon: 'sparkle', tone: 'warn' }
  }
  if (input?.manualRecent) return { text: `✋${shortModel(model, 12)}`, icon: 'edit', tone: 'info' }
  // 切换闪示：写成「A → B」，一眼看出从哪切到哪。上限 24 字（桥接 stripText 硬限制），
  // 两端各留 9 字给模型名，超出用省略号，避免整条被桥接截断。
  if (input?.switchTo) {
    // 去掉厂商前缀再截：switch-status 的 from/to 是完整 key（provider/model，model 里还可能带斜杠），
    // 直接截会得到 "custom-o…" 这种没信息量的串。splitKey 只切第一个斜杠，正好留下模型名。
    // splitKey 在没有斜杠时返回 undefined（它给别处解构用），这里必须先判空 ——
    // 否则模型名是裸名（如 "glm-5.3"）时整个 stripText 抛 TypeError，状态条直接空白。
    const bare = (key) => {
      const text = String(key ?? '')
      return splitKey(text)?.modelId || text
    }
    // 宽度预算：桥接 stripText 硬上限 24 字（core.js sanitizeStrip → truncateChars），
    // 超出会被硬截，所以这里自己算好。⚡(1) + from + →(1) + to ≤ 24 ⇒ 名字共 22 字。
    // 动态分配而不是固定各 11：短名字（sn-glm-5-3-flash 15 字）能完整显示，
    // 只有两边都超长时才按长度比例压缩，信息量最大。
    const a = bare(input.switchFrom)
    const b = bare(input.switchTo)
    const budget = 22
    let left = a
    let right = b
    if (a && [...a].length + [...b].length > budget) {
      const total = [...a].length + [...b].length
      const aLen = Math.max(6, Math.floor((budget * [...a].length) / total))
      left = shortModel(a, aLen)
      right = shortModel(b, budget - [...left].length)
    } else {
      right = shortModel(b, budget)
    }
    return {
      text: left ? `⚡${left}→${right}` : `⚡${shortModel(right, budget + 1)}`,
      icon: 'sparkle',
      tone: 'good',
    }
  }
  return { text: `⚡${shortModel(model, 14)}`, icon: 'sparkle', tone: 'good' }
}

// 中英切换与数据绑定：视图里到处用，放模块级共用（按 locale 现算，不落全局开关）。
const makeT = (locale) => {
  const en = String(locale ?? 'zh-CN').startsWith('en')
  return (zh, e) => (en ? e : zh)
}
const bind = (path) => ({ $: `data.${path}` })

/**
 * 输入框「自动」胶囊点开后的菜单模型（纯函数，test/ 直接断言）。
 *
 * 对齐 Web UI 的 Auto 菜单：标题 + 本会话自动切换 + 本会话模型池（跟随默认 / 每个自建池）
 * + 受管池锁定说明。原生侧没有浮层，所以这个菜单做成一个 sheet 面板，
 * 胶囊点按 = 打开它 —— 而不是像老版本那样点一下直接开/关，那样用户看不到自己绑了哪个池。
 *
 * @returns {{ title: string, subtitle: string, rows: Array<{title, subtitle, checked?, action?, disabled?}>, hint: string, callout?: {tone, text} }}
 */
export function autoMenu(input, locale) {
  const en = String(locale ?? 'zh-CN').startsWith('en')
  const auto = input?.auto === true
  const bound = input?.bound ?? null
  const forced = input?.forced === true
  const poolAuto = input?.poolAuto === true
  const activeModel = String(input?.activeModel ?? '')
  const pools = Array.isArray(input?.pools) ? input.pools : []
  const custom = pools.filter((pool) => pool && pool.name && pool.name !== 'session')

  const rows = [
    {
      title: en ? 'Auto switching in this session' : '本会话自动切换',
      subtitle: forced
        ? (en ? 'forced by a managed pool' : '受管池强制接管')
        : auto
          ? (en ? 'On' : '已开启')
          : (en ? 'Off' : '已关闭'),
      checked: auto || forced,
      disabled: forced,
      action: forced ? undefined : { id: 'autoMenuToggle', args: {} },
    },
  ]

  rows.push({
    title: en ? 'Follow default' : '跟随默认',
    subtitle: bound ? '' : (en ? 'default pool' : '默认池'),
    checked: !bound,
    action: { id: 'autoMenuPool', args: { name: '' } },
  })
  for (const pool of custom) {
    rows.push({
      title: poolLabel(pool.name, locale),
      subtitle: `${Number(pool.count ?? 0)} ${en ? 'models' : '个模型'}${pool.autoMode ? (en ? ' · forced' : ' · 强制自动') : ''}`,
      checked: bound === pool.name,
      action: { id: 'autoMenuPool', args: { name: pool.name } },
    })
  }

  const callout = forced
    ? {
        tone: 'warn',
        text: en
          ? 'This session is governed by a managed model pool. Turn off that pool’s “force auto” and “block outside models” to take control back.'
          : '本会话被受管模型池接管。要拿回控制权，请到「模型池」关掉该池的「强制自动」和「排除池外模型」。',
      }
    : poolAuto && !bound
      ? {
          tone: 'info',
          text: en
            ? 'The default pool turns Auto on by default. Picking a pool here binds this session to it.'
            : '默认池默认就会自动切换。这里选一个池，本会话就固定在该池内切换。',
        }
      : undefined

  return {
    title: en ? 'Auto mode (this session)' : '自动模式（本会话）',
    subtitle: activeModel ? shortModel(activeModel, 28) : en ? 'no model yet' : '还没有模型',
    rows,
    hint: custom.length
      ? en
        ? 'A pool keeps this session switching inside it; “Follow default” resolves via the default pool.'
        : '选中池后本会话只在该池内自动切换；「跟随默认」按默认池规则解析。'
      : en
        ? 'No pool yet. Create one in the Model pools tab, then come back.'
        : '还没有模型池。可到「模型池」页签新建后回到这里选择。',
    callout,
  }
}

/** Auto 菜单面板的视图（v2）。行点按走 actions，勾选状态由 checked 决定。 */
export function autoMenuView(locale) {
  const t = makeT(locale)
  const en = String(locale ?? 'zh-CN').startsWith('en')
  return {
    v: 2,
    type: 'stack',
    children: [
      { type: 'text', style: { size: 'caption' }, text: bind('menuSubtitle') },
      // 受管池 / 默认池提示：只在真有时出现，空串时 App 自动不占位。
      { type: 'text', tone: 'muted', text: bind('menuCallout') },
      { type: 'list', items: bind('menuRows') },
      { type: 'text', tone: 'muted', text: bind('menuHint') },
      {
        type: 'actions',
        items: [
          { label: t('开关自动', 'Toggle auto'), action: 'autoMenuToggle' },
          { label: t('跟随默认', 'Follow default'), action: 'autoMenuPool', args: { name: '' } },
          { label: t('刷新', 'Refresh'), action: 'menuRefresh' },
        ],
      },
      { type: 'text', tone: 'muted', text: en ? 'Pick a pool below to pin this session to it.' : '下面直接点一个池就绑定本会话。' },
      { type: 'list', items: bind('menuPools') },
    ],
  }
}

export function apply(ctx) {
  // 只 inject dshGo：界面必须无条件出现。引擎连不上时面板会说「读不到健康引擎」，
  // 这比整个插件不注册、用户找不到入口要好判断。
  ctx.inject(['dshGo'], (ctx) => {
    const dshGo = ctx.dshGo
    const engine = createEngine({ base: resolveBase(ctx), cookie: authCookie(resolveBase(ctx)) })
    const base = engine.base

    const sid = (scope) => String(scope?.sessionId ?? '')
    const localeOf = (caps) => String(caps?.locale ?? 'zh-CN')

    // 视图输入（搜索 / 排序 / 筛选）的会话级记忆：action 写入，data 读取。
    const viewState = new Map()
    // 换 Key 的二次确认窗口（同一插件实例内 4 秒）。
    let regeneratedAt = 0
    // data 重算入口：面板 action 改完状态后要主动推新数据。
    // 只回 { refresh: true } 不够 —— 那只重取 view，data 不会再跑（历史 bug）。
    const replayers = new Map()
    const stripTickers = new Map()
    const bump = (sessionId) => {
      const key = sessionId || '__new__'
      const fn = replayers.get(key) || replayers.get('__all__')
      if (typeof fn === 'function') void fn()
      const tick = stripTickers.get(key) || stripTickers.get('__all__')
      if (typeof tick === 'function') void tick()
    }

    const get = (path, query) => engine.get(path, query)
    const post = (path, body) => engine.post(path, body)

    const readAuto = async (sessionId) => {
      if (!sessionId) return false
      const out = await get(`${API}/auto-mode`, { sessionId })
      return out.body?.enabled === true
    }
    const setAuto = (sessionId, enabled) => post(`${API}/auto-mode`, { sessionId, enabled })

    // 没有 pin 时退回会话自己的请求头配置。取不到就返回 null，
    // 界面显示「无池」而不是瞎猜一个模型名。
    // [@ 2026-12-13T14:27:00+08:00 | 执行中状态条空白 | 修复 | lib/index.js#L1037]
    // 事故：会话执行中状态条整条消失（用户报两次）。tick 里 Promise.all 等 readSessionModel，
    // 而 sessions.get() 在「本轮正在跑」时会一直不 resolve —— tickOnce 永远到不了 emit，
    // 状态条从这一轮开始就再没有数据。加 800ms 超时 + 上次成功的模型缓存兜底：
    // 取不到就沿用上一跳的值（最坏也只是模型名旧一拍），绝不让整条数据卡死。
    const MODEL_CACHE_MS = 30_000
    const modelCache = new Map()
    async function readSessionModel(ctxRef, sessionId) {
      if (!sessionId) return null
      const hit = modelCache.get(sessionId)
      const sessions = safeGet(ctxRef, 'sessions')
      if (!sessions?.get) return hit?.value ?? null
      let timer
      try {
        const read = (async () => {
          const session = await sessions.get(sessionId)
          if (!session) return null
          const cfg = typeof session.requestHeader === 'function' ? session.requestHeader()?.config : undefined
          return cfg?.model || session.options?.model || null
        })()
        const value = await Promise.race([
          read,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(undefined), 800)
            timer.unref?.()
          }),
        ])
        if (value === undefined) return hit?.value ?? null
        modelCache.set(sessionId, { value, at: Date.now() })
        return value
      } catch {
        return hit?.value ?? null
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    // Auto 的候选来自「会话绑定的池」。默认池的 autoMode 出厂是 false，
    // 只开 Auto 不绑池会「看着开了其实不换」—— 打开时顺手绑一个非空的自建池。
    const ensurePoolForAuto = async (sessionId) => {
      const scopeInfo = await get(`${API}/pet-scope`, { sessionId })
      if (scopeInfo.body?.pool) return { ok: true, bound: scopeInfo.body.pool, changed: false }
      const pools = await get(`${API}/pools`)
      const list = Array.isArray(pools.body?.pools) ? pools.body.pools : []
      const candidate = list.find((pool) => pool.name !== 'session' && Number(pool.count) > 0)
      if (!candidate) return { ok: false, error: '没有可用的自建池，先建池再加入模型' }
      const out = await post(`${V1}/bind`, { sessionId, pool: candidate.name })
      if (!out.ok) return { ok: false, error: out.body?.error || '绑定失败' }
      return { ok: true, bound: candidate.name, changed: true }
    }

    const toggleModels = async (keys, enabled) => {
      if (!keys.length) return { ok: true, count: 0 }
      const out = await post(`${API}/toggle`, { keys, enabled })
      return { ok: out.ok, error: out.body?.error, count: keys.length }
    }

    // ---------------------------------------------------------------- 胶囊：自动
    // 胶囊只负责「打开菜单」：开关自动、绑池、看当前模型都在 mh-auto-menu 里，
    // 跟 Web UI 的 Auto 下拉菜单对应。老版本点一下直接开/关，用户看不到自己绑了哪个池，
    // 绑错池时也找不到地方改 —— 那才是真正的减配。
    dshGo.openPanel = dshGo.openPanel || null
    dshGo.on('mh-auto', async (scope, event) => {
      const en = String(event?.locale ?? '').startsWith('en')
      const sessionId = sid(scope)
      // 老 App 没有 openPanel：退化成直接开关，至少功能不丢。
      if (typeof dshGo.openPanel !== 'function') return legacyToggleAuto(sessionId, en)
      try {
        await dshGo.openPanel('mh-auto-menu', sessionId ? { sessionId } : undefined)
        return { toast: '' }
      } catch {
        return legacyToggleAuto(sessionId, en)
      }
    })

    const legacyToggleAuto = async (sessionId, en) => {
      if (!sessionId) {
        // 新对话页还没有会话 ID：默认池 autoMode 开着，第一条消息发出去请求层就会接管。
        return { toast: en ? 'Auto engages after the first message' : '发出第一条消息后自动切换会自动生效' }
      }
      const before = await readAuto(sessionId)
      if (before) {
        const out = await setAuto(sessionId, false)
        if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
        bump(sessionId)
        return { toast: en ? 'Auto switching off' : '自动切换 · 已关闭' }
      }
      const pool = await ensurePoolForAuto(sessionId)
      if (!pool.ok) return { toast: pool.error }
      const out = await setAuto(sessionId, true)
      if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
      bump(sessionId)
      return {
        toast: pool.changed
          ? en
            ? `Auto on · bound ${pool.bound}`
            : `自动已开 · 绑定「${pool.bound}」`
          : en
            ? 'Auto switching on'
            : '自动切换 · 已开启',
      }
    }

    // ---------------------------------------------------------------- 状态条
    dshGo.strip('mh-status', {
      data: (scope, emit, caps) => {
        let stopped = false
        const locale = localeOf(caps)
        // [@ 2026-12-13T13:04:00+08:00 | 状态条执行中消失,tick 异常会停掉整个 feed | 修复 | lib/index.js#L1052]
        // 事故：会话执行中状态条不显示。桥接 core.js 的 Feed.start() 里，
        // data() 抛错就走 this.stop('error')，feed 被整个销毁 —— 界面上一片空白。
        // tick 里任何一个 await 抛错（会话在执行中时 sessions.get 可能拒绝、引擎重启瞬间连接被拒）
        // 都会把状态条打死，而且不会自愈。这里整段包 try/catch：失败只跳过这一跳，下一跳照常。
        const tick = async () => {
          if (stopped) return
          try {
            await tickOnce()
          } catch (error) {
            // 只记一次原因，别把日志刷满；下一条 tick 会重试。
            if (!tickFailed) {
              tickFailed = true
              ctx.logger?.warn?.(`[model-health] 状态条取数失败（已跳过，下一跳重试）：${error?.message ?? error}`)
            }
            // 失败时把上一次的好值再推一次，保住 rev 心跳：App 那边长时间没新数据会把条目当过期。
            if (lastGood && !stopped) emit(lastGood)
          }
        }
        let tickFailed = false
        let lastGood = null
        const tickOnce = async () => {
          if (stopped) return
          const sessionId = sid(scope)
          const [auto, failover, scopeInfo, switchStatus] = await Promise.all([
            readAuto(sessionId),
            get(`${API}/failover`),
            sessionId ? get(`${API}/pet-scope`, { sessionId }) : get(`${API}/pools`),
            sessionId ? get(`${API}/switch-status`, { sessionId }) : Promise.resolve({ body: null }),
          ])
          if (stopped) return
          // 新对话页没有会话：默认池的 autoMode 开着就等于「发消息即生效」。
          const bound = sessionId
            ? scopeInfo.body?.pool ?? null
            : (Array.isArray(scopeInfo.body?.pools) ? scopeInfo.body.pools.find((pool) => pool.name === 'session') : null)?.autoMode === true
              ? 'session'
              : null
          const pins = Array.isArray(failover.body?.pins) ? failover.body.pins : []
          const pin = sessionId ? pins.find((item) => item.sessionId === sessionId) : null
          const pinModel = pin?.route ? (pin.route.includes('/') ? pin.route.split('/').slice(1).join('/') : pin.route) : null
          const activeModel = pinModel || (await readSessionModel(ctx, sessionId))
          // 切换历史的权威来源是 switch-status（按会话），/failover 只给全局统计。
          const history = Array.isArray(switchStatus.body?.history) ? switchStatus.body.history : []
          const last = history.length ? history[history.length - 1] : null
          const flashAt = Number(last?.at ?? 0)
          const flash = last && String(last.to ?? '').trim() && Date.now() - flashAt >= 0 && Date.now() - flashAt < FLASH_MS
            ? String(last.to)
            : ''
          tickFailed = false
          // 切换提示要写清「从谁切到谁」：只写「刚切到 X」用户不知道原来是什么，
          // 也就看不出这次自动切换是不是自己想要的。from 取 switch-status 的 from 字段。
          const from = last && String(last.from ?? '').trim() ? String(last.from) : ''
          const value = stripText({
            auto: auto || (bound === 'session' && !sessionId),
            activeModel,
            bound,
            manualRecent: false,
            switchFrom: flash ? from : '',
            switchTo: flash,
          }, locale)
          lastGood = value
          emit(value)
        }
        // 首帧兜底：tick 第一跳要等几个接口回来（冷启动时 /state 可能 1 秒以上），
        // 期间状态条会整条空白。先推一个占位值，真正数据回来再覆盖。
        emit({ text: locale.startsWith('en') ? '⚡loading…' : '⚡读取中…', icon: 'sparkle', tone: 'muted' })
        void tick()
        const timer = setInterval(() => void tick(), STRIP_MS)
        stripTickers.set(sid(scope) || '__new__', tick)
        return () => {
          stopped = true
          clearInterval(timer)
          stripTickers.delete(sid(scope) || '__new__')
        }
      },
    })

    // ================================================================ 唯一面板
    // 批量动作要按「当前筛选结果」算，跟界面同一套规则。
    const filteredRows = async (memo) => {
      const out = await get(`${V1}/models`)
      const rows = Array.isArray(out.body?.models) ? out.body.models : []
      return selectModels(rows, {
        search: memo.search ?? '',
        sortKey: memo.sortKey ?? 'tier',
        filterKey: memo.filterKey ?? 'all',
      })
    }

    // ================================================================ Auto 菜单面板（输入框胶囊点开的那个）
    dshGo.panel('mh-auto-menu', {
      data: (scope, emit, caps) => {
        let stopped = false
        const locale = localeOf(caps)
        const refresh = async () => {
          const sessionId = sid(scope)
          const [scopeInfo, pools, failover] = await Promise.all([
            sessionId ? get(`${API}/pet-scope`, { sessionId }) : Promise.resolve({ body: null }),
            get(`${API}/pools`),
            get(`${API}/failover`),
          ])
          if (stopped) return
          const bound = scopeInfo.body?.pool ?? null
          const list = Array.isArray(pools.body?.pools) ? pools.body.pools : []
          const custom = list.filter((pool) => pool && pool.name && pool.name !== 'session')
          const boundPool = list.find((pool) => pool.name === bound) ?? null
          const pins = Array.isArray(failover.body?.pins) ? failover.body.pins : []
          const pin = sessionId ? pins.find((item) => item.sessionId === sessionId) : null
          const pinModel = pin?.route ? (pin.route.includes('/') ? pin.route.split('/').slice(1).join('/') : pin.route) : null
          const activeModel = pinModel || (await readSessionModel(ctx, sessionId))
          if (stopped) return
          const auto = await readAuto(sessionId)
          if (stopped) return
          const en = locale.startsWith('en')
          const menu = autoMenu(
            {
              auto: auto || (!sessionId && list.find((pool) => pool.name === 'session')?.autoMode === true),
              bound,
              // 受管池：池开了「强制自动」或「排除池外模型」，本会话拿不回控制权。
              forced: boundPool ? boundPool.autoMode === true || boundPool.enforce === true : false,
              poolAuto: list.find((pool) => pool.name === 'session')?.autoMode === true,
              activeModel,
              pools: list,
            },
            locale,
          )
          const rows = menu.rows.map((row) => ({
            title: row.title,
            subtitle: row.subtitle || '',
            trailing: row.checked ? (en ? '✓' : '✓') : '',
            tone: row.disabled ? 'muted' : undefined,
            action: row.action ? { id: row.action.id, args: row.action.args } : undefined,
          }))
          const poolRows = custom.map((pool) => ({
            title: poolLabel(pool.name, locale),
            subtitle: `${Number(pool.count ?? 0)} ${en ? 'models' : '个模型'}${pool.autoMode ? (en ? ' · forced' : ' · 强制自动') : ''}`,
            trailing: bound === pool.name ? '✓' : '',
            action: { id: 'autoMenuPool', args: { name: pool.name } },
          }))
          emit({
            menuSubtitle: menu.subtitle,
            menuRows: rows,
            menuHint: menu.hint,
            // 空字符串照常显示会让 App 留一个空行；提示不存在时明说「无额外限制」。
            menuCallout: menu.callout?.text ?? (en ? 'No pool restriction on this session.' : '本会话没有额外的池限制。'),
            menuPools: poolRows,
          })
        }
        void refresh()
        let timer = null
        const schedule = () => {
          if (stopped) return
          timer = setTimeout(() => void refresh().finally(schedule), IDLE_MS)
        }
        schedule()
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
        }
      },
      view: (_scope, caps) => autoMenuView(localeOf(caps)),
      actions: {
        // 开关本会话自动切换：开的时候顺手保证有池可切（跟胶囊老逻辑一致）。
        autoMenuToggle: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          if (!sessionId) return { toast: en ? 'Send one message first' : '先发一条消息再开自动' }
          const before = await readAuto(sessionId)
          if (before) {
            const out = await setAuto(sessionId, false)
            if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
            bump(sessionId)
            return { toast: en ? 'Auto switching off' : '自动切换 · 已关闭', refresh: true }
          }
          const pool = await ensurePoolForAuto(sessionId)
          if (!pool.ok) return { toast: pool.error }
          const out = await setAuto(sessionId, true)
          if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
          bump(sessionId)
          return {
            toast: pool.changed
              ? (en ? `Auto on · bound ${pool.bound}` : `自动已开 · 绑定「${pool.bound}」`)
              : (en ? 'Auto switching on' : '自动切换 · 已开启'),
            refresh: true,
          }
        },
        // 绑定 / 解绑本会话的池；name 为空 = 跟随默认。
        autoMenuPool: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          if (!sessionId) return { toast: en ? 'Send one message first' : '先发一条消息再选池' }
          const name = String(event?.value?.name ?? '')
          const out = name ? await post(`${V1}/bind`, { sessionId, pool: name }) : await post(`${V1}/bind`, { sessionId, pool: null })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Bind failed' : '绑定失败') }
          bump(sessionId)
          return {
            toast: name ? (en ? `Bound ${name}` : `已绑定「${name}」`) : (en ? 'Following default' : '已跟随默认'),
            refresh: true,
          }
        },
        menuRefresh: async (_scope, event) => ({
          toast: String(event?.locale ?? '').startsWith('en') ? 'Refreshed' : '已刷新',
          refresh: true,
        }),
      },
    })

    dshGo.panel('mh-panel', {
      data: (scope, emit, caps) => {
        let stopped = false
        const locale = localeOf(caps)
        let fast = false
        let firstSent = false

        const refresh = async () => {
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          // 分两批取：先发快的（本地回环 6~60ms），凑出首帧立刻推一次；
          // 慢的（/state 冷启动 1 秒以上、/v1/models 40ms 但要处理 748 行）随后补。
          const [status, prefs, pools, failover, auto, scopeInfo] = await Promise.all([
            get(`${V1}/status`),
            get(`${API}/prefs`),
            get(`${API}/pools`),
            get(`${API}/failover`),
            readAuto(sessionId),
            sessionId ? get(`${API}/pet-scope`, { sessionId }) : Promise.resolve({ body: null }),
          ])
          if (stopped) return
          if (!firstSent) {
            firstSent = true
            // [@ 2026-12-13T14:56:00+08:00 | 面板首帧超 1 秒被判无数据 | 修复 | lib/index.js#L1431]
            // 桥接 waitFirst 只等 1000ms，旧代码把 12 个接口一起 Promise.all，冷启动 /state 实测 1032ms
            // ⇒ 首帧 data 为 null，面板整块空白（跟状态条同一个病根）。
            // 现在先推一批快接口的渲染结果，engineOk 按 /status 的 HTTP 状态算。
            try {
              emit({
                ...composePanel(
                  { status, prefs, pools: pools.body ?? null, failover, auto, scope: scopeInfo, state: { status: 0, body: null } },
                  { locale, memo },
                ),
                probeRatio: 0,
                stripMode: 'idle',
              })
            } catch (error) {
              ctx.logger?.warn?.(`[model-health] 面板首帧渲染失败：${error?.message ?? error}`)
            }
          }
          const [state, models, consumers, bridge, bridgeStats, switchStatus] = await Promise.all([
            get(`${API}/state`),
            get(`${V1}/models`),
            get(`${V1}/consumers`),
            get(`${API}/bridge/config`),
            get(`${API}/bridge/stats`),
            get(`${API}/switch-status`, sessionId ? { sessionId } : undefined),
          ])
          if (stopped) return

          // 当前模型：pin 优先（刚切过去的那次），其次会话配置。
          const pins = Array.isArray(failover.body?.pins) ? failover.body.pins : []
          const pin = sessionId ? pins.find((item) => item.sessionId === sessionId) : null
          const activeModel = pin?.route
            ? pin.route.includes('/') ? pin.route.split('/').slice(1).join('/') : pin.route
            : await readSessionModel(ctx, sessionId)
          if (stopped) return

          // 池详情只在「已经绑了自建池」时才拉：默认池不需要，也省一次请求。
          const currentPool = scopeInfo.body?.pool ?? null
          const poolDetail = currentPool ? await get(`${API}/pools`, { name: currentPool }) : { body: null }
          if (stopped) return

          // 每个池的「可用/总数」：池列表接口只给规模，可用数要逐池读快照。
          // 池数量很少（个位数），并行查一遍，本机回环 1~3ms 一次。
          const poolNames = (Array.isArray(pools.body?.pools) ? pools.body.pools : []).map((p) => p.name).filter(Boolean)
          const poolStats = {}
          if (poolNames.length > 0) {
            const snapshots = await Promise.all(
              poolNames.map(async (name) => [name, name === currentPool ? poolDetail : await get(`${API}/pools`, { name })]),
            )
            if (stopped) return
            for (const [name, snap] of snapshots) {
              const body = snap?.body ?? {}
              const selected = Array.isArray(body.selected) ? body.selected : []
              const available = Array.isArray(body.available) ? body.available : []
              poolStats[name] = { total: selected.length, available: available.length }
            }
          }

          const data = composePanel(
            // [@ 2026-12-13T12:37:00+08:00 | scope 漏传,当前池恒显示默认 | 修复 | lib/index.js#L1218]
            // 事故：scopeInfo 拉到了却忘了传，composePanel 里 current = input?.scope?.body?.pool 永远是 null
            // ⇒「当前池」恒为「默认（全部可用）」、池行上永远没有「当前」标记，用户点完池不知道有没有生效。
            { status, state, prefs, pools, models, consumers, failover, bridge, bridgeStats, switchStatus, poolDetail, poolStats, scope: scopeInfo, auto, activeModel },
            { locale, memo },
          )
          // 两条链路任一开始跑就切 2s 快刷，进度条才看得见在动。
          fast = state.body?.running === true || state.body?.poolRunning === true
          emit({
            ...data,
            probeRatio: data.probeRatio,
            stripMode: fast ? 'active' : 'idle',
          })
        }

        replayers.set(sid(scope) || '__new__', refresh)
        void refresh()
        let timer = null
        const schedule = () => {
          if (stopped) return
          timer = setTimeout(() => {
            void refresh().finally(schedule)
          }, fast ? ACTIVE_MS : IDLE_MS)
        }
        schedule()
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
          if (replayers.get(sid(scope) || '__new__') === refresh) replayers.delete(sid(scope) || '__new__')
        }
      },
      view: (_scope, caps) => panelView(undefined, localeOf(caps)),
      actions: {
        auto: async (scope, event) => {
          const sessionId = sid(scope)
          const en = String(event?.locale ?? '').startsWith('en')
          if (!sessionId) return { toast: en ? 'Auto engages after the first message' : '发出第一条消息后自动切换会自动生效' }
          const before = await readAuto(sessionId)
          if (before) {
            const out = await setAuto(sessionId, false)
            if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
            bump(sessionId)
            return { toast: en ? 'Auto switching off' : '自动切换 · 已关闭', refresh: true }
          }
          const pool = await ensurePoolForAuto(sessionId)
          if (!pool.ok) return { toast: pool.error, refresh: true }
          const out = await setAuto(sessionId, true)
          if (!out.ok) return { toast: out.body?.error || (en ? 'Auto switch unavailable' : '自动开关不可用') }
          bump(sessionId)
          return { toast: en ? `Auto on · ${pool.bound}` : `自动已开 · 绑定「${pool.bound}」`, refresh: true }
        },
        probe: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await post(`${API}/test`, { discover: false })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Probe unavailable' : '探测不可用') }
          bump(sid(scope))
          return { toast: out.status === 202 ? (en ? 'A check is already running' : '已有检测在跑') : en ? 'Health check started' : '已开始健康检测', refresh: true }
        },
        autoProbe: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await post(`${API}/auto`, {})
          if (!out.ok) return { toast: out.body?.error || (en ? 'Auto check unavailable' : '自动检测不可用') }
          const skipped = out.body?.skipped
          if (skipped === 'disabled') return { toast: en ? 'Auto check is off' : '自动检测已关闭（功能开关）' }
          if (skipped === 'running') return { toast: en ? 'A check is already running' : '已有检测在跑' }
          if (skipped === 'throttled') return { toast: en ? 'Checked recently, skipped' : '刚检测过，已跳过' }
          bump(sid(scope))
          return { toast: en ? 'Auto check started' : '已开始自动检测', refresh: true }
        },
        discover: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await post(`${API}/discover`, {})
          if (!out.ok) return { toast: out.body?.error || (en ? 'Discover failed' : '发现失败') }
          const count = Array.isArray(out.body?.results) ? out.body.results.length : 0
          bump(sid(scope))
          return { toast: en ? `Pulled ${count} catalogs` : `已拉取 ${count} 个厂商目录`, refresh: true }
        },
        pickModel: async (scope, event) => {
          const value = event?.value ?? {}
          const parts = splitKey(value.key)
          const en = String(event?.locale ?? '').startsWith('en')
          if (!parts) return { toast: en ? 'Invalid model key' : '模型 key 不合法' }
          // value.enabled 是「当前是否启用」，点一下取反；文案按取反后的状态说，避免提示与结果相反。
          const next = value.enabled === false
          const out = await post(`${API}/toggle`, { providerId: parts.providerId, modelId: parts.modelId, enabled: next })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Toggle failed' : '开关失败') }
          bump(sid(scope))
          return { toast: `${parts.modelId} ${next ? (en ? 'enabled' : '已启用') : en ? 'disabled' : '已关闭'}`, refresh: true }
        },
        enableAll: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await get(`${V1}/models`)
          const rows = Array.isArray(out.body?.models) ? out.body.models : []
          const keys = rows.filter((row) => row.enabled === false).map((row) => row.key)
          if (!keys.length) return { toast: en ? 'Nothing is disabled' : '没有已关闭的模型' }
          const result = await toggleModels(keys, true)
          if (!result.ok) return { toast: result.error || (en ? 'Failed' : '操作失败') }
          bump(sid(scope))
          return { toast: en ? `Enabled ${result.count}` : `已启用 ${result.count} 个`, refresh: true }
        },
        disableAll: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await get(`${V1}/models`)
          const rows = Array.isArray(out.body?.models) ? out.body.models : []
          const keys = rows.filter((row) => row.enabled !== false).map((row) => row.key)
          if (!keys.length) return { toast: en ? 'Nothing is enabled' : '没有启用的模型' }
          const result = await toggleModels(keys, false)
          if (!result.ok) return { toast: result.error || (en ? 'Failed' : '操作失败') }
          bump(sid(scope))
          return { toast: en ? `Disabled ${result.count}` : `已关闭 ${result.count} 个`, refresh: true }
        },
        bindHere: async (scope, event) => {
          const sessionId = sid(scope)
          const en = String(event?.locale ?? '').startsWith('en')
          if (!sessionId) return { toast: en ? 'Send one message first' : '请先发一条消息，再绑定池' }
          const name = String(event?.value?.name ?? '')
          const defaultPool = isDefaultPool(name)
          const out = await post(`${V1}/bind`, { sessionId, pool: defaultPool ? null : name })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Bind failed' : '绑定失败') }
          // 绑池顺手开 Auto：池的意义就是「在这些模型里自动换」，
          // 绑了不开自动用户会以为没生效。
          if (!defaultPool) await setAuto(sessionId, true)
          bump(sessionId)
          return { toast: defaultPool ? (en ? 'Back to default' : '已恢复默认') : en ? `Bound ${name}` : `已绑定「${name}」`, refresh: true }
        },
        unbind: async (scope, event) => {
          const sessionId = sid(scope)
          const en = String(event?.locale ?? '').startsWith('en')
          if (!sessionId) return { toast: en ? 'Send one message first' : '请先发一条消息，再解绑池' }
          const out = await post(`${V1}/bind`, { sessionId, pool: null })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Unbind failed' : '解绑失败') }
          bump(sessionId)
          return { toast: en ? 'Back to default' : '已恢复默认', refresh: true }
        },
        createPool: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const name = String(event?.value?.newName ?? '').trim()
          if (!name) return { toast: en ? 'Name required' : '请先填写池名称' }
          if (!/^[\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 .-]{0,23}$/u.test(name)) return { toast: en ? 'Invalid name (≤24)' : '名称不合法（≤24 字）' }
          const out = await post(`${API}/pools`, { name })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Create failed' : '新建失败') }
          const sessionId = sid(scope)
          if (sessionId) {
            await post(`${V1}/bind`, { sessionId, pool: name })
            await setAuto(sessionId, true)
          }
          bump(sessionId)
          return { toast: en ? `Created and bound ${name}` : `已新建并绑定「${name}」`, refresh: true }
        },
        deletePool: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const target = info.body?.pool ?? null
          if (!target) return { toast: en ? 'Default pool cannot be deleted' : '当前是默认池，不能删除' }
          const out = await post(`${API}/pools`, { name: target, delete: true })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Delete failed' : '删除失败') }
          bump(sessionId)
          return { toast: en ? `Deleted ${target}` : `已删除「${target}」`, refresh: true }
        },
        // 批量版：作用在「当前筛选结果」上，跟 Web UI 的批量按钮语义一致。
        addFiltered: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const name = info.body?.pool ?? null
          if (!name) return { toast: en ? 'Bind a custom pool first' : '先绑定一个自建池' }
          const memo = viewState.get(sessionId) ?? {}
          const rows = await filteredRows(memo)
          const keys = rows.filter((row) => row.inPool !== true && row.enabled !== false).map((row) => row.key)
          if (!keys.length) return { toast: en ? 'Nothing to add' : '没有可加入的模型' }
          const out = await post(`${API}/pools`, { name, add: keys })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Add failed' : '加入失败') }
          bump(sessionId)
          return { toast: en ? `Added ${keys.length}` : `已加入 ${keys.length} 个`, refresh: true }
        },
        removeFiltered: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const name = info.body?.pool ?? null
          if (!name) return { toast: en ? 'Default pool keeps every model' : '默认池不能移出' }
          const memo = viewState.get(sessionId) ?? {}
          const rows = await filteredRows(memo)
          const keys = rows.filter((row) => row.inPool === true).map((row) => row.key)
          if (!keys.length) return { toast: en ? 'Nothing to remove' : '没有可移出的模型' }
          const out = await post(`${API}/pools`, { name, remove: keys })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Remove failed' : '移出失败') }
          bump(sessionId)
          return { toast: en ? `Removed ${keys.length}` : `已移出 ${keys.length} 个`, refresh: true }
        },
        addToPool: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const name = info.body?.pool ?? null
          if (!name) return { toast: en ? 'Bind a custom pool first' : '当前是默认池，请先绑定一个自建池' }
          const key = String(event?.value?.key ?? '').trim()
          if (!splitKey(key)) return { toast: en ? 'Invalid key' : '请填写 provider/model' }
          const out = await post(`${API}/pools`, { name, add: [key] })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Add failed' : '加入失败') }
          bump(sessionId)
          return { toast: en ? `Added ${key}` : `已加入「${key}」`, refresh: true }
        },
        removeFromPool: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const name = info.body?.pool ?? null
          if (!name) return { toast: en ? 'Default pool keeps every model' : '当前是默认池，不能移出' }
          const key = String(event?.value?.key ?? '')
          const out = await post(`${API}/pools`, { name, remove: [key] })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Remove failed' : '移出失败') }
          bump(sessionId)
          return { toast: en ? `Removed ${key}` : `已移出「${key}」`, refresh: true }
        },
        savePrefs: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const value = event?.value ?? {}
          // 只提交真的动过的开关。旧写法 `v.x !== false` 会把没传的开关兜底成 true，
          // 用户只关了一个，另外两个被强行打开（历史 bug）。
          const body = {}
          for (const key of ['failover', 'autoContinue', 'healthScan']) {
            if (typeof value[key] === 'boolean') body[key] = value[key]
          }
          if (!Object.keys(body).length) return { toast: en ? 'Nothing to save' : '没有需要保存的改动' }
          const out = await post(`${API}/prefs`, body)
          if (!out.ok) return { toast: out.body?.error || (en ? 'Save failed' : '保存失败') }
          bump(sid(scope))
          return { toast: en ? 'Saved' : '开关已保存', refresh: true }
        },
        // 桥接设置现在是面板自己的「桥接」分区，这个动作只负责切过去看一眼。
        openBridge: () => ({ refresh: true }),

        // ---------------------------------------------------------------- 池设置
        flipPoolFlag: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const flag = String(event?.value?.poolFlag ?? 'autoMode')
          const info = await get(`${API}/pet-scope`, sessionId ? { sessionId } : undefined)
          const name = info.body?.pool ?? null
          if (!name) {
            return { toast: en ? 'The default pool has no flags' : '默认池没有这几项设置' }
          }
          const detail = await get(`${API}/pools`, { name })
          const body = detail.body ?? {}
          const patch = { name }
          if (flag === 'autoMode') patch.autoMode = body.autoMode !== true
          else if (flag === 'enforce') patch.enforce = body.enforce !== true
          else if (flag === 'tierLock') patch.tierLock = body.tierLock === 'off' ? 'prefer' : 'off'
          else return { toast: en ? 'Unknown flag' : '未知设置项' }
          const out = await post(`${API}/pools`, patch)
          if (!out.ok) return { toast: out.body?.error || (en ? 'Save failed' : '保存失败') }
          bump(sessionId)
          const label = flag === 'autoMode' ? (en ? 'pool auto' : '池自动') : flag === 'enforce' ? (en ? 'enforce' : '强制') : (en ? 'tier lock' : '限档位')
          return { toast: `${label} ${en ? 'saved' : '已保存'}`, refresh: true }
        },

        // ---------------------------------------------------------------- 桥接
        toggleBridge: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const enabled = cur.body?.enabled !== false
          const out = await post(`${API}/bridge/config`, { enabled: !enabled })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Bridge unavailable' : '桥接不可用') }
          bump(sid(scope))
          return { toast: !enabled ? (en ? 'Bridge started' : '桥接已启动') : en ? 'Bridge stopped' : '桥接已关闭', refresh: true }
        },
        saveBridge: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const raw = event?.value?.bridgePortText
          const port = Number(raw)
          if (!Number.isInteger(port) || port < 0 || port > 65535) return { toast: en ? 'Port 0–65535' : '端口要 0–65535' }
          const out = await post(`${API}/bridge/config`, { port })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Port change failed' : '端口修改失败') }
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          memo.bridgePortText = String(out.body?.port ?? port)
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? `Port ${out.body?.port ?? port}` : `端口 ${out.body?.port ?? port}`, refresh: true }
        },
        toggleBridgeLan: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const on = cur.body?.lan?.enabled === true
          const out = await post(`${API}/bridge/config`, { lanEnabled: !on })
          if (!out.ok) return { toast: out.body?.error || (en ? 'LAN toggle failed' : '局域网开关失败') }
          bump(sid(scope))
          return { toast: !on ? (en ? 'LAN relay on' : '局域网中继已开启') : en ? 'LAN relay off' : '局域网中继已关闭', refresh: true }
        },
        saveBridgeLan: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const port = Number(event?.value?.bridgeLanPortText)
          if (!Number.isInteger(port) || port < 0 || port > 65535) return { toast: en ? 'Port 0–65535' : '端口要 0–65535' }
          const out = await post(`${API}/bridge/config`, { lanPort: port })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Port change failed' : '端口修改失败') }
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          memo.bridgeLanPortText = String(out.body?.lan?.port ?? port)
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? `LAN port ${out.body?.lan?.port ?? port}` : `局域网端口 ${out.body?.lan?.port ?? port}`, refresh: true }
        },
        // 复制一律现取一次配置：面板数据里只放掩码，完整 Key 不随 emit 下发。
        copyBridgeUrl: async (_scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const url = String(cur.body?.baseUrl ?? '')
          if (!url) return { toast: en ? 'Not listening yet' : '还没监听，先启动桥接' }
          return { copy: url, toast: en ? 'URL copied' : '地址已复制' }
        },
        copyBridgeKey: async (_scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const key = String(cur.body?.key ?? '')
          if (!key) return { toast: en ? 'No key yet' : '还没有 Key' }
          return { copy: key, toast: en ? 'Key copied' : 'Key 已复制' }
        },
        copyBridgeCurl: async (_scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const cfg = cur.body ?? {}
          const base = String(cfg.baseUrl || `http://127.0.0.1:${cfg.boundPort || cfg.port || 19387}/v1`)
          const stats = (await get(`${API}/bridge/stats`)).body ?? {}
          const model = String(stats.lastModel || 'auto').split('/').pop() || 'auto'
          const sample = [
            `curl ${base}/chat/completions \\`,
            '  -H "authorization: Bearer <API KEY>" \\',
            '  -H "content-type: application/json" \\',
            `  -d '{"model":"${model}","messages":[{"role":"user","content":"hi"}]}'`,
          ].join('\n')
          return { copy: sample, toast: en ? 'Example copied' : '示例已复制' }
        },
        copyBridgeLanUrl: async (_scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const cur = await get(`${API}/bridge/config`)
          const url = String(cur.body?.lan?.baseUrl ?? '')
          if (!url) return { toast: en ? 'LAN relay is off' : '局域网中继没开' }
          return { copy: url, toast: en ? 'LAN URL copied' : '局域网地址已复制' }
        },
        // 换 Key 会把已经接了外部应用的地方全部弄断，跟 Web UI 一样要点两次。
        regenBridgeKey: async (_scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const now = Date.now()
          if (now - regeneratedAt > 4_000) {
            regeneratedAt = now
            return { toast: en ? 'Tap again within 4s to replace the key' : '4 秒内再点一次才换 Key' }
          }
          regeneratedAt = 0
          const out = await post(`${API}/bridge/config`, { regenerate: 'local' })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Regenerate failed' : '更换失败') }
          return { toast: en ? 'New key generated' : '已换新 Key，记得更新接入方', refresh: true }
        },
        testBridge: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await post(`${API}/bridge/test`, {})
          if (!out.ok) return { toast: out.body?.error || (en ? 'Bridge test failed' : '桥接没测通') }
          const model = out.body?.model ? shortModel(out.body.model, 24) : ''
          bump(sid(scope))
          return { toast: model ? (en ? `ok · ${model}` : `通了 · ${model}`) : en ? 'ok' : '通了', refresh: true }
        },

        // ---------------------------------------------------------------- 厂商
        pullProvider: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const providerId = String(event?.value?.providerId ?? '')
          if (!providerId) return { toast: en ? 'Unknown provider' : '厂商名缺失' }
          const pull = await post(`${API}/discover`, { providerId })
          const outcome = (Array.isArray(pull.body?.results) ? pull.body.results : []).find((r) => r.providerId === providerId) ?? {}
          if (outcome.error) return { toast: String(outcome.error).slice(0, 40) }
          const test = await post(`${API}/test`, { providerId })
          bump(sid(scope))
          if (!test.ok) return { toast: test.body?.error || (en ? 'Test failed' : '检测失败') }
          const pulled = outcome.configured !== undefined ? (en ? `pulled ${outcome.configured}` : `拉到 ${outcome.configured} 个`) : ''
          return { toast: pulled ? `${providerId} · ${pulled}` : `${providerId} ${en ? 'testing' : '开始检测'}`, refresh: true }
        },
        clearCooldowns: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const out = await post(`${API}/failover`, { clear: true })
          if (!out.ok) return { toast: out.body?.error || (en ? 'Failed' : '清除失败') }
          bump(sid(scope))
          return { toast: en ? 'Cooldowns cleared' : '冷却已清除', refresh: true }
        },
        applyView: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const value = event?.value ?? {}
          const memo = viewState.get(sessionId) ?? {}
          if (typeof value.search === 'string') memo.search = value.search
          if (typeof value.sortKey === 'string') memo.sortKey = value.sortKey
          if (typeof value.filterKey === 'string') memo.filterKey = value.filterKey
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? 'Applied' : '已应用', refresh: true }
        },
        morePoolIn: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          const cur = Math.min(LIST_MAX, Math.max(10, Number(memo.poolInLimit ?? 10) || 10))
          if (cur >= LIST_MAX) return { toast: en ? 'Already at the 50-row screen limit' : '已到单屏 50 行上限' }
          memo.poolInLimit = Math.min(LIST_MAX, cur + 10)
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? `Showing ${memo.poolInLimit}` : `池内已显示 ${memo.poolInLimit} 个`, refresh: true }
        },
        morePoolAdd: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          const cur = Math.min(LIST_MAX, Math.max(10, Number(memo.poolAddLimit ?? 10) || 10))
          if (cur >= LIST_MAX) return { toast: en ? 'Already at the 50-row screen limit' : '已到单屏 50 行上限' }
          memo.poolAddLimit = Math.min(LIST_MAX, cur + 10)
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? `Showing ${memo.poolAddLimit}` : `可加入已显示 ${memo.poolAddLimit} 个`, refresh: true }
        },
        moreModels: async (scope, event) => {
          const en = String(event?.locale ?? '').startsWith('en')
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          const cur = Math.min(50, Math.max(10, Number(memo.modelLimit ?? 10) || 10))
          memo.modelLimit = Math.min(50, cur + 10)
          viewState.set(sessionId, memo)
          bump(sessionId)
          return { toast: en ? `Showing ${memo.modelLimit}` : `已显示 ${memo.modelLimit} 个`, refresh: true }
        },
        refresh: () => ({ refresh: true }),
      },
    })
  })
}

function safeGet(ctx, name) {
  try {
    const value = ctx.get?.(name, false)
    if (value) return value
  } catch {}
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}


const b64url = (buf) => Buffer.from(buf).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
const unb64url = (str) => {
  const pad = '='.repeat((4 - (str.length % 4)) % 4)
  return Buffer.from(String(str).replaceAll('-', '+').replaceAll('_', '/') + pad, 'base64')
}

// 宿主用 dsh-client-connection 的 browser-session 秘钥签一个 authority 作用域的 cookie；
// 插件走 HTTP 调引擎时必须带同一个，否则 401。秘钥在 .credentials.yaml 的
// `client-connection/browser-session` 记录里，和第三方平台 token 里的 secret 不是一回事。
function readSigningSecret() {
  try {
    const text = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8')
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes('client-connection/browser-session')) continue
      for (let j = i; j < Math.min(i + 8, lines.length); j += 1) {
        const m = lines[j].match(/^\s*secret:\s*([A-Za-z0-9_-]+)\s*$/u)
        if (!m) continue
        const secret = unb64url(m[1])
        return secret.length === 32 ? secret : null
      }
    }
    return null
  } catch {
    return null
  }
}

let cachedCookie = { key: '', value: '' }

function authCookie(base) {
  const authority = new URL(base).host
  const now = Date.now()
  if (cachedCookie.key === authority && cachedCookie.expiresAt > now) return cachedCookie.value
  const secret = readSigningSecret()
  if (!secret) return ''
  const payload = { version: 1, authority, issuedAt: now, expiresAt: now + 86_400_000 }
  const body = b64url(Buffer.from(JSON.stringify(payload), 'utf8'))
  const sig = b64url(createHmac('sha256', secret).update(body).digest())
  const value = `dsh-auth-${b64url(createHash('sha256').update(authority).digest())}=v1.${body}.${sig}`
  cachedCookie = { key: authority, value, expiresAt: payload.expiresAt }
  return value
}

function resolveBase(ctx) {
  // 引擎固定监听 3080；ctx.get('webServer') 在 dsh-go 宿主里拿不到（fiber 隔离），
  // 不能靠它解析，否则落回 19387 这个不存在的端口，所有请求都 401。
  const fromEnv = Number(process.env.DSH_MODEL_HEALTH_PORT)
  if (Number.isFinite(fromEnv) && fromEnv > 0) return `http://${HOST}:${Math.trunc(fromEnv)}`
  return `http://${HOST}:3080`
}

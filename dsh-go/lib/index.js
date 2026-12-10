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

// 档位排序权重，与引擎 lib/rank.js 的 TIERS 一致：
// unknown < weak < light < standard < good < strong。
// 写错档位名会让「按档位排」把轻量模型排到最强的前面（历史 bug）。
export const TIER_RANK = Object.freeze({ strong: 5, good: 4, standard: 3, light: 2, weak: 1, unknown: 0 })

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

  let view = models.slice()
  if (needle) {
    view = view.filter((row) => `${row.name ?? ''} ${row.model ?? ''} ${row.provider ?? ''}`.toLowerCase().includes(needle))
  }
  if (filterKey === 'usable') view = view.filter((row) => row.usable === true)
  else if (filterKey === 'off') view = view.filter((row) => row.enabled === false)

  if (sortKey === 'latency') view.sort((a, b) => (a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9))
  else if (sortKey === 'name') view.sort((a, b) => String(a.name ?? a.model).localeCompare(String(b.name ?? b.model)))
  else view.sort((a, b) => (TIER_RANK[b.tier] ?? 0) - (TIER_RANK[a.tier] ?? 0))

  const usableCount = models.filter((row) => row.usable === true).length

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
    engineOk: input?.state?.ok === true,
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
    flashText: flashing ? (en ? `Switched to ${shortModel(lastSwitch.to, 20)}` : `刚切到 ${shortModel(lastSwitch.to, 20)}`) : '',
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
    probeCurrent: running ? current_ || (en ? 'working…' : '检测中…') : '',
    lastRunText: state.lastRunAt ? timeText(state.lastRunAt, locale) : '—',

    modelRows: view.slice(0, 10).map((row) => ({
      title: row.name || row.model,
      subtitle: `${row.provider ?? '?'} · ${row.tier ?? '?'} · ${row.latencyMs ? row.latencyMs + 'ms' : '—'}`,
      trailing: row.enabled === false ? (en ? 'off' : '关') : row.usable ? (en ? 'usable' : '可用') : (en ? 'down' : '不可用'),
      tone: row.enabled === false ? 'muted' : TONE_OF_STATE[row.state] ?? 'muted',
      action: { id: 'pickModel', args: { key: row.key, enabled: row.enabled !== false } },
    })),
    viewHint: needle || filterKey !== 'all' ? (en ? `Filtered: ${view.length}` : `已筛选：${view.length} 个`) : '',
    sortKey,
    filterKey,
    search: String(memo.search ?? ''),

    poolRows: poolList.map((pool) => ({
      title: poolLabel(pool.name, locale),
      subtitle: [
        en ? `${pool.count} models` : `${pool.count} 个模型`,
        pool.autoMode ? (en ? 'pool-auto' : '池自动') : '',
        pool.enforce ? (en ? 'force' : '强制') : '',
      ]
        .filter(Boolean)
        .join(' · '),
      trailing: pool.name === current ? (en ? 'current' : '当前') : '',
      action: { id: 'bindHere', args: { name: pool.name } },
    })),
    inPoolRows: (Array.isArray(input?.poolDetail?.body?.selected) ? input.poolDetail.body.selected : [])
      .slice(0, 12)
      .map((key) => ({
        title: key,
        subtitle: en ? 'in pool · tap to remove' : '在池内 · 点按移出',
        action: { id: 'removeFromPool', args: { key } },
      })),
    addableRows: (() => {
      const selected = new Set(Array.isArray(input?.poolDetail?.body?.selected) ? input.poolDetail.body.selected : [])
      const candidates = Array.isArray(input?.poolDetail?.body?.candidates) ? input.poolDetail.body.candidates : []
      return candidates
        .filter((item) => !selected.has(item.key))
        .slice(0, 12)
        .map((item) => ({
          title: item.model ?? item.key,
          subtitle: `${item.provider ?? ''}${item.usable ? (en ? ' · usable' : ' · 可用') : ''}`,
          trailing: en ? 'add' : '加入',
          action: { id: 'addToPool', args: { key: item.key } },
        }))
    })(),

    failover: prefs.failover !== false,
    autoContinue: prefs.autoContinue !== false,
    healthScan: prefs.healthScan !== false,

    bridgeText: bridge.enabled === false ? (en ? 'off' : '已关闭') : `${bridge.port ?? '?'}${bridge.lan?.enabled ? ' · LAN ' + (bridge.lan?.port ?? '?') : ''}`,
    bridgeCalls: Number(bridgeStats.calls ?? 0),
    bridgeFailed: Number(bridgeStats.failed ?? 0),

    consumerCount: consumers.length,
    consumerRows: consumers.slice(0, 6).map((item) => `${item.id ?? item.label ?? '?'} · ${item.channel ?? ''}`),
    cooldownCount: cooldowns.length,
    cooldownRows: cooldowns
      .slice(0, 6)
      .map((item) => `${item?.route ?? '?'} · ${item?.until ? timeText(item.until, locale) : ''}`),
  }
}

// 面板视图。纯函数：同一份 data 永远画出同一棵树，方便 test/ 断言。
export function panelView(data = {}, locale = 'zh-CN') {
  const en = String(locale).startsWith('en')
  const t = (zh, e) => (en ? e : zh)
  const d = data
  const bind = (key) => ({ $: `data.${key}` })
  return {
    v: 2,
    type: 'stack',
    title: t('模型健康', 'Model health'),
    children: [
      // 引擎不在时，下面每一个数字都没有意义 —— 先把它顶到最前面说清楚
      ...(d.engineOk === false
        ? [
            {
              type: 'callout',
              tone: 'bad',
              text: t(
                '读不到健康引擎。请确认 dsh-model-health 已装进同一个引擎并重启过。',
                'Cannot reach the health engine. Make sure dsh-model-health is installed in this engine and restarted.',
              ),
            },
          ]
        : []),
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
      {
        type: 'actions',
        items: [
          { label: t('自动开/关', 'Toggle auto'), action: 'auto' },
          { label: t('健康检测', 'Check now'), action: 'probe' },
          { label: t('自动检测', 'Auto check'), action: 'autoProbe' },
          { label: t('刷新', 'Refresh'), action: 'refresh' },
        ],
      },
      {
        type: 'accordion',
        expanded: false,
        items: [
          {
            label: t('模型（点按开关）', 'Models (tap to toggle)'),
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
                ],
              },
              { type: 'actions', items: [{ label: t('应用搜索/排序/筛选', 'Apply'), action: 'applyView' }] },
              { type: 'text', tone: 'muted', text: bind('viewHint') },
              { type: 'list', items: bind('modelRows') },
              {
                type: 'actions',
                items: [
                  { label: t('全部启用', 'Enable all'), action: 'enableAll' },
                  { label: t('全部关闭', 'Disable all'), action: 'disableAll' },
                  { label: t('发现模型', 'Discover'), action: 'discover' },
                ],
              },
            ],
          },
          {
            label: t('模型池', 'Model pools'),
            children: [
              { type: 'text', tone: 'muted', text: t('点池名即绑定到当前会话', 'Tap a pool to bind this session') },
              { type: 'list', items: bind('poolRows') },
              {
                type: 'collapsible',
                label: t('池内模型（点按移出）', 'In pool (tap to remove)'),
                expanded: false,
                children: [{ type: 'list', items: bind('inPoolRows') }],
              },
              {
                type: 'collapsible',
                label: t('可加入的模型（点按加入）', 'Candidates (tap to add)'),
                expanded: false,
                children: [{ type: 'list', items: bind('addableRows') }],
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
            ],
          },
          {
            label: t('功能开关', 'Switches'),
            children: [
              { type: 'toggle', label: t('自动切换（failover）', 'Failover'), bind: 'data.failover' },
              { type: 'toggle', label: t('自动续写', 'Auto continue'), bind: 'data.autoContinue' },
              { type: 'toggle', label: t('健康检测', 'Health scan'), bind: 'data.healthScan' },
              { type: 'actions', items: [{ label: t('保存开关', 'Save'), action: 'savePrefs' }] },
            ],
          },
          {
            label: t('OpenAI 兼容桥接', 'OpenAI bridge'),
            children: [
              { type: 'keyValue', items: [[t('监听', 'Listening'), bind('bridgeText')], [t('失败调用', 'Failed calls'), bind('bridgeFailed')]] },
              { type: 'metric', label: t('桥接调用', 'Bridge calls'), value: bind('bridgeCalls') },
              { type: 'actions', items: [{ label: t('打开桥接设置', 'Bridge settings'), action: 'openBridge' }] },
            ],
          },
          {
            label: t('自动切换历史', 'Switch history'),
            children: [
              { type: 'keyValue', items: [[t('最近一次', 'Latest'), bind('lastSwitchText')], [t('本会话已切换', 'This session'), bind('switchCount')]] },
              { type: 'text', tone: 'muted', text: bind('recordText') },
              { type: 'list', items: bind('switchRows') },
            ],
          },
          {
            label: t('接入方与冷却', 'Consumers & cooldowns'),
            children: [
              { type: 'metric', label: t('接入方数量', 'Consumers'), value: bind('consumerCount') },
              { type: 'list', items: bind('consumerRows') },
              { type: 'metric', label: t('冷却中', 'Cooling down'), value: bind('cooldownCount') },
              { type: 'list', items: bind('cooldownRows') },
              { type: 'actions', items: [{ label: t('清除冷却', 'Clear cooldowns'), action: 'clearCooldowns' }] },
            ],
          },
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
  if (input?.flashText) return { text: shortModel(input.flashText, 24), icon: 'sparkle', tone: 'good' }
  return { text: `⚡${shortModel(model, 14)}`, icon: 'sparkle', tone: 'good' }
}

export function apply(ctx) {
  // 只 inject dshGo：界面必须无条件出现。引擎连不上时面板会说「读不到健康引擎」，
  // 这比整个插件不注册、用户找不到入口要好判断。
  ctx.inject(['dshGo'], (ctx) => {
    const dshGo = ctx.dshGo
    const engine = createEngine({ base: resolveBase(ctx) })
    const base = engine.base

    const sid = (scope) => String(scope?.sessionId ?? '')
    const localeOf = (caps) => String(caps?.locale ?? 'zh-CN')

    // 视图输入（搜索 / 排序 / 筛选）的会话级记忆：action 写入，data 读取。
    const viewState = new Map()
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
    async function readSessionModel(ctxRef, sessionId) {
      const sessions = safeGet(ctxRef, 'sessions')
      if (!sessions?.get) return null
      try {
        const session = await sessions.get(sessionId)
        if (!session) return null
        const cfg = typeof session.requestHeader === 'function' ? session.requestHeader()?.config : undefined
        const model = cfg?.model || session.options?.model || ''
        return model || null
      } catch {
        return null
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
    dshGo.on('mh-auto', async (scope, event) => {
      const sessionId = sid(scope)
      const en = String(event?.locale ?? '').startsWith('en')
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
    })

    // ---------------------------------------------------------------- 状态条
    dshGo.strip('mh-status', {
      data: (scope, emit, caps) => {
        let stopped = false
        const locale = localeOf(caps)
        const tick = async () => {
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
          emit(stripText({
            auto: auto || (bound === 'session' && !sessionId),
            activeModel,
            bound,
            manualRecent: false,
            flashText: flash ? (locale.startsWith('en') ? `Switched to ${flash}` : `刚切到${flash}`) : '',
          }, locale))
        }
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
    dshGo.panel('mh-panel', {
      data: (scope, emit, caps) => {
        let stopped = false
        const locale = localeOf(caps)
        let fast = false

        const refresh = async () => {
          const sessionId = sid(scope)
          const memo = viewState.get(sessionId) ?? {}
          const [status, state, prefs, pools, models, consumers, failover, bridge, bridgeStats, switchStatus, auto, scopeInfo] =
            await Promise.all([
              get(`${V1}/status`),
              get(`${API}/state`),
              get(`${API}/prefs`),
              get(`${API}/pools`),
              get(`${V1}/models`),
              get(`${V1}/consumers`),
              get(`${API}/failover`),
              get(`${API}/bridge/config`),
              get(`${API}/bridge/stats`),
              get(`${API}/switch-status`, sessionId ? { sessionId } : undefined),
              readAuto(sessionId),
              sessionId ? get(`${API}/pet-scope`, { sessionId }) : Promise.resolve({ body: null }),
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

          const data = composePanel(
            { status, state, prefs, pools, models, consumers, failover, bridge, bridgeStats, switchStatus, poolDetail, auto, activeModel },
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
        // 桥接设置就在本页「OpenAI 兼容桥接」这一组里，按钮只负责把它推到眼前
        openBridge: () => ({ refresh: true }),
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

function resolveBase(ctx) {
  // 端口可以按宿主改：DSH_MODEL_HEALTH_PORT 优先，其次读 webServer 的监听地址。
  const fromEnv = Number(process.env.DSH_MODEL_HEALTH_PORT)
  if (Number.isFinite(fromEnv) && fromEnv > 0) return `http://${HOST}:${Math.trunc(fromEnv)}`
  const ws = safeGet(ctx, 'webServer')
  const port = Number(ws?.port ?? ws?.server?.address?.()?.port)
  if (Number.isFinite(port) && port > 0) return `http://${HOST}:${Math.trunc(port)}`
  return `http://${HOST}:${DEFAULT_PORT}`
}

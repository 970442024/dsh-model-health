window.__ModuleLoader__.load({
  id: 'dsh-model-health',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'model-health'
    const API = (() => {
      try {
        return new URL('api/model-health', document.baseURI).pathname
      } catch {
        return '/api/model-health'
      }
    })()

    const DICT = {
      zh: {
        nav: '模型健康',
        title: '模型健康',
        subtitle:
          '点「一键检测」拉取各厂商的模型列表、按上游填好上下文等参数并逐个验证连通性；不可用的模型会自动关闭，不会出现在输入框的模型选择器里。打开本页不会自动检测。',
        testAll: '一键检测',
        testing: '检测中…',
        testingProgress: '检测中 {done}/{total}',
        preparing: '正在拉取模型列表…',
        enabledCount: '已启用 {enabled}/{total}',
        progText: '已检测 {done}/{total} · {pct}%',
        progCurrent: '正在检测 {current}',
        progElapsed: '已用 {elapsed}',
        progDone: '检测完成：{done}/{total}，用时 {elapsed}',
        refresh: '刷新',
        never: '尚未检测',
        lastRun: '上次检测：{time}',
        providerOk: '{ok}/{total} 可用',
        providerEmpty: '该厂商未提供模型目录',
        providerError: '读取模型目录失败：{message}',
        pull: '拉取配置',
        pullAndTest: '检测',
        pulling: '拉取中…',
        pulled: '已按上游配置 {count} 个模型',
        pulledDropped: '，移除 {count} 个上游不存在的模型',
        manual: '手动',
        stateOk: '可用',
        stateInvalid: '不可用',
        stateThrottled: '限流',
        stateTimeout: '超时',
        stateError: '异常',
        stateUnknown: '未检测',
        stateUnchecked: '未检测（无密钥）',
        enabled: '已启用',
        disabled: '已关闭',
        loadFailed: '加载失败：{message}',
        empty: '没有可检测的模型',
        ctxWindow: '上下文 {n}',
        pullHint: '该厂商还没有配置模型：点「拉取配置」会按上游自动填入模型与上下文等参数。',
        autoNote: '新会话时会在节流窗口内自动检测一次（当前 {minutes} 分钟）。',
        addTitle: '想新增别的厂商？',
        addHint:
          '设置 → 模型 → 顶部「添加模型提供商」：可选内置的第三方目录（OpenAI、Anthropic、Kimi 等），或选「自定义模型 API」直接填地址与协议，该表单自带拉取模型列表。添加后它会出现在上面的列表里，并按同样方式自动检测与开关。',
      },
      en: {
        nav: 'Model Health',
        title: 'Model Health',
        subtitle:
          'Press “Test all” to pull each provider’s model list, fill in context and other parameters from the vendor, and verify connectivity. Models that fail are switched off and stay out of the picker. Opening this page never tests anything.',
        testAll: 'Test all',
        testing: 'Testing…',
        testingProgress: 'Testing {done}/{total}',
        preparing: 'Listing models…',
        enabledCount: 'Enabled {enabled}/{total}',
        progText: 'Tested {done}/{total} · {pct}%',
        progCurrent: 'Testing {current}',
        progElapsed: 'Elapsed {elapsed}',
        progDone: 'Finished: {done}/{total} in {elapsed}',
        refresh: 'Refresh',
        never: 'Not tested yet',
        lastRun: 'Last test: {time}',
        providerOk: '{ok}/{total} reachable',
        providerEmpty: 'This provider advertises no models',
        providerError: 'Could not read the model catalog: {message}',
        pull: 'Pull config',
        pullAndTest: 'Test',
        pulling: 'Pulling…',
        pulled: 'Configured {count} models from upstream',
        pulledDropped: ', removed {count} models upstream no longer lists',
        manual: 'manual',
        stateOk: 'OK',
        stateInvalid: 'Rejected',
        stateThrottled: 'Rate limited',
        stateTimeout: 'Timeout',
        stateError: 'Error',
        stateUnknown: 'Untested',
        stateUnchecked: 'Unchecked (no key)',
        enabled: 'Enabled',
        disabled: 'Off',
        loadFailed: 'Load failed: {message}',
        empty: 'No models to test',
        ctxWindow: 'ctx {n}',
        pullHint: 'This provider has no models configured yet: “Pull config” fills them in from upstream, context window included.',
        autoNote: 'A new session also triggers one throttled test (every {minutes} min).',
        addTitle: 'Adding another provider?',
        addHint:
          'Every provider needs its own adapter plugin; a config entry alone cannot introduce one. Install that vendor’s adapter from the plugin market and it shows up in the list above, where it is pulled and tested the same way.',
      },
    }

    const CSS = `
.mh-root { display:flex; flex-direction:column; gap:16px; color: var(--dsw-alias-label-primary); }
.mh-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px; flex-wrap:wrap; }
.mh-title { font-size:15px; font-weight:600; line-height:1.4; }
.mh-sub { margin-top:4px; font-size:12px; line-height:1.6; color: var(--dsw-alias-label-tertiary); max-width:56ch; }
.mh-meta { margin-top:6px; font-size:11px; color: var(--dsw-alias-label-tertiary); }
.mh-actions { display:flex; gap:8px; flex:none; }
.mh-btn { height:30px; padding:0 14px; border-radius:9px; font-size:12px; font-weight:500; cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.mh-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.mh-btn:disabled { opacity:.55; cursor:default; }
.mh-btn-primary { border-color: transparent; background: var(--dsw-static-deepseek-500, #4d6bfe); color: #fff; }
.mh-btn-primary:hover:not(:disabled) { background: var(--dsw-static-deepseek-600, #3f5ae0); }
.mh-btn-sm { height:26px; padding:0 10px; font-size:11px; }
.mh-card { border:1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); border-radius:13px; overflow:hidden; }
.mh-card-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px;
  background: var(--dsw-alias-bg-layer-2); border-bottom:1px solid var(--dsw-alias-border-l1); flex-wrap:wrap; }
.mh-provider { font-size:13px; font-weight:600; }
.mh-pmeta { font-size:11px; color: var(--dsw-alias-label-tertiary); margin-top:3px; line-height:1.5; }
.mh-row { display:flex; align-items:center; gap:12px; padding:10px 14px; border-top:1px solid var(--dsw-alias-border-l1); }
.mh-row:first-of-type { border-top:none; }
.mh-model { flex:1; min-width:0; }
.mh-model-name { font-size:13px; line-height:1.4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-model-id { margin-top:2px; font-size:11px; color: var(--dsw-alias-label-tertiary);
  font-family: var(--dsh-font-family-code, ui-monospace, monospace); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mh-badge { font-size:11px; padding:2px 8px; border-radius:999px; white-space:nowrap; border:1px solid transparent; flex:none; }
.mh-ok { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
.mh-bad { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.mh-warn { color: var(--dsw-alias-state-warn-primary, #d88600); border-color: var(--dsw-alias-state-warn-primary, #d88600); }
.mh-unknown { color: var(--dsw-alias-label-tertiary); border-color: var(--dsw-alias-border-l2); }
.mh-detail { font-size:11px; color: var(--dsw-alias-label-tertiary); max-width:240px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:none; }
.mh-switch { position:relative; flex:none; width:34px; height:20px; padding:0; border:none; border-radius:999px; cursor:pointer;
  background: var(--dsw-alias-fill-l2); transition: background .15s; }
.mh-switch[aria-checked='true'] { background: var(--dsw-static-deepseek-500, var(--dsw-alias-brand-primary)); }
.mh-knob { position:absolute; top:2px; left:2px; width:16px; height:16px; border-radius:50%;
  background: var(--dsw-alias-switch-thumb, #fff); transition: transform .15s; }
.mh-switch[aria-checked='true'] .mh-knob { transform: translateX(14px); }
.mh-input { height:30px; padding:0 10px; border-radius:8px; border:1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size:12px; }
.mh-code { width:100%; box-sizing:border-box; padding:10px; border-radius:9px; border:1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary);
  font-family: var(--dsh-font-family-code, ui-monospace, monospace); font-size:11px; line-height:1.5; resize:vertical; }
.mh-prog { display:flex; flex-direction:column; gap:6px; padding:10px 12px; border-radius:10px;
  background: var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l1); }
.mh-prog-head { display:flex; align-items:center; justify-content:space-between; gap:12px; font-size:12px;
  color: var(--dsw-alias-label-secondary); flex-wrap:wrap; }
.mh-bar { height:6px; border-radius:999px; background: var(--dsw-alias-fill-l2); overflow:hidden; }
.mh-bar-fill { height:100%; border-radius:999px; background: var(--dsw-static-deepseek-500, #4d6bfe);
  transition: width .3s ease; }
.mh-bar-indeterminate { background: linear-gradient(90deg, transparent, var(--dsw-static-deepseek-500, #4d6bfe), transparent);
  background-size: 50% 100%; animation: mh-slide 1.1s linear infinite; }
@keyframes mh-slide { from { background-position: -50% 0; } to { background-position: 150% 0; } }
.mh-prog-wrap { display:flex; align-items:center; gap:8px; flex:1; min-width:140px; align-self:center; }
.mh-prog-inline { width:140px; flex:none; height:8px; border-radius:999px;
  background: var(--dsw-alias-fill-l2);
  border:1px solid var(--dsw-alias-border-l2); overflow:hidden; box-sizing:border-box; }
.mh-prog-count { font-size:11px; color: var(--dsw-alias-label-tertiary); white-space:nowrap;
  font-variant-numeric: tabular-nums; }
.mh-count { font-size:11px; color: var(--dsw-alias-label-tertiary); white-space:nowrap;
  align-self:center; font-variant-numeric: tabular-nums; }
.mh-notice { padding:9px 12px; border-radius:9px; font-size:12px; line-height:1.55;
  color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2);
  border-left:3px solid var(--dsw-static-deepseek-500, var(--dsw-alias-brand-primary)); }
.mh-error { color: var(--dsw-alias-state-error-primary); }
`

    async function request(path, init) {
      const res = await fetch(API + path, { headers: { 'content-type': 'application/json' }, ...init })
      const text = await res.text()
      let payload
      try {
        payload = text ? JSON.parse(text) : {}
      } catch {
        payload = { error: text.slice(0, 200) }
      }
      if (!res.ok) throw new Error(payload?.error || `HTTP ${res.status}`)
      return payload
    }

    const formatTime = (ms) => {
      if (!ms) return ''
      try {
        return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    const formatElapsed = (ms) => {
      const total = Math.max(0, Math.round(ms / 1000))
      if (total < 60) return total + ' 秒'
      return Math.floor(total / 60) + " 分 " + (total % 60) + " 秒"
    }
    const formatCtx = (n) => (n >= 1000000 ? `${Math.round(n / 100000) / 10}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n))

    const STATE_LABEL = {
      ok: 'stateOk',
      invalid: 'stateInvalid',
      throttled: 'stateThrottled',
      timeout: 'stateTimeout',
      error: 'stateError',
      unknown: 'stateUnknown',
      unchecked: 'stateUnchecked',
    }
    const STATE_TONE = { ok: 'mh-ok', invalid: 'mh-bad', throttled: 'mh-warn', timeout: 'mh-warn', error: 'mh-bad', unknown: 'mh-unknown' }

    function Panel(props) {
      const t = props.t ?? ((key) => key)
      const [snapshot, setSnapshot] = useState(null)
      const [busy, setBusy] = useState(false)
      const [pulling, setPulling] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const pollRef = useRef(null)

      const stopPoll = useCallback(() => {
        if (pollRef.current) {
          clearInterval(pollRef.current)
          pollRef.current = null
        }
      }, [])

      // 打开页面只读状态，绝不触发检测
      const load = useCallback(async () => {
        try {
          const next = await request('/state')
          setSnapshot(next)
          setError('')
          return next
        } catch (failure) {
          setError(String(failure.message ?? failure))
          return null
        }
      }, [])

      const startPoll = useCallback(() => {
        stopPoll()
        pollRef.current = setInterval(async () => {
          const next = await load()
          if (next && !next.running) {
            stopPoll()
            setBusy(false)
          }
        }, 1200)
      }, [load, stopPoll])

      useEffect(() => {
        load()
        return stopPoll
      }, [load, stopPoll])

      // 面板打开时若检测已在运行（例如新会话触发的自动检测），也要持续刷新
      useEffect(() => {
        if (snapshot?.running) {
          if (!pollRef.current) startPoll()
        } else {
          stopPoll()
        }
      }, [snapshot?.running, startPoll, stopPoll])

      const test = async (providerId) => {
        setBusy(true)
        setNotice('')
        try {
          await request('/test', { method: 'POST', body: JSON.stringify(providerId ? { providerId } : {}) })
          startPoll()
        } catch (failure) {
          setError(String(failure.message ?? failure))
          setBusy(false)
        }
      }

      const pull = async (providerId) => {
        setPulling(providerId)
        setNotice('')
        try {
          const next = await request('/discover', { method: 'POST', body: JSON.stringify({ providerId }) })
          setSnapshot(next)
          const outcome = (next.results ?? []).find((r) => r.providerId === providerId) ?? {}
          if (outcome.error) setError(String(outcome.error))
          else if (outcome.configured !== undefined) {
            const dropped = (outcome.dropped ?? []).length
            setNotice(t('pulled', { count: outcome.configured }) + (dropped ? t('pulledDropped', { count: dropped }) : ''))
          } else if (outcome.skipped) {
            setNotice(`${providerId}: ${outcome.skipped}`)
          }
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setPulling('')
        }
      }

      const toggle = async (providerId, modelId, enabled) => {
        try {
          const next = await request('/toggle', { method: 'POST', body: JSON.stringify({ providerId, modelId, enabled }) })
          setSnapshot(next)
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }

      const providers = snapshot?.providers ?? []
      const lastRun = snapshot?.lastRunAt
      const running = Boolean(snapshot?.running) || busy
      const progress = snapshot?.progress ?? null
      const totals = snapshot?.totals ?? null
      const listing = Boolean(progress && progress.active && progress.phase === 'listing')
      const unknownTotal = !progress || !(progress.total > 0)
      const indeterminate = listing || unknownTotal
      const runningLabel = listing
        ? t('preparing')
        : progress && progress.active && progress.total > 0
          ? t('testingProgress', { done: progress.done, total: progress.total })
          : t('testing')

      return h(
        'div',
        { className: 'mh-root' },
        h('style', null, CSS),
        h(
          'div',
          { className: 'mh-head' },
          h(
            'div',
            null,
            h('div', { className: 'mh-title' }, t('title')),
            h('div', { className: 'mh-sub' }, t('subtitle')),
            h(
              'div',
              { className: 'mh-meta' },
              lastRun ? t('lastRun', { time: formatTime(lastRun) }) : t('never'),
              snapshot?.settings?.filterCatalog ? ' · 过滤已开启' : ' · 过滤已关闭',
              snapshot?.settings?.autoTestOnSession
                ? ` · ${t('autoNote', { minutes: snapshot.settings.throttleMinutes })}`
                : '',
            ),
          ),
          h(
            'div',
            { className: 'mh-actions' },
            h('button', { className: 'mh-btn mh-btn-primary', disabled: running, onClick: () => test() }, running ? runningLabel : t('testAll')),
            h('button', { className: 'mh-btn', disabled: running, onClick: () => load() }, t('refresh')),
            running
              ? null
              : h('span', { className: 'mh-count' }, totals ? t('enabledCount', { enabled: totals.enabled, total: totals.total }) : ''),
            running
              ? h(
                  'div',
                  { className: 'mh-prog-wrap' },
                  h(
                    'div',
                    { className: 'mh-prog-inline' },
                    h('div', {
                      className: indeterminate ? 'mh-bar-fill mh-bar-indeterminate' : 'mh-bar-fill',
                      style: {
                        width: indeterminate
                          ? '100%'
                          : (progress && progress.total > 0
                              ? Math.min(100, Math.round((progress.done / progress.total) * 100))
                              : 0) + '%',
                      },
                    }),
                  ),
                  h(
                    'span',
                    { className: 'mh-count' },
                    totals ? t('enabledCount', { enabled: totals.enabled, total: totals.total }) : '',
                  ),
                  h(
                    'span',
                    { className: 'mh-prog-count' },
                    listing
                      ? t('preparing')
                      : unknownTotal
                        ? (progress ? progress.done : 0) + ' / —'
                        : (progress ? progress.done : 0) + '/' + progress.total,
                  ),
                )
              : null,
          ),
        ),
        error ? h('div', { className: 'mh-notice mh-error' }, t('loadFailed', { message: error })) : null,
        notice ? h('div', { className: 'mh-notice' }, notice) : null,
        h(
          'div',
          { className: 'mh-card', key: 'add-note' },
          h(
            'div',
            { style: { padding: '12px 14px' } },
            h('div', { className: 'mh-provider' }, t('addTitle')),
            h('div', { className: 'mh-pmeta' }, t('addHint')),
          ),
        ),
        snapshot && providers.length === 0 ? h('div', { className: 'mh-notice' }, t('empty')) : null,
        providers.map((provider) => {
          const okCount = provider.models.filter((model) => model.state === 'ok').length
          return h(
            'div',
            { className: 'mh-card', key: provider.id },
            h(
              'div',
              { className: 'mh-card-head' },
              h(
                'div',
                { style: { minWidth: 0 } },
                h('div', { className: 'mh-provider' }, provider.name),
                h(
                  'div',
                  { className: 'mh-pmeta' },
                  provider.models.length === 0 ? t('providerEmpty') : t('providerOk', { ok: okCount, total: provider.models.length }),
                  provider.configuredCount ? ` · 已按上游配置 ${provider.configuredCount} 个` : '',
                  provider.lastRunAt ? ` · ${t('lastRun', { time: formatTime(provider.lastRunAt) })}` : '',
                ),
                provider.error ? h('div', { className: 'mh-pmeta mh-error' }, t('providerError', { message: provider.error })) : null,
                provider.configurable && provider.models.length === 0
                  ? h('div', { className: 'mh-pmeta' }, t('pullHint'))
                  : null,
              ),
              h(
                'div',
                { className: 'mh-actions' },
                provider.configurable
                  ? h(
                      'button',
                      { className: 'mh-btn mh-btn-sm', disabled: running || pulling === provider.id, onClick: () => pull(provider.id) },
                      pulling === provider.id ? t('pulling') : t('pull'),
                    )
                  : null,
                h(
                  'button',
                  { className: 'mh-btn mh-btn-sm', disabled: running || pulling === provider.id, onClick: () => test(provider.id) },
                  running ? t('testing') : t('pullAndTest'),
                ),
              ),
            ),
            provider.models.map((model) =>
              h(
                'div',
                { className: 'mh-row', key: `${provider.id}:${model.id}` },
                h(
                  'div',
                  { className: 'mh-model' },
                  h('div', { className: 'mh-model-name' }, model.name),
                  h(
                    'div',
                    { className: 'mh-model-id' },
                    model.id,
                    model.contextWindow ? ` · ${t('ctxWindow', { n: formatCtx(model.contextWindow) })}` : '',
                    model.manual ? ` · ${t('manual')}` : '',
                  ),
                ),
                h('span', { className: `mh-badge ${STATE_TONE[model.state] ?? 'mh-unknown'}` }, t(STATE_LABEL[model.state] ?? 'stateUnknown')),
                model.state === 'ok' && model.latencyMs ? h('span', { className: 'mh-detail' }, `${model.latencyMs}ms`) : null,
                model.state !== 'ok' && model.message ? h('span', { className: 'mh-detail', title: model.message }, model.message) : null,
                h(
                  'button',
                  {
                    className: 'mh-switch',
                    role: 'switch',
                    'aria-checked': model.enabled ? 'true' : 'false',
                    title: model.enabled ? t('enabled') : t('disabled'),
                    onClick: () => toggle(provider.id, model.id, !model.enabled),
                  },
                  h('span', { className: 'mh-knob' }),
                ),
              ),
            ),
          )
        }),
      )
    }

    function AutoProbe() {
      useEffect(() => {
        const run = async () => {
          try {
            await request('/auto', { method: 'POST', body: '{}' })
          } catch {
            // 自动检测是尽力而为
          }
        }
        run()
      }, [])
      return null
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          fetch(API + '/client-loaded', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {})
        } catch {}

        ctx.effect(() => {
          const disposers = [ctx.locale.register(NS, DICT)]
          for (const id of ['zh-CN', 'zh-Hans', 'zh-Hant']) {
            try {
              disposers.push(ctx.locale.register(NS, id, DICT.zh))
            } catch {
              // 该语言未在此部署声明，忽略
            }
          }
          return () => {
            for (const dispose of disposers) {
              try {
                dispose()
              } catch {}
            }
          }
        }, 'model-health: dictionaries')
        const serviceT = ctx.locale.bind(NS)
        const format = (text, params) =>
          params === undefined
            ? text
            : text.replace(/\{(\w+)\}/g, (whole, key) =>
                params[key] === undefined ? whole : String(params[key]),
              )
        const preferZh = (() => {
          try {
            const probe = String(serviceT("stateOk"))
            if (/[\u4e00-\u9fff]/.test(probe)) return false
            const langs = [
              typeof document !== "undefined" ? document.documentElement?.lang : undefined,
              typeof navigator !== "undefined" ? navigator.language : undefined,
              ...(typeof navigator !== "undefined" ? navigator.languages ?? [] : []),
            ]
            void langs
            // 界面语言是中文但字典链未命中时默认中文；服务若已本地化会在上方直接返回
            return true
          } catch {
            return true
          }
        })()
        const t = (key, params) => {
          let text
          try {
            text = serviceT(key)
          } catch {
            text = undefined
          }
          const localized = text && text !== key ? String(text) : ""
          if (localized && /[\u4e00-\u9fff]/.test(localized)) return format(localized, params)
          const fallback = preferZh ? DICT.zh[key] ?? DICT.en[key] : DICT.en[key] ?? DICT.zh[key]
          return format(String(fallback ?? key), params)
        }

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'model-health', order: 45, label: () => t('nav'), locale: NS, inject: () => ({ t }) },
            (ownerProps = {}) => h(Panel, { ...ownerProps, t }),
          ),
        )

        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'model-health-auto', order: 999 }, () => h(AutoProbe)),
        )
      },
    }
  },
})

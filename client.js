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
        autoLabel: '自动',
        autoOnHint: '自动换模型已开启：当前模型限流、额度耗尽、超时或调用失败时，会自动切到下一个可用模型并继续执行',
        autoOffHint: '点一下开启自动换模型：任何一个模型出问题（限流/额度耗尽/超时/调用失败）都自动切到可用的那个，任务不中断',
        autoLockHint: '自动模式已开启：模型由插件接管，关闭「自动」后才能手动选择模型',
        autoForcedHint:
          '桌宠工作区的会话固定由「桌宠模型」池接管：自动换模型不能关闭、模型选择器已锁；要换模型请去「模型健康 → 桌宠模型」改开关',
        petTitle: '桌宠模型',
        petSubtitle: '桌宠工作区里的对话和轮末判断都跑在这几个模型上，和上面的主工作区池分开',
        petCount: '已选 {n} 个 · 当前可用 {ok} 个',
        petRule:
          '检测通过的模型会自动出现在这里；开关默认关闭，打开才会进池；下次检测不连通的会自动移出；桌宠工作区里的会话只跑这里打开的模型（主工作区不受影响）',
        petEmpty: '还没有检测通过的模型：先点上方「一键检测」，通过的模型会自动出现在这里',
        petSaved: '已保存：桌宠池 {n} 个模型',
        petOn: '已在这个池子里，点一下移出',
        petOff: '点一下加进桌宠池',
        petKept: '已选，但这次检测不可用',
        petUnavailable: '暂不可用',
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
        autoLabel: 'Auto',
        autoOnHint: 'Auto model switching is on: when the current model is rate limited, out of quota, times out or fails, it falls over to the next healthy model and keeps the task running',
        autoOffHint: 'Click to turn on auto model switching: any model problem (rate limit, quota, timeout, call failure) falls over to a working model so the task never stalls',
        autoLockHint: 'Auto mode is on: the model is managed for you. Turn Auto off to pick a model manually',
        autoForcedHint:
          'Sessions in the pet workspace are always driven by the pet model pool: auto switching cannot be turned off and the picker is locked. Change models under Model Health → Pet models.',
        petTitle: 'Pet models',
        petSubtitle: 'Talks and end-of-turn reviews inside the pet workspace run on these models, separate from the main pool above',
        petCount: '{n} selected · {ok} available now',
        petRule:
          'Models that pass a test show up here automatically; switches start off — turn one on to put it in the pool. Models that fail the next test are removed. Sessions in the pet workspace only run the models switched on here (the main workspace is unaffected).',
        petEmpty: 'No model has passed a test yet: run “Test all” above, passing models show up here automatically',
        petSaved: 'Saved: {n} models in the pet pool',
        petOn: 'In the pool — click to remove',
        petOff: 'Click to add to the pet pool',
        petKept: 'Selected, but unavailable in the last test',
        petUnavailable: 'Unavailable',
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
/* [@ 2026-10-28T02:26:00+08:00 | 卡片禁收缩,滚动条压缩裁切,桌宠池消失修复 | 修复 | E:/DSH-model-health/client.js#L134-L152 | 关联:PetPool#L573-L652]
   根因：.mh-root 是纵向 flex 容器，子项默认 flex-shrink:1；.mh-card 又有 overflow:hidden——
   CSS 里 flex 子项的自动最小尺寸（min-height:auto）在 overflow 非 visible 时解析为 0，
   内容溢出触发滚动时卡片会被压到 0 高、内容被裁掉，最底部的桌宠模型池最先消失。
   修法：所有直接子项 flex:0 0 auto，高度只由内容决定，溢出交给宿主滚动容器。 */
.mh-root { display:flex; flex-direction:column; gap:16px; color: var(--dsw-alias-label-primary); }
.mh-root > * { flex: 0 0 auto; }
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
/* 桌宠模型区上移到页面顶部后，检测通过的模型可能有几十个（实测 57），必须限高内滚，
   否则厂商清单会被整个顶出屏幕。这里是普通块级滚动容器，不参与 .mh-root 的 flex 分配。 */
.mh-pet-rows { max-height:320px; overflow-y:auto; }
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
.mh-auto-model { display:inline-flex; align-items:center; gap:6px; height:26px; padding:0 10px; border-radius:999px;
  font-size:12px; font-weight:500; line-height:1; cursor:pointer; white-space:nowrap; flex:none;
  border:1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary);
  transition: background .15s, border-color .15s, color .15s; }
.mh-auto-model:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.mh-auto-model:disabled { opacity:.6; cursor:default; }
.mh-auto-model[aria-pressed='true'] { border-color: transparent;
  background: var(--dsw-static-deepseek-500, #4d6bfe); color:#fff; }
.mh-auto-dot { width:6px; height:6px; border-radius:50%; background: currentColor; opacity:.65; flex:none; }
.mh-auto-model[aria-pressed='true'] .mh-auto-dot { opacity:1; animation: mh-auto-pulse 1.6s ease-in-out infinite; }
@keyframes mh-auto-pulse { 0%, 100% { opacity:1; } 50% { opacity:.3; } }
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
        // [@ 2026-10-28T23:58:00+08:00 | 桌宠区上移,一键检测下方,检测驱动自动入区 | 项目 | E:/DSH-model-health/client.js#L427-L432]
        // 顺序按用户要求：紧接标题/一键检测，先看桌宠池，再看厂商清单。
        h(PetPool, { key: 'pet-pool', t }),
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

    // [@ 2026-10-27T23:24:00+08:00 | 桌宠模型区,池子勾选,计划2.5 | 项目 | E:/DSH-model-health/client.js#L499-L580]
    // 「桌宠模型」区（计划 2.5：模型健康底部，新增）：桌宠工作区里的对话与轮末判断跑在这几个模型上，
    // 和上方主工作区池分开。候选与健康准入完全复用 /pet 接口（那边只给 state==='ok' 的），
    // 这里只负责让人勾选，不另立一套「能不能用」的标准。
    function PetPool(props) {
      const t = props.t ?? ((key) => key)
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')

      const load = useCallback(async () => {
        try {
          setData(await request('/pet'))
          setError('')
        } catch (failure) {
          setError(String(failure.message ?? failure))
        }
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const save = async (models) => {
        setBusy(true)
        setNotice('')
        try {
          const out = await request('/pet', { method: 'POST', body: JSON.stringify({ models }) })
          const selected = Array.isArray(out?.selected) ? out.selected : models
          setData((prev) => ({
            candidates: out?.candidates ?? prev?.candidates ?? [],
            selected,
            available: out?.available ?? prev?.available ?? [],
          }))
          setError('')
          setNotice(t('petSaved', { n: selected.length }))
        } catch (failure) {
          setError(String(failure.message ?? failure))
        } finally {
          setBusy(false)
        }
      }

      const selected = data?.selected ?? []
      const available = new Set(data?.available ?? [])
      const candidates = data?.candidates ?? []
      // 已勾选但这一轮检测掉出候选的也要列出来：不然用户看不到「我选的那个现在坏了」
      const kept = selected.filter((key) => !candidates.some((item) => item.key === key))
      const toggle = (key) => {
        const next = selected.includes(key) ? selected.filter((item) => item !== key) : [...selected, key]
        save(next)
      }

      return h(
        'div',
        { className: 'mh-card', key: 'pet-pool' },
        h(
          'div',
          { className: 'mh-card-head' },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('div', { className: 'mh-provider' }, t('petTitle')),
            h(
              'div',
              { className: 'mh-pmeta' },
              t('petSubtitle'),
              selected.length > 0 ? ` · ${t('petCount', { n: selected.length, ok: available.size })}` : '',
            ),
            h('div', { className: 'mh-pmeta' }, t('petRule')),
          ),
        ),
        error ? h('div', { className: 'mh-pmeta mh-error', style: { padding: '0 14px 10px' } }, error) : null,
        notice ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 10px' } }, notice) : null,
        candidates.length === 0 && kept.length === 0
          ? h('div', { className: 'mh-pmeta', style: { padding: '0 14px 12px' } }, t('petEmpty'))
          : // 检测通过的模型可能几十个（实测 57 个），不限高会把下面的厂商清单整个顶出屏幕
            h(
              'div',
              { className: 'mh-pet-rows' },
              candidates.map((candidate) =>
                h(
                  'div',
                  { className: 'mh-row', key: candidate.key },
                  h(
                    'div',
                    { className: 'mh-model' },
                    h('div', { className: 'mh-model-name' }, candidate.model),
                    h(
                      'div',
                      { className: 'mh-model-id' },
                      candidate.provider,
                      candidate.latencyMs ? ` · ${candidate.latencyMs}ms` : '',
                    ),
                  ),
                  h('span', { className: 'mh-badge mh-ok' }, t('stateOk')),
                  h(
                    'button',
                    {
                      className: 'mh-switch',
                      role: 'switch',
                      'aria-checked': selected.includes(candidate.key) ? 'true' : 'false',
                      disabled: busy,
                      title: selected.includes(candidate.key) ? t('petOn') : t('petOff'),
                      onClick: () => toggle(candidate.key),
                    },
                    h('span', { className: 'mh-knob' }),
                  ),
                ),
              ),
              kept.map((key) =>
                h(
                  'div',
                  { className: 'mh-row', key: 'kept:' + key },
                  h(
                    'div',
                    { className: 'mh-model' },
                    h('div', { className: 'mh-model-name' }, key.split('/').slice(1).join('/') || key),
                    h('div', { className: 'mh-model-id' }, key.split('/')[0], ` · ${t('petKept')}`),
                  ),
                  h('span', { className: 'mh-badge mh-warn' }, t('petUnavailable')),
                  h(
                    'button',
                    {
                      className: 'mh-switch',
                      role: 'switch',
                      'aria-checked': 'true',
                      disabled: busy,
                      title: t('petOff'),
                      onClick: () => toggle(key),
                    },
                    h('span', { className: 'mh-knob' }),
                  ),
                ),
              ),
            ),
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

    // [@ 2026-10-22T03:26:00+08:00 | Auto模型按钮,输入框模型区,自动换模型开关 | 项目 | E:/DSH-model-health/client.js#L500-L540 | 关联:index.js#auto-mode,failover.js#setAuto]
    // 输入框模型选择区里的「自动」开关：开启后该会话由 failover 全权接管路由，
    // 任何模型故障都自动换下一个可用模型继续跑，用户不需要选具体模型。
    function AutoModelSwitch(props) {
      const ownerProps = props ?? {}
      const t = ownerProps.t ?? ((key) => key)
      const sessionId =
        ownerProps.sessionId ??
        ownerProps.session?.sessionId ??
        ownerProps.session?.id ??
        ownerProps.ownerSessionId
      const [enabled, setEnabled] = useState(false)
      // 桌宠工作区的会话：Auto 由插件强制接管，按钮不可关、官方选择器常锁
      const [petSession, setPetSession] = useState(false)
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        const read = () => {
          const q = encodeURIComponent(String(sessionId))
          request('/auto-mode?sessionId=' + q)
            .then((payload) => {
              if (alive) setEnabled(payload?.enabled === true)
            })
            .catch(() => {})
          // 这个会话是不是桌宠工作区的：决定下面按钮能不能关、选择器锁不锁
          request('/pet-scope?sessionId=' + q)
            .then((payload) => {
              if (!alive) return
              setPetSession(payload?.pet === true)
              // 排障：把这个判定结果留给信标，报「还是能手动关」时一眼看出是服务没取到、会话没查到、还是路径没对上
              try {
                window.__MH_PET_SCOPE__ = payload
              } catch {}
            })
            .catch(() => {})
        }
        read()
        // [@ 2026-10-29T00:52:00+08:00 | Auto状态轮询,桌宠会话强制开启UI不同步 | 修复 | E:/DSH-model-health/client.js#L690-L715]
        // 服务端会把桌宠工作区的会话强制置为 Auto（failover 里的 pool pin），
        // 只在挂载时读一次的话按钮会一直显示「关」、下面那条锁选择器的规则也不会触发。
        // 所以补一个轻量轮询（4s，页面隐藏时跳过）+ 回到窗口时立刻刷新。
        const timer = setInterval(() => {
          try {
            if (document.visibilityState === 'hidden') return
          } catch {}
          read()
        }, 4000)
        const onVisible = () => read()
        try {
          document.addEventListener('visibilitychange', onVisible)
          window.addEventListener('focus', onVisible)
        } catch {}
        return () => {
          alive = false
          clearInterval(timer)
          try {
            document.removeEventListener('visibilitychange', onVisible)
            window.removeEventListener('focus', onVisible)
          } catch {}
        }
      }, [sessionId])

      const toggle = useCallback(async () => {
        if (!sessionId || busy) return
        setBusy(true)
        try {
          const payload = await request('/auto-mode', {
            method: 'POST',
            body: JSON.stringify({ sessionId: String(sessionId), enabled: !enabled }),
          })
          setEnabled(payload?.enabled === true)
        } catch {
          // 网络失败时保持原状态，等用户重试
        } finally {
          setBusy(false)
        }
      }, [sessionId, enabled, busy])

      // [@ 2026-10-24T01:50:00+08:00 | Auto开启锁定模型选择器,关闭才可手选 | 项目 | E:/DSH-model-health/client.js#L520-L580]
      // 用户明确要求：Auto 开着时不允许手动选模型，只有关掉 Auto 才能选。
      // 官方选择器不是我们的组件，只能在 DOM 上锁：pointer-events + aria-disabled + title 提示，
      // 并在捕获阶段拦掉 mousedown/click（键盘/程序触发也一并挡住）。
      useEffect(() => {
        const hint = typeof t === 'function' ? t(petSession ? 'autoForcedHint' : 'autoLockHint') : 'Auto 模式已开启'
        // 桌宠工作区的会话常锁：即使 Auto 被关掉也不解锁（模型来源只能是桌宠池）
        const locked = enabled || petSession
        // [@ 2026-10-29T00:58:00+08:00 | 选择器定位改槽位容器,按钮非button | 修复 | E:/DSH-model-health/client.js#L723-L734]
        // 两条实测教训：
        //   1) 旧代码优先找 .wq12jW_trigger —— 该类名在当前构建里已不存在（asar 0 命中），锁静默失效；
        //   2) 选择器触发器不一定是 <button>（客户端信标的全局扫描里就没有它），所以按槽位容器锁最稳：
        //      pointer-events 会被子元素继承，元素类型无关。
        const findTrigger = () => {
          const direct =
            document.querySelector('[data-slot="conversation.input.model"]') ||
            document.querySelector('[data-slot="conversation.input.model"] button') ||
            document.querySelector('[aria-label*="选择模型"]')
          if (direct) return direct
          // 兜底：不依赖槽位名/哈希类名，直接从我们自己按钮所在的工具条里找「模型」那个控件。
          // 宿主不同版本对这块的名字改过好几次（旧类名 wq12jW_trigger 已消失），
          // 但「它和我们的按钮在同一行」这一点是稳定的。
          try {
            let node = document.querySelector('.mh-auto-model')?.parentElement
            for (let depth = 0; depth < 4 && node; depth += 1, node = node.parentElement) {
              const hit = Array.from(
                node.querySelectorAll('[aria-label],[aria-haspopup],[role="button"],button'),
              ).find((el) => {
                const label = el.getAttribute('aria-label') || ''
                return /选择模型/.test(label) && !el.classList.contains('mh-auto-model')
              })
              if (hit) return hit
            }
          } catch {}
          return null
        }
        const unlock = (trigger) => {
          if (!trigger) return
          trigger.removeAttribute('aria-disabled')
          trigger.removeAttribute('data-mh-locked')
          if (trigger.dataset.mhTitleSaved) {
            trigger.setAttribute('title', trigger.dataset.mhTitleSaved)
            delete trigger.dataset.mhTitleSaved
          }
          trigger.style.pointerEvents = ''
          trigger.style.opacity = ''
          trigger.style.cursor = ''
        }
        const sync = () => {
          const trigger = findTrigger()
          if (!trigger) return
          if (!locked) {
            unlock(trigger)
            return
          }
          if (!trigger.dataset.mhTitleSaved) trigger.dataset.mhTitleSaved = trigger.getAttribute('title') || ''
          trigger.setAttribute('aria-disabled', 'true')
          trigger.setAttribute('data-mh-locked', '1')
          trigger.setAttribute('title', hint)
          trigger.style.pointerEvents = 'none'
          trigger.style.opacity = '0.55'
          trigger.style.cursor = 'not-allowed'
        }
        const block = (event) => {
          if (!locked) return
          const trigger = findTrigger()
          if (!trigger) return
          if (trigger === event.target || trigger.contains(event.target)) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
        sync()
        if (!locked) return undefined
        document.addEventListener('mousedown', block, true)
        document.addEventListener('click', block, true)
        const timer = setInterval(sync, 1500)
        return () => {
          document.removeEventListener('mousedown', block, true)
          document.removeEventListener('click', block, true)
          clearInterval(timer)
          unlock(findTrigger())
        }
      }, [enabled, petSession])

      if (!sessionId) return null
      return h(
        'button',
        {
          type: 'button',
          className: 'mh-auto-model',
            'aria-pressed': enabled || petSession ? 'true' : 'false',
            title: petSession ? t('autoForcedHint') : enabled ? t('autoOnHint') : t('autoOffHint'),
            disabled: busy || petSession,
            onClick: toggle,
        },
        h('span', { className: 'mh-auto-dot' }),
        t('autoLabel'),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 自证：client.js 到底有没有跑、Auto 座位到底有没有挂上。
        // 只写服务端的 beacon 文件，不影响 UI；排障时一眼就能看出来。
        // 顺手把「自动」按钮所在工具条上的同级控件记下来：
        // 用来在服务端自证官方模型选择器仍然在、没有被我们接管或隐藏。
        const describeBar = () => {
          try {
            const seat = document.querySelector('.mh-auto-model')
            if (!seat) return null
            const seen = new Set()
            const items = []
            let node = seat.parentElement
            // 我们只占一个 slot 容器，真正的输入框工具条在更外层：逐级上溯直到看见别的控件。
            for (let depth = 0; depth < 4 && node; depth += 1, node = node.parentElement) {
              for (const el of node.querySelectorAll('button,[role="button"],select,[aria-haspopup]')) {
                const text = String(el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)
                const label = String(el.getAttribute('aria-label') || el.getAttribute('title') || '')
                  .trim()
                  .replace(/\s+/g, ' ')
                  .slice(0, 40)
                const key = `${el.tagName}|${el.className}|${text}|${label}`
                if (seen.has(key)) continue
                seen.add(key)
                items.push({ t: text, a: label, c: String(el.className || '').slice(0, 60) })
              }
              if (items.length >= 4) break
            }
            return items.slice(0, 16)
          } catch {
            return null
          }
        }
        // 全页扫一遍可点的控件（不过滤），用来看清输入框周围到底有哪些官方控件。
        const probeModelPicker = () => {
          try {
            const hit = []
            const seen = new Set()
            const all = document.querySelectorAll('button,[role="button"],[aria-haspopup],[aria-label],select')
            for (const el of all) {
              if (hit.length >= 40) break
              const raw = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.innerText || el.textContent || ''}`
              const text = raw.replace(/\s+/g, ' ').trim().slice(0, 48)
              if (!text) continue
              const key = `${text}|${el.className}`
              if (seen.has(key)) continue
              seen.add(key)
              hit.push({ t: text, c: String(el.className || '').slice(0, 40) })
            }
            return hit
          } catch {
            return null
          }
        }
        // 当前画面的一小段文字，用来判断 beacon 采集时到底停在哪个界面
        const screenText = () => {
          try {
            return String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240)
          } catch {
            return null
          }
        }
        const reportSeat = (phase) => {
          let seat = 'unknown'
          let dom = false
          let error = null
          try {
            seat = window.__MODEL_HEALTH_AUTO_SEAT__ ?? 'unset'
          } catch (e) {
            error = String(e && e.message)
          }
          try {
            dom = Boolean(document.querySelector('.mh-auto-model'))
          } catch {}
          try {
            fetch(API + '/client-loaded', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                phase,
                seat,
                dom,
                error,
                slot: (() => {
                  try {
                    return window.__MODEL_HEALTH_AUTO_SEAT_SLOT__ ?? null
                  } catch {
                    return null
                  }
                })(),
                bar: describeBar(),
                probe: probeModelPicker(),
                // 锁的落地情况：下回报障时直接看这三项，不用再猜选择器有没有命中
                lock: (() => {
                  try {
                    return {
                      slotEl: Boolean(document.querySelector('[data-slot="conversation.input.model"]')),
                      ariaEl: Boolean(document.querySelector('[aria-label*="选择模型"]')),
                      locked: Boolean(document.querySelector('[data-mh-locked="1"]')),
                    }
                  } catch {
                    return null
                  }
                })(),
                screen: screenText(),
                // 上一次 /pet-scope 的结果（pet / workspace / cwd / hadSessions / hadSession）
                scope: (() => {
                  try {
                    return window.__MH_PET_SCOPE__ ?? null
                  } catch {
                    return null
                  }
                })(),
              }),
            }).catch(() => {})
          } catch {}
        }
        try {
          reportSeat('mount')
          setTimeout(() => reportSeat('t3'), 3000)
          setTimeout(() => reportSeat('t12'), 12000)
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

        // 「自动」按钮挂在输入框模型区，那里不在设置页的 Panel 里，
        // 所以样式必须注入到 document 而不是靠 Panel 内联渲染。
        ctx.effect(() => {
          try {
            const el = document.createElement('style')
            el.setAttribute('data-dsh-model-health', 'global')
            el.textContent = CSS
            document.head.appendChild(el)
            return () => {
              try {
                el.remove()
              } catch {}
            }
          } catch {
            return () => {}
          }
        }, 'model-health: global styles')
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

        // 「自动」按钮的落点：**绝不能**用 conversation.input.model。
        // 那是官方模型选择器的专属槽位，单例渲染 —— 我们一占上去，官方选择器就被挤没了，
        // 用户会发现输入框里只剩「自动」、再也选不了模型（实测确认过 DOM：
        // <div data-slot="conversation.input.model"><button class="mh-auto-model">自动</button></div>）。
        // 也不能挤在它旁边：放在右侧尾部会把模型名挤成纯图标（模型名比我们的标签重要）。
        // 所以挂到左侧模式区（GenUI / 专家那一排）—— 「自动」本来就是个模式开关。
        ctx.effect(() => {
          const disposes = []
          let placed = null
          for (const name of ['conversation.input.left', 'conversation.input.right']) {
            try {
              const dispose = ctx.slots.inject(name, () => {
                try {
                  return ctx.slots.register(
                    {
                      name,
                      id: 'model-health-auto-model',
                      order: 900,
                      locale: NS,
                      inject: (sessionId) => ({ sessionId }),
                    },
                    (ownerProps = {}) => h(AutoModelSwitch, { ...ownerProps, t }),
                  )
                } catch (error) {
                  try {
                    window.__MODEL_HEALTH_AUTO_SEAT_ERROR__ = String(error && error.message)
                  } catch {}
                  return undefined
                }
              })
              disposes.push(dispose)
              placed = name
              break
            } catch (error) {
              try {
                window.__MODEL_HEALTH_AUTO_SEAT_ERROR__ = String(error && error.message)
              } catch {}
            }
          }
          try {
            window.__MODEL_HEALTH_AUTO_SEAT__ = placed ? 'ok' : 'rejected'
            window.__MODEL_HEALTH_AUTO_SEAT_SLOT__ = placed
          } catch {}
          return () => {
            for (const dispose of disposes) {
              try {
                dispose()
              } catch {}
            }
          }
        }, 'model-health: auto model seat')
      },
    }
  },
})

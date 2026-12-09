/**
 * Architecture guards.
 *
 * These are not behaviour tests: they pin the decisions that are expensive to
 * rediscover, so a later refactor cannot silently undo them.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (name) => readFileSync(join(root, name), 'utf8')
// Only code matters for these guards: comments may keep development history.
const code = (name) =>
  read(name)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')

test('the runtime never references another product by path or file name', () => {
  for (const file of ['index.js', 'failover.js', 'auto-continue.js']) {
    const text = code(file)
    assert.equal(/\.dsh[/\\]+pet/.test(text), false, `${file} must not read another plugin's state file`)
    assert.equal(/dsh-pet/.test(text), false, `${file} must not depend on another plugin`)
  }
})

test('failover receives pool decisions from the host instead of resolving them itself', () => {
  const text = code('failover.js')
  assert.ok(text.includes('deps.poolOf'), 'failover must ask the host which pool governs a session')
  assert.equal(/function petWorkspacePath/.test(text), false, 'workspace detection belongs to the host')
})

test('the stream guard uses the generic pool snapshot, not a product-specific alias', () => {
  const text = code('failover.js')
  assert.equal(/petPoolForSession\(/.test(text), false)
  assert.ok(text.includes('poolOptionsForSession('))
})

test('the "auto" toggle never registers into the official model picker slot', () => {
  const text = code('client.js')
  // Reading the host picker's DOM to lock it is fine; owning its slot is not.
  for (const line of text.split('\n')) {
    assert.equal(
      /(?:name:|register\()\s*'conversation\.input\.model'/.test(line),
      false,
      `must not own the host picker slot: ${line.trim()}`,
    )
  }
  assert.ok(text.includes("'conversation.input.left'"))
  assert.ok(text.includes('data-slot="conversation.input.model"'), 'the native picker is located for locking')
})

test('the adapter broadcast only fires behind a visibility fingerprint', () => {
  for (const file of ['index.js', 'failover.js']) {
    const text = code(file)
    assert.equal(/settings\.update\(/.test(text), false, `${file} must not call settings.update`)
    if (text.includes("llm/adapters-updated")) {
      // Rebuilding session topology is destructive: only a real change in the
      // visible model set may broadcast it (see project rules §12).
      assert.ok(text.includes('visibleFingerprint'), 'broadcast must be gated by a fingerprint')
      assert.ok(text.includes('lastEmitAt'), 'broadcast must be throttled')
      assert.equal((text.match(/llm\/adapters-updated/g) ?? []).length, 1)
    }
  }
})

test('the host contract is actually provided and documented', () => {
  const text = code('index.js')
  assert.ok(text.includes("ctx.provide('modelHealth'"))
  assert.ok(text.includes('buildManifest'))
  const contract = read('lib/contract.js')
  assert.ok(contract.includes('dsh.model-health/1'))
})

test('the v1 HTTP surface exists and is a prefix route', () => {
  const text = code('index.js')
  assert.ok(text.includes("path: PROTOCOL_BASE"))
  assert.ok(text.includes("kind: 'prefix'"))
  for (const action of ['manifest', 'status', 'models', 'ranking', 'pick', 'report', 'pools', 'bind', 'health']) {
    assert.ok(text.includes(`action === '${action}'`), `missing v1 action: ${action}`)
  }
})

test('health probing never writes host settings', () => {
  for (const file of ['index.js', 'failover.js']) {
    const text = code(file)
    // The probe path must not call settings.update / edit config directly.
    assert.equal(/settings\.update\(/.test(text), false, `${file} must not call settings.update`)
  }
})

test('declared package entry points all exist', () => {
  const pkg = JSON.parse(read('package.json'))
  for (const value of Object.values(pkg.exports ?? {})) {
    if (typeof value === 'string' && !value.includes('*')) {
      assert.ok(existsSync(join(root, value)), `missing export target: ${value}`)
    }
  }
})

test('the version reported over HTTP matches package.json', () => {
  // 一次真实踩坑：0.3.4 的代码已经跑起来，/v1/status 仍然报 0.3.3，
  // 于是「到底加载了哪份代码」只能靠猜。版本号必须是单一事实来源。
  const pkg = JSON.parse(read('package.json'))
  const text = code('index.js')
  const found = /const PLUGIN_VERSION = '([^']+)'/.exec(text)
  assert.ok(found, 'PLUGIN_VERSION must be declared as a literal')
  assert.equal(found[1], pkg.version)
})

test('the switching window floor is observable through a read-only probe', () => {
  // 0.3.4 事故的验收方式：给定「上下文 + 余量」，在真实目录里看会挑谁。
  const text = code('index.js')
  assert.ok(text.includes('/probe/pick'), 'read-only pick probe must exist')
  // 计数器还原必须走深一层的快照：stats.recent / errorCodes 是引用类型，
  // 浅拷贝（{...stats} 再 Object.assign）会把探测期间的写入漏回活对象。
  assert.ok(text.includes('countersOf()'), 'the probe must snapshot counters before picking')
  assert.ok(text.includes('restoreCounters(before)'), 'the probe must restore stats counters')
  assert.ok(/\bstats,\s*\n\s*\}\s*\n\}/.test(code('failover.js')), 'failover must expose its counters for the restore path')
  assert.ok(text.includes('headroomFloor('), 'the probe must use the same headroom rule as real switching')
})

test('every locale file is valid JSON with the same key set', () => {
  const dir = join(root, 'locale')
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
  assert.ok(files.length >= 1)
  const keysets = []
  for (const name of files) {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'))
    keysets.push(Object.keys(parsed).sort().join(','))
  }
  assert.equal(new Set(keysets).size, 1, 'locale files must stay in sync')
})

test('provider-specific probing is configuration, not vendor names', () => {
  const text = code('index.js')
  assert.ok(text.includes('providerTuning('), 'probe tuning must come from settings.providers')
  assert.ok(text.includes('applyModelFilters('), 'include/exclude must be applied as regexes')
  // Comparing a provider id against a literal is how a vendor policy gets baked in.
  assert.equal(/provider\.id === '(?!string')/.test(text), false, 'no vendor id may be compared to a provider id')
  assert.equal(/providerId === '(?!string')/.test(text), false, 'no vendor id may be compared to a provider id')
})

test('the seat beacon keeps reporting after the first paint', () => {
  const text = code('client.js')
  // mount/t3/t12 alone miss "the plugin mounted before a session existed", which
  // leaves the beacon saying dom:false even though the toggle renders fine later.
  assert.ok(text.includes("reportSeat('poll')"), 'beacon must re-report once the UI changes')
  assert.ok(text.includes("phase === 'poll'"), 'polling must be distinguishable from the timed phases')
  assert.ok(text.includes('seatSignature'), 'polling writes only when the visible state changed')
})

test('inherited Auto records are pruned so state.json cannot grow forever', () => {
  const text = code('failover.js')
  assert.ok(text.includes('MAX_AUTO_ENTRIES'), 'Auto records need an upper bound')
  assert.ok(/30 \* 24 \* 60 \* 60 \* 1000/.test(text), 'stale Auto records must expire')
  // Reading status must not report 0 right after a restart: hydrate is lazy.
  assert.ok(text.includes('hydrate({ persist: false })'), 'status must hydrate without writing to disk')
})

test('attached clients are visible instead of being a guess', () => {
  const index = code('index.js')
  // 接入方登记必须在三处都落下：进程内 attach、HTTP 自报、侧桥。
  assert.ok(index.includes("action === 'consumers'"), '/v1/consumers must exist')
  assert.ok(index.includes('touchHttp(req, url'), 'HTTP requests must be recorded')
  assert.ok(index.includes("'bridge', 'bridge/chat'"), 'bridge traffic must be recorded')
  assert.ok(index.includes('attach: (input = {})'), 'in-process attach must exist')

  const client = code('client.js')
  assert.ok(client.includes("request('/v1/consumers')"), 'the panel must show the consumer list')

  const docs = read('docs/INTEGRATION.md')
  for (const needle of ['attach(', 'consumers', 'routeAllErrors', 'bindSession']) {
    assert.ok(docs.includes(needle), `INTEGRATION.md must explain ${needle}`)
  }
})

test('the Auto button can bind a model pool to the current session', () => {
  const client = code('client.js')
  // 用户的原始诉求：在某个会话的输入框「自动」里挑一个池，让这个会话只在自己池内切换。
  assert.ok(client.includes("request('/v1/bind'"), 'the Auto menu must be able to bind a pool')
  assert.ok(client.includes('autoMenuPool'), 'the menu must have a pool section')
  assert.ok(client.includes('mh-auto-menu'), 'the menu needs styles')
  const index = code('index.js')
  assert.ok(
    index.includes('bound: (sessionId && state.bindings?.[sessionId]) || null'),
    'switch-status must expose the explicit binding so the menu can show the truth',
  )
})

test('the bridge is a standalone forwarder with its own key', () => {
  const index = code('index.js')
  assert.ok(index.includes('createForwarder'), 'the host must start the forwarder')
  assert.ok(index.includes('`${API_BASE}/bridge/config`'), 'the panel needs a config endpoint')
  const forwarder = code('lib/forwarder.js')
  assert.ok(forwarder.includes('timingSafeEqual'), 'key comparison must be constant time')
  assert.ok(forwarder.includes('onBound'), 'the bound port must be reported so it can be pinned')
})

test('pools can be created and deleted, not just edited', () => {
  const index = code('index.js')
  const client = code('client.js')
  // 用户 2026-12-08：「要可新建可删除」。
  // 新建走 POST /pools {name}（空池也要落盘），删除走 {name, delete:true}；
  // 两条路径都必须存在于 v1 契约、旧路由、进程内 setPool 三个入口，
  // 否则「面板能删、API 删不掉」这种不对称会再出现一次。
  const deleteBranches = index.match(/delete === true/g) ?? []
  assert.ok(deleteBranches.length >= 3, `expected delete support in v1, legacy and setPool, got ${deleteBranches.length}`)
  assert.ok(index.includes("error: 'reserved pool cannot be deleted'"), 'reserved pools must be protected')
  assert.ok(client.includes("body: JSON.stringify({ name: poolName, delete: true })"), 'the panel needs a delete action')
  assert.ok(client.includes("body: JSON.stringify({ name })"), 'creating a pool must persist it, not only switch tabs')
  assert.ok(client.includes('poolDeleteConfirm'), 'deleting must ask for confirmation')
})

test('every feature can be switched off and back on at runtime', () => {
  const index = code('index.js')
  const client = code('client.js')
  // 用户 2026-12-08：「功能要可开启可关闭」。
  // 开关只写 state.prefs，绝不调用 settings.update（那会热重载并打断在跑的会话）。
  assert.ok(index.includes('PREF_DEFAULTS'), 'the plugin needs a defaults table for its switches')
  assert.ok(index.includes('state.prefs'), 'the switches must persist somewhere')
  assert.ok(!/applyPrefs[\s\S]{0,400}settings\.update/.test(index), 'flipping a switch must not write host settings')
  assert.ok(index.includes('prefCache.healthScan === false'), 'scheduled probing must honour the switch')
  assert.ok(client.includes("request('/prefs'"), 'the panel must read the switches')
  assert.ok(client.includes('FeatureSwitches'), 'the panel needs a switch card')
})

test('the default pool means every available model', () => {
  const index = code('index.js')
  const client = code('client.js')
  // 用户 2026-12-08：「外部用默认池即可，列表里保留一个默认池，默认池里自动全部开启，
  // 用户可单独关闭某个模型」。
  // 保留池 session 只是内部名字，对外一律回报 null，UI 显示成「全部可用模型」。
  assert.ok(index.includes('name === SESSION_POOL ? null : name'), 'switch-status must hide the internal default pool name')
  assert.ok(index.includes('rawPool === SESSION_POOL ? null : rawPool'), 'pet-scope must do the same')
  assert.ok(client.includes('autoMenuAll'), 'the Auto menu must say “all available models” instead of a pool name')
  // 默认池必须出现在池列表里，而且不能删。
  assert.ok(client.includes('setPoolName(\'session\')'), 'the editor must open on the default pool')
  assert.ok(!client.includes("item.name !== 'session'"), 'the default pool must be listed, not filtered out')
  assert.ok(client.includes('isDefaultPool'), 'the editor must render the default pool with per-model switches')
  assert.ok(index.includes('defaultPoolCandidates'), 'the default pool needs its own candidate list (on/off per model)')
  // 单个模型关闭 = 厂商清单里的那个开关（/toggle），并且支持批量。
  assert.ok(index.includes('Array.isArray(body.keys)'), '/toggle must accept a batch of keys')
  assert.ok(client.includes("request('/toggle'"), 'the default pool switches must call the model switch endpoint')
  assert.ok(index.includes("error: 'the default pool has no membership list"), 'the default pool must reject membership writes')
})

test('the Auto switch stays controllable unless a pool really forces it', () => {
  const index = code('index.js')
  const client = code('client.js')
  // 2026-12-08 用户实测：「自动切换显示已关闭，按钮里没办法控制开关」。
  // 两个成因都锁在这里，任一回归都会红：
  // ① `/pet-scope` 的兼容字段 `pet` 对默认池恒为 true，客户端把它当「被接管」⇒ 开关永远灰掉；
  // ② 默认池出厂带 autoMode/enforce=true ⇒ forced 恒真 ⇒ 所有会话都被强制接管、选择器被锁。
  assert.ok(
    client.includes('setPetSession(payload?.forced === true)'),
    'the client must decide "forced" from `forced` only, not from the legacy `pet` flag',
  )
  assert.equal(
    /setPetSession\([^)]*\|\|[^)]*pet/.test(client),
    false,
    'the legacy `pet` flag must never make the Auto switch read-only',
  )
  assert.ok(index.includes('state.poolFlagsVersion'), 'the default pool flags need a one-time reset migration')
  assert.ok(index.includes('anchor.autoMode = false'), 'the default pool must not force Auto by default')
  assert.ok(index.includes('anchor.enforce = false'), 'the default pool must not lock the picker by default')
  // 开关必须画成开关，并且被强制时说的是「强制」而不是「已关闭」（否则 UI 在说谎）。
  assert.ok(client.includes('mh-auto-switch'), 'the on/off row must render a visible switch')
  assert.ok(client.includes("petSession ? t('autoMenuForced')"), 'a forced session must say forced, not off')
})

test('the pet pool is gone; the legacy endpoint still answers', () => {
  const index = code('index.js')
  const pools = code('lib/pools.js')
  // 用户 2026-12-08：「不用单独的 pet 池」。加载时丢弃，接口保留但明确回报未生效。
  assert.ok(pools.includes('if (name === PET_POOL) continue'), 'loading must drop the legacy pet pool')
  assert.ok(!pools.includes('if (!pools[PET_POOL]) pools[PET_POOL] = normalizePool'), 'loading must not recreate pet')
  assert.ok(index.includes("deprecated: true"), '/pet writes must say they were not applied')
  assert.ok(index.includes('applied: false'), '/pet writes must not pretend to succeed')
})

test('the Auto menu escapes the composer card and stays inside the viewport', () => {
  const client = code('client.js')
  // 2026-12-09 用户实测：Auto 菜单跑到窗口边界外被遮挡。
  // 根因是它被渲染在输入框卡片里，而卡片带 backdrop-filter（使自身成为 fixed 的包含块）
  // 和 overflow:hidden（裁掉超出的子节点）。回归必须锁住三件事：
  assert.ok(client.includes('createPortal'), 'the menu must be portalled out of the composer card')
  assert.ok(client.includes("document.body.appendChild(host)"), 'the portal host must live under <body>')
  assert.ok(client.includes("'--dsw-alias-bg-layer-1'"), 'theme variables cannot be inherited under <body>, they must be copied')
  // 关闭判定必须把 portal 里的菜单也算「内部」，否则点菜单项会先被当成外部点击关掉。
  assert.ok(client.includes("closest?.('.mh-auto-wrap, .mh-auto-menu')"), 'outside-click must treat menu clicks as inside')
  // 定位必须双向夹紧并在上方放不下时翻转到下方。
  assert.ok(client.includes('roomAbove'), 'positioning needs to know how much room is above the button')
  assert.ok(client.includes('roomBelow'), 'positioning needs to know how much room is below the button')
  assert.ok(/openAbove\s*\?/.test(client), 'the menu must flip below the button when it does not fit above')
  assert.equal(/bottom: menuPos\.bottom/.test(client), false, 'the old unclamped bottom placement must be gone')
})

// 2026-12-09 真机报告：点「自动」后整个会话界面闪退。
// 机制：菜单关闭时手动 host.remove()，而 React 仍持有 host 的子节点 ⇒ 下一次 commit 的
// removeChild 抛 NotFoundError，冒泡到会话根错误边界 ⇒ 会话视图整块卸载重建。
// 这条用例把「宿主常驻 + 渲染兜底 + 不抢焦点 + 不被滚动关掉」钉死，避免回归。
test('the Auto menu can never take the conversation view down with it', () => {
  const client = code('client.js')
  assert.equal(/host\?\.remove\(\)/.test(client), false, 'the portal host must never be removed by hand')
  assert.equal(/host\.remove\(\)/.test(client), false, 'the portal host must never be removed by hand')
  assert.ok(/const menuHost = \(\) =>/.test(client), 'the portal host must be a reused singleton')
  assert.ok(/class MenuBoundary extends React\.Component/.test(client), 'the menu render needs an error boundary')
  assert.ok(/getDerivedStateFromError/.test(client), 'the boundary must degrade to "no menu", not rethrow')
  assert.ok(/onMouseDown: keepFocus/.test(client), 'clicking the seat must not steal focus from the editor')
  assert.ok(/const keepFocus = \(event\) =>/.test(client), 'keepFocus helper must exist')
  assert.equal(/addEventListener\('scroll', close/.test(client), false, 'scrolling the chat must reposition, not close the menu')
  assert.ok(/placeRef\.current\?\.\(\)/.test(client), 'scroll/resize must reuse the placement routine')
})

// 2026-12-09 真机报告：菜单画出来了，但「本会话自动切换」开关和自定义模型池都点不动。
// 根因：给浮层宿主写了 pointer-events:none，子节点一并失去命中测试。
// 这条用例锁住「宿主不吃事件，菜单必须吃事件」，避免再犯。
test('the Auto menu is actually clickable, not just visible', () => {
  const client = code('client.js')
  assert.equal(/host\.style\.pointerEvents\s*=\s*'none'/.test(client), false, 'the portal host must not disable pointer events for its children')
  assert.ok(/\.mh-auto-menu\s*\{[^}]*pointer-events:\s*auto/.test(client), 'the menu itself must accept pointer events')
  assert.ok(/onClick:\s*toggle/.test(client) || /:\s*poolAuto\s*\?\s*clearPoolAuto\s*:\s*toggle/.test(client), 'the per-session Auto switch must have a click handler')
  assert.ok(/const clearPoolAuto = useCallback/.test(client), 'a pool that turns Auto on must still let the user turn it off')
  assert.ok(/pool: null/.test(client), 'turning Auto off from the menu must unbind the forcing pool')
  assert.ok(/onClick:\s*\(\)\s*=>\s*applyPool\(pool\.name\)/.test(client), 'each custom pool row must have a click handler')
  assert.ok(/'v1\/bind'|`\/v1\/bind`|\/v1\/bind/.test(client), 'picking a pool must call the bind endpoint')
})

test('no shipped source contains an absolute drive path or credential literal', () => {
  const files = ['index.js', 'failover.js', 'auto-continue.js', 'client.js', 'cordis.patch.yml']
  for (const name of files) {
    const text = read(name)
    assert.equal(/(^|[^A-Za-z0-9])[A-Za-z]:[\\/](?![\\/])/.test(text), false, `${name} contains a Windows absolute path`)
    assert.equal(/sk-[A-Za-z0-9]{16,}/.test(text), false, `${name} contains something that looks like an API key`)
  }
})

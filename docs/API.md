# 接入协议 — `dsh.model-health/1`

本文件是给**其它插件、子代理、以及本地外部进程**的接入说明。不需要读源码：
启动后 `GET /api/model-health/v1/manifest` 就会返回下面这份协议的自描述版本。

> 想知道「怎么接、接完在哪看、接完是不是自动切换」——先看 [`INTEGRATION.md`](INTEGRATION.md)，
> 那份是操作手册；本文件是字段字典。

- 协议名：`dsh.model-health/1`（`contractVersion: 1`）
- 三种通道，语义完全相同：
  1. **进程内**（推荐给 DSH 插件）：`inject: ['modelHealth']` → `ctx.modelHealth`
  2. **HTTP JSON**（本地服务 / 外部进程）：`/api/model-health/v1/*`
  3. **OpenAI 兼容**（任何 OpenAI SDK / 本地路由）：`/api/model-health/bridge/v1`
- 所有方法返回纯 JSON；**失败不抛异常**，统一返回 `{ ok: false, error }`。
- `route` 的形状永远是 `{ provider: string, model: string }`，两者都非空。
- 这些方法**都不写宿主配置**（写配置会热重载插件图、打断正在跑的会话）。

---

## 1. 三句话理解它

| 你想做什么 | 调什么 |
| --- | --- |
| 现在有哪些模型、哪个强 | `models` / `ranking` |
| 给我换一个能用的模型 | `pick` |
| 我这次真调用失败了 | `report` |

`pick` 只负责**选出**一个目标（不发起请求），`report` 只负责**回收结果**（真失败会让该模型
退出候选，真成功只更新耗时）。「发请求」这一步仍由调用方完成 —— 这是刻意的：
这样本插件可以同时给 agent、给压缩/审查、给外部进程用，而不去接管道。

---

## 2. 进程内接入（DSH 插件）

```js
export const name = 'my-plugin'
export const inject = ['modelHealth']

export function apply(ctx) {
  // 可选：监听事件
  ctx.modelHealth.on('switch', (info) => {
    ctx.logger?.info?.(`routed ${info.from?.key} -> ${info.to?.key}`)
  })

  ctx.on('agent/request', async (request, next) => {
    if (request?.config?.model?.provider) return next()      // 用户已指定，尊重
    const picked = await ctx.modelHealth.pick({ needWindow: 200000, pool: 'session' })
    if (!picked.ok) return next()
    const { provider, model } = picked.route
    return next({ ...request, config: { ...request.config, model: { provider, model } } })
  })
}
```

`ctx.modelHealth` 上的方法与下面 HTTP 的 `action` 一一对应：

| 方法 | 说明 |
| --- | --- |
| `manifest()` | 协议自描述 |
| `status()` | 探测进度、计数、切换统计 |
| `models(options?)` | `{ ok, models: Row[] }`；`options.pool` 收窄池 |
| `ranking(options?)` | 同 `models`，但按强弱降序 |
| `pick(input)` | `{ ok, route }` 或 `{ ok:false, error }` |
| `report(input)` | `{ ok, recorded: 'success' \| 'failure' }` |
| `health({ provider, model })` | 单个模型状态 |
| `pools()` / `setPool(input)` | 读池 / 改池 |
| `bindSession({ sessionId, pool })` | 会话绑定到池（`pool: null` 解除） |
| `attach({ id, kind?, label? })` / `consumers()` | 登记接入方 / 读接入方列表 |
| `cooldowns()` / `bridge()` | 冷却表 / 侧桥状态 |
| `on(event, listener)` | 返回取消订阅函数 |

---

## 3. HTTP 接入（本地服务 / 外部进程）

基址：`http://127.0.0.1:19387/api/model-health/v1`（端口随宿主变化，从 manifest 之外读不到时
以宿主实际监听为准；只能回环访问，除非配置了 `bridge.token`）。

### 3.1 `GET /manifest`

协议自描述。**建议所有接入方先读它**，这样版本升级不需要你改代码。

### 3.1.1 `GET /status`

运行快照，适合做健康探针：

```json
{
  "ok": true,
  "protocol": "dsh.model-health/1",
  "version": "0.3.0",
  "service": { "name": "modelHealth", "provided": true, "live": true, "sameInstance": true, "error": null },
  "progress": { "active": false, "total": 0, "done": 0, "phase": "idle" },
  "running": false,
  "catalog": { "providers": 27, "models": 256 },
  "failover": { "enabled": true, "switched": 0 },
  "autoContinue": { "enabled": true },
  "pools": [{ "name": "session", "count": 4 }],
  "bridge": { "enabled": true }
}
```

`service` 是进程内契约的运行时自证：`provided` 表示 `ctx.provide('modelHealth')` 调用成功，
`live` 表示此刻 `ctx.get('modelHealth')` 能读到服务，`sameInstance` 表示读回的就是同一个对象
（其它插件 `inject` 拿到的也是它）。`live && sameInstance` 都为 `true` 才说明 `inject: ['modelHealth']`
可用；`provided:false` 时 `error` 会写明原因。同一性在请求时计算：插件加载期间 fiber 尚未 ACTIVE，
cordis 的 `get` 会按 strict 语义返回 `undefined`，那一刻做判断会得到假阴性。

### 3.2 `GET /models?pool=&healthy=1`

返回每一行：

```json
{
  "key": "provider/model",
  "provider": "provider",
  "model": "model",
  "name": "显示名",
  "score": 87,
  "tier": "strong",
  "rank": 6,
  "free": false,
  "state": "ok",
  "latencyMs": 812,
  "checkedAt": 1765000000000,
  "message": "",
  "enabled": true,
  "inPool": true,
  "usable": true
}
```

- `healthy=1` 只返回 `usable` 的行（`enabled && inPool`）。
- `pool=<name>` 不裁掉行，而是把池外模型标成 `inPool:false`（面板需要看到全量目录）；
  想要「池内且可用」就同时带 `healthy=1`。
- `state ∈ { ok, error, invalid, throttled, timeout, unknown }`。
  `unknown` 表示「这次测不了」（网络/基础设施），**它不会被当成模型坏掉**。

### 3.3 `GET /ranking?pool=`

同 `models`，按 `rank` 降序（最强在前）。

### 3.4 `POST /pick`

请求体：

```jsonc
{
  "provider": "current-provider",   // 可选：当前模型，用于排除它自己并按档位收窄
  "model": "current-model",
  "needWindow": 200000,             // 可选：上下文窗口下限
  "pool": "session",                // 可选：只在这个池里挑
  "tierLock": "prefer",             // prefer | off，默认取配置
  "exclude": ["p/m"],               // 可选：排除名单（模型 key）
  "includeCurrent": false           // 可选：允许把当前模型挑回来
}
```

响应：

```json
{
  "ok": true,
  "route": { "provider": "p", "model": "m" },
  "tier": "strong",
  "rank": 6,
  "score": 84,
  "candidates": 12
}
```

- 没有可用候选时返回 `{ "ok": false, "error": "no usable model matched the request" }`。
- `tierLock: "prefer"` 会优先把候选限制在当前模型的 ±1 档内；该范围内无人时才放宽。
  这样旗舰挂掉时不会悄悄换成免费小模型。

### 3.5 `POST /report`

```jsonc
{ "provider": "p", "model": "m", "ok": false, "code": "RATE_LIMIT", "message": "429", "latencyMs": 1200 }
```

- `ok: false` → 记为**真实调用失败**：同一模型 10 分钟内失败 2 次判定不可用并移出选择器
  （「探测通过 ≠ 真调得通」）。
- `ok: true` → 只更新该模型的实测耗时，**不会**伪造一次「刚刚探测过」。
- 也接受 `{ "key": "p/m" }` 的简写形式。

### 3.6 `GET /health?provider=&model=`

单个模型的权威状态：

```json
{ "ok": true, "provider": "p", "model": "m", "state": "ok", "usable": true,
  "latencyMs": 812, "checkedAt": 1765000000000, "message": "", "rank": 6 }
```

### 3.7 `GET /pools` / `GET /pools?name=<name>`

```json
{
  "ok": true,
  "pools": [
    { "name": "session", "count": 8, "autoMode": true, "enforce": false,
      "tierLock": "prefer", "restrictWhenEmpty": false,
      "models": ["p/m"], "rows": [ { "key": "p/m", "state": "ok", "tier": "strong" } ] }
  ]
}
```

### 3.8 `POST /pools`

```jsonc
{
  "name": "my-pool",          // 必填，Unicode 字母/数字开头，最长 32
  "models": ["p/m", "p/n"],   // 整体替换（可选）
  "add": ["p/x"],             // 追加（可选）
  "remove": ["p/y"],          // 移除（可选，会记一条 watch 供恢复）
  "autoMode": true,           // 该池会话强制自动切换
  "enforce": true,            // 拦截池外模型
  "tierLock": "prefer",
  "restrictWhenEmpty": true,  // 空池 = 空集，绝不回退全量目录
  "delete": true              // 删除该池（默认池 session 会被拒绝）
}
```

**默认池 = 全部可用模型。** 它是列表里的第一个池，也是唯一内置的池：

- 没有成员名单，打开时全部可用模型都是开启状态；
- 单个模型的开/关走 `POST /toggle`（`{ providerId, modelId, enabled }`，
  或批量 `{ keys: ["p/m", ...], enabled }`），关掉后既不在选择器里，也不参与自动切换；
- 对它提交 `models` / `add` / `remove` 会返回 400（没有成员名单可写）。

其它池全部由用户自建。旧的 `pet` 池已移除：`GET /pools` 不再返回它，
`POST /pools { name: "pet" }` 会按普通新池创建。`GET /pet` 保留，返回默认池的
候选/可用/状态，`POST /pet` 回报 `deprecated: true, applied: false`。

### 3.9 `POST /bind`

```jsonc
{ "sessionId": "ses_xxx", "pool": "my-pool" }   // pool: null 或 "" 解除绑定
```

### 3.9.1 `GET /prefs` / `POST /prefs`

插件的功能开关，落盘在 `state.prefs`，**不写宿主 settings**（不会热重载）。

```jsonc
{ "failover": true, "autoContinue": true, "healthScan": true }
```

| 键 | 关掉之后 |
| --- | --- |
| `failover` | 不再主动切换模型；`agent/request-error` 的兜底也一并关闭 |
| `autoContinue` | 截断 / 断网中断后不再补发「继续」 |
| `healthScan` | 停止 6 小时定时全量探测，只剩手动「一键检测」 |

旧接口 `/failover {enabled}` 与 `/auto-continue {enabled}` 仍可用，且会写入同一份 prefs。

### 3.10 `GET /cooldowns` / `GET /bridge`

`cooldowns`：当前处于冷却的路线与到期时间。
`bridge`：`{ enabled, pool }`，即 OpenAI 兼容侧桥的开关与候选池。

### 3.11 `GET /consumers` / `POST /consumers`

谁在接入本插件。`GET` 返回 `{ ok, consumers: Row[], summary: { total, active, lastAt } }`：

```jsonc
{
  "id": "honcho",          // 接入方自报的名字
  "kind": "app",           // plugin | agent | app | service | unknown
  "channel": "bridge",     // in-process | http | bridge
  "label": "Honcho 记忆服务",
  "pool": null,            // 可选：该接入方消费的池名（默认池＝null）
  "calls": 128,
  "firstSeenAt": 1796670000000,
  "lastSeenAt": 1796673600000,
  "lastAction": "bridge/chat"
}
```

- `POST { id, kind?, label?, pool? }` 等价于进程内的 `attach()`，用于插件/应用启动时登记身份。
- 未自报身份的请求聚合为 `anonymous-http`（`label` 放 UA），不会伪造名字。
- 30 天无活动自动过期，表上限 200 条；落盘 30 秒合并一次，读接口读内存，所以立即可见。
- 接入方式与「接入后是不是自动切换」见 [`INTEGRATION.md`](INTEGRATION.md)。

---

## 4. 本地转发（OpenAI 兼容）与挂载侧桥

### 4.1 独立端口的本地转发（推荐）

插件自己起一个监听（`127.0.0.1`，默认端口 0 = 自动分配并**钉住**实际端口），任何本地工具
把 `baseURL` 指过来即可，不需要知道 DSH 的端口和鉴权 cookie：

```js
const client = new OpenAI({
  baseURL: 'http://127.0.0.1:18901/v1',   // 面板「本地转发」里复制，端口以实际为准
  apiKey: 'sk-mh-…',                     // 面板里的 API Key
})
const res = await client.chat.completions.create({ model: 'auto', messages: [...] })
```

- `GET /v1/models`、`POST /v1/chat/completions`，`Authorization: Bearer <key>` 或 `x-api-key` 均可。
- `model: "auto"` 沿用上次跑通的健康模型（sticky），只有报错/失效才自动切到下一个；给具体 `provider/model` 则先试它，失败仍会自动换。
- `GET /health` 不需要 Key（只回 `{ok, lane, served}`，不泄露任何配置），方便探活。
- 局域网中继默认关闭；开启后绑 `0.0.0.0`、使用**独立**的 LAN Key，面板会列出本机所有 IPv4 地址。
- 配置接口：`GET/POST /api/model-health/bridge/config`
  （`enabled`、`port`、`lanEnabled`、`lanPort`、`regenerate: "local"|"lan"`）。
  返回 `baseUrl`、`keyMasked`、`listening`、`boundPort`、`errors` 等；Key 明文只经面板的「显示/复制」取用。

### 4.2 挂载在宿主端口下的侧桥

不想多开端口时，同一套逻辑也挂在宿主 web server 上：

```js
baseURL: 'http://127.0.0.1:19387/api/model-health/bridge/v1'
```

- `GET /bridge/v1/models`：返回**健康且可用**的模型清单（受 `bridge.pool` 收窄）。
- `POST /bridge/v1/chat/completions`：语义与 4.1 完全一致（同一段 `bridgeAnswer`，不会两套行为）。
- 侧桥**不做 tool-calling 的方言转换**：它只是把请求转发到一个可用的模型上。
- 想让侧桥只借某几个模型？`POST /api/model-health/v1/pools` 建池，然后配置
  `bridge.pool: "<name>"`。`/models` 与 `/bridge/stats` 会同步收窄，避免「列表里有、真调不通」。

---

## 5. 事件

`ctx.modelHealth.on(event, fn)`：

| 事件 | 载荷（要点） |
| --- | --- |
| `switch` | `{ from: {key}, to: {key}, tierFrom, tierTo, kind, why }` |
| `health` | `{ key, state, latencyMs }` |
| `pool` | `{ name, changed }` |
| `cooldown` | `{ key, until }` |

HTTP 侧对应宿主事件 `model-health/pool`，以及 `/switch-status`（供 UI 显示「已自动切换」）。

---

## 6. 最小可运行示例（curl）

```bash
BASE=http://127.0.0.1:19387/api/model-health/v1

curl -s $BASE/manifest | jq '.protocol, .transports'
curl -s "$BASE/models?healthy=1" | jq '.models | length'
curl -s -X POST $BASE/pick -H 'content-type: application/json' \
     -d '{"provider":"p","model":"m","pool":"session"}' | jq '.route'
curl -s -X POST $BASE/report -H 'content-type: application/json' \
     -d '{"provider":"p","model":"m","ok":false,"code":"RATE_LIMIT"}'
```

---

## 7. 接入时的三条纪律

1. **不要**为了「刷新」去改宿主配置或广播 `llm/adapters-updated` —— 那会重建会话拓扑，
   打断正在跑的会话。要最新状态就 `GET /status`。
2. **不要**自己维护第二份健康表：调 `report` 就够，本插件会处理冷却与不可用判定。
3. 挑选失败（`ok:false`）时**保持原有模型继续跑**，不要因为拿不到候选就中断任务。

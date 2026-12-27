# 接入说明书 — 怎么让别的插件/应用用上「模型池 + 自动切换」

这份文件是给三类人看的：**写插件的开发者**、**替你写插件的 agent**、**接侧桥的外部应用**。
协议本身在 [`API.md`](API.md)（`dsh.model-health/1`）；这里只讲「怎么接、接完在哪看、接完是不是自动」。

---

## 0. 三个问题的直接回答

| 问题 | 答案 |
| --- | --- |
| 客户的插件要接入，是让 agent 直接改代码，还是发提示词？ | **两种都支持，效果一样**：代码接入（`inject: ['modelHealth']`）是首选；不能改代码时用「提示词接入」——同一份协议，走 HTTP 或让 agent 照第 3 节模板施工。 |
| 接入后能看出是哪个接入了吗？ | **能**。面板新增「接入方」区，`GET /api/model-health/v1/consumers` 也列同一份数据：谁、走哪条通道、调了多少次、最后一次什么时候。没报名字的流量会聚合到 `anonymous-http`（带 UA），不会假装知道是谁。 |
| 接入后就是自动切换模式了吗？ | **不是。接入只代表「能问、能挑、能上报」，不代表接管路由。** 是否自动取决于下面第 6 节的四种情形：会话开了「自动」、池设了 `autoMode`、接入方自己在请求里挑、或宿主侧的失败兜底（默认开）。想彻底不切，见 6.3。 |

---

## 1. 三条通道，一套语义

| 通道 | 给谁用 | 入口 | 是否自动切换 |
| --- | --- | --- | --- |
| **进程内**（推荐） | DSH 插件、子代理 | `inject: ['modelHealth']` → `ctx.modelHealth` | 由调用方决定（见 6） |
| **HTTP JSON** | 本地脚本、别的语言写的服务 | `http://127.0.0.1:<port>/api/model-health/v1/*` | 只在你调 `pick` 时给建议，不改变任何在途请求 |
| **OpenAI 兼容侧桥** | 任何 OpenAI SDK / 现有本地服务 | `.../api/model-health/bridge/v1` | **是**：沿用当前在位的健康模型，报错自动换下一个（不在请求间轮转） |

三种通道返回的形状完全一致：`route` 永远是 `{ provider, model }`，失败永远是 `{ ok: false, error }`，
**不抛异常**，也**不写宿主配置**（写配置会热重载插件图，打断正在跑的会话）。

---

## 2. 方式 A：插件代码接入（推荐）

### 2.1 四步

```js
// my-plugin/index.js
export const name = 'my-plugin'
// ① 声明依赖：宿主会保证拿到的是同一个服务实例
export const inject = ['modelHealth']

export function apply(ctx) {
  // ② 登记身份（只需一次）。不登记也能用，但面板里只会显示 anonymous——
  //    用户看不出是「谁」在用，这正是接入不可见的老问题。
  ctx.modelHealth.attach?.({ id: 'my-plugin', kind: 'plugin', label: '我的插件' })

  // ③ 需要挑模型时问一句；挑不到就用原来的，绝不中断任务
  ctx.on('agent/request', async (request, next) => {
    if (request?.config?.model?.provider) return next() // 用户已指定，尊重
    const picked = await ctx.modelHealth.pick({ pool: 'my-pool', client: 'my-plugin' })
    if (!picked.ok) return next()
    return next({ ...request, config: { ...request.config, model: picked.route } })
  })
}
```

④ 真调用之后回报结果（这一步才让「健康」变成真实结论，冷却是它触发的）：

```js
await ctx.modelHealth.report({ ...picked.route, ok: false, code: 'RATE_LIMIT', client: 'my-plugin' })
```

### 2.2 方法一览

| 方法 | 用途 |
| --- | --- |
| `manifest()` | 协议自描述（版本升级不需要改你的代码） |
| `attach({ id, kind?, label?, pool? })` | 登记接入方身份 |
| `consumers()` | 当前接入方列表 |
| `models({ pool? })` / `ranking({ pool? })` | 目录 + 健康 + 强弱分档 |
| `pick({ pool?, needWindow?, tierLock?, exclude?, client? })` | 挑一个可用模型 |
| `report({ provider, model, ok, code?, message?, latencyMs? })` | 回报真实结果 |
| `health({ provider, model })` | 单个模型状态 |
| `pools()` / `setPool(input)` | 读池 / 改池 |
| `bindSession({ sessionId, pool })` | 把某个会话钉到某个池（`pool: null` 解除） |
| `on('switch' \| 'health' \| 'pool' \| 'cooldown', fn)` | 订阅事件 |

`client` 参数不是必须的，但带上之后「接入方」里能精确归因到某一次 `pick`/`report`。

### 2.3 自证（接完立刻能验）

```bash
curl -s localhost:19387/api/model-health/v1/status | jq '.service'
# {"name":"modelHealth","provided":true,"live":true,"sameInstance":true,"error":null}

curl -s localhost:19387/api/model-health/v1/consumers | jq '.consumers[0]'
# {"id":"my-plugin","kind":"plugin","channel":"in-process","calls":3,...}
```

`service.live && service.sameInstance` 都为 `true`，才说明 `inject` 真的拿到了实例。

---

## 3. 方式 B：提示词接入（不能改代码 / 让 agent 代劳）

把下面这段整段复制给你的 agent，它会自己去读协议、做接入、并自证：

````text
请把 <你的插件/应用名> 接入 dsh-model-health，协议为 dsh.model-health/1。

1. 先读：
   - docs/INTEGRATION.md（本文件，第 2/4/6 节）
   - docs/API.md（字段与返回形状）
   运行中的协议自描述：GET http://127.0.0.1:19387/api/model-health/v1/manifest

2. 选择通道（按你的形态二选一，不要两套并用）：
   - DSH 插件 → inject: ['modelHealth']，在 apply() 里调一次
     ctx.modelHealth.attach({ id: '<你的包名>', kind: 'plugin', label: '<中文名>' })
   - 独立进程 → 用 HTTP v1；所有请求带 x-mh-client: <你的名字>

3. 语义要求（违反任意一条都算接错）：
   - pick() 返回 ok:false 时，保持原模型继续跑，不要中断任务
   - 真调用之后必须 report()，不要自己维护第二份健康表
   - 不要写宿主配置、不要广播 llm/adapters-updated（会打断在跑的会话）

4. 自证并把输出贴回来：
   - GET /api/model-health/v1/consumers 里出现你的 id
   - 调一次 pick 后 calls 递增；故意 report 一次失败，确认该模型进入冷却
````

**提示词接入不等于只能走 HTTP**：agent 可以改代码，就改代码（方式 A）；改不了，就按方式 C。

---

## 4. 方式 C：外部进程 / 侧桥

### 4.1 OpenAI SDK（自动切换）

插件自己监听一个端口（`127.0.0.1`，端口 0 时自动分配并钉住），从面板「本地转发」复制
`Base URL` 与 `API Key`：

```js
const client = new OpenAI({
  baseURL: 'http://127.0.0.1:18901/v1',   // 以面板显示的端口为准
  apiKey: 'sk-mh-…',
  defaultHeaders: { 'x-mh-client': 'honcho' }, // ← 让它出现在「接入方」里
})
await client.chat.completions.create({ model: 'auto', messages })
```

- `model: 'auto'` → 沿用上次跑通的健康模型（sticky），报错/失效才自动换下一个；`model: '<provider>/<model>'` → 先试它，失败仍换。
- 侧桥会把成功/失败回写到健康表，**不需要**你再调 `report`。
- 只借某几个模型：建一个池，配置 `bridge.pool: "<池名>"`，`/models` 会同步收窄。
- 不想多开端口：把 `baseURL` 换成 `http://127.0.0.1:19387/api/model-health/bridge/v1`，
  语义完全一致（同一段实现）。

### 4.2 只调 JSON API

```bash
BASE=http://127.0.0.1:19387/api/model-health/v1
curl -s -X POST $BASE/pick -H 'content-type: application/json' -H 'x-mh-client: my-service' \
     -d '{"pool":"my-pool","needWindow":200000}' | jq '.route'
```

---

## 5. 接入后在哪看「谁接入了」

**面板**：设置 → 模型健康 → 「接入方」区（侧桥下面）。每个接入方一行：
`id · 类型 · 通道 · 最近动作`，右侧是调用次数与最后一次时间。

**接口**：

```bash
curl -s localhost:19387/api/model-health/v1/consumers | jq
```

```jsonc
{
  "ok": true,
  "consumers": [
    {
      "id": "honcho",              // 你给它起的名字
      "kind": "app",               // plugin | agent | app | service | unknown
      "channel": "bridge",         // in-process | http | bridge
      "label": "Honcho 记忆服务",   // 可选
      "pool": "pet",               // 最近一次用了哪个池（可选）
      "calls": 128,
      "firstSeenAt": 1796670000000,
      "lastSeenAt": 1796673600000,
      "lastAction": "bridge/chat"
    }
  ],
  "summary": { "total": 3, "active": 1, "lastAt": 1796673600000 }
}
```

规则（都是刻意的）：

- **30 天没动静自动过期**，表上限 200 条；加载时就清理，`state.json` 不会被撑大。
- **合并不会擦除**：后来一次只带 `id` 的心跳，不会把你先前的 `label`/`kind` 清空。
- **不编造身份**：没带 `?client=` 或 `x-mh-client` 的请求聚合到 `anonymous-http`，`label` 里放 UA，
  这样「有东西在用，但没报名字」也能被看见，而不是假装列表是空的。
- 落盘是 30 秒合并写一次；面板/接口读的是内存，所以**立刻可见**，只有「重启后回看历史」会晚 30 秒。

---

## 6. 接入之后，到底是不是自动切换？

**不是。「接入」和「接管路由」是两件事。** 路由是否被自动改写，取决于下面四种情形：

| 情形 | 谁在挑模型 | 表现 |
| --- | --- | --- |
| 只 `attach` + 偶尔查 `models/ranking` | 没人挑 | 完全不改路由；只有**真失败**时走兜底（见 6.2） |
| 接入方在 `agent/request` 里调 `pick` 并 `next(config)` | **接入方自己** | 它愿意每轮都挑就是全自动；只想在失败时挑就只在失败时调 |
| 会话开了「自动」（输入框右下胶囊） | 本插件 | 每轮挑最强可用，跨轮保持，用户手选优先、失败照切；官方选择器被锁 |
| 会话绑定的池 `autoMode: true`（默认 `pet` 池） | 本插件（强制） | 效果同上，并且 `enforce: true` 时会把池外模型改回池内 |
| 走侧桥 | 侧桥 | 沿用上次跑通的模型 + 报错自动换下一个（sticky failover），调用方什么都不用做 |

### 6.1 「自动」有两种强度

- **主动挑选**（上面第 3/4/5 行）：每轮都换到最强可用模型。
- **失败兜底**（默认开）：即使没开自动，只要真实请求失败（限流/额度/超时/流中断/国产网关的
  `model_error` 等），`agent/request-error` 会换模型重试，`auto-continue` 再接一句「继续」，
  保证任务不因为一次故障停住。

所以「我没开自动，为什么它换了模型？」的答案是：那是兜底，不是主动挑选。

### 6.2 完全静默怎么配

```jsonc
// 插件配置（cordis.patch.yml 里 dsh-model-health 的 config）
{
  "failover": {
    "routeAllErrors": false, // 关掉「任何错误都换模型」
    "enabled": false          // 连兜底也不要（等于只保留检测与查询）
  }
}
```

只关 `routeAllErrors` 时：仍会在白名单内的故障（限流/额度/超时等）切换，其余原样失败。

---

## 7. 配方：专属会话绑定自定义池（含桌宠）

「桌宠的专属会话能不能用我自己那一池模型？」——**能，而且这是池的主要用途**。
最省事的做法是在那个会话的输入框里点「自动」，在菜单的「本会话模型池」里直接选
（见 7.0）；用接口或规则批量绑定见 7.2。

### 7.0 输入框「自动」菜单：给当前会话挑池

- 点「自动」→ 菜单顶部是自动开关，下面「本会话模型池」列出所有池。
- 选一个池：**自动同时打开**，并且这个会话被绑定到该池（下一次请求起只在该池内挑模型）。
- 「跟随默认」：解除本会话绑定，回到默认池 / 工作区规则解析。
- 池的 `autoMode` / `enforce` 由池本身决定：`enforce` 的池连手动选池外模型也会被改回池内。
- 选池是**会话级**的：同一个池可以给多个会话用，不同会话可以各用各的池；新建会话不受影响。

等价接口（脚本/插件用这个）：

```bash
curl -s -X POST $BASE/bind      -d '{"sessionId":"ses_xxx","pool":"桌宠池"}'
curl -s -X POST $BASE/auto-mode -d '{"sessionId":"ses_xxx","enabled":true}'
```

### 7.1 建池（池名支持中文，1–32 个字符）

```bash
BASE=http://127.0.0.1:19387/api/model-health/v1
curl -s -X POST $BASE/pools -H 'content-type: application/json' \
  -d '{"name":"桌宠池","models":["p1/m1","p2/m2"],"autoMode":true,"enforce":true,"restrictWhenEmpty":true}'
```

字段含义：

| 字段 | 作用 |
| --- | --- |
| `models` | 池内成员，`provider/model` |
| `autoMode` | 该池的会话强制自动切换（选择器在 UI 上被锁） |
| `enforce` | 连**手动**选了池外模型也会被改回池内；偏好型池子别开 |
| `restrictWhenEmpty` | 空池 = 空集。**不会**回退成「全量目录」——这就是专属池不专属的原因 |
| `tierLock` | `prefer`：优先同强弱档位内切换，避免「小活被换到巨模型」 |

### 7.2 三种绑定方式（优先级从高到低）

```bash
# ① 精确到某个会话（桌宠的专属会话就用这个）
curl -s -X POST $BASE/bind -H 'content-type: application/json' \
  -d '{"sessionId":"ses_xxx","pool":"桌宠池"}'

# ② 按工作区前缀（所有在该目录下开的会话）
#    写在插件 config 的 pool.workspaceBindings: [{ cwdPrefix: "/path/to/pet-workspace", pool: "桌宠池" }]

# ③ 默认池：pool.defaultPool
```

解析顺序：**显式会话绑定 > 最长匹配的工作区规则 > 工作区绑定 > 默认池**。

### 7.3 自证

```bash
curl -s "$BASE/switch-status?sessionId=ses_xxx" | jq '{pool, last}'
# pool 应为你绑定的池名；会话内每次自动切换都会写进 last/history
```

池名、成员、生效状态也能在面板「模型池」区看到，切换/删池都在那里。

---

## 8. 版本与兼容

- 协议 `dsh.model-health/1`，`contractVersion: 1`；**只加字段不改语义**，所以接入方不需要跟版本号。
- 运行时永远可以先读 `GET /v1/manifest` 再决定调什么。
- 老名字保留为别名：服务名 `modelHealth`、`/api/model-health/pet`（历史接口）、池名 `pet`/`session`。

---

## 9. 五条纪律（接错九成是这几条）

1. `pick` 失败不要中断任务，保持原模型。
2. 真调用后必须 `report`，不要维护第二份健康表。
3. 不要写宿主配置、不要广播 `llm/adapters-updated`（会重建会话拓扑，打断在跑的会话）。
4. 不要在 `apply()` 里 `await` 网络请求（会拖住整个插件图）。
5. 给自己起个稳定 id 并带上 `client`，否则你在面板里只是 `anonymous-http`。

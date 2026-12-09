# dsh-model-health

**一个标准插件：可自动检测、可自动切换模型、可持续任务、可对接。**

它给 DSH（DeepSeek Harness）补上模型层的容错能力：先把每个已配置厂商/模型的真实连通性测出来，
运行中遇到限流、额度耗尽、超时、流中断时自动换到一个确实可用的模型继续干活，
并且把同一套能力以**一个写清楚的协议**开放给其它插件和本地服务。

- 自动检测：探测本机已配置的**所有**厂商与模型，只用真实请求，不写死任何厂商名
- 自动切换：四层挂载点覆盖 agent 请求、请求失败、非 agent 调用（压缩/审查）、准备阶段
- 可持续任务：切换后由系统发起「继续」；输出撞上限自动续写；断网静默等待恢复后自动续跑
- 可对接：进程内 `ctx.get('modelHealth')`、HTTP `/api/model-health/v1/*`、OpenAI 兼容
  `/api/model-health/bridge/v1/*` 三种等价通道

> 插件本身**不包含**任何厂商密钥、账号、本机路径或第三方产品的私有对接。
> 厂商列表来自宿主配置；模型池由用户自己勾选；没有配置任何产品也能完整工作。

## 安装

给任意一个 profile 加这个插件（桌面、手机宿主都一样）：

```bash
# 从 GitHub 装（跟 master 更新）
dsh plugin --profile <你的profile> add github:970442024/dsh-model-health

# 或装 release 里的 tarball（更快、可离线复用）
dsh plugin --profile <你的profile> add https://github.com/970442024/dsh-model-health/releases/download/v0.3.4/dsh-model-health-0.3.4.tgz
```

装完自检：

- `GET http://127.0.0.1:19387/api/model-health/v1/status` 返回 `ok:true`
- 输入框左侧那一排会出现「自动」胶囊，点开能开关 Auto、选模型池

---

## 功能

### 1. 模型健康检测

- 打开「模型健康」面板点「一键检测」：拉取每个厂商的模型目录 → 按上游参数补齐上下文等元数据 →
  逐个发真实请求验证连通性。
- 通过的模型才进入选择器；失败的自动关闭并记录原因，下一次检测通过会自动恢复。
- 瞬时故障（超时 / 限流 / 网络中断）**不会**被当成「模型坏了」：它们记为不确定态，
  既不启用也不禁用，避免一次抖动把整个模型目录抹掉。
- 探测**只读目录与本地状态，绝不写宿主配置**（写配置会热重载插件图，打断正在跑的会话）。

### 2. 自动切换（failover）

- 挂载在 `agent/request`、`agent/request-error`、`ctx.llm.stream`、`ctx.llm.prepareCall` 四处，
  所以面板、headless、ACP、SDK、子代理全部覆盖，不需要逐个适配。
- 失败后在同池、同档位内挑下一个候选；冷却表避免反复撞同一个坏模型。
- 同一厂商连续失败会升级为「厂商级故障」，跨厂商找候选。
- 一个模型真调失败两次会被判为不可用并退出选择器（「探测通过 ≠ 真调得通」）。
- **换模型必须装得下当前上下文**：候选窗口下限 = 会话上下文 + `failover.windowHeadroomTokens`
  （默认 32K）。装不下的候选直接排除，目录没给窗口的候选在落地前核验一次（最多
  `maxWindowChecks` 次）。贴着窗口上限也会立刻触发上下文压缩提示，所以余量不能省（0.3.4）。
- **付费优先**：当前不是免费模型时，只要还有付费/未知候选，就不选免费模型
  （`failover.preferPaidModels`，默认开）。可用性优先只在「真的没有更好的」时生效，
  并且会记 `stats.degradedPicks` 留痕（0.3.4）。

### 3. 可持续任务

- **切换后继续**：本轮以错误结束时，先尝试换模型；换不到则由插件补发一条「继续」
  （等价于用户手打一次），把没干完的任务干完。
- **续写带任务锚点**：补发的正文会说清「用户最后一条指令」和「中断前最后动作」，
  模型不必从上下文里反推目标（0.3.4）。
- **压缩提示不算任务**：正文明确声明「压缩 / 摘要 / compressible ranges 是系统在整理上下文，
  不是用户任务」，避免上下文管理提示被当成新指令（0.3.4）。
- **撞上限续写**：输出达到 `max-tokens` 上限时自动补发「继续」，有次数上限，防死循环。
- **断网恢复续跑**：识别为网络故障时**不补发**，进入静默等待；每几秒做一次 TCP 连通性探测
  （零 token），恢复后只补发一次「继续」。
- **降级不重置预算**：换到更小窗口 / 更低档位 / 免费替代付费的模型时，不把续写次数还回去，
  避免「一路向下切、一路续」把任务拖进弱模型循环（0.3.4）。
- 基础设施故障（插件上下文已销毁）一律不续：那是在同一个死上下文里空转，应另开会话。

### 4. 输入框「自动」开关与「本会话模型池」

- 位于输入框左侧模式区，样式跟随宿主主题，窄宽度下自动折叠成状态点。
- **开启** = 本会话接入自动切换；**关闭** = 不干预模型选择（官方选择器照常可用）。
- **点开就是一个菜单**：上半是自动开关，下半是「本会话模型池」——直接勾一个你自己建的池，
  这个会话就只在这些模型里自动切换（选池时自动一并打开）。「跟随默认」= 解除本会话绑定。
  同一个池可以给多个会话用，不同会话可以各用各的，互不影响。
- 开启时官方模型选择器被锁定（避免同一轮出现两个决策者），关闭后立即恢复。
- **开关就是开关**：菜单里那一行右侧有明确的开/关滑块，点整行即可切换（0.3.3 之前这里只有一行灰字，
  看得见「已关闭」却看不出可以点）。
- **什么时候会变灰**：只有当你把这个会话绑到一个**打开了「强制自动切换」或「拦截池外模型」的池**时，
  这一行才会变成「强制自动」并不可点 —— 这是池的设置，不是插件坏了；把那两个开关关掉即可恢复自控。
  默认池（全部可用模型）**不会**强制接管（0.3.3 起，之前出厂 `autoMode/enforce` 为 true，所有会话都被锁）。
- **关闭的准确边界**：关闭只是「不再主动抢先换模型」。如果当前模型真的报错
  （限流、额度、超时、流中断），默认仍会兜底切到可用模型 —— 否则任务会卡死在原地。
  想彻底不干预，把 `failover.routeAllErrors` 设为 `false` 即可（切模型只按错误码白名单）。
- 「已自动切换」提示显示在输入框上方，可点掉，只在不久前真的切换过时出现。

### 5. 模型池

- **列表里只有一个默认池：「全部可用模型」**。默认全部开启，自动切换在全量可用模型里挑，
  不需要先建池；不想用某个模型，就在这一行把它**关掉**（选择器和自动切换都会跳过它，随时能再打开）。
  关闭走的是模型自己的启用状态（与「厂商清单」每行的开关是同一个动作），不是池成员关系。
- **其它池全部由你自建**：一个名字 + 一串 `provider/model`，**可新建也可删除**。
  删除会一并解绑所有指向它的会话；新建后即使一个模型都没勾也会立刻落盘，重启不丢。
- 面板支持**搜索、厂商筛选、状态筛选、排序、批量开关/勾选**——几百个模型也不用滚动查找。
- 会话 → 池的归属：显式绑定 > cwd 前缀规则 > 工作区绑定 > 默认池。
  最省事的绑定方式是**在会话输入框「自动」菜单里直接选池**（见 §4）。
- 池字段：`autoMode`（该池会话强制自动切换）、`enforce`（拦截池外模型）、
  `tierLock`（切换时优先同档位）、`restrictWhenEmpty`（空池 = 空集，绝不回退全量目录）。
- 外部应用（桌面助手、自动化面板…）读的就是默认池：`GET /api/model-health/pet` 返回
  「全部可用模型」；旧的 `pet` 池已移除，`POST /pet` 明确回报 `deprecated: true, applied: false`。

### 5.1 功能开关

面板「功能开关」卡片，或 `GET/POST /api/model-health/prefs`，三个能力各自独立开关、
落盘在 `state.prefs`、即时生效（不写宿主 settings，不热重载、不需要重启）：

| 开关 | 关掉之后 |
| --- | --- |
| `failover` 自动换模型 | 不再主动切换；出错也不兜底 |
| `autoContinue` 失败后自动续写 | 截断/断网中断后不再补「继续」 |
| `healthScan` 定时健康检测 | 不再每 6 小时全量探测，只剩手动「一键检测」 |

### 6. 强弱分级

- 本地、离线、确定性：目录元数据（上下文窗口、最大输出、多模态、价格）+ 模型名/ID 线索
  （pro / max / opus / mini / flash …）+ 用户覆盖；延迟只做同档位内的排序，**不参与定档**。
- 切换时优先同档位（±1），避免旗舰挂掉后被悄悄换成免费小模型。
- 免费模型默认封顶在「轻量」档，可通过配置放宽。

### 7. 对其它插件开放

见 [`docs/API.md`](docs/API.md)。三种通道语义一致：

```js
// ① 进程内（推荐）
inject: ['modelHealth']
const route = await ctx.modelHealth.pick({ needWindow: 200000 })
await ctx.modelHealth.report({ ...route, ok: false, code: 'RATE_LIMIT' })

// ② HTTP（同源，本机回环）
GET  /api/model-health/v1/manifest     // 协议自描述，另一个 agent 读它就能接入
POST /api/model-health/v1/pick         // { provider?, model?, pool?, tierLock?, minWindow? }
POST /api/model-health/v1/report       // { provider, model, ok, code?, latencyMs? }
GET  /api/model-health/v1/models?pool=&healthy=1

// ③ OpenAI 兼容：两种入口，语义完全一致
baseURL = 'http://127.0.0.1:<端口>/v1'                       // 独立本地转发（面板里复制 Base URL + Key）
baseURL = '<host>/api/model-health/bridge/v1'                 // 挂在宿主端口下（无需额外端口）
```

本地转发有独立端口与 API Key，可选择性开启局域网中继（独立 Key）。配置与自证：
`GET/POST /api/model-health/bridge/config`。

---

## 安装

插件以「profile 包」的形式加载：profile 的 `package.json` 声明它，`node_modules` 里能解析到它，
重启后生效。下面两种方式任选一种。

### 方式 A：从源码目录安装（当前推荐，无需发布到 npm）

1. 把本仓库放到任意目录（例如 `<path-to-repo>`）。
2. 在 profile 的 `node_modules` 里建一个指向该目录的目录联接（Windows）：

   ```bat
   mklink /J "<profile>\node_modules\dsh-model-health" "<path-to-repo>"
   ```

   `<profile>` 指 `~/.dsh/profiles/desktop`，`<path-to-repo>` 指本仓库所在目录。
   POSIX 等价做法：`ln -s <path-to-repo> <profile>/node_modules/dsh-model-health`。
3. 把包名加进 profile 的 `dsh.profile.bundles`（排在 `@deepseek-ai/dsh-base` **之前**）：

   ```jsonc
   // profile/package.json
   {
     "dsh": {
       "profile": {
         "bundles": ["dsh-model-health", "@deepseek-ai/dsh-base"]
       }
     }
   }
   ```
4. 重启 DSH。

### 方式 B：用官方插件命令安装（包已发布到 npm 后）

```bat
resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add "dsh-model-health@0.3.4" -E
```

它会把包写进 profile 并装进 profile 的 `node_modules`。**不要**自己 `cd` 进 profile 跑 `pnpm`/`npm`：
profile 的依赖由官方包装命令转发，手动装容易与运行时版本错位。

### 验证安装成功

重启后：

```bash
curl -s --cookie "<dsh-auth cookie>" http://127.0.0.1:19387/api/model-health/failover | head -c 200
# {"ok":true,"enabled":true,...,"windowHeadroomTokens":32768,...}
```

或直接看设置页里的「模型健康」面板（输入框左侧出现「自动」胶囊也算成功）。

不要用 `settings.update` 或手改 `cordis.yml` 来启用：前者会热重载插件图并打断会话，
后者会被下一次 profile 重组覆盖。需要持久覆盖请写 `cordis.patch.yml`。

## 配置

全部配置都有默认值，不配置即可用。写入 profile 的 `cordis.patch.yml`：

```yaml
- id: model-health
  config:
    timeoutMs: 15000          # 单次探测超时
    concurrency: 3            # 探测并发
    throttleMinutes: 10       # 自动探测节流
    autoTestOnSession: true   # 新会话触发一次受限探测
    pool:
      defaultPool: session    # 未命中任何规则时使用的池
      tierLock: prefer        # prefer | off
      rules: []               # [{ pool, cwdPrefix }]
      workspaceBindings: []   # [{ pool, file }]  file 里读取 workspace 字段
    ranking:
      enabled: true
      freeNeverStrong: true
      overrides: {}           # { "provider/model": { tier, score, exclude } }
    switchNotice:
      enabled: true
    failover:
      enabled: true
      routeAllErrors: true      # false = 只按错误码白名单切换（Auto 关闭时更"不打扰"）
      routeAborted: false       # 用户按停后不再自动切换
      maxSwitchesPerTurn: 3
    bridge:
      enabled: true
      pool: ''                # 限定侧桥候选池；空 = 所有健康模型
    # 按厂商覆盖探测参数（不写死任何厂商名，慢网关/串行网关靠它）
    providers:
      "<provider-id>":
        concurrency: 1            # 并发探测路数，1 = 严格串行
        gapMs: 3500               # 每次探测前的间隔
        timeoutMs: 30000          # 单次探测超时
        include: '^open_'         # 只探测匹配的模型 id（正则）
        exclude: 'deprecated'     # 跳过匹配的模型 id（正则）
        throttleRetries: 2        # 被限流时多试几次
        throttleBackoffMs: 12000  # 重试间隔
```

运行中的开关（不落盘）通过 `POST /api/model-health/failover`、`/auto-mode`、`/auto-continue` 调整。

## 上下文安全（0.3.4）

一次真实事故（2026-12-09）的完整链条：网络中断 → 插件补发通用「继续」→ failover 连切两个报错模型
→ 落到一个 **256K 窗口的免费小模型**，而当时上下文已 **240K** → 上下文压缩插件注入
「compressible ranges」提示 → 弱模型把这条**系统提示**当成了任务，连跑两轮都没回到原任务上。

四个修复点，各自可关、可观测：

| 修复 | 做了什么 | 关闭方式 | 观测 |
| --- | --- | --- | --- |
| 任务锚点 | 补发正文附「用户最后一条指令 + 中断前最后动作（工具调用/结果）」 | `autoContinue.anchor=false` | `status().anchor`、`chains[].anchored`、`stats.anchored` |
| 压缩隔离 | 正文声明「压缩/摘要类提示不是任务」 | `autoContinue.isolation=false` | `status().isolation` |
| 窗口地板 | 候选窗口 ≥ 上下文 + 余量；未知窗口落地前核验；优先付费候选 | `failover.preferPaidModels=false`、`windowHeadroomTokens:0` | `stats.windowFiltered/windowChecked/windowGap/paidPreferred/degradedPicks` |
| 降级不重置 | 只有「非降级」的模型切换才清零续写预算 | `autoContinue.resetOnDowngrade=true`（回到旧行为） | `stats.downgrades/upgraded`、`recent` 里的 `downgrade-keep-budget` |

降级的判据全部是本地事实，不猜：新模型窗口装不下「上下文 + 余量」（`window-tight`）、
窗口比原来小 15% 以上（`window-shrink`）、强弱档位下降（`rank-drop`）、
免费替代付费（`free-model`）。信息不足时返回 `unknown`，调用方保持旧行为而不是硬判。

回归用例见 `test/continuity.test.mjs`（22 项，纯离线）。

## 数据与隐私

- 只在本机运行；HTTP 默认仅回环可访问（`bridge.token` 可加鉴权）。
- 状态写在 `~/.dsh/model-health/`（健康记录、目录缓存、诊断日志），不写宿主配置。
- 插件不含任何密钥；密钥始终留在宿主的凭证存储里。
- 仓库里只有通用逻辑：厂商、模型、路径、账号全部由使用者本地配置决定。

### 自证文件（排障用）

- `client-beacon.json`：前端最后一次自检。`phase` 为 `mount`/`t3`/`t12`/`poll`，
  `state` 是「座位|按钮|按下|锁|尺寸」的签名，例如 `ok|mounted|true|locked|55x24@1024`。
  只有当可见状态真的变化时才重写，所以它既能证明按钮渲染出来了，也能证明锁生效了。
  如果文件停在 `ok|absent…`，说明采集时页面上没有输入框（通常是没有打开会话），不是按钮丢了。
- `diag.jsonl`：最近 500 条内部异常（上限截断），不包含对话内容。

## 开发

```bash
npm test          # 纯函数与架构约束的离线测试
npm run scan      # 敏感信息扫描（本机路径 / 密钥 / 已配置厂商名）
```

测试不启动 DSH、不调模型、不读写用户数据。

## 许可

MIT，见 [LICENSE](LICENSE)。

---

## English

**A standard plugin for DSH: health-checked automatically, switches models automatically, keeps tasks
running, and integrates with anything.**

It probes every configured provider/model with real requests, keeps only reachable models in the
picker, fails over to a working model on rate limits / quotas / timeouts / stream failures, resumes
the interrupted turn (including after an output-limit cut or a network outage), and exposes the same
capability to other plugins through one documented protocol:

- in-process: `ctx.get('modelHealth')`
- HTTP JSON: `/api/model-health/v1/*` (self-describing via `/manifest`)
- OpenAI-compatible: `/api/model-health/bridge/v1/*`

By default automatic switching may use **every available model**; named pools are opt-in
restrictions you create, and both creation and deletion are exposed in the panel and the API.
Each capability — automatic switching, continue-after-failure, scheduled health checks — has its
own persisted switch (`/api/model-health/prefs`), so it can be turned off without a restart and
without touching host settings.

No vendor names, credentials, machine paths or third-party integrations are baked in. See
[`docs/API.md`](docs/API.md) for the integration contract and `LICENSE` (MIT).

### Install (English)

Symlink this repository into your DSH profile and list it in `dsh.profile.bundles`:

```bat
mklink /J "<profile>\node_modules\dsh-model-health" "<path-to-repo>"
```

```jsonc
{ "dsh": { "profile": { "bundles": ["dsh-model-health", "@deepseek-ai/dsh-base"] } } }
```

Then restart DSH. Once the package is on npm, the official command works too:
`resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add "dsh-model-health@0.3.4" -E`.
Verify with `GET /api/model-health/failover` — the response contains `windowHeadroomTokens`,
`preferPaidModels` and a `stats` block.

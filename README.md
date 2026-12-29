# dsh-model-health

**模型健康、自动切换、持续任务与对外契约 —— DSH（DeepSeek Harness）的模型层容错插件。**

把每个已配置厂商/模型的真实连通性测出来；运行中遇到限流、额度耗尽、超时、流中断时自动换到一个
确实可用的模型继续干活；并且把同一套能力以一个写清楚的协议开放给其它插件与本地服务。

- 自动检测：探测本机已配置的**所有**厂商与模型，只用真实请求，不写死任何厂商名
- 自动切换：挂载在 agent/request、request-error、ctx.llm.stream、ctx.llm.prepareCall 四处，面板、
  headless、ACP、SDK、子代理全部覆盖，不需要逐个适配
- 侧桥 failover：默认沿用上次跑通的健康模型（sticky），只有报错/失效才自动切换，不在每个请求间轮转
- 持续任务：切换后由系统发起「继续」；输出撞上限自动续写；断网静默等待恢复后自动续跑
- 对外契约：进程内 `ctx.get('modelHealth')`、HTTP `/api/model-health/v1/*`、OpenAI 兼容
  `/api/model-health/bridge/v1/*` 三种等价通道

> 插件本身**不包含**任何厂商密钥、账号、本机路径或第三方产品的私有对接。
> 厂商列表来自宿主配置；模型池由用户自己勾选；没有配置任何产品也能完整工作。

## 版本

- 桌面 / 引擎侧主包版本：**v0.3.5**（`package.json` / `index.js` 的 `PLUGIN_VERSION` 同步为 `0.3.5`）
- dsh-go 手机适配层版本：**v0.4.0**（独立包，独立版本号，见下）
- 协议版本：v1（`/api/model-health/v1/manifest` 自描述）
- 最低 DSH 版本：`>=0.2.0-rc.2 <0.3.0`（见 `package.json` 的 `engines.dsh`）
- Node.js：`>=20`

## 仓库布局

```
dsh-model-health/
├── index.js                # 引擎：探测 / 切换 / 续写 / 池 / 桥接 / HTTP 契约
├── failover.js              # 切换策略与候选挑选
├── auto-continue.js         # 中断后续写与任务锚点
├── lib/                     # 纯函数：rank / pools / contract / consumers / net-probe / session-context
├── docs/API.md              # 对外契约（给其它插件 / 本地服务读）
├── docs/INTEGRATION.md      # 接入样例
├── locale/{zh,en}.json
├── test/*.mjs               # 120 项离线测试
├── tools/sensitive-scan.mjs # 敏感信息扫描
├── dist/                    # 发布 tarball（含 v0.3.5）
└── dsh-go/                  # dsh-go 手机原生界面适配层（独立包，独立版本，见下）
    ├── package.json
    ├── cordis.patch.yml
    ├── lib/index.js         # 胶囊「自动」+ 状态条 + 面板（只走 HTTP 契约）
    └── test/pure.test.mjs   # 8 项离线测试
```

## 安装

### 方式 A：从源码目录安装（当前推荐，无需发布到 npm）

1. 把本仓库放到任意目录（例如 `<path-to-repo>`）。
2. 在 profile 的 `node_modules` 里建一个指向该目录的目录联接：

   ```bat
   mklink /J "<profile>\node_modules\dsh-model-health" "<path-to-repo>"
   ```
   POSIX 等价：`ln -s <path-to-repo> <profile>/node_modules/dsh-model-health`
3. 把包名加进 profile 的 `dsh.profile.bundles`（排在 `@deepseek-ai/dsh-base` **之前**）：

   ```jsonc
   // profile/package.json
   { "dsh": { "profile": { "bundles": ["dsh-model-health", "@deepseek-ai/dsh-base"] } } }
   ```
4. 重启 DSH。

### 方式 B：用官方插件命令安装（包已发布到 npm 后）

```bat
resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add "dsh-model-health@0.3.5" -E
```

它会把包写进 profile 并装进 profile 的 `node_modules`。**不要**自己 `cd` 进 profile 跑 `pnpm`/`npm`：
profile 的依赖由官方包装命令转发，手动装容易与运行时版本错位。

### 方式 C：从 release tarball 安装（更快、可离线复用）

```bash
dsh plugin --profile <你的profile> add https://github.com/970442024/dsh-model-health/releases/download/v0.3.5/dsh-model-health-0.3.5.tgz
```

### 验证安装成功

重启后：

```bash
curl -s --cookie "<dsh-auth cookie>" http://127.0.0.1:19387/api/model-health/failover | head -c 200
# {"ok":true,"enabled":true,...,"windowHeadroomTokens":32768,...}
```

或直接看设置页里的「模型健康」面板（输入框左侧出现「自动」胶囊也算成功）。

## 安装 dsh-go 手机适配层（可选）

dsh-go 手机原生界面需要单独装适配层，它只读引擎的 HTTP 契约，不复制任何逻辑：

```bash
cd dsh-go
dsh plugin --profile web add "$(pwd)"
```

装完后手机 App 输入框上方会出现「自动」胶囊、状态条与「模型健康」面板。

**两个包分开维护，版本号独立：**

| 包 | 目录 | 作用 | 当前版本 |
| --- | --- | --- | --- |
| `dsh-model-health` | 仓库根目录 | 引擎：探测 / 切换 / 续写 / 桥接，跑在电脑与任何 DSH 引擎里 | v0.3.5 |
| `dsh-go-model-health` | `dsh-go/` | 手机 dsh-go 原生界面：胶囊 + 状态条 + 面板，只读引擎的 HTTP 契约 | v0.4.0 |

两边版本不强制对齐：适配层只依赖引擎的 HTTP 端点（`/api/model-health/*`、
`/api/model-health/v1/*`），只要端点还在就兼容。适配层要求引擎 v0.3.4+。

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
      workspaceBindings: []   # [{ pool, file }]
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
    providers:
      "<provider-id>":
        concurrency: 1            # 并发探测路数，1 = 严格串行
        gapMs: 3500               # 每次探测前的间隔
        timeoutMs: 30000          # 单次探测超时
        include: '^open_'         # 只探测匹配的模型 id（正则）
        exclude: 'deprecated'     # 跳过匹配的模型 id（正则）
        throttleRetries: 2         # 被限流时多试几次
        throttleBackoffMs: 12000  # 重试间隔
```

运行中的开关（不落盘）通过 `POST /api/model-health/failover`、`/auto-mode`、`/auto-continue` 调整。

## 对外契约

三种通道语义完全一致，详见 `docs/API.md`：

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

// ③ OpenAI 兼容
baseURL = 'http://127.0.0.1:<端口>/v1'                       // 独立本地转发
baseURL = '<host>/api/model-health/bridge/v1'                 // 挂在宿主端口下（无需额外端口）
```

本地转发有独立端口与 API Key，可选择性开启局域网中继（独立 Key）。
`model: 'auto'` 会沿用上次跑通的健康模型（sticky），报错/失效才自动切换，不会每个请求轮流换上游。
配置与自证：`GET/POST /api/model-health/bridge/config`。

## 数据与隐私

- 只在本机运行；HTTP 默认仅回环可访问（`bridge.token` 可加鉴权）。
- 状态写在 `~/.dsh/model-health/`（健康记录、目录缓存、诊断日志），不写宿主配置。
- 插件不含任何密钥；密钥始终留在宿主的凭证存储里。
- 仓库里只有通用逻辑：厂商、模型、路径、账号全部由使用者本地配置决定。

## 开发

```bash
npm test          # 120 项纯函数与架构约束的离线测试
npm run scan      # 敏感信息扫描（本机路径 / 密钥 / 已配置厂商名）
cd dsh-go && node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load   # 适配层检查
cd dsh-go && node --test test/pure.test.mjs   # 适配层 8 项测试
```

测试不启动 DSH、不调模型、不读写用户数据。

## 许可

MIT，见 [LICENSE](LICENSE)。

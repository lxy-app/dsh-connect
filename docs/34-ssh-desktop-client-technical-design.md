# DSH 桌面连接中心技术设计

- 文档状态：技术 RFC（已合并一轮独立架构 / 安全评审修订），待真实 DSH P0 验证；不是已实现能力
- 日期：2026-12-29
- 上游产品方案：[DSH 桌面连接中心产品方案](23-ssh-desktop-client-product-design.md)
- 首发范围：macOS P0 技术验证；通过后再进入个人多实例 MVP
- 当前 DSH 依据：本机 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-web-app` `0.4.0-rc.1` 的随附文档与源码；未据此宣称其他版本兼容
- 2026-12-29 技术选型确认：**首发继续使用 Electron**；Rust + GPUI + WKWebView 不进入本轮 P0 并行验证，后续若重新评估仍须通过同一套真实 DSH、安全与资源验收

> 🧠 **From Hindsight memory (Conventions and patterns, Component map)** — 既有工程采用“默认失败关闭、明确验证边界、新桌面壳先做限范围 P0”的约定；本客户端是独立的 SSH 直连产品，不进入现有手机 → Rust Server → Connector → DSH 链路，也不继承 Connect 的 grant、后台策略或审计。

## 0. 结论先行

建议采用 **独立 npm 工程 `apps/desktop/` + Electron + TypeScript + 系统 OpenSSH + 每实例独立 `WebContentsView` / 持久 `session.partition`**。Electron 主进程统一持有连接配置、固定回环监听、连接代次、Web 策略和凭据引用，并通过必需 signed supervisor 管理 SSH 子进程；OpenSSH 通过独立 ControlMaster 与按需 `ssh -W` 通道转发 TCP，不直接持有浏览器 Origin 端口。壳 Renderer 只展示本地管理 UI；远端 DSH Web 不加载任何特权 Preload。

但当前只建议批准 **macOS P0 技术验证**，不建议跳过真实验证直接进入完整 MVP。P0 必须证明：

1. 两个真实 DSH Web 实例能同时登录、流式通信、上传下载并恢复。
2. 固定本地端口被占用时失败关闭，不自动换端口；隧道断开后旧页面请求只能被固定 listener 拒绝，不能到达端口抢占者。
3. 首次主机密钥、主机密钥变化、Agent、私钥口令和密码在打包后的非交互进程中都有可控闭环。
4. Web 导航、子资源、WebSocket、弹窗、下载和权限六类策略可执行且不妨碍已声明的 DSH 功能。
5. 应用退出、进程异常和休眠唤醒不会留下未受控的隧道或错误的 `ready` 状态。

实施顺序上，P0-0 / P0-1 可按本文硬约束开始；P0-2 必须先实现根 `/` 与匿名配对脚本的双请求 Probe，不能以静态页或旧 `/ui/` 假设进入真实双实例验收。

### 0.1 对产品方案的强制修订

| 产品方案原表述 | 本技术设计的修订 | 原因 |
|---|---|---|
| 本地端口被占用时“自动换端口” | **失败并提示，不自动换端口**；只允许用户显式修改 | DSH Cookie audience 包含 `host:port`，LocalStorage / IndexedDB 也按 Origin 隔离；换端口不是透明恢复 |
| 隧道中断后“保留当前页面” | 保留实例身份和持久 Web 数据，但**立即销毁旧远程 WebContents**；重连后新建页面 | 防止 SSH 退出、端口被其他进程占用后，旧页面把 Cookie 或请求发给错误服务 |
| 本地“只保存连接配置和诊断” | 还会保存每实例 Cookie、LocalStorage、IndexedDB、缓存等 Chromium 站点数据 | 持久分区必然产生本地 Web 数据，必须纳入隐私与删除语义 |
| “仅允许预期 Origin”作为统一 Web 策略 | 分为主导航、子资源/子框架、WebSocket、弹窗、下载、权限六套规则 | 单一路径无法同时保证 DSH 功能完整与最小权限 |
| 端口重新分配后“Web 数据仍只归属原 connectionId” | 数据仍不跨实例，但**不承诺换端口后原登录和 Origin 数据仍可用** | 分区隔离与 Origin 可用性是两个不同问题 |
| 打开 DSH `/ui/` 入口 | 当前基线只打开 `localOrigin + '/'`；Token 仅在 `/?token=` 兑换 | DSH `0.4.0-rc.1` 的 `/ui/` 为 404，`/` 未登录时返回正常 401 HTML 登录页 |
| 原生登录 / 浏览器配对作为同一笼统流程 | Token 与 8 位码配对纳入 P0；QR 邀请链接在默认回环 advertised URL 下不支持 | 8 位码配对需要另一已登录 owner 批准，QR host 检查要求 advertised authority 匹配 |

### 0.2 技术决策清单

| 编号 | 决策 | 收益 | 代价 / 否决条件 |
|---|---|---|---|
| TD-1 | 新建独立 `apps/desktop/` npm 工程 | 与 Server、Connector、Admin 解耦，独立 lockfile、构建和发布 | 不加入根 npm workspace，不复用 Connector 运行时 |
| TD-2 | Electron `BaseWindow` + 本地壳视图 + `WebContentsView` | 统一 Chromium，支持独立分区和细粒度策略 | 内存与升级成本较高；P0 记录资源基线 |
| TD-3 | 首选系统 OpenSSH ControlMaster + `ssh -W`，固定 argv、`shell: false` | 复用 SSH Config、Agent、known_hosts 和标准算法，同时让 Electron 始终持有固定 Origin 监听 | multiplex `-W`、Askpass、通道开销和打包路径必须实测；失败则另评内嵌 SSH |
| TD-4 | `connectionId + generation + attemptId` 绑定全部异步结果 | 阻止退出、重连和配置修改之间的竞态 | 所有适配器事件必须携带代次，不允许绕过服务层 |
| TD-5 | 本地 `127.0.0.1:port` 在 Profile 中持久固定 | 保持 Origin、Cookie 和站点数据稳定 | 端口冲突时不自动恢复，用户需显式处理 |
| TD-6 | 隧道失效先关闭网络并销毁活动通道和远程页面，再重连 | 避免旧页面请求落入端口占用者 | 未提交的页面草稿可能丢失；远端 DSH 已持久数据不受影响 |
| TD-7 | 每实例 `persist:dshc-instance-<uuid>`，远程页面无 Preload | Cookie / 存储隔离，远程内容无本地特权 | 不能依赖跨实例登录共享；清除数据需显式实现 |
| TD-8 | 远程请求默认仅允许当前精确 Origin | 限制远程页面访问其他本地服务 | 合法外部资源必须经真实兼容矩阵逐项放开 |
| TD-9 | 本地 JSON Store + 原子写入，不引入数据库 | 配置规模小，减少运维与依赖 | 损坏必须失败关闭；不提供云同步和团队协作 |
| TD-10 | Electron `safeStorage` 作为可选秘密加密后端 | macOS 使用系统 Keychain 保护加密密钥 | 默认不保存密码；不可用时只能内存保存或失败 |
| TD-11 | 无中心服务、消息队列、缓存服务或远程遥测前置 | 保持独立 SSH 直连价值 | 使用统计和更新服务都不是连接链路依赖 |
| TD-12 | DSH Web 适配按版本矩阵验证 | 防止把单版本行为推广到所有 DSH | 仅对实测组合声明支持，不做 DOM 补丁兼容 |
| TD-13 | 本地壳通过窄 IPC 管理实例，远程 Web 无 IPC | 降低远程内容提权面 | 每个 IPC 仍需校验 sender、URL、参数和当前代次 |
| TD-14 | P0 后再确定资源休眠和跨平台策略 | 避免无数据优化和三平台差异放大 | 多开资源不足时不能靠隐藏状态伪装稳定 |
| TD-15 | 浏览器固定端口由 Electron `net.Server` 持有，OpenSSH 不直接 `-L` 监听该端口 | SSH 退出到 Main 收到事件之间，其他进程也无法抢走浏览器 Origin；断线时 listener 可拒绝新连接 | 每个 TCP 连接需要受控 `ssh -W` channel；必须验证性能、背压、并发上限和清理 |

## 1. 需求理解、约束与假设

### 1.1 技术目标

- 用户能通过保存的实例配置，一键建立 SSH 本地转发并打开已经运行的 DSH Web。
- 多实例同时运行时，实例身份、认证、Web 存储、隧道和页面生命周期互不串用。
- SSH、主机密钥、认证、本地监听、远端 Web、页面渲染故障能分层定位。
- 断线恢复不会自动切换 Origin、无限刷新、重复创建隧道或把旧请求发往新占用者。
- 远程 DSH Web 作为不可信远程内容处理，即使它是用户主动选择的实例，也不能访问 Node、SSH 管理器、凭据库和任意文件。
- 所有能力均可单元测试、集成测试，并在真实 macOS + 真实 OpenSSH + 真实 DSH 双实例环境验收。

### 1.2 非目标

本设计不实现：

- Connect Server、Connector、配对授权、protocol v1、WSS 设备管理或后台审计集成。
- DSH 会话、审批、模型、文件等业务 UI 的重写。
- DSH Session Log 直接读取、DOM 抓取任务状态或跨实例内容聚合。
- 远端 DSH 启动、停止、守护和任意 Shell。
- 通用端口转发管理器、远程桌面、团队权限、云同步。
- Windows / Linux 支持承诺；后续复用领域逻辑，但系统适配和验收独立进行。

### 1.3 威胁模型

纳入防护：

1. 本机其他进程预先或随后占用实例的固定回环端口。
2. SSH 子进程退出与页面导航、健康检查、重连之间的竞态。
3. 被攻陷或错误的远端 Web 内容尝试访问其他本地端口、外部站点或本地能力。
4. 主机密钥首次信任、变化、认证提示和日志中的秘密泄露。
5. 多实例 Cookie、LocalStorage、IndexedDB、缓存、下载和权限相互污染。
6. 应用升级后 DSH Web 行为变化导致错误的兼容假设。

不承诺抵御：

- 已控制同一 macOS 用户账户或主进程的高权限恶意代码。
- 用户主动信任错误 SSH 主机密钥、向错误 DSH 输入 Token 或主动下载并执行恶意文件。
- 远端 DSH 自身授权模型的缺陷；桌面壳不替代 DSH 原生认证和授权。

**回环绑定不是本机进程隔离。** 本设计的安全目标是防止旧页面意外向错误服务发送凭据，并限制远程页面的网络与本地能力，而不是宣称能防御同账户恶意进程。

### 1.4 当前已核实的 DSH 事实

依据 `0.4.0-rc.1` 随附 `@deepseek-ai/dsh-web-app/README.md`、`src/startup.ts`、`dsh-client-connection/src/api-request-trust.ts`、`dsh-client-remote-connection/src/{index,remote-auth,anonymous-assets}.ts` 和 `dsh-host-authentication-token/src/browser-auth.ts`：

- Web 默认端口为 `3080`，支持回环监听和 SSH 场景下由客户端持有本地转发地址；当前应用根入口是 `/`，不是 `/ui/`。
- `GET /?token=<启动 Token>` 成功兑换后返回 `303 Location: ./` 并设置 Cookie；未认证 `GET /` 返回 **401 HTML 登录页**，包含 Token 表单、配对元素和 `Accept-CH` 头，不含已认证页面才会注入的 `window.__DSH_BOOT__`。
- Token 登录使用 `dsh-auth-*` Cookie；8 位码配对 / QR 使用 `dsh-remote-*` Cookie。二者都是 `HttpOnly; SameSite=Strict`，HTTPS 时附加 `Secure`；`dsh-auth` 在 HTTP 下以 `host:port` 为 audience，`dsh-remote` 始终使用完整 Origin。换端口均不能视为原登录透明延续。
- 浏览器 Cookie 会按 hostname 发往不同端口；虽然不同 authority 的哈希使 Cookie 名不同、并非简单同名覆盖，但原始 Cookie 可能泄露给同 hostname 其他端口，且换端口后服务端找不到对应名称。独立 partition 不能由“使用不同端口”替代。
- API 与 WebSocket 均有认证；Host fence 接受回环 hostname，`sec-fetch-site: cross-site` 被拒绝，**仅当请求携带 Origin 时**要求其 host 与 Host authority 一致。无 Origin 不等于已认证，后续仍需 Cookie / Peer 准入。
- 当前 WS mux 路径为 `/api/remote.mux`；8 位码配对需要另一已登录 owner 批准。QR 邀请链接在默认回环 advertised URL 下不作为本客户端支持能力。
- 本壳不提供 DSH Desktop Preload，因此 DSH 以 **Web runtime** 运行；快捷键按 Web 映射验收，DSH Desktop 专属桥接能力不声明支持。

这些事实只支持当前版本的适配设计；具体 HTML 标识、静态资源、登录和 WebSocket 路径仍需 P0 固化 fixtures。

## 2. 候选方案与取舍

### 2.1 桌面壳

| 方案 | 适配度 | 主要问题 | 结论 |
|---|---|---|---|
| Electron | Chromium 与 DSH Web 一致性好；分区、请求、下载和权限 API 完整 | 包体、内存、签名和安全升级成本 | **P0 首选** |
| Tauri / 系统 WebView | 包体较小，Rust 能力可复用 | macOS WebKit 与 Chromium 行为差异；分区与请求控制需另证 | 不在 P0 并行探索 |
| 浏览器扩展 / 书签 | 安装轻 | 无法完整持有隧道和视图生命周期 | 不满足核心需求 |
| 重写 DSH 客户端 | 可深度定制 | 持续追逐 DSH 业务协议和 UI，成本最高 | 明确排除 |

### 2.2 SSH 实现

| 方案 | 收益 | 代价 | 触发条件 |
|---|---|---|---|
| 系统 OpenSSH ControlMaster + `-W` | 配置、Agent、known_hosts、算法与跳板语义最接近用户现状；Electron 可持续持有固定监听 | 非交互提示和错误码需要适配；每条 TCP channel 的进程开销需验证 | **P0 首选** |
| Node 内嵌 SSH 库 | Host key、密码和口令回调可直接编程；错误结构可控 | 需自行补齐 SSH Config、known_hosts、Agent 与算法兼容；本地监听仍需自己持有 | 仅当 OpenSSH P0 被否决后另立 ADR |
| 自带 OpenSSH 二进制 | 路径与版本固定 | 签名、更新、多架构和供应链维护显著增加 | MVP 不采用 |
| 远程命令启动并代理 DSH | 可自动准备环境 | 扩大远程命令、Token 和进程守护边界 | 明确排除 |

若切换到内嵌 SSH 库，不允许静默丢弃以下能力：严格主机密钥校验、首次指纹确认、变化阻断、Agent、私钥口令、密码、固定 Origin、代次取消和进程退出清理。

不采用“OpenSSH 直接 `-L` 持有浏览器 Origin 端口”作为最终安全模型：SSH 实际退出与 Main 收到 `exit` 之间始终存在调度窗口，旧 Renderer 可能在该窗口内向已被其他进程占用的同端口发请求。仅提前销毁视图不能从数学上消除该窗口。由 Electron 持有固定 listener，断线期间继续占用端口并拒绝连接，才能移除这条端口重绑路径。

### 2.3 本地配置存储

选择单个有界、版本化 JSON 文件，而非 SQLite：

- 实例数量是个人桌面级，无关系查询和事务分析需求。
- 写入通过单进程队列串行化，临时文件 + fsync + rename 原子替换。
- 文件权限 `0600`，父目录 `0700`；损坏、未知 schema 或部分写入时停止连接操作并提示，不自动重置为 `{}`。
- 秘密不进入 Profile JSON；可选密文单独存放，引用只包含不透明 `credentialId`。

## 3. 总体架构与职责边界

### 3.1 系统上下文

```mermaid
flowchart LR
    U[用户] --> S[本地壳 Renderer]
    S <-- 窄 IPC --> M[Electron Main]
    M --> P[Profile Store]
    M --> K[safeStorage / Keychain]
    M --> L[固定 Loopback TCP Listener]
    M --> V[Signed SSH Supervisor]
    V --> T[OpenSSH ControlMaster / -W Channels]
    M --> W[Instance Web Manager]
    W -->|无 Preload 的 WebContentsView| L
    L -->|仅当前 attempt 的受控 TCP pipe| T
    T -->|SSH direct-tcpip| R[远端 127.0.0.1:remotePort]
    R --> D[已经运行的 DSH Web]
```

不存在以下依赖：

```text
apps/desktop ─X→ server-rs / Connector / protocol v1 / PostgreSQL
远端 DSH Web ─X→ Electron Main / Node / SSH Adapter / Keychain
```

### 3.2 进程与视图模型

```text
Electron Main（唯一能力拥有者）
├── Connection Service / 状态机 / 重连调度
├── 固定 Loopback Listener / 活跃 socket 与背压
├── Signed Supervisor Client / 父死清理协议
│   └── Signed SSH Supervisor → OpenSSH ControlMaster 与按需 -W channel
├── Profile Store / safeStorage / 脱敏诊断
├── Shell Window
│   └── 本地 Shell WebContents（有窄 Preload）
└── Instance Web Manager
    ├── Instance A WebContentsView（partition A，无 Preload）
    └── Instance B WebContentsView（partition B，无 Preload）
```

- Main 不渲染不可信 HTML，不把远程 DOM 内容传入壳 HTML。
- Shell Renderer 不直接创建 `WebContentsView`，不接收 SSH 进程对象、文件描述符或秘密。
- 远程视图与壳视图不是同权页面；远程视图没有 `dshc` IPC API。
- 不使用已废弃的 `BrowserView`，不启用 `<webview>` 标签。

### 3.3 建议目录

```text
apps/desktop/
├── package.json
├── package-lock.json
├── README.md
├── AGENTS.md
├── electron.vite.config.ts
├── src/
│   ├── main/
│   │   ├── index.ts                    # composition root
│   │   ├── app-lifecycle.ts
│   │   ├── connection/
│   │   │   ├── connection-service.ts
│   │   │   ├── connection-machine.ts
│   │   │   ├── connection-types.ts
│   │   │   └── reconnect-policy.ts
│   │   ├── ssh/
│   │   │   ├── openssh-tunnel.ts
│   │   │   ├── openssh-args.ts
│   │   │   ├── openssh-config.ts
│   │   │   ├── openssh-errors.ts
│   │   │   ├── askpass-bridge.ts
│   │   │   ├── supervisor-client.ts
│   │   │   ├── openssh-channel.ts
│   │   │   └── loopback-listener.ts
│   │   ├── web/
│   │   │   ├── instance-view.ts
│   │   │   ├── web-request-policy.ts
│   │   │   ├── web-permission-policy.ts
│   │   │   ├── download-manager.ts
│   │   │   └── dsh-web-probe.ts
│   │   ├── store/
│   │   │   ├── profile-store.ts
│   │   │   ├── profile-schema.ts
│   │   │   └── credential-store.ts
│   │   ├── ipc/
│   │   │   ├── shell-ipc.ts
│   │   │   └── shell-sender-guard.ts
│   │   └── diagnostics/
│   │       ├── events.ts
│   │       ├── redaction.ts
│   │       └── diagnostic-export.ts
│   ├── preload/shell.ts
│   ├── renderer/                       # React 本地壳 UI
│   └── shared/shell-contract.ts        # 仅 Main ↔ Shell DTO
├── test/
│   ├── unit/
│   ├── integration/
│   ├── web-security/
│   └── fixtures/
├── scripts/
│   ├── verify-packaged-app.mjs
│   └── verify-real-dsh-p0.mjs
├── native/ssh-supervisor/            # P0 必需，签名原生父死监督 helper
└── resources/
```

目录是实施约束而非要求一次性创建所有文件。P0 只实现验证所需最小纵向切片；不得先搭建通用插件系统、事件总线或 Repository 框架。

## 4. 核心数据模型与本地数据

### 4.1 Profile Store

```ts
interface ProfileStoreV1 {
  schemaVersion: 1
  profiles: ConnectionProfileV1[]
}

interface ConnectionProfileV1 {
  connectionId: string                 // 随机 UUID，永不复用
  profileRevision: number              // 仅 SSH/远端/本地端点/重连配置变化递增；显示与组织元数据不变
  displayName: string
  color: string
  group?: string
  favorite: boolean
  note?: string
  ssh: {
    target: string                     // hostname、IP 或 SSH Config Alias
    user?: string
    port: number                       // 默认 22
    authMethod: 'agent' | 'private_key' | 'password'
    privateKeyPath?: string            // 仅引用，不复制 key bytes
    credentialId?: string              // 仅用户显式选择保存时存在
  }
  remote: {
    host: '127.0.0.1' | '::1'          // MVP 仅远端回环
    port: number                       // 默认 3080
  }
  local: {
    host: '127.0.0.1'
    port: number                       // 创建时分配并持久固定
  }
  partitionKey: string                 // persist:dshc-instance-<connectionId>
  reconnect: {
    enabled: boolean
    maxAttempts: number
  }
  createdAt: string
  updatedAt: string
  lastSafeError?: {
    code: string
    at: string
  }
}
```

严格校验：

- 拒绝未知字段、非规范 UUID、非法端口、空显示名和任意 `partitionKey`。
- `partitionKey` 必须由 Store 根据 `connectionId` 派生，不接受导入文件指定其他实例分区。
- `local.host` 不可修改；`remote.host` MVP 仅允许远端回环，避免演化为通用内网转发器。
- 同一 Profile 内所有实例的 `(local.host, local.port)` 唯一。
- SSH 目标只作为单个 argv 传递，不解析成 Shell 片段；包含控制字符的输入直接拒绝。
- `ssh.target`、`ssh.user`、`privateKeyPath` 不得以 `-` 开头；不能依赖可选 `--` 行为阻止选项注入。
- 配置导入若与现有 `connectionId` 冲突，生成新 UUID 和新分区，不能复用对方 Web 数据。

### 4.2 RuntimeConnection

```ts
interface RuntimeConnection {
  connectionId: string
  profileRevision: number
  generation: number                   // 每次使旧运行时失效即递增
  attemptId: string                    // 每次 SSH 尝试随机生成
  desiredState: 'connected' | 'disconnected'
  phase: ConnectionPhase
  localOrigin: string                  // 由固定 local host/port 派生
  listener?: {
    owner: 'electron-main'
    activeChannels: number
  }
  tunnel?: {
    masterPid: number
    controlPath: string
    startedAt: string
  }
  webContentsId?: number
  retryCount: number
  nextRetryAt?: string
  lastError?: SafeConnectionError
}
```

`RuntimeConnection` 不持久化 PID、ControlPath、attemptId、密码、私钥口令、Token、Cookie、WebContents 状态或完整 URL。应用启动时所有运行时均为 `disconnected`，是否自动恢复由用户设置决定。

### 4.3 本地 Web 数据与删除语义

每个持久分区可能包含：

- DSH Cookie 与其他站点 Cookie。
- LocalStorage、IndexedDB、Cache Storage、Service Worker 数据。
- HTTP 缓存、站点权限和 Chromium 内部状态。

因此：

1. “清除 Web 数据”只作用于当前实例 Session：先关闭该实例所有远程视图，再清除 storage 与 cache；成功后下一次打开需要重新登录。
2. “删除实例”默认先断开并清除该实例 Web 数据，再删除 Profile；不使用手工递归删除 Chromium 目录。
3. 清除或删除任一步失败都展示实际结果，不宣称全部完成；不能误清其他 partition。
4. 切换标签不清理数据；退出应用保留持久分区；主动退出登录由 DSH 自己处理。
5. 显式修改本地端口不迁移 Cookie / Origin 存储。保存前提示可能需要重新登录，原端口草稿、站点数据和 DSH Web 快捷键自定义不可见。

## 5. SSH 隧道详细设计

### 5.1 OpenSSH 调用约束

所有 OpenSSH 调用最终都由 signed supervisor 以固定绝对路径、argv 数组和 `shell: false` 启动，目标、路径和转发分别是独立参数。禁止字符串拼接后交给 Shell。默认 executable 为 `/usr/bin/ssh`，主机发现为 `/usr/bin/ssh-keyscan`；Homebrew OpenSSH 不在默认支持范围。`ssh -V` 的版本输出可能位于 stderr。

架构分为两层：

1. **Electron 固定 listener**：`net.Server.listen({ host: '127.0.0.1', port: localPort, exclusive: true })`，从连接准备开始一直持有到用户断开 / 关闭标签 / 删除实例；自动重连不释放。
2. **OpenSSH 加密通道**：当前 attempt 使用独立 ControlMaster。listener 接受 TCP 后，只通过该 master 的 ControlPath 创建 `ssh -W remoteHost:remotePort` direct-tcpip channel，并将 socket 与 channel stdio 双向 pipe。

Master 参数语义固定为：

```text
ssh
  -M -N -T -a -x
  -S <本次 attempt 的私有 ControlPath>
  -o ControlMaster=yes
  -o ControlPersist=no
  -o UpdateHostKeys=no
  -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=<系统用户 known_hosts 与 App known_hosts>
  -o GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts
  -o CheckHostIP=no
  -o ClearAllForwardings=yes
  -o Tunnel=no
  -o ForwardAgent=no
  -o ForwardX11=no
  -o PermitLocalCommand=no
  -o RemoteCommand=none
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=3
  -o TCPKeepAlive=yes
  <target>
```

每个受控 channel 使用：

```text
ssh
  -S <当前 attempt 的 ControlPath>
  -T
  -o ControlMaster=no
  -o ControlPath=<当前 attempt 的 ControlPath>
  -o BatchMode=yes
  -o NumberOfPasswordPrompts=0
  -o ConnectTimeout=5
  -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=<与 Master 相同>
  -o GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts
  -o CheckHostIP=no
  -o ClearAllForwardings=yes
  -o Tunnel=no
  -o ForwardAgent=no
  -o ForwardX11=no
  -o PermitLocalCommand=no
  -o RemoteCommand=none
  -W <remoteHost>:<remotePort>
  <target>
```

`-W` 本身也隐含 `-N`、`-T`、`ExitOnForwardFailure` 和 `ClearAllForwardings`；显式固定这些语义是为了防止配置差异，P0 仍需核对目标 macOS OpenSSH 实际行为。Master 不带 `-f`，保证 supervisor 持有的 PID 与 `-O check` 报告一致。`ControlPersist` 不能作为父死清理机制，它可能在空闲无 channel 时终止正常 Master。

根据配置追加：

- 显式 SSH 端口使用独立 `-p <port>`，显式用户使用独立 `-l <user>`。
- 私钥方式才追加 `-i <privateKeyPath>`，不复制私钥内容。
- Agent 探测使用 `BatchMode=yes` 和 `NumberOfPasswordPrompts=0`，防止后台无提示挂起。
- 显式密码 / 私钥口令尝试使用 `BatchMode=no`、`NumberOfPasswordPrompts=1` 和 Askpass 桥；主机密钥仍保持 `StrictHostKeyChecking=yes`。
- 只有 Master 可以请求密码 / 口令；`-W` channel 必须非交互，不得绕过 Master 再次向用户弹认证框。
- slave 环境中显式删除 `SSH_ASKPASS` 与 `SSH_ASKPASS_REQUIRE`，且带完整目标、用户、端口、私钥引用和 known_hosts 参数。即使极小 TOCTOU 中发生 OpenSSH 回退直连，也只能以 BatchMode 访问严格校验的同一 sshd，不能弹认证框。
- ControlPath 位于本次 attempt 的私有短路径目录，目录 `0700`、属主为当前 uid、不得为符号链接；完整路径控制在 **90 字节以内**，低于 macOS `sun_path` 104 字节上限。不得复用、查询或操作用户已有 ControlMaster。
- `-a -x` 禁止向远端转发 Agent 和 X11；本地使用 Agent 完成认证不受影响。
- `ClearAllForwardings=yes` 清除用户 SSH Config 中的额外 Local / Remote / Dynamic forwarding，不能出现实例未声明的监听。
- `UpdateHostKeys=no` 禁止 OpenSSH 自动更新已知主机密钥；所有信任新增和变化都走本产品显式确认流程。
- IPv6 转发地址按 OpenSSH 语法加方括号，不用字符串替换猜测。
- 不依赖 `--` 阻止选项注入；Profile 直接拒绝以 `-` 开头的 `target`、`user`、`privateKeyPath` 以及所有控制字符。

环境变量使用白名单构造，保留 `HOME`、固定系统 `PATH`、`SSH_AUTH_SOCK`、locale 和必要临时目录；不得把 Electron 进程中的模型密钥、Token 或 `DSH_*` 全量继承给子进程。stdin 不用于传密码。`UserKnownHostsFile` 可在同一参数中包含系统用户文件和 App 文件，路径按 OpenSSH 配置语法分别引用；P0 必须验证带空格路径、缺失文件和同名异 key 冲突，任一歧义均失败关闭。`CheckHostIP=no` 表示信任键只绑定解析后的 SSH 主机 / HostKeyAlias，不额外绑定动态 IP；严格 host key 验证仍开启，该口径及其安全影响必须进入 P0 评审。

### 5.1.1 固定 listener 与 channel 数据面

`LoopbackListener` 必须满足：

- 启动时实际 bind 成功才继续；`EADDRINUSE` 返回 `local_port_unavailable`，不先探测后释放再交给另一个进程。
- `server.listening` 与 `server.address()` 确认唯一监听 `127.0.0.1:<localPort>`；Main 直接持有 Server 对象，不需要通过 PID / lsof 推测所有权。
- 只有 `desiredState === 'connected'`、当前 generation 有效且 Master 通过近期 `-O check` 时，才允许在 `web_checking`、`ready`、`degraded` 创建 channel。必须包含 `web_checking`，否则 Probe 被自家代理拒绝；必须包含 `degraded`，否则远端 DSH 恢复后无法刷新。
- 每个新 socket 前先执行单飞 `-O check` / 熔断检查；`reconnecting`、`disconnecting`、`disconnected` 或 check 失败时同步 `socket.destroy()`，不 spawn 新进程。每实例与全局同时限制活跃 channel 数和每秒新建速率，超限返回 `ssh_channel_limit_exceeded`，不能形成回退直连 / fork 风暴。
- 每个 socket 与唯一 channel child 配对，跟踪双向 error / close / exit，任一端失败都通过幂等 `cleanupOnce()` 销毁另一端。`socket`、child stdin / stdout / stderr 全部挂 error / data 监听，防止未捕获 `EPIPE` 和 stderr 管道写满。
- 双向转发处理 `pause/resume/drain` 和 half-close：socket end → child stdin end，child stdout end → socket end；通道建立有独立超时，长生命周期 WebSocket 不使用普通请求超时强杀。持续消费 stderr，只保留有界脱敏尾部。
- 单个 `-W` 因远端 DSH 端口拒绝而失败，只关闭对应 socket并归类 `web_unreachable` / `degraded`，**不得误判 Master 退出或重启 Master**。
- 主动断开先把该 partition 的网络闸门切为全拒绝，再拒绝新 channel 并销毁全部活动 socket / `-W`，随后销毁远程 WebContents、终止 Master，最后才关闭固定 listener。
- 自动重连期间固定 listener 不关闭，因此其他进程无法 bind 浏览器 Origin；旧页面即使尚未完成销毁，也只能连接到仍由 Main 持有的 listener，不能连接到端口抢占者。

该模型的主要成本是每个 TCP 连接对应一个受控 `ssh -W` 进程，以及 Main / supervisor 的 socket、pipe 和 FD。所有 channel 还共享 Master 的单条 TCP，存在大文件传输对 WS 的队头影响。P0 必须测量连接建立开销、FD / 进程峰值、背压、大文件和清理；若实测不可接受，可比较“内嵌 SSH 单连接多 channel”，但不能退回直接 `-L` 后仍宣称已消除重绑窗口。

### 5.2 SSH Config Alias

通过有超时的 `ssh -G <target>` 只读解析有效配置，用于支持性检查和诊断分类，不修改用户配置。

MVP 支持矩阵：

| 能力 | MVP 口径 |
|---|---|
| 直接 Host / IP、用户、端口 | 目标支持，必须验收 |
| Alias 中的 HostName、User、Port、IdentityFile | 目标支持，必须验收 |
| 系统 Agent / 默认身份 | 目标支持，必须验收 |
| 系统与 App managed known_hosts | 目标支持，必须验收 |
| ProxyJump / ProxyCommand | 仅预信任 HostKey + Agent 的单跳 ProxyJump 已验收；ProxyCommand、密码、多跳、自动指纹发现不支持 |
| RemoteCommand / LocalCommand | 不支持；隧道强制 `-N -T` 且禁用 LocalCommand |
| 用户自定义其他转发 | 不继承为本产品能力；Master / channel 均清除额外 forwarding |

如果 `ssh -G` 解析出的 `proxycommand` 非空，或含未验收命令配置，应在连接前给出 `ssh_option_unsupported`，而不是表面成功但行为不同。`proxyjump` 仅在下述受限模型内允许，其他值与链路仍失败关闭。还要核对命令行 override 与列表型选项的实际优先级，不能只凭 `ssh -G` 输出推断副作用已消失。

### 5.3 首次主机密钥与变化

首选流程：

1. 以严格模式执行 SSH 验证；已有系统 / App known_hosts 且匹配才继续。
2. 未知主机先清理失败 attempt，再以独立 `discoveryId` 进入发现流程。通过 `ssh -G` 取得解析后的 `hostname` / `port` / `hostkeyalias` / 算法配置，对解析后的主机执行 `/usr/bin/ssh-keyscan -T 5 -p <port> <hostname>`；只展示主机别名、地址摘要、密钥类型和 SHA256 指纹，明确标记为“未经带外验证”。
3. 用户核对并明确信任后，按 OpenSSH 实际查找键写入 App managed known_hosts：非 22 端口为 `[host]:port`，存在 HostKeyAlias 时使用 alias；文件 `0600`、原子更新。不能只把用户输入的 Alias 字面量交给 keyscan 或 known_hosts。
4. 重新以 `StrictHostKeyChecking=yes` 建立连接，确保实际连接使用已信任 key。
5. 已信任 key 不匹配时返回 `host_key_changed`，禁止“忽略并继续”。更新信任必须先展示新旧指纹、取消当前尝试，再由用户显式删除旧信任并重复发现流程。

P0 必须验证 OpenSSH 的实际交互路径、App known_hosts 被 Master / slave 真正读取，以及 keyscan 候选算法覆盖客户端实际协商算法。`ssh-keyscan` 只负责“发现候选 key”，不能证明认证；若 Alias / ProxyJump 使 keyscan 无法走相同路径，该组合不得宣称支持。不得用 `StrictHostKeyChecking=no`、`accept-new` 或 `/dev/null` known_hosts 代替显式信任。严格模式遇到未知主机会直接退出，不会原地停在 `host_key_confirmation`。

受限单跳模型（P1 用户确认）：

1. 仅接受显式 `configPath` 中 `[user@]host[:port]` 的单跳 `proxyjump` 与 `authMethod=agent`。逗号多跳、URI、密码、私钥口令、嵌套 ProxyJump、ProxyCommand、RemoteCommand 和 KnownHostsCommand 全部拒绝。
2. 每次 attempt 创建私有 `0700` HOME 与 `0600` 配置，先写 `Host *` 的严格 HostKey、禁止 ControlMaster/ControlPersist/Agent 转发/本地和远程命令/KnownHostsCommand/BatchMode，再 Include 用户配置；外层 Master 与内层 jump 都使用这份 `-F`。system/App known_hosts 使用真实绝对路径，不从隔离 HOME 读取。
3. 在启动 Master 前，对 bastion 使用同一隔离配置二次预检，拒绝嵌套跳板与非法目标。stop/shutdown 清理私有 HOME。
4. 任一跳 HostKey 未知时返回 `proxy_host_key_unverified`，不对目标直连 keyscan，也不进入普通指纹确认循环。只有两跳均通过严格 HostKey 检查才允许 ready；HostKey 变化仍按 `host_key_changed` 阻断。
5. 真实验收使用目标端口不对宿主机开放的双容器网络，不同 Agent 密钥认证两跳并验证 ControlMaster/-W/DSH Probe 与清理；该通过不代表密码、多跳或自动指纹发现获得支持。

### 5.4 密码与私钥口令 Askpass 桥

OpenSSH 密码和私钥口令不能通过普通 stdin 可靠提供。P0 采用并验证独立 Askpass 桥：

```text
OpenSSH
  │ SSH_ASKPASS=<打包后的可执行 helper>
  │ SSH_ASKPASS_REQUIRE=force
  ▼
Askpass helper
  │ 私有本机 IPC + 每次 attempt 随机 capability
  ▼
Electron Main → 本地安全输入框 → 本次秘密 / safeStorage 引用
```

约束：

- helper 放在打包资源的真实文件路径，不从 asar 内直接执行；其签名与主 App 一致。
- IPC 目录仅当前用户可访问，capability 与 `attemptId` 绑定、一次性使用、短时过期；远程 Web 不知道该通道。
- helper 只转发提示类别和返回本次秘密，不支持任意 Shell、路径或通用 RPC。
- Main 只接受当前状态允许的密码 / 口令提示；未知提示、迟到响应、重复响应和旧 attempt 一律拒绝。
- 秘密在 Main 内存中存在时间尽量短，不进入 Renderer 状态快照、日志、崩溃报告或诊断导出。
- 默认不保存密码。用户明确选择保存时才使用 safeStorage；加密不可用则保存失败，不回退明文。
- 认证失败最多按用户显式操作重新输入，不自动反复弹窗或切换用户。

如果打包后的 Askpass 无法同时覆盖密码与私钥口令，OpenSSH 方案不得直接进入 MVP。

### 5.5 本地监听所有权与失败关闭

固定 listener 由 Main 自己创建并持有，其所有权不依赖 OpenSSH PID：

- bind 失败就没有 listener，也不启动 SSH / 远程页面。
- bind 成功后，该 Server 对象是当前 connectionId 的唯一 listener 句柄；任何其他实例或重复 connect 不得复用。
- 自动重连只替换 ControlMaster / channel，不替换 listener。
- listener 意外 close / error 时立即使 generation 失效、销毁远程视图并停止 SSH；不能自动 bind 新端口。
- 只有远程视图已销毁、活跃 socket 已清理后才允许主动 close；close 完成后才进入 `disconnected`。
- Main 崩溃会释放固定 listener；P0 必须同时确认远程 Renderer 随之退出，以及 Master / channel 是否残留。若存在孤儿 Renderer，必须修复其生命周期，不能假设端口重绑风险在崩溃路径自动消失。

Master 就绪与身份使用独立 `MasterOwnership` 检查：当前 generation 的 supervisor 记录未退出、ControlPath 存在且权限正确，并执行有超时的 `ssh -S <appSock> -O check <target>`。只有退出码为 0 且返回的 `Master running (pid=N)` 中 `N` 等于 supervisor 持有的 master PID，才可进入 `web_checking`。该检查替代对 stderr 认证文案的猜测，也证明 ControlPath 接受 mux 客户端。

这把安全证明从“每次检查端口属于哪个 PID”变为“整个页面生命周期内从不释放固定 Origin 端口”。P0 必须用实际抢占测试证明 SSH 断开期间端口仍不可被其他进程 bind。

### 5.6 进程生命周期

- **signed supervisor 是 ControlMaster 路线的 P0 必需组件，不是可选优化。** Main 通过私有控制 IPC 请求 supervisor 启动 / 停止 Master 与 channel；supervisor 持有全部 OpenSSH 子进程和进程组，channel stdio 由其与 Main 有界转发。
- supervisor 同时监控控制管道 EOF 与 macOS `kqueue NOTE_EXIT`。Main 被 SIGKILL 后，supervisor 必须在 5 秒内杀死进程组中的 Master 与全部 `-W`，并使 ControlPath 不可连接；supervisor 死亡时 Main 立即关闭 listener 和远程页面。
- stdout / stderr 使用有界缓冲，只提取稳定错误类别；不输出完整环境、Askpass 内容或登录 URL。
- 取消、断开、Profile 修改和退出应用都先使 generation 失效，再停止视图和健康检查，随后清理 channel / Master，最后按动作决定是否关闭固定 listener。
- 终止顺序为 SIGTERM → 有界等待 → SIGKILL → 等待 exit；不能发出 kill 后立即宣称已清理。
- 应用启动不得根据历史 PID 盲目 kill，防止 PID 复用误杀；未受控残留只能提示用户并提供只读诊断。

## 6. 连接状态机与竞态治理

### 6.1 状态与正交事实

```text
disconnected
  → validating
  → listener_starting
  → ssh_connecting              # 包含认证与 ControlMaster 就绪，不伪造子阶段
  → web_checking
  → ready

ssh_connecting
  → host_key_confirmation        # 旧 attempt 已清理，独立 discoveryId
  → ssh_connecting              # 用户信任后开启新 generation / attempt

ready
  → degraded                 # 固定 listener 与当前 Master 仍有效，但 DSH Web 检查失败
  → reconnecting             # SSH 丢失；旧远程页面已销毁，固定 listener 保留
  → disconnecting

degraded / reconnecting / error
  → ssh_connecting          # 同一 listener / localOrigin，新 ControlMaster attempt
  → disconnecting

任意未完成状态 → error / disconnecting
disconnecting → disconnected
```

`ConnectionPhase` 明确包含 `disconnected | validating | listener_starting | ssh_connecting | host_key_confirmation | web_checking | ready | degraded | reconnecting | error | disconnecting`。认证和 Master 建立在同一 OpenSSH 子进程内完成，不把不可独立观测的 `authenticating` / `tunnel_starting` 作为硬状态；它们至多作为展示 substep。

UI 同时保留 `desiredState`、`phase`、`generation` 和 `lastError`。`ready` 只表示：

1. 固定回环 listener 由当前 Electron Main 的该实例持有。
2. SSH ControlMaster 属于当前 generation / attempt，`-O check` 的 PID 匹配且探测 channel 能到达远端目标。
3. DSH Web 入口通过当前版本适配检查；**401 登录页是正常可连接入口**。

它不表示用户已登录、Agent 在线、任务正在运行或任务已完成。

### 6.2 代次不变量

Main 以串行 reducer 处理状态迁移。当前状态判定使用两个单调值：

```text
事件.connectionId == 当前 connectionId
事件.generation   == 当前 generation
事件.profileRevision == 当前 profileRevision
```

`attemptId` 只用于日志关联、ControlPath / prompt capability 和资源命名，不与 generation 分开参与状态四等式。每次使旧运行时失效或开启新 attempt，都在同一 reducer 动作中递增 generation。

任何一项不匹配：

- 不更新 UI 状态，不打开页面，不保存错误，不触发下一次重试。
- 异步任务与事件监听器必须闭包捕获本 attempt 的 child、socket 集合、AbortController 等资源句柄；迟到清理只对这些闭包句柄幂等执行，**绝不按 ID 反查当前运行态后 kill**，避免误杀新 attempt 或留下旧孤儿。
- 日志只能记录 `stale_event_ignored` 和安全类别，不记录旧秘密。

必须通过代次守卫的事件包括：SSH exit、Askpass、监听证明、HTTP 检查、`did-start-navigation`、页面 crash、下载、定时重连、sleep/resume 和删除实例。

### 6.3 建立连接

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as ConnectionService
    participant L as LoopbackListener
    participant T as OpenSSHControlMaster
    participant P as DshWebProbe
    participant W as InstanceWebManager

    U->>C: connect(connectionId)
    C->>C: 固定 profileRevision + generation + attemptId
    C->>L: bind 127.0.0.1:固定端口并持续持有
    L-->>C: listening / EADDRINUSE
    C->>T: 严格 host key + 认证 + 独立 ControlMaster
    T-->>C: -O check 通过且 pid 与当前 master 一致
    C->>P: 经固定 listener + ssh -W，无 Cookie 请求 / 与 /pairing/client.js
    P-->>C: 401 登录页 + 200 JS 的当前版本入口特征通过
    C->>W: 为该 generation 创建远程视图
    W->>W: 同一 partition + 同一 localOrigin
    W-->>C: did-navigate / 页面状态
    C-->>U: ready（仅代表连接与入口可用）
```

任何步骤失败都按逆序清理；端口冲突不得触发新端口分配。自动重试保留固定 listener；彻底失败或用户取消时，先销毁页面再关闭 listener。

### 6.4 隧道中断

```mermaid
sequenceDiagram
    participant T as OpenSSHTunnel
    participant C as ConnectionService
    participant L as LoopbackListener
    participant W as InstanceWebManager
    participant R as ReconnectPolicy

    T->>C: exit(generation, attemptId)
    C->>C: 立即使当前运行时代次失效并关闭 partition 网络总闸门
    C->>L: 拒绝新 channel，销毁全部活动 socket 与 -W
    C->>W: contentView.removeChildView + webContents.destroy
    C->>T: 终止当前 Master
    C->>C: 取消 probe / 下载 / Askpass / 定时器
    C-->>R: desiredState=connected 时申请有限重连
    R->>C: 退避后在同一 listener 上创建新 ControlMaster attempt
```

安全顺序不能反转为“等新隧道 ready 后再替换页面”。整个重连期间固定端口始终由 Main 持有，所以旧页面未完成销毁前发出的请求也只会被当前 listener 拒绝或通过受控 SSH channel，不会进入端口抢占者。

如果用户在页面中有未提交草稿，销毁可能丢失该草稿；壳层必须明确说明这一取舍。DSH 已持久会话和 Agent 任务不受本地视图销毁影响。自动重连成功后新建页面并复用原 partition / Origin，不自动循环刷新。

### 6.5 Web 降级与页面崩溃

- **Web 检查失败但固定 listener 与 Master 仍归当前 attempt**：进入 `degraded`，可保留页面，显示非阻塞错误；不自动连续刷新。恢复后由页面自身重连，必要时由用户在当前实例手动重载页面，保留 SSH、generation、Origin、partition 与 Web 数据。
- **运行期鉴权失效**：当前精确 Origin 的 `/api/*` 返回 401 时，Main 只让匹配的当前 WebContents 单次导航到该实例的裸 Origin 登录页；`session/list` 成功后才复位防循环标记。不得读取或持久化 Token/Cookie，不得把导航目标改为远端输入或其他 Origin。
- **返回内容不符合 DSH Web 适配**：不进入 `ready`，不加载该内容到远程视图；报告 `web_identity_mismatch`。
- **WebContents crash / killed**：只销毁和重建页面，listener 与 Master 可保留；重建前重新验证代次、listener 和 Master 状态。安全销毁统一使用 `contentView.removeChildView(view)` + `webContents.close({ waitForBeforeUnload: false })`，不依赖会等待 `beforeunload` 的 `close()`。
- **证书错误**：不监听并强制放行，不启用 `ignore-certificate-errors`；MVP 回环 HTTP 以外组合另行验收。

### 6.6 重连策略

推荐默认值，均为待 P0 调优的配置而非实测指标：

- 首次退避 1 秒，指数增长至 30 秒，加少量随机抖动。
- 默认最多 5 次自动尝试，用户手动重连重置计数。
- SSH `ServerAliveInterval=15`、`ServerAliveCountMax=3`；进程 exit 可更早触发。
- `powerMonitor.resume` 时不沿用旧 `ready`，立即失效并检查；网络恢复事件只作为提示，不作为健康事实。
- 主机密钥变化、认证拒绝、端口占用和配置错误属于用户处理类错误，不自动高频重试。
- `web_identity_mismatch` 不自动循环探测；只有用户确认远端目标或配置后才重试。

## 7. Web 实例隔离与最小权限

### 7.1 创建参数

```ts
new WebContentsView({
  webPreferences: {
    partition: profile.partitionKey,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    devTools: !app.isPackaged ? true : false,
    navigateOnDragDrop: false,
    preload: undefined,
  },
})
```

同时：

- 不注册高权限 Preload，不暴露 `require`、Electron、Node、IPC 或文件系统 API。
- 不启用 `enableBlinkFeatures`，不关闭同源策略，不允许 mixed content。
- 不加载浏览器扩展，不注册远程调试端口。
- 壳层身份条、窗口标题和实例颜色只由 Main / Shell 根据 `connectionId` 设置；`page-title-updated` 必须阻止远程标题覆盖，`content-bounds-updated` 不得让远程页面移动或缩放壳窗口。
- 隧道失效和安全断开使用不等待 `beforeunload` 的关闭路径；远程页面不能用卸载确认阻塞网络隔离。

### 7.2 六类请求策略

| 类别 | 默认规则 | 例外与验收 |
|---|---|---|
| 主导航 / 重定向 | 只允许当前精确 `http://127.0.0.1:<port>` Origin；同时处理 `will-navigate`、`will-redirect`、`will-frame-navigate` 和 `onBeforeRequest` 逐跳检查 | 同源 `/?token=` → `./` 303 放行；外部 HTTP(S) 经 Main 确认后交系统浏览器，其他 scheme 拒绝 |
| 子资源 / 子框架 | `webRequest` 默认只允许当前 Origin 的 HTTP(S)；`data:` / `blob:` 仅按 Chromium 原生页面行为验收 | CDN、字体、Office iframe 等只有进入版本矩阵才加精确 allowlist；不允许任意本地端口 |
| WebSocket | 只允许同一 host:port 的 `ws:`；HTTPS 组合才允许对应 `wss:` | 检查路径由 DSH fixture 记录，但不靠 DOM / WS 内容推断任务状态 |
| 弹窗 / 新窗口 | `setWindowOpenHandler` 默认 `deny` | 外部链接按确认策略打开系统浏览器；MVP 不创建第二特权窗口 |
| 下载 | 仅当前 generation、当前 Origin、用户明确触发；每次显示保存对话框 | 文件名只作建议；不信任路径；断开 / 删除时取消；外部 URL 不自动下载 |
| 权限 | `setPermissionCheckHandler` 与 `setPermissionRequestHandler` 默认拒绝；设备选择另行 deny / cancel | 摄像头、麦克风、地理位置、通知、剪贴板读取逐项验收；`setDevicePermissionHandler`、`select-usb-device`、`select-hid-device`、`select-serial-port` 默认拒绝 |

补充规则：

- 每个 partition 还有独立的**网络总闸门**：断开后先同步切为全拒绝，再关闭 listener / 视图；重连只在新的有效 generation 上重新打开。
- `webRequest` 不能依赖 `webContentsId` 才执行，因为 Service Worker 请求可能没有该字段。Service Worker、Shared Worker、Cache Storage 后台请求和页面请求都必须经过同一 partition 的代次 / Origin 策略。
- 关闭 WebContents 不等于停止所有后台网络。P0 必须注册测试 Service Worker，证明断开后它不能继续发请求；若当前 Electron 无法可靠拦截某类后台请求，则通过版本化 CSP / 功能策略禁用该能力，不能放行。
- `webRequest` 对 WebSocket upgrade 的覆盖是 P0 否决项，不能从 API 名称推断。若当前 Electron 无法拦截某类 WS / 非标准流量，必须改用 Main 控制的 Session 出口代理收敛 CONNECT / direct 目标，不能仅靠 CORS 或页面异常。
- 沙箱 `blob:` / `srcDoc` iframe 与 blob Worker 是 DSH 文档预览的正向用例。`Origin: null` 是这些预览的自然属性，判断应基于请求目标 URL、frame 与 generation，不能见到请求头 `Origin: null` 就一律拒绝。
- 文件上传通过 DSH 原生文件选择控件和 Chromium 用户手势完成，不提供任意路径读取 API。
- 剪贴板复制粘贴、文件选择、拖拽和 Office / iframe 能力必须列入真实功能矩阵，不能仅凭“页面能打开”判定策略通过。
- 外部链接 URL 在确认框中展示 punycode / 实际目的地，防止只显示误导性链接文本。
- `shell.openExternal` 只接受经校验的 HTTP(S)，拒绝 `file:`、`ssh:`、`javascript:`、自定义协议和嵌入凭据 URL；**所有带 `token` 参数的回环 URL，以及非当前 localOrigin 的其他回环 HTTP(S) 链接一律不交给系统浏览器**，避免把 Token 交给本机其他端口或浏览器历史。用户可把链接粘贴到当前实例登录页，登录页只提取 Token。
- 不对远端响应注入放宽 CSP；壳本地页面使用严格 CSP，远程页面保持 DSH 原生 CSP。
- macOS 保留标准 Edit menu roles（cut / copy / paste / selectAll），不得用壳 accelerator 吞掉 Cmd+C/V；壳快捷键与 DSH Web runtime 快捷键映射进入兼容矩阵，不注入 DSH Desktop 专属 `data-platform` 桥。

### 7.3 URL 判断

统一使用 WHATWG `URL` 解析后比较归一化 `protocol + hostname + port`，禁止 `startsWith('http://127.0.0.1')` 之类字符串前缀判断。WebSocket 比较时 `ws:` 映射到 `http:`、`wss:` 映射到 `https:`，不能直接拿 `ws:` 与 HTTP localOrigin 比较而误拒。必须覆盖：

- `127.0.0.1.evil.example`、userinfo、反斜杠、编码 hostname、零填充端口。
- 其他回环写法和其他端口不因“也是本机”而自动放行。
- `null` Origin 与 sandbox iframe 的来源语义、redirect chain 和 WebSocket scheme；不得误伤目标仍合法的 blob/srcDoc 预览。
- 当前 `localOrigin` 之外没有通配信任；DSH `--trusted-host` 不是桌面壳放宽策略的理由。

### 7.4 IPC 边界

Shell Preload 只暴露固定方法：

```ts
interface DesktopShellApi {
  listConnections(): Promise<ShellConnectionSnapshot[]>
  connect(connectionId: string): Promise<void>
  disconnect(connectionId: string): Promise<void>
  setActiveView(connectionId: string | null, bounds: Rect, options?: { preserveIdentity?: boolean }): Promise<void>
  focusView(connectionId: string): Promise<void>
  closeInstanceView(connectionId: string): Promise<void>
  setPresentation(state: ShellPresentationState): Promise<ShellPresentationState>
  saveProfile(input: SaveProfileInput): Promise<ConnectionProfileV1>
  deleteProfile(connectionId: string): Promise<void>
  clearWebData(connectionId: string): Promise<void>
  testConnection(input: TestConnectionInput): Promise<TestConnectionResult>
  respondHostKey(connectionId: string, promptId: string, decision: 'trust' | 'cancel'): Promise<void>
  respondAuthPrompt(promptId: string, reply: { kind: 'secret'; value: string } | { kind: 'cancel' }): Promise<void>
  exportDiagnostics(): Promise<DiagnosticExportResult>
  onConnectionChanged(listener: (snapshot: ShellConnectionSnapshot) => void): () => void
  onInteractionRequired(listener: (prompt: ShellInteractionPrompt) => void): () => void
  onWorkspaceCommand(listener: (command: WorkspaceCommand) => void): () => void
}
```

- 不提供通用 `invoke(channel, args)`、任意命令、任意路径、任意 URL 或 secret 读取接口。
- `connect` 幂等：同一 profileRevision 已在连接或已连接时只返回现状 / 置前台，不递增 generation、不重启 Master。`setActiveView` 只改变可见性和 bounds；`closeInstanceView` 才执行完整断开。
- 多连接页签由本地壳的 `openTabs + activeTabId` 表达，每个 Profile 最多一个页签；`setActiveView` 只切换活动视图，后台 `WebContentsView` 默认保留。`preserveIdentity` 仅用于本地弹窗临时隐藏远端视图，不能把活动实例身份和窗口标题清成另一状态。
- 沉浸模式由 Renderer 请求、Main 返回实际生效状态。Main 仅在活动实例为 `ready/degraded` 时接受进入，壳视图通过原地 `addChildView` 调整 z 序，禁止先 remove 再 add 以免丢失焦点；远端视图在沉浸时使用完整 content bounds，退出恢复普通 workspace bounds。远端 DSH 仍无 Preload，不通过 CSS / DOM 注入实现。
- `disconnect` 销毁远程 DSH 视图，重连入口由**壳层错误卡片**提供，不保留可继续发请求的远端错误页。
- HostKey / Askpass prompt 都由 Main 下发一次性 `promptId`，绑定 generation、attemptId、phase 和有效期；回传时再次核对。秘密只存在于本次壳输入和 Main 处理路径，settle 后立即清空引用，不进入快照或日志。
- 外部链接确认由 Main 原生对话框完成，避免为此增加通用 URL 回传 IPC。
- 本地壳使用 `dshc-shell:` 自定义协议，在 app ready 前注册 `standard / secure / supportFetchAPI` 权限并设置严格 CSP。Main 校验 `event.sender` 必须等于壳 WebContents、`event.senderFrame === event.sender.mainFrame`，且 `senderFrame.url` 为本地壳协议；远程 WebContents 即使伪造 connectionId 也无权限。
- 所有输入再次经过 schema 校验；Renderer 传回的 Profile 不直接覆盖 store，而由 Main 重新派生 `partitionKey` 和本地地址。
- 状态快照带 `generation + profileRevision`，Renderer 丢弃旧快照。

## 8. DSH Web 适配与兼容矩阵

### 8.1 无凭据入口检查

`DshWebProbe` 使用 Main 的独立 HTTP 客户端，不复用实例 Session，不携带 Cookie / Token：

- 总超时、响应头和 body 均有上限；body 只读取识别所需的前缀，最大建议 256 KiB。
- 默认不跟随重定向；同源清理路径可作为版本适配规则，跨 Origin 一律失败。
- 当前 `0.4.0-rc.1` fixture 使用两个未认证请求：`GET /` 必须返回 **401 `text/html`**，并匹配 `id="token-form"`、`<dsh-device-pairing`、登录 CSP 与精确 `Accept-CH: Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List`；`GET /pairing/client.js` 必须返回 **200 JavaScript** 并匹配版本化脚本前缀 fixture。
- `window.__DSH_BOOT__` 只在已认证 `index.html` 注入，**不得作为未登录 Probe 条件**。需要已登录二次检查时，必须显式使用该实例 partition 的 authenticated fetch，并同样经过网络总闸门。
- 远程视图只加载 `localOrigin + '/'`。`/?token=` 成功后的同源 `303 Location: ./` 必须允许；`/ui/` 在当前基线不是有效入口。
- 不依据页面正文判断登录、会话、Turn、审批或 Agent 状态。
- 200 不等于识别成功；401 登录页属于可用 DSH 入口，不归类为 SSH 故障。未登录 Probe 不带 `token`，因此不会误用无效 Token 的纯文本 401。
- 当前 fixture 还记录 API `/api`、WS mux `/api/remote.mux` 与匿名插件 bundle `/plugins`，供真实功能和策略验收使用；它们不是未登录识别所需的全部网络扫描清单。

该检查用于发现“远端端口是其他普通服务”，不是对恶意服务的密码学身份认证。真正的链路归属来自严格 SSH host key、固定远端目标、Main 持有固定 listener，以及只经当前 ControlMaster 创建的 direct-tcpip channel。

### 8.2 矩阵维度

每个版本记录：

| 维度 | 必记内容 |
|---|---|
| DSH | 精确版本、Web profile、前端 bootstrap / 登录入口 |
| 传输 | HTTP / HTTPS、回环 Host、远端端口、本地 Origin |
| SSH | macOS 版本、OpenSSH 版本、Alias、Agent / 私钥 / 密码 |
| Web | 页面加载、登录、Cookie、LocalStorage、WebSocket、上传、下载 |
| 策略 | 外部资源、iframe、弹窗、剪贴板、权限、模型设置和麦克风 |
| 恢复 | 主动断开、网络中断、睡眠唤醒、SSH kill、远端 Web 重启 |
| 打包 | 开发运行、打包运行、签名 / 公证后运行 |

只对通过组合写“支持”。未测试组合为“未验证”，不是默认兼容。

## 9. 错误模型与可观测性

### 9.1 稳定错误码

| 阶段 | 错误码示例 | 用户动作 |
|---|---|---|
| 配置 | `profile_invalid`、`ssh_option_unsupported` | 修改配置 |
| 主机 | `host_key_unknown`、`host_key_changed`、`dns_failed`、`network_unreachable` | 核对指纹 / 网络 |
| 代理跳板 | `proxy_host_key_unverified` | 预先信任两跳主机密钥后重试（不进入指纹确认、不自动重试） |
| 认证 | `ssh_auth_failed`、`ssh_auth_cancelled`、`credential_unavailable` | 修改认证 |
| 本地转发 | `local_port_unavailable`、`listener_lost`、`tunnel_start_failed` | 释放固定端口 / 查看诊断 |
| 运行 | `tunnel_lost`、`ssh_channel_failed`、`ssh_channel_limit_exceeded`、`ssh_timeout`、`stale_event_ignored` | 重连 / 查看状态 |
| Web | `web_unreachable`、`web_identity_mismatch`、`web_incompatible`、`web_contents_crashed` | 检查远端 DSH / 重建页面 |
| 数据 | `profile_store_corrupt`、`web_data_clear_failed` | 恢复 / 重试，不静默重置 |

OpenSSH stderr 只做有界模式分类，不把文本当稳定协议。无法分类时为 `ssh_unknown_failure`，保留脱敏摘要，不猜测成认证或网络错误。

### 9.2 事件与日志

建议字段白名单：

```text
timestamp, level, event, appVersion, electronVersion,
connectionId, generation, attemptId（导出时可再次匿名化）,
fromPhase, toPhase, errorCode, durationMs,
sshExitCode, sshSignal, retryCount
```

禁止记录：

- 密码、私钥内容与口令、Askpass 输入输出、Token、Cookie、完整登录 URL。
- 完整 SSH 命令行中的敏感路径、环境变量、HTTP headers / body、WebSocket 帧。
- 提示词、会话标题与正文、下载内容、本机剪贴板。
- 默认遥测中的 hostname、用户名、IP、远端路径和实例显示名。

本地日志和诊断导出应有大小 / 条数上限。分享前展示预览；默认不向外部服务发送使用统计。`connectionId` 在公开分享时可替换为本次导出内的匿名序号。

### 9.3 指标

只采集本地或用户明确同意上报的：

- 各阶段结果、错误码和耗时。
- 自动重连次数与结果。
- 实例数、可见 / 隐藏视图数。
- Main、Renderer、远程 WebContents 和 SSH 进程 CPU / RSS 基线。

首次采样和资源未知时显示 `warming_up` / 未采集，不伪造 `0%`。P0 先形成真实基线，再确定 MVP 资源阈值与 P1 休眠策略。

## 10. macOS 打包、签名与发布

### 10.1 工程与依赖

- 使用 Node.js 24、严格 TypeScript、独立 `package-lock.json`。
- Electron、React / Vite、打包器均锁定实际验证版本；不在技术 RFC 中虚构版本兼容结果。
- `npm ci` 在 `apps/desktop/` 执行；根 Makefile 只增加转发目标，不假设根 npm workspace。
- P0 使用最小依赖；没有真实需求不引入全局状态库、数据库 ORM、SSH 库和自动更新框架。

### 10.2 打包要求

- 生产远程页面关闭 DevTools，并显式验证 `RunAsNode=false`、`EnableNodeOptionsEnvironmentVariable=false`、`EnableNodeCliInspectArguments=false`、`EnableCookieEncryption=true`、`EnableEmbeddedAsarIntegrityValidation=true`、`OnlyLoadAppFromAsar=true` 等 fuses。签名身份变化导致旧 Cookie 无法解密时按重新登录处理，不回退明文。
- Askpass / 必需 supervisor 使用 `extraResources` 等真实文件形式打包并签名，不能留下开发机绝对路径。
- **P0 即使用 Developer ID Application 稳定签名 + Hardened Runtime + 上述 fuses 验证 Askpass、supervisor 与 safeStorage**，不得开启 `disable-library-validation`；ad-hoc / 开发模式结果不算过门。Apple 公证、stapling 和带 quarantine 安装包的 Gatekeeper 首启可留到 MVP-2 发布门。
- 不为了 helper 或 SSH 关闭 library validation、SIP、沙箱或主机密钥检查。
- 记录支持的 macOS 版本与 CPU 架构；P0 只声明实际测试机组合，MVP 再扩展 matrix。

### 10.3 更新与回滚

- P0 不接自动更新。正式发布若增加更新，只依赖独立 HTTPS 更新源，不进入 SSH 数据面，也不要求 Connect Server。
- Profile schema 升级必须显式迁移并保留可恢复备份；未知更高版本拒绝写入。
- Electron / Chromium 安全补丁纳入常规发布成本；远程内容使及时升级成为必要责任。
- 回滚不得降低主机密钥、Web 权限或端口安全规则。

## 11. 测试策略与 P0 验收门

### 11.1 测试分层

| 层 | 内容 | 能证明什么 | 不能替代什么 |
|---|---|---|---|
| 纯单元 | 状态机、代次、Profile schema、URL、重连、错误分类、脱敏 | 规则和竞态逻辑 | 真实 SSH / DSH |
| Electron 集成 | 假 OpenSSH、假 HTTP/WS、真实 Session / WebContents | argv、IPC、Web 策略、分区、生命周期 | 真实 OpenSSH 行为 |
| SSH 集成 | 真实 sshd、known_hosts、Agent、密码和口令 | OpenSSH 交互与进程语义 | DSH 页面能力 |
| 真实 DSH 双实例 | 两个真实 DSH Web、独立临时 Profile、可控模型端点 | 完整 Web、WS、登录、文件和恢复闭环 | 签名 / 公证与所有平台 |
| 打包验收 | 打包 App、helper、Keychain、签名 / 公证 | 非交互真实发布形态 | 未运行组合的支持声明 |

Host 仿真、静态 HTML 截图和普通单元测试不能代替真实 DSH 双实例门。

### 11.2 P0-A：真实双实例功能闭环

至少覆盖：

1. 同一远端主机启动两个真实 DSH Web，使用独立临时 DSH Profile / Home 和不同远端端口。
2. 两个远端实例 A / B 先分别通过启动 Token 登录。为验证配对，在同一远端 B 上增加一个短期本地验证视图 C（独立 partition / localOrigin），由 C 发起 8 位码配对，再由**同一远端 B 的已登录 owner 视图**在 Settings → Remote connection 核对并批准；验证 C 获得 `dsh-remote-*` 后 API / WS 正常。A 退出登录不影响 B。
3. 相同本地 hostname、不同固定端口下，Cookie、LocalStorage、IndexedDB 不串用。
4. 页面加载、复制粘贴、发送一条指令、观察流式 WebSocket 和持久 Turn 完成。
5. 文件上传、下载、外部链接、模型设置和原生登录可用；麦克风若默认拒绝则明确标为未支持而非失败绕过。
6. 切换实例不刷新另一页面，壳层名称、颜色、主机摘要和窗口标题始终正确。
7. 使用可控模型端点即可获得确定性 Agent 闭环；若未运行真实模型凭据，明确记录，不虚构外部模型验收。
8. 沙箱 blob / srcDoc iframe、Excel / PDF blob Worker 等声明支持的预览做正向验收；QR 邀请链接在默认回环 advertised URL 下明确标为不支持，不计入通过项。
9. 区分同一 `DSH_HOME` 的持久重启与全新临时 `DSH_HOME`：前者验证 Cookie 仍可验签，后者要求重新登录，不混为一个“重启恢复”结论。

### 11.3 P0-B：端口与假服务故障注入

| 用例 | 预期 |
|---|---|
| 连接前占用固定端口 | `local_port_unavailable`，不创建远程页面，不改端口 |
| `ready` 后 kill Master，并立即尝试外部 bind 原端口 | 固定 listener 仍由 Main 持有，外部 bind 稳定 `EADDRINUSE`；断线窗口内请求在 Main 代理入口 reset，无新上游 channel |
| 自动重连期间尝试占用端口 | 仍由原 listener 占用，新连接被拒绝；新 Master 使用同一 Origin，不切换端口 |
| 主动断开 / 修改 P1→P2 / 删除后释放 P1 | 必须先停网络、销毁 channel / 视图 / Master 再释放；此后假服务可 bind P1，但其日志中 0 个非预期请求、0 个非空 Cookie 头、0 个请求体 |
| web_check 与 SSH exit 同时发生 | 旧结果不能发布 `ready`，不留下半连接页面 |
| 旧 attempt 迟到回调 | `stale_event_ignored`，不能关闭或覆盖新 attempt |
| 远端 3080 换成非 DSH HTTP 服务 | `web_identity_mismatch`，不进入 ready，不自动输入 Token |
| Master 退出但旧 channel 尚未清理 | 固定 listener 拒绝新 channel，等待旧资源清理，不并发多个 Master |
| 修改本地端口 | 需显式确认；新 Origin 需要重新登录的结果被记录和展示 |

需要以假服务请求日志证明“没有收到任何非空 Cookie 头”，同时覆盖 `dsh-auth-*` 与 `dsh-remote-*`，不能只看 UI 截图或 CORS / Promise 报错。Token 成功兑换后已从 URL 擦除，不能把“未见 Token”当作主要安全证明。

还必须验证直接 `-L` 所担心的退出竞态已被结构性移除：在 Main 尚未处理 Master `exit` 前，由测试脚本立即抢 bind 固定端口，也必须失败。仅验证“收到 exit 后关闭页面”不算通过。

### 11.4 P0-C：OpenSSH 与主机密钥

分别执行：

- Agent / 默认身份。
- 有口令私钥。
- 密码认证。
- SSH Config Alias。
- 首次指纹展示、用户取消、用户确认。
- 主机密钥变化阻断，普通重连不能绕过。
- Askpass 迟到、重复、错误类型和用户取消。
- 同一 ControlMaster 的多个 `ssh -W` channel 能并发传输 HTTP 与 WebSocket；Master 退出后 channel 全部关闭，channel 不得弹出新认证提示。
- **回退直连熔断**：kill -9 Master 并保留陈旧 ControlPath，同时发起至少 100 个本地并发连接；Main 不再新增 `-W`，sshd 无失控新会话，已 spawn 的极小 TOCTOU channel 全部 BatchMode、0 次 Askpass、限时退出，进程数不超过上限。
- Master `-O check` 返回 PID 与 supervisor 持有 PID 一致；`-W` 因远端 DSH 停止而失败只进入 `web_unreachable` / `degraded`，不重启 Master。
- SSH Config 中预置额外 Local / Remote / Dynamic forwarding 时被清除，不出现未声明监听。
- ControlPath 长度、私有权限、迟到 channel、half-close、背压、并发上限和 channel 进程清理。
- 打包后 OpenSSH 路径、helper 执行、环境白名单和 Keychain 不可用。

禁止为通过测试关闭 host key 校验、把密码写入 argv / stdin 日志或改成明文存储。

### 11.5 P0-D：Web 安全对抗 fixture

使用独立测试页面验证：

- 导航 / 重定向到外部站点、其他回环端口、`file:` 和自定义 scheme。
- 图片、脚本、fetch、iframe 访问其他本地服务。
- WebSocket 连接其他端口与外部主机。
- `window.open`、带凭据外部 URL、自动下载和路径型文件名。
- 麦克风、摄像头、通知、地理位置、剪贴板、HID 等权限。
- 远程页面尝试访问 `window.require`、Electron、Shell IPC 和 Node。
- A 实例页面尝试读取 / 影响 B 实例 Cookie、存储和下载。
- Service Worker 在页面关闭后继续 fetch / WebSocket；断开后释放固定端口并启动假服务，worker 也不得向假服务发送请求。
- 沙箱 blob / srcDoc iframe 与 blob Worker 正向对照，确认安全策略没有误杀声明支持的预览。

对抗页直接挂接**生产** `WebRequestPolicy` / `WebPermissionPolicy` / WindowOpenHandler 到隔离测试视图，由 harness 控制 generation / phase，不经过会提前拒绝测试页的 DshWebProbe；另跑生产相位联动 E2E。每项在目标 socket 服务断言 0 Cookie / 0 非预期请求到达，同时检查权限和跨实例副作用，不只断言 console 有错误。

### 11.6 P0-E：恢复、清理与资源基线

- 主动断开、取消连接、关闭标签、删除实例和退出应用。
- 网络断开 / 恢复、macOS 睡眠 / 唤醒、SSH SIGTERM / SIGKILL、WebContents crash。
- 用测试专用 `pf` anchor 或 Network Link Conditioner 制造真实丢包，按 ServerAlive 配置验证在明确上界内退出 `ready`；初始参数按不超过 60 秒验收，测试后清理规则。`kill ssh` 不能替代黑洞检测。
- 远端 DSH 停止 / 重启但 SSH 保持，验证 `degraded` 与手动页面恢复。
- 打包并稳定签名后对 Main `kill -9`，supervisor 在 5 秒内杀死 Master 与全部 `-W`，ControlPath 不可 `-O check`，并确认 Renderer 退出；不得残留可免密使用的 mux 通道。
- 连续至少 20 次断线 / 重连、取消与崩溃恢复后，无残留 Master / `-W`，Main / supervisor FD 和进程句柄回到基线容差内；达到 channel 上限时快速失败而非无界 fork。
- 大文件上传 / 下载校验摘要，中途取消后 channel 与 FD 回收；大下载期间 WS 心跳保持。0、1、2 实例在空闲和流式活动下记录 CPU、RSS、FD 与进程数，由 P0 报告冻结 MVP 容量上限。

### 11.7 MVP 准入条件

必须同时满足：

- 上述真实双实例、安全故障注入和 OpenSSH 五项认证 / host key 路径通过。
- 端口占用与 SSH 断开时没有旧页面认证信息泄露。
- Developer ID 稳定签名 + Hardened Runtime 下的非交互认证、Askpass、supervisor 与 safeStorage 闭环通过；开发模式不算。
- 六类 Web 策略和声明支持的原生 Web 功能有明确结果。
- 无未缓解的高优先级安全问题；资源基线已记录并形成可接受的 MVP 范围。
- 签名 / 公证、目标 macOS 版本和架构作为发布前另项发布门，不因开发模式通过而豁免。

## 12. 分阶段实施计划

### P0-0：最小技术骨架

- 新 `apps/desktop/`，建立 Electron Main / Shell / 无特权远程视图。
- 实现 Profile 最小 schema、固定端口、单实例状态机和代次守卫。
- 建立单元与 Electron 集成测试骨架。

**完成标准**：假 SSH + 假 DSH 下，固定端口失败、代次失效和视图清理可重复验证。

### P0-1：OpenSSH 纵向切片

- Electron 固定 listener、ControlMaster、按需 `-W` channel、背压与并发上限。
- signed supervisor、父死 5 秒清理、回退直连熔断和 `-O check` PID 归属。
- Agent、host key、App known_hosts、错误分类和清理。
- Askpass 桥、私钥口令、密码和 Alias。
- Developer ID 稳定签名 + Hardened Runtime 打包复测。

**完成标准**：真实 OpenSSH 全路径通过；任一安全能力只能降级时，停止并比较内嵌 SSH ADR。

### P0-2：真实 DSH 双实例与 Web 安全

- 根 `/` + 匿名 `/pairing/client.js` Probe、双 partition、WS / 文件 / Token 与 8 位码配对登录。
- 六类策略、对抗 fixture、断线和假服务注入。
- 资源基线。

**完成标准**：形成 P0 验收报告与 DSH 兼容矩阵，由架构 / 安全复核是否进入 MVP。

### MVP-1：个人实例管理

- 完整增删改、分组、收藏、身份条、标签与设置。
- safeStorage、原子 Store、Web 数据清除和删除。
- 有界诊断导出、取消、有限重连、降级状态。

### MVP-2：发布与完整验收

- macOS 签名、公证、安装包、升级与回滚验证。
- 真实目标机器矩阵、长稳与故障恢复、脱敏检查。
- 文档明确未支持 DSH 版本、ProxyJump、麦克风和其他未验收能力。

### P1 与后续

- 多连接页签与沉浸模式见 [侧栏与沉浸设计](36-ssh-desktop-sidebar-and-immersive-design.md)。
- 搜索、收藏/分组、批量控制、多窗口 Model A、后台休眠与配置迁移见 [P1 实施设计](38-ssh-desktop-client-p1-design.md)。
- 预信任 Agent 单跳 ProxyJump 见 §5.2；密码/多跳 ProxyJump、Windows / Linux 原生桌面与发布验收仍需独立专项。
- 受控远端启动、团队目录等仍需独立产品与安全问题评审，不顺势加入。

## 13. 风险清单与应对

| 优先级 | 风险 | 影响 | 应对 / 决策点 |
|---|---|---|---|
| P0 | 端口重绑后旧页面发出 Cookie | 凭据发送到错误服务 | Main 全程持有固定 listener + 断线拒绝 channel + 代次 + 销毁视图 + 抢 bind 断言 |
| P0 | OpenSSH Askpass 在打包后不可用 | 密码 / 私钥口令无法使用 | P0 否决门；必要时另评内嵌 SSH，不关闭校验 |
| P0 | multiplex `-W` 行为或性能不满足 | 进程过多、WS 异常、无法清理 | 真实 OpenSSH 并发 / 背压 / 退出测试；失败则比较内嵌 SSH，不退回直接 `-L` |
| P0 | ControlPath 失效后 slave 回退直连 | SSH / Askpass 风暴、sshd MaxStartups 压力 | 相位 + `-O check` 熔断、slave 完整安全 argv、删除 Askpass env、并发与速率上限 |
| P0 | Main 被 kill 后 Master 与 ControlPath 存活 | 留下已认证免密 SSH 通道 | signed supervisor 父管道 / kqueue 监控，5 秒进程组清理硬门 |
| P0 | `-W` 管道错误与 FD 耗尽 | Main EPIPE 崩溃、stderr 死锁、资源泄漏 | 全端 error 监听、持续消费 stderr、cleanupOnce、背压与 FD 基线 |
| P0 | 分区隔离被误认为 Origin 稳定 | 换端口后重新登录 / 数据不可见 | 固定端口；显式变更提示和验收 |
| P0 | Web 请求策略过宽或过窄 | 访问其他本地服务或 DSH 功能损坏 | 六类策略 + 版本资源矩阵 + 对抗 fixture |
| 高 | Electron / Chromium 漏洞 | 远程内容提权 | Sandbox、无 Preload、fuses、签名和持续升级 |
| 高 | 多 WebContents 内存过高 | 多开卡顿 / 崩溃 | P0 实测，P1 有明确语义的休眠，不伪造在线 |
| 中高 | OpenSSH stderr 随版本变化 | 错误分类不准 | 稳定内部错误码 + 有界匹配 + unknown 失败关闭 |
| 中高 | App 崩溃留下 SSH 子进程 | 残留监听和资源 | 必需 signed supervisor + Main SIGKILL 实测 |
| 中 | DSH 版本差异 | 登录、WS、文件或设置异常 | 精确兼容矩阵，不靠 DOM 补丁维持核心链路 |
| 中 | 本地站点数据被忽略 | 隐私与删除不符合预期 | 数据清单、按 partition 清除、删除失败如实反馈 |
| 中 | 与 Connect 定位混淆 | 用户误以为有后台授权 / 审计 | 独立命名、README 和 UI 明示直连边界 |

## 14. 待评审问题

以下问题不阻塞技术 RFC 编写，但会影响 P0 实施和最终产品口径：

1. **首个支持版本**：是否以 DSH `0.4.0-rc.1` 为第一个实测基线，正式 MVP 是否只支持之后的稳定 0.4.x 组合？
2. **页面草稿取舍**：是否接受“隧道失效时优先销毁页面，可能丢失未提交草稿”，以换取明确失败关闭？推荐接受。
3. **本地端口体验**：是否接受冲突时要求用户处理，而不是自动换端口？推荐接受。
4. **凭据保存**：MVP 是否只提供内存密码 + 可选 safeStorage，不实现直接 Keychain item 管理？推荐首版保持该最小范围。
5. **目标机器**：P0 的 macOS 版本、CPU 架构、OpenSSH 版本和签名材料由哪套参考环境承担？
6. **Web 功能声明**：MVP 是否将麦克风等需要额外权限的能力明确后置，仅验收文本、流式、文件和模型设置？
7. **崩溃监督实现**：signed supervisor 已作为 P0 必需项；评审需确认采用独立原生 helper 统一持有 Master / channel，而不是仅依赖 stdin EOF 或 ControlPersist。

## 15. 当前验证状态

本次仅完成技术方案设计和只读依据核对：

- 已阅读产品方案、现有工程架构约定及 DSH `0.4.0-rc.1` 随附文档 / 相关源码。
- 已完成一轮独立只读架构 / 安全评审，并据此修订根入口 Probe、mux 回退直连、known_hosts、supervisor、IPC 和 P0 判据；评审不等于实际运行验证。
- 已参考 Electron 官方 `WebContentsView`、Session 与安全指南确定 API 方向。
- **未创建桌面应用代码，未运行 Electron、真实 OpenSSH、真实 DSH 双实例、Web 安全对抗、打包签名或资源测试。**
- 本文中的超时、退避和缓冲上限均为推荐初始配置，不是实测性能结果。
- P0 完成前，不应把本设计描述为已验证兼容或可直接发布的实现。

外部 API 只读参考：

- Electron：[WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)、[Session](https://www.electronjs.org/docs/latest/api/session)、[WebRequest](https://www.electronjs.org/docs/latest/api/web-request)、[ServiceWorkers](https://www.electronjs.org/docs/latest/api/service-workers)、[WebContents](https://www.electronjs.org/docs/latest/api/web-contents)、[Security](https://www.electronjs.org/docs/latest/tutorial/security)。
- OpenBSD：[OpenSSH `ssh(1)` 手册](https://man.openbsd.org/ssh) 与 [`ssh_config(5)`](https://man.openbsd.org/ssh_config#ControlMaster)；前者明确 `-W` stdio forwarding，后者明确 slave 在 ControlPath 不可用时会回退普通直连，因此本文要求 Main 熔断、完整安全 argv 和资源上限。

# DSH Connect 系统架构设计

- 文档状态：方案设计
- 版本：v1.0
- 日期：2026-10-27
- 适用范围：个人开发者、小团队、自托管或私有部署

## 1. 背景与结论

DSH Connect 的目标是让移动端安全地控制正在桌面端运行的 DeepSeek Harness，并由 Rust Server（`server-rs/`）提供设备、协议、权限与中继能力。

采用 **React Native App + Rust Server（`server-rs/`）+ DSH Connect Connector + Web 管理后台** 可行。关键约束是：Server 不应直接读取 DSH 会话文件，也不能直接调用 DSH 进程内 Service；真正的 DSH 操作由桌面 Connector 通过 Host API 完成。

原型预览文件与 Connector 是两个完全不同的对象：

- 原型只用于展示交互，无真实集成。
- Connector 是未来产品组件，负责真实的桌面接入。

## 2. 架构目标

1. 支持会话列表、历史查看、流式输出、发送提示词和取消。
2. 支持多手机、多桌面和按工作区授权。
3. 桌面无需开放公网入站端口。
4. 断线恢复不重复提交指令、不丢失持久化事件。
5. 远程审批保持 DSH 审批语义并默认失败关闭。
6. Server 不作为会话事实源，不替代 DSH 执行 Agent。
7. 移动端后台不可用时，通过通知与恢复同步保证体验。

## 3. 非目标

首版不包含：

- 完整移动 IDE。
- 远程桌面或屏幕共享。
- 任意 Shell、任意文件路径读写。
- 远程关闭 DSH 审批。
- 用 Server 重新实现 Agent 或模型调用。
- 直接读取、修改 DSH 内部存储格式。

## 4. DSH 能力依据

当前 DSH Host Inspect 已确认以下核心能力：

| 能力 | Host 接口或事件 | 用途 |
|---|---|---|
| 会话列表 | `sessionController.list()` | App 和后台会话目录 |
| 创建会话 | `sessionController.create()` | 新会话 |
| 历史分页 | `sessionController.page()` | 冷读取与历史补拉 |
| 发送提示词 | `sessionController.prompt()` | `queue` / `steer` |
| 取消 Turn | `sessionController.cancel()` | 远程停止当前任务 |
| 会话订阅 | `sessionController.follow()` | 快照、持久事件、assistant stream |
| 会话事件 | `session/event` | 已提交事件观察 |
| 审批请求 | `approval/request` | 远程审批适配 |
| 工作区管理 | Workspace 相关 Service | 工作区目录和授权映射 |
| 附件 | `sessionController.attachment()` 等 | 后续图片能力 |

`follow()` 返回 opening snapshot、可按照 cursor 继续的持久化事件，以及可选的实时 assistant stream，是断线恢复的主要接口。

所有 DSH 版本相关类型和映射应限制在 Connector 内，外部 App 与 Rust Server 使用稳定的版本化 DTO。

## 5. 总体架构

```mermaid
flowchart LR
    A[React Native App] <-- HTTPS / WSS --> S[Rust Connect Server]
    W[Web Admin] <-- HTTPS / WSS --> S
    S <-- Persistent outbound WSS --> C[DSH Connect Connector]
    C <-- Host Services / Events --> D[DeepSeek Harness Desktop]
    D --> L[(Session Log)]
    S --> DB[(PostgreSQL 18: Device / Grant / Audit)]
    S --> P[APNs / FCM]
    P --> A
```

### 5.1 控制面与数据面

- **控制面**：用户、设备、配对、授权、命令路由、审计和通知。
- **会话数据面**：Connector 从 DSH 获取快照、历史与实时事件，经 Server 中继给 App。
- **执行面**：始终位于桌面 DSH，包含工作区、工具、权限与审批。

## 6. 组件职责

### 6.1 DSH Connect Connector

1. 与 Server 建立经过设备认证的持久 WSS。
2. 将外部 RPC 转换为 DSH Host Service 调用。
3. 管理 `sessionController.follow()` 生命周期。
4. 将 DSH 事件映射为稳定、版本化的外部事件。
5. 维护命令超时、取消与幂等信息。
6. 转发审批请求并接回一次性审批结果。
7. 限制可访问设备、工作区和动作。
8. 在桌面展示 Server、设备指纹、工作区授权和连接状态。

初版推荐 Connector 直接建立出站连接，不额外要求桌面本地守护进程。

### 6.2 Rust Server（`server-rs/`）

Server 代码位于 `server-rs/` workspace，按 COLA 分层组织：`crates/server` 是唯一业务组装入口（composition root），`crates/adapter` 承载 Axum REST/WSS 路由、Connector Hub 与事件分发，`crates/app` 承载 command/query 用例与 ports，`crates/domain` 承载纯领域规则，`crates/infrastructure` 承载 TOML 配置、SQLx PostgreSQL 适配与外部资源客户端，`crates/protocol` 承载版本化 wire DTO。

| 模块 | 职责 |
|---|---|
| API Gateway | App/Admin REST 与 WebSocket 接入（`crates/adapter`） |
| Pairing & Auth | 一次性配对码、设备身份、令牌轮换与吊销 |
| Device Hub | Connector/App 在线连接、心跳和设备代际管理（`crates/adapter/src/connector.rs`、`event_hub.rs`） |
| Command Router | 按用户、设备、会话路由命令 |
| Idempotency | 按 actor + `requestId` 去重和保存处理状态（`crates/app/src/durable_command.rs`、`crates/infrastructure/src/idempotency.rs`） |
| Event Fanout | 向多个 App/Admin 客户端广播事件 |
| Push Service | 完成、失败、等待输入和审批通知 |
| Audit | 记录敏感操作及权限变化 |
| Storage | 用户、设备、授权、审计与幂等元数据（PostgreSQL 18 + SQLx） |

Server 只支持 **PostgreSQL 18**，通过 `server-rs/migrations/` 的内嵌 SQLx 迁移管理 schema，不引入其他数据库方言。业务配置只从 `--config` 指定的 TOML 文件加载（模板见 `server-rs/config.example.toml`），不读取 `.env` 或环境变量覆盖；默认 `api_enabled = false` 仅提供健康检查，业务联调需显式设置 `api_enabled = true`，首次迁移需同时设置 `run_migrations = true`。Device Hub 与命令 flight 为进程内状态，多实例扩展必须另行解决跨实例在线路由与命令协调，不能直接对同一数据库启动多个写入实例。

### 6.3 React Native App

- 会话、待办、设备和个人设置。
- REST 查询与命令、WSS 实时事件。
- 本地草稿、会话页缓存、游标管理。
- Keychain/Keystore 保存设备密钥与刷新令牌。
- 前台流式显示，后台通过 APNs/FCM 通知。

### 6.4 Web 管理后台

- 概览、用户与角色、桌面/手机设备。
- 工作区访问策略、远程审批策略。
- 运行会话元数据、审计、通知和系统设置。
- 默认不浏览全部会话正文，正文访问应独立授权并审计。

## 7. 部署拓扑

### 7.1 局域网/私有网络

Server 可部署在桌面或局域网主机，App 与 Server 位于同一可信网络或 VPN。

### 7.2 VPS/中继部署

推荐远程使用场景：

- Connector 主动出站连接 Server。
- App 主动出站连接 Server。
- DSH 桌面端口不对公网开放。
- TLS 终止于前置反向代理或负载均衡（Rust Server 默认监听明文 HTTP/WSS，生产跨不可信网络必须经 HTTPS/WSS 暴露）。

如果需要 Server 运维者不可读消息，仅 TLS 不足，必须追加端到端加密。

## 8. 桌面接入与配对

### 8.1 桌面配对流程

```mermaid
sequenceDiagram
    participant A as Web Admin
    participant S as Rust Server
    participant C as Desktop Connector
    participant D as DSH Desktop User

    A->>S: 创建一次性桌面配对码
    S-->>A: server URL + code + expiry
    C->>S: 使用配对码发起 WSS 配对
    S->>S: 校验有效期、用途和一次性状态
    S-->>C: 返回设备指纹与待授权设备
    C-->>D: 显示 Server、指纹和工作区选择
    D->>C: 确认授权
    C->>S: 提交授权结果并注册设备身份
    S-->>A: 设备上线
```

### 8.2 配对状态

```text
code_generated
→ waiting_connector
→ waiting_desktop_authorization
→ online
```

异常状态包括：`code_expired`、`code_used`、`server_untrusted`、`version_incompatible`、`authorization_rejected`、`offline`。

### 8.3 手机用户登录

手机使用用户邮箱和密码登录，Server 签发独立的移动 Access/Refresh Token。设备身份只负责凭据生命周期、吊销和审计；桌面、工作区与动作权限由“设备所有者派生范围 ∪ 用户启用策略”和 Connector 当前开放范围共同决定，再应用该用户的空间移动展示设置。同一用户的所有手机继承相同权限，其他用户无共享策略时仍默认拒绝。

## 9. 协议设计

### 9.1 通道

- App/Admin ↔ Server：HTTPS REST + WSS 事件。
- Server ↔ Connector：单条持久 WSS，JSON-RPC 2.0 或等价信封。
- OpenAPI 定义 REST，AsyncAPI/JSON Schema 定义事件与命令。
- Rust wire DTO（`server-rs/crates/protocol`）与 TypeScript 类型共同对齐同一 OpenAPI/AsyncAPI/JSON Schema 契约。

### 9.2 外部命令与 DSH 映射

| 外部方法 | DSH 调用 |
|---|---|
| `session.list` | `sessionController.list()` |
| `session.create` | `sessionController.create()` |
| `session.page` | `sessionController.page()` |
| `session.follow` | `sessionController.follow()` |
| `session.prompt` | `sessionController.prompt()` |
| `session.cancel` | `sessionController.cancel()` |
| `approval.request` | `approval/request` waterfall |

### 9.3 提示词请求示例

```json
{
  "requestId": "01J8M4M2B7Y6N3A8T7Q4G7K7E2",
  "sessionId": "session-id",
  "mode": "queue",
  "content": [{"type": "text", "text": "继续修复刚才的测试"}],
  "clientTimeZone": "Asia/Shanghai"
}
```

`requestId` 必须贯穿 App、Server、Connector 和 DSH prompt 调用。

### 9.4 事件信封

```json
{
  "v": 1,
  "type": "event",
  "eventId": "evt_...",
  "deviceId": "dev_...",
  "sessionId": "session-id",
  "seq": 128,
  "kind": "session.event",
  "occurredAt": "2026-10-27T14:00:00Z",
  "data": {}
}
```

实时 token 使用 `attemptId/revision/index` 等临时坐标，不与持久化 `seq` 混用。

## 10. 命令、事件与恢复

### 10.1 发送指令

```text
App 发送 requestId
→ Server 鉴权、授权、幂等检查
→ Connector 调用 prompt
→ DSH 返回 accepted
→ App 显示“已接受”
→ follow 推送流式与持久事件
→ turn/end 后显示完成并通知
```

“已接受”不等于“执行完成”。

### 10.2 断线恢复

1. App 保存每个会话最后确认的持久化 `seq`。
2. 重连后提交游标。
3. Connector 重新建立 `follow()`。
4. 先发送 snapshot，再发送缺失事件。
5. 游标失效、序列空洞或版本不兼容时，重新分页并全量对齐。

### 10.3 背压

- 持久事件不可静默丢弃。
- token delta 可合并、限频和丢弃后重建。
- 慢客户端应断开并依靠游标恢复，而不是无限占用内存。
- 大附件与长工具输出分页或分块，不通过单条巨型消息发送。

### 10.4 离线

- 桌面离线时命令快速失败，如 `device_offline`。
- App 可保存草稿，但默认不做离线自动执行队列。
- 设备恢复后由用户确认再发送。
- 吊销手机或 Connector 只阻止新命令；是否取消正在运行的 Turn 是独立操作。

## 11. 远程审批与提问

实现范围覆盖 DSH 的两个交互 seam：`approval/request`（一次性工具审批）和 `user-questions/request`（`ask_user_question`、计划审阅及 DSH 0.4 固定/持久权限审批）。固定权限审批以 `InteractionQuestion.approval` 携带调用方明确提供的 `approve/reject/remember` 动作标签，仍通过一次性 `answers` 决议消费；只有 `interaction.audience.fixedApproval=true` 的 Server 才能接收，旧 Server 未声明该能力时立即回桌面，避免字段丢失后的自由问答降级。

1. Connector 以 `prepend` 注册 answerer，在本进程内先看到请求；通过 `interaction.audience` 判断是否存在有 `approve` 权限的活跃手机设备，并读取 Server 当前审批 TTL。直接 Session 不在工作区时，子 Agent 通过 `sessionQuery.traceSession` 按 DSH `forkWorkspace` 规则选择完整祖先链中最近的已记账 Session（通常为根 Session）判定归属，无法证明完整根归属时失败关闭；查询继承审批取消信号。有授权则建立一条由 Connector 仲裁的跨端共享请求（不启动 DSH 原生桌面链），无授权则直接交给桌面原生链。
2. 创建唯一 `interactionId`，只发送裁剪后的工具名、原因、选项与上下文，不发送 Host 对象、工具参数或 DSH 内部类型。
3. App 前台以 2 秒轮询读取待处理列表（`/v1/mobile/interactions`），展示设备、工作区、工具/问题、选项与有效期；轮询只是刷新页面，不再作为审批投递门槛。桌面 Connector 面板与 DSH 当前会话页面的 `conversation.input.dock` 插槽同时读取同一 pending；会话页依 Slot 提供的真实 `sessionId` 严格筛选，并允许本机 Owner 作答。
4. 用户在 App 或桌面面板选择 `allow-once`/`reject`，或提交各题选项/自定义文本；手机先由 Server 原子预留，再发送 `interaction.respond` 命令；桌面本机 RPC 直接抵达 Connector。同一 Connector pending 只允许一项决定返回 DSH waterfall，迟到决定必须失败。
5. Connector 校验请求未过期、未消费、答案与题目匹配，再 resolve 对应的 DSH waterfall。现行 Server 的审批 TTL（默认 600 秒、上限 86400 秒）是共享卡有效期上限；Connector 预留 1 秒传输裕量，`interaction.request.expiresAt` 与本地可答截止、定时移交共用这一时刻。`DSH_CONNECT_INTERACTION_GRACE_MS` 仅用于没有 TTL 提示的旧 Server 兼容路径，不再限制现行 Server 的共享卡。Server 可能因管理员中途收紧 TTL 而提前使手机卡片失效，最终判定仍由 Server 决策校验负责；未作答到期后先撤回跨端卡，再调用 `next()` 交给 DSH 原生桌面链。

安全约束：

- 普通工具审批只允许一次性批准，不默认提供永久允许。固定权限审批只能回传 Host 明确提供的某个动作，可能包含其定义的持久允许/拒绝；移动端不得输入自定义答案，Connector 不允许空选择、多选、未知标签或 `custom`。
- 桌面原生审批链仍可用：没有有效手机授权时立即进入；共享卡到期、Connector 断线或桌面所有者主动选择转交原生卡时，先撤回跨端卡再启动。
- 手机对应会话页按 `(deviceId, workspaceId, sessionId)` 联合过滤，桌面 DSH 对应会话页按当前 DSH Slot 的真实 `sessionId` 过滤；两处与桌面 Connector 总览面板展示同一条共享卡。会话页切换必须同步清掉上一会话的卡。决定经 Connector 同一个 pending 状态同步争夺，只有一个结果生效；列表同步有延迟时，过时按钮提交必须失败。原生桌面卡与共享卡不能同时可答。
- 超时、离线、重复响应或协议错误失败关闭；不伪造批准。
- App 不直接执行工具，不通过远程接入自动改为 `never`。
- 同一交互只能由一个客户端消费一次；Server 内存态 + CAS，重启或 Connector 断连即清空。
- 需要手机 grant 与桌面 Connector 都具备 `approve`，且会话所属工作区已授权。
- 已生效（`active`）的手机授权不能就地扩权：补授 `approve` 必须撤销后重新申请，并由桌面再次确认。
- 任一前置条件不满足时保持失败关闭：Connector 立即调用 `next()` 交还桌面原生审批链，并写一行诊断日志
  `DSH Connect: interaction kept on the desktop (kind=… reason=…)`。`reason` 取 `missing-session`、
  `session-not-in-workspace`、`desktop-scope-missing`、`desktop-workspace-not-granted`、`no-authorized-phone`，
  用于把“没有有效手机授权”和“转发链路故障”区分开，避免静默失败。
- App 侧在授权缺 `approve` 时不得显示“没有待处理事项”：待处理页与访问页都要提示“本机未获远程审批授权”并给出补授入口。

## 12. 数据与存储

### 12.1 事实源

**DSH Session Log 是会话唯一事实源。** Server 和 App 的会话数据都是可重建缓存或投影。

### 12.2 Server 默认持久化

- 用户、角色和设备。
- 桌面/手机配对和授权。
- 工作区访问策略。
- 桌面设备所有者与按用户隔离的移动空间展示偏好。
- Token 与密钥元数据。
- 命令幂等记录。
- 安全审计。
- 推送设备 token（加密保护）。

默认不要求持久化完整会话正文。

## 13. 安全设计

1. 全链路 TLS/WSS。
2. 一次性、短时配对码，桌面显式确认。
3. 每设备独立身份、密钥和吊销。
4. 短期 Access Token + 轮换 Refresh Token；旧 Refresh Token 在 24 小时宽限内可用于重试，避免弱网丢失轮换响应后强制重新登录。Mobile 持久幂等按 actorUserId+requestId 隔离，跨用户不重放结果。
5. 设备密钥保存在系统安全存储。
6. `read`、`prompt`、`cancel`、`approve` 分权。
7. 默认拒绝，按桌面、工作区和动作授权。
8. 远程审批可要求生物识别或二次认证。
9. 命令超时、速率限制、payload 限制和审计。
10. MVP 不开放任意 Shell、任意路径和远程关闭审批。
11. 不向 App/Server 下发模型 API Key。
12. 发送 prompt 本身视为高权限操作，因为 Agent 可间接修改文件或执行命令。

## 14. 移动端后台限制

iOS/Android 不保证后台永久 WebSocket：

- 前台使用 WSS。
- 后台通过 APNs/FCM 通知完成、失败和审批。
- 通知点击深链到会话或审批。
- 回前台后按游标补拉。
- 锁屏通知默认隐藏消息正文。

## 15. 关键架构决策

| 决策 | 选择 | 原因 |
|---|---|---|
| DSH 集成位置 | 桌面 Connector | 使用正式 Host 能力，隔离内部版本 |
| 桌面网络 | 主动出站 WSS | 避免 NAT 和入站端口暴露 |
| 会话事实源 | DSH Session Log | 支持恢复、桌面与 App 并发 |
| Server 会话存储 | 默认不存完整正文 | 降低敏感数据和一致性成本 |
| App 命令协议 | REST + WSS | 移动实现简单，支持幂等与恢复 |
| 协议版本化 | OpenAPI + AsyncAPI | Rust/TS 契约一致，降低升级风险 |
| 远程审批 | 一次性、失败关闭 | 保留桌面安全边界 |
| 原型交付 | 独立 HTML | 查看设计不应安装或影响 DSH |

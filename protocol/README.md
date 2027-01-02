# DSH Connect Protocol v1

- `openapi.yaml`：Admin/App debug REST 与事件 WebSocket Upgrade 接口。
- `asyncapi.yaml`：Connector 配对/命令/事件和 App 事件帧。
- `schemas/v1/`：JSON Schema 2020-12 版本化 DTO 与 P0 错误码。
- `schemas/v1/admin.schema.json`：Web Admin 登录、用户、设备、访问策略、运行会话、概览指标、审计、运行配置、当前进程资源指标（`AdminSystemMetrics`）、Preview Worker 指标（`PreviewWorkerMetrics`）与桌面配对生命周期 DTO；Admin 配对通过稳定 `pairingId` 跟踪，明文 code 仅在创建响应出现。
- `schemas/v1/invitation.schema.json`：邀请创建/列表/吊销、邀请码校验、邮箱验证与账号激活 DTO。邀请只负责准入，激活固定创建 active `member`，不授予桌面设备或工作区权限。
- `schemas/v1/mobile.schema.json`：手机用户登录、设备身份、有效用户权限、移动会话与令牌轮换 DTO。
- `schemas/v1/personal.schema.json`：Web 自助配对、本人桌面/手机设备管理、display-safe 共享设备投影与按账号移动空间显示偏好 DTO。个人 `pair.challenge` 另带 Server 派生的 `ownerAccount`（显示名和邮箱），供桌面在授权前核对目标账号；旧 Admin/bootstrap 配对省略该字段。
- `schemas/v1/interaction.schema.json`：远程审批/提问事件、一次性决定与手机投影 DTO；`InteractionQuestion.approval` 为可选 DSH 0.4 固定权限审批标记与动作标签。
- `schemas/v1/speech.schema.json`：DSH 原生 ASR/TTS 手机 REST DTO 与 Connector command params；音频只作为临时 unary 结果，不进入 Session 事件。
- `fixtures/v1/server_compat.json`：兼容 golden，固定持久 requestHash、Mobile wire requestId、结果 requestId 反映射与 durable params 的 JSON 编码。

所有 WebSocket 信封的 `v` 均为 `1`。REST 错误响应为 `{v:1,error:{code,message,retryable,details?}}`。Connector 可按 `requestId` 返回扩展错误码，Server 原样中继。

Server 是透明中继：会话、历史页和 follow 快照由 Connector 从 DSH Host API 获得，不能通过读取 DSH 文件生成。事件持久游标与实时流坐标不能混用；`assistant.stream` 不携带持久 `seq`。

兼容 golden 由 Rust workspace 读取验证，用于保持线上编码与哈希稳定。新增数值、raw JSON 或持久参数形状时，应先补充 fixture，再扩展实现；不能用未版本化的 JSON canonicalization 替代既有哈希算法。

## Admin 当前进程资源指标（Rust Server 扩展）

`GET /v1/admin/system-metrics` 返回 Rust Server 当前进程指标。`api_enabled=false` 的 health-only 模式不挂载该管理路由。该路径不改变 `/v1/admin/settings` 的 12 字段契约。

- **鉴权与缓存**：权限与 `/v1/admin/settings` 相同（复用写级校验：Owner/Admin 与 bootstrap token 可读；无凭据、错误凭据、Mobile access token、Connector device token 均 401；Auditor/Member 403）。响应为裸 JSON 对象（无 `{data: ...}` 信封），200 与错误响应均带 `Cache-Control: no-store`。handler 只读取后台采样器的容量 1 `watch` 最新状态，不等待下次采样、不重新采样，也不探测 PostgreSQL。
- **`AdminSystemMetrics` 字段**：9 个字段全部 `required`，`additionalProperties: false`：
  - `status`：仅 `ok` 或 `warming_up`；不变量为 `status == "warming_up"` 当且仅当 `cpuUsagePercent == null`，且此时 `sampleWindowMs == null`。
  - `sampledAt` / `processStartedAt`：`date-time`；`sampledAt` 是后台采样器写入快照的时刻，HTTP handler 原样返回，绝不改写为响应时间。
  - `uptimeSeconds`：整数 `>=0`，同一采样时刻 `floor(sampledAt - processStartedAt)`。
  - `cpuUsagePercent`：非空 `number` 在 `[0,100]`，`clamp(Process::cpu_usage() / logicalCpuCount, 0, 100)`；分母 `logicalCpuCount`（整数 `>=1`）必须等于同一个长生命周期 `sysinfo::System` 的 `cpus().len()`，不是 cgroup quota 也不是 `available_parallelism()`。非有限值或零分母视为本轮采样失败。
  - `sampleWindowMs`：可空整数，非空时 `>=1`，由两次样本完成点的单调时钟（`Instant`）差值实测，不写死 5000。
  - `memoryRssBytes`：整数 `>=0`，当前进程 RSS 物理内存字节数（非 VSZ，不含 Swap，不含 DB/Connector/preview-worker）。
  - `threadCount`：可空整数，非空时 `>=0`；平台不支持线程采集（如 macOS 上 `sysinfo 0.34.2` 的 `Process::tasks()` 返回 `None`）时为 `null`，`threadCount == null` 不影响 `status`。
- **采样与健康失败**：服务端每 5 秒采样一次（间隔大于 `sysinfo::MINIMUM_CPU_UPDATE_INTERVAL`），`tokio::time::interval` 设置 `MissedTickBehavior::Skip` 防止休眠唤醒后 burst 补采样产生伪窗口；首次只建立 CPU 基线并发布 `warming_up`，其余真实指标正常返回。以下任一情况返回 `503` `ErrorResponse`：`error.code = "metrics_unavailable"`、`error.retryable = true`、固定通用 `message`（不含 OS 错误、路径或秘密）：
  1. 最新一次采样失败（即使内存中仍保留上一次成功快照也不回放 `200 ok`）；
  2. 采样任务已终止、panic 退出或正在关停；
  3. 服务端按单调时钟计算最近成功快照年龄 `> 15` 秒。
  采样日志只在失败状态迁移时写一条 WARN（白名单 `failure_kind`、`consecutive_failures`），持续失败不逐周期刷屏，恢复时写一条 INFO，正常采样不写 INFO。
- **`goVersion` 兼容槽位**：`AdminRuntimeSettings.goVersion` 保留既有线上字段名不变，值是由 `crates/server/build.rs` 构建期注入并经 `AdminSettingsConfig.rust_version` 传入的规范化 Rust 工具链版本（如 `rustc 1.100.1`），Admin 固定显示为「Rust 版本」。

## Admin Preview Worker 指标（Rust Server 扩展）

`GET /v1/admin/preview-worker/metrics` 是 **Rust Server 专属扩展**（仅 `api_enabled=true` 时挂载）。Go Server 与 health-only Rust Server 均不挂载该路由，返回 `text/plain` 的路由级 404（`404 page not found\n`），Admin 按 HTTP 404 判定后端不支持并停止自动轮询。`api_enabled=false` 或 Go Server 的 404 与已鉴权 Worker 404 的 `unsupported` 含义不同，客户端应分别处理。

- **鉴权与上游读取**：复用写级权限 `authenticate_write`（Owner/Admin 与 bootstrap token 可读；Auditor/Member 403；无/错凭据、Mobile access token、Connector device token 401），且先完成 Admin 鉴权再访问 Worker。Server 复用 `PreviewService` 的配置与 Bearer Token 请求 `{preview_worker_url}/internal/metrics`（不是 `/convert/internal/metrics`），禁代理、禁重定向，单次请求总超时 **2 秒**（不复用转换超时），响应体上限 **64 KiB**。上游解析允许未来新增可选字段（向后兼容），对 Admin 输出严格固定 DTO，绝不透传上游 body、状态码原文、Header、URL 或错误细节。所有响应（200/401/403/503）均带 `Cache-Control: no-store`。
- **200 裸 JSON `oneOf` 三分支**（每个分支字段全 `required`、`additionalProperties: false`，分支互斥，无 `{data: ...}` 或 Rust 变体外层标签）：
  1. 完整 `PreviewWorkerMetrics`（13 个字段全部 required）：
     - `status`：仅 `ok` 或 `warming_up`（由 Server 侧 `process.is_warming_up()` 派生），不变量为 `status == "warming_up"` 当且仅当 `cpuUsagePercent == null`，且此时 `sampleWindowMs == null`；`threadCount == null` 不改变 `status`。
     - `workerVersion`：`1..=64` 字符非空版本串（Worker `CARGO_PKG_VERSION`）。
     - `sampledAt` / `processStartedAt`：`date-time`（RFC3339，后台采样器快照时间，不由 HTTP handler 重写）。
     - `uptimeSeconds`：整数 `>=0`，由 `floor(sampledAt - processStartedAt)` 派生（`process.uptime_seconds()`）。
     - `cpuUsagePercent`：`[0,100]` 的 number 或 `null`；分母 `logicalCpuCount` 为整数 `>=1`，与采样器 `sysinfo` CPU 列表一致。**CPU/RSS 只统计 Worker 主进程，不含 LibreOffice 子进程**。
     - `memoryRssBytes`：整数 `>=0`（主进程 RSS 字节）；`threadCount`：可空整数，非空时 `>=0`；`sampleWindowMs`：可空整数，非空时 `>=1`。
     - `activeJobs`（整数 `>=0`）为已占槽位任务数（含输入落盘、转换、结果读取与取消清理），`queuedJobs`（整数 `>=0`）为已通过校验、等待槽位的任务数，`maxConcurrency`（整数 `>=1`，默认 2）为并发槽位数。跨字段不变量 **`activeJobs <= maxConcurrency` 由 Worker 与 Server 运行时强制校验**（不由标准 JSON Schema 表达）。`activeJobs + queuedJobs` 不是原子事务总和，允许各自独立抖动。
  2. `{"status":"not_configured"}`：Server 未配置 Worker URL/Token，**不发任何上游 HTTP 请求**；PDF 原文件直出预览不受影响。
  3. `{"status":"unsupported"}`：已鉴权 Worker 对 `/internal/metrics` 返回 404（旧版 Worker 无该扩展）。
- **503 统一降级**：上游 401/403、5xx、连接失败、2 秒超时（含慢响应体）、非法 JSON、不变量校验失败或响应超过 64 KiB 统一返回 `503` `ErrorResponse`：`error.code = "preview_worker_metrics_unavailable"`、`error.retryable = true`、固定 `message`（`"preview Worker metrics are temporarily unavailable"`），不携带 `details`。上游 401 绝不透传为 401，避免触发 Admin 前端全局登出；Worker 指标失败不影响 Server `system-metrics` 与数据库健康状态。

## 邀请制账号准入 v1

Owner/Admin 创建和吊销邀请，Owner/Admin/Auditor 可读取最多 200 条生命周期投影；访客无需认证即可完成邀请码校验、邮箱验证和激活：

```text
Admin GET/POST /v1/admin/invitations
Admin POST     /v1/admin/invitations/{invitationId}/revoke
Public POST    /v1/invitations/validate
Public POST    /v1/invitations/email-verifications
Public POST    /v1/invitations/email-verifications/{verificationId}/confirm
Public POST    /v1/invitations/activate
```

所有 JSON 请求体严格拒绝未知字段。创建邀请可选 `expiresInHours=1..720`（默认 168）和最多 256 字符的 `internalNote`，响应仅为 `{invitation,code}`；明文邀请码只在该创建响应中出现，列表与吊销仅含 `codeSuffix`，任何 AdminInvitation 投影都不含 code/hash/token/password。邮箱验证码只通过邮件发送，不出现在创建验证的响应中；确认响应仅在此处返回短期 `activationToken`。请求中的邀请码、邮箱验证码、activation token 与密码标记 `writeOnly`；创建响应的邀请码和确认响应的 activation token 分别标记 `readOnly`。Server 只保存其哈希（密码使用单向密码哈希），审计 details 最多增加不含秘密的 `invitationId`。

激活请求严格为 `{requestId,verificationId,activationToken,displayName,password,acceptedTerms,acceptedPrivacy}`，两项协议确认必须为 true，密码为 8–72 UTF-8 字节。Server 直接拒绝 `role`、`invitationId`、设备或 grant 等未知字段；激活始终创建固定 `role=member`、`status=active` 的账号，不创建或授权任何桌面/移动设备，也不赋予工作区或 scope。响应复用 `AdminLoginResponse`：首次创建返回 201，相同 verification 内相同 requestId 和输入的恢复重放返回 200 并为同一账号建立新 Web session，不同 verification 可以使用相同 requestId；相同 requestId 搭配不同输入返回 409 `invitation_activation_conflict`。恢复只在 activation token 原有效期内且当前密码仍匹配时允许，过期或密码重置后返回 `invitation_activation_invalid`。

错误映射遵循 Server `httpStatus`：`invitation_invalid`、`email_verification_invalid` 为 400；`invitation_used`、`invitation_expired`、`invitation_revoked`、`email_verification_expired`、`invitation_activation_invalid`、`invitation_activation_conflict` 为 409；`rate_limited` 与 `email_verification_attempts_exceeded` 为 429；`invitation_email_unavailable`、`invitation_email_failed` 为 503。公共路径在 OpenAPI 中显式 `security: []`，Admin 邀请路径同时声明 `bootstrapBearer` 与 `adminBearer`，与 Server 两类管理凭据一致。

当前 DSH Host `follow` 不接受 `afterSeq/cursor` 参数。外部 cursor 仅表示客户端恢复意图，Connector 必须重新获取 opening snapshot，再按 `(sessionId,seq)` 去重或通过 page 修复空洞。历史分页的 REST `cursor` 映射为排他的 `beforeSeq`，不是 `throughSeq`。

## 大会话列表的 WSS 分页

新版 Server 在 `session.list` 命令中显式携带 `pageBytes`（含整个 `result` 信封的字节上限，最多 56 KiB）与已经授权且排序的 `workspaceIds`，Connector 使用本机随机、不含会话数据的 `nextCursor` 将一份完整快照分帧；后续命令以 `pageCursor` 请求同一快照，保持 `workspaceIds/pageBytes` 不变。Server 对 mobile 和 Admin 分别逐页重验用户策略/桌面授权，并在收全所有页后才对外返回完整列表；任意过期、撤权、循环、错误帧、超限或取消都清空已取页面并返回设备 warning，不伪装成完整结果。旧 Connector 未提供 `nextCursor` 时按单帧结果处理；旧 Server 未显式传 `pageBytes` 时，Connector 必须返回完整单帧或小型 `payload_too_large` 错误，绝不只返回第一页。

Connector 快照只留在内存，60 秒到期自动释放，最多 16 个/总计 8 MiB/每个 20,000 条且最多 128 页；单条摘要超过预算或快照容量已满时明确失败，不裁掉会话、标题或状态。移动请求总取页时限 21 秒，低于 App 的 25 秒列表超时；增大或放宽全局 WSS 帧大小不是本设计。分页 cursor 与历史事件 cursor、Host 保留的 `list.cursor` 均互不混用，不能作为权限凭据或记录到日志。

## 远程审批/提问 v1

DSH 的 `approval/request` 与 `user-questions/request` 都是一次性 waterfall。Connector 以 `prepend` 注册 answerer；有有效手机授权时向 Server 投递同一条待处理请求，手机对应会话页、桌面 DSH 对应会话页（会话级 `conversation.input.dock`）与桌面 Connector 面板均可展示并提交决定，但只有 Connector 当前 pending 能将结果返回 Host。DSH 原生桌面答复器在此期间不启动，避免形成绕过仲裁的第二份可答请求。

```text
Connector event  kind=interaction.request  data=InteractionRequestData
Connector event  kind=interaction.resolved data=InteractionResolvedData
Server command   method=interaction.respond params=InteractionRespondParams
App REST         GET  /v1/mobile/interactions
App REST         POST /v1/mobile/interactions/{interactionId}/decision
```

- 转发前 Connector 通过 `interaction.audience`（桌面 Connector 的 request 信封）确认该工作区是否存在具备有效 `approve` 授权的活跃手机设备；v1 响应为 `InteractionAudienceResponse`（`interaction.schema.json#/$defs/InteractionAudienceResponse`）：`{watching:boolean, ttlMs?:number, fixedApproval?:boolean}`，其中 `watching` 表示授权可投递，**不要求手机最近几秒处于前台或轮询**。`ttlMs` 是 Server 当前审批有效期上限，Connector 预留 1 秒传输裕量；旧 Server 仍以最近轮询判定 `watching`，且未返回 `ttlMs` 时退回不超过 6 秒的旧窗口。无有效手机授权时直接走桌面原生链，不下发手机副本。`fixedApproval` 为 additive 能力标记（schema 中可选以兼容旧 Server 响应；新 Server 在所有分支固定序列化 `fixedApproval: true`），表示 Server 能无损保留 `InteractionQuestion.approval` 并执行固定审批 decision 校验；它**不改变 `watching`/`ttlMs` 语义**，Connector 在 `fixedApproval !== true`（旧 Server 省略或非 `true`）时把固定权限审批立即交回桌面原生链，防止旧 Server 丢弃 `approval` 字段后降级成通用提问。
- `interaction.request` 仍使用标准 `event` 信封与真实 `sessionId`；Server 只存内存待处理表，不落 DSH 文件，Connector 断连或 Server 重启即清空。
- 用户所有者/策略访问与桌面设备授权都必须含 `approve`，且该账号未隐藏此空间；`interaction.audience` 同样经过 ownership+visibility，Server 在决定时再次校验用户、设备、工作区与 scope。
- 手机决定先由 Server 原子预留 `interactionId`，再转发到 Connector；桌面 Owner 本地决定直接抵达 Connector。两端使用 Connector 同一个 pending 原子结束：先到且合法的决定生效，另一端随后提交会被拒绝；Server 发往 Connector 失败时释放预留，不得伪造成功。两端列表可能短暂显示过时卡片，但过时点击不可能使工具调用执行第二次。
- 审批只接受 `allow-once`/`reject`；提问答案必须匹配题目 id、选项集合与单选/多选约束。
- **DSH 0.4 固定权限审批投影（协议仍为 v1）**：Host `user-questions/request` 的 `intent.kind === 'approval'` 由 Connector 无损投影为 `kind: "question"` 请求中唯一题目的可选 `approval` 字段，形状严格为 `{ approve: string, reject: string, remember?: { approve: string, reject: string } }`（`additionalProperties: false`，不携带 Host `intent.kind`、`subject`、`display`、`icon`）。`approval` 的 presence 即表示固定权限审批，不改变 `kind='question'` + `answers` 的应答编码。
- 标签与字段上限：`approve`/`reject`/`remember.approve`/`remember.reject` 均为 `1..=512` 字符非空字符串；`detail` 沿用 `maxLength: 4096`。跨字段不变量由运行时强制（标准 JSON Schema 不表达跨字段集合约束）：`data.kind === "question"` 且 `questions.length === 1`；`multiSelect !== true`；`detail` 非空白且不超过 4096 字符；四个（或两个）动作标签全部非空白、无 `\0`、不超过 512 字符且**互不重复**；`options` 数量严格等于动作标签数（无 `remember` 为 2 个，有 `remember` 为 4 个），且每个动作标签都在 `options` 中出现（即 `options` 的 label 集合与动作标签集合精确相等，无额外或重复选项，顺序不限）。与 DSH 0.4 `validateAsk` 对齐，任一不满足即视为畸形投影，Connector 不交手机，Server ingest 也失败关闭直接丢弃（不进入内存 pending，也不出现在列表）。
- 投递能力前置：Connector 只在 `interaction.audience` 返回 `fixedApproval === true` 时把带 `approval` 的固定权限审批发到手机；Server 的 `title` 长度校验按 Unicode 码点计数（与 JSON Schema `maxLength: 512` 一致），多字节 UTF-8 标题不会因字节数误判超长。
  - 固定权限审批的决定：`POST /v1/mobile/interactions/{interactionId}/decision` 仍提交 `{requestId, answers:[{id, selected:[label]}]}`（不使用 `decision` 字段，也不把固定审批伪装成 `kind:'approval'`）。Server `validate_decision` 要求恰好 1 条匹配题目 `id` 的答案、`selected` 恰好包含 1 个该题 `options` 已提供的 label，且 `custom` 省略或为空串；空选择、多选、未知选项、非空 `custom` 自由文本或多余/重复答案均以 `interaction_invalid` 失败关闭并释放预留。通用 `approval` 对象不存在的普通 `question` 行为完全不变；Connector 在返回 Host 前仍会复核同一约束。
- 现行 Server 的审批 TTL（默认 600 秒、可设 30–86400 秒）决定共享卡的有效期，Connector 留出 1 秒传输裕量；`interaction.request.expiresAt` 为 Connector 的实际截止与移交时刻，Admin 缩短 TTL 会立即收紧 Server 侧已有卡片，提高 TTL 不延长已有卡片。`DSH_CONNECT_INTERACTION_GRACE_MS` 仅用于旧 Server 未提供 TTL 的兼容路径，不再限制现行 Server 的共享卡。截止未答、Connector 断线或桌面所有者主动转交原生卡时，Connector 先删除共享 pending 并下发 `interaction.resolved(desktop)`，然后调用原桌面审批链；断线下发可能失败，但 Server 断开该设备后会移除手机副本。
- 超时、撤回或协议错误失败关闭，不伪造批准。

## Create / Prompt / Model Selection 幂等边界

`session.create`、普通 `session.prompt`、`session.generated-expert.prompt`、`session.model.select` 与 `session.queue.update` 使用持久 `requestId` 幂等；旧 `session.expert.prompt` 的已存 requestId 也保留在共享幂等表，**新请求已停用**。不同命令必须使用不同的 requestId；相同 ID 搭配不同 method、device 或 params 返回 `idempotency_conflict`。相同并发或完成后的重放读取首次结果，不再次到达 Connector；旧 Expert 的已存 accepted/outcome_unknown 原样回放，unknown 不再恢复重发。移动新建会话可选传 `agentPreset=standard|ptc`（`standard` 为传统模式、`ptc` 为智能体模式；DSH 0.4.1 起内置 `cordis` 预设退役，显式传 `cordis` 返回 `invalid_request`），省略字段时跟随 Host 配置默认（不等于 `standard`）；Server 显式校验 allowlist 并将显式值传入 `session.create` command params 与请求哈希，相同 requestId 改变 preset（包括省略与显式指定的差异）会冲突。返回的 `agentPreset` 保留桌面报告的会话实际预设，不由 Server 从请求推断；显式指定时若桌面响应缺失或不匹配，Server 返回 `internal_error`，不以 201 悄悄降级。此时桌面可能已经创建会话，Router 已保存该 requestId 的首次原始结果；同 ID 重放仍返回错误且不会再次创建，客户端不能换新 ID 盲目重试。模型选择的 `sessionId/workspaceId/provider/model/reasoningEffort` 都进入 command params 与请求哈希。

Mobile 持久幂等记录与进程内 flight 均以 `actorUserId + requestId` 为命名空间。发往 Connector/Host 的 wire requestId 使用 `mob_ + SHA-256(actorUserId + NUL + requestId)` 前 16 字节的 hex，避免 Connector 进程缓存和 DSH 跨用户共享结果；Server 在返回结果和持久化前把顶层 `requestId` 映射回客户端原值；`session.queue.list` 还按当前 actor 的持久 prompt 记录把队列项 wire ID 反映射为原始 ID，其他 actor 不会串号。不同用户可以独立使用同一 requestId，同用户同参数重试仍只执行一次。空 actor 仅保留 bootstrap/旧 Connector 行为；升级前没有 actor 的历史 Mobile 记录归属不明，Mobile 重用时返回 `idempotency_conflict`，必须先核对命令状态再决定是否使用新 requestId，既不跨用户重放也不盲目重发。

在 Server 确认设备不在线、尚未向 Connector 提交时，创建、提示词和模型选择请求均返回 `device_offline`，并携带 `error.details.submitted=false`。该结果不写入持久幂等 Store，设备恢复后客户端必须沿用原 `requestId` 重试。命令已经写出后发生断线或 timeout 时结果不确定，Server 仍持久化首次结果，重试不会再次提交。移动端“创建并发送首条指令”依次调用 create、可选的模型选择与 prompt，并分别保留独立请求 ID；create 成功后的后续重试不得重新创建会话，模型已确认后的附件或 prompt 重试不得重复切换。模型未确认时不得继续附件或 prompt。

`GET /v1/mobile/sessions/{id}/model` 复用 `read` scope，组合 Host `modelCatalog` 与 Session `modelSelection` 投影，不激活冷 Agent。POST 同路径复用 `prompt` scope，Connector 校验模型后直接调用公开 `agent.model.select`，不调用会保存部署默认值的 `sessionController.selectModel`，也不读写 DSH profile。模型不可用返回 `model_unavailable`，会话需先迁移返回 `session_migration_required`。

`GET /v1/mobile/workspaces/{workspaceId}/model?deviceId=...` 同样复用 `session.model.catalog` 与 `read` scope，但 command params 仅含 `workspaceId`，用于新建会话草稿目录。Connector 只校验工作区 read grant 并调用 Host `modelCatalog`，不创建 Session、不 resolve Agent、不读 projections；响应省略 `sessionId`，`projectionKind=new-session`，`default=effective=catalog.default`，且 `lastUsed=next=null`。

`GET /v1/mobile/sessions/{id}/preset?deviceId=...&workspaceId=...` 通过只读 `session.preset.get` 查询当前 Agent 预设。Connector 先执行 `authorizeSession(sessionId, 'read', workspaceId)`，再调用 Host `projections({sessionId}, signal)`；仅 `kind=sequenced` 且 `values.agentPreset` 为非空 `standard|cordis|ptc` 时返回（`cordis` 仅出现在 DSH 0.4.1 升级前创建的会话上，创建路径不再接受） `{sessionId,workspaceId,agentPreset,status:"ready"}`。迁移待处理、缺失、空白或未知值均返回 `status:"unknown"` 且省略 `agentPreset`，绝不把缓存提示或缺省当成 `standard`；Host 返回 `null` 时映射 404。该查询不创建/修改会话、不 resolve Agent、不改桌面默认，也不写持久幂等记录。

## DSH 原生语音 v1

原生语音使用独立的 `speech` scope。手机配对、`read` 或 `prompt` 本身都不授予语音权限；Server 校验有效用户策略与桌面授权，Connector 再校验自己的 workspace grant，TTS 还复核真实 Session → workspace 归属和 Host 持久 assistant 消息。

```text
Connector commands:
  speech.catalog
  speech.asr.start / speech.asr.chunk / speech.asr.finish / speech.asr.cancel
  speech.tts.start / speech.tts.next / speech.tts.stop

Mobile REST:
  GET  /v1/mobile/devices/{deviceId}/speech/catalog?workspaceId=...
  POST /v1/mobile/speech/asr/start
  POST /v1/mobile/speech/asr/chunk
  POST /v1/mobile/speech/asr/finish
  POST /v1/mobile/speech/asr/cancel
  POST /v1/mobile/speech/tts/start
  POST /v1/mobile/speech/tts/next
  POST /v1/mobile/speech/tts/stop
```

- 除下述 cancel/stop 清理例外，所有方法都要求目标 desktop + workspace 的有效 `speech` 授权。请求体严格匹配 `server-rs/crates/protocol/src/speech.rs`，拒绝未定义字段；直接中继的 REST `requestId` 由 Server 放进 Connector command 信封，Connector params 另带 Server 派生的 `ownerId`，手机不能直接提供 `ownerId`。
- ASR start 返回 `uploadId` 与限制。chunk 的 `audioBase64` 是**无文件头的 little-endian PCM16、16 kHz、mono**，按 canonical standard base64 编码，每片 decoded bytes 为偶数且不超过 16 KiB；手机不得发送 WAV/RIFF。`seq` 从 0 连续递增，同 seq + 同音频可重放，异音频冲突。Connector 只在内存按序拼接 PCM，finish 时才增加 Host 所需 WAV 头并一次转写；没有边说边出的临时字幕。
- TTS start 只返回 playback plan。next 是 unary pull，body 必须含本次 `requestId`，可选 `maxFrames=1|2`（默认 1）；一次不确定 pull 用相同 requestId 和 body 重试，下一批音频使用新的 requestId。响应含最多两个 canonical base64 的 little-endian PCM16 mono frames，采用 start 返回的 `sampleRate`，另有 `done/segmentIndex`；音频不是 WAV。start/finish/TTS start 的 requestId 依赖 Connector 进程内命令去重；next 由 Connector 或启用预取的 Server 提供有界重放，均不是 Server 持久幂等记录。Server 可在 playback 内做有界串行预取，但必须保留手机逻辑 pull 的顺序、backpressure 和同 requestId 重放语义；内部预取 ID 不改变手机请求契约，有界历史窗口内响应淘汰后的旧 ID 必须失败关闭，不能消费新音频。
- 音频不加入 AsyncAPI 的 Connector/App/Mobile Session events，也不写入 Session Log、附件或审计详情。音频是临时操作结果，不是可恢复的 `(sessionId,seq)` 事实；unary REST → command 让每片 ASR 和每次 TTS 响应保持有界，并由手机与 Server 的有界缓冲共同实现播放 backpressure，避免临时音频游标与持久事件恢复混用。
- `speech.asr.cancel` 与 `speech.tts.stop` 仅能做 owner-bound best-effort cleanup，不能启动/继续语音或返回音频、转写。有效手机登录即使已失去 `speech` 策略/桌面 grant，仍可清理由该登录登记的操作；未知、非本人、已完成或已清理 ID 返回 `{cancelled|stopped:true,absent:true}`，不泄露他人操作。owner 记录删除后 Connector offline/timeout 也按 absent best-effort 返回。策略/授权收窄、吊销或登出时 Server 另用脱离原请求上下文的清理命令；已吊销的手机凭证本身不能重新认证调用 REST。

## 消息反馈 v1

DSH Session Log 是消息反馈的唯一事实源，反馈不进入模型历史；Server 不持久化反馈结果或幂等副本，也不直接读取 DSH 文件。三个 Connector command 为 `session.feedback.list/put/delete`，三者都要求 `prompt` scope，并由 Connector 再次校验真实 session → workspace 归属。移动 REST 为：

```text
GET    /v1/mobile/sessions/{sessionId}/feedback?deviceId=...&workspaceId=...
PUT    /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback?deviceId=...&workspaceId=...
DELETE /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback?deviceId=...&workspaceId=...
```

PUT 严格接收 `{requestId,rating,category?,note?,ifVersion}`，其中 `ifVersion` 必须存在且为不透明字符串或 `null`；DELETE 严格接收 `{requestId,ifVersion}` 且版本必须为字符串。`deviceId/workspaceId` 只在 query 中，不允许重复塞进 body。PUT 直接返回 `MobileMessageFeedback`，DELETE 返回 `{absent:true}`，列表返回 `{items:[...]}`；`createdAt/updatedAt` 为整数毫秒。PUT/DELETE 的客户端 `requestId` 由 Router 信封携带，但 Server 不写持久幂等记录；Connector 仅在进程内对相同 requestId + method + params 共享首次结果，缓存丢失后不伪造持久重放。不确定重试保留原 requestId 和输入：Host 以 ifVersion/CAS 防止重复创建或覆盖新版本，删除在已 absent 时仍返回 `{absent:true}`。只有 `MobileMessage.idPersistent===true` 的真实 Host 消息 ID 可作为反馈目标；`message-${seq}` 合成 fallback 不具备该标记。

Host 的 `version-conflict` 映射为 `conflict`（HTTP 409，可不携带 current，客户端重读列表），`session-not-found/target-not-found` 映射为 `not_found`，`note-blank` 与非法输入映射为 `invalid_request`，`note-too-large` 映射为 `payload_too_large`。旧 Connector 或无 `messageFeedback` 的 Host 明确返回 `method_not_supported`（旧 Connector 的等价 `method_not_found` 由 Server 归一化）。审计只记录动作、会话和结果，不记录 note 正文。

## 旧专家 v1 历史契约（仅拒绝与审计，不用于新专家）

`expert.schema.json` 与旧 `ExpertRef/ExpertManifest` 等 DTO 仅保留用于既有提交和审计，**不等于已发布或当前支持新写入**。新本机 AI 创建专家定义位于 Connector 私有 `generated-experts` 目录，通过独立的 `dshc-expert-*` Skill 按消息调用，不使用旧 ExpertRef、旧组织审核表或此 v1 Mobile 路径。

旧 Mobile `GET /v1/mobile/devices/{deviceId}/experts` 在原 `read` 授权后返回 `method_not_supported`；旧 `POST /v1/mobile/sessions/{id}/expert/prompt` 在原 `prompt` 授权后拒绝新请求。Router 先复查持久 requestId 的 method/device/params，再将历史 accepted/outcome_unknown 原样回放、异参拒绝、在途同 ID 等待；**未知结果不再交给 Connector 盲重发**。旧 `GET /v1/mobile/sessions/{id}/expert` 与 `session.expert.get` 已删除，移动端和桌面 Connector 不再核对旧 Session 状态。旧 Connector reverse `expert.submission.create` 与 `expert.catalog.list/get` 均停写并返回 `method_not_supported`，只保留 Admin 原 RBAC 下的历史提交列表/详情只读。

旧 Server 表、审计和 Session Log 均未物理删除；永久清理须单独确认实例、备份、历史只读替代与数据范围。旧专用发送的退役拒绝与历史幂等回放继续保留，旧会话状态接口和角色运行时不再保留。实施和边界见 [旧 Expert 退役计划](../docs/19-legacy-expert-retirement-plan.md)。

## App follow 生命周期

`session.follow` 与新增的 `session.unfollow` 都是 v1 `command`，要求 `read` scope。Server 为每次 `/v1/events/ws` follow 生成唯一 `followId`；follow params 为 `sessionId/followId/stream/cursor?`，成功 follow 退出时使用独立的后台超时发送 unfollow，params 为 `sessionId/followId`，不复用已取消的 HTTP 请求上下文。

每个 device+session 仅允许一个活跃 App follow。新事件 WS 替换旧 subscriber，旧 WS 收到 `follow_superseded`；旧 WS 的 unfollow 始终携带自己的 `followId`，Connector 必须仅在 ID 与当前活跃 follow 相符时清理，避免误杀新 follow。

REST 请求 DTO 与 command params 均禁止未定义字段，Server 对未知 JSON 字段返回 `invalid_request`，不会静默丢弃。

## 附件 v1

会话声明的文件走两条独立通道，元数据与字节严格分离：

- `session.attachment.fetch`（v1 `command`，要求 `read` scope）：params 为 `sessionId/workspaceId/attachmentId`，30s 默认超时上限内由 Server 用 60s 触发。Connector 在**命令返回前**把字节上传到 `POST /v1/connector/attachments/{attachmentId}`（`application/octet-stream`，device token 认证，`X-DSH-Attachment-{Session,Bytes,Sha256}`），随后返回 `{status:"ready",bytes,sha256,mime}`。
- `GET /v1/mobile/attachments/{attachmentId}`：手机只用不可猜测的 `attachmentId`，从不提交路径。`200` 字节（`ETag` 支持 `If-None-Match` → `304`）、`202` 拉取中（`Retry-After`）、`409` 桌面侧判定（`changed`/`denied`/`too_large` 等）、`404` 未知或已过期、`413` 超限、`403` 用户权限失效。
- `GET /v1/mobile/attachments/{attachmentId}/preview`：PDF 直接返回；DOC/DOCX/PPT/PPTX/XLS/XLSX 由独立预览 Worker 转成 PDF。`202` 区分 `fetching` 与 `converting`，`200` 只返回 `application/pdf`；预览派生文件与原附件分别缓存，转换失败不回写原附件状态。Worker 未配置返回 `503 preview_unavailable`，不支持类型返回 `415 preview_unsupported`，转换失败返回 `409 preview_failed`。

`MobileMessage.attachments[]` 为可选字段，旧客户端忽略即可；`state` 由 Server 覆盖（Connector 只报初始判定），因此同一附件在不同手机上状态一致。字节就绪后 Server 向该 `(deviceId, sessionId)` 广播 `attachment.ready`（仅 `attachmentId/bytes/sha256`）。

`MobileMessage.delivery` 标记 Server/Connector 合成的"本轮交付"N 个文件"消息：当某个 turn 有交付但没有任何 assistant 文本时使用，避免图片无处挂载。附件 id 形如 `att_` + base64url(sha256(sessionId\0source\0seq\0index))[:24]，确定性且不含路径。

## 专家引用展示投影 v1

`MobileMessage.expert` 是可选、只读的展示字段：`{command,displayName?,status}`，其中 `status` 为 `ready | updated | unavailable`。Connector 仅对用户消息开头的完整 `/dshc-expert-<name>-<12hex>` 指令生成本机显示投影；`MobileMessage.text` 始终保留原始指令和正文，Session Log、模型输入、发送准入、精确修订守卫及幂等语义均不改变。`updated` 表示当前显示名对应较新修订，不声称恢复发送时的名称或版本；`unavailable` 不携带名称并回退原文。

旧 Server 会在 DTO 归一化时丢弃该可选字段，旧 App 会忽略它，二者都回退现有原文展示。新 Server 会剔除 command 与原文不一致、状态或显示名非法的投影，而不让整个 transcript 失败；App 不得从指令名推断或猜测专家名称。移动端专家选择能力只通过本机专家目录接口获取 name/revision，由 Connector 在发送时生成精确指令，不能从历史指令反推或靠拼接指令文本实现。

## 移动端本机专家选择 v1

移动端只选择桌面 `$DSH_HOME/dsh-connect/generated-experts` 中已完整保存的 AI 创建专家，不恢复已退役的 `ExpertRef`/`expertSelection` 路径：

```text
GET  /v1/mobile/devices/{deviceId}/generated-experts?workspaceId=...
POST /v1/mobile/sessions/{sessionId}/prompt   # 可选 expert:{name,revision}
```

- 目录接口要求目标设备和工作区的 `read` 权限；Server 通过只读命令 `expert.generated.list` 转达，Connector 再次校验自己的 grant 后只返回 `name/displayName/description/profession/revision/command` 与不可用条数，不返回角色正文或桌面路径。Server 不缓存、不写入数据库；旧 `/v1/mobile/devices/{deviceId}/experts` 保持退役。
- 发送专家消息要求 `prompt` 权限、`mode=queue`，并把 `expert` 放入 `session.generated-expert.prompt` command params 与请求哈希。手机和 Server 都不拼接 `/dshc-expert-*` 指令；Connector 在同一会话串行域内复核真实会话→工作区归属、精确 revision 与 Skill 可解析性，再自行构造指令并走原有附件/prompt 准入。Host `agent/pre-step` 守卫仍是最终防线。
- 专家修订变化或不可用返回 `expert_changed`/`expert_unavailable`（409，不降级为普通助手）；旧 Connector 不支持新命令返回 `method_not_supported`。结果不确定的重试必须保留原 requestId 与完全相同的专家选择；确定未发送的预检失败可以由客户端改正后用新 requestId 重试。
- `MobileTranscriptResponse.expertRejected` 是可选、临时的最新模型边界拒绝原因 `{reason,at}`，由 Connector 按会话内存状态提供，Server 校验后中继且不持久化；它不属于 Session Log。手机端可本地关闭提示，下一条成功专家消息或 Connector 重启后该状态消失。

## 手机用户登录 v1

手机登录与桌面 Connector 配对完全独立，流程为：

```text
POST /v1/mobile/auth/login {email,password,deviceName,platform,appVersion}
→ Server 校验 active 用户的邮箱与 bcrypt 密码
→ 返回 mobileDeviceId、user、accessToken、refreshToken
→ POST /v1/mobile/auth/refresh 轮换两枚令牌
→ GET /v1/mobile/me / POST /v1/mobile/auth/logout
```

- 密码只用于当次认证，不写数据库、SecureStore、日志或审计；App 只保存移动 Token。
- 未知邮箱与错误密码统一返回 `unauthorized`；连续失败按来源 IP + 规范化邮箱限流。
- Access Token 与 Refresh Token 均只保存 hash；刷新时两者同时轮换，旧凭证立即失效。
- 手机设备身份只负责凭据生命周期、单设备吊销、事件流和审计；不再产生或限制桌面权限差异。
- 管理员可列出并吊销登录设备，但不会删除 DSH 会话。

## 手机访问授权 v1

手机登录本身不产生桌面权限。所有者派生访问与共享策略先取并集，再受桌面授权和本人显示偏好约束：

```text
(设备 ownerUserId=当前用户时的当前桌面授权
 ∪ 该用户所有 enabled 访问策略的并集)
∩ 桌面 Connector 当前开放的 Workspaces
∩ 桌面 Connector 当前开放的 Scopes
∩ 当前用户的 mobile workspace visibility（默认 true）
```

同一用户的所有手机得到相同权限；无策略且非设备所有者默认拒绝。桌面收窄立即生效，扩大时所有者跟随桌面明确扩大，共享策略不自动扩大。主要接口为：

```text
GET  /v1/mobile/devices            → 本人 owned 桌面安全摘要；不受 visibility 影响，含可见/总空间计数
GET  /v1/mobile/access             → 用户有效桌面、工作区和动作
GET  /v1/mobile/workspaces         → 用户有效工作区目录
GET  /v1/mobile/sessions           → 仅有效 read 工作区内的会话
POST /v1/mobile/sessions           → 需要 prompt scope，持久 requestId 幂等创建
GET  /v1/mobile/sessions/{id}/messages → 稳定 transcript
GET  /v1/mobile/sessions/{id}/sync → 需要 read scope，快照或连续增量投影同步（见下节）
GET  /v1/mobile/workspaces/{id}/model  → 需要 read scope，新建会话草稿目录
GET  /v1/mobile/sessions/{id}/model    → 需要 read scope，目录 + 当前会话模型
GET  /v1/mobile/sessions/{id}/preset   → 需要 read scope，当前预设或明确 unknown
POST /v1/mobile/sessions/{id}/model    → 需要 prompt scope，只改会话模型
POST   /v1/mobile/sessions/{id}/prompt   → 需要 prompt scope
GET    /v1/mobile/sessions/{id}/feedback → 需要 prompt scope
PUT    /v1/mobile/sessions/{id}/messages/{messageId}/feedback → 需要 prompt scope，进程内防重 + Host CAS
DELETE /v1/mobile/sessions/{id}/messages/{messageId}/feedback → 需要 prompt scope，进程内防重 + Host absent 语义
POST   /v1/mobile/sessions/{id}/cancel   → 需要 cancel scope
```

约束：

- 不再存在手机申请、桌面逐手机 allow/deny 或 `mobileDeviceId` grant。
- 用户策略或 visibility 变更会关闭该用户相关手机事件流；Connector 收窄桌面范围会关闭该桌面事件流。隐藏空间不会取消已接受 Turn，也不会伪造审批决定。
- 每次创建、历史、模型、prompt、cancel、审批和附件操作都由 Server 校验用户有效权限，再由 Connector 校验桌面授权及会话真实归属，双重 fail-closed；新建会话草稿模型目录没有 Session，只在 Connector 侧校验 workspace read grant。
- 单个手机可访问策略内的多个桌面；会话列表按桌面聚合，离线桌面只产生 warning，不阻塞其他桌面。

**边界：** `/v1/devices`、`/v1/sessions`、`/v1/events/ws` 等调试 API 仍只接受 bootstrap token。移动 Access Token 只能访问上述 `/v1/mobile/*` 接口，且受所有者/策略授权与 visibility 约束；移动端通过 `/v1/mobile/events/ws` 订阅 `assistant.stream` 增量（Connector 已归一化为 `start/delta/end`），HTTP transcript 仍作为断线恢复和最终消息的兜底。原生 App 使用 `Authorization` 头；浏览器不能在 WebSocket 握手中设置自定义头，因此该路径额外接受短时 `accessToken` 查询参数，生产必须使用 WSS 并避免记录完整 URL。

## 会话列表筛选与目录事件 v1

- `GET /v1/mobile/sessions` 新增可选 `status=running|idle` 与 `query` 文本筛选（标题、工作区名、桌面名，大小写不敏感，最多 256 字符）。响应中的 `total/running` 是应用筛选后、分页前的计数；`limit/cursor` 语义与旧版不传参数的全量聚合保持兼容。
- `GET /v1/mobile/session-catalog/ws` 仅转发目录级 `session.summary`：由带 Connector 校验 `workspaceId` 元数据的原 `session.event` 派生到设备与工作区隔离的 `__catalog__:<workspaceId>` 目录桶，`data` 只保留允许的消息类型提示，不含正文、工具参数或真实 sessionId，且只发送给握手工作区匹配的订阅；缺少元数据时 fail closed。它不执行 Host `session.follow/unfollow`，也不创建伪 DSH Session，复用移动 token 鉴权、workspace read、visibility/RevocationRegistry、慢消费者、心跳与关停语义，目录断开不影响既有 `assistant.stream`。目录事件是 best-effort 提示，未 follow 的会话不保证产生事件，客户端仍须保留定时和手动刷新。

## 移动端会话增量同步 v1（session.sync）

`GET /v1/mobile/sessions/{sessionId}/sync` 与只读命令 `session.sync` 是 additive 的 v1 契约，用于替代旧 App“每次全量拉 transcript”的恢复方式；既有 `/messages` 与 `session.transcript` 的请求/响应和语义完全不变，也不改变 WebSocket `follow` 与 `assistant.stream` 语义。

```text
Mobile REST:        GET /v1/mobile/sessions/{sessionId}/sync?deviceId=...&workspaceId=...&afterSeq=...&limit=...
Connector command:  session.sync   params = SessionSyncParams   result = SessionSyncResult（仅投影；REST 身份字段由 Server 补充）
Legacy unchanged:   GET /v1/mobile/sessions/{sessionId}/messages (session.transcript) + /v1/mobile/events/ws
```

### 权限、参数与错误

- **权限与 `/messages` 一致（`read` scope）**：仅接受移动 Access Token（`mobileBearer`）。Server 在 RPC 前后重验当前用户对 `(deviceId, workspaceId)` 的有效 `read` 权限与 visibility（同 `session.list/transcript`），通过后把 `session.sync` 发往 `deviceId` 对应的在线桌面连接；Connector 再校验桌面 `read` grant 与真实 `session → workspace` 归属（`authorizeSession(sessionId, 'read', workspaceId)`），双侧 fail-closed。Server 只中继，不读取 DSH 文件，也不持久化消息正文。
- **参数约束**：REST query 含必填 `deviceId`、`workspaceId` 与可选 `afterSeq`、`limit`。Command `SessionSyncParams` 仅含 `sessionId`（必填）、`workspaceId`（必填）、`afterSeq?`、`limit?`（`additionalProperties: false`；`deviceId` 不放进 params，由 Server 按目标连接路由并在响应中校验/覆盖身份字段）。`afterSeq` 为可选非负安全整数 `0..9007199254740991`（排他的持久日志锚点，省略表示首次/冷启动）；`limit` 可选 `1..200`，默认 `100`。未知字段、负数/非安全整数 `afterSeq` 或越界 `limit` 返回 400 `invalid_request`。
- **异常未来游标校正**：若客户端 `afterSeq` 已大于 Connector 当前观测到的日志末尾，Connector 返回空 `delta`、`hasMore=false` 和真实日志末尾 `throughSeq`（可以小于请求的 `afterSeq`），不伪造未来事件。客户端必须保存该权威水位以修复损坏游标；带消息或仍有后续页面时，水位倒退仍属于协议错误。
- **只读非持久幂等**：`session.sync` 与 `session.transcript` 一样不走持久幂等表，不记录幂等重放；超时/离线按普通只读命令失败处理。
- **HTTP 错误码与 `/messages` 一致**：`400`（非法参数）、`401`（未登录/凭证失效）、`403`（无有效 `read` 权限或撤权）、`503`（`device_offline`，Connector 不在线）、`504`（命令超时）、`500`（`internal_error`）。此外，旧 Connector 不支持 `session.sync` 时会返回 `method_not_found`，由 Server 归一化为 `method_not_supported`（按现行 `command_error_response` 映射为 HTTP 502，body 为 `ErrorResponse`）。

### 响应 DTO（`MobileSessionSyncResponse`）与坐标不变量

`MobileSessionSyncResponse`（`commands.schema.json` 的 `SessionSyncResult` 仅含下列投影字段，不含路由身份）字段：

- 标识：`sessionId`、`deviceId`、`workspaceId`（均为非空字符串，仅存在于 Mobile REST 响应，由 Server 按已授权路由补充，Connector 不返回这些字段）。
- `mode`：`'snapshot' | 'delta'`（共享 TS 类型 `MobileSessionSyncMode`）。
- `messages: MobileMessage[]`：**完整消息投影 upsert**，按持久事件 `seq` 升序排列；客户端按 **`(sessionId, seq)` upsert**（相同 `seq` 覆盖/更新本地项，绝不盲目 append）。`id`/`idPersistent` 规则不变：合成 `message-{seq}` fallback 不带 `idPersistent=true`，仍不可作为消息反馈目标。
- `seq` 可以不连续：非投影事件（如 `turn/start`、工具调用或运行时上下文事件等）同样消耗 DSH log `seq`，所以 `messages[].seq` 存在空洞是正常的，**不能**把消息 `seq` 间隔当作漏页去补拉。
- `throughSeq`（必填整数，`minimum: 0`）：本响应已覆盖的 DSH Session Log 高水位（含该序号），**不是** `max(messages[].seq)`。**即使 `messages` 为空，也可能（且应当）推进 `throughSeq`**；客户端的增量游标必须保存 `throughSeq` 并作为下一次 `afterSeq`，不能用最后一条消息的 `seq` 代替。
- `assistant.stream` 坐标不可混入：`seq`、`afterSeq`、`throughSeq`、`turnEndSeq` 只允许持久 Session Log 事件坐标；`assistant.stream` 临时帧序号、chunk offset 或临时流游标绝不能写入这些字段。
- `snapshot` 与 `delta`：
  - `mode=snapshot` 用于**首次打开、冷启动、缓存重建，或无法保证从请求 `afterSeq` 连续覆盖**的情况。快照给出截至 `throughSeq` 的基准投影窗口（以及 `historyHasMore`/`historyCursor`）；客户端以该窗口对齐本地投影并把前向同步锚点重置为 `throughSeq`，不假设旧 `(afterSeq, throughSeq]` 区间已被逐条连续覆盖。即使请求带了 `afterSeq` 但响应回退为 `snapshot`，也按此基准语义对齐，而不是当作增量盲目叠加。
  - `mode=delta` 只在 Connector 能证明持久日志区间 **`(afterSeq, throughSeq]` 连续覆盖**时返回（`throughSeq` 可以小于会话当前最新 log 末尾，此时 `hasMore=true` 表示后面还有更新页面）。客户端直接按 `sessionId+seq` upsert 并把游标推进到 `throughSeq`（空 `messages` 同样推进）。
- `projectionVersion`（必填整数，`minimum: 1`）：投影映射/算法版本。**当响应的 `projectionVersion` 与本地缓存的值不一致时，客户端必须清空该会话的缓存消息与同步游标/状态，再从快照重建**，严禁混用不同版本的投影结果。连续拉取多页期间若发现 `projectionVersion` 变化，也必须立即停止本轮追页、清缓存并重新 snapshot。
- `active`（必填 boolean）、`turnEndSeq?`（非负整数）、`truncated?`（boolean）、`expertRejected?`（复用 `MobileExpertRejection`）：与 transcript 对应的会话运行/turn 状态、窗口内最新 `turn/end` 持久序号、截断标记和临时专家拒绝原因。客户端用 `active` + `turnEndSeq` 对照 pending 用户消息判断轮次完成，不把历史 `turn/end` 当成当前轮完成；`expertRejected` 仍是 Connector 内存临时状态，不属于 Session Log。
- 前向分页与历史分页严格分离：
  - `hasMore`（必填 boolean）**只表示是否还有更新方向的 delta 页面需要继续拉**：`hasMore=true` 时客户端立即用相同 `deviceId/workspaceId/limit` 和 **`afterSeq=上一页 throughSeq`** 继续请求 `/sync`，直到 `hasMore=false`。
  - `historyCursor?`（string）与 `historyHasMore?`（boolean）**只用于向回加载旧消息**：`historyHasMore=true` 时把 `historyCursor` 作为既有 `GET /v1/mobile/sessions/{sessionId}/messages` 的 `cursor` 拉取更早消息（该历史请求的响应仍是 `MobileTranscriptResponse`，其 `hasMore/nextCursor` 含义不变）。绝不把 `historyCursor` 当作 `afterSeq`，也绝不把 `hasMore=false` 理解为“没有更早历史”。

### Connector 实现边界（不虚构 Host `afterSeq`）

- 当前 DSH Host 的事件分页（`sessionController.events`，`SessionPageRequest`）只有 `throughSeq`（含端点的日志截断上界，省略为观测到的日志末尾）、`beforeSeq`（排他游标）、`maxMessages` 与 `turnWindow`，**没有 `afterSeq` 参数**。Connector **不得**向 Host 传入虚构的 `afterSeq`。
- Connector **可使用现有 `events` 分页**组装同步结果：例如先固定一个已观测的上界 `throughSeq`（避免翻页过程中目标移动导致区间漂移），再用 `beforeSeq` 沿持久事件向回分页，直到在有界页数/预算内能够证明已覆盖请求的排他 `afterSeq`，再映射为 `MobileMessage` 投影并附带 `active`/`turnEndSeq` 等状态。所有连续性判断只基于持久事件坐标，绝不混入 `assistant.stream`。
- 只有在可验证预算内完整检查并证明 `(afterSeq, response.throughSeq]` 连续覆盖时才返回 `delta`；当 `afterSeq` 省略、区间超出可验证预算、窗口/`turnWindow` 截断导致无法证明区间完整、游标过旧或投影重建时，**必须返回 `snapshot`**，并给出与快照窗口匹配的 `historyHasMore`/`historyCursor`。宁可回退 `snapshot` 也不能把未验证区间标成 `delta`。

### 跨端同步步骤（新 App + 新 Server + 新 Connector）

1. **首次/冷启动**：不带 `afterSeq` 调 `GET /sync`（`limit` 可省略取默认 100）。收到 `mode=snapshot` 后按 `sessionId+seq` upsert 写入本地缓存，保存 `throughSeq` 为本地同步游标并记录 `projectionVersion`；若用户上翻需要更早消息且 `historyHasMore=true`，用 `historyCursor` 调 `/messages` 向回分页。
2. **实时流并行展示**：照旧通过 `/v1/mobile/events/ws` 订阅 `assistant.stream` 获得低延迟打字机效果；流式增量只作临时展示，不写进 `seq/afterSeq/throughSeq`。收到持久事件提示、turn 结束或重连信号时触发增量追平，用持久 `seq` 投影收敛并替换对应临时流气泡。
3. **增量追平**：携带 `afterSeq=<本地 throughSeq>` 调 `/sync`。当 `mode=delta` 且 `projectionVersion` 与本地一致时，按 `(sessionId, seq)` upsert `messages` 并把本地游标更新为 `throughSeq`（`messages` 为空也更新）；若 `hasMore=true`，立即以新的 `throughSeq` 为 `afterSeq` 继续拉下一页直到 `hasMore=false`。
4. **快照回退与版本变化**：若 `mode=snapshot`（服务端无法保证从 `afterSeq` 连续），按快照基准窗口对齐本地投影并把游标设为响应 `throughSeq`，同时刷新 `historyHasMore/historyCursor`；若 `projectionVersion` 与缓存不同，先**清空该会话缓存与同步游标**，再从快照重建。之后按响应 `hasMore` 继续前向追平。

### 旧 App / 旧 Server / 旧 Connector 回退路径

- **旧 App + 新 Server/Connector**：旧 App 从不调用 `/sync`，继续使用 `/messages`（`session.transcript`）与 `/v1/mobile/events/ws`。这两个既有接口的参数、`limit` 上限（`/messages` 默认 30、最大 100）、`MobileTranscriptResponse` 字段和事件流语义均未修改。
- **新 App + 旧 Server**：旧 Server 未挂载 `/sync` 路由，返回 HTTP `404`（或无法识别 `session.sync` 命令）。新 App 识别到 404（或路由不支持）后，在当前会话回退到既有 `/messages` 分页 + `/v1/mobile/events/ws`（opening snapshot、`(sessionId,seq)` 去重、按 page 修复空洞）同步路径，并避免高频重试 `/sync`。
- **新 App + 新 Server + 旧 Connector**：旧 Connector 拒绝未知的 `session.sync` 方法（`method_not_found`），Server 归一化为 `method_not_supported`（HTTP `502`，`error.code="method_not_supported"`）。新 App 捕获到 `method_not_supported` 后同样回退到 `/messages` + `/v1/mobile/events/ws` 路径，历史翻页继续使用 `/messages` 的 `cursor`/`nextCursor`；不得因此改用盲目重发 prompt 或把它当作权限拒绝（403）处理。
- 回退仅切换消息读取通道；prompt、审批、反馈、队列、模型选择等既有接口与权限语义均不受影响。

### 轮次生命周期元数据与超长正文无损补拉（P1 增量）

- `MobileTranscriptResponse.turns?` 与 `MobileSessionSyncResponse.turns?`（command `session.sync` 结果同字段）：可选 `MobileTurnInfo[]`，记录窗口内观测到的 `turn/start`、`turn/end` 生命周期事实（`turn` 序号、`startSeq`/`startTime`、`endSeq`/`endTime`、`reason`（`turn/end` 的 `reason.kind` 字符串）、`durationMs`、失败时 <=200 字符的单行 `errorMessage`）。它与 `messages` 分离下发，避免 `delta` 按 `message.seq > afterSeq` 过滤时丢失后到的 `turn/end` 状态，也避免伪造消息 `seq` 或重复行。客户端按 `turn` 合并：`endSeq` 存在即表示已关闭，**旧的未关闭事实不得覆盖已关闭事实**，同级事实取 `endSeq`/`startSeq` 更高者。
- `MobileMessage.step?`（正整数）取自 Host `event.data.step`；`MobileMessage.partialText?`/`fullTextBytes?` 表示该条 `text` 只是超过内联阈值（32 KiB UTF-8）的大段正文预览（默认前 12 KiB），全文可通过下列接口无损拉取。页级 `truncated` 仍只表示正文字符被页字节硬预算裁短，普通分页和 `partialText` 预览均不置 `truncated`。
- 只读非持久命令 `session.message.fetch`（`SessionMessageFetchParams`：`sessionId`、`workspaceId`、`seq` 必填，`offsetBytes?` 默认 `0`，`limitBytes?` 默认 `32768`、范围 `1024..49152`，`additionalProperties: false`）与 REST `GET /v1/mobile/sessions/{sessionId}/message-content`（query 另含 `deviceId`、`workspaceId`，严格拒绝未知参数）返回 `MobileMessageContentResponse`（`sessionId`、`seq`、`offsetBytes`、`nextOffsetBytes`、`fullBytes`、`done`、`text`）。`nextOffsetBytes - offsetBytes` 恒等于 `text` 的 UTF-8 字节数，两个偏移均对齐 UTF-8 字符边界；`done=true` 当且仅当 `nextOffsetBytes === fullBytes`。单条全文 UTF-8 上限为 8 MiB（超过返回 `payload_too_large`）。
- Server 对 `/message-content` 在 RPC 前后重验 `read` 权限并校验返回分片的偏移连续性、字节长度与 `done` 一致性，失败关闭返回 500；`permission_denied`/`workspace_forbidden`/`workspace_mismatch` 归一化为 403 `forbidden`，`session-not-found`/消息非 transcript 事件归一化为 404 `not_found`，旧 Connector 的 `method_not_found` 归一化为 `method_not_supported`（HTTP 502，客户端保留预览并可重试，不伪造全文）。

## Web 个人自助与空间显示 v1

`/v1/me/*` 复用 Web Admin session 认证，任何 active 角色只能操作本人资源；Mobile token 不能调用，bootstrap token 不作为个人账号。接口为：

```text
GET/POST /v1/me/pairing-codes
GET      /v1/me/desktop-devices
PATCH    /v1/me/desktop-devices/{deviceId}                         # 仅 {deviceName}
POST     /v1/me/desktop-devices/{deviceId}/revoke
PUT      /v1/me/desktop-devices/{deviceId}/workspaces/{workspaceId}/mobile-visibility
GET      /v1/me/mobile-devices
POST     /v1/me/mobile-devices/{mobileDeviceId}/revoke
```

自助码的 `createdByUserId/ownerUserId` 都由 Server 从当前账号派生；消费事务将 code 的 owner 写入 Device，Connector 不能自报归属。Admin/bootstrap 旧码和历史设备保持未归属，原策略行为不变。自助列表不包含旧码或他人码；重命名/吊销仅 owner，Store 写操作带 owner/user 条件，非本人返回 404。

visibility body 严格为 `{visible:boolean}`，按 `userId+deviceId+workspaceId` 独立持久化，默认 true，不写入 Device.workspaces JSON。共享用户在当前 owner/policy + Connector 权限有效时也可设置自己的偏好；显示 true 本身不产生权限。隐藏会统一过滤 access/workspaces/sessions/transcript/prompt/cancel/model/attachment/events/interaction，并影响 `interaction.audience`，但不影响其他账号或 DSH 本地会话。设备禁用/删除所属账号时，Server 吊销并断开其 owned desktops，删除账号同时清理 visibility 行。

运行中发送沿用 `session.prompt(mode=queue)`。手机读取当前会话的 `session.queue.list`，将同一 itemId 的分页文本片段按 UTF-16 offset 拼接；Host 提供 `rpcId` 时，队列项还携带可选 `requestId`，供手机正向确认本次 prompt 确实仍在排队。查不到 requestId 不能单独证明立即执行，可能已经消费或旧服务未提供该字段。遇到队列游标冲突时重新读取第一页；冷会话 `queue:null` 表示尚无 live 快照，返回 `conflict` 提示先在桌面打开会话，而不是伪造空队列。删除和插话通过 `session.queue.update` 在 Host 上按 itemId 修改，要求 prompt 授权，requestId 重放返回首次结果；结果不确定时复用同一 itemId+action 的 requestId，明确冲突后可使用新 requestId。桌面已消费该项或已无法插话时返回 conflict。Server 不持久化队列正文。

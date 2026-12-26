# Rust Server 实施待办

> 更新时间：2026-12-26
> 基线提交：`81ba58a feat(server-rs): 完善移动会话与 Connector 控制链路`
> 目标：在保持 Go Server 为生产实现的前提下，逐项补齐 Rust Server 的 Go/v1 兼容能力；未完成差分、故障和真实链路验收前，不宣称可生产替换。
>
> 使用方式：按顺序实施。完成一项后勾选，并记录对应提交和实际执行的验证；跳过或未执行的测试不得写成通过。

## 已完成

- [x] **Connector 反向 RPC：`pair.updateGrants` 与 `interaction.audience`**
  - 有界 `request/result/error` 回包、严格 DTO、每连接 16 并发与 15 秒超时。
  - grants 更新使用共享撤权 gate、PG 行锁事务和断连取消；提交后关闭相关 follow/语音操作。
  - audience 复用 owner/enabled policy、桌面 grants、active user 和 visibility 公式，不依赖手机轮询。
  - 验证：真实 PostgreSQL 18、PG/WS 集成测试、Go/Rust 双二进制差分、Go 回滚、共享 golden、完整 `make check-server-rs`。
  - 证据：`crates/infrastructure/tests/connector_control.rs`、`crates/infrastructure/tests/go_differential.rs`。

## 下一阶段：Bootstrap 与 Admin Bootstrap 鉴权

- [x] 实现 Bootstrap 会话接口：
  - [x] `GET /v1/sessions`
  - [x] `POST /v1/sessions`
  - [x] `GET /v1/sessions/{sessionId}/page`
  - [x] `POST /v1/sessions/{sessionId}/prompt`
  - [x] `POST /v1/sessions/{sessionId}/cancel`
- [x] 实现 `GET /v1/events/ws`：bootstrap Bearer、`compact=false`、debug 事件语义、cursor 与精确 unfollow。
- [x] `/v1/admin/*` 按契约接受 Bootstrap Bearer，并映射为 synthetic owner；保持 `/v1/me/*` 不接受 Bootstrap 管理个人资源的边界。
- [x] 明确 `/v1/debug/sessions*` 私有接口的去留：当前保留为额外只读调试入口，不把它当作 `/v1/sessions*` 的兼容替代。
- [x] 用 Rust 二进制运行现有跨组件 E2E，记录并修复 `/v1/sessions` 之后的下一个真实阻断。
  - 2026-12-26 实际运行已越过 Bootstrap 会话和 debug follow 段，下一阻断为 `POST /v1/admin/users` 返回 405，进入下方“用户与角色”阶段。

**完成门槛（已达到）**：上述接口具备 Go/Rust 差分；完整 E2E 不再停在 Bootstrap 会话段，后续阻断已单独记录。

## 用户、Mobile 与 Admin 功能

### 用户与角色

- [x] `POST /v1/admin/users`：创建用户，校验角色边界和密码规则。
- [x] `PATCH /v1/admin/users/{userId}`：资料、角色、状态和密码管理，保护最后活跃 Owner。
- [x] `DELETE /v1/admin/users/{userId}`：仅 Owner，完成 session、手机、桌面、配对码和 visibility 的级联吊销/清理。
- [x] 允许 active member 登录 Web session，用于个人 `/v1/me/*`，不因此获得全局 Admin 权限。
  - 验证：PG Store 7 用例、HTTP 全生命周期、并发 Owner 移除、`pair.start`×禁用竞争、Go/Rust member 创建与登录差分及完整 `make check-server-rs`。
  - 跨组件 E2E 已完成用户创建和 member 登录，随后停在明确不实现的旧 Expert 接口；未恢复退役功能。

### Mobile 现役接口

- [x] `GET /v1/mobile/workspaces`。
- [x] `POST /v1/mobile/sessions/{sessionId}/cancel`，使用独立 `cancel` scope 和共享提交 fence。
- [x] `GET /v1/mobile/sessions/{sessionId}/preset`，实现 `session.preset.get`，不创建或激活 Agent。
- [x] 消息反馈：
  - [x] `GET /v1/mobile/sessions/{sessionId}/feedback`
  - [x] `PUT /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback`
  - [x] `DELETE /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback`
  - [x] 覆盖 Host CAS、ifVersion、结果不确定重试和 `method_not_supported`，不在 Server 持久化反馈结果。
- [x] `GET /v1/mobile/attachments/{attachmentId}/preview`：PDF 直出、独立 Worker 转换、缓存、202/304/409/415/503 语义。
  - 验证：controls 5 项、feedback 5 项、preview 15 项，及 Go/Rust 工作区、cancel、preset、反馈与 PDF preview 差分；Office 转换以 mock Worker 验证，未宣称真实 LibreOffice 视觉/版式验收。
- [x] 独立 Rust `crates/preview-worker`：复用 Go Worker env 与内部 HTTP 契约，默认 Makefile/Docker 镜像切换为 Rust，保留 Go 源码作差分对照。
  - 验证：Worker 单元测试与真实 Go/Rust 二进制 28 场景差分；本地 `linux/amd64` Docker + 真实 LibreOffice DOC→PDF smoke 通过，CI/发布流程继续强制执行该 smoke；未以假 `soffice` 差分替代复杂版式或视觉验收。
- [ ] `GET /v1/mobile/interactions` 支持 `deviceId/sessionId` 过滤及非法参数 400。

### Admin 管理面

- [x] `GET /v1/admin/interactions`：返回当前 pending 的安全管理投影。
- [x] `GET /v1/admin/settings`：返回真实运行配置与数据库状态。
- [x] `GET /v1/admin/users/{userId}/access-preview`：复用有效权限公式，不能绕过 visibility 或桌面 grants。
- [x] 完成 `/v1/admin/overview` 的真实数据：`tz`、`recentActivity` 上限、active sessions、今日 prompt、7 日趋势、最近会话、pending 和 warnings，移除固定 0/空数组。
- [x] 实现历史 Expert Release 只读接口（不属于本次排除的 5 个退役写/目录接口）：
  - [x] `GET /v1/admin/experts/submissions`
  - [x] `GET /v1/admin/experts/submissions/{releaseId}`
  - 验证：Overview 2 项、Admin pending/audit 2 项、access/Release 2 项、settings 1 项真实 PG/WS 测试，以及 Go/Rust settings、access-preview、Release、Overview 差分；退役写接口未注册。

### 已挂接口的兼容修正

- [ ] 附件下载支持 `If-None-Match → 304` 和所需条件/Range 语义。
- [ ] ready 行磁盘字节丢失时转为可重试的 expired/unavailable 状态，避免无法重新抓取。
- [ ] 成功读取 blob 后刷新 `last_used_at`；统一上传文件名解码、MIME 探测和错误状态。
- [ ] transcript 按契约清洗非法 Expert 展示元数据。
- [ ] Mobile event WS 对齐 `timeoutMs` 和升级前 JSON 错误响应。

## 个人中心与邀请

### 个人 `/v1/me/*`

- [ ] `GET/POST /v1/me/pairing-codes`：按创建人隔离，写入 `created_by_user_id/owner_user_id` 并返回 ownerAccount。
- [ ] `GET /v1/me/desktop-devices`、`PATCH /v1/me/desktop-devices/{deviceId}`、`POST /v1/me/desktop-devices/{deviceId}/revoke`。
- [ ] `PUT /v1/me/desktop-devices/{deviceId}/workspaces/{workspaceId}/mobile-visibility`：本人可见性、写后撤权和语音清理。
- [ ] `GET /v1/me/mobile-devices`、`POST /v1/me/mobile-devices/{mobileDeviceId}/revoke`：严格按 user_id 隔离。

### 邀请与激活

- [ ] `GET/POST /v1/admin/invitations`、`POST /v1/admin/invitations/{invitationId}/revoke`。
- [ ] `POST /v1/invitations/validate`。
- [ ] `POST /v1/invitations/email-verifications`。
- [ ] `POST /v1/invitations/email-verifications/{verificationId}/confirm`。
- [ ] `POST /v1/invitations/activate`。
- [ ] 实现邀请码/验证码 hash、限流、重发间隔、SMTP、固定 member 角色和激活持久幂等回放。

## 审计与 CLI

### 领域审计

- [ ] 用真实 actor/action/requestId/deviceId/sessionId/errorCode 替代通用 `http.*` 占位审计。
- [ ] 补齐登录失败、refresh/logout、session create/prompt/model/queue/cancel、interaction decision、pairing、grants 更新、附件和 `mobile.speech.*`。
- [ ] 确保审计可按现有 action/deviceId 过滤；失败操作和撤权同样留痕，正文、token、音频、转写不得进入审计。
- [ ] 明确反向代理来源 IP 的可信配置，避免限流和审计全部落到代理地址。
- [ ] 补 `pair.grants.update` 审计（从第一阶段顺延到统一审计阶段）。

### `dsh-connect` CLI

- [ ] 定义版本化 API client、结构化错误、退出码和稳定 JSON 输出。
- [ ] 从环境或安全存储读取凭据，不增加明文 `--token`。
- [ ] 先实现只读命令，再实现带非交互确认和幂等语义的写命令。
- [ ] CLI 只调用 Server API，不直连 PostgreSQL、不读 DSH 文件、不执行任意 Shell。
- [ ] 增加真实进程、stdout/stderr、退出码和机器输出测试；补充构建与分发产物。

## 生产运行加固与验收

- [ ] 对齐独立 Worker 的连接层防护：header 读取 10 秒、keep-alive 空闲 60 秒、16 KiB 头部上限及 Go ServeMux 路径清洗；当前仅适用于隔离内网，不以业务差分替代这些传输层验收。
- [ ] 提供明确的 HTTPS/WSS 终止方案：原生 TLS 或受验证的反向代理；避免明文端口绑定所有网卡。
- [ ] 补齐 Admin CORS、HTTP 读/空闲超时、Header 上限和统一 JSON 404/405。
- [ ] 增加数据库 readiness，明确 `/healthz` 仅 liveness；完善关键业务、WS、错误和关停日志。
- [ ] 将必要的 token TTL、refresh 宽限、附件限额/TTL、preview、SMTP、PG 池等参数纳入严格 TOML 校验，清理无效环境变量说明。
- [ ] 校正关停阶段总预算与容器 `stop_grace_period`，覆盖 SIGINT/SIGTERM 和进程重启恢复测试。
- [ ] 设计并验证 durable `started/submitted/completed/outcome_unknown` 恢复协议；未解决前继续禁止宣称硬崩溃后的 exactly-once。
- [ ] CI 增加 Rust 完整 E2E、强制 PG/差分、Docker/Compose 构建冒烟；确认开发分支和变更路径会触发对应门禁。
- [ ] 清理 README、Connector README、验收报告中的骨架期描述，后续以本文件和最新验证记录为准。
- [ ] 在具备所需服务和模型凭据的隔离环境完成真实 DSH Host/Agent：配对、create/prompt/turn/end、follow 恢复、cancel、模型、附件、审批和语音。
- [ ] 完成真实 Mobile/鸿蒙连接验收、公网 HTTPS/WSS、长稳与故障演练，以及 Go 回滚后再决定生产切换边界。

## 每阶段验证要求

- [ ] 行为变化增加对应单元测试；涉及 PG 时运行真实 PostgreSQL 18 集成测试。
- [ ] 新增持久 requestHash、Mobile wire requestId、数值或 raw JSON 形状时，同步扩展 `protocol/fixtures/v1/server_compat.json` 和 Go/Rust golden。
- [ ] 对已实现兼容接口运行 Go/Rust 差分，并保留 Go 回滚演练。
- [ ] 执行 `make check-server-rs` 时设置有效 `DSH_CONNECT_TEST_DATABASE_URL` 和 `DSH_CONNECT_REQUIRE_PG=1`，不得把 no-PG 提前返回写成 PG 通过。
- [ ] 跨组件 E2E 使用 Rust 二进制实际执行；Host 仿真、脚本 Connector 和真实 DSH 验收分开记录。

## 当前不纳入 Go/v1 对齐范围

### 用户明确排除的 5 个退役 Expert 接口

- `POST /v1/admin/experts/submissions/{releaseId}/approve`
- `POST /v1/admin/experts/submissions/{releaseId}/reject`
- `POST /v1/admin/experts/versions/{releaseId}/withdraw`
- `GET /v1/mobile/devices/{deviceId}/experts`
- `POST /v1/mobile/sessions/{sessionId}/expert/prompt`

不实现上述接口的新业务、墓碑路由或历史 prompt 回放；Generated Expert 现有能力继续保留。

### 其他非当前对齐项

- 实时 interaction WS 推送：当前 Go/v1 使用 REST 轮询。
- 独立 Server 会话事件存储：恢复事实源仍是 DSH Session Log，由 Connector follow/page 提供恢复。
- 附件 HTTP DELETE、定时 GC/LRU：不是当前 Go/v1 已有完整能力；必要的容量治理另行设计。
- SQLite/MySQL 支持：Rust Server 明确只支持 PostgreSQL 18。

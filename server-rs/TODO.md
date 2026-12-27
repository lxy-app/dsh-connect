# Rust Server 实施待办

> 更新时间：2026-12-27
> 定位：`server-rs/` 是 DSH Connect 唯一的 Server 实现（包含主 Server、独立 Rust preview-worker 与 `dsh-connect` CLI），数据库仅支持 PostgreSQL 18。
> 目标：维护线上 v1 契约与现有 Rust 能力的质量，并完成真实 DSH Host/Agent、真实移动端/鸿蒙、公网 HTTPS/WSS、长稳等剩余验收。生产运行前必须完成本文「生产运行加固与验收」中的真实环境项目，不以单元测试、Host 仿真或进程内测试替代。
>
> 使用方式：完成一项后勾选，并记录对应提交和实际执行的验证；跳过或未执行的测试不得写成通过。下方“已完成”小节保留历史功能落地范围与历史运行记录，但验证说明与证据链接只指向当前仓库仍存在的 Rust 单元测试、PostgreSQL 18 集成测试、HTTP/WS 测试、真实进程测试与跨组件 E2E；早期跨实现比对测试文件已删除，不再引用，也不把其历史覆盖改挂到其他文件名下宣称本次可执行。本次文档清理未重新执行任何测试。

## 已完成

- [x] **Connector 反向 RPC：`pair.updateGrants` 与 `interaction.audience`**
  - 有界 `request/result/error` 回包、严格 DTO、每连接 16 并发与 15 秒超时。
  - grants 更新使用共享撤权 gate、PG 行锁事务和断连取消；提交后关闭相关 follow/语音操作。
  - audience 复用 owner/enabled policy、桌面 grants、active user 和 visibility 公式，不依赖手机轮询。
  - 验证与现存证据：`crates/infrastructure/tests/connector_control.rs`（真实 PG/WS 控制通道验证 `pair.updateGrants` 与 `interaction.audience` 的 `watching`/`ttlMs` 求值，含禁用用户、缺 approve scope 等分支）、`crates/infrastructure/tests/domain_audit.rs`（grants 更新成功与失败审计）、`crates/infrastructure/tests/personal_desktop_devices.rs`（visibility 撤权与订阅关闭）及共享 golden `protocol/fixtures/v1/server_compat.json`。分层测试入口为 `make check-server-rs`。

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

**完成门槛（已达到）**：上述接口具备 Rust PG/WS 集成测试覆盖（`crates/infrastructure/tests/bootstrap_sessions.rs`、`crates/infrastructure/tests/bootstrap_events.rs`），跨组件 E2E 不再停在 Bootstrap 会话段。

## 用户、Mobile 与 Admin 功能

### 用户与角色

- [x] `POST /v1/admin/users`：创建用户，校验角色边界和密码规则。
- [x] `PATCH /v1/admin/users/{userId}`：资料、角色、状态和密码管理，保护最后活跃 Owner。
- [x] `DELETE /v1/admin/users/{userId}`：仅 Owner，完成 session、手机、桌面、配对码和 visibility 的级联吊销/清理。
- [x] 允许 active member 登录 Web session，用于个人 `/v1/me/*`，不因此获得全局 Admin 权限。
  - 验证：现存 `crates/infrastructure/tests/admin_users_store.rs`（PG Store 7 个用例）、`crates/infrastructure/tests/admin_users_http.rs`（HTTP 用户生命周期与角色边界）、`crates/infrastructure/tests/pairing_disable_race.rs`（`pair.start` 与禁用竞争）及 `crates/infrastructure/tests/admin_access.rs`（access-preview 与角色访问边界）。
  - 跨组件 E2E（`connector/dsh-plugin/test/server-e2e.ts`）覆盖 `POST /v1/admin/users` 用户创建与管理链路；明确不实现的 5 个退役旧 Expert 接口不在现役 E2E 断言范围内。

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
  - 验证与现存证据：取消、工作区与 Preset 见 `crates/infrastructure/tests/mobile_session_controls.rs`（5 个测试函数）；消息反馈见 `crates/infrastructure/tests/mobile_feedback.rs`（5 个测试函数）；预览与附件下载见 `crates/infrastructure/tests/attachment_preview.rs`（19 个测试函数，覆盖 PDF 直出/ETag/304、Office 转换与缓存、并发合并、超时与错误映射等）。Office 转换在 Server 侧测试中以 mock Worker 验证，未替代真实 LibreOffice 视觉/版式验收。
- [x] 独立 Rust `crates/preview-worker`：独立的环境变量配置与内部 HTTP 接口（`/healthz`、`/convert`），Makefile 与 Docker 镜像均使用 Rust 二进制。
  - 验证与现存证据：Worker 单元测试（`crates/preview-worker/src/` 内单测，覆盖配置、鉴权、固定文件名、并发排队、超时与 PDF 校验）与真实二进制传输/信号测试 `crates/preview-worker/tests/transport.rs`；本地 `linux/amd64` Docker + 真实 LibreOffice DOC→PDF smoke 为历史运行记录，现存 smoke 入口为 `scripts/ci/preview-worker-smoke.sh`（接收 `IMAGE` 指定的镜像执行）。不以假 `soffice` 测试替代复杂版式或视觉验收。
- [x] `GET /v1/mobile/interactions` 支持 `deviceId/sessionId` 过滤及非法参数 400。
  - 验证与现存证据：解析单元测试（`crates/adapter/src/interactions.rs`）与真实 PostgreSQL 18 + Mobile HTTP + 认证 Connector WS 集成测试 `crates/infrastructure/tests/mobile_interactions.rs`（覆盖独立/组合过滤、空值/重复首值、128/129 字节边界、400、认证与禁用短路）。

### Admin 管理面

- [x] `GET /v1/admin/interactions`：返回当前 pending 的安全管理投影。
- [x] `GET /v1/admin/settings`：返回真实运行配置与数据库状态。
- [x] `GET /v1/admin/users/{userId}/access-preview`：复用有效权限公式，不能绕过 visibility 或桌面 grants。
- [x] 完成 `/v1/admin/overview` 的真实数据：`tz`、`recentActivity` 上限、active sessions、今日 prompt、7 日趋势、最近会话、pending 和 warnings，移除固定 0/空数组。
- [x] 实现历史 Expert Release 只读接口（不属于本次排除的 5 个退役写/目录接口）：
  - [x] `GET /v1/admin/experts/submissions`
  - [x] `GET /v1/admin/experts/submissions/{releaseId}`
  - 验证与现存证据：Overview 与趋势见 `crates/infrastructure/tests/admin_operations.rs`（2 个测试函数），Admin pending/audit 见 `crates/infrastructure/tests/admin.rs`，access-preview 与历史 Release 只读路径见 `crates/infrastructure/tests/admin_access.rs`，settings 与 `goVersion`（Rust 工具链值）断言见 `crates/infrastructure/tests/admin_settings.rs`。退役写接口不注册业务路由。

### 已挂接口的兼容修正

- [x] 附件下载支持 `If-None-Match → 304` 和所需条件/Range 语义。
  - 验证与现存证据：共享响应 helper 单元测试（`crates/adapter/src/attachment_http.rs` 内 3 个测试函数）覆盖 ETag 扫描、条件优先级、HEAD、单/多段 Range、206/416；下载响应集成断言见 `crates/infrastructure/tests/attachment_preview.rs` 与 `crates/adapter/src/attachments.rs` 测试模块。
- [x] ready 行磁盘字节丢失时转为可重试的 expired/unavailable 状态，避免无法重新抓取。
  - 验证与现存证据：`crates/infrastructure/tests/attachment_preview.rs` 覆盖首次返回 404（响应体 `{"state":"unavailable","errorCode":"attachment_expired"}`）、DB 行落为 `state='failed'`/`attachment_expired`、再次 GET 返回 `202` 并带 `Retry-After: 1` 与 `state=fetching` 派单、回传后恢复 `200 ready` 的完整序列。
- [x] 成功读取 blob 后刷新 `last_used_at`；统一上传文件名解码、MIME 探测和错误状态。
  - 验证与现存证据：文件名 `+`/percent 表单 URL 解码与路径边界单测、512 字节 MIME 魔数与受限扩展名回填单测（`crates/adapter/src/attachment_upload.rs` 内 2 个表驱动测试函数）；真实 PG 验证 touch 只改 `last_used_at`（`crates/infrastructure/src/attachments.rs` 内 `touch_blob_updates_only_last_used_at_for_indexed_blobs` 测试）；下载、PDF/Office 缓存与 touch 行为回归见 `crates/infrastructure/tests/attachment_preview.rs`。
- [x] transcript 按契约清洗非法 Expert 展示元数据。
  - 验证与现存证据：消息级 `expert` 展示字段有界清洗单测 `expert_display_is_optional_bounded_and_display_safe`（`crates/adapter/src/sessions.rs`）与 DTO 定义（`crates/protocol/src/transcript.rs`）；`/v1/mobile/sessions/{sessionId}/messages` 链路另由跨组件 E2E（`connector/dsh-plugin/test/server-e2e.ts`）执行。早期逐字段跨实现比对用例已删除，不在此改挂为独立单测结论。
- [x] Mobile event WS 对齐 `timeoutMs` 和升级前 JSON 错误响应。
  - 验证与现存证据：`crates/adapter/src/events.rs` 内单测覆盖 `timeoutMs` 十进制整数（含 `+` 号/前导零与缺省值）解析；`crates/infrastructure/tests/bootstrap_events.rs` 覆盖 `/v1/events/ws` 升级前鉴权与严格 query 错误返回 v1 JSON；Mobile follow 事件流 PG/WS 集成测试见 `crates/infrastructure/tests/event_stream.rs`（opening、过滤事件、撤权与精确 unfollow）。

## 个人中心与邀请

### 个人 `/v1/me/*`

- [x] `GET/POST /v1/me/pairing-codes`：按创建人隔离，写入 `created_by_user_id/owner_user_id` 并返回 ownerAccount。
  - 验证与现存证据：`crates/infrastructure/tests/personal_pairing.rs`（2 个测试函数，含 `personal_pairing_codes_are_isolated_and_drive_owner_scoped_pairing`）覆盖个人配对码创建人隔离与 owner 归属配对，跨组件 E2E（`connector/dsh-plugin/test/server-e2e.ts`）覆盖 `/v1/me/pairing-codes`；实现位于 `crates/adapter/src/personal.rs`。
- [x] `GET /v1/me/desktop-devices`、`PATCH /v1/me/desktop-devices/{deviceId}`、`POST /v1/me/desktop-devices/{deviceId}/revoke`。
  - 验证与现存证据：`crates/infrastructure/tests/personal_desktop_devices.rs`（`personal_desktop_devices_project_access_and_enforce_owner_writes`）覆盖 owned/shared 投影、访问计算与 owner 写权限隔离及吊销重连行为；个人权限计算逻辑见 `crates/app/src/admin_access.rs`。跨组件 E2E（`connector/dsh-plugin/test/server-e2e.ts`）覆盖个人桌面设备可见性设置路径。
- [x] `PUT /v1/me/desktop-devices/{deviceId}/workspaces/{workspaceId}/mobile-visibility`：本人可见性、写后撤权和语音清理。
  - 验证与现存证据：`crates/infrastructure/tests/personal_desktop_devices.rs` 包含 `mobile-visibility` 请求断言，跨组件 E2E（`connector/dsh-plugin/test/server-e2e.ts`）调用 `/v1/me/desktop-devices/{deviceId}/workspaces/ws-1/mobile-visibility` 验证可见性设置；写入复用 `PromptRevocationGate` 与 `RevocationRegistry` 通知（实现见 `crates/infrastructure/src/prompt.rs`）。
  - 证据：`crates/adapter/src/personal.rs`、`crates/infrastructure/src/prompt.rs`、`crates/infrastructure/tests/personal_desktop_devices.rs`。
- [x] `GET /v1/me/mobile-devices`、`POST /v1/me/mobile-devices/{mobileDeviceId}/revoke`：严格按 user_id 隔离。
  - 验证与现存证据：`crates/infrastructure/tests/personal_pairing.rs` 内 `personal_mobile_devices_are_listed_and_revoked_only_by_user` 覆盖个人手机设备列表与按用户隔离吊销；凭据清理与存储实现见 `crates/infrastructure/src/mobile_auth.rs`，领域审计过滤与秘密排除见 `crates/infrastructure/tests/domain_audit.rs`。

### 邀请与激活

- [x] `GET/POST /v1/admin/invitations`、`POST /v1/admin/invitations/{invitationId}/revoke`。
  - 验证与现存证据：`crates/infrastructure/tests/invitations.rs`（真实 PG18 6 个测试函数）覆盖 RBAC/Bootstrap、严格 JSON、TTL、内部备注字符数规则、hash-only 落库、200 条列表与可选字段省略、`redeemedBy` 投影、吊销行锁/404/409 与成功审计；输入校验单测见 `crates/app/src/invitation.rs`。
- [x] `POST /v1/invitations/validate`。
  - 验证与现存证据：`crates/infrastructure/tests/invitations.rs`（`invitation_validate_public_normalization_and_exact_statuses` 与 `invitation_validate_rate_limit_per_source_ip_and_success_reset`）覆盖规范化、公开无认证、400/409/413 精确错误与来源 IP 60s/5 次/300s/4096 有界限流及成功清除。
- [x] `POST /v1/invitations/email-verifications`。
  - 验证与现存证据：`crates/infrastructure/tests/invitation_email.rs`（5 个 PG18 测试函数）覆盖 disabled 优先级与 consume 限流、fake sender 持久化/重发/审计、真实 SMTP 失败 503 提交 DB 触发冷却；`crates/infrastructure/tests/invitation_smtp.rs`（3 个测试函数）覆盖 SMTP off/starttls/implicit、TLS 防降级与证书校验；HMAC 向量单测见 `crates/app/src/invitation.rs`。
- [x] `POST /v1/invitations/email-verifications/{verificationId}/confirm`。
  - 验证与现存证据：`crates/infrastructure/tests/invitation_email.rs` 的 `confirm_status_order_attempts_committed_lock_rotation_and_ip_limiter` 与端到端 SMTP 用例覆盖状态检查顺序、错码次数独立提交、5 次锁定、过期与 IP 限流、正确码轮换 `activationToken`。
- [x] `POST /v1/invitations/activate`。
  - 验证与现存证据：`crates/infrastructure/tests/invitation_activate.rs`（真实 PG18 7 个测试函数）覆盖严格七字段、displayName trim 后 1..128 Unicode 字符与 password 8..72 字节及条款布尔校验、`activate:<ip>` 失败计数与成功清除、首次 201/同参回放 200/异参 409 `invitation_activation_conflict`/跨 verification 复用 requestId、token 过期与状态检查顺序及不消费语义、并发首激 1×201+7×200 只建 1 用户与并发回放全 200、密码改/禁用/PG 触发器注入 session 故障后同参回放恢复；`HMAC-SHA256` `requestHash` golden 见 `crates/app/src/invitation.rs` 的 `activation_hmac_golden_and_full_replay_semantics`。
  - 代码位置：`crates/app/src/invitation.rs`、`crates/infrastructure/src/invitation.rs`、`crates/adapter/src/invitation.rs`、`crates/protocol/src/invitation.rs`。
- [x] 实现邀请码/验证码 hash、限流、重发间隔、SMTP、固定 member 角色和激活持久幂等回放。
  - 验证与现存证据：上述邀请机制由 `crates/infrastructure/tests/invitations.rs`（6 项）、`invitation_email.rs`（5 项）、`invitation_smtp.rs`（3 项）、`invitation_activate.rs`（7 项）四组真实 PG18/假 SMTP 集成测试及 `crates/app/src/invitation.rs` 单元测试覆盖（测试覆盖范围为源码现状，本次文档清理未重跑）。复验时必须显式设置 `DSH_CONNECT_REQUIRE_PG=1` 与 `DSH_CONNECT_TEST_DATABASE_URL` 执行 `make check-server-rs`，不得把未配置 URL 的跳过写成 PG 通过。

## 审计与 CLI

### 领域审计

- [x] 用真实 actor/action/requestId/deviceId/sessionId/errorCode 替代通用 `http.*` 占位审计。
  - 验证与现存证据：移除通用占位审计后，领域审计经 `AdminService::record_audit` best-effort 写 `AuditEntry`/`PgAdminStore`；`crates/infrastructure/tests/domain_audit.rs` 的 `audit_insert_failures_on_real_pg_are_best_effort_and_never_break_business` 在真实 PG18 触发器注入写失败下验证登录与 cancel 业务结果不受影响且恢复后审计恢复。
  - 证据：`crates/app/src/admin.rs`、`crates/infrastructure/tests/domain_audit.rs`。
- [x] 补齐登录失败、refresh/logout、session create/prompt/model/queue/cancel、interaction decision、pairing、grants 更新、附件和 `mobile.speech.*`。
  - 验证与现存证据：`crates/infrastructure/tests/domain_audit.rs`（8 个测试函数）在真实 PG18 上覆盖 `admin.login`（成功/失败）、`admin.logout`、`mobile.login`（成功/错密码/禁用/限流）、`mobile.token.refresh`、`mobile.logout`、`mobile.session.create/prompt/model.select/queue/cancel`、`mobile.interaction.decide`、`pair.start`/`pair.authorize`/`pairing_code.create`、`attachment.*` 与 `mobile.speech.*` 审计（具体场景以文件内测试函数断言为准）。
  - 证据：`crates/infrastructure/tests/domain_audit.rs`。
- [x] 确保审计可按现有 action/deviceId 过滤；失败操作和撤权同样留痕，正文、token、音频、转写不得进入审计。
  - 验证与现存证据：`domain_audit.rs` 覆盖 `GET /v1/admin/audit` 按 `action`/`deviceId`/`result` 过滤（空字符串参数视为未指定）、撤权与撤权后 `forbidden` 失败留痕、审计字段秘密排除断言（prompt 正文、access/refresh/admin/pairing/device token、密码、配对码、音频、转写等不进入审计）以及协议 `errorCode`（非 HTTP 状态码数字）。
- [x] 明确反向代理来源 IP 的可信配置，避免限流和审计全部落到代理地址。
  - 验证：严格 TOML `trusted_proxy_cidrs`（默认 `[]` 直连、完全不信任 XFF；非空仅当 socket 对端在可信 CIDR 内才从右向左走 XFF 可信链，非法 token/非 UTF-8 失败关闭回退直连 IP）；Mobile 登录与邀请各限流及全部 HTTP 审计 `sourceIp`/`admin_sessions.source_ip` 共用 `ClientIp`/`SourceIpResolver`；真实 PG18 测试覆盖默认拒绝伪造 XFF、不同 XFF 独立限流桶、防左端伪造绕过、多跳链与不可信对端伪造拒绝；`config.example.toml` 与 `README.md` 已同步。
  - 证据：`crates/domain/src/source_ip.rs`、`crates/adapter/src/source_ip.rs`、`crates/infrastructure/src/config.rs`。
- [x] 补 `pair.grants.update` 审计（从第一阶段顺延到统一审计阶段）。
  - 验证与现存证据：`actor=connector`、`deviceId` 为桌面 ID，成功写 `result=success`、失败（`invalid_request` 等）与超时写 `result=error` 审计；`crates/infrastructure/tests/domain_audit.rs` 的撤权与 grants 更新审计用例覆盖该路径（源码接入点 `crates/adapter/src/connector.rs`）。
  - 证据：`crates/adapter/src/connector.rs`、`crates/infrastructure/tests/domain_audit.rs`。

### `dsh-connect` CLI

- [x] 定义版本化 API client、结构化错误、退出码和稳定 JSON 输出。
- [x] 从环境或安全存储读取凭据，不增加明文 `--token`。
- [x] 先实现只读命令，再实现带非交互确认和幂等语义的写命令。
- [x] CLI 只调用 Server API，不直连 PostgreSQL、不读 DSH 文件、不执行任意 Shell。
- [x] 增加真实进程、stdout/stderr、退出码和机器输出测试；补充构建与分发产物。
  - 验证与现存证据：当前共 65 项（33 单测 + 32 真实进程测试函数，位于 `crates/cli/src/` 与 `crates/cli/tests/`）覆盖 15 个只读与 17 个写命令、确认/dry-run、requestId/CAS、一次性 code 与秘密脱敏；`crates/infrastructure/tests/cli_server.rs` 针对真实 Rust Server 二进制 + 独立 PostgreSQL 18 临时库验证 `auth login`/`status`、`overview`、`users` 写闭环、`sessions list`、`invitations` 写闭环、`approval-policy get/update`（含确认门、CAS 409、一次性 code 与秘密排除），受 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 门控（不设门禁时缺二进制或 PG URL 显式跳过）。`make package-cli` 本机重复构建字节一致并校验 SHA256/版本/help 为历史运行记录；`release-cli.yml` 与 actionlint 配置存在；跨平台矩阵与真实 OS keyring 未执行。
  - 证据：`crates/cli/`、`crates/infrastructure/tests/cli_server.rs`、`scripts/ci/package-cli.sh`、`.github/workflows/release-cli.yml`。

> **阶段验证记录：**
>
> - 已完成（第一阶段）：版本化 API client（`reqwest` 纯 `rustls` + `ring`、webpki 根 + `--ca-cert`、禁重定向、`--timeout-ms`、HTTPS/loopback HTTP 策略）；`DSH_CONNECT_TOKEN` > OS keyring（`lxyapp.dsh-connect` / `<canonical-origin>|<account>`）；禁止明文 `--token` 与 `--password`（clap `try_parse` 拒绝且 stderr 不回显秘密值）；`auth login`（默认写 keyring 且 stdout 不含 token，`--print-token` 才输出且不碰 keyring）、`auth logout`（总是清本地 keyring；仅 204/401 或本地无凭据时 exit 0，500/网络失败非零且 `error.details.clearedLocalCredential=true`，本地清理失败 exit 14）、`auth status`；15 组只读管理命令。
> - 已完成（第二阶段普通业务写）：`sessions create/prompt/cancel`（bootstrap `/v1/sessions*`，稳定 `requestId` 支持 `--request-id` 指定或 getrandom 生成一次）、`users create/update/delete`、`devices rename/revoke/delete`、`mobile-devices revoke`、`policies create/update/delete`（`--revision` CAS）、`approval-policy update`（`--revision` CAS）、`pairing-codes create`、`invitations create/revoke`（create body 至少 `{}`，revoke 无 body）。统一 `--yes` 才发请求（未带 exit `3` 零网络/零 stdin/零 keyring），`--dry-run` 离线脱敏计划零请求且与 `--yes` 互斥；session 写超时/`command_timeout`/`outcome_unknown` exit `11` 并回显原 `requestId`（`error.requestId` + `details.requestId`，成功 session `data.requestId`），绝不自动重试；CAS `409` exit `8`；密码只 stdin/env 且脱敏；一次性配对码/邀请码默认不打印、`--print-code` 才输出、绝不在 stderr 出现；`204` `data:null`。个人 `/v1/me/*` 写未声明；退役 Expert 写与 Admin 代答 interaction 永不实现。
> - 输出与退出码契约：`schemaVersion=1` 单行 envelope（成功 stdout、stderr 空；失败 stderr 单个 JSON、stdout 空），`--help`/`--version` 纯文本 stdout exit 0；文档化退出码 `0/2/3/4..15` 与 `error.kind` 对应；详见 `CLI.md` 与 `README.md`「CLI 能力、统一确认与幂等约束」。
> - 测试证据（mock/单测层面）：`crates/cli/tests/`（`process_contract.rs`、`process_auth_flow.rs`、`process_read_commands.rs`、`process_write_commands.rs`）32 个真实进程测试函数，加上 `crates/cli/src/` 内 33 个单元测试函数，当前共 **65 项**；真实进程测试通过 `env!("CARGO_BIN_EXE_dsh-connect")` 对真实本地 TCP/HTTPS（rustls ring）mock 执行；子进程 `env_clear()` 清除全部继承 `DSH_CONNECT_*`、隔离 `HOME`，且只用 `#[cfg(feature = "test-support")]` 的 0600 HOME 内文件凭据库（默认/release 构建不含该 feature，绝不触碰真实钥匙串）。
> - 构建入口：根 `Makefile` 新增 `build-cli`（release 默认 feature）与 `run-cli`（`ARGS` 透传）；CLI 不依赖 `infrastructure`/`sqlx`，正常依赖树不含 OpenSSL/`native-tls`/`aws-lc`/C `libdbus`。
> - 真实 PostgreSQL 18 + Rust Server 二进制的 CLI 进程 E2E 测试保留在 `crates/infrastructure/tests/cli_server.rs`（强制运行需设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 与 `DSH_CONNECT_TEST_DATABASE_URL` 并备好二进制，完整命令见 [CLI.md §9](CLI.md#9-剩余未实现范围与后续验收)；当前 CI 未设置该强制变量，本次文档清理未重跑）。个人 `/v1/me/*` 写命令、跨平台矩阵实际构建/运行和真实 OS keyring 手工读写仍未执行；退役 Expert 写与 Admin 代答 interaction 永不实现（Server v1 契约只允许 mobile decision 作答）。

## 生产运行加固与验收

- [x] 独立 Worker 连接层防护：header 读取超时 10 秒、keep-alive 空闲回收、16 KiB 头部上限与路径规范化清洗；当前仅适用于隔离内网，需以传输层测试直接验证。
  - 验证与现存证据：真实二进制裸 TCP 与信号测试覆盖 Server/Worker 有连接所有权的 HTTP/1.1 hyper serve（禁 h2c、WS upgrades）、慢头约 10 秒关闭、16 KiB 边界与超限 431、空闲连接约 10 秒回收（受 hyper timer 约束的保守间隔，见 `crates/server/src/transport.rs` 顶部注释）、307 清洗/Location/query、SIGINT/SIGTERM 预算内退出与二次信号强退。证据：`crates/server/tests/binary.rs`、`crates/server/tests/transport.rs`、`crates/preview-worker/tests/transport.rs`。
- [x] 提供明确的 HTTPS/WSS 终止方案：受验证的反向代理；避免明文端口绑定所有网卡。
  - 验证：Compose 默认回环发布，新增 Nginx TLS≥1.2、80→443、25MiB、130s REST/3600s WS、XFF 与证书只读示例；本地编译 Nginx 1.27.3 后 `nginx -t`、自签 CA 的 HTTPS `/healthz` 与 WSS echo 实测通过。公网域名/CA/ACME/长稳仍未验收。
- [x] 补齐 Admin CORS、HTTP 读/空闲超时、Header 上限和统一路由级 404/405。
  - 验证与现存证据：CORS/OPTIONS 204、plain-text 404/405（业务 JSON 404 不变）与 `admin_origin` 配置行为由 `crates/server/tests/http_surface.rs`（`in_memory_merged_router_cors_404_405_and_readiness`、`binary_health_mode_serves_cors_plain_404_405_and_readyz_without_db` 等）和 `crates/adapter/src/http.rs` 单元测试覆盖。
- [x] 增加数据库 readiness，明确 `/healthz` 仅 liveness；完善关键业务、WS、错误和关停日志。
  - 验证：`/readyz` 以 2 秒 PG `SELECT 1` 返回 ready/not_ready，关停立即 503，`/healthz` 不查库；真实 PG 的关池、池耗尽、2 秒预算和恢复测试通过；HTTP/WS 日志只含安全分类元数据，启动/信号/关停完成日志已补齐。
- [x] 将必要的 token TTL、refresh 宽限、附件限额/TTL、preview、SMTP、PG 池等参数纳入严格 TOML 校验，清理无效环境变量说明。
  - 验证：Mobile access/refresh/grace、附件 bytes/TTL、preview、SMTP、`admin_origin`、PG max/acquire timeout 均严格 TOML 且接入实际服务；拒绝数值/布尔/字符串 coercion、非法 token/URL；Admin settings 返回实际生效值，删除无效 Rust env 导出。
- [x] 校正关停阶段总预算与容器 `stop_grace_period`，覆盖 SIGINT/SIGTERM 和进程重启恢复测试。
  - 验证：Server 45s/Worker 10s 单一绝对预算与 Compose 60s/15s 对齐，立即停 accept、可 abort 连接、第二次信号强退、DB 最后关闭；真实 SIGINT/SIGTERM、挂起转换、进程重启与 durable 终态回放通过。
- [x] 设计并验证 durable `started/submitted/completed/outcome_unknown` 恢复协议；未解决前继续禁止宣称硬崩溃后的 exactly-once。
  - 验证与现存证据：sidecar migration `migrations/202612270002_durable_command_states.sql` 保存四态，终态结果仍先写 `idempotency_records`；现存真实进程测试 `crates/infrastructure/tests/durable_recovery.rs`（Unix，3 个测试函数）对真实 Server 二进制投递 SIGKILL/SIGTERM 并重启，覆盖在途 prompt SIGKILL 后恢复为 `outcome_unknown` 且回放而不重发 transport、startup sweep 结算孤儿并自修已完成 sidecar、SIGTERM 停止新准入并重启后回放；PG 侧持久命令状态机测试见 `crates/infrastructure/tests/postgres_durable_command.rs`。只承诺恢复不引入第二次提交尝试，不宣称端到端 exactly-once；真实进程场景受 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 门控（本次文档清理未重跑）。
- [x] CI 增加 Rust workspace PG 测试、Rust 跨组件 E2E 与 Workflow Lint；确认开发分支和变更路径会触发对应门禁。
  - 验证（按当前 `.github/workflows/ci.yml` 静态核对）：`pull_request`/`push` 触发分支为 `[main, develop, v0.4]`，支持 `workflow_dispatch`；`Rust Server + PostgreSQL 18` job 配置 `postgres:18` service，设置 `DSH_CONNECT_REQUIRE_PG=1` 与 `DSH_CONNECT_TEST_DATABASE_URL` 执行 `make check-server-rs`；`Rust Cross-component E2E` job 构建 Rust Server 后设置 `DSH_CONNECT_E2E_SERVER_BINARY` 与 `DSH_CONNECT_E2E_DATABASE_URL` 执行 `npm --prefix connector/dsh-plugin run test:e2e`；`Workflow Lint` job 运行 actionlint。`scripts/ci/compose-smoke.sh` 在独立 Colima 中的三镜像构建/健康/Admin 代理/Worker 内网/优雅停机通过记录为历史本机运行结果（非本次重跑）；GitHub 云端运行结果以实际 workflow run 为准，不预先写成已通过。当前 `ci.yml` 未设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1`，真实二进制 durable/CLI 场景尚未作为 CI 强制门禁运行（见下方未完成项）。
- [x] 清理 README、Connector README、验收报告中的骨架期描述，后续以本文件和最新验证记录为准。
  - 验证：根/Rust/Connector README 已按 Rust 单一 Server 实现与现行测试/发布物边界更新（其中 Rust 与 server-rs 内文档的清理持续随代码变更同步），历史验收报告标记为 2026-12-23 快照并指向本文件；未将真实环境未验收项写成通过。
- [ ] 将真实进程测试门 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 接入 CI 并确认云端实际执行。
  - 当前 `crates/infrastructure/tests/durable_recovery.rs` 与 `crates/infrastructure/tests/cli_server.rs` 均为纯 Rust 真实进程测试，但 `.github/workflows/ci.yml` 尚未配置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1`（`durable_recovery` 强制要求 `DSH_CONNECT_RUST_SERVER_BINARY` 与 `DSH_CONNECT_TEST_DATABASE_URL`，`cli_server` 需可执行的 Server/CLI 二进制，可用 `DSH_CONNECT_RUST_SERVER_BINARY`/`DSH_CONNECT_CLI_BINARY` 指定或落入默认 debug 路径）。本地可按 README「测试分层、强制门禁与跨组件 E2E」的命令强制执行；CI 未接入前不得把本地运行记录写成 CI 已通过。
- [ ] 在具备所需服务和模型凭据的隔离环境完成真实 DSH Host/Agent：配对、create/prompt/turn/end、follow 恢复、cancel、模型、附件、审批和语音。
  - 部分验证：隔离安装 DSH `0.4.0-alpha.1` 后，完整 Web profile 成功激活本地 Connector，所需 Host 服务不再 pending；使用隔离 Qwen/llama.cpp OpenAI-compatible 端点，真实 DSH Agent 完成一次 `turn_start` 到 `turn_end`。尚无真实语音模型凭据，未完成配对、create/prompt/turn/end 全链路、follow、cancel、模型、附件、审批与语音的完整验收，不能勾选。
- [ ] 完成真实 Mobile/鸿蒙连接验收、公网 HTTPS/WSS、长稳与故障演练，并据此确认生产运行边界。
  - 当前无真实 Mobile/鸿蒙设备与 DevEco/hdc 环境，也无公网域名、受信 CA 和长稳/故障演练条件；本地自签 CA 的 HTTPS/WSS 验证不能替代这些验收。

## 每阶段验证要求

- [x] 行为变化增加对应单元测试；涉及 PG 时运行真实 PostgreSQL 18 集成测试。
- [x] 新增持久 requestHash、Mobile wire requestId、数值或 raw JSON 形状时，同步扩展 `protocol/fixtures/v1/server_compat.json` 和对应 Rust golden 测试。
  - 验证：历史记录未改变上述 hash/wire/JSON canonicalization；durable sidecar 未复用或改变 requestHash。该 fixture 现存使用方包括 `crates/app/src/idempotency.rs`、`crates/app/src/prompt/tests.rs`、`crates/protocol/src/interaction.rs` 等测试（本次未重跑）。
- [x] 执行 `make check-server-rs` 时设置有效 `DSH_CONNECT_TEST_DATABASE_URL` 和 `DSH_CONNECT_REQUIRE_PG=1`，不得把 no-PG 提前返回写成 PG 通过。
- [x] 跨组件 E2E 使用 Rust 二进制执行；Host 仿真、脚本 Connector 和真实 DSH 验收分开记录。
  - 验证口径：`make test-e2e` 构建 Rust Server，并由 `connector/dsh-plugin/test/server-e2e.ts` 生成临时 TOML 通过 `--config` 启动真实二进制，使用 PostgreSQL 18（默认 Docker 临时容器或 `DSH_CONNECT_E2E_DATABASE_URL` 指定专用库）与可控 Host 执行线上现役 v1 接口断言（5 个退役旧 Expert 接口不在断言范围内）。CI 的 `Rust Cross-component E2E` job 已配置该 E2E（本次文档清理未在云端重跑确认）。真实 DSH/真机/公网结果不得由 Host 仿真替代。

## 当前不实现的接口与能力边界

### 用户明确排除的 5 个退役 Expert 接口

- `POST /v1/admin/experts/submissions/{releaseId}/approve`
- `POST /v1/admin/experts/submissions/{releaseId}/reject`
- `POST /v1/admin/experts/versions/{releaseId}/withdraw`
- `GET /v1/mobile/devices/{deviceId}/experts`
- `POST /v1/mobile/sessions/{sessionId}/expert/prompt`

不实现上述接口的新业务、墓碑路由或历史 prompt 回放；Generated Expert 现有能力继续保留。

### 其他非当前范围项

- 实时 interaction WS 推送：当前 v1 使用 REST 轮询读取 pending 列表。
- 独立 Server 会话事件存储：恢复事实源仍是 DSH Session Log，由 Connector follow/page 提供恢复。
- 附件 HTTP DELETE、定时 GC/LRU：当前 v1 未提供；必要的容量治理另行设计。
- 其他数据库支持：Server 只支持 PostgreSQL 18，不引入其他数据库类型或方言抽象层。

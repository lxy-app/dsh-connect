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
- [x] `GET /v1/mobile/interactions` 支持 `deviceId/sessionId` 过滤及非法参数 400。
  - 验证：解析单元测试、真实 PostgreSQL 18 + Mobile HTTP + 认证 Connector WS 覆盖独立/组合过滤、空值/重复首值、128/129 字节边界、400、认证与禁用短路；真实 Go/Rust 双二进制差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/infrastructure/tests/mobile_interactions.rs`、`crates/infrastructure/tests/go_differential.rs`。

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

- [x] 附件下载支持 `If-None-Match → 304` 和所需条件/Range 语义。
  - 验证：共享响应 helper 覆盖 ETag 扫描、条件优先级、HEAD、单/多段 Range、206/416；真实 Go/Rust 双二进制逐项比较 Mobile/Connector 下载与 PDF 原下载的状态、关键头和原始字节，强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/attachment_http.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] ready 行磁盘字节丢失时转为可重试的 expired/unavailable 状态，避免无法重新抓取。
  - 验证：内存 HTTP 回归覆盖首次 404、DB `failed/attachment_expired`、二次 202 派单、回传后 200；真实 Go/Rust PG/WS 差分验证同一恢复序列，强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/infrastructure/tests/attachment_preview.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] 成功读取 blob 后刷新 `last_used_at`；统一上传文件名解码、MIME 探测和错误状态。
  - 验证：文件名 QueryUnescape/UTF-8/路径边界与 Go 512 字节 MIME/kind 单测；真实 PG 验证 touch 只改 last_used_at；Mobile 200/206/304/412/416/HEAD、PDF 304、Office 转换与缓存命中、Connector 不 touch 均有回归；上传和错误状态经真实 Go/Rust 差分，强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/attachment_upload.rs`、`crates/infrastructure/src/attachments.rs`、`crates/infrastructure/tests/attachment_preview.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] transcript 按契约清洗非法 Expert 展示元数据。
  - 验证：覆盖 command/name/12 位 revision、role/text 边界、rune 长度、控制字符、ready/updated/unavailable、null 与未知字段；合法/非法混合消息保持原文，结构类型错误返回 Go 兼容 500；真实 Go/Rust PG/WS 差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/sessions.rs`、`crates/protocol/src/transcript.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] Mobile event WS 对齐 `timeoutMs` 和升级前 JSON 错误响应。
  - 验证：升级前鉴权/ID/cursor/timeout 均返回 v1 JSON 和精确文案；Mobile follow 默认 15000ms，自定义 2500ms 写入真实 Connector 帧；Go `Atoi` 的 `+5`/前导零有独立单测；真实 PG/WS 回归、Go/Rust 错误差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/events.rs`、`crates/infrastructure/tests/event_stream.rs`、`crates/infrastructure/tests/go_differential.rs`。

## 个人中心与邀请

### 个人 `/v1/me/*`

- [x] `GET/POST /v1/me/pairing-codes`：按创建人隔离，写入 `created_by_user_id/owner_user_id` 并返回 ownerAccount。
  - 验证：任意 active Web 角色可用、Bootstrap 403、Mobile/Connector token 401；严格空/`{}`/`null` body、未知字段/非法 JSON/413；创建人与 legacy 码隔离、hash 落库、审计、真实 WS `ownerAccount`、设备 owner 与 waiting→used 生命周期；真实 Go/Rust 差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/personal.rs`、`crates/infrastructure/tests/personal_pairing.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] `GET /v1/me/desktop-devices`、`PATCH /v1/me/desktop-devices/{deviceId}`、`POST /v1/me/desktop-devices/{deviceId}/revoke`。
  - 验证：owned 按 ID、shared 随后，shared 不泄漏 fingerprint/token/path；策略∩桌面 grants、隐藏 workspace 仍返回、严格 PATCH 和 404 隔离；真实 Connector 断连、RevocationRegistry 通知、旧 token 拒绝、重复 revoke 200；真实 Go/Rust 差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/personal.rs`、`crates/app/src/admin_access.rs`、`crates/infrastructure/tests/personal_desktop_devices.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] `PUT /v1/me/desktop-devices/{deviceId}/workspaces/{workspaceId}/mobile-visibility`：本人可见性、写后撤权和语音清理。
  - 验证：使用忽略旧偏好的当前有效权限，支持隐藏后恢复；无当前权限 403，严格 visible boolean/body；写入复用 PromptRevocationGate，隐藏与恢复均通过 RevocationRegistry 关闭旧订阅（语音 watcher 共用）；真实 PG、Go/Rust 差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/personal.rs`、`crates/infrastructure/src/prompt.rs`、`crates/infrastructure/tests/personal_desktop_devices.rs`。
- [x] `GET /v1/me/mobile-devices`、`POST /v1/me/mobile-devices/{mobileDeviceId}/revoke`：严格按 user_id 隔离。
  - 验证：双用户列表隔离，非 owner 404 且不泄露存在性；成功吊销清 Access/Refresh/previous hash 与有效期、旧 token 立即失败、其他设备不受影响、重复吊销 200；RevocationRegistry 精确通知和领域审计；真实 PG、Go/Rust 差分及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/adapter/src/personal.rs`、`crates/infrastructure/src/mobile_auth.rs`、`crates/infrastructure/tests/personal_pairing.rs`、`crates/infrastructure/tests/go_differential.rs`。

### 邀请与激活

- [x] `GET/POST /v1/admin/invitations`、`POST /v1/admin/invitations/{invitationId}/revoke`。
  - 验证：RBAC/Bootstrap、严格 JSON、默认/边界 TTL、内部备注 rune 规则、hash-only、200 条列表与 omitempty、吊销行锁/404/409 和成功审计；真实 PG18 6 项集成测试、双二进制互操作/回滚与强制 PG/差分的完整 `make check-server-rs` 通过。
- [x] `POST /v1/invitations/validate`。
  - 验证：规范化、公开无认证、400/409/413 精确错误、来源 IP 60s/5 次/300s/4096 有界限流与成功清除；Go/Rust 全量 JSON 差分和跨进程回滚通过。
  - 证据：`crates/infrastructure/tests/invitations.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] `POST /v1/invitations/email-verifications`。
  - 验证：邮箱规范化、IP/邮箱 consume 限流、disabled/投递失败 503、HMAC ID/code、60s 持久冷却、邮箱冲突与发送审计；真实 SMTP off/starttls/implicit 与 TLS 防降级、5 项 PG 测试和 Go/Rust/跨二进制 HMAC 差分通过。
- [x] `POST /v1/invitations/email-verifications/{verificationId}/confirm`。
  - 验证：状态检查顺序、错码次数独立提交、5 次锁定、过期与 IP 限流、正确码轮换 activationToken；真实 PG、假 SMTP、Go/Rust 差分和强制完整 `make check-server-rs` 通过。
  - 证据：`crates/infrastructure/tests/invitation_email.rs`、`crates/infrastructure/tests/invitation_smtp.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] `POST /v1/invitations/activate`。
  - 验证：严格七字段、displayName trim 后 1..128 rune、password 8..72 字节与条款布尔校验；`activate:<ip>` 失败计数与成功清除；Go HMAC-SHA256 `requestHash`（不含 requestId）与独立 golden；首次 201、同参回放 200、异 requestId/异 hash 409 `invitation_activation_conflict`、不同 verification 复用 requestId；`invitation→verification` 行锁与精确检查顺序、固定 active member 与消费同事务、并发首激 1×201+7×200 只建 1 用户、并发回放全 200 不重复建用户；事务外 `adm_` session 与 `AdminService`/`/v1/admin/auth/me` 鉴权、replay 原 token 未过期/active/当前密码行锁复核、密码改/禁用/token 过期恢复、PG 触发器注入 session 失败后同参回放 200；审计 requestId/result/errorCode 与秘密脱敏。真实 PG18 7 项集成测试、Go/Rust 双二进制激活差分（含跨二进制 HMAC 回放互操作与 Go 在 Rust 库上回滚回放）及强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/app/src/invitation.rs`、`crates/infrastructure/src/invitation.rs`、`crates/adapter/src/invitation.rs`、`crates/protocol/src/invitation.rs`、`crates/infrastructure/tests/invitation_activate.rs`、`crates/infrastructure/tests/go_differential.rs`。
- [x] 实现邀请码/验证码 hash、限流、重发间隔、SMTP、固定 member 角色和激活持久幂等回放。
  - 验证：邀请码与验证码 hash（SHA-256 / 带 bootstrap 密钥 HMAC）、各前缀独立进程内 60s/5 次/300s/4096 有界限流与成功清除（邮件 consume 成功也计数）、60s DB 重发间隔、纯 rustls/ring SMTP（starttls/implicit/off、TLS≥1.2、STARTTLS 不降级）、激活固定 `member` 角色与基于 `invitation_verifications` 幂等字段的持久回放（不改通用 `IdempotencyStore`、不改 migration）均已实现并在真实 PG18、假 SMTP 和全量邀请 Go/Rust 差分中实际执行通过（强制 `DSH_CONNECT_REQUIRE_PG=1`、`DSH_CONNECT_REQUIRE_DIFFERENTIAL=1` 的完整 `make check-server-rs` exit 0，4 个 server 差分全跑通）。

## 审计与 CLI

### 领域审计

- [x] 用真实 actor/action/requestId/deviceId/sessionId/errorCode 替代通用 `http.*` 占位审计。
  - 验证：移除 `audit_requests` 占位中间件与挂载，全部新增领域审计经 `AdminService::record_audit` best-effort 写 `AuditEntry`/`PgAdminStore`（审计写失败在真实 PG18 触发器注入故障下不影响登录与 cancel 结果）；真实 PG18 集成测试与强制 PG/差分的完整 `make check-server-rs` 通过。
  - 证据：`crates/app/src/admin.rs`、`crates/infrastructure/tests/domain_audit.rs`。
- [x] 补齐登录失败、refresh/logout、session create/prompt/model/queue/cancel、interaction decision、pairing、grants 更新、附件和 `mobile.speech.*`。
  - 验证：覆盖 `admin.login`（成功/密码错/禁用）、`admin.logout`、`mobile.login`（成功/错密码/禁用/限流）、`mobile.token.refresh`（成功/失败）、`mobile.logout`、`mobile.session.create/prompt/model.select/queue.remove/queue.steer/cancel`、bootstrap `/v1/sessions*`（`session.list/create/page/prompt/cancel`）、`mobile.interaction.decide`、`pair.start`/`pair.authorize`、`pairing_code.create`、`attachment.upload`/`attachment.fetch`/`attachment.ready`、`mobile.speech.asr.start`/`mobile.speech.asr.finish`/`mobile.speech.tts.start`，以及已存在但未在主入口接线的 `mobile.session.feedback.put/delete` audit store；真实 PG18 与 Go/Rust 双二进制差分通过。
  - 证据：`crates/infrastructure/tests/domain_audit.rs`、`crates/infrastructure/tests/go_differential.rs` 的 `go_rust_domain_audit_differential`。
- [x] 确保审计可按现有 action/deviceId 过滤；失败操作和撤权同样留痕，正文、token、音频、转写不得进入审计。
  - 验证：`GET /v1/admin/audit` 按 action/deviceId/result 过滤通过（空字符串参数同 Go 视为未指定），撤权与撤权后 `forbidden` 失败均落审计；两端审计表全字段扫描确认无 prompt 正文、access/refresh/admin/pairing/device token、密码、配对码、音频 base64、转写文本、TTS/PCM 与 manifest/role text；失败操作附带协议 `errorCode`（非 HTTP 状态码数字）。
- [x] 明确反向代理来源 IP 的可信配置，避免限流和审计全部落到代理地址。
  - 验证：严格 TOML `trusted_proxy_cidrs`（默认 `[]` 直连、完全不信任 XFF；非空仅当 socket 对端在可信 CIDR 内才从右向左走 XFF 可信链，非法 token/非 UTF-8 失败关闭回退直连 IP）；Mobile 登录与邀请各限流及全部 HTTP 审计 `sourceIp`/`admin_sessions.source_ip` 共用 `ClientIp`/`SourceIpResolver`；真实 PG18 测试覆盖默认拒绝伪造 XFF、不同 XFF 独立限流桶、防左端伪造绕过、多跳链与不可信对端伪造拒绝；`config.example.toml` 与 `README.md` 已同步。
  - 证据：`crates/domain/src/source_ip.rs`、`crates/adapter/src/source_ip.rs`、`crates/infrastructure/src/config.rs`。
- [x] 补 `pair.grants.update` 审计（从第一阶段顺延到统一审计阶段）。
  - 验证：`actor=connector`、`deviceId` 为桌面 ID、成功 `result=success` 且 Go/Rust 逐字段差分一致，失败（`invalid_request` 等）与超时同样写 `error` 审计（失败审计为有意超集，见 README）；撤权 gate、行锁与语音/follow 关闭行为未改动。
  - 证据：`crates/adapter/src/connector.rs`、`crates/infrastructure/tests/domain_audit.rs`、`crates/infrastructure/tests/go_differential.rs`。

### `dsh-connect` CLI

- [x] 定义版本化 API client、结构化错误、退出码和稳定 JSON 输出。
- [x] 从环境或安全存储读取凭据，不增加明文 `--token`。
- [x] 先实现只读命令，再实现带非交互确认和幂等语义的写命令。
- [x] CLI 只调用 Server API，不直连 PostgreSQL、不读 DSH 文件、不执行任意 Shell。
- [x] 增加真实进程、stdout/stderr、退出码和机器输出测试；补充构建与分发产物。
  - 验证：65 项 CLI 单测/真实进程测试覆盖 15 个只读与 17 个写命令、确认/dry-run、requestId/CAS、一次性 code 与秘密脱敏；`cli_server` 在真实 Go/Rust Server + PG18 各完成登录、只读、users/invitations/approval-policy 写闭环和 exit/stdout/stderr 断言。`make package-cli` 本机重复构建字节一致并校验 SHA256/版本/help，`release-cli.yml` 与 actionlint 通过；跨平台矩阵与真实 OS keyring 未执行。
  - 证据：`crates/cli/`、`crates/infrastructure/tests/cli_server.rs`、`scripts/ci/package-cli.sh`、`.github/workflows/release-cli.yml`。

> **阶段验证记录：**
>
> - 已完成（第一阶段）：版本化 API client（`reqwest` 纯 `rustls` + `ring`、webpki 根 + `--ca-cert`、禁重定向、`--timeout-ms`、HTTPS/loopback HTTP 策略）；`DSH_CONNECT_TOKEN` > OS keyring（`lxyapp.dsh-connect` / `<canonical-origin>|<account>`）；禁止明文 `--token` 与 `--password`（clap `try_parse` 拒绝且 stderr 不回显秘密值）；`auth login`（默认写 keyring 且 stdout 不含 token，`--print-token` 才输出且不碰 keyring）、`auth logout`（总是清本地 keyring；仅 204/401 或本地无凭据时 exit 0，500/网络失败非零且 `error.details.clearedLocalCredential=true`，本地清理失败 exit 14）、`auth status`；15 组只读管理命令。
> - 已完成（第二阶段普通业务写）：`sessions create/prompt/cancel`（bootstrap `/v1/sessions*`，稳定 `requestId` 支持 `--request-id` 指定或 getrandom 生成一次）、`users create/update/delete`、`devices rename/revoke/delete`、`mobile-devices revoke`、`policies create/update/delete`（`--revision` CAS）、`approval-policy update`（`--revision` CAS）、`pairing-codes create`、`invitations create/revoke`（create body 至少 `{}`，revoke 无 body）。统一 `--yes` 才发请求（未带 exit `3` 零网络/零 stdin/零 keyring），`--dry-run` 离线脱敏计划零请求且与 `--yes` 互斥；session 写超时/`command_timeout`/`outcome_unknown` exit `11` 并回显原 `requestId`（`error.requestId` + `details.requestId`，成功 session `data.requestId`），绝不自动重试；CAS `409` exit `8`；密码只 stdin/env 且脱敏；一次性配对码/邀请码默认不打印、`--print-code` 才输出、绝不在 stderr 出现；`204` `data:null`。个人 `/v1/me/*` 写未声明；退役 Expert 写与 Admin 代答 interaction 永不实现。
> - 输出与退出码契约：`schemaVersion=1` 单行 envelope（成功 stdout、stderr 空；失败 stderr 单个 JSON、stdout 空），`--help`/`--version` 纯文本 stdout exit 0；文档化退出码 `0/2/3/4..15` 与 `error.kind` 对应；详见 `CLI.md` 与 `README.md`「CLI 能力、统一确认与幂等约束」。
> - 测试证据（mock/单测层面）：`crates/cli/tests/`（`process_contract.rs`、`process_auth_flow.rs`、`process_read_commands.rs`、`process_write_commands.rs`）共 **65 项** CLI 测试（33 单测 + 32 个真实进程测试函数），通过 `env!("CARGO_BIN_EXE_dsh-connect")` 对真实本地 TCP/HTTPS（rustls ring）mock 执行真实进程测试；子进程 `env_clear()` 清除全部继承 `DSH_CONNECT_*`、隔离 `HOME`，且只用 `#[cfg(feature = "test-support")]` 的 0600 HOME 内文件凭据库（默认/release 构建不含该 feature，绝不触碰真实钥匙串）。
> - 构建入口：根 `Makefile` 新增 `build-cli`（release 默认 feature）与 `run-cli`（`ARGS` 透传）；CLI 不依赖 `infrastructure`/`sqlx`，正常依赖树不含 OpenSSL/`native-tls`/`aws-lc`/C `libdbus`。
> - 真实 PostgreSQL 18 与 Go/Rust 双 Server CLI 进程 E2E 已实际通过。个人 `/v1/me/*` 写命令、跨平台矩阵实际构建/运行和真实 OS keyring 手工读写仍未执行；退役 Expert 写与 Admin 代答 interaction 永不实现（Server v1 契约只允许 mobile decision 作答）。

## 生产运行加固与验收

- [x] 对齐独立 Worker 的连接层防护：header 读取 10 秒、keep-alive 空闲不超过 60 秒、16 KiB 头部上限及 Go ServeMux 路径清洗；当前仅适用于隔离内网，不以业务差分替代这些传输层验收。
  - 验证：Server/Worker 使用有连接所有权的 HTTP/1.1 hyper serve（禁 h2c、WS upgrades），慢头约 10 秒关闭、16 KiB 精确边界/16385B 431、空闲连接约 10 秒回收（比 Go 60 秒更保守，未伪装为精确 60 秒）、307 清洗/Location/query、真实 WS、背压；真实二进制裸 TCP 与强制 Go Worker 差分通过。
- [x] 提供明确的 HTTPS/WSS 终止方案：受验证的反向代理；避免明文端口绑定所有网卡。
  - 验证：Compose 默认回环发布，新增 Nginx TLS≥1.2、80→443、25MiB、130s REST/3600s WS、XFF 与证书只读示例；本地编译 Nginx 1.27.3 后 `nginx -t`、自签 CA 的 HTTPS `/healthz` 与 WSS echo 实测通过。公网域名/CA/ACME/长稳仍未验收。
- [x] 补齐 Admin CORS、HTTP 读/空闲超时、Header 上限和统一路由级 404/405。
  - 验证：Go 兼容 CORS/全 OPTIONS 204、plain-text 404/405 + `Allow`/nosniff/HEAD（业务 JSON 404 不变）；`OPTIONS *` 由 CORS 返回 204。真实二进制与强制 PG/差分的完整 `make check-server-rs` 通过。
- [x] 增加数据库 readiness，明确 `/healthz` 仅 liveness；完善关键业务、WS、错误和关停日志。
  - 验证：`/readyz` 以 2 秒 PG `SELECT 1` 返回 ready/not_ready，关停立即 503，`/healthz` 不查库；真实 PG 的关池、池耗尽、2 秒预算和恢复测试通过；HTTP/WS 日志只含安全分类元数据，启动/信号/关停完成日志已补齐。
- [x] 将必要的 token TTL、refresh 宽限、附件限额/TTL、preview、SMTP、PG 池等参数纳入严格 TOML 校验，清理无效环境变量说明。
  - 验证：Mobile access/refresh/grace、附件 bytes/TTL、preview、SMTP、`admin_origin`、PG max/acquire timeout 均严格 TOML 且接入实际服务；拒绝数值/布尔/字符串 coercion、非法 token/URL；Admin settings 返回实际生效值，删除无效 Rust env 导出。
- [x] 校正关停阶段总预算与容器 `stop_grace_period`，覆盖 SIGINT/SIGTERM 和进程重启恢复测试。
  - 验证：Server 45s/Worker 10s 单一绝对预算与 Compose 60s/15s 对齐，立即停 accept、可 abort 连接、第二次信号强退、DB 最后关闭；真实 SIGINT/SIGTERM、挂起转换、进程重启与 durable 终态回放通过。
- [x] 设计并验证 durable `started/submitted/completed/outcome_unknown` 恢复协议；未解决前继续禁止宣称硬崩溃后的 exactly-once。
  - 验证：新 sidecar migration 保存四态，终态仍先写 `idempotency_records`；真实 SIGKILL 后不重发、startup sweep 回放 `outcome_unknown`，complete 失败/AlreadyExists/终态自修、SIGTERM、Go 接管与再切回均通过；只承诺恢复不引入第二次提交尝试，不宣称端到端 exactly-once，旧 Go 接管前须无非终态 sidecar。
- [x] CI 增加 Rust 完整 E2E、强制 PG/差分、Docker/Compose 构建冒烟；确认开发分支和变更路径会触发对应门禁。
  - 验证：CI 已覆盖 `main/develop/v0.4`、根 Dockerfile 路径、强制 PG/差分、CLI 双 Server E2E；Rust 现役跨组件 E2E 本地 11 次通过并接入 CI。独立 Colima 中真实执行 `compose-smoke.sh`：Server/Admin/Worker 三镜像构建成功、健康检查与 Admin 登录/鉴权代理通过、Worker 内部网络/token 校验通过，Server exit 0、358ms 优雅停止且非 137，全部资源清理；actionlint 通过。GitHub 云端首次运行仍待观察，不写成已通过。
- [x] 清理 README、Connector README、验收报告中的骨架期描述，后续以本文件和最新验证记录为准。
  - 验证：根/Rust/Connector README 已更新现役能力与 Go 回滚/发布物边界，历史验收报告标记为 2026-12-23 快照并指向本文件；未将真实环境未验收项写成通过。
- [ ] 在具备所需服务和模型凭据的隔离环境完成真实 DSH Host/Agent：配对、create/prompt/turn/end、follow 恢复、cancel、模型、附件、审批和语音。
  - 部分验证：隔离安装 DSH `0.4.0-alpha.1` 后，完整 Web profile 成功激活本地 Connector，所需 Host 服务不再 pending；使用隔离 Qwen/llama.cpp OpenAI-compatible 端点，真实 DSH Agent 完成一次 `turn_start` 到 `turn_end`。尚无真实语音模型凭据，未完成配对、create/prompt/turn/end 全链路、follow、cancel、模型、附件、审批与语音的完整验收，不能勾选。
- [ ] 完成真实 Mobile/鸿蒙连接验收、公网 HTTPS/WSS、长稳与故障演练，以及 Go 回滚后再决定生产切换边界。
  - 当前无真实 Mobile/鸿蒙设备与 DevEco/hdc 环境，也无公网域名、受信 CA 和长稳/故障演练条件；本地 HTTPS/WSS 与 Go 二进制回滚通过不能替代这些验收。

## 每阶段验证要求

- [x] 行为变化增加对应单元测试；涉及 PG 时运行真实 PostgreSQL 18 集成测试。
- [x] 新增持久 requestHash、Mobile wire requestId、数值或 raw JSON 形状时，同步扩展 `protocol/fixtures/v1/server_compat.json` 和 Go/Rust golden。
  - 验证：本轮未改变上述 hash/wire/JSON canonicalization，既有 golden 全量通过；durable sidecar 未复用或改变 requestHash。
- [x] 对已实现兼容接口运行 Go/Rust 差分，并保留 Go 回滚演练。
- [x] 执行 `make check-server-rs` 时设置有效 `DSH_CONNECT_TEST_DATABASE_URL` 和 `DSH_CONNECT_REQUIRE_PG=1`，不得把 no-PG 提前返回写成 PG 通过。
- [x] 跨组件 E2E 使用 Rust 二进制实际执行；Host 仿真、脚本 Connector 和真实 DSH 验收分开记录。
  - 验证：使用隔离原生 PostgreSQL 18.3 执行 `DSH_CONNECT_REQUIRE_PG=1`、`DSH_CONNECT_REQUIRE_DIFFERENTIAL=1` 的完整 `make check-server-rs`，全部通过；Go/Rust 差分、CLI 双 Server E2E、SIGKILL/SIGTERM 与 Go 接管均真实执行。Rust 可控 Host 跨组件 E2E 11 次通过，仅显式排除 2 个退役 Mobile Expert 端点；真实 DSH/真机/公网未混写为通过。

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

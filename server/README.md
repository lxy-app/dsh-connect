# DSH Connect Server

单实例 Go 中继 Server。它只通过 Connector 调用 `session.*` 方法并中继事件，**不读取 DSH 文件、不直接调用 DSH Service，也不保存会话正文**。

持久层为 **PostgreSQL 18（默认）或 SQLite + ent ORM**：配对码、邀请码与邮箱验证记录、设备凭据 hash、create/普通 prompt/model.select 幂等结果、旧专家 requestId 与发布/审核历史（仅保留兼容读取和审计，不再允许新写入）、管理账号与浏览器会话、手机登录设备与移动令牌、用户访问策略。配对码、邀请码和令牌等秘密只保存 hash，邮箱验证码使用 keyed HMAC，密码使用 bcrypt 哈希。两种数据库共用同一套 ent schema 和 Store 业务代码，由 `DSH_CONNECT_DATABASE_URL` 的 scheme 选择。

## 运行

要求 Go 1.26+。默认使用 PostgreSQL 18；单实例可选择 SQLite，无需独立数据库服务。

```sh
# 1. PostgreSQL 默认路径：起数据库（docker-compose，数据卷持久化）
#    SQLite 路径无需执行此步
make db-up

# 2. 配置
cp .env.example .env   # 填入 DSH_CONNECT_BOOTSTRAP_TOKEN 与 Owner 账号

# 3. 启动；首次运行自动迁移建表并创建 Owner
make run-server
```

默认监听 `127.0.0.1:8787`。启动时通过 ent 集成的 Atlas 执行 schema 自动迁移（不启用主动删列/删索引选项），并把残留的 `online` 设备置为 `offline`。

SQLite 使用文件路径形式的 URL。先在 `.env` 中配置，再照常执行 `make run-server`：

```dotenv
# 相对路径以 Server 工作目录为基准；父目录必须已存在。
DSH_CONNECT_DATABASE_URL=sqlite://./data/dsh-connect.db
```

绝对路径使用三个斜杠，例如 `sqlite:///data/sqlite/dsh-connect.db`。SQLite 连接固定启用 WAL、5 秒 busy timeout、外键检查和 `synchronous=FULL`，Server 内使用单连接避免写事务升级竞争。

| 变量 | 默认值 | 用途 |
|---|---|---|
| `DSH_CONNECT_BOOTSTRAP_TOKEN` | 无，必填 | 管理/调试 REST+WSS 的 Bearer |
| `DSH_CONNECT_DATABASE_URL` | `postgres://dsh:dsh@127.0.0.1:5432/dsh_connect?sslmode=disable` | `postgres://` / `postgresql://` 或 `sqlite://`；未知 scheme 拒绝启动 |
| `DSH_CONNECT_BOOTSTRAP_OWNER_EMAIL` | 空 | 首次启动创建的 Owner 邮箱 |
| `DSH_CONNECT_BOOTSTRAP_OWNER_PASSWORD` | 空 | Owner 初始密码（≥8 位） |
| `DSH_CONNECT_BOOTSTRAP_OWNER_NAME` | `Owner` | Owner 显示名 |
| `DSH_CONNECT_ADMIN_ORIGIN` | 空（仅 loopback） | 管理后台允许的 CORS origin，逗号分隔；同源部署无需设置 |
| `DSH_CONNECT_ADMIN_DIR` | 空 | 可选的 Admin 构建产物目录；设置后同源托管静态文件与 SPA 路由 |
| `DSH_CONNECT_INVITATION_EMAIL_MODE` | `disabled` | 邀请验证邮件模式：`disabled` 或 `smtp` |
| `DSH_CONNECT_INVITATION_CODE_TTL` | `15m` | 6 位邮箱验证码有效期，正 Go duration |
| `DSH_CONNECT_INVITATION_ACTIVATION_TTL` | `15m` | 邮箱确认后 `activationToken` 的有效期，正 Go duration |
| `DSH_CONNECT_INVITATION_SMTP_ADDR` | 空 | SMTP `host:port`；`smtp` 模式必填 |
| `DSH_CONNECT_INVITATION_SMTP_TLS` | `starttls` | `starttls`、`implicit` 或 `off` |
| `DSH_CONNECT_INVITATION_SMTP_USERNAME` | 空 | SMTP 用户名；必须与密码同时设置或同时留空 |
| `DSH_CONNECT_INVITATION_SMTP_PASSWORD` | 空 | SMTP 密码；属于本地秘密，不写入日志或提交 |
| `DSH_CONNECT_INVITATION_SMTP_FROM` | 空 | 验证邮件发件邮箱；`smtp` 模式必填且必须是有效邮箱地址 |
| `DSH_CONNECT_INVITATION_SMTP_TIMEOUT` | `15s` | SMTP 连接与读写超时，正 Go duration |
| `DSH_CONNECT_MOBILE_ACCESS_TTL` | `15m` | 手机 Access Token 有效期，Go duration |
| `DSH_CONNECT_MOBILE_REFRESH_TTL` | `720h` | 手机 Refresh Token 有效期，Go duration |
| `DSH_CONNECT_MOBILE_REFRESH_REUSE_GRACE` | `24h` | 轮换后旧 Refresh Token 仍可重试的宽限窗口；`0` 表示立即失效 |
| `DSH_CONNECT_LISTEN_ADDR` | `127.0.0.1:8787` | HTTP 监听地址 |
| `DSH_CONNECT_SERVER_URL` | 按监听地址推导 | 配对码响应中的外部 URL |
| `DSH_CONNECT_TLS_CERT_FILE` / `_KEY_FILE` | 空 | 同时设置后对外为 https/wss |
| `DSH_CONNECT_PREVIEW_WORKER_URL` | 空 | 独立 Office 预览 Worker 的内部 HTTP(S) URL；空时仍支持 PDF 直出，Office 返回 `preview_unavailable` |
| `DSH_CONNECT_PREVIEW_WORKER_TOKEN` | 空 | 主 Server 与预览 Worker 共享的 Bearer Token；配置 Worker URL 后必填 |
| `DSH_CONNECT_PREVIEW_TIMEOUT` | `90s` | 单次预览转换超时，Go duration |
| `DSH_CONNECT_MAX_PREVIEW_BYTES` | `52428800`（50 MiB） | 预览源文档与派生 PDF 的单文件字节上限 |

Owner 引导是幂等的：只在 `users` 表为空时创建，已有账号不会被覆盖或重置密码。

邀请邮件默认关闭：`disabled` 不初始化 SMTP sender，创建/列表/作废邀请和公开邀请码校验仍可使用，但创建邮箱验证码会返回可重试的 `invitation_email_unavailable`，无法继续确认邮箱和激活账号；Server 不提供开发验证码、日志明文或跳过邮箱的公开回退。启用公开邀请激活前必须配置 `smtp` 及必需的地址、发件人。

`starttls` 先建立普通连接并强制要求服务端支持 STARTTLS；`implicit` 从连接建立时使用 TLS；`off` 使用明文 SMTP，只适合明确受控的可信环境，跨不可信网络不得使用。前两种 TLS 模式最低 TLS 1.2。`CODE_TTL` 控制邮箱验证码，`ACTIVATION_TTL` 控制确认后令牌，两者都不改变单枚邀请码创建时确定的过期时间。

## HTTP 路由分组

主 Server 使用 `net/http` Handler + Chi v5，对外仍保持原有 `/v1/*` URL、方法、DTO 与 WebSocket 协议。`internal/server/routes.go` 负责组装，`routes_admin.go`、`invitations.go`、`routes_personal.go`、`routes_mobile.go`、`routes_connector.go`、`routes_bootstrap.go` 分别集中注册 Web 管理端、公开邀请激活、个人自助端、手机端、桌面 Connector 和 bootstrap-only 调试入口；业务处理器不直接注册路由。

- Admin 按已登录、owner/admin/auditor 可读、owner/admin 可管理、owner-only 分组复用鉴权与角色中间件；手机设备管理虽操作手机记录，仍归 Admin 权限组。
- Personal `/v1/me` 复用 Web Admin 登录会话，但只返回当前账号资源；Member 可自助配对和管理本人桌面/手机，Mobile Token 与 bootstrap token 不能执行个人写操作。
- Mobile 的登录/刷新是公开凭据交换；普通 REST 共用 header-only Mobile Access Token 鉴权，只有浏览器事件 WebSocket 握手额外允许短时 `accessToken` 查询参数。
- Connector 组不能统一套设备 Token 中间件：未配对桌面必须能打开 `/v1/connector/ws`；附件上传和暂存上传下载在处理器内同时校验设备凭据、记录归属与字节约束。
- Bootstrap 调试组只接受 bootstrap token，与 Admin 登录会话、Mobile 和 Connector 凭据保持隔离。外层 CORS 与 Admin SPA 包装边界不变。
- `routes_compat_test.go` 固定完整路由表、GET 对 HEAD、404/405、OPTIONS/CORS、路径规范化、转义参数和跨端凭据隔离；修改路由后必须先更新并验证这些兼容契约。

### SQLite 单实例边界

- 仅支持单个 Server 实例和本机磁盘；不要让多个副本共享数据库文件，也不要把 WAL 数据库放在 NFS 等网络文件系统上。高并发写入或多实例部署继续使用 PostgreSQL。
- Docker 使用 `sqlite:///data/sqlite/dsh-connect.db` 时必须持久化 `/data/sqlite`；附件字节仍单独持久化 `/data/attachments`。
- 运行中备份使用 SQLite Online Backup API 或 `VACUUM INTO`，不要直接复制可能尚未包含 WAL 内容的主 DB 文件。停止 Server 后备份则应包含仍然存在的 `-wal` 文件。
- ent 的 SQLite 迁移可能通过临时表完成列修改，因此 schema 升级测试必须覆盖旧版本数据库，不能只验证全新建库。
- 幂等 actor 隔离升级会将旧 `request_id` 全局唯一索引替换为 `(actor_user_id, request_id)` 复合唯一索引。迁移只允许删除过时索引，不删除数据行；旧空 actor Mobile 记录重用 requestId 时失败关闭。
- 当前不提供 PostgreSQL ↔ SQLite 自动数据迁移、双写或同步；切换已有部署需要单独的导出/导入与回滚验证。

## 管理后台 API

管理接口接受两种凭据：

1. `Authorization: Bearer $DSH_CONNECT_BOOTSTRAP_TOKEN` —— 自动化/调试，等价 Owner。
2. `Authorization: Bearer <登录返回的 session token>` —— Web 管理后台。

登录会话令牌同样只存 SHA-256；默认有效期 12 小时，退出即吊销。

| 方法 | 路径 | 最低角色 | 行为 |
|---|---|---|---|
| POST | `/v1/admin/auth/login` | 无 | 邮箱密码登录，返回 `token/expiresAt/user` |
| POST | `/v1/admin/auth/logout` | 已登录 | 吊销当前会话 |
| GET | `/v1/admin/auth/me` | 已登录 | 当前操作者 |
| GET | `/v1/admin/overview` | owner/admin/auditor | 设备/账号计数、活跃会话、prompt 准入趋势、待处理交互与最近 8 条审计；可选 IANA `tz` |
| GET | `/v1/admin/sessions` | owner/admin/auditor | 并发聚合桌面会话元数据与部分失败 warning，不含正文或路径 |
| GET | `/v1/admin/users` | owner/admin/auditor | 用户列表 |
| POST | `/v1/admin/users` | owner/admin | 受信 break-glass 创建用户，不经过邀请或邮箱验证（仅 owner 可建 owner） |
| PATCH | `/v1/admin/users/{id}` | owner/admin | 改非 Owner 账号显示名/密码；角色与状态仅 owner；admin 不能修改 owner |
| DELETE | `/v1/admin/users/{id}` | owner | 删除用户并撤销其会话 |
| GET | `/v1/admin/devices` | owner/admin/auditor | 设备列表（含 `hasToken`） |
| PATCH | `/v1/admin/devices/{id}` | owner/admin | 重命名设备 |
| POST | `/v1/admin/devices/{id}/revoke` | owner/admin | 吊销凭据并断开在线 Connector |
| DELETE | `/v1/admin/devices/{id}` | owner/admin | 删除设备记录 |
| GET | `/v1/admin/audit` | owner/admin/auditor | 审计查询：`action/actor/deviceId/result/from/to/limit/offset` |
| POST | `/v1/admin/pairing-codes` | owner/admin | 生成一次性桌面配对码，返回稳定 `pairingId`；明文仅返回一次 |
| GET | `/v1/admin/pairing-codes` | owner/admin/auditor | 最近 20 个配对码的 `pairingId` 与生命周期状态 |
| POST | `/v1/admin/invitations` | owner/admin | 创建账号邀请；默认 168 小时，允许 1–720 小时；完整邀请码仅本次返回 |
| GET | `/v1/admin/invitations` | owner/admin/auditor | 最近 200 条邀请的尾号、状态、备注和激活/作废元数据，不含明文或 hash |
| POST | `/v1/admin/invitations/{id}/revoke` | owner/admin | 作废待激活邀请；已使用、已过期或已作废不能重复作废 |
| GET | `/v1/admin/mobile-devices` | owner/admin/auditor | 手机设备列表，永不返回令牌 |
| POST | `/v1/admin/mobile-devices/{id}/revoke` | owner/admin | 吊销手机及其访问/刷新令牌 |
| GET/POST | `/v1/admin/policies` | 读含 auditor；写 owner/admin | 访问策略列表/创建 |
| PATCH/DELETE | `/v1/admin/policies/{id}` | owner/admin | 按 revision 更新/删除策略，冲突返回 `conflict` |
| GET | `/v1/admin/users/{id}/access-preview` | owner/admin/auditor | 按用户预览策略可见桌面、工作区和 scopes，不含路径 |
| GET | `/v1/admin/interactions` | owner/admin/auditor | 只读待处理审批/提问及完整核对上下文，不提供 Admin 决定 |
| GET/PATCH | `/v1/admin/approval-policy` | 读含 auditor；写 owner/admin | 远程审批开关、30–86400 秒（最长 1 天）TTL 与 revision 乐观锁；默认 600 秒 |
| GET | `/v1/admin/experts/submissions` | owner/admin/auditor | 旧专家提交历史列表，只读兼容 |
| GET | `/v1/admin/experts/submissions/{releaseId}` | owner/admin/auditor | 旧快照详情，含 rejected/withdrawn |
| POST | `/v1/admin/experts/submissions/{releaseId}/approve` | owner/admin | 旧审核写入口已退役，返回 `method_not_supported` |
| POST | `/v1/admin/experts/submissions/{releaseId}/reject` | owner/admin | 旧审核写入口已退役，返回 `method_not_supported` |
| POST | `/v1/admin/experts/versions/{releaseId}/withdraw` | owner/admin | 旧撤回写入口已退役，返回 `method_not_supported` |
| GET | `/v1/admin/settings` | owner/admin | 只读运行配置、数据库方言/健康与生成时间，不含秘密 |

安全约束：

- 最后一位 **active** Owner 不能被降级、禁用或删除（返回 `conflict`）。Store 在事务内锁定 active Owner 集合并完成检查与写入，避免并发请求同时移除不同 Owner；删除用户及其依赖清理也在同一事务内完成。
- Admin 只能维护非 Owner 账号；Owner 的显示名、角色、状态和密码只能由 Owner 修改，防止通过重置 Owner 密码提权。
- Member 不能通过概览或设备列表读取全局账号、审计、工作区路径或设备指纹。
- 手机有效权限为“（设备所有者派生范围 ∪ 用户所有启用策略）∩ 桌面当前工作区/scopes ∩ 当前用户空间 visibility”。其他用户无策略默认拒绝，mobileDeviceId 不影响权限；策略、桌面授权或 visibility 收窄会关闭相关移动事件流并要求重新鉴权。
- 策略更新和删除使用 revision 乐观锁；策略创建、更新、删除审计的 `details` 记录 before/after 策略内容，不包含密码、Token 或会话正文。
- 登录失败对“邮箱不存在”和“密码错误”返回同一响应，且都会写审计，便于发现暴力破解。
- 已吊销设备不会被断线回调改写回 `offline`（`revoked` 是终态）。
- 配对码属于授权动作，只有 owner/admin 能生成；列表只暴露 `active/used/expired` 状态，明文码不可回读。
- `/v1/pairing/desktop-codes` 与 `/v1/admin/pairing-codes` 共用同一实现，因此两者行为一致。
- 账号邀请与桌面配对是不同凭据和生命周期：邀请只激活一个 Member，不授予设备、空间或 scope，也不能代替桌面配对码。`POST /v1/admin/users` 仍是受信 break-glass 通道，因此不能宣称所有 active 用户均经邀请与邮箱验证。

### 邀请制账号激活 API

管理端邀请生命周期由 Owner/Admin 创建和作废，Auditor 只读。未填写 `expiresInHours` 时默认 7 天，最大 720 小时；每枚邀请码在原子事务中只能消费一次并绑定一个账号。完整邀请码只在创建响应出现，Server 保存 hash 与末四位，列表不返回明文。

以下 `/v1/invitations/*` 是公开凭据交换端点，不要求 Admin session，也不使用 Mobile Token：

| 顺序 | 方法与路径 | 行为 |
|---|---|---|
| 1 | `POST /v1/invitations/validate` | 校验完整邀请码，返回 `invitationId/expiresAt`；无效、已使用、过期和作废分别失败关闭 |
| 2 | `POST /v1/invitations/email-verifications` | 提交 `invitationId/email`，发送 6 位邮箱验证码，返回 `verificationId/email/expiresAt/resendAfterSeconds`；重发间隔 60 秒 |
| 3 | `POST /v1/invitations/email-verifications/{verificationId}/confirm` | 校验邮箱验证码，返回短时 `activationToken` 及其 `expiresAt` |
| 4 | `POST /v1/invitations/activate` | 提交 `requestId/verificationId/activationToken/displayName/password/acceptedTerms/acceptedPrivacy`，原子创建账号并消费邀请 |

激活固定创建 `role=member`、`status=active` 的用户，密码为 8–72 UTF-8 字节（bcrypt 上限），且必须明确接受条款与隐私政策。成功响应与普通 Admin 登录相同，返回新的 Admin session `token/expiresAt/user`；首次创建返回 201。邀请激活不会创建桌面或手机设备、访问策略、工作区授权或 scope。

`requestId` 是同一 verification ID 激活记录上的持久幂等键，并与 verification ID、activation token、显示名称和密码的请求哈希绑定。不同 verification 可以使用相同 requestId。相同验证记录上的相同 `requestId` 和完全相同输入重放时恢复已创建用户、返回 200 和一枚新的 Admin session，不会再次消费邀请或创建第二个账号；该验证记录上的同 ID 不同输入返回 `invitation_activation_conflict`。恢复只允许在 activation token 原有效期内进行，且 Server 会复核当前密码仍与请求密码一致；令牌过期或密码重置后旧请求返回 `invitation_activation_invalid`，不能另签会话。结果不确定的网络重试必须复用原 ID 与原输入，修改输入或重新完成邮箱验证后使用新 ID。

邮箱验证码和 activation token 默认均有效 15 分钟；Server 只保存其 hash。邮件未配置时第二步返回 `invitation_email_unavailable`，SMTP 投递失败返回 `invitation_email_failed`，均不伪装已发送。邀请公开端点另按来源 IP、邮箱等维度限流；该限流是单进程机制，与单实例 Server 边界一致。

Web 激活链接使用 `/activate#code=...` fragment，验证成功后清除 URL 中的邀请码。激活后跳转首台设备引导；Mobile 双端只接受已激活账号的邮箱密码登录，不在 App 内输入邀请码。完整运维与前端说明见 [docs/22](../docs/22-invite-only-beta-implementation.md)。

### 个人自助 API

`/v1/me` 使用 `/v1/admin/auth/login` 签发的 Web 会话，所有资源按当前用户过滤，非本人资源返回 404：

| 方法 | 路径 | 行为 |
|---|---|---|
| GET/POST | `/v1/me/pairing-codes` | 查询本人创建的记录；签发 creator/owner 均为本人的一次性桌面码 |
| GET | `/v1/me/desktop-devices` | 本人桌面与有效共享空间；共享投影不含路径、指纹和凭据状态，`mobileVisible` 默认 true |
| PATCH | `/v1/me/desktop-devices/{id}` | 仅修改本人设备名称 |
| POST | `/v1/me/desktop-devices/{id}/revoke` | 吊销本人 Connector 凭据并断连，不删除 DSH 会话 |
| PUT | `/v1/me/desktop-devices/{id}/workspaces/{workspaceId}/mobile-visibility` | 严格 `{visible:boolean}`，设置当前账号的移动空间展示 |
| GET | `/v1/me/mobile-devices` | 本人手机登录设备 |
| POST | `/v1/me/mobile-devices/{id}/revoke` | 吊销本人指定手机的全部移动凭据 |

个人配对码在消费事务中把 owner 写入 Device，Connector 不能自报归属；所有者必须仍为 active，`pair.challenge.ownerAccount` 向桌面展示目标账号供核对。旧 Admin/bootstrap 配对码保持未归属。设备有效用户范围为“所有者派生范围 ∪ enabled AccessPolicy”，再与 Connector 当前 spaces/scopes 和当前用户 visibility 求交集。visibility 不是授权来源，隐藏后列表、直接 session API、附件、事件和 interaction audience 都失败关闭；写命令在 WSS 提交前复核并与 visibility 更新通过读写锁串行化，Connector-backed 读取在响应前再次鉴权。共享用户有独立偏好和 display-safe Web 恢复入口，恢复不扩大原权限。

## P0 会话 API（不变）

以下接口只接受 bootstrap token：

| 方法/通道 | 路径 | 行为 |
|---|---|---|
| POST | `/v1/pairing/desktop-codes` | 创建一次性 10 分钟配对码 |
| GET | `/v1/devices` | 公开设备 DTO（不含令牌/hash） |
| GET | `/v1/sessions?deviceId&workspaceId&timeoutMs` | 路由 `session.list` |
| POST | `/v1/sessions` | 路由 `session.create` |
| GET | `/v1/sessions/{id}/page?deviceId&cursor&limit` | 路由 `session.page`，limit 1–200 |
| POST | `/v1/sessions/{id}/prompt` | 路由 `session.prompt` |
| POST | `/v1/sessions/{id}/cancel` | 路由 `session.cancel` |
| GET WS | `/v1/events/ws` | follow 并中继事件 |
| GET WS | `/v1/connector/ws` | Connector 配对、认证、命令/事件单连接（唯一免管理鉴权通道） |

Connector 配对链路会向 stderr 输出 `connector connected`、`pair.start received/waiting_desktop_authorization`、`pair.authorize received/completed` 及错误码日志。日志只包含 requestId、deviceId、数量与错误等白名单字段，不记录配对码、token/hash、Authorization、原始帧或工作区路径。配对数据库操作受 `CommandTimeout`（默认 15 秒）约束，内部错误返回 `internal_error`，不会误报为配对码无效。

`session.create`、普通 `session.prompt`、`session.model.select` 及历史 `session.expert.prompt` 的 `requestId` 都在同一持久幂等表中。Mobile 记录和进程内 flight 按 `actorUserId + requestId` 隔离，Connector/Host 使用 `mob_ + SHA-256(actorUserId + NUL + requestId)` 前 16 字节 hex 的 wire ID，Server 返回前映射回原始 requestId；不同用户不会互相重放或冲突，queue.list 也会按持久记录反映射本人请求。历史空 actor Mobile 记录无法证明归属时返回冲突，不重放也不盲目重发；bootstrap/Connector 旧命名空间保持兼容。旧专家新请求已退役：Router 先匹配历史同 ID 的 method/device/params，确定结果原样回放（含曾 accepted），旧 `outcome_unknown` 原样保留、不重新下发；异参冲突；同 ID 在途请求等待既有 flight；**仅新请求**返回 `method_not_supported`。其他方法按既有持久幂等语义并发去重，同一 actor 的 requestId 不得混用不同命令，模型选择的 sessionId/workspaceId/provider/model/reasoningEffort 进入哈希。

旧 `session.expert.prompt` 不再从持久 `outcome_unknown` 执行恢复写入；原未知结果保留以供只读核对，不得用新 requestId 重发。普通 prompt 和其他命令的幂等/错误语义保持原状。

Admin 概览的 prompt 指标只统计幂等表中 `method=session.prompt`、无错误且已完成准入的唯一记录；同一 requestId 重试不重复计数，未提交的离线请求不落记录。该指标表示 Connector 成功响应的唯一 prompt 准入数，不表示 Turn 已完成。

## 手机用户登录与访问 API

手机通过已激活或受信运维创建的账号邮箱和密码登录，设备身份只管理移动凭据，不共享桌面 Connector 凭据。邀请码不在 App 内使用，也不构成移动登录或授权凭据。Web 管理后台的 **手机设备** 页面（`/mobile`）负责查看登录设备和吊销凭据：

| 方法/通道 | 路径 | 行为 |
|---|---|---|
| POST | `/v1/mobile/auth/login` | 无 Bearer；校验用户邮箱/密码并创建设备移动令牌，连续失败限流 |
| POST | `/v1/mobile/auth/refresh` | 原子轮换 Access/Refresh Token，旧 refresh 立即失效 |
| POST | `/v1/mobile/auth/logout` | 使用手机 Access Token 吊销当前登录设备 |
| GET | `/v1/mobile/me` | 返回当前登录设备与所属用户 |
| GET | `/v1/mobile/access` | 返回用户策略与 Connector 当前授权交集后的桌面、工作区和动作 |
| GET | `/v1/mobile/devices` | 返回本人 owned 桌面安全摘要与可见/总空间数；全隐藏仍保留，不含路径、指纹或凭据 |
| GET | `/v1/mobile/workspaces` | 用户有效工作区目录 |
| GET | `/v1/mobile/sessions` | 聚合授权桌面会话；离线桌面返回 warning |
| POST | `/v1/mobile/sessions` | 创建会话，需 `prompt`，沿用独立 requestId 幂等 |
| GET | `/v1/mobile/sessions/{id}/messages` | 稳定 transcript，需 `read`；WSS 断开时的兜底 |
| GET | `/v1/mobile/workspaces/{id}/model` | 新建会话草稿的可用模型目录，需 `read`；不创建会话、不读投影或激活 Agent |
| GET | `/v1/mobile/sessions/{id}/model` | 当前会话模型与可用目录，需 `read`；不激活冷 Agent |
| GET | `/v1/mobile/sessions/{id}/preset` | 当前 Agent 预设，需 `read`；仅 sequenced 的 standard/cordis 为 ready，其余为 unknown，缺失会话返回 404 |
| GET | `/v1/mobile/devices/{deviceId}/experts?workspaceId=...` | 旧专家目录已退役，原权限检查后返回 `method_not_supported` |
| GET | `/v1/mobile/sessions/{id}/expert` | **保留**旧会话只读专家投影与 `unknown`，需 `read`；双壳据此拒绝对旧选中/未决会话发普通 prompt |
| POST | `/v1/mobile/sessions/{id}/expert/prompt` | 旧专用发送已退役；新 requestId 返回 `method_not_supported`，已持久的 accepted/unknown 结果按原 ID 回放、不落普通 prompt |
| POST | `/v1/mobile/sessions/{id}/model` | 只切换当前会话模型，需 `prompt`，持久幂等 |
| GET | `/v1/mobile/events/ws` | 需用户有效 `read`；compact follow 并过滤原始工具 payload |
| POST | `/v1/mobile/sessions/{id}/prompt` | 发送提示词，需 `prompt`，沿用 requestId 幂等 |
| POST | `/v1/mobile/sessions/{id}/cancel` | 取消当前 Turn，需 `cancel` |
| GET | `/v1/mobile/interactions` | 用户可回答的待处理审批/提问，需 `approve` |
| POST | `/v1/mobile/interactions/{id}/decision` | 一次性提交审批或提问答案，转发给 Connector |
| GET | `/v1/admin/mobile-devices` | 登录设备管理列表 |
| POST | `/v1/admin/mobile-devices/{id}/revoke` | 管理员吊销单台登录设备 |

会话列表对授权桌面最多并行查询 4 台，单台失败保留其他桌面的会话并附 `warnings`。Mobile 与 Admin 的 `session.list` 向新 Connector 显式请求含 WebSocket 结果信封的安全字节预算，在最多 21 秒、128 页内收齐同一个短期快照后才向客户端返回；每页与最终返回前重验授权，错误页或撤权不返回先前已经收到的部分列表。旧 Connector 不返回 `nextCursor` 时仍视作完整单页；过大或超限返回明确 warning，不增大全局 WSS 帧上限。排查慢查询时，Server 的 `mobile session.list` 日志记录设备 ID 与请求 ID 的 SHA-256 短摘要、阶段、耗时和固定错误分类；实际发送命令的 `connector session.list` 日志还记录本进程连接代次。不记录会话正文、设备名、原始 requestId 或 Connector 返回的错误文本。Connector WebSocket 对桌面反向请求最多同时处理 16 个，超限关闭连接，避免拖住同连接的 `session.list` 结果帧。

安全约束：

- 密码只用于当次登录，不持久化；Access/Refresh Token 明文只返回一次，数据库只保存 SHA-256 hash。
- 未知邮箱和错误密码统一返回 `unauthorized`；限流键只包含来源 IP 与规范化邮箱，不包含密码。
- 手机被禁用、吊销或 refresh 已过期时，`/v1/mobile/me` 与 refresh 都失败关闭。
- 登录不代表获得桌面权限。有效权限来自所有者派生范围与 enabled 策略的并集，再与桌面当前 Workspaces/Scopes 及本人 visibility 求交集，同一用户所有手机结果相同。
- 不再存在手机配对码、逐手机访问申请或 `mobile.access.list` / `mobile.access.decide` RPC。
- `pair.updateGrants` 仍允许桌面 Connector 显式更新自己的 workspace/scope；Server 校验动作词汇并写审计，移动权限随交集立即收窄。
- 会话列表、create、transcript、模型、prompt、cancel、interactions 和附件每次都校验用户有效权限；Connector 再校验桌面授权、会话真实归属或审批答案，形成双重 fail-closed。
- 待处理审批只存在内存中，Server 重启或 Connector 断连即清空；同一 interaction 在 Server 内用 CAS 预留，避免重复消费。
- 手机 logout、管理员吊销手机、用户被禁用或删除时，Server 关闭对应移动事件流。策略和桌面授权收窄同样立即断流并重新鉴权。
- **移动 Access Token 不能访问调试接口。** 移动端仅使用受用户策略约束的 `/v1/mobile/*` API。

## 移动端附件

会话中"交付/返回"的文件由 Connector 声明（不含路径、不含字节），随 transcript 下发；手机点开时再由 Connector 按桌面侧校验读盘并上传，手机通过独立 HTTPS 端点取图。**路径永不出桌面，字节不进 WSS/JSON。**

| 端点 | 调用方 | 说明 |
|---|---|---|
| `GET /v1/mobile/attachments/{attachmentId}` | App | `200` 字节（带 `ETag`，支持 `If-None-Match` → `304`）；`202` 正在拉取（`Retry-After`）；`409` 桌面侧失败（带 `errorCode`）；`403` 用户权限失效；`404` 未知/过期；`413` 超限 |
| `GET /v1/mobile/attachments/{attachmentId}/preview` | App | PDF 直接 inline 返回；Office 经独立 Worker 转 PDF。`202` 区分 `fetching/converting`，`503 preview_unavailable`、`415 preview_unsupported`、`409 preview_failed`；预览缓存不改变原附件状态 |
| `POST /v1/connector/attachments/{attachmentId}` | Connector | `application/octet-stream`，device token 认证；`X-DSH-Attachment-{Session,Bytes,Sha256}` 必须与行内归属和 body 一致 |

实现要点：

- **学习式索引**：Server 在处理 `GET /v1/mobile/sessions/{id}/messages` 时把 Connector 返回的 `attachments` upsert 进 `session_attachments`；未被学习过的 id 一律 `404`，从源头阻断枚举。
- **反向授权**：下载端点只按行内记录的 device/workspace/session 校验用户有效权限，不信任手机提交的任何归属参数。
- **状态由 Server 拥有**：Connector 只报 `known`，`fetching/ready/failed/unavailable` 与 `sha256` 由 Server 推进；`ready` 不会因新的 transcript 回落，传输/上传产生的 `failed` 也不会被普通轮询重置成 `known`，只有移动 GET 会显式触发重试。Server 启动时会把上一进程遗留的 `fetching` 恢复为 `known`，避免永久等待已消失的命令。
- **字节与元数据分离**：内容寻址写 `DSH_CONNECT_ATTACHMENT_DIR/<sha[0:2]>/<sha>`，DB 只存引用；上传先写临时文件再 rename，避免半成品。Docker 镜像默认使用可写的 `/data/attachments`，Compose 必须挂载 `dsh-connect-attachments` 持久卷。
- **上传后的长度一致性**：已有摘要的附件，大小以该摘要对应的 blob 索引为准，后续 transcript 声明不能覆盖。会话刷新会修复旧版本覆盖过的长度（包括零字节文件）；更新带摘要条件，避免与并发上传完成互相覆盖。升级后关闭旧预览、刷新会话，再重新打开附件；无需删除文件或清空缓存。
- **就绪通知**：上传成功后向该 `(deviceId, sessionId)` 广播 `attachment.ready`（仅元数据），App 立即重载而不轮询。
- **失败关闭**：Connector 侧路径必须落在会话工作区内（默认拒绝工作区外交付）、拒绝 final symlink、命中敏感名单直接拒绝、并在读盘前重新 `stat` 比对基线，变化返回 `attachment_changed` 且不发送内容。
- **预览隔离**：主 Server 不执行 LibreOffice。`DSH_CONNECT_PREVIEW_WORKER_URL` 与独立 `DSH_CONNECT_PREVIEW_WORKER_TOKEN` 同时配置后，才把已授权 blob 发给独立 Rust Worker（`server-rs/crates/preview-worker`）；Worker 使用固定扩展名白名单、临时目录、无 Shell 的命令执行、输入/输出上限和超时。预览 PDF 按原文件摘要与转换版本派生缓存键，原子写入 `AttachmentDir/previews`。

独立 Rust Worker 使用同一组 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`、`DSH_CONNECT_PREVIEW_TIMEOUT`、`DSH_CONNECT_MAX_PREVIEW_BYTES` 配置，并通过 `DSH_CONNECT_PREVIEW_LISTEN_ADDR` 设置监听地址（默认 `127.0.0.1:8788`，容器可改为 `0.0.0.0:8788`）。`DSH_CONNECT_PREVIEW_CONCURRENCY` 默认 `2`，限制 LibreOffice 进程数且排队同样受转换超时约束；`DSH_CONNECT_PREVIEW_SOFFICE` 可显式指定可执行文件，空时依次查找 `soffice`、`libreoffice`。转换子进程仅获得最小环境白名单，不继承 Worker Token。`GET /healthz` 返回无敏感信息的 `200`，正文为 `ok\n`；转换入口仅接受带共享 Bearer Token 的 `POST /convert` 原始字节。

移动端支持图片、MD/TXT/PDF 应用内预览，Office 文档依赖上述可选 Worker；手机上行需启用 `DSH_CONNECT_ATTACHMENTS=readwrite`，并由用户策略和桌面当前授权共同为该工作区提供 `prompt` 权限。基础配置项见 `.env.example` 的 `DSH_CONNECT_ATTACHMENT*` 与 `DSH_CONNECT_PREVIEW*`（默认单文件 20 MiB，blob 目录总量 2 GiB，blob TTL 168h，预览 PDF 50 MiB，转换 90 秒）。

已知未实现：blob 与预览派生 PDF 的 TTL/容量定时回收任务（当前仅记录 TTL 配置，不主动删除过期文件）。手机上行需启用 `DSH_CONNECT_ATTACHMENTS=readwrite`，并由用户策略和桌面当前授权共同为该工作区提供 `prompt` 权限。

## 数据模型（ent schema）

| 表 | 用途 |
|---|---|
| `pairing_codes` | 一次性配对码 hash、可选 creator/owner 与消费状态 |
| `invitations` | 一次性账号邀请 hash、尾号、有效期、激活账号与作废元数据 |
| `invitation_verifications` | 邀请×邮箱的验证码 hash、失败次数、activation token hash、消费状态与激活 requestId/请求哈希 |
| `devices` | 设备身份、可选 ownerUserId、授权工作区/scope、令牌 hash、在线状态 |
| `idempotency_records` | `session.create` / `session.prompt` / `session.model.select` 持久幂等结果，按 actorUserId+requestId 唯一 |
| `mobile_workspace_preferences` | 用户×设备×空间的移动展示设置；独立存储，不被 Connector grant 更新覆盖 |
| `audit_entries` | 只追加审计，按 `occurred_at`/`device_id`/`action` 建索引；可选 details 保存策略 before/after |
| `access_policies` | 用户关联、启用状态、桌面×工作区×scope 规则与 revision |
| `approval_policies` | 单例远程审批开关、TTL 与 revision |
| `users` | 管理账号（owner/admin/member/auditor） |
| `admin_sessions` | 浏览器登录会话 token hash |
| `mobile_pairing_codes` | 历史遗留手机配对码数据；新登录流程不读写，仅保留表避免破坏性迁移 |
| `mobile_devices` | 手机登录设备身份、平台、Access/Refresh Token hash、过期与吊销状态 |
| `mobile_access_grants` | 历史遗留逐手机授权数据；不再参与有效权限计算，仅保留表避免破坏性迁移 |
| `session_attachments` | 会话声明的文件元数据：归属、来源、状态、digest、过期时间（不含路径与字节） |
| `attachment_blobs` | 按 sha256 去重的 blob 索引，字节存 `DSH_CONNECT_ATTACHMENT_DIR` |
| `experts` | 旧专家根历史身份与原提交设备；当前不再接受新增旧提交 |
| `expert_releases` | 旧不可变 manifestJson/sha256 与审核历史；暂留供只读核对，非新本机 AI 创建专家目录 |

旧专家 role-only v1/v2 manifest 校验、原始摘要与审核/撤回事实仍供受原权限保护的历史读取；Connector reverse `expert.submission.create`、`expert.catalog.list/get`、Admin 审核写与移动专用发送均已停写。新专家 AI 创建/逐条调用保存在桌面 Connector 独立目录，由 `dshc-expert-*` Skill 提供，不进入 Server 旧表。Server 尚未执行数据库表清理或自动迁移，历史 Session Log 和审计不改写；永久清理须单独确认数据范围、备份与恢复计划。

修改 schema 后重新生成：

```sh
make ent-gen
```

`make ent-gen` 里的生成器版本必须与 `server/go.mod` 中的 `entgo.io/ent` 保持一致；两处不一致会产出与运行时版本不匹配的代码。

目前 ent 依赖指向 master 快照 `v0.14.7-0.20261014065818-8037bc89bcab`（伪版本），因为正式版尚未包含 Go 1.27 支持：ent v0.14.6 的生成器使用 x/tools v0.51.0，无法解析 Go 1.27 的导出数据格式，在 Go 1.27 工具链下执行代码生成会报 `internal error: package "context" without types was imported`。上游修复见 [PR #4530](https://github.com/ent/ent/pull/4530)，该修复将 x/tools 升级至 v0.52.0，因此需要先于正式版使用。

`entgo.io/ent` 发布含该修复的正式版本（v0.14.7 或更高）后，应执行：

```sh
go -C server get entgo.io/ent@<正式版本>
```

随后同步修改 Makefile 中 `ent-gen` 的版本号，重跑 `make ent-gen` 与 `make vet test-server`，并移除本节关于伪版本的说明。生成代码在该版本会一并出现模板变化（字段 setter 移入实体包的 `mutation.go`、`*_delete.go`/`*_update.go` 改用 `mutation.Predicates()`），属于预期 churn。

## 测试

```sh
gofmt -w ./cmd ./internal
make test-server   # 同一套用例依次运行 PostgreSQL 与 SQLite

# 直接运行单项测试时默认 PostgreSQL，也可显式选择：
DSH_CONNECT_TEST_DATABASE_DIALECT=sqlite go test ./...
```

`internal/dbtest` 按 `DSH_CONNECT_TEST_DATABASE_DIALECT` 选择数据库。PostgreSQL 通过 `internal/pgtest` 自动拉起一个临时 PostgreSQL 18 容器（整个测试二进制共享一个容器，每个测试拿到独立数据库），结束后清理；SQLite 为每个测试创建独立临时文件，不需要 Docker。

- 复用已有 PostgreSQL 实例：设置 `DSH_CONNECT_TEST_DATABASE_URL`。
- CI 中要求必须跑 PostgreSQL 测试：设置 `DSH_CONNECT_REQUIRE_PG=1`，缺少 Docker 时失败而非跳过；SQLite 测试始终需要执行。
- `make test-e2e` 也会分别运行 PostgreSQL 与 SQLite。SQLite E2E 使用独立临时文件；PostgreSQL 可用 `DSH_CONNECT_E2E_DATABASE_URL` 指定独立业务数据库，不能使用共享开发库或 pgtest 维护库。

集成测试覆盖：桌面配对码一次性消费与过期、显式桌面授权、设备令牌重连、工作区越权拒绝、七类会话命令、create/prompt 并发与持久幂等、持久事件与临时流、慢消费者、离线快速失败、数据库重开后的持久性、**明文令牌不落库**，以及管理 API 的登录、角色隔离、最后 Owner 保护、设备吊销断连与审计记录。手机链路额外覆盖邮箱密码登录、失败限流、令牌轮换、手机登出、管理员吊销、用户删除清理、同账号多手机继承用户策略、无策略默认拒绝、策略与 Connector 收窄后的全设备收紧、工作区过滤、移动创建与 prompt 幂等、模型目录与会话级选择、模型选择持久重放、Server 重启恢复、撤销后失败关闭、transcript、审批一次性决定和跨手机附件隔离。

## 退出

SIGINT/SIGTERM 会关闭 Connector/App WebSocket、停止接收新请求、执行最长 10 秒的 HTTP 优雅退出，并关闭数据库连接池。

# DSH Connect 邀请制内测实现说明

- 文档状态：当前实现说明
- 日期：2026-12-20
- 范围：Rust Server（`server-rs`）、Web Admin、iOS/Android Mobile、HarmonyOS Mobile
- 边界：邀请制账号激活；不是公开无邀请注册，也不改变桌面配对和访问授权协议

## 1. 已实现范围与角色

邀请用于把一名受邀访客转化为 `active` 的 Member。Owner/Admin 负责邀请管理，Auditor 只有读取权限，Member 不能进入全局邀请管理页。

| 操作 | Owner | Admin | Auditor | Member |
|---|---|---|---|---|
| 创建邀请 | 允许 | 允许 | 拒绝 | 拒绝 |
| 查看邀请列表 | 允许 | 允许 | 允许，只读 | 拒绝 |
| 作废待激活邀请 | 允许 | 允许 | 拒绝 | 拒绝 |

邀请默认有效 168 小时（7 天），创建时可设 1–720 小时。每枚邀请码只能消费一次并绑定一个账号，状态为 `active`、`redeemed`、`expired` 或 `revoked`。作废只阻止后续激活，不撤销已创建账号或既有会话。

## 2. 管理 API 与秘密保存

| 方法 | 路径 | 权限 | 行为 |
|---|---|---|---|
| POST | `/v1/admin/invitations` | Owner/Admin | 创建邀请；可选 `expiresInHours/internalNote`；返回邀请元数据和完整邀请码 |
| GET | `/v1/admin/invitations` | Owner/Admin/Auditor | 返回最近 200 条邀请，按创建时间倒序 |
| POST | `/v1/admin/invitations/{invitationId}/revoke` | Owner/Admin | 作废仍处于待激活状态的邀请 |

完整邀请码只在创建响应中出现一次。Server 保存邀请码 SHA-256 hash 和末四位，列表只返回尾号、状态、内部备注、创建/过期时间、激活账号和作废元数据，不返回邀请码明文或 hash。Web 创建成功弹窗关闭后也丢弃前端持有的明文，不能从列表恢复。

## 3. 公开激活链路

以下端点不需要 Admin session 或 Mobile Token：

```text
POST /v1/invitations/validate
  → POST /v1/invitations/email-verifications
  → POST /v1/invitations/email-verifications/{verificationId}/confirm
  → POST /v1/invitations/activate
```

1. **验证邀请码**：`validate` 接收完整 `code`，返回 `invitationId/expiresAt`。无效、已使用、已过期和已作废分别返回明确错误，不创建账号。
2. **发送邮箱验证码**：提交 `invitationId/email`，Server 创建或更新该邀请与邮箱组合的验证记录，发送 6 位数字验证码，返回 `verificationId/email/expiresAt/resendAfterSeconds`。同一组合重发至少间隔 60 秒，重发会使旧验证码和未使用的 activation token 失效。
3. **确认邮箱**：向 `confirm` 提交 6 位验证码。成功后返回 `activationToken` 及其过期时间；Server 只保存 token hash。
4. **激活账号**：提交 `requestId`、`verificationId`、`activationToken`、显示名称、8–72 UTF-8 字节密码（bcrypt 上限），以及 `acceptedTerms=true` 和 `acceptedPrivacy=true`。Server 在一个事务内复核验证记录和邀请状态、创建用户、绑定邀请并标记消费。

激活固定写入 `role=member`、`status=active`，随后返回与 Admin 登录相同的 `token/expiresAt/user`。这枚 token 是 Web Admin session，不是 Mobile Access Token，也不是桌面 Connector 凭据。

### requestId 幂等

首次激活使用客户端生成的稳定 `requestId`。幂等记录归属于当前 verification ID，Server 同时保存由 verification ID、activation token、显示名称和密码计算的请求哈希：

- 首次成功返回 201，并创建一枚 Admin session。
- 同一 verification ID 上，相同 `requestId`、activation token 和完全相同账号输入的重放返回 200，恢复同一个用户并创建新的 Admin session，不重复创建账号或消费邀请；不同 verification 可以使用相同 requestId。
- 同一 verification ID 上，相同 `requestId` 搭配不同输入返回 `invitation_activation_conflict`，不会按新请求执行。

网络结果不确定时，必须复用原 `requestId` 和原输入重试。用户修改显示名称、密码或重新完成邮箱验证后，应开始新的激活请求；Web 在相应输入变化时重置本地 requestId。

恢复重放只允许在 activation token 原有效期内进行，并且当前账号密码仍须与请求密码一致。令牌过期或管理员重置密码后，原始激活请求返回 `invitation_activation_invalid`，不能继续签发新的 Web session。

## 4. 邮件配置与默认关闭行为

TOML 配置 `invitation_email_mode` 默认是 `"disabled"`（`AppConfig` 只读取 `--config` 指定的 TOML 文件，不用环境变量覆盖 Server 业务配置；示例见 [config.example.toml](../server-rs/config.example.toml)）。此模式下：

- 创建、列表、作废邀请和公开 `validate` 正常工作。
- `POST /v1/invitations/email-verifications` 返回可重试的 `invitation_email_unavailable`。
- 无法取得有效 activation token，因此不能完成公开激活。
- Server 不把验证码写入响应或日志，也不提供跳过邮箱验证的公开回退。

启用真实激活流程时在 TOML 中设置 `invitation_email_mode = "smtp"`，并按需配置以下键（完整校验逻辑见 [config.rs](../server-rs/crates/infrastructure/src/config.rs)）：

| TOML 键 | 默认值 | 说明 |
|---|---|---|
| `invitation_email_mode` | `"disabled"` | `"disabled"` 或 `"smtp"` |
| `invitation_code_ttl_seconds` | `900` | 邮箱验证码有效期（秒），正整数（`> 0`） |
| `invitation_activation_ttl_seconds` | `900` | 邮箱确认后 activation token 有效期（秒），正整数（`> 0`） |
| `invitation_smtp_address` | 空字符串 | SMTP `host:port`，`smtp` 模式必填 |
| `invitation_smtp_tls` | `"starttls"` | TLS 模式：`"starttls"`、`"implicit"`、`"off"` |
| `invitation_smtp_username` | 空字符串 | SMTP 用户名；与密码必须同时设置或同时留空 |
| `invitation_smtp_password` | 空字符串 | SMTP 密码；只写入权限受限的本地 `config.toml`，不要提交秘密 |
| `invitation_smtp_from` | 空字符串 | 发件邮箱，`smtp` 模式必填 |
| `invitation_smtp_timeout_ms` | `15000` | SMTP 连接和读写超时（毫秒），正整数（`> 0`） |

TLS 模式语义：

- `starttls`：先连接 SMTP，再强制升级 STARTTLS；服务端不支持时发送失败。
- `implicit`：从 TCP 连接建立时使用 TLS。
- `off`：不启用 TLS 的明文 SMTP，只用于明确受控的可信环境；配置了用户名/密码时，Rust 端仅允许发往 `localhost`、`127.0.0.1` 或 `::1`，对非本机地址会在发送认证前失败关闭。

`starttls` 和 `implicit` 最低使用 TLS 1.2。地址或发件人非法、用户名/密码未成对配置等无效 SMTP 配置会导致 Server 启动失败；实际投递失败时公开接口返回 `invitation_email_failed`，不会伪报验证码已发送。

## 5. Web 入口与首台设备引导

管理页面是 `/invitations`。创建成功后可以复制完整邀请码或以下激活链接：

```text
https://<admin-origin>/activate#code=<完整邀请码>
```

邀请码位于 fragment，不作为 HTTP query 发给 Server。激活页兼容读取旧 query 中的 code，但新生成的链接只使用 fragment；邀请码验证成功后通过 history replace 清除地址中的 code，避免其继续留在浏览器历史或后续 URL 中。生产环境仍必须使用 HTTPS，并只通过受邀人可信任的分发渠道发送完整邀请码。

`/activate` 三步界面依次完成邀请码、邮箱验证和账号设置。成功后保存 Admin session，跳转 `/my/devices?guide=first-device`，显示首台设备提示并自动打开桌面配对向导。

邀请码与桌面配对码是两种独立凭据：邀请只建立 Member 身份，不授予设备、工作区/空间、`read/prompt/cancel/approve/speech` scope，也不创建手机登录设备。用户仍需在个人工作台生成桌面配对码，并由桌面 Connector 明确确认空间与动作。

## 6. Mobile 双端边界

iOS/Android 和 HarmonyOS 的登录页只接受 Server 地址、已激活账号邮箱和密码。首次使用必须先在浏览器完成 Web 激活，再回 App 登录；App 内不输入邀请码，也不提供无邀请注册。

移动登录获得的是独立手机设备身份与 Access/Refresh Token。账号可见范围仍由设备所有权或共享访问策略、Connector 当前授权和本人空间展示设置共同决定，邀请激活不扩大其中任何一项。

## 7. 运维例外与未实现项

`POST /v1/admin/users` 保留为 Owner/Admin 的受信 break-glass 运维通道，可在没有邀请码和邮箱验证的情况下直接创建 active 用户。它用于可信运维，不是公开注册端点。由于该通道与 Owner 引导仍然存在，不能宣称系统内所有 active 用户都经过邀请和邮箱验证。

当前仍未实现公开无邀请注册和找回密码。邀请制激活不等同完整公开 SaaS 上线；公开运营所需的配额、数据保留和进一步滥用治理仍按 [docs/21](21-personal-saas-product-optimization.md) 的公开阶段边界单独验收。

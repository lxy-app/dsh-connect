# DSH Connect

[![CI](https://github.com/lxy-app/dsh-connect/actions/workflows/ci.yml/badge.svg)](https://github.com/lxy-app/dsh-connect/actions/workflows/ci.yml)

DSH Connect 让你在手机上继续桌面的 DeepSeek Harness（DSH）会话。离开电脑后，可以查看 Agent 的进度、发送下一条指令，或在需要确认时处理审批和提问。Agent 在桌面执行，Connector 主动连接自托管的 Server，桌面无需开放入站端口。

普通用户可以在 Web 个人工作台自助配对并管理自己的桌面，手机登录同一账号即可按桌面授权使用，无需管理员再配置策略。管理员仍可统一分配设备、配置跨用户访问策略和查看审计。桌面用户决定开放哪些工作区，以及能否读取、发送指令、停止执行或处理审批。

当前账号入口支持邀请制内测：Owner/Admin 签发一次性邀请码，受邀用户在 Web 完成邮箱验证并设置密码，再以固定为 `active` 的 Member 账号接入自己的桌面。公开无邀请注册和找回密码尚未实现。

## 产品界面

一套自托管链路，把桌面 DSH 会话安全延伸到手机：桌面保留最终授权，手机随时接手，后台统一治理。

<table>
<thead>
<tr>
<th width="33%"><strong>移动端</strong></th>
<th width="33%"><strong>桌面 Connector</strong></th>
<th width="33%"><strong>管理后台</strong></th>
</tr>
</thead>
<tbody>
<tr>
<td width="33%"><img src="docs/images/redacted/mobile-chat.png" width="100%" alt="移动端会话页：实时进度、Markdown 回复与内联审批卡片"></td>
<td width="33%"><img src="docs/images/redacted/desktop-connector.png" width="100%" alt="桌面 Connector 面板：按工作区和动作授权手机访问"></td>
<td width="33%"><img src="docs/images/redacted/admin-overview.png" width="100%" alt="管理后台概览：在线设备、活跃会话、指令趋势与待处理审批"></td>
</tr>
<tr>
<td width="33%" align="center">继续会话，就地审批</td>
<td width="33%" align="center">按工作区与动作逐项放权</td>
<td width="33%" align="center">设备、策略与审计一处掌握</td>
</tr>
</tbody>
</table>

**移动端 · 把桌面 Agent 装进口袋。** 实时查看进度、继续对话，离开电脑也能推进任务。

- **会话**：按工作区浏览，运行中的回复实时更新，连接中断时自动回退轮询。
- **推进**：发送或排队指令，切换模型与推理强度，按权限停止当前轮次。
- **本机专家**：会话与新建会话可给单条消息选择桌面已保存的本机专家；手机只提交精确 `name`/revision，由 Connector 复核修订并生成指令，版本变化或不可用时保留草稿且不降级为普通助手。
- **审批**：一次性审批与提问就地处理；新版 Server 按审批策略 TTL（默认 600 秒，扣除 1 秒传输裕量）确定手机应答窗口，窗口结束未作答时先撤回手机卡片再交回桌面（仅旧版无 TTL 的 Server 使用最长 6 秒的回退 grace 窗口）。
- **语音**：按住说话转写，回复可朗读，支持系统语音、火山 Agent Plan，或可选的 DSH 原生语音。DSH 原生模式由桌面 Connector 调用 Host 的完整录音识别与回复朗读，手机分片上传录音并逐帧拉取音频；需桌面和用户策略同时授予 `speech`，费用使用桌面 Host 凭据。

**桌面 Connector · 明确开放桌面边界。** 桌面决定可开放的工作区和动作；设备所有者权限与后端共享策略共同决定每个账号实际获得的范围。

- **范围授权**：首次接入默认“查看并推进”（`read + prompt + cancel`），也可切换“仅查看”；远程审批 `approve` 和语音 `speech` 默认关闭，工作区不默认全选。保存后立即生效；开启 `speech` 即明确允许使用桌面 DSH 凭据进行语音识别和合成。
- **用户访问**：通过个人配对码接入的桌面自动归属当前账号，所有者无需访问策略即可按桌面开放范围使用；跨用户共享仍按账号策略配置。同一用户的所有登录手机继承相同权限，策略或桌面范围收窄即时生效。
- **安全边界**：桌面只发起出站 WSS，无需公网入站端口；Host API 兼容 DSH `^0.4.1-alpha.1`。
- **本机专家**：在 DSH Connect「AI 资产 → 专家管理」输入自然语言需求，由独立 Agent 生成 JSON/角色 MD 候选，用户预览并确认后保存到本机；桌面会话输入栏「＋ 专家」及手机已授权工作区的专家选择均只对当前消息生效，手机由 Connector 复核后生成指令。旧 `/expert` 命令、旧组织审核写入已进入退役，未清旧数据。

**Web 控制台 · 个人自助接入，团队统一治理。** 普通用户管理自己的设备和空间，管理员负责共享策略与审计。

- **内测邀请**：Owner/Admin 在“内测邀请”创建、查看和作废邀请，Auditor 只读；受邀用户在公开激活页验证邀请码与邮箱，完整邀请码仅在创建时显示一次。
- **个人工作台**：Member 在“我的设备”生成配对码、重命名或解除自己的桌面，并按空间设置是否在本人所有手机上展示；隐藏不影响桌面和其他用户，也可随时恢复。
- **登录设备**：用户可查看并吊销本人的手机登录凭据，无需管理员介入。
- **设备**：桌面 Connector 配对、吊销和重命名；手机登录设备查看与吊销，一次性桌面配对码带有效期。
- **策略**：按成员、桌面和工作区组合访问范围，并支持用户视角预览。
- **审批**：远程审批开关与 TTL；只读会话元数据、待处理请求和完整审计记录。
- **历史专家审计**：旧专家审核页面和写入入口已下线；Server 保留受原权限约束的历史详情与审计，待另行确认备份及不可逆清理。

> 截图使用本地演示数据，来源与边界见[截图说明](docs/images/README.md)。可打开[交互原型](prototype/dsh-connect-prototype.html)体验完整流程，或访问[官网](https://lxy.app/dsh-connect/)。

## 使用指南

| 你要做什么 | 从这里开始 |
|---|---|
| 团队已有服务，要从手机打开桌面上的会话 | [首次连接与日常使用](#首次连接与日常使用) |
| 准备一台主机，供桌面和手机连接 | [使用 Docker Compose 部署](#使用-docker-compose-部署) |
| 从源码把 App 装到自己的设备 | [编译并安装手机端](#编译并安装手机端) |
| 了解各平台能做什么 | [当前功能与平台支持](#当前功能与平台支持) |
| 在本地开发或运行测试 | [本地开发](#本地开发) · [验证](#验证) |

完整步骤及按症状排障见[官网用户手册](https://lxy.app/dsh-connect/docs/)。

### 首次连接与日常使用

1. **激活受邀账号。** Owner/Admin 在 Web“内测邀请”创建邀请，有效期默认 7 天，可设为 1–720 小时；完整邀请码和激活链接只显示一次。受邀用户打开 `/activate#code=...`，依次验证邀请码、接收并确认邮箱验证码、设置显示名称与密码。激活固定创建 `active` 的 Member，并直接建立 Web 会话。`POST /v1/admin/users` 仍保留为受信 break-glass 运维通道，因此不能据此认定所有 active 用户都经过邀请与邮箱验证；公开无邀请注册和找回密码仍未实现。
2. **用户生成个人桌面配对码。** 使用已激活的 Member 账号登录 Web，进入“我的设备” → “添加设备”。桌面用户在 Plugin Manager 的“包名或地址”中，按 DSH 版本填写对应的 Connector 安装包，确认安装并启用：

   | DSH 版本 | Connector 安装包 |
   | --- | --- |
   | `0.4.1-alpha.1` 及以上 | `@lxyapp/dsh-connect@0.4.2` |
   | `0.4.0`（含 `0.4.0-alpha.1`） | `@lxyapp/dsh-connect@0.4.1` |
   | `0.3.x` | `@lxyapp/dsh-connect@0.3.3` |
   | `0.2.x` | `@lxyapp/dsh-connect@0.2.x` |

   必须按表匹配 DSH 与 Connector 版本；不要将 0.4.x Connector 安装到 DSH 0.3.x/0.2.x，也不要用旧 Connector 配合版本豁免绕过 0.4 适配。[npm 包主页](https://www.npmjs.com/package/@lxyapp/dsh-connect)。自行打包时，从仓库根目录进入 `connector/dsh-plugin`，依次运行 `npm ci`、`npm run build`、`npm pack`，选用输出的 `.tgz`。在 Plugins 页确认 active。[桌面安装说明](connector/dsh-plugin/README.md)
3. **桌面用户开放工作区。** 在 DSH Connect 面板填写 Server 地址和桌面配对码，点“保存并配对”，在桌面核对设备指纹，逐项选择工作区和控制级别，点“确认授权并上线”。设备自动归属配对码所属账号，无需再配置访问策略。邀请码只用于账号激活，与这里的桌面配对码不同，不授予设备、空间或 scope。
4. **手机使用同一账号登录。** 手机打开 App →“登录”，填写 Server 地址、用户邮箱和密码。双端 App 均要求先在 Web 激活账号，不提供在 App 内输入邀请码的注册流程。密码只用于本次登录，App 仅保存移动 Access/Refresh Token；同一账号的其他手机登录后获得相同权限。“设备”页分别展示我的设备和共享设备，全部空间隐藏时本人设备仍保留。
5. **打开或创建第一个会话。** 在“会话”中打开已有会话；零会话时可直接点“新建会话”，复用设备、工作区、模式和首条指令流程。获准发送后，输入“请简要总结当前进度”，等待本轮回复结束。发送后网络中断时，先重连查看历史再决定下一步。
6. **按需调整空间与后续操作。** Web“我的设备”可关闭某空间的“在手机端显示”，只对当前账号所有手机生效，不影响桌面或其他用户；恢复无需重新配对。停止执行需要取消权限，处理审批和提问需要远程审批权限。手机遗失时，用户可在 Web“登录设备”自行吊销，管理员也可强制吊销。

需要把设备共享给其他账号时，管理员继续在“访问策略”中按成员、桌面、工作区和动作配置；其他用户无共享策略时仍默认拒绝。管理员通过旧管理配对码接入的历史设备保持未归属，不会被自动分配给个人。

### 使用 Docker Compose 部署

发布镜像 `lxyapp/dsh-connect` 包含 **Rust Server**，仅支持 PostgreSQL 18，并通过 TOML 配置启动。根目录 `docker-compose.yml` 默认启动 PostgreSQL 18、Rust Server 和独立 Admin Nginx，Office 预览按需启用。只需本地数据库时运行 `make db-up`。完整开发部署示例见 [Rust Server 说明](server-rs/README.md#docker-镜像)。回滚到先前版本时，应使用对应版本的 Rust 镜像与兼容的数据库备份，不能用镜像回滚代替数据库迁移回滚。

#### 方式一 · 从 Docker Hub 拉取镜像部署

在安装了 Docker、Compose 和 curl 的主机上准备部署文件：

```sh
mkdir -p dsh-connect-deploy/server-rs
cd dsh-connect-deploy
curl -fLO https://raw.githubusercontent.com/lxy-app/dsh-connect/main/docker-compose.yml
curl -fL https://raw.githubusercontent.com/lxy-app/dsh-connect/main/server-rs/config.example.toml -o server-rs/config.toml
curl -fL https://raw.githubusercontent.com/lxy-app/dsh-connect/main/.env.example -o .env
```

按下文配置数据库和 TOML。在 `.env` 中取消 `DSH_CONNECT_SERVER_IMAGE=lxyapp/dsh-connect:latest` 和 `DSH_CONNECT_PREVIEW_WORKER_IMAGE=lxyapp/dsh-connect-preview-worker:latest` 的注释。发布镜像不含 Admin，以下命令只启动数据库和 Server。

```sh
docker compose pull postgres server-rs
docker compose up -d --no-build --pull never server-rs
```

如需 Office 预览，在 TOML 设置 `preview_worker_url = "http://preview-worker:8788"` 和独立 `preview_worker_token`，并在 `.env` 为 Worker 设置相同的 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`，再启用可选 Worker：

```sh
docker compose --profile office-preview pull preview-worker
docker compose --profile office-preview up -d --no-build --pull never preview-worker
```

Worker 不发布宿主机端口；MD/TXT 和 PDF 预览不依赖该 Worker。

#### 方式二 · 从源码构建镜像部署

在部署主机准备 Git、Docker、Buildx 和 Compose。从要部署的源码版本构建：

```sh
git clone https://github.com/lxy-app/dsh-connect.git
cd dsh-connect
cp .env.example .env
cp server-rs/config.example.toml server-rs/config.toml
```

按下文配置数据库和 TOML，保留默认开发镜像名。启动 PostgreSQL、Rust Server 和 Admin（`http://127.0.0.1:8080`）：

```sh
docker compose up -d --build
```

需要 Office 预览时，按方式一配置 Worker 的 URL 和 Token，再运行 `docker compose --profile office-preview up -d --build`。

#### 部署公共配置

首次部署前，在 `.env` 中设置 `DSH_CONNECT_POSTGRES_PASSWORD`（可用 `openssl rand -hex 32` 生成）。默认密码 `dsh` 仅用于本地开发。PostgreSQL 只在空数据卷初始化时设置密码，已有卷需使用原密码或先在数据库内修改。宿主机默认通过 `127.0.0.1:5432` 访问数据库，可用 `DSH_CONNECT_POSTGRES_PORT` 调整端口。

编辑 `server-rs/config.toml`，至少完成以下设置：

| TOML 配置项 | 填写内容 |
|---|---|
| `bootstrap_token` | 使用 `openssl rand -hex 32` 生成随机值，仅管理员保管 |
| `owner_email`、`owner_password`、`owner_name` | 首次 Owner 登录邮箱、强密码和显示名称；已有用户时不会覆盖凭据 |
| `database_url` | `postgres://dsh:PASSWORD@postgres:5432/dsh_connect`，将 `PASSWORD` 换成上面的密码（特殊字符需 URL 编码）。容器之间始终使用 `postgres:5432` |
| `listen_addr` | 容器内设为 `0.0.0.0:8787`，不要使用手机访问地址 |
| `server_url` | 填写桌面和手机都能访问的外部 HTTPS 地址，用于配对信息 |
| `api_enabled`、`run_migrations` | 业务部署设置 `api_enabled = true`；仅专用实例在初始化/升级时设置 `run_migrations = true`，完成后改回 `false` |
| `attachments_mode`、`attachment_dir` | 上传需要 `readwrite`；Compose 中设置 `attachment_dir = "/data/attachments"` |
| `preview_worker_url`、`preview_worker_token` | 可选 Office 预览，URL 为 `http://preview-worker:8788`；Token 与 `.env` 中 Worker Token 相同 |
| `invitation_email_mode`、`invitation_smtp_*`、`invitation_*_ttl_seconds` | 邀请邮件验证：默认 `disabled`；启用发码设为 `smtp` 并配置 `invitation_smtp_address`、`invitation_smtp_from` 及 TLS/认证参数 |
| `trusted_proxy_cidrs` | 反向代理后信任 `X-Forwarded-For` 的代理 CIDR 列表；默认 `[]` 为直连模式，不信任转发头 |

`.env` 提供 Compose 镜像、端口、PostgreSQL 和 Worker 配置；Rust Server 的业务配置只读取 TOML。默认 `invitation_email_mode = "disabled"` 时邀请码创建/校验/列表/吊销可用，但邮件发码接口返回 `503 invitation_email_unavailable`，无法完成邮箱验证激活；需在 `server-rs/config.toml` 设置 `invitation_email_mode = "smtp"` 并填写 `invitation_smtp_address`、`invitation_smtp_from`、成对的 `invitation_smtp_username`/`invitation_smtp_password`（未认证本地 SMTP 可两者都省略）及 `invitation_smtp_tls`（默认 `starttls`，可选 `implicit`/`off`）。完整字段与默认值见 [Rust 邀请邮件 TOML 说明](server-rs/README.md#邀请邮件验证与确认) 与 [server-rs/config.example.toml](server-rs/config.example.toml)。

#### 部署验证

完成所选方式的启动步骤后，在对应部署目录检查容器状态和日志：

```sh
docker compose ps
docker compose logs --tail=50 server-rs
curl --fail http://127.0.0.1:8787/healthz
```

Compose 默认将宿主机端口绑定在 loopback `127.0.0.1`（`127.0.0.1:8787`），端口可用 `DSH_CONNECT_HTTP_PORT` 修改；确需绑定其他网卡地址时才显式设置 `DSH_CONNECT_HTTP_BIND`（公网仍必须经 HTTPS/WSS 反向代理并支持 WebSocket Upgrade）。Compose 使用 `dsh-connect-pgdata` 和 `dsh-connect-rs-attachments` 分别持久化数据库和附件。升级时保持原项目名。旧发布部署若使用 `dsh-connect-attachments` 卷，切换前请将新文件中两处 `dsh-connect-rs-attachments` 改为原卷名，并确认数据库连接仍指向原库。

主 Server 镜像不托管 Admin SPA。源码部署已包含独立 Admin。只拉取发布镜像时，可按 [Rust Server Docker 说明](server-rs/README.md#docker-镜像) 启动独立 Admin Nginx，并使其代理到 Rust Server。当前 Admin SPA 现役页面与激活/个人中心所需 API 已在 Rust 显式 API 模式挂接（退役的旧 Expert 审核写接口与 Admin 代答 interaction 不实现，审批页只读展示待处理项）；但管理 API 挂接不等于完整业务或生产验收通过，不能把健康检查、API 挂接或 Rust 镜像发布视为完整业务验收（最新验收边界见 [server-rs/TODO.md](server-rs/TODO.md)）。

**附件上传排障。** 使用 Nginx 且遇到 HTTP 413 时，检查反向代理请求体上限。Rust Server 当前单文件默认上限为 20 MiB（TOML `max_attachment_bytes`）；仓库自带 Admin Nginx 模板已设置 `client_max_body_size 25m;`，自建外层 Nginx/网关遇到 413 时同样在对应 `server` 块设置 `client_max_body_size 25m;`（或匹配配置上限）后重载。若将附件命名卷改为宿主机目录，确保容器用户（UID/GID 10001）对该目录有写权限。

### 编译并安装手机端

三组命令均从仓库根目录开始，使用 Node.js 24。iOS/Android 开发包会加载 Metro 提供的代码，构建机与手机需网络互通。

**iPhone** · 准备 macOS、Xcode、CocoaPods 和可用开发签名。连接并解锁 iPhone，信任电脑并开启开发者模式。在 Xcode 配置开发团队，然后运行：

```sh
cd apps/mobile
npm ci
npm run ios -- --device
```

选择目标 iPhone；命令编译、安装 Development Build 并启动 Metro。

**Android** · 准备 Android Studio、Android SDK 与 adb。手机开启 USB 调试并允许这台电脑调试，然后运行：

```sh
cd apps/mobile
npm ci
adb devices
npm run android -- --device
```

确认设备状态为 `device` 并选择目标手机。命令用调试签名安装开发包并启动 Metro。iOS/Android 后续开发可在同一目录运行 `npm start`；原生模块或权限配置变更后需重新编译。云构建与分发配置见[移动端 README](apps/mobile/README.md)。

**HarmonyOS** · 准备 DevEco Studio 6.1+、HarmonyOS SDK、OHPM、Hvigor 和 hdc。真机开启开发者模式，用 DevEco 为目标设备生成调试签名，按[鸿蒙签名示例](apps/mobile-harmony/README.md#签名与-hap-构建)准备仓库外的 JSON5 文件，再替换下面的路径：

```sh
cd apps/mobile-harmony
npm ci --legacy-peer-deps
npm run doctor
export EXPO_HARMONY_SIGNING_CONFIG_FILE=/absolute/path/to/signing.json5
npm run setup:native
npm run build:hap
hdc list targets
hdc install -r harmony/entry/build/default/outputs/default/entry-default-signed.hap
npm start
```

打开已安装的 App，使用 Server 地址、用户邮箱和密码登录。开发包连接 Metro 与 App 登录业务 Server 是两个步骤，各自使用对应服务的地址。

## 当前功能与平台支持

| 使用场景 | 当前支持 |
|---|---|
| 查看进度 | 按工作区浏览会话，查看历史、工具步骤摘要和 Markdown 回复。运行中的回复通过 WebSocket 实时显示，连接中断时回退到轮询。 |
| 推进会话 | 在授权工作区新建会话、发送或排队指令。有发送权限时，可在当前会话切换模型与推理强度。有取消权限时，可停止当前轮次。 |
| 审批与提问 | 有审批权限的手机优先收到一次性请求。新版 Server 按审批策略 TTL（默认 600 秒、可设 30–86400 秒，扣除 1 秒传输裕量）确定手机应答窗口，超时未答由 Connector 撤回手机卡片再交回桌面（仅旧版无 TTL Server 回退到最长 6 秒的 grace 窗口）。系统通知（APNs/FCM）尚未接入。 |
| 收发附件 | 手机可全屏查看图片，应用内阅读 MD/TXT/PDF；Word、PowerPoint、Excel 可通过可选 preview-worker 转 PDF 后预览。iOS/Android 与 HarmonyOS 均可拍照、选图或选文件，上传后单独发送或附在指令中。上传需要在 TOML 设置 `attachments_mode = "readwrite"`，且手机具有该工作区的发送权限。 |
| 语音交互 | iOS/Android 与 HarmonyOS 支持按住说话转写、确认后发送，以及朗读回复，可使用系统语音（鸿蒙无系统 ASR）、火山 Agent Plan，或在 `speech` 双重授权后使用桌面 DSH 原生 ASR/TTS。DSH 原生录音边录边分片上传，松手后完整转写。朗读时轻点声波在手机上暂停，点击三角形原处续播，长按停止。DSH 不提供语速调整、持久缓存或任意文本试听。 |
| Web 控制台 | 受邀用户通过邀请码与邮箱验证激活 Member，随后自助配对和管理本人桌面、空间移动展示及登录设备；管理员管理邀请、用户、共享策略、运行元数据、审批配置和审计。 |

**平台与验收范围**

- **iOS / Android** 使用 Expo SDK 58 Development Build。附件上传已有单元测试与可控 Host 跨端测试记录，拍照、选择附件和上传仍待真机验收。[移动端说明](apps/mobile/README.md) · [附件验证记录](docs/06-mobile-attachments-design.md)
- **HarmonyOS** 使用 Expo SDK 55 + RNOH 0.84.1，与主线共享业务源码。已在 HUAWEI Mate 80 Pro（HarmonyOS 7 / API 26）验证签名 HAP 安装、账号登录与远程会话；鸿蒙端现支持拍照、选择照片和文件并上传，拍照发送已完成真机验证。语音朗读和远程审批的真机路径也已有验证；语音输入及附件选择的不同设备与异常路径仍需按具体场景复验。手机端使用邮箱密码登录，**无需扫码配对**。[鸿蒙端说明](apps/mobile-harmony/README.md)
- **桌面** 的 Host API 兼容 DSH `^0.4.1-alpha.1`；插件生命周期及真实 Agent 执行仍按具体版本单独验收。[Connector 说明](connector/dsh-plugin/README.md)

## 本地开发

要求 `server-rs/rust-toolchain.toml` 指定的 Rust 工具链、Node.js 24，以及 PostgreSQL 18；本地数据库可用 Docker 启动。

```sh
# 1. 默认数据库（PostgreSQL 18，数据卷持久化）
make db-up

# 2. 配置：复制模板并填入数据库、令牌与 Owner 账号
cp server-rs/config.example.toml server-rs/config.toml

# 3. 后端：按 TOML 中的 api_enabled / run_migrations 设置启动
make run-server

# 4. 管理后台（另开终端）
make admin-install
make run-admin        # http://127.0.0.1:5173
```

默认监听 `127.0.0.1:8787`，配对、授权与审计数据保存在 PostgreSQL 18。跨不可信网络必须启用 HTTPS/WSS，并在 TOML 中配置 `server_url` 与 `admin_origin`；不要把令牌、真实配置或 `.env` 提交到仓库。

详细配置、迁移和管理 API 见 [server-rs/README.md](server-rs/README.md)，管理后台见 [apps/admin/README.md](apps/admin/README.md)，移动工程见 [apps/mobile/README.md](apps/mobile/README.md)，Connector 见 [connector/dsh-plugin/README.md](connector/dsh-plugin/README.md)。

独立的 **DSH 桌面连接中心（P0）** 位于 `apps/desktop/`：它通过 Electron 固定本地监听和 OpenSSH 连接远端已运行的 DSH Web，不经过上述 Connect Server / Connector 链路。开发运行使用 `make desktop-install && make run-desktop`，验证使用 `make test-desktop`；真实 OpenSSH、真实 DSH 双实例和签名验收状态见 [apps/desktop/README.md](apps/desktop/README.md)，不要与该 P0 工程切片混淆。

### Server 与 AI 管理 CLI

`server-rs/` 是项目唯一的 Server workspace，采用融合 COLA 职责边界的 crate 结构，包含 PostgreSQL 18 migration、桌面配对与 Connector WS/Hub、Mobile HTTP 与事件 WS、会话/附件/语音/审批/模型/反馈、Admin 管理接口、个人 `/v1/me/*`、邀请与 SMTP 邮件验证、领域审计和独立 preview-worker 等能力。主二进制默认 `api_enabled = false` 仅健康模式，只有 TOML 配置 `api_enabled = true` 才连接数据库并挂接业务 Router，`run_migrations = true` 才允许显式迁移。真实 DSH Agent 闭环、真机、公网与长稳验收边界见 [server-rs/TODO.md](server-rs/TODO.md)，不能以静态检查或可控 Host 仿真替代。

`dsh-connect` CLI（`crates/cli`）面向 AI Agent 与运维人员，只调用版本化 HTTP API，不直连数据库：支持 `auth login`/`logout`/`status`（凭据取 `DSH_CONNECT_TOKEN` 或 OS keyring，拒绝明文 `--token`/`--password`）、15 个只读查询命令（`auth status` 加 `overview`、用户/设备/会话/审批/策略/配对码/邀请/审计/设置等 14 个管理只读子命令）和 **17 个普通业务写命令**（`sessions create/prompt/cancel`、`users create/update/delete`、`devices rename/revoke/delete`、`mobile-devices revoke`、`policies create/update/delete`、`approval-policy update`、`pairing-codes create`、`invitations create/revoke`）。写命令统一要求 `--yes`（或离线 `--dry-run`），使用稳定 `--request-id` 与 CAS `--revision`，绝不自动重试。完整参数、端点与角色矩阵、退出码和安全边界见 **[server-rs/CLI.md](server-rs/CLI.md)**。个人 `/v1/me/*` 自服务写命令当前未声明；退役 Expert 写与 Admin 代答 interaction 永不实现。真实 OS keyring 手工验收和跨平台发布矩阵仍未执行，不以 mock 测试冒充。

```sh
make check-server-rs
cp server-rs/config.example.toml server-rs/config.toml # 填写本地配置；Rust 不读取 .env
make run-server
cd server-rs && cargo run -p dsh-connect-cli -- --help
```

架构、依赖方向、CLI 安全约束和后续顺序见 [Rust Server 说明](server-rs/README.md)，CLI 详细用法见 [CLI.md](server-rs/CLI.md)，最新逐项实施与验证状态见 [server-rs/TODO.md](server-rs/TODO.md)。

### 调试示例

```sh
export DSH_CONNECT_URL='http://127.0.0.1:8787'
export DSH_CONNECT_TOKEN='替换为 server-rs/config.toml 中的 bootstrap_token'

npm --prefix connector/dsh-plugin run debug -- pair-code
npm --prefix connector/dsh-plugin run debug -- devices
npm --prefix connector/dsh-plugin run debug -- list --device dev_xxx
```

## 验证

```sh
make test          # Rust Server + Connector 单元/集成测试
make test-e2e      # PostgreSQL 18 + 真实 Rust Server + Connector + 可控 Host 仿真
make test-admin    # 管理后台类型检查与组件测试
make test-admin-e2e # 管理后台浏览器测试，需先安装 Chromium
make test-mobile   # 主线移动端 ESLint、TypeScript 与单元测试
make test-mobile-harmony # 鸿蒙壳 ESLint、TypeScript 与单元测试
make check-server-rs # Rust workspace 格式、Clippy 与单元测试
make check         # Server/Connector 测试与 E2E、Admin 和两套移动端检查与单测
```

Server PostgreSQL 集成测试通过 `DSH_CONNECT_TEST_DATABASE_URL` 使用独立维护库，每个用例创建并清理独立数据库；未配置时相关测试可能跳过，设置 `DSH_CONNECT_REQUIRE_PG=1` 则改为失败。跨组件 E2E 默认在随机端口启动临时 PostgreSQL 18 容器；仅显式设置 `DSH_CONNECT_E2E_DATABASE_URL` 时才复用独立业务数据库，不要使用日常开发库。

已覆盖配对码一次性消费、显式桌面授权、设备令牌重连、工作区越权拒绝、会话命令、prompt 并发/持久幂等、持久事件与临时流、慢消费者、离线快速失败和 Store 重载；手机链路覆盖访问申请、桌面批准/拒绝/撤销、工作区过滤、transcript、`session.sync` 快照/增量/未来游标恢复、移动 prompt 幂等和跨手机越权拒绝。

真实 DSH 插件生命周期与真实 Agent 闭环需要按 [实施路线](docs/04-implementation-roadmap.md) 单独验收；在未执行该验收前，不宣称 P0 通过门槛已达成。

GitHub Actions 会按变更范围运行上述检查、生产构建和容器 Smoke Test，并通过 `CI Gate` 提供统一必需状态检查。Rust Server/Worker 镜像与 Connector npm 包使用独立组件标签发布，Website 仅支持审批后的手动部署；详细流程、Secrets 和回退边界见 [CI/CD 与发布运维](docs/11-ci-cd.md)。

## 核心架构

```text
手机 App ─── HTTPS / WSS ──┐
                          ├── Rust Server ──────────────── PostgreSQL 18
Web Admin ─── HTTPS ──────┤         └── 附件存储
                                     ↑
                                    │ 出站 WSS
                            桌面 Connector ─── DSH Host API / Session Log
```

- **DSH Session Log** 是会话唯一事实源；Server 不读取 DSH 内部文件。
- **Connector** 隔离 DSH 版本相关类型，执行工作区/动作白名单。
- **Server** 负责邀请激活、用户登录、设备认证、用户策略鉴权、命令路由、幂等、事件中继和审计；状态存于 PostgreSQL 18，不保存独立会话事件副本。
- 桌面只建立主动出站连接，不需要公网入站端口。
- 手机用户登录与桌面 Connector 配对相互独立；登录本身不会获得桌面权限。个人有效权限为“设备所有者派生范围 ∪ 用户启用共享策略”，再与桌面 Connector 当前开放范围和本人空间展示设置求交集；其他用户仍默认拒绝。

## 代码库结构

```text
dsh-connect/
├── apps/admin/                   # Web 管理后台（React 19 + antd + Vite）
├── apps/desktop/                 # 独立 Electron SSH 桌面连接中心（P0）
├── apps/mobile/                  # Expo SDK 58 iOS/Android App（配对、授权、工作区、会话）
├── apps/mobile-harmony/          # Expo SDK 55 + RNOH 0.84.1 鸿蒙壳
├── apps/mobile-shared/           # 双端共享 TS/TSX 源码（@shared/*）
├── connector/dsh-plugin/         # 真正的 DSH Connector + 桌面面板 + 调试客户端
├── protocol/                     # OpenAPI / AsyncAPI / JSON Schema
├── server-rs/                    # Rust Server、preview-worker + AI/运维 CLI（PostgreSQL 18 only）
├── website/                      # 项目官网与用户手册
├── docs/                         # 产品、架构、原型与实施路线
└── prototype/                    # 独立 HTML 交互原型（产品 + 官网）
```

## 文档索引

| 文档 | 内容 |
|---|---|
| [01-system-architecture.md](docs/01-system-architecture.md) | 总体架构、协议、配对、恢复、审批与安全设计 |
| [02-product-design.md](docs/02-product-design.md) | 产品角色、App、Admin、Connector 与状态设计 |
| [21-personal-saas-product-optimization.md](docs/21-personal-saas-product-optimization.md) | 个人用户 SaaS 化方案、阶段 A 与邀请制内测实现记录、公开上线缺口 |
| [22-invite-only-beta-implementation.md](docs/22-invite-only-beta-implementation.md) | 邀请生命周期、公开激活、SMTP、Web/Mobile 入口与安全边界 |
| [03-prototype-guide.md](docs/03-prototype-guide.md) | 独立 HTML 的页面与演示边界 |
| [04-implementation-roadmap.md](docs/04-implementation-roadmap.md) | 阶段、验收标准、测试重点与风险 |
| [05-p0-verification.md](docs/05-p0-verification.md) | P0 已实现范围、自动化结果与真实 DSH 验收清单 |
| [06-mobile-attachments-design.md](docs/06-mobile-attachments-design.md) | 移动端文件与图片展示：来源、契约、字节通道、安全与分阶段实施 |
| [27-attachment-preview-dataflow-and-storage.md](docs/27-attachment-preview-dataflow-and-storage.md) | 附件与预览调用数据链、Connector/Worker 字节流向、存储位置与持久化、TTL 与过期清理代码现状 |
| [30-mobile-cache-and-incremental-sync.md](docs/30-mobile-cache-and-incremental-sync.md) | 移动端离线误报治理、SQLite 读模型、`session.sync` 增量协议、代次与验证边界 |
| [12-expert-module-technical-design.md](docs/12-expert-module-technical-design.md) | 旧专家方案历史设计，现已由本机 AI 创建方案替代 |
| [17-ai-asset-management-armory-rfc.md](docs/17-ai-asset-management-armory-rfc.md) | 已暂停的 dsh-armory 资产库历史方案 |
| [19-legacy-expert-retirement-plan.md](docs/19-legacy-expert-retirement-plan.md) | 旧 Expert 退役、历史审计与数据清理记录 |
| [20-expert-ai-creation-mvp.md](docs/20-expert-ai-creation-mvp.md) | 当前本机 AI 创建与逐条专家调用范围、验证与风险 |
| [11-ci-cd.md](docs/11-ci-cd.md) | GitHub Actions 质量门禁、组件发布、Website 部署与运维边界 |
| [server-rs/README.md](server-rs/README.md) | Rust Server 的 COLA 融合结构、PG-only 约束、已实现垂直能力与验收边界 |
| [server-rs/CLI.md](server-rs/CLI.md) | `dsh-connect` CLI 参数、只读与 17 个写命令矩阵、envelope 与退出码 |
| [server-rs/TODO.md](server-rs/TODO.md) | Rust Server 最新实施待办、逐项验证证据与生产加固未完成清单 |
| [24-rust-acceptance-report.md](docs/24-rust-acceptance-report.md) | 2026-12-23 Rust 验收报告历史快照（非当前验收结论） |
| [apps/admin/README.md](apps/admin/README.md) | 管理后台开发、页面与权限模型 |
| [apps/desktop/README.md](apps/desktop/README.md) | 独立 Electron SSH 桌面连接中心、P0 实现与验证边界 |
| [35-ssh-desktop-client-p0-implementation.md](docs/35-ssh-desktop-client-p0-implementation.md) | Desktop P0 工程切片、真实测试证据与未完成验收 |
| [apps/mobile/README.md](apps/mobile/README.md) | iOS/Android Expo 工程、Development Build、模块与安全边界 |
| [apps/mobile-harmony/README.md](apps/mobile-harmony/README.md) | 鸿蒙 SDK 55 + RNOH 壳、HAP 构建、签名与真机验证 |
| [connector/dsh-plugin/README.md](connector/dsh-plugin/README.md) | 实际 Connector、桌面 RPC、调试与限制 |
| [40-connector-dsh-0.4.1-upgrade-plan.md](docs/40-connector-dsh-0.4.1-upgrade-plan.md) | Connector 适配 DSH 0.4.1-alpha.1 的升级方案与验收清单 |
| [protocol/README.md](protocol/README.md) | v1 契约与恢复语义 |

## 查看交互原型

直接用浏览器打开 [prototype/dsh-connect-prototype.html](prototype/dsh-connect-prototype.html)（产品交互原型），或 [prototype/dsh-connect-website-prototype.html](prototype/dsh-connect-website-prototype.html)（官网主页原型）。两者都不需要 Server、不连接真实 DSH、不依赖构建，页面内的设备、会话和审批均为模拟数据。

## 许可证

除品牌素材与第三方材料外，本项目原创代码和文档以 [GNU Affero General Public License v3](LICENSE) **仅第 3 版**（SPDX：`AGPL-3.0-only`）授权发布，Copyright 2026 li-xing-yun。版权与材料范围另见 [NOTICE](NOTICE)。

你可以自托管、修改、再分发及商业使用本项目，但必须遵守 AGPL 的修改声明、相同许可和对应源代码义务。特别是，如果你修改程序并通过计算机网络向用户提供交互服务，必须依照第 13 条，以标准或惯常方式向这些远程用户提供免费获取修改版对应源代码的途径。AGPL 不禁止商业使用或 SaaS，但不允许以闭源修改版规避上述义务。

“DSH Connect”名称、官方 Logo、应用图标及其他品牌素材**不适用 AGPL**，使用规则见[商标与品牌政策](TRADEMARK.md)。公开修改版和 fork 可以依照 AGPL 使用代码，但应更换官方品牌，不得冒充官方版本或暗示获得官方背书。第三方依赖、素材及其名称仍遵循各自许可证与权利声明。

本次调整不追溯改变旧版本的授权；较早发布仍适用其随附的许可证。

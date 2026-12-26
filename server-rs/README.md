# DSH Connect Rust Server（初始化阶段）

`server-rs/` 是 v0.4 分支中与现有 Go Server 并行开发的 Rust workspace。当前提供工程边界、配置校验、健康检查、后台任务所有权、优雅退出、CLI、PostgreSQL migration、Connector/Mobile 凭据与 prompt 垂直能力；**尚未实现完整 v1 业务接口，也不能替代 Go Server**。默认仅健康模式，API 与 migration 必须分别显式启用。

Rust Server 的数据库目标仅为 **PostgreSQL 18**。不引入 SQLite/MySQL/Any dialect，也不维护数据库方言抽象。现有 Go Server 的 PostgreSQL/SQLite 行为不受此约束影响。

## COLA 与 Rust 的融合

借鉴 COLA 的用例编排、领域与技术细节分离、依赖倒置，但不复制 Java/Spring 的注解、Extension/BizScenario、通用 Repository/Mapper、事件总线或逐实体 DTO 仪式。

| Crate | COLA 职责 | Rust 落地方式与边界 |
|---|---|---|
| `crates/protocol` | 外部契约 | 版本化 wire DTO；事实源仍是根目录 `protocol/openapi.yaml`、AsyncAPI 和 JSON Schema |
| `crates/domain` | Domain | 纯 Rust 值对象、枚举和状态规则；不依赖 Axum、Tokio、SQLx、Tracing |
| `crates/app` | Application | 按业务能力组织 command/query 用例和所需 ports；不处理 HTTP/SQL |
| `crates/adapter` | Adapter | Axum handler/router、DTO 转换和未来的 WSS 接入；不直接访问 Store |
| `crates/infrastructure` | Infrastructure | 配置、日志、任务监督、PostgreSQL 连接/migration，以及未来文件和 SMTP 适配器 |
| `crates/server` | Start | 唯一 Server 业务 composition root；组装配置、用例、适配器和退出流程 |
| `crates/preview-worker` | 独立隔离服务 | 无数据库的 Office-to-PDF Worker；自有 env 配置、HTTP 入口和 LibreOffice 进程组装，不依赖 Server 业务层 |
| `crates/cli` | 独立管理入口 | 面向 AI 与运维人员的 `dsh-connect` CLI；只调用版本化 Server API |

依赖方向：

```text
server ──→ adapter ──→ app ──→ domain
  │           │
  │           └──────→ protocol
  └──────→ infrastructure ──→ app/domain（实现 ports，不反向依赖 adapter）

cli ──→ 未来的版本化 API client ──→ protocol
```

只有 `server` 可以跨层组装 Server 业务实现；`preview-worker` 是独立隔离服务的 composition root，不访问数据库，也不依赖 Server 的 app/domain。`app` 按真实用例定义自己需要的 port，不预先建立通用 `Repository<T>`。转换优先使用 `From/TryFrom`，CQRS 只体现为有类型的 command/query 用例，不引入 bus。

当前 workspace 使用 crate 强制长期边界，但不要求为每个实体继续拆 crate。新层、trait 或抽象必须对应已经出现的耦合、替换或测试需求。

## 当前能力

- `GET /healthz` 返回 `{"status":"ok"}`，只表示进程存活，不表示 PostgreSQL readiness。
- `AppConfig` 只从 `--config` 指定的 TOML 文件加载业务配置，不读取 `.env` 或环境变量覆盖；要求非空 `bootstrap_token` 和 PostgreSQL `database_url`，SQLite URL 明确拒绝。
- `PgDatabase` 只使用 SQLx PostgreSQL 驱动；构建门禁拒绝 `sqlx-mysql`、`sqlx-sqlite` 和 `libsqlite3-sys`。
- `migrations/202612210001_ent_baseline.sql` 内嵌于二进制，通过 SQLx 显式版本账本执行；是否以及何时迁移由调用方决定。
- `IdempotencyStore` 只提供按 actor+requestId 查询和原子完成；`PgIdempotencyStore` 将唯一冲突映射为 `AlreadyExists`，不在 Store 内执行命令或等待 WSS。
- `SecretString` 与自定义 `Debug` 避免配置日志泄露 Token、数据库 URL 和凭据。
- `TaskSupervisor` 使用 `CancellationToken + TaskTracker` 区分后台任务与单个 HTTP 请求生命周期。
- SIGINT/SIGTERM 触发 Axum 优雅退出，随后取消并等待受监督后台任务。
- `dsh-connect --help` 提供 CLI 入口；业务子命令、网络请求和凭据读取尚未实现。

## 本地检查与运行

工具链固定在 `rust-toolchain.toml`。在仓库根目录执行：

```sh
make check-server-rs   # 格式、Clippy、PG-only 依赖检查与 workspace tests
make run-server-rs     # 仅启动初始化骨架
make run-preview-worker # 启动独立 Rust Office Worker（需 LibreOffice）
```

也可以直接运行：

```sh
cd server-rs
cp config.example.toml config.toml # 随后填写本地 Token、数据库 URL 等配置
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run -p dsh-connect-cli -- --help
```

启动健康检查骨架：

```sh
cd server-rs
cargo run -p dsh-connect-server -- --config ./config.toml

curl --fail http://127.0.0.1:8787/healthz
```

默认健康模式不会使用上述数据库 URL 建立连接。不要在 Go Server 已占用 8787 时以同一地址并行启动；可在 TOML 中同时调整 `listen_addr`、`server_url` 和下方 curl 端口。`make run-server-rs` 默认使用 `server-rs/config.toml`，也可通过 `DSH_CONNECT_RUST_CONFIG=/absolute/path/to/config.toml` 指定其他文件，该 Make 变量只用于生成 `--config` 参数。

主入口会在每个 HTTP 请求完成后输出 `info` 级日志，包含 method、不含 query 的 path、HTTP status 和耗时；默认日志级别为 `info`，可用 `RUST_LOG` 调整。请求日志不记录 query、Header 或正文，避免 Access Token 和会话内容进入日志。

## Docker 镜像

在仓库根目录构建开发镜像（构建上下文必须包含根目录许可证与共享协议 fixture）：

```sh
docker build \
  --file server-rs/Dockerfile \
  --tag lxyapp/dsh-connect-rs:0.4.0-dev \
  .
```

镜像使用多阶段 Alpine 构建，运行用户为 UID/GID `10001`。最终运行阶段的 `WORKDIR` 是已归属 `app:app` 的 `/data/attachments`（由下方命令和 Compose 挂载为持久卷），而配置文件仍通过绝对路径挂载到 `/app/config.toml` 并由 `CMD` 的绝对 `--config /app/config.toml` 读取。因此 TOML 里保持相对路径 `attachment_dir = "./dsh-connect-attachments"` 时，容器内会解析到持久卷内的 `/data/attachments/dsh-connect-attachments`，而不是 root 所有的 `/app`；也可以显式写绝对路径 `attachment_dir = "/data/attachments"`。`attachment_dir` 始终相对于进程工作目录解析，裸机运行的相对路径语义不变。

挂载的 TOML 应将 `listen_addr` 设为 `0.0.0.0:8787`，并按容器网络设置 `database_url` 和 `server_url`；允许手机上传图片/附件还需显式设置 `attachments_mode = "readwrite"`（默认 `"read"` 仅允许下载，`attachments_mode` 不读取环境变量）。默认仍是仅健康检查模式，不连接数据库；即使如此，当前配置校验仍要求非空 bootstrap token 和 PostgreSQL URL：

```sh
docker run --rm \
  -p 8787:8787 \
  --mount type=bind,src="$PWD/server-rs/config.toml",dst=/app/config.toml,readonly \
  -v dsh-connect-rs-attachments:/data/attachments \
  lxyapp/dsh-connect-rs:0.4.0-dev
```

也可以使用 Compose；先复制 `server-rs/config.example.toml` 为 `server-rs/config.toml`，并填写 PostgreSQL 18、Token、外部 URL 与 Owner 配置：

```sh
docker compose -f docker-compose.server-rs.yml build
docker compose -f docker-compose.server-rs.yml up -d
docker compose -f docker-compose.server-rs.yml ps
```

Compose 将 TOML 只读挂载到 `/app/config.toml`，并将命名卷 `dsh-connect-rs-attachments` 挂载到 `WORKDIR` `/data/attachments`，所以示例中的相对 `attachment_dir` 会落在该可写持久卷内。若 Linux 宿主上的 `config.toml` 权限为 `0600` 且属主不是 UID `10001`，容器内 `app` 会读不到配置，可用 `chown 10001:10001 server-rs/config.toml` 调整属主（无需放宽为全局可读）。Rust Server 不读取 `.env`。Compose 自己的 `DSH_CONNECT_HTTP_PORT` 仍控制宿主机端口，Go Server 已占用 8787 时可在根目录 `.env` 设为 8788；同时应让 TOML 的 `server_url` 反映实际外部地址和端口。

可选 Office Worker 使用根目录 `Dockerfile` 的 `preview-worker` target，产物为 Rust 二进制：

```sh
docker build --target preview-worker \
  --tag lxyapp/dsh-connect-preview-worker:0.4.0-dev .
docker compose -f docker-compose.server-rs.yml --profile office-preview up -d
```

启用 Compose profile 前，在根目录 `.env` 设置独立 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`，并在挂载的 TOML 中设置相同的 `preview_worker_token` 与 `preview_worker_url = "http://preview-worker:8788"`。Worker 不发布宿主机端口，只与 Server 加入无外网的 `preview-internal` 网络。

同一 Compose 还会启动独立 Admin Nginx 容器，默认地址为 `http://127.0.0.1:8080`，可用 `DSH_CONNECT_ADMIN_HTTP_PORT` 修改。Admin 托管 React 构建产物和 SPA 路由，并把同源 `/v1/`（含 WebSocket）代理到 `DSH_CONNECT_RUST_UPSTREAM`，默认 `http://server-rs:8787`。Admin 容器不读取后端 `.env`，不需要数据库或 Token；Rust API 必须显式启用后才能登录。当前 Rust Admin API 尚不完整，未实现的管理页不能视为可用。

显式启用 API 时挂载 `dsh-connect-rs-attachments:/data/attachments` 并配置外部 `server_url`；如需上传附件，确认 TOML 中 `attachments_mode = "readwrite"`。只有专用实例允许设置 `run_migrations=true`；不得让 Go/Rust 同时自动迁移同一数据库。该开发镜像不是生产切换或完整 v1 兼容承诺。

## PostgreSQL 18 与 migration

`PgDatabase::migrate()` 只会在 TOML 的 `api_enabled=true` 且 `run_migrations=true` 时由主入口调用。API 开启但未授权 migration 时，启动会验证 SQLx baseline 和关键表，失败关闭。禁止 Go/Rust 同时自动迁移同一个生产库。

当前 baseline 来自真实 Go/ent PostgreSQL 18 schema，保留全部 18 张业务/历史表及索引。它只新增缺失表/列，并替换已知的旧全局 requestId 唯一索引；不删除业务行、旧手机表或旧 Expert 表。集成测试验证：

1. 全新库与真实 ent schema 的全部列定义、identity 和索引指纹一致，重复迁移不改版本账本。
2. 无 SQLx 账本的现有 ent schema 可被接管，缺 `last_seen_at` 的设备表升级后数据保留。
3. pre-actor 幂等表升级后旧行保留，两个 actor 可复用同一 requestId，同 actor 重复仍被拒绝。

在专用 PostgreSQL 18 测试实例上运行：

```sh
DSH_CONNECT_REQUIRE_PG=1 \
DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
make check-server-rs
```

测试账号需要连接 `postgres` 管理库并具有 `CREATEDB`。每个用例创建独立、内部生成名称的临时 database，结束后 `DROP DATABASE ... WITH (FORCE)`；不得把该 URL 指向生产实例。没有 URL 时本地集成测试明确跳过；CI 设置 `DSH_CONNECT_REQUIRE_PG=1`，缺失或失败不会算作通过。

## 持久幂等 Store

应用层以 `CommandActor::Bootstrap` 和 `CommandActor::Mobile(UserId)` 替代可混淆的空字符串；成功结果、错误 code/message/retryable/details 和时间通过 `IdempotencyRecord` 表达。PostgreSQL 适配器保留原始 JSON 字节，不用 serde 重排持久结果。

`complete` 是单条原子 INSERT：唯一约束决定首个完成者，并发重复返回 `AlreadyExists`。真实 PG18 测试覆盖成功/失败回放、Unicode 字节、历史空 error_code、Bootstrap/Mobile/不同 Mobile actor 隔离，以及 8 个并发完成者只有 1 个写入。后续 flight、命令取消和 outcome-unknown 恢复必须在应用/运行时层实现，不能塞进该 Store。

## Durable command flight 与取消

`DurableCommandService` 在应用层按 actor+requestId 注册 flight，同 key 等待者共享一次后台执行。全局 registry 只做短同步临界区，不跨数据库或 Transport `.await` 持锁；后台任务由 `TaskTracker` 持有，调用者只等待 watch 结果。默认最多 1024 个 flight，满载只拒绝新 key，已有同 key 等待者仍可共享结果。

| 场景 | 当前语义 |
|---|---|
| 已完成同 key + 同 method/device/hash | 回放首次持久结果，不再调用 Transport |
| 在途或已完成同 key + 不同输入 | `idempotency_conflict` |
| Mobile key 对应历史空 actor 记录 | 失败关闭，不执行新命令 |
| `NotSubmitted` 失败 | 不落持久结果，允许沿原 requestId 重试 |
| `SubmittedOrUnknown` 失败 | 持久化错误并回放，不自动重发 |
| HTTP/其他等待者取消 | 后台命令、结果持久化继续 |
| shutdown | 停止新准入，等待已登记任务结算；组合入口负责设置有界 timeout |
| 结果后持久化失败 | 返回 `internal_error`，并在当前进程保留失败终态；同 key 重试只回放错误，不再次执行 |

**仍未解决的硬崩溃窗口：** Transport 已执行、持久结果尚未提交时若进程直接崩溃，当前 schema 没有 durable submitted 状态，重启不能证明首次结果。本轮只测试可注入的取消、错误和关停，不声称进程 kill 后 exactly-once。修复需要单独设计 `started/submitted/completed/outcome_unknown` 与恢复协议，不能在此暗中改变线上语义。

## Connector WSS CommandTransport

`adapter::connector::ConnectorTransport` 已在真实 Axum WebSocket 上实现 `CommandTransport`。`ConnectorDriver` 由调用方放入受监督任务，不在构造函数中偷偷 detach；单写者 Tokio mutex 串行化帧写入，pending map 只做短同步临界区且最多 1024 项，每个请求以 oneshot 关联 result/error。

| 写入阶段 | 映射 |
|---|---|
| 连接已关闭、device 不匹配、非法 JSON、重复 pending | 写前失败，`NotSubmitted` |
| 等待写锁超时 | 尚未写帧，`NotSubmitted` |
| 写帧失败或写帧超时 | 可能部分写入，`SubmittedOrUnknown` |
| 写成功后断线或响应超时 | `SubmittedOrUnknown` |
| Connector result/error | 保留 result/details 原始 JSON 字节；error 属于 `SubmittedOrUnknown` |

Deadline 覆盖等待写锁、写帧和等待响应。写入失败/超时会通知 driver 退出，pending guard 在超时、取消和响应后按 generation 清理，旧请求不会误删同 ID 的新 pending。未知扩展字段保持兼容，malformed result/error 不阻断后续有效响应；event 帧暂不阻塞命令关联，但事件分发尚未实现。

本地测试使用真实 Axum WebSocket 与 `tokio-tungstenite` 客户端，覆盖 command 信封、raw result、error details、响应超时、写后断线、写前离线、重复 pending 和非法参数。TLS 仍由后续部署入口终止，本测试不是公网 WSS 或真实 DSH 验收。

Connector route 已在显式 Rust API 模式挂接；配对和事件/follow 仍未实现。

## 已认证设备 route 与单权威 Hub

`DeviceStore`/`PgDeviceStore` 只处理设备凭据和 presence：token 以 SHA-256 小写 hex 查询候选并做常量时间比较，认证成功更新 online/last_seen_at，二次复核拒绝 revoked/waiting/token 轮换，mark_offline 不覆盖 revoked 终态。

`adapter::connector::connector_router` 提供 `GET /v1/connector/ws`：

- 仅接受 `Authorization: Bearer <device token>`，缺失或无效统一 v1 401 JSON，不实现 `pair.start`。
- 升级后设置有界 message/frame 上限和 20 秒 heartbeat。普通协议配置为 64 KiB；为兼容 Go 对旧 Expert manifest 转义外层的现行处理，本入口默认允许最高 448 KiB，而不是提前断开再丢失明确的退役错误。
- 注册 Hub 后再次复核凭据，失败则关闭连接。
- 每设备只有一条权威连接，新代际在锁内登记，旧连接在锁外有界关闭；Ping/Pong 控制写入也有 5 秒上限并可被 close_signal 取消。
- 认证→注册→复核与 unregister→offline 使用同一 Tokio lifecycle mutex 排序，旧 driver 再按 generation unregister；只有当前代际可以清除 Hub presence，且新认证不会被旧 offline 后置覆盖。

真实 WS 测试覆盖无效凭据、替换连接、注册后复核失败、Ping 和读上限；真实 PG18 测试覆盖认证/presence、revoked/waiting、token 轮换和 revoked 终态。在线吊销后的主动断连、启动时清理陈旧 online、配对和事件/follow 尚未接入。

## Prompt 垂直切片

`PromptService` 将已认证 actor、device/workspace/session、text/mode/timeout 转换为 `session.prompt`，并通过动态 `CommandTransportProvider` 从单权威 Hub 获取当前连接。Flight 仍按 actor+requestId 全局共享，不因设备动态路由而拆开。

- `PgPromptAuthorizer` 先要求设备状态可用、当前 grant 含 `prompt` 且 workspace 存在。Bootstrap 直接使用该桌面权限；Mobile 还要求账号 active，并满足 owner 派生权限或 enabled 共享策略，最后与本人 visibility 相交。无策略、只读策略、禁用账号和显式隐藏均失败关闭。
- 当前为 text-only，不包含附件、Expert 或 Mobile HTTP 登录/策略入口。
- Params 使用有类型 serde 结构生成 `clientTimeZone=UTC、content、mode、sessionId`，字段顺序和 HTML 转义由共享 golden 固定；普通 prompt 不额外添加 `workspaceId`，真实 session→workspace 归属仍由 Connector 复核。
- Mobile 成功结果在持久化前通过 `BTreeMap<String, RawValue>` 反映射 requestId：顶层按 Go map 排序，嵌套 raw JSON 保持原顺序；错误、缺失、异 ID、非对象和 Bootstrap 结果保持原样。

真实 PG18 + 认证 Hub + WS Connector 集成测试已验证：精确 command params、requestHash、首次执行、无 Connector 重放的持久重试、workspace 越权，以及离线 `submitted=false` 不落库。Mobile 共享策略链路还验证了 Connector 收到 actor 隔离 wire ID、响应恢复原 requestId，并在 visibility 撤权后禁止持久结果绕过重新授权回放。

授权现在同时在用例准入和真实写入点执行。`CommandEnvelope` 可携带 `SubmissionFence`；ConnectorTransport 在持有单写者锁时获取 permit，并在 socket 写完成后立即释放，不延长到响应等待。Fence 获取受原命令 deadline 约束，拒绝/超时均为 `NotSubmitted`。

`PromptRevocationGate` 与提交 fence 共享 Tokio RwLock：提交持读锁并完成授权复核及写入，撤权方必须通过 `lock_revocation()` 持写锁执行 Store 更新。该 gate 由同一个 PromptService 及其 clones 共享，不能用一次普通 DB 更新绕过 fencing。

`PgPromptRevoker` 已把三条真实 PG 更新接入该 gate：设置用户 workspace visibility、按 revision 禁用共享策略、移除桌面当前 prompt scope。策略 revision 冲突失败关闭，scope 更新保留其他动作。直接 PG 测试覆盖 owner、共享策略、隐藏/恢复、禁用策略、失效 revision、桌面 scope 收窄和禁用账号。

新增故障测试证明：准入后撤权会在写前拒绝且不产生持久记录，真实 WS Connector 收不到任何帧；提交 permit 持有期间 revocation 不完成，写入结束后才继续。

## Mobile 登录、Token 与 HTTP Prompt

`MobileAuthService` + `PgMobileAuthStore` 已实现真实凭据生命周期：

- 邮箱规范化、bcrypt 密码校验和 active 账号检查；密码校验放入 `spawn_blocking`。
- 登录创建 mobile device，Access/Refresh 使用 32 字节随机值和 URL-safe base64，数据库只保存 SHA-256 hash。
- 默认 Access 15 分钟、Refresh 30 天；Access 认证同时要求 device/user active 且未过期。
- Refresh 在 PG 事务和设备行锁内轮换；旧 Refresh 默认 24 小时宽限，宽限重试只更新 Access 并保留客户端持有的 Refresh。零宽限并发测试只有一个成功。
- Logout 保留审计行但吊销设备并清空所有 token hash/有效期。

`adapter::mobile::mobile_router` 提供登录、刷新、登出、`/v1/mobile/me` 和 text-only `/v1/mobile/sessions/{sessionId}/prompt`。普通 REST 只接受 Authorization header，query accessToken 一律拒绝；DTO 严格拒绝未知字段，当前 attachments/Expert 不会被静默忽略。

登录限流按 ConnectInfo 来源 IP + 规范化邮箱，每分钟 5 次失败后阻断 5 分钟，最多 4096 个进程内条目。准入会原子占用 in-flight permit，失败数与进行中请求共用 5 个预算；成功、失败、内部错误和取消分别结算，避免并发突发绕过首批失败计数。零宽限 Refresh 在 SQL 查询层只匹配 current token，不接受 previous-token 分支，避免等待行锁的旧时间戳造成双成功。组合 Router 时必须使用 `into_make_service_with_connect_info::<SocketAddr>()`。

真实 PG18 + HTTP + 认证 Hub + WS Connector 测试从登录响应取得 token，完成 Mobile prompt 和原 requestId 响应，验证无新帧持久重放、严格 JSON、Refresh 宽限、旧 Access 失效、query token 401 和 logout 后 401。这些 Router 已在显式 Rust API 模式挂接；logout 后的事件断流和语音清理由 `RevocationRegistry` 与 `SpeechService` 接入。

## DSH 原生语音与 TTS 预取

显式 Rust API 模式提供完整 Mobile DSH 原生语音入口：`speech/catalog`、ASR `start/chunk/finish/cancel` 和 TTS `start/next/stop`。普通操作要求手机登录与账号均为 active，有效用户策略、桌面 grant、workspace visibility 均包含 `speech`，并在 Connector socket 写入前通过共享 revocation gate 再次校验。`ownerId` 由 Server 从用户和手机登录设备派生，upload/playback 同时绑定用户、手机、桌面和工作区；手机提交的 `ownerId` 或其他未知字段会被严格拒绝。

- ASR 保持 16 kHz / mono / PCM16、canonical base64 和单片最多 16 KiB 的 v1 契约，音频只在 Connector 内存中组装并在 finish 时转写。finish 与 TTS start/next 使用 120 秒命令界，其他命令使用 15 秒界。
- TTS 每个播放会话只有一个串行预取循环，在首次手机 next 前即可开始桌面合成；手机拉取与后续桌面合成并行，减少 unary RTT 和分段切换造成的播放断粮。内部每次只拉一个 Host 帧，再按手机 `maxFrames` 和 24 KiB 响应总量组包，避免大 PCM 帧被双帧预取打断。Server 缓冲最多 256 KiB PCM 或 32 个响应批次，达到任一水位即暂停，不为未来音频建立无界队列。
- 手机仍按原 `maxFrames` 和顺序取帧。每个 playback 保存最多 16 个逻辑 next 的 requestId 音频响应；同一请求重试不会再次消费音频，异参重用返回 `idempotency_conflict`。另有最多 1000 条有界历史，历史窗口内响应淘汰后的旧 ID 失败关闭，不会消费新音频。内部预取使用独立 requestId，不写入 PostgreSQL 幂等表、Session、附件或审计正文。完成项有独立的有界历史配额，不占活跃操作名额。
- stop/cancel 是 owner-bound best-effort 清理；logout、手机/用户/桌面撤权、策略或 visibility 变化通过 `RevocationRegistry` 中止预取并清理桌面工作。Server 关停先结算语音清理再关闭 Connector Hub。

核心单元测试覆盖归属隔离、canonical PCM、大帧组包、首次拉取前预取、重放淘汰失败关闭、缓冲水位暂停/恢复、完成项状态和撤权清理。真实 PostgreSQL/HTTP/Connector 与真实 DSH Host/真机验收分别按测试环境和部署条件执行，不能由这些单元测试代替。

通用 HTTP 审计中间件目前不冒充 Go 的 `mobile.speech.*` actor/requestId 归因审计；该审计需在真实 Mobile actor 边界单独补齐。音频和转写文本始终不得进入审计详情。

## 主二进制与有界关停

`dsh-connect-server` 默认仅提供健康检查，不连接数据库。显式 API 示例：

```toml
# server-rs/config.toml；其余必填项见 config.example.toml
api_enabled = true
run_migrations = true
```

```sh
make run-server-rs
```

Fresh/ent 接管后可把 `run_migrations` 改回 `false`；启动会验证 baseline。未迁移库拒绝启动，不会暗中迁移。真实进程 smoke 覆盖健康模式不连库、显式迁移、已接管重启和未迁移拒绝。主入口先成功绑定监听端口，再执行任何数据库启动副作用；地址占用失败不会迁移或清理仍在运行实例的 online presence。Rust 当前不执行 Go 的 Owner bootstrap、邀请或 Admin 初始化；fresh 数据库仍需通过现有受信管理流程准备用户与设备，不能把空库启动等同于完整产品可用。

SIGINT/SIGTERM 后先取消 HTTP 新准入，并立即关闭 follow/prompt/Hub，再等待 HTTP 排空；每个阶段最多 10 秒。随后等待命令结果、后台任务，最后关闭 PostgreSQL。主入口始终提供 ConnectInfo，Mobile 限流可用。

## 在线吊销与订阅关闭

`RevocationRegistry` 是有界（4096）的进程内订阅注册表，按 user/mobileDevice/desktop 关联关闭原因。`close_all` 是终态，关闭后拒绝新订阅，已有订阅收到 `RegistryClosed`。它是未来 Mobile follow WS 的取消 seam，不伪造尚未实现的 session 事件接口。

- `PgMobileSessionRevoker` 在 revocation gate 内完成 logout 吊销，再关闭对应手机订阅；主入口的 Mobile logout 已使用该路径。
- `PgPromptRevoker` 必须显式注入共享 Registry，在 visibility 隐藏和策略禁用后关闭相关用户订阅，在桌面 prompt scope 收窄后关闭该桌面的匹配订阅；策略成员在 UPDATE 前解析。
- `ConnectorDeviceRevoker` 持 Hub transition 执行 token 吊销，幂等关闭当前权威 Connector WS 和匹配订阅；旧代际不能把 revoked 改回 offline，新认证随后也会 401。
- 主进程退出时 `close_all()` 释放剩余订阅。

真实 PG/WS 测试验证 logout 通知、策略/visibility/scope 通知、桌面吊销断连与重连拒绝。Admin 桌面 revoke/delete HTTP 已复用该撤权路径，并同时持有 `PromptRevocationGate` 写锁；同一 Registry 也通知 `SpeechService` 清理对应语音操作。

## CLI 后续设计约束

CLI 的目标是让 DeepSeek Harness 等 AI Agent 能安全地管理 DSH Connect，而不是新增一条绕过 Server 的管理通道。

- 所有能力通过 Server 的版本化 API 和既有权限模型执行；CLI 不直连 PostgreSQL，不读 DSH 文件，不调用任意 Shell。
- 默认提供稳定 JSON 输出、结构化错误和退出码；人类可读表格只是展示层，不作为 Agent 解析契约。
- 明确区分只读与写命令。高风险写操作需要显式参数/确认，非交互模式失败关闭，不能隐式永久授权。
- Token 从环境或安全存储读取，不设计 `--token` 明文参数，不写入日志、shell history 或持久配置。
- 请求超时、重试和 `requestId` 语义由具体用例定义；结果不确定时不得生成新 ID 盲目重发。
- 首个业务子命令实现前，先定义 API client、机器输出 schema、错误码映射与测试矩阵。

## Session follow / Mobile event WS

显式 Rust API 模式现已挂接 `/v1/mobile/events/ws`。Access Token 优先取 Authorization header，浏览器 WS 可回退到 query token；device/workspace/session/cursor 经过校验，读取权限使用与 Mobile prompt 相同的 active user、owner/enabled policy、当前桌面 grants 和 visibility 公式。

- 每 device+session 仅一个订阅，新连接以 `follow_superseded` 关闭旧连接。
- 订阅注册后重新认证手机；pending follow 同时响应撤权和客户端断开，opening 发送前再次确认未撤权。
- 每订阅 64 条有界队列，慢消费者收到 `slow_consumer`，Connector 断连收到 `device_offline`。
- `session.follow` 携带 `followId、stream=true、compact=true` 和可选 cursor；opening `follow.result` 先于实时事件。
- 只转发 display-safe 白名单：assistant.stream、snapshot/resync/connector.error/attachment.ready，以及 user/assistant message、turn start/end、model selection 等 session.event。
- RevocationRegistry 有优先级地取消流，撤权后不再发送缓存事件。
- 所有退出路径通过 RAII 使用原连接、原 followId 调度受跟踪 `session.unfollow`。
- Connector 替换在注册新代前关闭旧订阅，普通断连只由当前代际 unregister 关闭，避免静默死流和旧代误伤。

真实 PG + Connector WS + Mobile WS 集成测试覆盖 opening 顺序、cursor、assistant.stream、tool 事件过滤、user/message、Connector 替换后旧流 device_offline 与新代重新 follow、visibility 吊销错误和精确 unfollow。主进程关停先关闭 follow/event，再结算 prompt 和 Hub。另有 `GET /v1/events/ws` 提供 bootstrap debug 流：仅 Authorization Bearer、桌面设备状态与 `read` scope 校验、`compact=false`、原始 debug 事件转发、可选 cursor/timeoutMs 和精确 unfollow；仍不提供独立 Server 事件存储。

## Go/Rust 黑盒差分与 Go 回滚

`infrastructure/tests/go_differential.rs` 会启动真实 Go 和 Rust Server 二进制，在独立 PG 数据库中预置同一用户/设备，比较登录用户投影、严格 JSON 错误、完整 Connector command 帧、prompt 状态/响应和无新命令的持久重放。比较只规范化 HTTP 行尾换行，不忽略字段、错误码或结果内容。

随后测试在 Rust 已写入的同一数据库上停止 Rust 并启动 Go，验证：Go 接受 Rust Access Token、无 Connector 时仍能回放 Rust 持久 prompt 结果、接受 Rust Refresh Token 轮换，并能用新 Access 完成 logout。这是单实例整体回滚演练，不是双写或双活。

本地运行需同时设置：

```sh
DSH_CONNECT_REQUIRE_DIFFERENTIAL=1 \
DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
DSH_CONNECT_GO_SERVER_BINARY=/absolute/path/to/go-server \
DSH_CONNECT_RUST_SERVER_BINARY=/absolute/path/to/dsh-connect-server \
cargo test -p dsh-connect-infrastructure --test go_differential -- --nocapture
```

测试账号需要 CREATEDB。普通 `make check-server-rs` 未提供双二进制时明确跳过该专项；跨组件 CI 构建两个二进制并强制执行。当前差分覆盖 Mobile 登录/prompt/refresh/logout 和桌面配对子集，不代表 Admin、附件、审批等未实现协议已完成。

## 桌面配对与授权

显式 Rust API 模式现提供 `POST /v1/pairing/desktop-codes`、`GET /v1/devices`（均使用 bootstrap token）和未认证 Connector WS 的完整配对状态机。设备列表按 ID 排序并返回 Go 兼容的公开 Device DTO，不包含 token hash 或 Admin 专有的 `hasToken`：

1. `pair.start` 在 PG 事务内消费一次性 code、创建 waiting 设备并返回 challenge；重复/过期 code 默认拒绝。
2. `pair.authorize` 在同一连接提交非空、唯一的 workspaces 和 scopes，校验 pairing token hash 与 5 分钟 challenge。
3. 第二笔事务写入 grants、签发 device token 并置 online；同一 WS 完成 Hub 注册与凭据 revalidate 后才发送 pair.complete，失败会注销并标 offline。

握手等待期间响应 Ping/Pong；未认证 request/command 返回 unauthorized 但保留 challenge，不会因控制帧烧毁已消费 code。

配对码使用 15 字节 base32 分组，设备/配对/device token 使用随机 `dev_`、`dpt_`、`dct_` 值；指纹沿用 `SHA256(deviceID + "." + pairingToken)` 前 16 字节大写。数据库只保存 hash，明文只出现在创建 code、challenge 和 complete 响应中。

真实 PG/WS 测试覆盖 bootstrap 鉴权、完整握手、Ping/Pong、控制帧保活、grants 落库、complete 前 Hub 注册、Hub 关闭错误与 offline、device token 重连和 code 一次性消费。Go/Rust 差分还比较 challenge/complete 结构、token 重连和 `pairing_code_used`。Admin 已提供配对码签发与最近 20 条生命周期记录；尚未提供个人自助配对码。

认证后的 Connector `request` 通道现支持 `pair.updateGrants`：参数与嵌套 workspace 严格校验，同一连接的更新串行执行，PG 在行锁事务内替换 grants；更新与 prompt/interaction 提交 fence 共用撤权写锁，提交后通过共享 `RevocationRegistry` 关闭该桌面的 follow 与语音操作。每条连接最多 16 个并发控制请求，单个请求 15 秒超时；断连会取消未完成的 Store future，旧连接不得继续提交 grants。

## Session create / list / transcript

显式 Rust API 模式提供 Mobile `GET /v1/mobile/access`、`GET /v1/mobile/devices`、`GET/POST /v1/mobile/sessions` 和 `GET /v1/mobile/sessions/{sessionId}/messages`。access 返回当前用户有效桌面、工作区和实际 scopes，不包含文件系统路径。devices 按 owner 返回安全设备摘要；隐藏全部工作区不会移除自有设备，可见/总数分别统计。session list 的 deviceId/workspaceId 是独立可选过滤器；缺省时按最多 4 路并发聚合有 read 权限的桌面，执行带 `workspaceIds` 和 `pageBytes=57344` 的 `session.list`，再按 workspace 过滤并合并各桌面结果与 warnings。

- 新建会话要求 prompt 权限，复用 PostgreSQL 持久幂等、提交 fence 和独立 requestId；可选 `agentPreset=standard|cordis` 严格校验并参与请求哈希，省略时保持 Host 默认，显式值与桌面回显不一致时失败关闭且重放不会重复创建。首条 prompt 使用新 sessionId 和独立 requestId。
- `GET /v1/mobile/sessions/{sessionId}/expert` 保留旧专家会话的只读状态投影，通过 `session.expert.get` 获取并在 RPC 前后复查 read；严格校验普通、旧专家和 unknown 状态，读取失败仍由移动端失败关闭，不会退化为普通会话。
- transcript 使用 `session.transcript`，透传 cursor、limit（默认 30，1..100，空值同 Go 使用默认值）和 15 秒命令界；严格 DTO 会拒绝已知字段类型错误、丢弃未知字段，并规范化 occurredAt、null/缺省值和 Go 的 omitempty 规则。
- session list 按 Go 语义聚合最多 128 页、20000 行和 8MiB，每页执行前及最后一页后复核 read；后续页失败、非法/重复游标或重复条目会丢弃该桌面全部页面并转为 warning，不发布部分结果。`updatedAt` 按真实时间全局排序，序列化保留 RFC3339 offset 并压缩无效小数尾零。
- session list、transcript 和旧专家投影都在 RPC 前后校验 active user、owner/enabled policy、当前 grants 和 visibility；RPC 期间撤权不得返回数据。
- transcript 拒绝将合成 message-id 错标为 persistent；Server 不读取 DSH 文件。
- bootstrap token 可使用契约 `GET/POST /v1/sessions`、`GET /v1/sessions/{sessionId}/page`、`POST /v1/sessions/{sessionId}/prompt` 和 `POST /v1/sessions/{sessionId}/cancel`。所有命令先校验桌面状态与 read/prompt/cancel scope，create 还校验 workspace grant；create/prompt 复用 PostgreSQL 持久幂等和提交 fence，授权拒绝作为可回放失败结果持久化。page/list/cancel 使用独立命令；同时保留 `/v1/debug/sessions` 与 `/v1/debug/sessions/{sessionId}/messages` 私有原始只读中继，后者不替代契约接口。
- 单桌面 list 的 Connector RPC 失败返回 Go 兼容的 `200 + warnings`；transcript/命令错误保留 Go 的 HTTP 状态和 details，query 解析错误也使用 v1 JSON。

Go/Rust 差分覆盖 access 与 owned-device 投影、省略/标准/创作 preset 创建、持久重放、异参冲突、非法 preset、桌面 preset 不匹配、新 sessionId 首条 prompt、无过滤及单过滤器 session list、多页游标、跨页时间排序、方法、params、timeout、实际 scopes、会话过滤、device/workspace 名称、非空 transcript 与 occurredAt 尾零、旧专家只读投影、离线 warnings、timeout details、隐藏 workspace 和非法 limit；另覆盖 Bootstrap session list/create/page/prompt/cancel 及 create/prompt 无重复帧重放。尚未实现 Expert 管理。

同一 Session Router 还提供 `GET/POST /v1/mobile/sessions/{sessionId}/queue`：GET 支持完整游标分页、RPC 前后 read 复核和 Mobile 原始 requestId 还原；POST 仅接受 remove/steer，复用 prompt scope、提交 fence 与 PostgreSQL 持久幂等，并校验桌面 `{accepted:true}` 确认。真实 PostgreSQL 18 + Mobile HTTP + Connector WS 闭环覆盖路由、游标、requestId 还原、严格输入、更新回放与异参冲突。

## Mobile 工作区、取消、Preset 与反馈

- `GET /v1/mobile/workspaces` 按当前用户 owner/enabled policy、桌面 grants 和 visibility 展平有效工作区，返回在线状态与实际 scopes，不包含文件系统路径。
- `POST /v1/mobile/sessions/{sessionId}/cancel` 使用独立 `cancel` scope，HTTP 准入后在共享撤权 fence 内再次校验，直接发送 `session.cancel`，不写 PG 幂等表。
- `GET /v1/mobile/sessions/{sessionId}/preset` 通过只读 `session.preset.get` 返回 `standard|cordis` 或 `unknown`，RPC 前后复核 read，不创建 Session 或激活 Agent。
- 消息反馈提供 `GET /v1/mobile/sessions/{sessionId}/feedback` 与 `PUT/DELETE /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback`。反馈只经 Host Session Log 和 Connector 进程缓存/Host CAS 去重，Server 不写幂等副本；支持严格 ifVersion、版本冲突、目标不存在、旧 Connector 不支持映射和响应一致性校验。

## 附件 Preview

- `GET /v1/mobile/attachments/{attachmentId}/preview` 复用原附件归属、read 授权与 fetching 生命周期。PDF 直接返回并支持 ETag/304；DOC/DOCX/PPT/PPTX/XLS/XLSX 通过独立 preview Worker 转换，Server 进程不执行 Office。
- Worker 地址、token、超时和大小限制使用严格 TOML 配置。缓存 key 为 `sha256(originalSHA + "\\x00libreoffice-pdf-v1")`，派生 PDF 与原 blob 分离并原子发布；同 key 转换合并 flight，并发、失败回放、损坏缓存和关停均有界。未配置 Worker 时 PDF 仍可用，Office 返回 `preview_unavailable`。
- Server 侧真实 HTTP mock Worker 测试覆盖 PDF/Office、缓存与 304、fetching/converting、并发上限、超时取消、错误映射和原下载回归。

### 独立 Rust Preview Worker

`crates/preview-worker` 提供与 Go Worker 相同环境变量和内部 HTTP 接口的 `dsh-connect-preview-worker` 二进制；根目录执行 `make run-preview-worker` 即可启动。它不读取 Rust Server TOML、不连接数据库，`GET /healthz` 返回 `ok\n`，`POST /convert` 只接受共享 Bearer Token、固定 Office 扩展名和原始字节。

- 输入流式写入每请求 0700 临时目录中的固定 `source.<ext>`（0600），不使用展示文件名。LibreOffice 无 Shell 执行，stdio 置空，只获得 `HOME/TMPDIR/SAL_DISABLE_OPENCL` 与可选 `PATH/LANG`；Worker Token 和其它部署秘密不会进入子进程。
- 并发槽覆盖排队、写输入、转换和输出读取。排队与上传受统一 deadline 约束；每个占槽转换由独立有界任务持有，超时或 HTTP Future 断连取消都会终止整个 LibreOffice 进程组、等待直接子进程回收后才释放槽位和目录。Compose 与 smoke 启用 `init` 回收重托管孤儿；上传超时同时修复了 Go 慢上传可长期占槽的问题。
- Worker 单元测试覆盖配置、鉴权、固定文件名、并发与排队、上传/转换超时和 PDF 校验。`tests/go_differential.rs` 启动真实 Go/Rust 二进制与同一假 `soffice`，比较 28 组状态码、关键响应头和响应体，包括成功、401/404/405/413/415/422/504。
- 已知传输层差异包括 hyper/Go 的 header 读取与空闲连接超时、头部上限、路径清洗跳转和 HTTP framing；正常 Server Client 不依赖这些行为，但 Worker 仍只能部署在隔离内网，连接层防护对齐项保留在 TODO。真实 LibreOffice 镜像转换由 `scripts/ci/preview-worker-smoke.sh` 单独验收，单元测试和假 Worker 差分不代替版式或视觉验收。2026-12-26 本地 `linux/amd64` 镜像已通过真实 DOC→PDF smoke；复杂版式、中文字体和移动阅读器视觉仍需专项验收。

本地强制执行 Go/Rust Worker 差分：

```sh
go -C server build -o /tmp/dsh-connect-go-preview-worker ./cmd/preview-worker
DSH_CONNECT_REQUIRE_WORKER_DIFFERENTIAL=1 \
DSH_CONNECT_GO_PREVIEW_WORKER_BINARY=/tmp/dsh-connect-go-preview-worker \
cargo test --manifest-path server-rs/Cargo.toml \
  -p dsh-connect-preview-worker --test go_differential -- --nocapture
```

## 模型目录与选择

显式 Rust API 模式新增：

- `GET /v1/mobile/workspaces/{workspaceId}/model?deviceId=...`：new-session catalog，不创建 Session 或激活 Agent。
- `GET /v1/mobile/sessions/{sessionId}/model`：sequenced/migration-required catalog。
- `POST /v1/mobile/sessions/{sessionId}/model`：`session.model.select`。

catalog 使用 read 授权和 RPC 后复查，严格校验 device/workspace/session、projectionKind、default/effective/lastUsed/next selection；null 数组归一为空数组，new-session 保留 Go 的 `lastUsed: null` 与 `next: null`。

model.select 复用 PromptService 的 prompt scope、提交 fence、PG 幂等记录和后台 flight；params 只含 sessionId/workspaceId/provider/model/reasoningEffort，响应必须回显同一 requestId、sessionId 和精确 selection。重放同 requestId 不产生第二条 Connector 命令。

Go/Rust 差分覆盖两种 catalog、selection、命令帧、响应和持久重放。agentPreset 只读与审批管理见前文；旧 Expert 工作流仍不实现。

## 附件上传、下载与 prompt 引用

显式 Rust API 模式实现 TOML `attachments_mode="off"|"read"|"readwrite"`（默认 read）和 `attachment_dir`。off 关闭全部附件入口，read 仅允许下载，readwrite 才允许上传。

- `POST /v1/mobile/sessions/{sessionId}/attachments` 接收 raw bytes 和 `X-DSH-Attachment-Name`，要求 Content-Length，单文件最大 20MiB；display name 禁止路径分隔符。
- 字节按 SHA-256 内容寻址原子落盘，目录权限 0700、文件权限 0600；数据库只保存索引和 upload/mobileDevice/device/session/workspace 绑定。
- Mobile 按记录的 device/workspace read 授权下载，Connector 按当前设备 token 下载；响应校验实际内容 hash，并带 ETag/nosniff。
- prompt 最多 6 个附件，ID 必须唯一且属于同一手机、Session、device 和 workspace；只有 ready upload 可转为 image/file content part。
- off 不影响空 attachments 的普通文本 prompt；允许空 text + 附件，且不会生成空白 text part。
- transcript 中的附件状态由 Server 记录覆盖，桌面不能伪造 upload 的 ready/errorCode/sha256。
- transcript 仅学习合法 `att_` 消息附件的声明元数据，不重绑 `atu_` upload；ready/fetching 不因后续声明回退，failed 也不会被普通 known 刷新掩盖。
- Mobile 下载 known/retryable failed 附件时原子启动有界后台 `session.attachment.fetch` 并返回 `202 + Retry-After`；Connector 通过 `POST /v1/connector/attachments/{attachmentId}` 回传，Server 校验设备、Session、字节数和 SHA-256 后置 ready 并广播 `attachment.ready`。进程启动时会把遗留 fetching 恢复为可重试状态。

Go/Rust 差分覆盖 PNG 上传、Mobile/Connector 下载、空文本 prompt 附件帧、跨 Session 拒绝，以及真实 `att_ + source=message + state=known` transcript 声明经 202 抓取、Connector 回传到 200 原图的闭环。另修复 Go 上传 ID `atu_` 与下载正则 `att_` 不一致：仅 Mobile 下载接受两种前缀，Connector 上传和 transcript 学习不重绑 upload 行，但仍用现有 Server 行覆盖状态。

尚未实现附件过期 GC、删除或附件审计事件。

## Generated Expert

显式 Rust API 模式新增 `GET /v1/mobile/devices/{deviceId}/generated-experts`：使用 read 权限和 RPC 后复查，校验最多 200 个 display-safe Expert、唯一 name、64 位 revision、精确 command 和有界 display metadata，不接受桌面路径或角色原文。

Mobile prompt 的 `expert` 字段保持 omitted/null 区分：省略为普通 prompt，显式 null 为 400。存在 `{name, revision}` 时强制 `mode=queue`，params 增加 workspaceId 和精确 expert ref，durable method 切换为 `session.generated-expert.prompt`，仍复用 prompt scope、提交 fence、PG 幂等和附件 content parts。

Go/Rust 差分覆盖列表、prompt、revision 冲突、持久重放、显式 null、嵌套未知字段、`expert_changed/expert_unavailable`（409）、权限归一化和 `method_not_found → method_not_supported`（502，retryable=false，无 details）。另修复 Go 将 `expert:null` 当作 omitted 的问题，现两端均失败关闭。

不恢复旧版专家库/版本管理；仅保留 Admin 历史 Expert Release 只读接口。

## 远程审批与提问

显式 Rust API 模式现支持桌面 `interaction.request/resolved` 事件、Mobile pending 列表和一次性 decision：

- 最多 1024 个进程内 pending；reserved 项不可被重传改写或淘汰，24 小时过期上限，Connector 断连清空该设备 pending。
- `interaction.audience` 使用与 decision 相同的有效权限公式：远程审批策略和桌面 approve grant 必须有效，再检查是否存在 active 手机设备，其 active 用户在 owner/enabled policy、当前桌面 grants 和 visibility 下具有 approve。判定不依赖手机轮询或 `last_seen_at`，成功求值返回当前策略 `ttlMs`。
- Mobile 仅能看到当前 approve scope 允许的项；decision 前重新校验 allow-once/reject 或逐题答案，未知选项、重复答案和单选多答失败关闭。
- `interaction.respond` 使用持久幂等记录和 requestId，提交 fence 持读锁到 socket 写结束并重新校验 approve scope；并发不同 requestId 只有一个决定可进入桌面。
- decision 由 TaskTracker 后台执行，HTTP 断开不会遗留 reservation；成功项进入 decided 终态，只允许同手机同 requestId 做持久回放，不会再次下发。
- Connector resolved、过期、断连和 Server 关停都使 pending 失效；decision 失败可按原手机 reservation 恢复，已决定项不会重新开放给另一端。

Go/Rust 差分覆盖 approval pending、allow-once respond、并发决定仅一个成功、无第二帧、成功回放和断连清空；另逐字段比较 `interaction.audience` 的 `watching/ttlMs` 与 `pair.updateGrants` 的 Device 投影，仅规范化时间戳。真实 PG/WS 控制通道测试另覆盖 `interaction.audience` 的活跃手机、owner/policy、visibility、disabled 用户和 grants 收窄，以及无轮询手机的可投递判定。尚未实现实时交互推送。

## Owner/Admin、交互设置与审计

TOML `owner_email`/`owner_password` 可幂等创建首个 Owner；email 入库前统一 trim+lowercase，已有任意用户时不会覆盖现有凭据。Owner email/password 必须成对配置，`owner_name` 默认 Owner。

Admin 使用 bearer session，也接受配置后的 Bootstrap Bearer 并映射为 synthetic owner（`id=bootstrap`、`role=owner`）；空 token 不启用该通道，普通 Admin session 仍按原凭据表认证：

- `POST /v1/admin/auth/login` 校验 active owner/admin/auditor/member 与 bcrypt，明文 token 仅返回一次，数据库只存 hash，session 默认 12 小时有效。
- `POST /v1/admin/auth/logout` 撤销 session；`GET /v1/admin/auth/me` 返回无密码用户。auditor 可登录并只读访问管理页；active member 也可登录并仅获得个人资源身份，不获得全局 Admin 权限，个人 `/v1/me/*` 页面仍待实现。
- `GET /v1/admin/interactions` 返回当前 pending approval/question 的只读投影，含审批原因与题目，不含决定、答案或文件系统路径。
- `GET /v1/admin/settings` 仅 owner/admin 可读，返回 Server URL、token/session/command/attachment TTL、附件模式与大小限制，以及真实数据库探测。
- `GET /v1/admin/overview?tz=<IANA>` 使用真实设备、用户、审计、pending 与会话聚合；prompt trend 按 PostgreSQL 幂等完成记录和 IANA/DST 日界统计 7 天，recentActivity 最多 8 条、sessions 最多 5 条，并返回实际 warnings，不再使用占位值。
- `GET /v1/admin/users/{userId}/access-preview` 按 `(owner ∪ enabled policy) ∩ desktop grants ∩ visibility` 计算有效访问，隐藏/无 scopes 工作区不返回，在线状态来自真实 Hub。
- 历史 Expert Release 提供只读列表与详情；退役 approve/reject/withdraw 和 Mobile Expert 目录/prompt 不注册路由。
- `GET /v1/admin/audit` 支持 action/actor/deviceId/result/时间范围过滤和分页。
- `GET /v1/admin/sessions` 支持 Admin/Bootstrap Bearer，以最多 4 路并发聚合桌面 Connector 的会话元数据，支持分页、权限复核与单设备失败 warning；响应不包含正文、消息或工作区路径。
- `GET/PATCH /v1/admin/approval-policy` 管理 remoteEnabled 和 30..86400 秒 TTL。启动幂等创建 revision=1 默认策略行，更新使用原子条件 UPDATE；禁用立即清空 pending/decided，TTL 修改将现有项收窄到 createdAt + ttl，提交 fence 同时复查 enabled 与最新 expires_at。
- `GET /v1/admin/devices` 返回桌面、工作区、授权 scopes 与 `hasToken`；`PATCH /v1/admin/devices/{deviceId}` 改名，`POST .../revoke` 吊销并断开 Connector/事件订阅，`DELETE` 删除记录。读接口允许 owner/admin/auditor，写接口仅 owner/admin。
- `GET/POST /v1/admin/users` 与 `PATCH/DELETE /v1/admin/users/{userId}` 支持用户列表、创建、部分更新和删除。创建/更新仅 owner/admin，删除仅 owner；Owner target 二次保护、最后活跃 Owner 行锁保护、email 唯一约束和 bcrypt 凭据均生效。active member 可登录但不获得全局 Admin 权限。
- `GET /v1/admin/mobile-devices` 按最新创建排序返回手机登录设备，`POST /v1/admin/mobile-devices/{mobileDeviceId}/revoke` 清空全部手机凭据并关闭对应事件订阅。读接口允许 owner/admin/auditor，吊销仅 owner/admin。禁用/删除用户会在共享撤权 gate 内提交事务，并在锁外并发完成语音清理后关闭桌面连接、手机事件和相关 follow。
- `GET/POST /v1/admin/policies` 与 `PATCH/DELETE /v1/admin/policies/{policyId}` 支持访问策略列表、创建、更新和删除。成员必须引用已有用户；每条桌面规则只能引用该桌面已开放的工作区和 scopes，成员与工作区去重后保留首次顺序，scopes 按协议顺序规范化。更新/删除使用 revision 乐观并发控制；权限字段变化或删除在共享提交栅栏内写入，并关闭变更前后成员的事件订阅。
- `POST /v1/admin/pairing-codes` 由 owner/admin 签发一次性配对码并返回 `pairingId`；`GET /v1/admin/pairing-codes` 返回最近 20 条 active/waiting/used/expired 生命周期记录，不回显明文或 hash。

HTTP 审计中间件与领域审计记录关键写操作的操作者、来源 IP 和结果，不记录正文、token 或会话内容。真实 PG 集成测试覆盖 Owner 幂等、Admin 登录/me/overview、并发 revision 冲突、禁用审批与在途 fence、TTL 更新、审计查询，以及配对码签发/消费、设备列表/改名/吊销/删除的完整闭环。

尚未实现 Admin 邀请管理或实时交互推送。

## 验收报告

2026-12-23 的历史结果见 [Rust Server 验收报告](../docs/24-rust-acceptance-report.md)。2026-12-26 已在真实 PostgreSQL 18 下重新通过完整 `make check-server-rs`、Go/Rust 双二进制差分与 Go 回滚；跨组件 E2E 已越过 `/v1/sessions`、Bootstrap create/prompt/page/cancel、`/v1/events/ws`、用户创建和 member 登录，当前停在明确不实现的旧 Expert 接口 `/v1/mobile/devices/{deviceId}/experts`。真实 DSH 仍只完成隔离安装与 pending 诊断，未完成真实 Agent 验收。生产不切换。

## 后续顺序

已建立 `protocol/fixtures/v1/server_compat.json`，由 Go 和 Rust 共同验证 requestHash、Mobile wire requestId 与 Go JSON 编码。`DurableMethod` 固定当前六类持久幂等方法；新增持久参数形状前先扩展 golden。

跨组件 E2E 已支持通过 `DSH_CONNECT_E2E_SERVER_BINARY` 选择预编译 Server，但 Rust 尚未通过完整业务 E2E；当前停在明确排除实现的退役 Expert 接口。分项实施状态见 [TODO.md](TODO.md)。

下一步：

1. 进行完整 Go/Rust 验收与真实 DSH 安装态验证，再决定生产切换边界。

本阶段只提供 `0.4.0-dev` 开发镜像，不提供生产发布、Go 替换或业务兼容承诺。

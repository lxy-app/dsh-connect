# DSH Connect Rust Server

`server-rs/` 是 DSH Connect 唯一的 Server workspace，包含主 Server（`dsh-connect-server`）、独立 Office-to-PDF `preview-worker`（`dsh-connect-preview-worker`）与面向 AI/运维的 `dsh-connect` CLI。当前已实现 COLA crate 边界、严格 TOML 配置校验、健康检查、后台任务监督与优雅退出、PostgreSQL 18 migration、桌面配对与 Connector WS/Hub、Mobile 登录/会话/附件/语音/审批/模型/反馈与事件 WS、Bootstrap 会话与调试事件流、个人 `/v1/me/*`、Admin 管理接口、邀请生命周期与 SMTP 邮件验证、领域审计等能力。默认 `api_enabled = false` 仅提供健康模式（不连接数据库），业务 API 与 migration 必须分别显式启用（`api_enabled = true` / `run_migrations = true`）。5 个退役旧 Expert 接口明确不实现（见 [TODO.md](TODO.md#当前不实现的接口与能力边界)），Admin 代答 interaction 与实时 interaction WS 推送也不在 v1 范围内。

Server 的数据库仅为 **PostgreSQL 18**，不引入其他数据库类型或方言抽象层。真实 DSH Agent、真机与公网/长稳等剩余验收见 [TODO.md](TODO.md)。本文验证说明均指向当前仓库仍存在的 Rust 测试与脚本；本次文档更新未重新执行测试，不把文中引用等同于本次运行通过。

## COLA 与 Rust 的融合

借鉴 COLA 的用例编排、领域与技术细节分离、依赖倒置，但不复制 Java/Spring 的注解、Extension/BizScenario、通用 Repository/Mapper、事件总线或逐实体 DTO 仪式。

| Crate | COLA 职责 | Rust 落地方式与边界 |
|---|---|---|
| `crates/protocol` | 外部契约 | 版本化 wire DTO；事实源仍是根目录 `protocol/openapi.yaml`、AsyncAPI 和 JSON Schema |
| `crates/domain` | Domain | 纯 Rust 值对象、枚举和状态规则；不依赖 Axum、Tokio、SQLx、Tracing |
| `crates/app` | Application | 按业务能力组织 command/query 用例和所需 ports；不处理 HTTP/SQL |
| `crates/adapter` | Adapter | Axum HTTP/WebSocket handler/router、DTO 转换与 Connector/Mobile 实时 WS 接入；不直接访问 Store |
| `crates/infrastructure` | Infrastructure | 配置、日志、任务监督、PostgreSQL 连接/migration，以及附件文件存储/预览与 SMTP 邮件适配器 |
| `crates/server` | Start | 唯一 Server 业务 composition root；组装配置、用例、适配器和退出流程 |
| `crates/preview-worker` | 独立隔离服务 | 无数据库的 Office-to-PDF Worker；自有 env 配置、HTTP 入口和 LibreOffice 进程组装，不依赖 Server 业务层 |
| `crates/process-metrics` | 通用进程采集 | 无项目内依赖的当前进程 CPU/RSS/运行时长/线程采集、容量 1 快照与关停；供 Server 与 Worker 复用 |
| `crates/cli` | 独立管理入口 | 面向 AI 与运维人员的 `dsh-connect` CLI；只调用版本化 Server API，不依赖 `app`/`domain`/`adapter`/`infrastructure`/`sqlx` |

依赖方向：

```text
server ──→ adapter ──→ app ──→ domain
  │           │
  │           └──────→ protocol
  └──────→ infrastructure ──→ app/domain（实现 ports，不反向依赖 adapter）

cli ──→ 版本化 API client（reqwest/rustls + OS keyring）──→ protocol
```

只有 `server` 可以跨层组装 Server 业务实现；`preview-worker` 是独立隔离服务的 composition root，不访问数据库，也不依赖 Server 的 app/domain。`app` 按真实用例定义自己需要的 port，不预先建立通用 `Repository<T>`。转换优先使用 `From/TryFrom`，CQRS 只体现为有类型的 command/query 用例，不引入 bus。

当前 workspace 使用 crate 强制长期边界，但不要求为每个实体继续拆 crate。新层、trait 或抽象必须对应已经出现的耦合、替换或测试需求。

## 当前能力

- `GET /healthz` 返回 `{"status":"ok"}`，只表示进程存活且不查 PostgreSQL；`GET /readyz` 以 2 秒上限执行 `SELECT 1`，返回 `ready` 或 `not_ready`，收到关停信号立即变为 503，且不会泄露连接串或内部错误。
- `AppConfig` 只从 `--config` 指定的 TOML 文件加载业务配置，不读取 `.env` 或环境变量覆盖；要求非空 `bootstrap_token` 和 PostgreSQL `database_url`（仅接受 `postgres://` 或 `postgresql://` 前缀，其余 URL 拒绝启动）。
- `PgDatabase` 只使用 SQLx PostgreSQL 驱动；构建门禁 `scripts/check-pg-only.sh` 拒绝非 PostgreSQL 数据库驱动及嵌入式数据库原生库依赖进入依赖树。
- `migrations/202612210001_ent_baseline.sql`（baseline）与 `migrations/202612270002_durable_command_states.sql`（durable sidecar）内嵌于二进制，通过 SQLx `Migrator` 显式版本账本执行；是否以及何时迁移由 TOML 配置与调用方决定。
- `IdempotencyStore` 只提供按 actor+requestId 查询和原子完成；`PgIdempotencyStore` 将唯一冲突映射为 `AlreadyExists`，不在 Store 内执行命令或等待 WSS。
- `SecretString` 与自定义 `Debug` 避免配置日志泄露 Token、数据库 URL 和凭据。
- HTTP 连接由传输层 `CancellationToken + TaskTracker` 明确持有，支持有界接入、graceful/强制关闭和真实 WS upgrade；各业务后台服务继续使用自己的任务所有权与关停路径。
- SIGINT/SIGTERM 触发 Axum 优雅退出，随后取消并等待受监督后台任务。
- `dsh-connect` CLI 已落地认证、只读查询与 17 个普通业务写命令：版本化 API client（纯 `rustls`、禁重定向、`--ca-cert`）、`DSH_CONNECT_TOKEN` > OS keyring 凭据、`auth login`/`logout`/`status`、15 个只读查询命令（`auth status` 与 14 个管理只读子命令），以及统一 `--yes`/`--dry-run`/`--request-id` 确认幂等与 CAS `--revision` 的 17 个写命令（完整用法见 [CLI.md](CLI.md)）。个人 `/v1/me/*` 自服务写命令未声明；退役 Expert 写与 Admin 代答 interaction 永不实现。

## 本地检查与运行

工具链固定在 `rust-toolchain.toml`。在仓库根目录执行：

```sh
make run-server        # 按 server-rs/config.toml 启动（默认 api_enabled=false 仅健康模式；run-server-rs 为别名）
make check-server-rs   # 格式、Clippy、PG-only 依赖检查与 workspace tests
make run-preview-worker # 启动独立 Rust Office Worker（需 LibreOffice）
make build-cli         # 构建 release dsh-connect CLI（server-rs/target/release/dsh-connect）
make run-cli ARGS="overview --server http://127.0.0.1:8787" # 运行 CLI（凭据取 DSH_CONNECT_TOKEN 或 keyring）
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

默认仅健康模式（未设置 `api_enabled = true`）启动与探活：

```sh
cd server-rs
cargo run -p dsh-connect-server -- --config ./config.toml

curl --fail http://127.0.0.1:8787/healthz
```

默认健康模式不会使用上述数据库 URL 建立连接。若 8787 端口已被其他进程占用，可在 TOML 中同时调整 `listen_addr`、`server_url` 和下方 curl 端口。`make run-server`（或别名 `make run-server-rs`）默认使用 `server-rs/config.toml`，也可通过 `DSH_CONNECT_RUST_CONFIG=/absolute/path/to/config.toml` 指定其他文件，该 Make 变量只用于生成 `--config` 参数。

主入口日志写入同步 stdout，不创建后台日志线程，也不写容器内文件。严格 TOML 可选字段 `log_format` 只接受小写 `"text"` 或 `"json"`：省略时缺省 `"text"` 以兼容现有部署（`binary.rs` 等仍按 `listen_addr=` 等文本 token 切词），`config.example.toml` 与生产/Compose 显式设置 `log_format = "json"`；非法值拒绝启动且不回显原值。需要切回纯文本日志时改回 `"text"` 即可，字段白名单与秘密治理不随格式放宽。

级别与过滤统一由 `RUST_LOG` 控制：未设置或为空字符串时使用缺省 `info,sqlx::query=warn`（普通日志 INFO，探活 access 日志 DEBUG，SQL 查询 statement 日志 WARN）；非空但非法（或非 UTF-8）时 fail-fast 拒绝启动，错误只给安全概括、不回显原始 `RUST_LOG`。不新增 `LOG_LEVEL`、TOML level 或 `RUST_LOG_FORMAT`。JSON 使用 `tracing-subscriber` 标准格式器：`flatten_event(true)`、`with_target(true)`、`with_current_span(true)`、`with_span_list(false)`、关闭 ANSI，并使用默认 `SystemTime` 输出 UTC RFC3339 时间（不启用 `time`/`local-time` feature）；JSON 顶层保留 `timestamp`、`level`、`target` 和事件字段，当前 span 放在 `span` 对象中。text 模式同样开启 `target`。

HTTP access 事件采用 ADR 两段式层序：外层 `log_requests` 位于 `with_route_error_fallbacks` 外侧、`serve_mux_clean` 与 CORS 内侧，创建带 `http_request_id`、`method` 和初始空 `route` 的 `info_span!("http_request")` 并以 `.instrument(span)` 包裹下游；内层在 `.fallback` / `.method_not_allowed_fallback` 之后、`fallback_service(inner)` 之前只向当前 span `record("route", ...)`。事件白名单字段为 `event="http_request"`、`http_request_id`、`method`、`kind`（`http`/`ws_upgrade`）、`status`、`class`、`duration_ms`，以及 span 中的 `route`（Axum `MatchedPath` 模板，未匹配固定为 `"unmatched"`）和关联字段；同请求内部日志也会自动携带该 span 的 `http_request_id`/`route` 以串联排障。

`http_request_id` 由 Server 用 `getrandom` 生成 16 字节随机值并编码为 32 位小写 hex；**不信任也不记录客户端 `X-Request-Id`**，不向响应新增 `X-Request-Id` 头。它不是持久命令 `requestId`，无幂等含义、不入库、不作为未来 Prometheus label。日志永不记录 query、Header（含 `Authorization`/`Cookie`/`X-Request-Id`）、请求/响应正文、会话正文、原始 WSS 帧、数据库 URL 或本地路径；`TRACE` 级别也不放宽此边界。探活 `/healthz`、`/readyz` access 事件为 DEBUG，其余完成请求为 INFO。

明确保留的覆盖边界：CORS `OPTIONS` 204（最外层 CORS）以及路径规范化前的 `*` 400 / `307`（`serve_mux_clean`）在 access log 层之前短路，不产生 access 事件，也不记录 `307 Location`；慢头/431 在传输层连接阶段处理，保持连接 DEBUG；WS `101` 的 `duration_ms` 只覆盖握手而非整个 WS 会话；503 等业务失败由单条 access 事件按 `status`/`class` 表达，不叠加重复错误日志。主入口在 subscriber 初始化前发生的 TOML/参数错误只能走不含秘密的安全 stderr；subscriber 初始化后的启动/运行失败应以脱敏结构化 ERROR 加非零 `ExitCode` 结束，避免 `anyhow::Result` 向 stderr 额外打印非 JSON 的 `Error: ...` 链（由 `main.rs` 配套实现）。

## Docker 镜像

`server-rs/Dockerfile` 可在仓库根目录构建开发镜像（构建上下文必须包含根目录许可证与共享协议 fixture）：

```sh
make build-server   # 默认 SERVER_IMAGE=lxyapp/dsh-connect-rs:<Cargo workspace 版本>，可用 SERVER_IMAGE 覆盖
# 等价于：docker buildx build --load --build-arg RUST_BUILD_STAGE=cache --file server-rs/Dockerfile --tag lxyapp/dsh-connect-rs:0.4.2-dev.1 .
```

两个 Rust Dockerfile 通过 `RUST_BUILD_STAGE` 提供两种依赖缓存分支（用 `FROM ...-${RUST_BUILD_STAGE}` 选择，未选中的分支会被构建器裁剪，不执行编译）：

- **`cache`（`make build-server` / `make build-preview-worker` 默认，本地开发推荐）**：使用 BuildKit `--mount=type=cache` 持久缓存 `/src/server-rs/target` 和 Cargo `registry`/`git`。首次构建仍需全量编译（Colima 4 vCPU 实测约 4m46s）并预热缓存；之后只重编**实际改动过的工作区 crate 及其下游**，第三方依赖常驻缓存且**版本号提升（仅改 workspace version）也不会触发第三方依赖重编**。实测在 Colima 4 vCPU 上：只改 `server` crate 源码约 **35 秒**完成，改 `adapter`（约 2.8 万行 handler 代码）约 **2 分 14 秒**（release `opt-level=3` 的编译开销）。缓存挂载由 BuildKit 本地管理，不进入镜像层；执行 `docker builder prune` 或重置 Colima 会清空该缓存。
- **`layer`（Dockerfile 默认值，CI、Compose 与直接 `docker build` 使用）**：先只拷贝 `Cargo.toml`、`Cargo.lock` 和 crate 清单，用 stub `lib.rs`/`main.rs` 把第三方依赖编译进一个自包含的镜像层 `target/`，再用 `cargo clean -p` 清掉工作区占位产物，最后覆盖真实源码构建。因为产物都在层文件系统内，CI 现有的 `cache-from/to: type=gha` 可以直接导出和恢复它（BuildKit 的 cache mount 不会被 `type=gha` 导出）；源码改动命中该层时只重编工作区 crate（本地实测约 **2m27s**，从全量约 4m53s 降低）。修改 `Cargo.toml`/`Cargo.lock`（含 workspace 版本号变化）会重跑该依赖层。该分支不使用 BuildKit 专属语法，兼容传统构建器。

`scripts/docker/build.sh`（`make build-server` / `make build-preview-worker` 底层调用）在宿主机已安装 buildx 时直接执行 `docker buildx build --load`；若 macOS 使用 Colima 且 buildx 装在 Colima 虚拟机内部而宿主机无插件（`docker buildx` 报错找不到命令时），会自动经 `colima ssh` 调用虚拟机内的 buildx 并 `--load` 回同一 Docker 守护进程。需要改用层缓存分支可执行 `RUST_BUILD_STAGE=layer make build-server`。

`server-rs/Dockerfile` 与根 `Dockerfile` 默认使用阿里云 crates 稀疏镜像加速本地构建；可通过 `--build-arg CARGO_REGISTRY_MIRROR=` 传空值直连官方 crates.io（或传其他稀疏镜像 URL）。CI 的镜像与 Compose 冒烟构建默认传空值使用官方 crates.io，避免公共镜像 IP 黑名单拦截云端 Runner（本地跑 `compose-smoke.sh` 如需自定义稀疏镜像可设 `COMPOSE_SMOKE_CARGO_REGISTRY_MIRROR`）。

仓库根 `Dockerfile` 用于发布镜像和 Compose 的 Worker 构建，Compose 的 Server 构建使用 `server-rs/Dockerfile`：默认 server 目标与 `preview-worker` 目标均使用 Rust 多阶段构建，运行镜像不含语言编译工具链。`release-server.yml` 发布 `lxyapp/dsh-connect` 与 `lxyapp/dsh-connect-preview-worker` 两个镜像（CI/CD 流水线说明见 [CI/CD 文档](../docs/11-ci-cd.md)）。

镜像使用多阶段 Alpine 构建，运行用户为 UID/GID `10001`。最终运行阶段的 `WORKDIR` 是已归属 `app:app` 的 `/data/attachments`（由下方命令和 Compose 挂载为持久卷），而配置文件仍通过绝对路径挂载到 `/app/config.toml` 并由 `CMD` 的绝对 `--config /app/config.toml` 读取。因此 TOML 里保持相对路径 `attachment_dir = "./dsh-connect-attachments"` 时，容器内会解析到持久卷内的 `/data/attachments/dsh-connect-attachments`，而不是 root 所有的 `/app`；也可以显式写绝对路径 `attachment_dir = "/data/attachments"`。`attachment_dir` 始终相对于进程工作目录解析，裸机运行的相对路径语义不变。

挂载的 TOML 应将 `listen_addr` 设为 `0.0.0.0:8787`，并按容器网络设置 `database_url` 和 `server_url`；允许手机上传图片/附件还需显式设置 `attachments_mode = "readwrite"`（默认 `"read"` 仅允许下载，`attachments_mode` 不读取环境变量）。默认仍是仅健康检查模式，不连接数据库；即使如此，当前配置校验仍要求非空 bootstrap token 和 PostgreSQL URL：

```sh
docker run --rm \
  -p 8787:8787 \
  --mount type=bind,src="$PWD/server-rs/config.toml",dst=/app/config.toml,readonly \
  -v dsh-connect-rs-attachments:/data/attachments \
  lxyapp/dsh-connect-rs:0.4.2-dev.1
```

根目录 `docker-compose.yml` 默认启动 PostgreSQL 18、Rust Server 和 Admin。先复制 `server-rs/config.example.toml` 为 `server-rs/config.toml`，填写 Token、外部 URL 与 Owner 配置，设置 `listen_addr = "0.0.0.0:8787"`。部署前在根目录 `.env` 设置 `DSH_CONNECT_POSTGRES_PASSWORD`，将同一密码填入 `database_url = "postgres://dsh:PASSWORD@postgres:5432/dsh_connect"`。新库首次启用 API 时还需显式开启迁移。只运行数据库供宿主机开发时用 `make db-up`，TOML 保留宿主机回环地址。

```sh
docker compose build
docker compose up -d
docker compose ps
```

Compose 将 TOML 只读挂载到 `/app/config.toml`，并将命名卷 `dsh-connect-rs-attachments` 挂载到 `WORKDIR` `/data/attachments`，所以示例中的相对 `attachment_dir` 会落在该可写持久卷内。若 Linux 宿主上的 `config.toml` 权限为 `0600` 且属主不是 UID `10001`，容器内 `app` 会读不到配置，可用 `chown 10001:10001 server-rs/config.toml` 调整属主（无需放宽为全局可读）。Server 不读取 `.env`（Compose 只向 PostgreSQL、Nginx 与 Worker 传入各自需要的变量）。Compose 默认将宿主端口绑定到 loopback `127.0.0.1`（Server 与 Admin Nginx 均如此）：`DSH_CONNECT_HTTP_PORT` / `DSH_CONNECT_ADMIN_HTTP_PORT` 控制宿主端口，`DSH_CONNECT_HTTP_BIND` / `DSH_CONNECT_ADMIN_HTTP_BIND` 可显式覆盖绑定地址；8787 端口已被占用时可在根目录 `.env` 把 `DSH_CONNECT_HTTP_PORT` 设为 8788。同时应让 TOML 的 `server_url` 反映实际外部地址和端口。

可选 Office Worker 使用根目录 `Dockerfile` 的 `preview-worker` target，产物为 Rust 二进制：

```sh
docker build --target preview-worker \
  --tag lxyapp/dsh-connect-preview-worker:0.4.2-dev.1 .
docker compose --profile office-preview up -d
```

启用 Compose profile 前，在根目录 `.env` 设置独立 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`，并在挂载的 TOML 中设置相同的 `preview_worker_token` 与 `preview_worker_url = "http://preview-worker:8788"`。Worker 不发布宿主机端口，只与 Server 加入无外网的 `preview-internal` 网络。

同一 Compose 还会启动独立 Admin Nginx 容器，默认地址为 `http://127.0.0.1:8080`，可用 `DSH_CONNECT_ADMIN_HTTP_PORT` 修改。Admin 托管 React 构建产物和 SPA 路由，并把同源 `/v1/`（含 WebSocket）代理到 `DSH_CONNECT_RUST_UPSTREAM`，默认 `http://server-rs:8787`。Admin 容器不读取后端 `.env`，不需要数据库或 Token；API 必须显式启用（`api_enabled = true`）后才能登录。当前 Admin SPA 现役页面与激活/个人中心调用的管理 API（overview、users、devices、policies、sessions、approval-policy、interactions 只读投影、mobile-devices、invitations、audit、settings、system-metrics、preview-worker/metrics、`/v1/me/*` 与 `/v1/invitations/*`）均已在 `api_enabled=true` 模式挂接；旧 Expert 审核写接口与 Admin 代答 interaction 按退役/v1 边界不实现（Admin 页只读展示 pending，作答仅由 Mobile decision 完成）。`admin_origin` 配置跨域 Origin 白名单；路由级 plain-text 404/405 与业务 v1 JSON 404 由 `crates/server/tests/http_surface.rs` 覆盖验证，header/慢头/空闲连接防护由传输层执行；公网与生产部署仍需完成 [TODO.md](TODO.md) 的真实环境验收。

显式启用 API 时挂载 `dsh-connect-rs-attachments:/data/attachments` 并配置外部 `server_url`；如需上传附件，确认 TOML 中 `attachments_mode = "readwrite"`。只有专用实例允许设置 `run_migrations=true`；同一数据库同一时刻只允许一个实例执行自动迁移。镜像构建/发布本身只代表产物已生成，部署可用性仍需按 [TODO.md](TODO.md) 完成对应环境验收。

## PostgreSQL 18 与 migration

`PgDatabase::migrate()` 只会在 TOML 的 `api_enabled=true` 且 `run_migrations=true` 时由主入口调用。API 开启但未授权 migration 时，启动通过 `verify_ready` 验证 SQLx baseline 和关键表，未迁移或结构不符时失败关闭（`crates/server/src/main.rs` 与 `crates/infrastructure/src/postgres.rs`）。同一生产库同一时刻只允许一个实例执行自动迁移。

baseline 迁移文件为 `migrations/202612210001_ent_baseline.sql`（18 张业务/历史表及索引），durable 恢复 sidecar 迁移文件为 `migrations/202612270002_durable_command_states.sql`。迁移只新增缺失表/列并写入 SQLx 版本账本，不删除业务行或历史表。`crates/infrastructure/tests/postgres_migration.rs` 在真实 PostgreSQL 18 上验证：

1. 全新库迁移后（sidecar 之外的）全部列定义、identity 和索引指纹与参考 schema fixture `crates/infrastructure/tests/fixtures/ent_current.sql` 一致，`durable_command_states` 表结构与四态状态机 SQL 约束生效，重复迁移不改版本账本。
2. 无 SQLx 账本的既有 baseline 库（fixture 建表后模拟缺少 `last_seen_at` 列的旧设备表）可由迁移程序纳管：补齐缺列、写入版本账本并保留既有行数据。
3. pre-actor 幂等表升级后旧行保留，两个 actor 可复用同一 requestId，同 actor 重复仍被拒绝；仅含 baseline 的库升级到含 durable sidecar 的完整 schema 后，sidecar 结构指纹与全新库迁移结果一致。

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

**进程硬崩溃恢复边界：** `durable_command_states` sidecar 保存 `started/submitted/completed/outcome_unknown`，终态结果仍先写 `idempotency_records`。启动恢复和同 key 遗留非终态绝不重新调用原 transport；无法证明首次结果时持久回放 `outcome_unknown`。现存真实进程测试 `crates/infrastructure/tests/durable_recovery.rs`（辅助实现位于 `crates/infrastructure/tests/support/durable_recovery.rs`，Unix 平台）在独立 PostgreSQL 18 临时库上对真实 Server 二进制投递 SIGKILL/SIGTERM 并重启，覆盖三个场景：在途 prompt 被 SIGKILL 后重启恢复为 `outcome_unknown` 且回放 502 而不向 Connector 重发、启动 sweep 结算孤儿 flight 并自修已完成 sidecar 且不走 transport、SIGTERM 停止新准入结算在途命令并在重启后回放。该协议只保证恢复路径不引入第二次提交尝试，**不宣称 PG 与 DSH Host 之间的端到端 exactly-once**；不支持多个 Server 写者并发对同一数据库执行写命令。运行门禁见下文「测试分层、强制门禁与跨组件 E2E」。

## Connector WSS CommandTransport

`adapter::connector::ConnectorTransport` 已在真实 Axum WebSocket 上实现 `CommandTransport`。`ConnectorDriver` 由调用方放入受监督任务，不在构造函数中偷偷 detach；单写者 Tokio mutex 串行化帧写入，pending map 只做短同步临界区且最多 1024 项，每个请求以 oneshot 关联 result/error。

| 写入阶段 | 映射 |
|---|---|
| 连接已关闭、device 不匹配、非法 JSON、重复 pending | 写前失败，`NotSubmitted` |
| 等待写锁超时 | 尚未写帧，`NotSubmitted` |
| 写帧失败或写帧超时 | 可能部分写入，`SubmittedOrUnknown` |
| 写成功后断线或响应超时 | `SubmittedOrUnknown` |
| Connector result/error | 保留 result/details 原始 JSON 字节；error 属于 `SubmittedOrUnknown` |

Deadline 覆盖等待写锁、写帧和等待响应。写入失败/超时会通知 driver 退出，pending guard 在超时、取消和响应后按 generation 清理，旧请求不会误删同 ID 的新 pending。未知扩展字段保持兼容，malformed result/error 不阻断后续有效响应；event 帧不阻塞命令关联，校验 `v=1`、`deviceId`、`eventId`、`sessionId` 后交由 `InteractionService` 摄取审批/提问事件并经 `EventHub` 广播给 follow/debug 订阅。

本地测试使用真实 Axum WebSocket 与 `tokio-tungstenite` 客户端，覆盖 command 信封、raw result、error details、响应超时、写后断线、写前离线、重复 pending 和非法参数。TLS 仍由后续部署入口终止，本测试不是公网 WSS 或真实 DSH 验收。

Connector route（含已认证设备重连与未认证配对握手）已在显式 Rust API 模式挂接；事件帧分发与 Mobile/Bootstrap 事件 WS 已挂接（见下文「Session follow / Mobile event WS」）。

## 已认证设备 route 与单权威 Hub

`DeviceStore`/`PgDeviceStore` 只处理设备凭据和 presence：token 以 SHA-256 小写 hex 查询候选并做常量时间比较，认证成功更新 online/last_seen_at，二次复核拒绝 revoked/waiting/token 轮换，mark_offline 不覆盖 revoked 终态。

`adapter::connector::connector_router` 提供 `GET /v1/connector/ws`：

- 携带 `Authorization: Bearer <device token>` 时校验设备凭据并升级，凭据无效统一返回 v1 401 JSON；未携带 Bearer token 时（主入口已注入 `PairingService`）进入未认证配对握手执行 `pair.start`/`pair.authorize`（见下文「桌面配对与授权」），不会放行普通未认证命令。
- 升级后设置有界 message/frame 上限（`ConnectorRouteConfig.read_limit` 默认取 `CONNECTOR_READ_LIMIT`，定义于 `crates/adapter/src/connector/route.rs`）和 20 秒 heartbeat。
- 注册 Hub 后再次复核凭据，失败则关闭连接。
- 每设备只有一条权威连接，新代际在锁内登记，旧连接在锁外有界关闭；Ping/Pong 控制写入也有 5 秒上限并可被 close_signal 取消。
- 认证→注册→复核与 unregister→offline 使用同一 Tokio lifecycle mutex 排序，旧 driver 再按 generation unregister；只有当前代际可以清除 Hub presence，且新认证不会被旧 offline 后置覆盖。

真实 WS 测试覆盖无效凭据、替换连接、注册后复核失败、Ping 和读上限；真实 PG18 测试覆盖认证/presence、revoked/waiting、token 轮换和 revoked 终态。启动时已通过 `reset_all_offline` 将遗留 `online` 设备重置为 `offline`；在线吊销经 `ConnectorDeviceRevoker` 主动关闭当前权威 Connector WS 并拒绝旧 token 重连（见「在线吊销与订阅关闭」）；配对握手与事件/follow 均已接入。

## Prompt 垂直切片

`PromptService` 将已认证 actor、device/workspace/session、text/mode/timeout 转换为 `session.prompt`，并通过动态 `CommandTransportProvider` 从单权威 Hub 获取当前连接。Flight 仍按 actor+requestId 全局共享，不因设备动态路由而拆开。

- `PgPromptAuthorizer` 先要求设备状态可用、当前 grant 含 `prompt` 且 workspace 存在。Bootstrap 直接使用该桌面权限；Mobile 还要求账号 active，并满足 owner 派生权限或 enabled 共享策略，最后与本人 visibility 相交。无策略、只读策略、禁用账号和显式隐藏均失败关闭。
- 底层 `PromptService` 支持文本、附件 content parts 与 Generated Expert 引用（强制 `mode=queue` 并切换 durable method，见下文附件与 Generated Expert 节）；Mobile HTTP 登录/策略入口见下文 Mobile 节。不含退役旧 Expert 专用 prompt。
- Params 使用有类型 serde 结构生成 `clientTimeZone=UTC、content、mode、sessionId`，字段顺序和 HTML 转义由共享 golden 固定；普通 prompt 不额外添加 `workspaceId`，真实 session→workspace 归属仍由 Connector 复核。
- Mobile 成功结果在持久化前通过 `BTreeMap<String, RawValue>` 反映射 requestId：顶层 key 按字典序排序，嵌套 raw JSON 保持原顺序；错误、缺失、异 ID、非对象和 Bootstrap 结果保持原样。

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

`adapter::mobile` 的 Mobile 路由（主入口挂接 `mobile_router_with_attachments_and_audit`）提供登录、刷新、登出、`/v1/mobile/me` 和 `/v1/mobile/sessions/{sessionId}/prompt`。prompt 支持 text、最多 6 个已上传 ready 附件（受 `attachments_mode` 约束）及 Generated Expert `expert:{name,revision}`（强制 `mode=queue`），不是 text-only。普通 REST 只接受 Authorization header，query accessToken 一律拒绝；DTO 严格拒绝未知字段，也不会把 `expert:null` 当省略静默忽略。

登录限流按解析后的来源 IP（`ClientIp`/`SourceIpResolver`，默认即 ConnectInfo 直连对端 IP）+ 规范化邮箱，每分钟 5 次失败后阻断 5 分钟，最多 4096 个进程内条目。准入会原子占用 in-flight permit，失败数与进行中请求共用 5 个预算；成功、失败、内部错误和取消分别结算，避免并发突发绕过首批失败计数。零宽限 Refresh 在 SQL 查询层只匹配 current token，不接受 previous-token 分支，避免等待行锁的旧时间戳造成双成功。组合 Router 时必须使用 `into_make_service_with_connect_info::<SocketAddr>()`。

真实 PG18 + HTTP + 认证 Hub + WS Connector 测试从登录响应取得 token，完成 Mobile prompt 和原 requestId 响应，验证无新帧持久重放、严格 JSON、Refresh 宽限、旧 Access 失效、query token 401 和 logout 后 401。这些 Router 已在显式 Rust API 模式挂接；logout 后的事件断流和语音清理由 `RevocationRegistry` 与 `SpeechService` 接入。

## DSH 原生语音与 TTS 预取

显式 Rust API 模式提供完整 Mobile DSH 原生语音入口：`speech/catalog`、ASR `start/chunk/finish/cancel` 和 TTS `start/next/stop`。普通操作要求手机登录与账号均为 active，有效用户策略、桌面 grant、workspace visibility 均包含 `speech`，并在 Connector socket 写入前通过共享 revocation gate 再次校验。`ownerId` 由 Server 从用户和手机登录设备派生，upload/playback 同时绑定用户、手机、桌面和工作区；手机提交的 `ownerId` 或其他未知字段会被严格拒绝。

- ASR 保持 16 kHz / mono / PCM16、canonical base64 和单片最多 16 KiB 的 v1 契约，音频只在 Connector 内存中组装并在 finish 时转写。finish 与 TTS start/next 使用 120 秒命令界，其他命令使用 15 秒界。
- TTS 每个播放会话只有一个串行预取循环，在首次手机 next 前即可开始桌面合成；手机拉取与后续桌面合成并行，减少 unary RTT 和分段切换造成的播放断粮。内部每次只拉一个 Host 帧，再按手机 `maxFrames` 和 24 KiB 响应总量组包，避免大 PCM 帧被双帧预取打断。Server 缓冲最多 256 KiB PCM 或 32 个响应批次，达到任一水位即暂停，不为未来音频建立无界队列。
- 手机仍按原 `maxFrames` 和顺序取帧。每个 playback 保存最多 16 个逻辑 next 的 requestId 音频响应；同一请求重试不会再次消费音频，异参重用返回 `idempotency_conflict`。另有最多 1000 条有界历史，历史窗口内响应淘汰后的旧 ID 失败关闭，不会消费新音频。内部预取使用独立 requestId，不写入 PostgreSQL 幂等表、Session、附件或审计正文。完成项有独立的有界历史配额，不占活跃操作名额。
- stop/cancel 是 owner-bound best-effort 清理；logout、手机/用户/桌面撤权、策略或 visibility 变化通过 `RevocationRegistry` 中止预取并清理桌面工作。Server 关停先结算语音清理再关闭 Connector Hub。

核心单元测试覆盖归属隔离、canonical PCM、大帧组包、首次拉取前预取、重放淘汰失败关闭、缓冲水位暂停/恢复、完成项状态和撤权清理。真实 PostgreSQL/HTTP/Connector 与真实 DSH Host/真机验收分别按测试环境和部署条件执行，不能由这些单元测试代替。

语音审计在真实 Mobile actor 边界按 v1 审计口径记录：`speech.asr.start`、`speech.asr.finish`、`speech.tts.start` 分别写入 `mobile.speech.asr.start`、`mobile.speech.asr.finish`、`mobile.speech.tts.start`（`actor=user:<userId>`，带客户端 `requestId`、`deviceId`、TTS 的 `sessionId`、结果 `result`/`errorCode` 和解析后的 `sourceIp`）。高频 `chunk`/`next`/`catalog` 与 cleanup 不写审计；音频、PCM 和转写文本始终不得进入审计字段或 `details`（审计测试见 `crates/infrastructure/tests/domain_audit.rs` 与 `crates/infrastructure/tests/speech_vertical.rs`）。

## 主二进制与有界关停

`dsh-connect-server` 默认仅提供健康检查，不连接数据库。显式 API 示例：

```toml
# server-rs/config.toml；其余必填项见 config.example.toml
api_enabled = true
run_migrations = true
```

```sh
make run-server
```

全新库完成首次迁移后可把 `run_migrations` 改回 `false`；`api_enabled = true` 时启动会执行 `database.verify_ready()` 验证 baseline 与关键表，未迁移库返回 `NotMigrated` 拒绝启动，不会暗中迁移（迁移与就绪集成测试见 `crates/infrastructure/tests/postgres_migration.rs` 和 `postgres_readiness.rs`）。健康模式真实进程测试（`crates/server/tests/binary.rs`、`http_surface.rs`）覆盖健康模式不连库、正常传输与限制、SIGINT/SIGTERM 预算内退出、CORS 与 404/405、readyz 关停翻转和日志秘密排除。主入口先成功绑定监听端口，再执行任何数据库启动副作用；地址占用失败不会迁移或清理仍在运行实例的 online presence。当前 Owner 引导通过显式 TOML `owner_email`/`owner_password` 幂等完成；邀请管理、校验、邮件发码/确认与激活接口已按下方邀请各节实现，fresh 数据库不能把空库启动等同于完整产品可用。

SIGINT/SIGTERM 后先取消 HTTP 新准入，并立即关闭 follow/prompt/Hub，再等待 HTTP 排空；每个阶段最多 10 秒。随后等待命令结果、后台任务，最后关闭 PostgreSQL。主入口始终提供 ConnectInfo，Mobile 限流可用。

## 在线吊销与订阅关闭

`RevocationRegistry` 是有界（4096）的进程内订阅注册表，按 user/mobileDevice/desktop 关联关闭原因。`close_all` 是终态，关闭后拒绝新订阅，已有订阅收到 `RegistryClosed`。它已向挂接的 Mobile follow WS 提供撤权与关停取消信号；Server 不保存独立会话事件副本，恢复事实源仍是 DSH Session Log（由 Connector follow/page 提供）。

- `PgMobileSessionRevoker` 在 revocation gate 内完成 logout 吊销，再关闭对应手机订阅；主入口的 Mobile logout 已使用该路径。
- `PgPromptRevoker` 必须显式注入共享 Registry，在 visibility 隐藏和策略禁用后关闭相关用户订阅，在桌面 prompt scope 收窄后关闭该桌面的匹配订阅；策略成员在 UPDATE 前解析。
- `ConnectorDeviceRevoker` 持 Hub transition 执行 token 吊销，幂等关闭当前权威 Connector WS 和匹配订阅；旧代际不能把 revoked 改回 offline，新认证随后也会 401。
- 主进程退出时 `close_all()` 释放剩余订阅。

真实 PG/WS 测试验证 logout 通知、策略/visibility/scope 通知、桌面吊销断连与重连拒绝。Admin 桌面 revoke/delete HTTP 已复用该撤权路径，并同时持有 `PromptRevocationGate` 写锁；同一 Registry 也通知 `SpeechService` 清理对应语音操作。

## CLI 能力、统一确认与幂等约束

CLI 的目标是让 DeepSeek Harness 等 AI Agent 能安全地管理 DSH Connect，而不是新增一条绕过 Server 的管理通道。完整使用说明（参数、环境变量、端点与角色/bootstrap 矩阵、写命令 body/query、envelope schema、退出码表、安全策略）见 **[CLI.md](CLI.md)**。

当前已实现（`crates/cli`，独立 lib + `dsh-connect` bin，仅依赖 `protocol` 与通用库）：

- **凭据与认证**：不支持明文 `--token` / `--password`（`clap` `try_parse_from` 拒绝且不回显秘密值）；token 优先级为 `DSH_CONNECT_TOKEN` > OS keyring（`keyring` 4.2 `v1`：macOS Keychain / Windows Credential Manager / Linux `zbus` Secret Service `crypto-rust`，无 OpenSSL/`native-tls`/`aws-lc`/C `libdbus`）。keyring `service = "lxyapp.dsh-connect"`，`username = "<canonical-origin>|<account>"`（`--account` 默认 `default`）。`auth login` 默认将 `adm_` token 写 keyring 且 stdout 不含 token；显式 `--print-token` 才在 `data.token` 输出且不碰 keyring。`auth logout` 总是清理本地 keyring：仅服务端 `204`/`401`（或本地无凭据且本地清理成功）返回 `0`；服务端 `500`/网络失败仍返回真实非零退出码（stdout 空），并在 `error.details` 写 `clearedLocalCredential: true`；本地清理失败返回 `14`（`clearedLocalCredential: false`）。
- **只读命令（15 个）**：`auth status`（查询 `/v1/admin/auth/me` 返回当前 user 与凭据来源）加 14 个管理只读子命令——`overview`（`--tz`）、`users list` / `users access-preview`、`devices list`（固定 `/v1/admin/devices`）、`mobile-devices list`、`sessions list`（固定 `/v1/admin/sessions`，`--device`/`--workspace` 仅本地精确过滤、不发 query）/ `sessions page`（固定 `/v1/sessions/{sessionId}/page`，**bootstrap token 专属**，需 `--device`）、`interactions list`、`policies list`、`approval-policy get`、`pairing-codes list`、`invitations list`、`audit list`（过滤/分页 query）、`settings get`（owner/admin 或 bootstrap）。角色与 bootstrap 边界由 Server 强制执行，CLI 透传版本化端点的 `data` 并处理 `204`（`data: null`）。
- **普通业务写命令（17 个）**：`sessions create/prompt/cancel`（bootstrap API `/v1/sessions*`）、`users create/update/delete`、`devices rename/revoke/delete`、`mobile-devices revoke`、`policies create/update/delete`（`--revision` CAS）、`approval-policy update`（`--revision` CAS）、`pairing-codes create`、`invitations create/revoke`（create body 至少 `{}`，revoke 无 body）。统一规则（参数、body/query 与角色矩阵详见 [CLI.md](CLI.md)）：
  - 只有显式 `--yes` 才发写请求；未带 `--yes`（且未带 `--dry-run`）exit `3`（`confirmation_required`），**零网络、零 stdin 读取、零 keyring 读取**；`--dry-run` 输出离线脱敏计划（`password` 恒 `"<redacted>"`），零请求/零 stdin/零 keyring；`--yes` 与 `--dry-run` clap 互斥（同传 exit `2`）。
  - 稳定 `requestId` 缺省由 `getrandom` 生成一次（`req_` + 32 字节 base64url），或用 `--request-id` 显式指定；仅 session 写放进严格 JSON body（`sessionId` 在路径不在 body），非 session 写 body 不加额外字段。session 写成功 `data` 含 `requestId`；所有普通写失败在 `error.requestId` 与 `error.details.requestId` 回显原 `requestId`；`204` 一律 `data: null`。
  - **绝不自动重试任何写请求**：超时、`command_timeout`、`outcome_unknown` exit `11`（`timeout`）；`device_offline`/`details.submitted=false` 可证未提交 exit `10`；CAS `409` exit `8`（`conflict`）。仅调用方可显式用相同 `--request-id` + 相同输入重试 session 写。
  - 密码只经 `--password-stdin`（> `DSH_CONNECT_PASSWORD`），绝不打印；一次性配对码/邀请码默认删除明文 `code` 字段并输出 `codePrinted:false` 且启用序列化硬包含检查（含明文码则拒写 stdout），显式 `--print-code` 才在 `data.code` 输出；明文码绝不出现在 stderr。`--yes` 后才读 stdin，dry-run 与未确认都不读 stdin。
- **机器输出与退出码**：成功时 stdout 恰好一行 JSON `{schemaVersion:1,ok:true,command,serverUrl,data}`、stderr 空；失败时 stdout 空、stderr 恰好一行 JSON `{schemaVersion:1,ok:false,command,serverUrl,error:{kind,code,message,retryable,httpStatus,details,requestId?,hint?}}`。`--help`/`--version` 输出纯文本到 stdout 且退出 `0`。退出码：`0` 成功、`2` usage、`3` confirmation（未带 `--yes`）、`4` credential、`5` auth、`6` forbidden、`7` notfound、`8` conflict、`9` rate、`10` unavailable（可证未提交）、`11` timeout/结果未知、`12` 其它 API、`13` transport/TLS/重定向拒绝、`14` local（本地 I/O/keyring/CA 文件）、`15` protocol（响应协议违约）。
- **HTTP/TLS 与脱敏**：`reqwest` `default-features=false` + `json` + `rustls-tls-webpki-roots`（`ring` provider，无 OpenSSL/`native-tls`/`aws-lc`），`.use_rustls_tls()`、`redirect::Policy::none()`（`3xx` 一律 `13 redirect_rejected` 不跟随，不转发 token）、`--ca-cert` 追加信任根（无跳过验证开关）。`https` 直连；`http` 仅 loopback 或显式 `--allow-insecure-http`。无 `--server`/`DSH_CONNECT_URL` 默认地址（缺失 exit `2`）。错误 `message`/`details`/`hint` 对 token、密码、`Bearer` 值与 `*token` 敏感键递归脱敏，非 JSON body 不回显原文，响应体上限 16 MiB。
- **测试边界**：当前共 **65 项** CLI 测试（33 项单元测试 + **32 个真实进程测试函数**，基于 `env!("CARGO_BIN_EXE_dsh-connect")` 对真实本地 TCP 与 `tokio-rustls` HTTPS mock），覆盖只读与写命令的 stdout/stderr/exit code、header、method/path/query/body、无凭据零请求、`--token` 防泄密、错误映射、重定向不跟随、JSON 协议违约、TLS 自定义 CA 与超时、`auth` 凭据闭环，以及全部 17 个写命令的确认门 exit `3` 零请求零 stdin（开放空 stdin 管道验证）、dry-run 脱敏零请求、`requestId` 重放与超时/`outcome_unknown` exit `11`、CAS `409` exit `8`、一次性 code 泄漏防护与 `204`。子进程一律 `env_clear()` 清除继承的 `DSH_CONNECT_*` 并隔离 `HOME`；通过仅 `test-support` Cargo feature（默认关闭、release/`make build-cli` 不包含）下限制在隔离 `HOME` 内且权限 `0600` 的文件型 `CredentialStore` 完成进程级存取闭环，**自动化测试不触碰真实 OS 钥匙串**。

长期约束与未覆盖项：

- 所有能力通过 Server 的版本化 API 和既有权限模型执行；CLI 不直连 PostgreSQL，不读 DSH 文件，不调用任意 Shell。
- Token 从环境或安全存储读取，永远不提供 `--token` 明文参数，不写入日志、shell history 或持久配置；生产路径不存在明文文件回退。
- **个人 `/v1/me/*` 自服务写**留待后续阶段，当前未声明 `/v1/me` 命令（不造错误端点）；退役 Expert 写与 Admin 代答 interaction **永不实现**（详见 [CLI.md §9](CLI.md#9-剩余未实现范围与后续验收)）。
- **CLI 真实 Server 进程 E2E**：`crates/infrastructure/tests/cli_server.rs` 的 `cli_process_e2e_against_real_rust_server_and_pg18` 在真实 Server 二进制 + 独立 PostgreSQL 18 临时库上验证 `auth login`/`status`、`overview`、`users list/create/delete`、`sessions list`、`invitations list/create/revoke`、`approval-policy get/update`，以及确认门、`--dry-run`、CAS 409、一次性 code 不打印和秘密排除。强制进程测试门为 `DSH_CONNECT_REQUIRE_SERVER_E2E=1`（需同时提供 Server/CLI 二进制或默认 debug 路径，以及 `DSH_CONNECT_TEST_DATABASE_URL`，缺失即失败；不设门禁时显式跳过），完整运行命令见 [CLI.md §9](CLI.md#9-剩余未实现范围与后续验收) 与下文「测试分层、强制门禁与跨组件 E2E」。当前 `ci.yml` 尚未设置该强制变量。`make package-cli` 本机历史记录已生成可复现 tar.gz 并校验 SHA256/`--version`/`--help`；跨平台矩阵、真实 OS keyring 读写与解锁仍留作手工/CI 验收（见 [CLI.md §9](CLI.md#9-剩余未实现范围与后续验收)）。

## Session follow / Mobile event WS

显式 Rust API 模式现已挂接 `/v1/mobile/events/ws`。Access Token 优先取 Authorization header，浏览器 WS 可回退到 query token；device/workspace/session/cursor 经过校验，读取权限使用与 Mobile prompt 相同的 active user、owner/enabled policy、当前桌面 grants 和 visibility 公式。

会话列表筛选与目录事件现已支持 `status=running|idle`、`query`（大小写不敏感，最多 256 字符）以及 `total/running` 计数。另有 `/v1/mobile/session-catalog/ws` 提供目录级 `session.summary`：由带 Connector 校验 `workspaceId` 元数据的原 `session.event` 派生到设备与工作区隔离的 `__catalog__:<workspaceId>` 目录桶，只保留允许的消息类型提示并过滤为握手工作区，缺少元数据时不生成摘要；不执行 Host `session.follow/unfollow`，仍复用 workspace read、visibility、RevocationRegistry、慢消费者和心跳语义。目录摘要只覆盖已有事件流的 best-effort 更新，未 follow 会话仍需定时/手动刷新。`/v1/mobile/sessions` 的 `limit/cursor` 分页保持兼容，筛选结果不会误写全量缓存。

- 每 device+session 仅一个订阅，新连接以 `follow_superseded` 关闭旧连接。
- 订阅注册后重新认证手机；pending follow 同时响应撤权和客户端断开，opening 发送前再次确认未撤权。
- 每订阅 64 条有界队列，慢消费者收到 `slow_consumer`，Connector 断连收到 `device_offline`。
- `session.follow` 携带 `followId、stream=true、compact=true` 和可选 cursor；opening `follow.result` 先于实时事件。
- `timeoutMs` 采用十进制整数解析（接受可选 `+` 与前导零的 v1 规则，单测见 `crates/adapter/src/events.rs`）做 1..=120000ms 校验，缺省为 15000ms 并同时约束 follow 等待与命令帧；鉴权、ID/cursor、read 授权和 timeout 错误均在升级前返回带 `no-store` 的 v1 JSON，重复 query 取首值，空 query token 不会绕过鉴权。
- 只转发 display-safe 白名单：assistant.stream、snapshot/resync/connector.error/attachment.ready，以及 user/assistant message、turn start/end、model selection 等 session.event。
- RevocationRegistry 有优先级地取消流，撤权后不再发送缓存事件。
- 所有退出路径通过 RAII 使用原连接、原 followId 调度受跟踪 `session.unfollow`。
- Connector 替换在注册新代前关闭旧订阅，普通断连只由当前代际 unregister 关闭，避免静默死流和旧代误伤。

真实 PG + Connector WS + Mobile WS 集成测试覆盖 opening 顺序、cursor、assistant.stream、tool 事件过滤、user/message、Connector 替换后旧流 device_offline 与新代重新 follow、visibility 吊销错误和精确 unfollow。主进程关停先关闭 follow/event，再结算 prompt 和 Hub。另有 `GET /v1/events/ws` 提供 bootstrap debug 流：仅 Authorization Bearer、桌面设备状态与 `read` scope 校验、`compact=false`、原始 debug 事件转发、可选 cursor/timeoutMs 和精确 unfollow；仍不提供独立 Server 事件存储。

## 测试分层、强制门禁与跨组件 E2E

Server 测试按以下分层组织（均在仓库根目录执行命令）：

1. **单元测试与纯逻辑 golden**：位于 `server-rs/crates/*/src/` 的 `#[cfg(test)]` 模块，覆盖 domain 命令枚举、app 幂等与 prompt 参数编码、protocol DTO/序列化 golden、adapter 参数解析/CORS/Header/清洗、preview-worker 配置与转换器、CLI 等。共享 `protocol/fixtures/v1/server_compat.json` 由 `crates/app/src/idempotency.rs`、`crates/app/src/prompt/tests.rs`、`crates/protocol/src/interaction.rs` 等测试加载校验。`make check-server-rs` 包含 `cargo test --workspace --locked`。
2. **PostgreSQL 18 集成测试**：位于 `server-rs/crates/infrastructure/tests/`（迁移与 readiness、设备与配对、持久幂等与 durable command、Mobile 认证/HTTP/控制/反馈/交互/附件预览、Bootstrap 会话与事件流、Admin 各资源、邀请与假 SMTP、领域审计、个人资源等）。默认未配置 `DSH_CONNECT_TEST_DATABASE_URL` 时显式跳过；CI 的 `Rust Server + PostgreSQL 18` job（`.github/workflows/ci.yml`）配置 PostgreSQL 18 service 并设置 `DSH_CONNECT_REQUIRE_PG=1` 强制执行 `make check-server-rs`。本地强制运行：

   ```sh
   DSH_CONNECT_REQUIRE_PG=1 \
   DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
   make check-server-rs
   ```

   测试账号需连接维护库（如 `postgres`）并具有 `CREATEDB` 权限；每个用例创建独立命名的临时 database，结束后 `DROP DATABASE ... WITH (FORCE)`。切勿把 URL 指向生产或日常开发业务库。

3. **真实进程测试（Server 与 Worker 传输/信号，无需数据库）**：`crates/server/tests/binary.rs`、`http_surface.rs` 和 `crates/preview-worker/tests/transport.rs`（Unix）直接启动编译产物二进制，用裸 TCP 与真实信号验证 header 上限/慢头超时、keep-alive 空闲回收、路径规范化、404/405、健康探活、SIGINT/SIGTERM 预算内退出及二次信号强退，随 `make check-server-rs` 一起执行。

4. **真实 Server 进程 + PostgreSQL 18 场景（`DSH_CONNECT_REQUIRE_SERVER_E2E=1` 强制进程测试门）**：
   - `crates/infrastructure/tests/durable_recovery.rs`：Unix 平台对真实 Server 进程执行 SIGKILL/SIGTERM、重启与 durable 恢复验证（3 个场景函数）。`durable_recovery` **必须显式设置 `DSH_CONNECT_RUST_SERVER_BINARY`**（无默认路径回退）；设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 时缺该变量或缺 `DSH_CONNECT_TEST_DATABASE_URL` 立即 panic 失败，不设门禁时显式跳过。
   - `crates/infrastructure/tests/cli_server.rs`：真实 Server + CLI 进程 E2E。二进制默认取 `server-rs/target/debug/dsh-connect-server` 与 `server-rs/target/debug/dsh-connect`，可分别用 `DSH_CONNECT_RUST_SERVER_BINARY`、`DSH_CONNECT_CLI_BINARY` 覆盖；`DSH_CONNECT_REQUIRE_SERVER_E2E=1` 时缺二进制或 PG URL 失败，否则显式跳过。另有 `binary_requirement_policy_covers_each_missing_binary` 不依赖 PG 的单测始终运行。

   两者一起强制运行的方式：

   ```sh
   (cd server-rs && cargo build --locked -p dsh-connect-server -p dsh-connect-cli)
   DSH_CONNECT_REQUIRE_SERVER_E2E=1 \
   DSH_CONNECT_REQUIRE_PG=1 \
   DSH_CONNECT_RUST_SERVER_BINARY="$PWD/server-rs/target/debug/dsh-connect-server" \
   DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
   cargo test --manifest-path server-rs/Cargo.toml -p dsh-connect-infrastructure \
     --test durable_recovery --test cli_server -- --nocapture
   ```

   注意：当前 `.github/workflows/ci.yml` 只设置了 `DSH_CONNECT_REQUIRE_PG=1`，**尚未设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1`**，因此上述两类进程场景在 CI 默认流程中不会因缺少二进制而强制失败；CI 接入该强制门见 [TODO.md](TODO.md)。

5. **跨组件 E2E（`make test-e2e`）**：根 `Makefile` 先执行 `cargo build --locked -p dsh-connect-server`，再运行 `npm --prefix connector/dsh-plugin run test:e2e`（`connector/dsh-plugin/test/server-e2e.ts`）。测试使用临时生成的 TOML 通过 `--config` 启动真实 Rust Server 二进制，连接真实 PostgreSQL 18（默认用 Docker 拉起独立临时 PostgreSQL 18 容器并清理，需 Docker；也可用 `DSH_CONNECT_E2E_DATABASE_URL` 指定专用 `postgres://` 测试库，不读取环境里的 `DSH_CONNECT_DATABASE_URL`），配合真实 Connector 协议代码与可控 Host 仿真跑线上现役 v1 接口。可通过 `DSH_CONNECT_E2E_SERVER_BINARY` 指定预编译 Server 二进制；CI 的 `Rust Cross-component E2E` job 即构建 Rust Server 后设置 `DSH_CONNECT_E2E_SERVER_BINARY` 与 `DSH_CONNECT_E2E_DATABASE_URL` 执行。Host 仿真结果不等于真实 DSH 插件生命周期或真实 Agent 执行验收。

## 桌面配对与授权

`api_enabled = true` 模式提供 `POST /v1/pairing/desktop-codes`、`GET /v1/devices`（均使用 bootstrap token）和未认证 Connector WS 的完整配对状态机。设备列表按 ID 排序并返回 v1 公开 Device DTO，不包含 token hash 或 Admin 专有的 `hasToken`：

1. `pair.start` 在 PG 事务内消费一次性 code、创建 waiting 设备并返回 challenge；重复/过期 code 默认拒绝。
2. `pair.authorize` 在同一连接提交非空、唯一的 workspaces 和 scopes，校验 pairing token hash 与 5 分钟 challenge。
3. 第二笔事务写入 grants、签发 device token 并置 online；同一 WS 完成 Hub 注册与凭据 revalidate 后才发送 pair.complete，失败会注销并标 offline。

握手等待期间响应 Ping/Pong；未认证 request/command 返回 unauthorized 但保留 challenge，不会因控制帧烧毁已消费 code。

配对码使用 15 字节 base32 分组，设备/配对/device token 使用随机 `dev_`、`dpt_`、`dct_` 值；指纹沿用 `SHA256(deviceID + "." + pairingToken)` 前 16 字节大写。数据库只保存 hash，明文只出现在创建 code、challenge 和 complete 响应中。

现存 PG/WS 集成测试 `crates/infrastructure/tests/pairing.rs` 覆盖 bootstrap 鉴权、完整握手、真实 Connector 注册与配对码一次性消费，`crates/infrastructure/tests/postgres_devices.rs` 覆盖 device token 认证/presence、revoked/waiting/token 轮换与凭据变更失败关闭，`crates/infrastructure/tests/personal_pairing.rs` 覆盖个人配对码创建人隔离与 owner 绑定；`crates/adapter/src/connector/route_tests.rs` 覆盖心跳、读上限、替换连接与注册后复核。Admin 已提供配对码签发与最近 20 条生命周期记录（`crates/infrastructure/tests/admin_devices.rs`）；`GET/POST /v1/me/pairing-codes` 也允许任意 active Web 角色自助签发，按创建人隔离并绑定本人 owner，消费时 `pair.challenge.ownerAccount` 返回 Server 派生的显示名与邮箱，Bootstrap 不可管理该个人资源。

认证后的 Connector `request` 通道现支持 `pair.updateGrants`：参数与嵌套 workspace 严格校验，同一连接的更新串行执行，PG 在行锁事务内替换 grants；更新与 prompt/interaction 提交 fence 共用撤权写锁，提交后通过共享 `RevocationRegistry` 关闭该桌面的 follow 与语音操作。每条连接最多 16 个并发控制请求，单个请求 15 秒超时；断连会取消未完成的 Store future，旧连接不得继续提交 grants。

## Session create / list / transcript

显式 Rust API 模式提供 Mobile `GET /v1/mobile/access`、`GET /v1/mobile/devices`、`GET/POST /v1/mobile/sessions` 和 `GET /v1/mobile/sessions/{sessionId}/messages`。access 返回当前用户有效桌面、工作区和实际 scopes，不包含文件系统路径。devices 按 owner 返回安全设备摘要；隐藏全部工作区不会移除自有设备，可见/总数分别统计。session list 的 deviceId/workspaceId 是独立可选过滤器；缺省时按最多 4 路并发聚合有 read 权限的桌面，执行带 `workspaceIds` 和 `pageBytes=57344` 的 `session.list`，再按 workspace 过滤并合并各桌面结果与 warnings。

- 新建会话要求 prompt 权限，复用 PostgreSQL 持久幂等、提交 fence 和独立 requestId；可选 `agentPreset=standard|ptc` 严格校验并参与请求哈希（`cordis` 随 DSH 0.4.1 退役并被拒绝），省略时保持 Host 默认，显式值与桌面回显不一致时失败关闭且重放不会重复创建。首条 prompt 使用新 sessionId 和独立 requestId。
- transcript 使用 `session.transcript`，透传 cursor、limit（默认 30，1..100，空值使用默认值）和 15 秒命令界；严格 DTO 会拒绝已知字段类型错误、丢弃未知字段，并规范化 `occurredAt`、null/缺省值与 v1 可选字段省略规则。
- session list 按 v1 约定聚合最多 128 页、20000 行和 8MiB（常量见 `crates/adapter/src/sessions.rs` 的 `LIST_PAGES_MAX`/`LIST_ROWS_MAX`/`LIST_BYTES_MAX`），每页执行前及最后一页后复核 read；后续页失败、非法/重复游标或重复条目会丢弃该桌面全部页面并转为 warning，不发布部分结果。`updatedAt` 按真实时间全局排序，序列化保留 RFC3339 offset 并压缩无效小数尾零。
- session list 和 transcript 都在 RPC 前后校验 active user、owner/enabled policy、当前 grants 和 visibility；RPC 期间撤权不得返回数据。
- transcript 拒绝将合成 message-id 错标为 persistent；Server 不读取 DSH 文件。
- bootstrap token 可使用契约 `GET/POST /v1/sessions`、`GET /v1/sessions/{sessionId}/page`、`POST /v1/sessions/{sessionId}/prompt` 和 `POST /v1/sessions/{sessionId}/cancel`。所有命令先校验桌面状态与 read/prompt/cancel scope，create 还校验 workspace grant；create/prompt 复用 PostgreSQL 持久幂等和提交 fence，授权拒绝作为可回放失败结果持久化。page/list/cancel 使用独立命令；同时保留 `/v1/debug/sessions` 与 `/v1/debug/sessions/{sessionId}/messages` 私有原始只读中继，后者不替代契约接口。
- 单桌面 list 的 Connector RPC 失败返回 v1 约定的 `200 + warnings`；transcript/命令错误保留 v1 约定的 HTTP 状态和 details，query 解析错误也使用 v1 JSON。

现存可执行证据：

- `crates/infrastructure/tests/mobile_http.rs`（真实 PG18 + Mobile HTTP + 认证 Connector WS）覆盖 `/v1/mobile/access`、`/v1/mobile/devices`（含隐藏空间计数）、`/v1/mobile/sessions`（多页合并、跨页时间排序、`deviceId`/`workspaceId` 过滤与越权拒绝、非法参数）、`/prompt` 与 `/queue`、Refresh 轮换与 logout 后失效。
- `crates/infrastructure/tests/bootstrap_sessions.rs` 与 `bootstrap_events.rs` 覆盖 Bootstrap `/v1/sessions`、`page`、`prompt`、`cancel` 的持久重放与权限，`/v1/events/ws` 的 `compact=false`、鉴权/严格 query 升级前 JSON 错误、supersede/慢消费者与精确 unfollow。
- `make test-e2e`（`connector/dsh-plugin/test/server-e2e.ts`）跨组件 E2E 覆盖 Mobile `access`/`devices`/`workspaces`、session list/create/messages/prompt、Bootstrap `list/create/page/prompt/cancel` 等现役链路。注意：早期跨实现 HTTP 比对测试已删除，session list 的单端细分边界与 `/messages` 的全部错误分支目前主要由上述单元测试与跨组件 E2E 覆盖，未覆盖到的独立单端用例属于后续补强项。

5 个退役旧 Expert 接口（Admin 的 approve/reject/withdraw 与 Mobile 的旧目录 `GET /v1/mobile/devices/{deviceId}/experts`、旧专用发送 `POST /v1/mobile/sessions/{sessionId}/expert/prompt`）按 [TODO.md](TODO.md#当前不实现的接口与能力边界) 不实现新业务、墓碑路由或历史 prompt 回放；旧会话状态投影和 `session.expert.get` 已删除，本机 Generated Expert 目录/单条调用与 Admin 历史 Release 只读接口继续保留。

同一 Session Router 还提供 `GET/POST /v1/mobile/sessions/{sessionId}/queue`：GET 支持完整游标分页、RPC 前后 read 复核和 Mobile 原始 requestId 还原；POST 仅接受 remove/steer，复用 prompt scope、提交 fence 与 PostgreSQL 持久幂等，并校验桌面 `{accepted:true}` 确认。现存覆盖见 `crates/infrastructure/tests/mobile_http.rs`（PG18 + Mobile HTTP + Connector WS 的 `/queue` 请求与响应）与 `crates/infrastructure/tests/domain_audit.rs`（queue remove/steer 领域审计）。

## Mobile 工作区、取消、Preset 与反馈

- `GET /v1/mobile/workspaces` 按当前用户 owner/enabled policy、桌面 grants 和 visibility 展平有效工作区，返回在线状态与实际 scopes，不包含文件系统路径（测试见 `crates/infrastructure/tests/mobile_session_controls.rs`）。
- `POST /v1/mobile/sessions/{sessionId}/cancel` 使用独立 `cancel` scope，HTTP 准入后在共享撤权 fence 内再次校验，直接发送 `session.cancel`，不写 PG 幂等表。
- `GET /v1/mobile/sessions/{sessionId}/preset` 通过只读 `session.preset.get` 返回 `standard|cordis|ptc` 或 `unknown`（`cordis` 仅用于升级前会话），RPC 前后复核 read，不创建 Session 或激活 Agent。
- 消息反馈提供 `GET /v1/mobile/sessions/{sessionId}/feedback` 与 `PUT/DELETE /v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback`。反馈只经 Host Session Log 和 Connector 进程缓存/Host CAS 去重，Server 不写幂等副本；支持严格 `ifVersion`、版本冲突、目标不存在、Connector 不支持方法映射和响应一致性校验。

上述工作区、cancel、Preset 与反馈的现存测试证据：`crates/infrastructure/tests/mobile_session_controls.rs`（5 项 PG/WS 用例：工作区有效 scopes/排序/不泄漏路径、cancel scope/严格 body/直连 transport/requestId 还原/撤权 fence、Preset read scope/params/严格形状与离线/超时错误映射）与 `crates/infrastructure/tests/mobile_feedback.rs`（5 项 PG/WS 用例：Host CAS 去重与 Server 不落库、prompt scope 校验、严格 DTO、Host 错误映射与响应一致性拒绝），以及 `make test-e2e` 中的反馈 list/put/delete 链路。

## 附件 Preview

- `GET /v1/mobile/attachments/{attachmentId}/preview` 复用原附件归属、read 授权与 fetching 生命周期。PDF 直接返回并支持 ETag/304；DOC/DOCX/PPT/PPTX/XLS/XLSX 通过独立 preview Worker 转换，Server 进程不执行 Office。
- Worker 地址、token、超时和大小限制使用严格 TOML 配置。缓存 key 为 `sha256(originalSHA + "\\x00libreoffice-pdf-v1")`，派生 PDF 与原 blob 分离并原子发布；同 key 转换合并 flight，并发、失败回放、损坏缓存和关停均有界。未配置 Worker 时 PDF 仍可用，Office 返回 `preview_unavailable`。
- Server 侧真实 HTTP mock Worker 测试覆盖 PDF/Office、缓存与 304、fetching/converting、并发上限、超时取消、错误映射和原下载回归。

### 独立 Rust Preview Worker

`crates/preview-worker` 提供独立二进制 `dsh-connect-preview-worker`（使用自身环境变量配置，内部 HTTP 接口见下文）；根目录执行 `make run-preview-worker` 即可启动。它不读取主 Server TOML、不连接数据库，`GET /healthz` 返回 `ok\n`，`POST /convert` 只接受共享 Bearer Token、固定 Office 扩展名和原始字节。Worker 侧环境变量（`server-rs/crates/preview-worker/src/config.rs`）：`DSH_CONNECT_PREVIEW_WORKER_TOKEN`（必填）、`DSH_CONNECT_MAX_PREVIEW_BYTES`（默认 50 MiB）、`DSH_CONNECT_PREVIEW_TIMEOUT`（默认 `90s`）、`DSH_CONNECT_PREVIEW_CONCURRENCY`（默认 2，1..=64）、`DSH_CONNECT_PREVIEW_SOFFICE`（可选 `soffice` 路径覆盖）、`DSH_CONNECT_PREVIEW_LISTEN_ADDR`（默认 `127.0.0.1:8788`）。

Worker 另提供仅内网使用的 `GET /internal/metrics`：复用同一个必填 Bearer Token，先鉴权再读取缓存，返回当前 Worker 主进程的 CPU/RSS/运行时长/线程数及 `activeJobs`、`queuedJobs`、`maxConcurrency`。处理中任务覆盖持槽后的上传、转换、结果读取与取消清理；排队任务使用 RAII 覆盖等待超时与断连。CPU/RSS 不含 LibreOffice 子进程，指标可用不代表每次转换成功。Worker main 持有采样器并在原 10 秒关停预算内停止，监控请求不占用转换槽位。

- 输入流式写入每请求 0700 临时目录中的固定 `source.<ext>`（0600），不使用展示文件名。LibreOffice 无 Shell 执行，stdio 置空，只获得 `HOME/TMPDIR/SAL_DISABLE_OPENCL` 与可选 `PATH/LANG`；Worker Token 和其它部署秘密不会进入子进程。
- 并发槽覆盖排队、写输入、转换和输出读取。排队与上传受统一 deadline 约束；每个占槽转换由独立有界任务持有，超时或 HTTP Future 断连取消都会终止整个 LibreOffice 进程组、等待直接子进程回收后才释放槽位和目录。Compose 与 smoke 启用 `init` 回收重托管孤儿；上传超时防止慢上传长期占用转换槽。
- Worker 单元测试（`crates/preview-worker/src/` 内 `#[cfg(test)]`）覆盖配置解析、Bearer 鉴权、固定文件名、并发与排队、上传/转换超时和 PDF 校验。Worker 真实二进制传输测试 `crates/preview-worker/tests/transport.rs`（Unix）覆盖路径清洗/header/keep-alive 与 404/405、慢头与 10s 空闲回收间隔、SIGINT/SIGTERM 预算内退出、挂起转换在中止预算内终止以及第二次信号立即强退。Server 侧预览集成测试 `crates/infrastructure/tests/attachment_preview.rs` 使用 mock Worker 覆盖 PDF 直出/ETag/304、Office 转换、单 flight 合并、缓存共享与损坏自愈、并发上限、超时取消、错误映射和撤权 403（PDF 预览无需 Worker）。
- Server/Worker 均使用有连接所有权的 HTTP/1.1 hyper serve（`crates/server/src/transport.rs`）：header 读取超时默认 10 秒、头部上限 16 KiB（16 KiB+1 返回 431）、默认最大连接 1024、禁 h2c、支持 WS upgrade 与路径规范化 307 清洗（保留 Location/query）；受 hyper timer 约束，空闲 keep-alive 连接约 10 秒回收（传输层注释已说明该保守设计）。Worker 仍只应部署在隔离内网。真实 LibreOffice 镜像转换由 `scripts/ci/preview-worker-smoke.sh` 单独验收（传入 `IMAGE` 环境变量指定的已构建镜像，校验真实 DOC→PDF 非空 `%PDF-` 输出）；复杂版式、中文字体和移动阅读器视觉仍需专项验收。

本地启动 Rust Worker 与执行镜像 smoke 的方式：

```sh
# 本地裸进程（需本机 LibreOffice；在仓库根目录执行）
DSH_CONNECT_PREVIEW_WORKER_TOKEN='replace-with-local-token' make run-preview-worker

# 构建 preview-worker 镜像并对该镜像执行真实 LibreOffice smoke（需 Docker）
make build-preview-worker   # 默认镜像 tag：lxyapp/dsh-connect-preview-worker:latest
IMAGE=lxyapp/dsh-connect-preview-worker:latest bash scripts/ci/preview-worker-smoke.sh
```

## 模型目录与选择

显式 Rust API 模式新增：

- `GET /v1/mobile/workspaces/{workspaceId}/model?deviceId=...`：new-session catalog，不创建 Session 或激活 Agent。
- `GET /v1/mobile/sessions/{sessionId}/model`：sequenced/migration-required catalog。
- `POST /v1/mobile/sessions/{sessionId}/model`：`session.model.select`。

catalog 使用 read 授权和 RPC 后复查，严格校验 device/workspace/session、projectionKind、default/effective/lastUsed/next selection；null 数组归一为空数组，new-session 返回 `lastUsed: null` 与 `next: null`。

model.select 复用 PromptService 的 prompt scope、提交 fence、PG 幂等记录和后台 flight；params 只含 sessionId/workspaceId/provider/model/reasoningEffort，响应必须回显同一 requestId、sessionId 和精确 selection。重放同 requestId 不产生第二条 Connector 命令。

现存可执行证据：模型选择 params 编码与共享 golden 单测见 `crates/app/src/prompt/tests.rs`，`session.model.select` 持久幂等与 fence 由 `PromptService::select_model`（`crates/app/src/prompt.rs`）及 `DurableCommandService` 测试覆盖；`crates/infrastructure/tests/domain_audit.rs` 在真实 PG/HTTP/WS 链路中调用 model 相关端点并校验 `mobile.session.model.select` 审计；`make test-e2e`（`connector/dsh-plugin/test/server-e2e.ts`）跨组件 E2E 调用 `GET /v1/mobile/workspaces/{workspaceId}/model`、`GET/POST /v1/mobile/sessions/{sessionId}/model` 验证模型目录、Session-only 选择与幂等重放。`session.model.catalog`/`model.select` 的独立单端错误分支当前主要由代码内 DTO 校验与上述 E2E 覆盖，早期跨实现 HTTP 比对不再可用。agentPreset 只读与审批管理见前文；旧 Expert 工作流不实现。

## 附件上传、下载与 prompt 引用

显式 Rust API 模式实现 TOML `attachments_mode="off"|"read"|"readwrite"`（默认 read）和 `attachment_dir`。off 关闭全部附件入口，read 仅允许下载，readwrite 才允许上传。

- `POST /v1/mobile/sessions/{sessionId}/attachments` 接收 raw bytes 和 `X-DSH-Attachment-Name`，要求 Content-Length，单文件默认最大 20MiB（`max_attachment_bytes` 可配）；display name 禁止路径分隔符。`Encoding: url` 使用表单 URL 编码解码（`+` 转为空格、percent 解码，见 `crates/adapter/src/attachment_upload.rs`）；MIME 使用前 512 字节探测和受限扩展名回填，非法名称、空 body、超限与读取错误均返回 v1 JSON。
- 字节按 SHA-256 内容寻址原子落盘，目录权限 0700、文件权限 0600；数据库只保存索引和 upload/mobileDevice/device/session/workspace 绑定。
- Mobile 按记录的 device/workspace read 授权下载，Connector 按当前设备 token 下载；响应带 ETag/nosniff。两条下载路由均支持 HTTP 条件请求（`If-Match`/`If-None-Match`/`If-Modified-Since`/`If-Unmodified-Since`/`If-Range`）、HEAD、单/多段 Range、206/416（共享 helper `crates/adapter/src/attachment_http.rs`）；Mobile 原下载保留 inline 白名单与非 inline `Content-Disposition`。
- prompt 最多 6 个附件，ID 必须唯一且属于同一手机、Session、device 和 workspace；只有 ready upload 可转为 image/file content part。
- off 不影响空 attachments 的普通文本 prompt；允许空 text + 附件，且不会生成空白 text part。
- transcript 中的附件状态由 Server 记录覆盖，桌面不能伪造 upload 的 ready/errorCode/sha256。
- transcript 仅学习合法 `att_` 消息附件的声明元数据，不重绑 `atu_` upload；ready/fetching 不因后续声明回退，failed 也不会被普通 known 刷新掩盖。
- Mobile 下载 `known`/`failed`/`unavailable` 附件时原子启动有界后台 `session.attachment.fetch` 并返回 `202 + Retry-After`；Connector 通过 `POST /v1/connector/attachments/{attachmentId}` 回传，Server 校验设备、Session、字节数和 SHA-256 后置 ready 并广播 `attachment.ready`。进程启动时会把遗留 fetching 恢复为可重试状态。
- ready 行对应的磁盘 blob 丢失时，`missing_blob` 经 `fail_fetch` 将 DB 行落为 `state='failed'`、`error_code='attachment_expired'`，本次 HTTP 返回 `404` 且响应体为 `{"state":"unavailable","errorCode":"attachment_expired"}`，后续请求（`failed` 状态允许重试）可重新触发抓取；Connector 下载手机暂存上传时缺失仍返回普通 404，不改写上传行。
- Mobile 成功读取原 blob（含 200/206/304/412/416/HEAD）会 best-effort 刷新 `last_used_at`，Connector 暂存下载不刷新；PDF 直出和实际 Office 转换成功也会刷新，Office 缓存命中不刷新。

现存可执行证据：`crates/infrastructure/tests/attachment_preview.rs`（19 个测试函数，含真实 PG18 HTTP 用例）覆盖附件上传、Mobile/Connector 下载、Range/ETag/304、`last_used_at` 刷新规则、blob 丢失时首次 404（DB 落为 `failed`/`attachment_expired`、响应体 `state=unavailable`）→ 再次 GET 202 `fetching` 派单 → 回传后恢复 200 `ready` 的完整序列、PDF/Office 预览全生命周期与权限门控；`crates/adapter/src/attachments.rs` 与 `attachment_upload.rs` 单元测试覆盖上传鉴权、显示名解码、MIME 探测、大小上限与状态覆盖规则；`make test-e2e`（`connector/dsh-plugin/test/server-e2e.ts`）覆盖手机附件上传、prompt 附件引用与附件下载链路。ID 前缀规则（`valid_attachment_id`）：`att_` 用于桌面声明附件，`atu_` 用于手机上传；仅 Mobile 侧附件查询（下载归属查询，`allow_upload=true`）接受两种前缀，Connector 上传回传和 transcript 学习只接受 `att_`、不重绑 upload 行，并用 Server 记录覆盖状态。

附件审计已接入：`attachment.upload`（`actor=mobile`，带 `deviceId`/`sessionId`，成功与失败均留痕）、`attachment.fetch`（`actor=mobile:<userId>`，带后台抓取 `requestId`、`deviceId`/`sessionId`，`started` 与 `failed`+`errorCode`）和 `attachment.ready`（Connector 回传成功，`actor=connector:<deviceId>`），按 v1 领域审计 action/字段口径写入（覆盖见 `domain_audit.rs`），不记录文件正文、文件名或 sha 内容到 `details`。尚未实现附件过期 GC 或 HTTP DELETE。

## Generated Expert

显式 Rust API 模式新增 `GET /v1/mobile/devices/{deviceId}/generated-experts`：使用 read 权限和 RPC 后复查，校验最多 200 个 display-safe Expert、唯一 name、64 位 revision、精确 command 和有界 display metadata，不接受桌面路径或角色原文。

Mobile prompt 的 `expert` 字段保持 omitted/null 区分：省略为普通 prompt，显式 null 为 400（失败关闭）。存在 `{name, revision}` 时强制 `mode=queue`，params 增加 workspaceId 和精确 expert ref，durable method 切换为 `session.generated-expert.prompt`（`crates/domain/src/command.rs`、`crates/app/src/prompt.rs`），仍复用 prompt scope、提交 fence、PG 幂等和附件 content parts。

现存可执行证据：`make test-e2e`（`connector/dsh-plugin/test/server-e2e.ts`）跨组件 E2E 覆盖 `GET /v1/mobile/devices/{deviceId}/generated-experts` 目录返回、queue expert prompt 的精确文本 content、同 `requestId` 持久重放不重复到达 Host，以及变更 revision 返回 `409 expert_changed` 且不触发 Host prompt；目录响应校验与 transcript `expert` 清洗单测见 `crates/adapter/src/sessions.rs` 测试模块，通用持久幂等/重放语义见 `crates/app/src/durable_command/tests.rs`。显式 `expert:null` 的 400 拒绝由 `crates/adapter/src/mobile.rs` 的 prompt 入口对 `Option<Box<RawValue>>`（字段定义在 `crates/protocol/src/mobile.rs`）检查 `"null"` 字面量后返回 `invalid_request` 实现；独立 HTTP 单测未单独列出该分支。

Mobile transcript 的消息级 `expert` 使用有类型 DTO：command/text/role/status/displayName 语义非法时仅省略该展示投影并保留原文，未知字段被剥掉，非对象或字段类型错误返回 `500 internal_error`；`expertRejected` 继续独立清洗（展示清洗单测 `expert_display_is_optional_bounded_and_display_safe` 位于 `crates/adapter/src/sessions.rs`）。

不恢复旧版专家库/版本管理；仅保留 Admin 历史 Expert Release 只读接口。

## 远程审批与提问

显式 Rust API 模式现支持桌面 `interaction.request/resolved` 事件、Mobile pending 列表和一次性 decision：

- 最多 1024 个进程内 pending；reserved 项不可被重传改写或淘汰，24 小时过期上限，Connector 断连清空该设备 pending。
- `interaction.audience` 使用与 decision 相同的有效权限公式：远程审批策略和桌面 approve grant 必须有效，再检查是否存在 active 手机设备，其 active 用户在 owner/enabled policy、当前桌面 grants 和 visibility 下具有 approve。判定不依赖手机轮询或 `last_seen_at`，成功求值返回当前策略 `ttlMs`。响应在所有分支固定序列化 `fixedApproval: true`（schema 中可选以兼容旧 Server），表示本 Server 无损保留 `InteractionQuestion.approval`；这是 additive 能力标记，不改变 `watching`/`ttlMs` 语义，Connector 在 `fixedApproval !== true` 时把固定审批交回桌面。
- Mobile pending 列表支持独立或组合 `deviceId`、`sessionId` query 过滤；非空非法 ID 返回 `invalid_request` 400，空值、重复参数取首值与禁用策略短路规则见 `crates/adapter/src/interactions.rs` 与集成测试。
- Mobile 仅能看到当前 approve scope 允许的项；decision 前重新校验 allow-once/reject 或逐题答案，未知选项、重复答案和单选多答失败关闭。
- DSH 0.4 固定权限审批以 `kind="question"` 题目上的可选 `approval`（`{approve, reject, remember?: {approve, reject}}`）投影到手机，协议 v1 与 `answers` 应答方式不变，不携带 Host `intent.kind`/`subject`/`display`/`icon`（`InteractionQuestion`、`InteractionQuestionApproval`、`InteractionQuestionApprovalRemember` 与 `InteractionAnswer` 均拒绝未知字段，`approval`/`remember` 缺省序列化时省略）。Server ingest 失败关闭：要求 `kind="question"` 且单题、非 `multiSelect`、非空白 `detail`（≤4096 字符），`title` 按 Unicode 码点计数不超过 512（与 JSON Schema `maxLength` 一致，多字节字符不按 UTF-8 字节误判），动作标签非空白、无 `\0`、≤512 字符且互不重复，`options` 数量与 label 集合精确等于 2 个（无 `remember`）或 4 个（有 `remember`）动作标签（与 DSH 0.4 `validateAsk` 一致），任一不满足直接丢弃不入 pending。`validate_decision` 对携带 `approval` 的题目要求恰好 1 条匹配题目 `id` 的答案、`selected` 恰好 1 个已提供选项 label 且 `custom` 为空（省略或空串），空选择、多选、非空 `custom` 均拒绝并释放预留；Connector 仍会最终复核。未携带 `approval` 的通用 `question` 与 `kind="approval"` 行为不变。
- `interaction.respond` 使用持久幂等记录和 requestId，提交 fence 持读锁到 socket 写结束并重新校验 approve scope；并发不同 requestId 只有一个决定可进入桌面。
- decision 由 TaskTracker 后台执行，HTTP 断开不会遗留 reservation；成功项进入 decided 终态，只允许同手机同 requestId 做持久回放，不会再次下发。
- Connector resolved、过期、断连和 Server 关停都使 pending 失效；decision 失败可按原手机 reservation 恢复，已决定项不会重新开放给另一端。

现存可执行证据：

- `crates/infrastructure/tests/mobile_interactions.rs`（真实 PG18 + Mobile HTTP + 认证 Connector WS）覆盖 pending 列表独立/组合过滤、非法 ID 400、空值/重复参数首值与禁用策略短路；`crates/adapter/src/interactions.rs` 单元测试覆盖过滤解析拒绝、decided 容量有界清理、`interaction.audience` 各分支 `fixedApproval: true` 与 `watching`/`ttlMs` 不变、多字节标题按码点计数（200 中文字符可 ingest、513 码点拒绝），以及无需 PG 的固定权限审批 `validate_decision` 规则与内存 store/transport + HTTP router 的 ingest/list/decide、畸形元数据丢弃和非法选择拒绝；`crates/protocol/src/interaction.rs` 单测覆盖 `approval` 序列化兼容、嵌套未知字段拒绝与 `InteractionAudienceResponse` golden。
- `crates/infrastructure/tests/connector_control.rs`（真实 PG/WS 控制通道）覆盖 `interaction.audience` 的 `watching`/`ttlMs` 求值（含无轮询活跃手机判定、禁用用户、缺 approve scope 等分支）与 `pair.updateGrants` 更新；`crates/infrastructure/tests/domain_audit.rs` 覆盖 interaction decision 成功与失败的审计形状及答案/秘密排除。
- `make test-e2e`（`connector/dsh-plugin/test/server-e2e.ts`）跨组件 E2E 覆盖共享跨端审批卡、无轮询可投递、`/v1/mobile/interactions` pending 查询、`/decision` 提交后 pending 消失，以及固定权限审批的最小动作投影、自由文本拒绝和持久动作标签精确回传等闭环。注意：并发竞争 decision 的专项独立 PG HTTP 用例当前未在 `crates/infrastructure/tests/` 单列，引用并发测试结果时须以实际存在的测试文件或实际运行输出为准。

尚未实现实时交互推送。

## Owner/Admin、交互设置与审计

TOML `owner_email`/`owner_password` 可幂等创建首个 Owner；email 入库前统一 trim+lowercase，已有任意用户时不会覆盖现有凭据。Owner email/password 必须成对配置，`owner_name` 默认 Owner。

Admin 使用 bearer session，也接受配置后的 Bootstrap Bearer 并映射为 synthetic owner（`id=bootstrap`、`role=owner`）；空 token 不启用该通道，普通 Admin session 仍按原凭据表认证：

- `POST /v1/admin/auth/login` 校验 active owner/admin/auditor/member 与 bcrypt，明文 token 仅返回一次，数据库只存 hash，session 默认 12 小时有效。
- `POST /v1/admin/auth/logout` 撤销 session；`GET /v1/admin/auth/me` 返回无密码用户。auditor 可登录并只读访问管理页；active member 也可登录并仅获得个人资源身份，不获得全局 Admin 权限。个人配对码、桌面设备列表/改名/吊销、workspace 可见性和手机设备列表/吊销均已实现；所有写操作以持久 owner/user_id 为边界，复用撤权 gate 和订阅清理，手机吊销会清除全部 Access/Refresh 凭据。
- `GET /v1/admin/interactions` 返回当前 pending approval/question 的只读投影，含审批原因与题目，不含决定、答案或文件系统路径。
- `GET /v1/admin/settings` 仅 owner/admin 可读，返回 Server URL、token/session/command/attachment TTL、附件模式与大小限制，以及真实数据库探测（测试见 `crates/infrastructure/tests/admin_settings.rs`）。响应中的线上字段名 `goVersion` 为兼容保留，值仅为 Rust 工具链版本字符串：构建期由 `crates/server/build.rs` 解析 `rustc --version` 注入 `"rustc <version>"`（如 `"rustc 1.100.1"`），在 `crates/server/src/main.rs` 写入 `rust_version` 配置后填入该 wire 槽位；`admin_settings.rs` 测试断言其非空且以 `"rustc "` 为前缀。
- `GET /v1/admin/system-metrics` 为只读扩展接口，权限与 settings 相同；后台每 5 秒采样当前主进程，Admin 展示归一化 CPU、RSS 字节、运行时长与线程数（平台不支持时为 null）。handler 只读容量 1 的最新快照，不查数据库；首次 CPU 窗口为 `warming_up`，最新采样失败、任务终止或服务端快照超过 15 秒时返回 503 `metrics_unavailable`（跨层 HTTP 测试见 `crates/infrastructure/tests/process_metrics.rs`）。
- `GET /v1/admin/preview-worker/metrics` 是 Rust 专属 Worker 聚合接口，权限同 settings。Server 经现有 Worker URL/Token 请求内网 `/internal/metrics`，使用 2 秒总超时和 64 KiB 响应上限，不透传上游状态或错误；未配置返回 `not_configured`，旧 Worker 404 返回 `unsupported`，上游认证/网络/采样失败统一 503 `preview_worker_metrics_unavailable`，不会把上游 401 误作 Admin 登出。Admin 使用独立卡片与轮询，Worker 状态不影响 Server 指标和数据库健康。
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

领域审计记录关键操作的真实操作者、action、`requestId`/`deviceId`/`sessionId`、结果 `result` 与协议 `errorCode`（不再使用 `http.<method>.<path>` 占位，也不再把 HTTP 状态码数字写入 `errorCode`），不记录正文、token、密码、音频、转写或 Expert manifest/role text。真实 PG 集成测试覆盖 Owner 幂等、Admin 登录/me/overview、并发 revision 冲突、禁用审批与在途 fence、TTL 更新、审计查询，以及配对码签发/消费、设备列表/改名/吊销/删除的完整闭环。

## 领域审计与可信反向代理来源 IP

显式 API 模式已移除通用 `http.*` 审计中间件，改为在各业务边界写入 v1 领域审计：

- 复用 `AdminService` / `AuditEntry` / `AdminStore::append_audit` / `PgAdminStore`，统一通过 `AdminService::record_audit` 做 best-effort 写入：空可选字符串归一化为 SQL `NULL`，写库失败只输出不含内容/令牌的 `tracing::warn`，绝不把审计失败变成业务失败（`AdminService::login` 原先成功审计的 `?` 传播也已改为 best-effort）。未新增无第二实现的审计 trait，未改变任何锁或提交 fence 语义。
- 已覆盖 action：
  - 认证：`admin.login`（成功 `user:<id>`；密码错/未知用户 `anonymous:<规范化邮箱>` + `unauthorized`；禁用 `user:<id>` + `forbidden`）、`admin.logout`（先校验 session，actor 为 `user:<id>` 或 `bootstrap`）、`mobile.login`（成功 `user:<id>` 且 `deviceId` 为手机登录设备 `mob_...`；限流 `rate_limited`、错密码 `unauthorized` 为 `actor=anonymous`；禁用 `user:<id>` + `forbidden`）、`mobile.token.refresh`（成功 `user:<id>` + `mob_...`；无效 refresh 为 `anonymous` + `unauthorized`）、`mobile.logout`（`user:<id>` + `mob_...`，成功与失败均记录）。
  - Mobile 会话与交互：`mobile.session.create`（成功含新建 `sessionId`，失败省略 `sessionId`）、`mobile.session.prompt`（含 Expert prompt，错误码经与响应一致的 expert 归一化）、`mobile.session.model.select`、`mobile.session.queue.remove` / `mobile.session.queue.steer`（含桌面未确认 `accepted` 的 `internal_error`）、`mobile.session.cancel`、`mobile.session.feedback.put/delete`（主入口已接好 audit store）、`mobile.interaction.decide`（reservation 建立后的 scope 拒绝、非法决定、桌面错误/幂等冲突均记录，绝不写 `answers`）。
  - Bootstrap `/v1/sessions*`：`session.list`、`session.create`、`session.page`、`session.prompt`、`session.cancel`（`actor=bootstrap`，带 `requestId`/`deviceId`/`sessionId` 和协议 `errorCode`）。
  - 配对与 grants：`pair.start`（成功 `result=waiting_desktop_authorization`，失败 `result=error`）、`pair.authorize`（Hub 注册与凭据复核完成且 `pair.complete` 发出后写 `success`，失败写对应 `errorCode`）、`pairing_code.create`（bootstrap REST）以及 `admin.pairing_code.create`/`me.pairing_code.create`；`pair.grants.update`（`actor=connector`、`deviceId` 为桌面 ID，成功与 `invalid_request`/`forbidden`/`internal_error`/`command_timeout` 等失败均记录，不附正文）。
  - 附件与语音：`attachment.upload` / `attachment.fetch` / `attachment.ready`（见上文附件节）以及 `mobile.speech.asr.start`、`mobile.speech.asr.finish`、`mobile.speech.tts.start`（见上文语音节）。
  - 既有邀请、个人中心、访问策略、Admin 设备/用户/策略审计保持 v1 的 action、actor、过滤与 details 规则（例如 `admin.mobile_device.revoke` 写入 `deviceId` = `mob_...`）。
- 过滤与查询：`GET /v1/admin/audit` 支持 `action`、`deviceId`（精确匹配）、`actor`、`result`、`from`/`to`、`limit`/`offset`；空字符串过滤参数视为未指定，不会因 `?action=` 或 `?deviceId=` 查不到结果。失败操作带 `result=error` 与协议 `errorCode`（如 `unauthorized`、`forbidden`、`rate_limited`、`idempotency_conflict`、`device_offline`），可按 `action` + `result` 或 `deviceId` 查询。
- 秘密边界：所有新增领域审计的 `details` 均为 `NULL`（既有 policy/visibility/invitation 快照只含白名单元数据），从不复制 prompt 正文、模型 prompt 内容、refresh/access/admin/device/pairing token、密码、配对码明文、`answers`、反馈 note、附件字节、音频 base64、转写文本、TTS PCM 或 Expert manifest/roleText。
- 失败留痕规则：失败操作与撤权同样留痕，以下早退或校验失败分支也会写入 `result="error"` + 协议 `errorCode` 审计：`pair.grants.update` 校验/权限/存储/超时失败、`attachment.upload` 校验/权限/写入失败、`mobile.session.*` 的 scope 撤权后 `forbidden`（在 PromptService/Cancel 边界一并记录）、`mobile.interaction.decide` reservation 建立后的权限/决定校验失败、refresh/logout 的 `internal_error`。这些失败行使用与成功行一致的 `action` 与 `actor` 规则；按 `result=success` 过滤时只返回成功记录。
- `pair.start` 失败审计字段：`PairingService::start` 在 `PairingError` 中不携带事务前内部生成且未落库的候选设备 ID，因此消费配对码失败时 `pair.start` 审计写 `actor="connector"`、`request_id`、`result="error"`、`error_code`，`device_id` 留 `NULL`。

### 来源 IP 与严格 TOML `trusted_proxy_cidrs`

- 新增顶层严格 TOML 字段 `trusted_proxy_cidrs`（默认 `[]`，`AppConfig` `deny_unknown_fields` 继续拒绝未知键）：每个元素必须是合法 CIDR 字符串（IPv4 前缀 `0..=32`，IPv6 前缀 `0..=128`，如 `"127.0.0.1/32"`、`"10.0.0.0/8"`、`"2001:db8::/32"`）。裸 IP（无 `/`）、前缀越界、`+`/负数/前导零前缀、内嵌或首尾空白、非字符串元素、非数组值一律拒绝启动。
- 默认（省略或 `[]`）为直连模式：只信任 TCP socket 对端地址（`ConnectInfo<SocketAddr>`，主入口始终 `into_make_service_with_connect_info::<SocketAddr>()`），完全忽略 `X-Forwarded-For`，客户端伪造 XFF 不影响任何限流或审计来源 IP。
- 配置非空后：仅当直连对端 IP 落在任一可信 CIDR 内才解析 `X-Forwarded-For`（多个同名 header 按顺序以 `", "` 合并）；任一 token 为空或不是合法 IP（含非 UTF-8 header）则失败关闭回退直连对端 IP，绝不采用客户端可控的左端伪造值；否则从右向左跳过可信代理链，取第一个非可信地址（代理自身直接透传未追加链时也兼容单 IP）。IPv4-mapped IPv6 地址（如 `::ffff:127.0.0.1`）统一规范化为 IPv4。
- 同一 `SourceIpResolver` + `ClientIp` extractor 同时供**全部限流**（Mobile 登录 `ip+email` 限流，以及邀请 `validate:<ip>` / `email:<ip>` / `confirm:<ip>` / `activate:<ip>` 限流）与**全部 HTTP 审计 `sourceIp` 及 `admin_sessions.source_ip`** 使用，保证限流计数来源与审计留痕来源一致。Connector WS 握手审计（`pair.*`、`pair.grants.update`）与 `attachment.fetch`/`ready` 不写 `sourceIp`。

验证证据：真实 PostgreSQL 18 集成测试 `crates/infrastructure/tests/domain_audit.rs`（8 个测试函数：认证成功/失败/refresh/logout、session create/prompt/model/queue/cancel 成功失败与幂等冲突、撤权/grants 更新/撤权后 forbidden 留痕、pairing 与 bootstrap `/v1/sessions*` 审计、interaction decision、附件全生命周期与语音审计、action/deviceId 过滤与空过滤兼容、密码/token/配对码/音频/转写/正文秘密排除、审计表触发器注入写失败时登录/cancel 业务结果不受影响且恢复后审计恢复、直连默认拒绝 XFF 伪造与可信代理下限流和审计及 `admin_sessions.source_ip` 同源）。

邀请管理、校验、邮件验证、确认与激活均已实现；尚未实现实时交互推送。

## 邀请管理垂直切片

显式 Rust API 模式现提供邀请生命周期第一切片（`crates/app/src/invitation.rs`、`crates/infrastructure/src/invitation.rs`、`crates/adapter/src/invitation.rs`、`crates/protocol/src/invitation.rs`）：

- `GET /v1/admin/invitations` 与 `POST /v1/admin/invitations`：复用 Admin `authenticate_read`（owner/admin/auditor）与 `authenticate_write`（owner/admin），接受配置后的 Bootstrap Bearer（映射 synthetic owner，`createdBy`/`revokedBy` 记为 `"bootstrap"`；session 用户记其用户 ID）。
- `POST /v1/admin/invitations/{invitationId}/revoke`：`invitationId` 非空、`<=128` 字节且不含 NUL/CR/LF；不存在返回 `404 not_found`（`"invitation not found"`），已使用/已过期/已吊销返回 `409 invitation_used|invitation_expired|invitation_revoked`。吊销在 PG 行锁事务内完成，忽略请求体。
- `POST /v1/invitations/validate`：公开无认证，只校验不消费邀请。规范化（trim、大写、去 `-`、`DSHC-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX` 且字符集 `A-Z2-7`）在限流之前完成；按来源 IP（`validate:<ip>`）限流，60s 窗口内 5 次存储层失败触发 300s 封禁（`429 rate_limited`），最多 4096 个条目淘汰最久未见项，成功校验清除该来源计数，封禁中失败不再增加计数。格式错误返回 `400 invalid_request`（`"a complete invitation code is required"`），未知码返回 `400 invitation_invalid`，生命周期状态返回对应 `409`。
- 邀请码为 `DSHC-` 加 6 组 4 位 base32（15 随机字节），明文只在创建 201 响应返回一次，数据库只存规范化码的 SHA-256 hex `code_hash` 和末 4 位 `code_suffix`。`expiresInHours` 省略/0/null 默认 168h、范围 1..=720；`internalNote` 先在原始值上检查 `<=256` Unicode 字符且不含 NUL/CR/LF，再 trim 后入库。列表按 `created_at DESC` 最多 200 条，`internalNote`/`redeemedAt`/`redeemedBy`/`revokedBy`/`revokedAt` 按 v1 可选字段规则在缺省/空值时省略，`redeemedBy` 仅在关联用户仍存在时投影 `{id,email,displayName}`；所有管理响应不含 `codeHash` 或明文 code。
- 请求体严格解码：拒绝未知字段与非对象（顶层 `null` 按空对象零值处理），区分多余 JSON 值（`"request body must contain one JSON value"`）与非法尾随数据（`"invalid trailing JSON data"`），64 KiB 超限返回 `413 payload_too_large`。Admin create/revoke 成功写入 `admin.invitation.create`/`admin.invitation.revoke` 审计（`actor` 为 `bootstrap` 或 `user:<id>`，`details` 仅含 `invitationId`），不记录明文、hash 或内部失败请求。
- `/v1/invitations/email-verifications`、`.../{verificationId}/confirm` 与 `/v1/invitations/activate` 分别见下方「邀请邮件验证与确认」「邀请激活」小节。Admin 鉴权错误区分 session 无效与具体角色权限文案。

真实 PG18 集成测试在 `crates/infrastructure/tests/invitations.rs`（6 个测试函数：Admin RBAC/严格 JSON/createdBy/审计、列表 200 条上限/排序/可选字段省略与 redeemedBy 投影、revoke 冲突/404/非法 ID/并发、validate 规范化与精确状态码、来源 IP 限流与成功清零），输入校验与规范化单元测试另见 `crates/app/src/invitation.rs`。

## 邀请邮件验证与确认

显式 Rust API 模式提供两个公开无认证接口（`POST /v1/invitations/email-verifications` 与 `POST /v1/invitations/email-verifications/{verificationId}/confirm`）：

- 严格 JSON（拒绝未知字段、多余值/非法尾随、>64 KiB `413 payload_too_large`），confirm 先解码 JSON 再校验 `verificationId` 与 6 位数字 code。邮箱统一规范化（trim + lowercase）并校验邮箱格式（`<=254` 字节、单个 `@` 位置合法、无空白/NUL、域名含点且首尾非点）；`verificationId` 非空、`<=128` 字节、无 NUL/CR/LF。
- `verificationId` 为确定性 HMAC：`"ivf_" + hex(HMAC-SHA256(bootstrap_token, "invitation-verification-id-v1\x00" + invitationId + "\x00" + normalizedEmail))`，同一 `(invitationId, email)` 重发固定不变；`code_hash` 为 `hex(HMAC-SHA256(bootstrap_token, "invitation-email-v1\x00" + verificationId + "\x00" + code))`。6 位验证码使用拒绝采样均匀生成（`000000..999999`），明文不持久化。
- 发码顺序：consume 限流（key `email:<ip>` 与 `email-address:<email>` 短路与，60s 窗口/5 次预算/300s 封禁/4096 有界，成功也计数、失败同样消耗预算）→ 邀请状态检查（不存在 `400 invitation_invalid`，已用/过期/已吊销对应 `409`）→ sender 未配置（disabled）返回 `503 invitation_email_unavailable`（不写 verification 行、不写审计）→ PG 事务内再次按 `invitation → verification` 锁顺序加行锁复核状态与已注册邮箱（`409 conflict` `"email is already registered"`），60s DB 冷却（`<60s` 拒绝，恰好 60s 可重发）返回 `429 rate_limited`（`"too many verification attempts; try again later"`）→ 提交 upsert（新行 `failed_attempts=0`、token/request 字段为 NULL；重发重置 `failed_attempts=0`、清空 `activation_token_hash`/`activation_expires_at`/`verified_at`/`consumed_at`/`activation_request_id` 并置空字符串到 `activation_request_hash`/`activated_user_id`）→ 提交后才发送邮件。
- SMTP 发送失败返回 `503 invitation_email_failed`（`"could not deliver verification email; try again"`，`retryable=true`），此时 DB upsert **已提交**，立即重试会命中 60s DB 冷却；成功返回 `201 {verificationId, email, expiresAt(code 过期时间), resendAfterSeconds: 60}`。发码结果写审计 `invitation.email.send`（`actor="anonymous"`，成功 `result=success`/`error_code` NULL，失败 `result=error`/`error_code=invitation_email_failed`，`details` 仅含 `invitationId`），不记录明文码或密码。
- confirm 使用独立 `confirm:<ip>` 限流（`allow`/`failure`/`success`：失败含未找到/锁定/过期/错码都计数，成功清零 IP 计数；格式错误不计数）。事务内 `invitation → verification` 加锁顺序后检查顺序严格为：邀请状态（redeemed/revoked/expired → 409）→ `consumed_at`（`409 invitation_used`）→ `failed_attempts >= 5`（`429 email_verification_attempts_exceeded` `"too many verification attempts; request a new code"`）→ code 过期（`409 email_verification_expired` `"email verification code has expired"`）→ code 比对。错码递增 `failed_attempts` **单独提交事务**后返回 `400 email_verification_invalid`（不存在的 `verificationId` 返回同一错误文案与状态），重发/成功确认清零计数。
- confirm 成功返回 `200 {invitationId, email, activationToken, expiresAt(activation token 过期时间)}`，`activationToken` 为 `"iva_"` + 32 随机字节 base64url，每次 confirm 成功都轮换新 token，DB 只存 SHA-256 hex `activation_token_hash` 并写 `activation_expires_at`、`verified_at`、`failed_attempts=0`。
- `InvitationEmailSender` port 在 `app`，SMTP 实现在 `crates/infrastructure/src/invitation_email.rs`：窄自研异步 SMTP 客户端（基于 `tokio-rustls` + `rustls` ring provider，`default-features=false`，无 lettre、无 OpenSSL/aws-lc 依赖，`cargo tree` 不含 `openssl`/`native-tls`），支持 `starttls`/`implicit`/`off` 与 TLS≥1.2（webpki 根证书校验主机名/证书链），`starttls` 强制不降级（服务器未广播 STARTTLS 或返回非 220 直接失败、不发 MAIL FROM、不发送明文凭据），非 localhost 非 TLS 拒绝发送明文凭据，支持 `AUTH PLAIN`、超时总预算、连接取消清理 socket，固定中文 MIME（Subject RFC 2047 Q-encoding、正文 quoted-printable 76 列软换行、CRLF 与 dot-stuffing 符合 SMTP 规范）。SMTP `password` 使用 `SecretString`，自定义 `Debug` 不输出凭据，错误不含密码或验证码。

严格 TOML 配置（`AppConfig` `deny_unknown_fields` + 数值字段拒绝字符串 coercion）：

```toml
invitation_email_mode = "disabled"        # disabled（默认）或 smtp；custom 不被 TOML 接受
invitation_code_ttl_seconds = 900         # 默认 900（15m），必须 > 0
invitation_activation_ttl_seconds = 900   # 默认 900（15m），必须 > 0
invitation_smtp_address = "smtp.example.com:587" # smtp 模式必填合法 host:port（1..65535）
invitation_smtp_username = "user"         # 可选，必须与 password 成对配置
invitation_smtp_password = "secret"       # SecretString 保存
invitation_smtp_from = "invitations@example.com" # smtp 模式必填合法 bare mailbox
invitation_smtp_tls = "starttls"          # 默认 starttls，可选 starttls/implicit/off
invitation_smtp_timeout_ms = 15000        # 默认 15000（15s），必须 > 0
```

测试：app 内存 fake store/sender 与 HMAC 向量单元测试（`crates/app/src/invitation.rs`）；`crates/infrastructure/tests/invitation_smtp.rs` 假 SMTP 交互测试（3 个测试函数：off/starttls/implicit 投递与 MIME、STARTTLS 不降级与不可信证书拒绝、MAIL/RCPT/DATA/AUTH 命令失败与超时及注入边界）；`crates/infrastructure/tests/invitation_email.rs` 真实 PG18 集成测试（5 个测试函数：disabled 优先级与 consume 限流、fake sender 发码/重发/审计、confirm 状态顺序/错码独立提交/5 次锁定/轮换/IP 限流、真实 `SmtpInvitationEmailSender` 失败 503 提交 DB 触发冷却与错误审计、off 与 starttls 真实 SMTP 端到端发码→confirm）。激活接口见下节。

## 邀请激活

`POST /v1/invitations/activate` 已在显式 Rust API 模式挂接（公开无认证，忽略 Authorization 头；响应带 `Cache-Control: no-store` 与 `Content-Type: application/json; charset=utf-8`）：

- **严格输入**：仅接受 7 个字段（`requestId`、`verificationId`、`activationToken`、`displayName`、`password`、`acceptedTerms`、`acceptedPrivacy`），拒绝未知字段（含 `role`/`invitationId`/`email` 等越权字段）与非对象/尾随多值/非法尾随及 >64 KiB `413 payload_too_large`；顶层 `null` 或缺省/null 字段按零值进入字段校验。`displayName` 先 `trim` 后要求 1..=128 Unicode 字符且无 NUL/CR/LF，`password` 按 UTF-8 **字节**长度 8..=72，`requestId`/`verificationId`/`activationToken` 按 `validID`（非空、`<=128` 字节、无 NUL/CR/LF），`acceptedTerms` 与 `acceptedPrivacy` 必须为 `true`；违反时统一 `400 invalid_request`（`"requestId, verificationId, activationToken, displayName, an 8-72 byte password, and accepted terms/privacy are required"`），不计限流、不写审计。
- **限流**：`activate:<sourceIP>` 使用共享进程内有界 limiter（60s 窗口、5 次失败预算、300s 封禁、4096 条目上限）的 `allow/failure/success`：仅 `InvitationStore::activate` 返回错误时增加失败计数并返回对应原错误（第 5 次仍是原错误，第 6 次才 429），封禁返回 `429 rate_limited` `"too many activation attempts; try again later"`（`retryable=false`）；bcrypt 哈希失败或 session 生成/持久化失败不增加失败计数；首次或回放 session 创建成功调用 `success` 清零该来源失败计数。
- **`requestHash` 与持久幂等**：`requestHash` = `hex(HMAC-SHA256(bootstrap_token, "invitation-activation-v1\x00" + verificationId + "\x00" + activationToken + "\x00" + trimmedDisplayName + "\x00" + password))`（**不含 `requestId`**，displayName 为 trim 后值，password 为原始值），独立 HMAC 期望向量与回放语义见 `crates/app/src/invitation.rs` 单元测试 `activation_hmac_golden_and_full_replay_semantics`。幂等状态直接持久化在 `invitation_verifications` 的 `activation_request_id`、`activation_request_hash`、`activated_user_id`、`consumed_at` 上（**不改 migration、不使用通用 `IdempotencyStore`**）。首次成功返回 `201`，同 `verificationId` + 同 `requestId` + 同输入回放返回 `200`；同 verification 下不同 `requestId` 或不同输入 hash 返回 `409 invitation_activation_conflict`（`"requestId was already used with different activation input"`）；不同 verification 可复用同一 `requestId` 字符串（无全局唯一约束）。
- **事务与精确检查顺序**：PG 事务按 `invitation(FOR UPDATE) → verification(FOR UPDATE)` 加锁（verification 不可见 → `400 email_verification_invalid`，父 invitation 不存在 → `400 invitation_invalid`），随后顺序：①`activation_token_hash` 非空且匹配 → ②`activation_expires_at` 非空且 `now < expires`（首次与回放都先验 token 未过期）→ ③若 `activation_request_id` 已存在进入回放分支：比对 `requestId`、`requestHash` 与 `activated_user_id` 非空（不符则 `409 invitation_activation_conflict`），加载 `activated_user_id` 用户（不存在 `409 invitation_activation_invalid`、非 `active` `403 forbidden` `"account is disabled"`）→ 提交只读事务返回 `replay=true`；否则走首次分支：④`consumed_at IS NULL` 且 `verified_at IS NOT NULL`（否则 `409 invitation_activation_invalid`）→ ⑤邀请状态（redeemed/revoked/expired 对应 `409 invitation_used/invitation_revoked/invitation_expired`）→ ⑥邮箱未被占用（`users` 预查与 INSERT 唯一约束 `is_unique_violation` 都映射 `409 conflict` `"email is already registered"`，**整笔数据库事务回滚（ROLLBACK），不消费邀请也不写幂等字段**）→ ⑦同一事务内 INSERT 固定 `role='member'`、`status='active'` 的新用户（bcrypt cost 10 哈希在事务外 `spawn_blocking` 预计算）+ 更新邀请 `redeemed_at`/`redeemed_by_user_id` + 写 verification 的 `consumed_at`/`activation_request_id`/`activation_request_hash`/`activated_user_id` 后提交。并发首激在同一 `invitation→verification` 行锁上串行，后到者在锁内重读到已写入的幂等字段后进入回放分支：同参并发只建 **1 个用户**，各自返回新 session（首请求 201、其余 200）。
- **事务外 session 与回放保护**：`store.activate` 提交后事务外生成 `adm_` token 与 `ses_` id，向 `admin_sessions` 写 `token_hash`（SHA-256 hex）、`source_ip`、`user_agent` 并更新 `users.last_login_at`（12h 默认 session TTL，与 `AdminSettings` 一致），首次与回放都各自创建新 session；新 session 可被现有 `AdminService::authenticate` 和 `/v1/admin/auth/me` 直接验证。回放时 session 创建在同一用户行锁内重新检查 `status='active'` 并用 `bcrypt::verify` 校验当前 `password_hash` 仍与请求密码匹配：密码已改 → `409 invitation_activation_invalid`（`"activation token is invalid or expired"`）；用户 disabled/缺失 → `403 forbidden`（`"account is disabled"`）；其他 session 写入失败 → `500 internal_error`（`"could not persist session"`，`retryable=true`）。这些 session 阶段失败**不计限流失败、不写审计**；若首次激活已提交而 session 失败，之后用完全相同输入重试会走回放分支并返回 `200`（恢复成功），且不会重复建用户。成功响应为 `{token, expiresAt, user}`：`user` 是 `store.activate` 返回的用户投影（`id/email/displayName/role/status/lastLoginAt(omitempty)/createdAt/updatedAt`，`PasswordHash` 永不出现；首次 201 因加载时 `last_login_at` 尚未更新通常省略 `lastLoginAt`，正常回放加载到已更新值则包含，恢复回放视 DB 原值而定），`expiresAt` 为本次 session 过期时间。
- **审计与脱敏**：仅在 `store.activate` 失败时写错误审计（`action="invitation.activate"`、`actor="anonymous"`、`result="error"`、`request_id=<请求 requestId>`、`error_code=<协议错误码>`、`source_ip`、`details` 为 NULL）；首次、回放或故障恢复成功（session 创建完成）后写成功审计（`actor="user:<id>"`、`result="success"`、`request_id` 相同、`error_code`/`details` 为 NULL）。审计和 DB 均只保存哈希/标识，不含明文 password、`activationToken`、`adm_` session token 或 6 位邮件验证码。

真实 PG18 HTTP/Store/并发测试在 `crates/infrastructure/tests/invitation_activate.rs`（7 个测试函数：全流程 `201→200` 与 `AdminService` 验证/登录、七字段/Unicode 字符数/字节/413 严格边界、冲突与跨 verification 复用 requestId、token/expiry/状态顺序与不消费语义、并发首激 1×201+7×200 单用户与并发回放全 200、密码改/禁用/PG 触发器 session 故障后同参回放恢复、`activate:<ip>` 限流与成功清零）。

## 验收报告

最新实施待办、逐项验证证据与未完成加固项以 [TODO.md](TODO.md) 为准。[Rust Server 验收报告](../docs/24-rust-acceptance-report.md) 为 **2026-12-23 历史快照**，保留当日测试数字与失败位置，不回填新数字，也不代表当前测试套件构成。

当前可执行的验证入口（本次文档更新未运行，执行结果以实际运行输出为准）：

- `make check-server-rs`：格式、Clippy、PG-only 依赖检查与 workspace 测试；配置 `DSH_CONNECT_REQUIRE_PG=1` 与 `DSH_CONNECT_TEST_DATABASE_URL` 后强制运行 PostgreSQL 18 集成测试。
- `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 下的 `durable_recovery` 与 `cli_server`：真实 Server 二进制进程恢复与真实 CLI↔Server 进程 E2E（完整命令见上文「测试分层、强制门禁与跨组件 E2E」与 [CLI.md](CLI.md)）。
- `make test-e2e`：Rust Server 二进制（临时 TOML `--config` 启动）+ PostgreSQL 18 + 真实 Connector 协议代码与可控 Host 仿真；该门禁已接入 CI（`.github/workflows/ci.yml` 的 `Rust Cross-component E2E` job）。

真实 DSH Agent 全链路、真机/鸿蒙、公网 HTTPS/WSS 与长稳验收仍未完成，见 [TODO.md](TODO.md)「生产运行加固与验收」。

## 后续顺序

已建立共享 golden `protocol/fixtures/v1/server_compat.json`，由 Rust 测试（`crates/app/src/idempotency.rs`、`crates/app/src/prompt/tests.rs`、`crates/protocol/src/interaction.rs` 等）验证 requestHash、Mobile wire requestId 与 canonical JSON 编码。`DurableMethod` 固定当前七类持久幂等方法（`crates/domain/src/command.rs`）；新增持久参数形状前先扩展该 fixture 与对应测试。

跨组件 E2E（`make test-e2e`）默认构建并使用 `server-rs/target/debug/dsh-connect-server`，也可通过 `DSH_CONNECT_E2E_SERVER_BINARY` 指定预编译 Server 二进制。`connector/dsh-plugin/test/server-e2e.ts` 以临时 TOML 通过 `--config` 启动 Server，使用 PostgreSQL 18（默认临时 Docker PG 18 容器或 `DSH_CONNECT_E2E_DATABASE_URL` 指定库）与可控 Host 执行线上现役 v1 接口断言；该脚本只断言现役接口，5 个退役旧 Expert 接口不在覆盖范围内。CI 的 `Rust Cross-component E2E` job 在 PostgreSQL 18 service 上运行该 E2E；Host 仿真不等于真实 DSH Agent 验收。分项实施状态见 [TODO.md](TODO.md)。

上线与生产运行前剩余边界（详见 [TODO.md](TODO.md)「生产运行加固与验收」）：

- Nginx 反代已完成本地 `nginx -t`、自签 CA 的 HTTPS health 与 WSS echo；真实公网域名、受信 CA、ACME 续期和长稳仍需验收。原生 Rust TLS listener 不是当前选择的终止路径。
- 现存冒烟脚本：`scripts/ci/compose-smoke.sh`（在隔离临时目录中用 `docker-compose.yml` 构建 Server/Admin/Worker 镜像并验证健康、Admin 代理、Worker 内部网络/token 与优雅停机）与 `scripts/ci/docker-smoke.sh`（容器镜像运行冒烟）。历史本机运行结果不代表后续每次提交结果；GitHub Actions 云端运行状态以实际 workflow run 为准。`durable_recovery` 与 `cli_server` 真实进程测试的 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 强制门尚未接入 `ci.yml`。
- 真实 DSH Host/Agent（含所需挂载服务与模型凭据）、真实 Mobile/鸿蒙、公网 HTTPS/WSS、长稳与故障演练尚未完成；完成这些验收前，不宣称生产长稳可用或端到端 exactly-once。

根 `Dockerfile` 默认主镜像与 `preview-worker` 目标以及 `release-server.yml` 发布的 `lxyapp/dsh-connect`、`lxyapp/dsh-connect-preview-worker` 镜像均为 Rust 产物（`server-rs/Dockerfile` 另提供 `0.4.2-dev.1` 开发镜像构建方式）。业务配置统一通过挂载的 TOML（`/app/config.toml`）提供，Admin 静态站点由 `apps/admin/Dockerfile` 或 Compose 的 `admin` 服务部署。

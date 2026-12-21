# DSH Connect Rust Server（初始化阶段）

`server-rs/` 是 v0.4 分支中与现有 Go Server 并行开发的 Rust workspace。当前只提供工程边界、配置校验、进程健康检查、后台任务所有权、优雅退出和 CLI 入口；**不实现 v1 业务接口，不连接数据库，不执行迁移，也不能替代 Go Server**。

Rust Server 的数据库目标仅为 **PostgreSQL 18**。不引入 SQLite/MySQL/Any dialect，也不维护数据库方言抽象。现有 Go Server 的 PostgreSQL/SQLite 行为不受此约束影响。

## COLA 与 Rust 的融合

借鉴 COLA 的用例编排、领域与技术细节分离、依赖倒置，但不复制 Java/Spring 的注解、Extension/BizScenario、通用 Repository/Mapper、事件总线或逐实体 DTO 仪式。

| Crate | COLA 职责 | Rust 落地方式与边界 |
|---|---|---|
| `crates/protocol` | 外部契约 | 版本化 wire DTO；事实源仍是根目录 `protocol/openapi.yaml`、AsyncAPI 和 JSON Schema |
| `crates/domain` | Domain | 纯 Rust 值对象、枚举和状态规则；不依赖 Axum、Tokio、SQLx、Tracing |
| `crates/app` | Application | 按业务能力组织 command/query 用例和所需 ports；不处理 HTTP/SQL |
| `crates/adapter` | Adapter | Axum handler/router、DTO 转换和未来的 WSS 接入；不直接访问 Store |
| `crates/infrastructure` | Infrastructure | 配置、日志、任务监督，以及未来 PostgreSQL、文件和 SMTP 适配器 |
| `crates/server` | Start | 唯一 Server composition root；组装配置、用例、适配器和退出流程 |
| `crates/cli` | 独立管理入口 | 面向 AI 与运维人员的 `dsh-connect` CLI；只调用版本化 Server API |

依赖方向：

```text
server ──→ adapter ──→ app ──→ domain
  │           │
  │           └──────→ protocol
  └──────→ infrastructure ──→ app/domain（实现 ports，不反向依赖 adapter）

cli ──→ 未来的版本化 API client ──→ protocol
```

只有 `server` 可以跨层组装具体实现。`app` 按真实用例定义自己需要的 port，不预先建立通用 `Repository<T>`。转换优先使用 `From/TryFrom`，CQRS 只体现为有类型的 command/query 用例，不引入 bus。

当前 workspace 使用 crate 强制长期边界，但不要求为每个实体继续拆 crate。新层、trait 或抽象必须对应已经出现的耦合、替换或测试需求。

## 当前能力

- `GET /healthz` 返回 `{"status":"ok"}`，只表示进程存活，不表示 PostgreSQL readiness。
- `AppConfig` 要求非空 `DSH_CONNECT_BOOTSTRAP_TOKEN` 和 PostgreSQL URL；SQLite URL 明确拒绝。
- `SecretString` 与自定义 `Debug` 避免配置日志泄露 Token、数据库 URL 和凭据。
- `TaskSupervisor` 使用 `CancellationToken + TaskTracker` 区分后台任务与单个 HTTP 请求生命周期。
- SIGINT/SIGTERM 触发 Axum 优雅退出，随后取消并等待受监督后台任务。
- `dsh-connect --help` 提供 CLI 入口；业务子命令、网络请求和凭据读取尚未实现。

## 本地检查与运行

工具链固定在 `rust-toolchain.toml`。在仓库根目录执行：

```sh
make check-server-rs   # rustfmt --check + clippy -D warnings + workspace tests
make run-server-rs     # 仅启动初始化骨架
```

也可以直接运行：

```sh
cd server-rs
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
cargo run -p dsh-connect-cli -- --help
```

启动健康检查骨架：

```sh
cd server-rs
DSH_CONNECT_BOOTSTRAP_TOKEN='local-development-only' \
DSH_CONNECT_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/dsh_connect?sslmode=disable' \
DSH_CONNECT_LISTEN_ADDR='127.0.0.1:8788' \
cargo run -p dsh-connect-server

curl --fail http://127.0.0.1:8788/healthz
```

当前不会使用上述数据库 URL 建立连接。不要在 Go Server 已占用 8787 时以同一地址并行启动。

## CLI 后续设计约束

CLI 的目标是让 DeepSeek Harness 等 AI Agent 能安全地管理 DSH Connect，而不是新增一条绕过 Server 的管理通道。

- 所有能力通过 Server 的版本化 API 和既有权限模型执行；CLI 不直连 PostgreSQL，不读 DSH 文件，不调用任意 Shell。
- 默认提供稳定 JSON 输出、结构化错误和退出码；人类可读表格只是展示层，不作为 Agent 解析契约。
- 明确区分只读与写命令。高风险写操作需要显式参数/确认，非交互模式失败关闭，不能隐式永久授权。
- Token 从环境或安全存储读取，不设计 `--token` 明文参数，不写入日志、shell history 或持久配置。
- 请求超时、重试和 `requestId` 语义由具体用例定义；结果不确定时不得生成新 ID 盲目重发。
- 首个业务子命令实现前，先定义 API client、机器输出 schema、错误码映射与测试矩阵。

## 后续顺序

1. 建立语言中立契约测试与 Go golden vectors。
2. 引入仅 PostgreSQL 的 SQLx 配置、显式版本化 migration 和旧库 fixture；禁用 SQLite/MySQL/Any。
3. 完成 prompt 幂等/取消故障验证，再迁 Connector/follow/撤权链路。
4. 同步设计 CLI 的只读管理闭环，再开放低风险写命令。

本阶段没有 Docker 镜像、生产发布、Go 替换或业务兼容承诺。

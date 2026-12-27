# Rust Server 资源监控与日志体系技术选型

- 文档状态：架构决策记录（ADR，已实施；验证结果见关联方案）
- 日期：2026-12-27
- 关联方案：[系统设置 Rust 版本与 Server 资源监控产品方案](25-admin-rust-runtime-metrics-design.md)
- 范围：`server-rs` 主 Server、Admin 当前进程指标、主 Server 日志
- 非目标：preview-worker 日志改造、历史时序数据库、日志平台、分布式追踪、自动告警与进程控制

## 0. 决策摘要

| 领域 | P0 决策 | 不选择 |
|---|---|---|
| 进程采集 | `sysinfo = "=0.34.2"`，只读当前 PID | 手写 libc/mach FFI、Shell、Docker API、直接读宿主机 `/proc` |
| 采样调度 | 现有 Tokio `interval + CancellationToken + Instant`，5 秒周期，`MissedTickBehavior::Skip` | 每请求临时采样、独立调度框架 |
| 快照分发 | `tokio::sync::watch<SamplerState>`，仅保留容量 1 的最新状态 | 无界历史队列、请求内等待采样、跨 `.await` 持普通锁 |
| Wire/API | 既有 Axum + serde + OpenAPI v1，新增 Rust 专属只读扩展 | 修改 settings 12 字段、修改 healthz/readyz body |
| 前端 | 既有 Ant Design 指标卡与 Tooltip | ECharts、自研趋势图、前端长期存储 |
| 日志门面与订阅器 | 保留 `tracing 0.1 + tracing-subscriber 0.3` | 并行引入 `log/env_logger/slog` |
| 日志输出 | stdout；默认 text 兼容现状，生产显式 JSON；UTC RFC3339 时间 | 容器内日志文件、P0 直连 Loki/ELK |
| 日志过滤 | 保留 `RUST_LOG`，缺省 `info,sqlx::query=warn`，非空非法值拒绝启动 | 再增加一套冲突的 `LOG_LEVEL`/TOML level |
| 关联与字段 | 路由模板、内部 `http_request_id`、状态/耗时白名单 | query、Header、body、原始 WSS 帧、会话正文 |
| 长期指标/追踪 | P1 再评估 Prometheus/OpenTelemetry | P0 为了“可观测性”同时上线完整平台 |

核心判断：**主 Server 已经有 tracing 日志门面与文本订阅器，不需要“重新引入日志框架”；需要把现有输出升级为可解析、可关联、可治理的结构化日志。**

## 1. 当前事实与缺口

### 1.1 决策时已有基础（实施前基线）

- `server-rs/Cargo.toml` 已声明 `tracing = "0.1"`、`tracing-subscriber = { version = "0.3", features = ["env-filter", "fmt"] }`。
- `crates/infrastructure/src/telemetry.rs` 已通过 `EnvFilter` 读取 `RUST_LOG`，缺省 `info`，并初始化文本 `fmt` 输出；初始化失败会中止启动。
- `crates/adapter/src/http.rs::log_requests` 已记录 method、不含 query 的原始 path、HTTP/WS 类型、status、class 和 duration。
- 现有测试已验证 query、Authorization 和 body 中的秘密不进入请求日志。
- `main.rs` 在读取 TOML 后、绑定端口前初始化日志，因此可以让日志格式复用严格 TOML 配置，无需调整启动顺序。
- Server 与 preview-worker 各自独立初始化 tracing；preview-worker 不依赖 Server 的 infrastructure，符合现有隔离边界。

### 1.2 决策时缺口（实施前基线，已按第 4 节落地）

1. 输出是非结构化文本，不便按状态码、路由和耗时稳定查询。
2. `with_target(false)` 丢失事件来源；生产排障不易区分模块。
3. 原始 path 虽不含 query，仍可能带 session/device 等资源 ID，并造成高基数；应改为 Axum `MatchedPath` 路由模板。
4. 没有 HTTP 请求级关联 ID，访问事件与同请求内部日志难以串联。
5. 健康探活与普通请求同写 INFO，可能产生大量低价值日志。
6. 资源采样若只保存最后成功快照，会让采样器失败后仍显示正常；日志和接口必须共享同一采样健康状态。
7. 没有日志级别、字段白名单、输出阻塞和关停冲刷的明确规则。

## 2. 架构目标与约束

### 2.1 质量目标

- **真实**：CPU/RSS 来自当前进程，未知显示未知，采样失败不伪报正常。
- **低耦合**：COLA crate 方向不变；domain 不知道日志、HTTP 或 sysinfo。
- **低开销**：HTTP 读取缓存快照；只保留最新状态，不保存历史。
- **安全**：任何级别都不记录 Token、数据库 URL、请求/响应正文、会话正文、原始 WSS 帧和本地路径。
- **可关停**：采样任务纳入 `ApiRuntime` 与现有 45 秒总关停预算；P0 不增加无法有界关停的日志线程。
- **可降级与格式切换**：新增 API 为增量能力；未提供该端点的旧版本后端只缺少资源卡片，日志格式可通过 TOML `log_format = "text"` 切回人类可读文本。

### 2.2 关键约束

- 工作区 crate 禁止自身 unsafe，优先选择提供安全 API 的依赖。
- infrastructure 不依赖 protocol/adapter 的生产代码；采样器返回 app 快照，不返回 wire DTO。
- 主 Server 使用严格 TOML；`RUST_LOG` 是已存在的过滤器入口，保留但不扩张环境变量配置面。
- 容器运行用户为非 root，rootfs 可能只读；日志必须写 stdout，不能假定本地目录可写。
- 审计日志是 PostgreSQL 中的业务事实，访问/运行日志是运维信息；二者不能互相替代。

## 3. 资源监控技术选型

### 3.1 采集库比较

| 方案 | 收益 | 代价/风险 | 结论 |
|---|---|---|---|
| `sysinfo =0.34.2` | 安全 API；支持 Linux/musl、macOS；统一进程 CPU/RSS/线程语义 | 新增依赖；CPU 需多次刷新；不同版本单位/API 必须锁定 | **采用** |
| Linux `procfs` | Linux 表达直接 | macOS 需另实现；仍需解决时钟与安全解析 | 不采用，避免双平台分支 |
| 手写 `/proc` + libc/mach | 无新增高层依赖 | unsafe、平台分叉、CLK_TCK/格式解析容易出错 | 禁止作为主方案 |
| Shell `ps/top` | 原型简单 | 生产镜像无工具、进程注入/解析/超时成本 | 禁止 |
| Docker API/cgroup 直接读取 | 容器 quota 更准确 | 需要额外挂载/权限和部署耦合 | 留到 P1 专项 |

`sysinfo` 的版本必须精确锁定。升级时重新核对 `MINIMUM_CPU_UPDATE_INTERVAL`、CPU refresh 序列、`Process::memory()` 字节单位和线程 API，不能只更新 `Cargo.lock`。

### 3.2 CPU 与内存最终口径

```text
logicalCpuCount = system.cpus().len()  // 必须 > 0
cpuUsagePercent = clamp(Process::cpu_usage() / logicalCpuCount, 0, 100)
```

- `Process::cpu_usage()` 与其分母必须来自同一个长生命周期 `System`；不得把 `available_parallelism()` 混入该公式。
- 启动时初始化 CPU 列表并建立系统 CPU/当前 PID 基线；每 5 秒同时刷新所需系统 CPU 基线和当前 PID。
- 第一次仅形成基线，返回 `warming_up + cpuUsagePercent=null`。
- `sampleWindowMs` 用 `Instant` 测量样本完成点差值；非有限值或零分母视为采样失败。
- 分母不是 cgroup quota。容器被限制到更少 CPU 时，页面百分比可能无法达到 100%，P1 再引入准确 quota 口径。
- RSS 只返回字节绝对值；VSZ、Swap、宿主机总内存和未经验证的限额百分比不进入 P0。

### 3.3 快照与任务模型

```text
Tokio interval（5s, Skip）
  → ProcessMetricsSampler（持有 System）
  → watch<SamplerState>（容量 1）
  → app 窄读取 port
  → Axum handler（仅读当前状态）
  → protocol DTO / Admin
```

`SamplerState` 至少携带最近可用快照、服务端单调采样点、最新采样是否失败、任务是否终止/关停。最新失败、任务终止或最近成功快照超过 15 秒时，handler 返回 503 `metrics_unavailable`；只有 CPU 首次窗口未形成才返回 200 `warming_up`。

选择 watch 而非 `RwLock<System>` 的原因：handler 不接触采集器内部状态，不等待刷新，多管理员/多标签页不会改变采样频率，也不会在锁内跨 await。

### 3.4 模块与依赖

| Crate/模块 | 责任 |
|---|---|
| `server-rs/crates/app/src/process_metrics.rs` | `ProcessMetricsSnapshot`、窄读取 port、应用层可用性语义 |
| `server-rs/crates/infrastructure/src/process_metrics.rs` | `sysinfo` 采样器、连续 CPU 基线、`SamplerState`、单调时钟与健康状态 |
| `server-rs/crates/protocol/src/admin_system_metrics.rs` | camelCase wire DTO，仅序列化，不含 sysinfo 类型 |
| `server-rs/crates/adapter/src/admin_system_metrics.rs` | `authenticate_write`、app→protocol 映射、200/503、no-store |
| `server-rs/crates/server/src/main.rs` | 唯一组装；持有采样器并接入 `ApiRuntime`/`shutdown_components` |

不改 domain，不创建通用 Repository，不让 infrastructure 返回 protocol DTO。

## 4. 日志技术选型

### 4.1 为什么保留 tracing

| 方案 | 适配度 | 决策 |
|---|---|---|
| 现有 `tracing + tracing-subscriber` | 已在 app/adapter/infrastructure/server 使用；支持 span、EnvFilter、JSON；迁移最小 | **采用并扩展** |
| `log + env_logger` | 简单日志可用，但会丢失现有 span/结构化事件体系 | 不引入 |
| `slog` | 结构化能力强，但需要替换现有依赖和调用习惯 | 不引入 |
| 自研 JSON formatter | 可完全控制字段，但维护成本高 | 不采用，使用 tracing-subscriber 标准 JSON 形状 |

P0 将 workspace 的 tracing-subscriber features 扩展为 `env-filter + fmt + json`。使用该版本默认 `SystemTime` 即可输出 UTC RFC3339 时间，**不额外启用 `time`/`local-time`**；只有未来确需自定义 `UtcTime` 时才评估对应 feature。

JSON 配置固定为 `.json().flatten_event(true).with_target(true).with_current_span(true).with_span_list(false)`，保留 target、将事件字段平铺并仅携带当前 span，避免默认嵌套 `fields` 与完整 `span_list` 增加查询和体积成本。JSON 模式自身关闭 ANSI；使用标准 formatter，不自研 JSON 格式器。

### 4.2 输出与背压决策

**P0：同步 stdout + JSON。**

理由：

- 容器日志天然由 Docker/编排平台收集，兼容只读 rootfs，无需文件权限与轮转。
- 复用现有 fmt writer，不增加后台日志线程和额外关停预算。
- 当前已有逐请求日志，先结构化并控制探活噪音，再用真实负载判断输出瓶颈。

代价：慢 stdout 可能对请求线程形成背压；同步 writer 不提供“绝不阻塞”承诺。P0 必须通过低噪音策略与真实容器日志检查控制风险。

**P1 触发条件**：只有实测证明 stdout 竞争影响延迟或吞吐，才评估 `tracing-appender::non_blocking`。届时必须同时设计有界队列、明确的 lossy/阻塞策略、丢弃计数、`WorkerGuard` 持有与有界关停，不能只调用 non_blocking 就宣称可靠。

不选择容器内文件：它会引入可写卷、权限、轮转、磁盘耗尽和滞留秘密风险。不选择进程直连 Loki/ELK：网络故障会反向耦合业务进程，日志协议与重试也会扩大 P0。

### 4.3 配置决策

主 Server 严格 TOML 增加可选字段：

```toml
# 示例为生产/Compose 显式值；省略该字段时缺省 text 以兼容现有部署
log_format = "json"
```

- 仅允许小写 `json` / `text`，沿用 `deny_unknown_fields` 和严格反序列化；非法值拒绝启动。缺省 `text` 保持现状，`config.example.toml` 与 Compose 部署说明显式使用 `json`。
- `RUST_LOG` 继续只负责 target/level 过滤，缺省 `info,sqlx::query=warn`；不增加 `LOG_LEVEL`、TOML level 或 `RUST_LOG_FORMAT` 与其竞争。
- 未设置 `RUST_LOG` 时使用缺省过滤器；**非空但非法时启动 fail-fast**，不再把“未设置”和“配置错误”都静默回退为 info。错误使用安全概括，不回显原值。
- 配置结构使用安全类型；不得把完整 AppConfig 或其 Debug 输出写入日志。
- P0 只改主 Server；preview-worker 保持独立实现，不为了共享几十行初始化代码而让其反向依赖 Server infrastructure。未来确有统一需求时，再评估小型独立 telemetry crate。

主函数还需避免 `main() -> anyhow::Result` 在 subscriber 初始化后由 runtime 向 stderr 额外打印非 JSON 的 `Error: ...` Debug 链：采用内部 `run().await`、捕获后输出脱敏的结构化 ERROR 并返回失败 `ExitCode`。subscriber 初始化前的 TOML/参数错误只能走安全的启动 stderr，不得因此回显原始配置或秘密。

### 4.4 逻辑事件模型

HTTP access event 的白名单字段：

| 字段 | 来源/说明 |
|---|---|
| `timestamp` | subscriber 的 RFC3339 UTC 时间 |
| `level` / `target` | 级别与代码模块；target 恢复开启 |
| `event` | 固定 `http_request` |
| `http_request_id` | 本次 HTTP 请求的内部关联 ID |
| `method` | HTTP 方法 |
| `route` | Axum `MatchedPath` 模板；未匹配时为固定 `unmatched` |
| `kind` | `http` / `ws_upgrade` |
| `status` / `class` | 复用现有状态与分类 |
| `duration_ms` | 单调时钟实测耗时 |

示例为逻辑字段，不要求改变 tracing-subscriber 的标准 JSON 包装：

```json
{
  "event": "http_request",
  "http_request_id": "hreq_demo",
  "method": "GET",
  "route": "/v1/admin/system-metrics",
  "kind": "http",
  "status": 200,
  "class": "success",
  "duration_ms": 1.37
}
```

`http_request_id` 使用 adapter 已有 `getrandom` 生成 16 字节随机值并编码为小写 hex，不信任或原样记录客户端提供的 `X-Request-Id`。它通过 tracing span 串联同请求内的日志，并与 access event 一起输出；如向响应增加 `X-Request-Id`，仅返回新生成值，且不得改变 CORS/业务语义。

**该 ID 不是持久命令 `requestId`，不具备幂等含义，不进入数据库，不作为未来 Prometheus label。** 后台任务若脱离原 HTTP future，必须显式选择是否需要自己的关联上下文，不能假装继承请求生命周期。

### 4.5 日志级别与采样事件

| 级别 | 使用场景 |
|---|---|
| INFO | 启动、正常关停、普通 access、采样器恢复 |
| WARN | 可恢复的降级、采样失败状态迁移、审计写入失败 |
| ERROR | 阻止启动/服务运行的错误、信号处理异常 |
| DEBUG | `/healthz`、`/readyz` 等高频探活和既有连接细节；仍执行相同秘密白名单 |
| TRACE | 不记录任何正文、Header、Token、WSS 帧或 SQL 参数；不能借 TRACE 绕过边界 |

资源采样规则：

- 正常每 5 秒采样不写 INFO，避免日志随运行时间线性膨胀。
- 从正常到失败时写一次 WARN，字段仅含白名单 `failure_kind`、`consecutive_failures`；不把原始 OS 错误、路径或环境信息直接输出。
- 持续失败不逐周期重复写相同 WARN；状态恢复时写一条 INFO。
- 503 access event 由现有请求日志承载，不再为同一失败叠加多条重复错误。

### 4.6 中间件与路由模板

当前 `log_requests` 位于 `fallback_service(inner)` 外层，直接在那里读取 `MatchedPath` 会为 `None`，且 `next.run(request)` 后 request 已 move。P0 固定采用两段式：

1. 外层 `log_requests` 保持原位置，以最终 status/真实耗时结束日志；创建包含 `http_request_id`、method 和空 route 字段的 `info_span!`，用 `next.run(request).instrument(span)` 包裹调用。
2. 在内层 Router 设置好 `.fallback` / `.method_not_allowed_fallback` 之后、包进 `fallback_service` 之前增加轻量 layer。此时已完成路由匹配，读取 `MatchedPath`（无则 `unmatched`）并只 `span.record("route", ...)`，不修改响应。
3. `normalize_route_allow` 继续位于 MethodRouter 外侧，不改变 CORS 最外层、`serve_mux_clean`、严格授权和现有 404/405 body。

访问日志用 route 替代原始 path；现有 `path=/healthz` 测试迁移到 route。测试必须使用与 main 一致的层组合，不能用简化 Router 产生假阳性；增加带资源 ID 的 URI，断言只出现模板而不出现真实 ID。

访问日志的覆盖口径也必须明确：CORS OPTIONS 204、路径规范化前的 `*` 400/307 等在现有 log layer 前短路，慢头/431 只有连接 DEBUG；WS 101 的 duration 只覆盖握手，不覆盖整个 WS 会话。P0 保留这些边界，不宣称“所有字节/所有连接均有 INFO access log”；不得为补日志而记录 307 `Location`、完整 URI 或 Request Debug。

## 5. 故障语义与安全边界

| 故障 | 行为 |
|---|---|
| CPU 首次基线未完成 | 200 `warming_up`，CPU/sampleWindowMs 为 null，其他真实字段可用 |
| CPU 分母为 0、NaN/无穷 | 本轮采样失败，状态标失败；接口 503，不序列化异常数值 |
| 单次系统采样失败 | 最新状态标失败，接口 503；Admin 保留旧值并警告 |
| 采样任务 panic/退出/关停 | 接口 503，状态迁移 WARN；不得无限重放旧 200 |
| 日志初始化失败 | 按当前行为拒绝启动 |
| 非法 TOML log_format | 拒绝启动，不回退未知格式 |
| 非法 RUST_LOG | 非空非法值拒绝启动，错误不输出原配置值 |
| stdout 慢/写失败 | 不把日志写失败转换成业务错误响应；慢 stdout 仍可能形成背压，必须实测并据此决定是否进入非阻塞 P1，不承诺零丢失 |
| 未提供 system-metrics 的旧版本后端 | 指标请求返回 404 时新 Admin 显示不支持并停止自动轮询（health-only 模式同样无管理路由，沿用设置页错误边界） |

任何日志字段都采用白名单，而不是事后对整行做正则遮盖。SecretString 只能解决部分 Debug 风险，不能代替调用方审查。审计仍按现有规则持久化；运行日志不写审计正文，也不承担审计完整性保证。

## 6. 实施顺序、迁移与回滚

### 阶段 A：日志基线先行

1. 扩展 tracing-subscriber 的 `json` feature，增加缺省 text 的严格 `log_format`，生产显式 JSON。
2. 配置标准扁平 JSON、UTC 时间、target、探活级别与 `info,sqlx::query=warn` 缺省过滤。
3. 按两段式层序引入 MatchedPath 与 `http_request_id`，更新现有日志测试和秘密 canary；主函数错误改为结构化 ERROR + ExitCode。
4. 通过真实进程与 `docker logs` 验证正常启动后的运行日志逐行 JSON 可解析；初始化前的配置错误单独验证安全 stderr。
5. 同步 `server-rs/README.md` 的日志格式、字段、级别与配置说明；保留 Compose smoke 对优雅关停消息的断言，并增加 JSON 可解析检查。

### 阶段 B：指标后端

1. 锁定 sysinfo，提交 `Cargo.lock`。
2. 按 app→infrastructure→adapter→server 边界实现快照和采样器。
3. 加入 system-metrics OpenAPI/JSON Schema、权限与失败测试。
4. 采样失败/恢复日志复用阶段 A 的结构化事件。

### 阶段 C：Admin

1. 「Rust 版本」工具链标签与构建期 `rustc` 版本注入。
2. 四项资源卡、10 秒可见页轮询、30 秒单调时钟过期和 404 停止轮询。
3. 更新 Vitest 与 Playwright 默认 mock，保证 `unexpectedRequests == []`。

### 回退与降级

- 日志格式可设置 `log_format="text"` 回退人类可读输出；字段治理与安全修复不应通过配置关闭。
- system-metrics 是新增只读端点，移除/停用不影响 settings 和数据库；新 Admin 对未提供该端点的旧版本后端按 404 降级。
- 无数据库 migration、无既有路由行为变化、无持久命令 requestId 语义变化。
- 若新依赖在 Alpine/musl 或 macOS 未通过验证，不进入生产发布，不用“编译成功”替代运行验收。

## 7. 验证矩阵

### 7.1 静态与单元

- `make check-server-rs`：格式、Clippy、PG-only 依赖和 workspace tests；确认 lockfile 一致。
- JSON 日志逐行解析，验证 timestamp/level/target/event/route/status/duration 等必需字段。
- 秘密 canary 覆盖 query、Authorization、Cookie、body、response body、数据库 URL、Token、WSS 帧、SQL 参数和本地路径。
- URI 含 session/device ID 时只输出 MatchedPath；404 只输出 `unmatched`。
- 客户端伪造 X-Request-Id 不进入日志；`http_request_id` 与持久 requestId 不混用。
- 无效 log_format 与非空非法 RUST_LOG 均拒绝启动，错误不含原值。
- 过滤解析使用接收 `Option<&str>` 的纯函数；edition 2024 且禁止 unsafe 的约束下，测试不得用 `env::set_var` 改进程环境，真实环境测试通过子进程 `.env(...)` 完成。
- 默认 text 继续满足现有按 `listen_addr=`/method 等文本切词的测试；JSON 测试逐行解析，不再用文本包含断言代替结构校验。
- 生产限制 `sqlx`、`reqwest`、tungstenite 的 debug/trace；错误用 `%error` 而非 `?error`，禁止 Debug 打印 Request/extensions、原始 TOML/RawAppConfig 或带 query 的 307 Location。

### 7.2 指标与故障

- fake clock/source 固定测试 warming_up、正常、零分母、非有限值、RSS 字节、threadCount=null、15 秒服务端过旧。
- 真实进程压测只验证 CPU 趋势与合理范围，不断言与环境相关的固定百分比。
- 采样失败、panic/退出、恢复和关停均有测试；多 HTTP 读者不增加采样次数。
- 5 秒正常采样不产生逐条 INFO；持续失败不刷屏，恢复只记录一次。

### 7.3 协议与 Admin

- `make check-server-rs`：覆盖格式、Clippy、PG-only 依赖检查与 `cargo test --workspace --locked`；运行前按 CI 口径设置 PostgreSQL 18 的 `DSH_CONNECT_TEST_DATABASE_URL` 与 `DSH_CONNECT_REQUIRE_PG=1`，确认 PG 集成测试未跳过。
- 协议一致性核对：`make check-server-rs` 不直接解析 OpenAPI YAML；修改 schema 时须同步核对 `protocol/openapi.yaml`、`protocol/schemas/v1/` 与 `server-rs/crates/protocol/` 的 serde DTO，并运行 `make test-admin`、`npm --prefix apps/admin run build`、`make test-admin-e2e`。
- 跨组件链路可运行 `make test-e2e`（构建 Rust Server 并执行 Connector + Host 仿真，详见 [CI/CD 与发布运维](11-ci-cd.md)）；该 E2E 不替代 `system-metrics` 或日志 JSON 字段正确性的专项测试。

### 7.4 部署与性能

- Alpine 非 root、`cap_drop=ALL`、只读 rootfs 下验证自身 CPU/RSS 与 stdout JSON。
- SIGINT/SIGTERM 遵守现有 45 秒总预算，无额外无界日志线程。
- 对比开启指标前后 Server CPU/RSS 与 system-metrics 延迟；记录测试环境与实际结果，不预设虚构达标数字。
- 通过容器日志收集链路验证重启后日志仍由平台保存；这不等于 P0 自建持久日志平台。

## 8. 后续演进的明确触发条件

| 触发条件 | P1 选项 | 前置要求 |
|---|---|---|
| 需要历史趋势、容量分析与告警 | Prometheus + Grafana | 独立抓取安全、低基数 label、保留周期与告警 owner |
| stdout 实测成为瓶颈 | 有界 non-blocking appender | 丢弃策略、丢弃计数、WorkerGuard 与关停冲刷验证 |
| 需要跨 Server/Worker 追踪 | OpenTelemetry | trace/span 语义、采样、后端成本与敏感属性审查 |
| 需要集中检索/留存 | 由容器平台接 Loki/ELK | 平台侧收集、访问控制、保留周期与脱敏，不让 Server 直连 |
| 需要准确容器 quota | cgroup v2 专项采集 | 明确 v1/v2、quota/period、无 quota 与不支持状态 |

P0 的成功不是引入最多组件，而是以最小依赖交付真实进程指标和可治理日志，并为后续平台化保留清晰边界。

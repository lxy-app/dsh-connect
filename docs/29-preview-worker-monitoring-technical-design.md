# Preview Worker 监控详细技术设计

- 文档状态：详细技术方案（已实施；验证记录见上游方案）
- 日期：2026-12-27
- 上游产品方案：[Preview Worker 服务监控产品与架构方案](28-preview-worker-monitoring-design.md)
- 既有基础：[Server 进程监控](25-admin-rust-runtime-metrics-design.md)、[日志与可观测性 ADR](26-rust-observability-technology-selection.md)
- 目标：给出可直接拆分实施的 crate、类型、接口、并发计数、错误、关停、迁移和验证设计

## 0. 技术决策清单

| 编号 | 决策 | 理由 |
|---|---|---|
| TD-1 | 新增叶子 crate `crates/process-metrics` | Server/Worker 两个真实消费者复用相同采集语义，避免复制后漂移 |
| TD-2 | 共享 crate 不依赖任何 Server/Worker 内部 crate | 保持 Worker 独立 composition root 与 Server COLA 边界 |
| TD-3 | 现有 app 保留 `ProcessMetricsSource` port，infrastructure 使用薄 newtype | 避免外部 trait + 外部 type 的孤儿规则，且现有 adapter 导入不变 |
| TD-4 | Worker 新增 Bearer `GET /internal/metrics` | 指标只能由 Worker 自己读取，主 Server 不能跨进程使用 sysinfo 获取 |
| TD-5 | Server 新增应用层 `PreviewWorkerMetricsSource`，由 infrastructure 实现 | adapter 不直接依赖 PreviewService/reqwest |
| TD-6 | Worker 任务计数采用 `AtomicUsize + RAII Guard` | 覆盖断连、超时、取消和后台清理，防止计数泄漏 |
| TD-7 | Server 对 Worker 使用 2 秒总超时、64 KiB 响应上限、禁重定向/no_proxy | 监控不能复用 90 秒转换预算或放大响应资源消耗 |
| TD-8 | Admin 公共响应使用严格 `oneOf`；上游 Worker 解析允许未来新增字段 | 同时满足下游稳定契约与上游向前兼容 |
| TD-9 | Worker 上游 401/403 由 Server 转为 503 | 防止 Admin 将 Worker 配置错误误判为自己的登录失效 |
| TD-10 | 无数据库 migration、无新增消息中间件、无 DSH Host 依赖 | 当前需求是纯内存只读快照，不需要额外基础设施 |

## 1. 系统上下文与依赖方向

### 1.1 部署拓扑

```text
Browser / Admin SPA
  │ 同源 /v1/admin/preview-worker/metrics
  ▼
Admin Nginx
  │ /v1 反向代理
  ▼
Rust Server（主进程）
  │ 仅内网 preview-internal
  │ GET /internal/metrics + Bearer
  ▼
Preview Worker（主进程）
  ├── 自身进程采样：CPU / RSS / uptime / threads
  ├── 转换任务计数：activeJobs / queuedJobs
  └── LibreOffice 子进程（不进入上述进程指标）
```

Worker 不发布宿主端口，Admin 不直连 Worker，Server 不读取 Worker 的 `/proc`、Docker 状态或容器元数据。

### 1.2 新 crate 依赖图

```text
process-metrics（叶子）
  ├── sysinfo
  ├── time
  ├── tokio / tokio-util
  └── tracing（仅状态迁移日志）

app ──→ process-metrics（re-export 通用快照/读取结果）
infrastructure ──→ app + process-metrics
preview-worker ──→ process-metrics + protocol
adapter ──→ app + protocol
server ──→ adapter + app + infrastructure + process-metrics（仅组装需要）
```

禁止出现：

```text
preview-worker ──→ infrastructure / app / adapter / server
process-metrics ──→ 任何项目内 crate
adapter ──→ infrastructure
infrastructure ──→ adapter / protocol 生产依赖
```

## 2. 共享 process-metrics crate

### 2.1 目录与公开职责

```text
crates/process-metrics/
├── Cargo.toml
└── src/lib.rs
```

公开以下通用类型；不包含 Axum、Admin、Worker 或协议命名：

```rust
pub const PROCESS_METRICS_SAMPLE_INTERVAL: Duration = Duration::from_secs(5);
pub const PROCESS_METRICS_MAX_SNAPSHOT_AGE: Duration = Duration::from_secs(15);

pub struct ProcessMetricsSnapshot { /* 当前已有字段 */ }
pub enum ProcessMetricsReading { Available(ProcessMetricsSnapshot), Unavailable }
pub struct ProcessMetricsReader { /* watch::Receiver<SamplerState> */ }
pub struct ProcessMetricsSamplerHandle { /* owner + cancellation + join */ }

pub fn spawn_process_metrics_sampler(
    shutdown: CancellationToken,
) -> ProcessMetricsSamplerHandle;
```

`ProcessMetricsSnapshot` 保持当前字段与不变量：

```rust
pub struct ProcessMetricsSnapshot {
    pub sampled_at: OffsetDateTime,
    pub process_started_at: OffsetDateTime,
    pub cpu_usage_percent: Option<f32>,
    pub logical_cpu_count: usize,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
    pub sample_window_ms: Option<u64>,
}
```

公开方法保持：

- `is_warming_up()`；
- `uptime_seconds()`；
- `is_consistent()`；
- `ProcessMetricsReader::current_metrics()` 为同步、非阻塞读取；另提供 `ProcessMetricsReader::unavailable()` 构造一个 closed/不可用 reader，供兼容测试构造使用；
- `ProcessMetricsSamplerHandle::{reader, shutdown}`。

### 2.2 与现有 Server app 的组合

现有 `app/process_metrics.rs` 不再自行定义 Snapshot/Reading 的字段，而是 re-export 通用类型，同时保留应用 port：

```rust
pub use dsh_connect_process_metrics::{
    ProcessMetricsReading,
    ProcessMetricsSnapshot,
    PROCESS_METRICS_MAX_SNAPSHOT_AGE as SYSTEM_METRICS_MAX_SNAPSHOT_AGE,
};

pub trait ProcessMetricsSource: Send + Sync {
    fn current_metrics(&self) -> ProcessMetricsReading;
}
```

保留 `Arc<T>` blanket impl 与现有 adapter 使用方式。

### 2.3 infrastructure 薄包装

由于 trait 在 app、Reader 在共享 crate，infrastructure 不直接为外部 Reader 实现外部 trait，而使用本地 newtype：

```rust
#[derive(Clone)]
pub struct ProcessMetricsReader(dsh_connect_process_metrics::ProcessMetricsReader);

impl ProcessMetricsSource for ProcessMetricsReader {
    fn current_metrics(&self) -> ProcessMetricsReading {
        self.0.current_metrics()
    }
}
```

infrastructure 的 `ProcessMetricsSamplerHandle` 同样只包装共享 Handle：

- `spawn_process_metrics_sampler()` 名称和 main 调用位置不变；
- `reader()` 返回本地 newtype；
- `shutdown()` 委托共享 Handle；
- 若现有测试调用 Handle 的 `current_metrics()`，保留同名 inherent 转发方法。

这样不改变 Server 的 API、采样周期、关停顺序和 Admin DTO。

### 2.4 共享实现必须原样保留的语义

- 单个长生命周期 `System`，启动时初始化 CPU 列表和当前 PID 基线。
- 首个立即采样为 warming_up，后续 5 秒采样。
- `MissedTickBehavior::Skip`。
- CPU 分母与 `logicalCpuCount` 同为 `system.cpus().len()`。
- 非有限 CPU、零分母、过短窗口失败关闭。
- RSS 单位为字节；Linux 线程数为 `tasks().len()+1`，不支持平台为 null。
- watch 仅保留最新 `SamplerState`，包含最近快照、最新失败、终止状态、单调采样点和连续失败次数。
- 最新失败、任务关闭或快照年龄严格大于 15 秒时读取为 Unavailable。
- 正常采样不写 INFO；失败状态迁移写一次 WARN，恢复写一次 INFO，日志字段仅白名单类别。

## 3. Worker 侧详细设计

### 3.1 Worker 构造与所有权

`Worker::Inner` 新增：

```rust
struct Inner {
    config: WorkerConfig,
    converter: Arc<ConverterFn>,
    slots: Arc<Semaphore>,
    metrics: ProcessMetricsReader,
    active_jobs: Arc<AtomicUsize>,
    queued_jobs: Arc<AtomicUsize>,
}
```

为避免改动大量现有测试，保留 `Worker::new(config)` 作为无监控/不可用 reader 的兼容构造；生产 main 必须使用显式注入：

```rust
impl Worker {
    pub fn with_process_metrics(
        config: WorkerConfig,
        metrics: ProcessMetricsReader,
    ) -> Self;
}
```

实现上 `new()` 可委托给一个 closed/unavailable reader；不能让 `new()` 暗中启动后台采样任务。生产启动只能显式调用 `spawn_process_metrics_sampler()` 并注入 reader。

`main.rs` 持有 Handle 到进程收尾；Worker 只持有 Clone Reader，不取得采样器所有权。

### 3.2 Worker 内部接口

`Worker::router()` 增加：

```rust
.route("/internal/metrics", get(internal_metrics))
```

Handler 顺序：

```text
Bearer 鉴权
  → reader.current_metrics()
  → snapshot.is_consistent()
  → 读取 activeJobs / queuedJobs / maxConcurrency
  → 组装严格 DTO
  → 200 application/json + no-store
```

失败语义：

| 条件 | 响应 |
|---|---|
| 缺失/错误 Bearer | 401，固定通用错误，不读指标 |
| reader 不可用、采样失败/终止/过旧 | 503，固定通用错误 |
| 快照不一致、非有限值或 active > max | 503，不序列化异常值 |
| 首次 CPU 窗口未形成 | 200 warming_up，其余真实字段正常 |
| 正常 | 200 ok |

路由级修正：

- `/internal/metrics` 的 405 返回 `Allow: GET, HEAD`；
- `/healthz` 继续 `GET, HEAD`；
- `/convert` 继续 `POST`；
- 不再使用“非 healthz 一律 POST”的硬编码判断。

内部接口不是公开 Admin REST，不要求 CORS；仍不得记录完整 URI、Header、body 或 Token。

### 3.3 Worker、protocol 与 workspace 依赖

preview-worker 新增：

```toml
dsh-connect-process-metrics.workspace = true
dsh-connect-protocol.workspace = true
time.workspace = true
```

protocol 只提供 versioned wire DTO，不泄漏 Server app 或 DSH Host 类型。Worker 可以直接把通用快照映射到 protocol DTO；**Server infrastructure 不使用该 protocol DTO 解析上游响应**，而是在 `preview.rs` 使用私有、仅 Deserialize 的上游结构，保持 infrastructure 不依赖 protocol 生产代码。

DTO 格式化时间需要显式依赖 `time`；Worker 当前没有该依赖，不能只靠传递依赖使用 `time::format_description::well_known::Rfc3339`。

同时必须完成 workspace 接线，否则 `--locked` 构建会失败：

```toml
# server-rs/Cargo.toml
members = [..., "crates/process-metrics"]

[workspace.dependencies]
dsh-connect-process-metrics = { path = "crates/process-metrics", version = "0.4.1" }
```

- app、infrastructure 的各自 Cargo.toml 增加 `dsh-connect-process-metrics.workspace = true`；server 只在确需直接引用该 crate 时增加，不通过 main 的间接使用强迫新增依赖。
- preview-worker 增加 process-metrics、protocol 与上述 time 依赖。
- 所有依赖变更串行执行，提交更新后的 `Cargo.lock`；格式化、Clippy、workspace 测试和 Docker 构建均使用 `--locked` 验证。

Worker 负责通用快照 → wire DTO；infrastructure 的私有上游结构只负责 Worker wire → app 快照，二者不共用反序列化类型。

## 4. 任务计数状态机

### 4.1 计数器与 Guard

```rust
struct QueuedJobGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for QueuedJobGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
    }
}

struct ActiveJobGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for ActiveJobGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
    }
}
```

Guard 构造时执行 `fetch_add(1)`；Drop 是唯一减计数出口。使用 debug 断言防止下溢，但不能用断言代替正确配对。

### 4.2 插入位置与生命周期

目标伪代码：

```rust
async fn execute(...) -> Result<Vec<u8>, WorkerError> {
    // 已进入 execute，说明鉴权和请求格式校验已通过。
    let queued = QueuedJobGuard::new(self.inner.queued_jobs.clone());

    let permit = timeout_at(deadline, self.inner.slots.clone().acquire_owned())
        .await
        // 保留现有精确错误映射，不能使用没有 From 实现的裸 `?`。
        .map_err(|_| WorkerError::ConversionTimeout)?
        .map_err(|_| WorkerError::ConversionFailedInternal)?;

    // 先结束排队，再进入处理中，避免同一任务同时计入两者。
    drop(queued);
    let active = ActiveJobGuard::new(self.inner.active_jobs.clone());

    // 临时目录与原 write_input（含原 timeout/map_err）固定留在 execute 内、spawn 之前。
    // 这样慢上传断连仍沿用现有 HTTP future 取消路径，不会被 detached 到后台。
    // 准备或写入失败时 active 自动 Drop。
    let conversion = tokio::spawn(async move {
        let _permit = permit;
        let _active = active;
        // 原转换与 read_converted_pdf 逻辑保持不动。
        // 转换、读取和取消清理结束后 Guard 与许可才释放。
        // 复用现有转换函数和结果读取调用。
        // ...
    });

    // HTTP 等待者断连可以只 detach JoinHandle；active 不会因这里提前返回而清零。
    match conversion.await {
        Ok(result) => result,
        Err(_) => Err(WorkerError::ConversionFailedInternal),
    }
}
```

实现时临时目录和输入写入必须保留在 spawn 外；active 在许可后建立，write_input 失败时自动回收，成功后才与 permit 一起 move 进原转换任务。不得把上传阶段改为 detached 后台任务，否则客户端断连无法及时取消读 body，槽位和 activeJobs 会拖到转换 deadline。

`Inner` 只在现有 `with_deadline_converter` 的统一构造点拼装：默认填 `ProcessMetricsReader::unavailable()` 和新计数器；`with_process_metrics` 调用带 reader 参数的私有构造函数，避免多个构造路径遗漏字段。

### 4.3 不变量与非目标

- `activeJobs <= maxConcurrency` 必须始终成立。
- `queuedJobs` 不得下溢。
- 非法扩展、错误 Content-Type、错误 Token、Content-Length 已超限的请求不计数。
- 等待槽位超时的请求最终从 queuedJobs 回收。
- 已占槽位但正在上传的任务属于 activeJobs，不属于 queuedJobs。
- 两个计数器与进程快照不是同一事务，不承诺跨字段读到的绝对同一纳秒。
- 不统计 LibreOffice 子进程数量；若未来需要，应新增独立字段，不能复用 activeJobs 冒充。

## 5. 协议 DTO 与 Schema

### 5.1 完整指标 DTO

protocol 新增 `PreviewWorkerMetrics`：

```rust
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewWorkerMetrics {
    pub status: PreviewWorkerMetricsStatus,
    pub worker_version: String,
    pub sampled_at: String,
    pub process_started_at: String,
    pub uptime_seconds: u64,
    pub cpu_usage_percent: Option<f32>,
    pub logical_cpu_count: usize,
    pub memory_rss_bytes: u64,
    pub thread_count: Option<u64>,
    pub sample_window_ms: Option<u64>,
    pub active_jobs: u64,
    pub queued_jobs: u64,
    pub max_concurrency: u64,
}
```

`PreviewWorkerMetricsStatus` 仅允许 `ok` / `warming_up`。

枚举必须显式包含 `Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize`，并使用 `#[serde(rename_all = "snake_case")]`（或逐变体 rename），确保输出为 `ok` / `warming_up` 而非 Rust 变体名。结构体 derive Deserialize 时，字段对应枚举也必须实现 Deserialize。

infrastructure 的私有上游 DTO 不使用 `deny_unknown_fields`，以便 Server 读取未来新增字段的响应；**Admin schema 和实际 Admin 输出仍固定为 protocol DTO 已知字段**，不将未知字段原样透传。

### 5.2 公共 oneOf 响应

公共 `GET /v1/admin/preview-worker/metrics` 的 200 响应：

```text
AdminPreviewWorkerMetricsResponse
├── Metrics(PreviewWorkerMetrics)
├── NotConfigured { status: "not_configured" }
└── Unsupported { status: "unsupported" }
```

这是逻辑判别联合，**不能直接对普通 Rust enum derive Serialize**，否则会得到 `{"Metrics": ...}` 等外部标签。adapter 在各 match 分支直接返回对应的 `axum::Json(...)` 并设置 `Cache-Control: no-store`；若未来封装 Rust 响应 enum，必须显式使用 `#[serde(untagged)]`。

Schema 三分支均：

- 仅包含该分支定义的字段；
- 字段全 required；
- `additionalProperties: false`。

完整分支约束：

- `status` 为 warming_up 当且仅当 `cpuUsagePercent == null`，且此时 `sampleWindowMs == null`；
- CPU 0–100、logicalCpuCount >= 1、maxConcurrency >= 1；
- activeJobs <= maxConcurrency；
- uptime/bytes/counts 非负；
- sampledAt/processStartedAt 为 date-time；
- workerVersion 非空且有长度上限。

### 5.3 错误响应

```json
{
  "v": 1,
  "error": {
    "code": "preview_worker_metrics_unavailable",
    "message": "preview Worker metrics are temporarily unavailable",
    "retryable": true
  }
}
```

错误不含上游 URL、body、状态码原文、Header、Token、任务信息或内部路径。

adapter 直接复用 `crate::admin::error_response(..., "preview_worker_metrics_unavailable", ..., true)`，继承既有 v1 与 no-store；OpenAPI 503 `$ref` 到 `common.schema.json` 的 `ErrorResponse`。

`activeJobs <= maxConcurrency` 属于跨字段不变量，标准 JSON Schema 不负责表达它；写入字段/description，并由 Worker 与 Server 在运行时校验。

OpenAPI 同时记录：

- Admin Bearer 与 Bootstrap Bearer；
- 200 三种 oneOf；
- 401/403；
- 503 ErrorResponse；
- Go Server/health-only 的路由级纯文本 404 不属于 JSON oneOf，Admin 按 HTTP 404 降级。

## 6. Server 应用层与基础设施设计

### 6.1 app 数据与 port

app 不依赖 protocol，定义：

```rust
pub struct PreviewWorkerMetricsSnapshot {
    pub process: ProcessMetricsSnapshot,
    pub worker_version: String,
    pub active_jobs: u64,
    pub queued_jobs: u64,
    pub max_concurrency: u64,
}

pub enum PreviewWorkerMetricsOutcome {
    Available(PreviewWorkerMetricsSnapshot),
    NotConfigured,
    Unsupported,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PreviewWorkerMetricsUnavailable;

#[async_trait]
pub trait PreviewWorkerMetricsSource: Send + Sync {
    async fn load_preview_worker_metrics(
        &self,
    ) -> Result<PreviewWorkerMetricsOutcome, PreviewWorkerMetricsUnavailable>;
}
```

该 port 是真实跨服务用例，不是通用 Repository。`NotConfigured` 不发 HTTP；`Unsupported` 仅来自已鉴权 Worker 404；其他失败为 Unavailable。

### 6.2 infrastructure PreviewService 扩展

现有 `Inner.endpoint` 继续保存 `/convert`，新增独立 `metrics_endpoint`，避免无关重命名：

```rust
struct Inner {
    endpoint: Option<String>, // 现有 /convert 字段保持不变
    metrics_endpoint: Option<String>,
    token: Option<SecretString>,
    http: reqwest::Client,
    // 其余现有字段不变
}
```

两个 endpoint 都在 `PreviewService::new()` 从同一已校验 base URL 派生；现有 `endpoint` 的语义不变：

```text
endpoint = {base}/convert
metrics_endpoint = {base}/internal/metrics
```

不得对 `{base}/convert` 直接追加路径。

`preview.rs` 另定义私有 `UpstreamPreviewWorkerMetrics`：字段与线上内部接口一致、仅 derive Deserialize、camelCase、不使用 `deny_unknown_fields`。该类型只服务上游解析，随后立即转换为 app `PreviewWorkerMetricsSnapshot`；不得把 infrastructure 指向 protocol 的生产依赖加入 Cargo。

实现 `PreviewWorkerMetricsSource for PreviewService`：

1. 没有 metrics_endpoint → `Ok(NotConfigured)`。
2. 使用现有 token 构造 Authorization，禁止写入日志。
3. `http.get(metrics_endpoint)` 显式 `.timeout(Duration::from_secs(2))`。
4. 保持禁重定向/no_proxy；连接超时可单独限制到不超过 2 秒。
5. 使用有界读取，最大 64 KiB；超限为 Unavailable。
6. 404 → `Ok(Unsupported)`。
7. 200 → 解析私有 `UpstreamPreviewWorkerMetrics`、校验并转换为 app 快照。
8. 401/403/5xx/超时/连接错误/非法 JSON/校验失败 → `Err(Unavailable)`。

### 6.3 上游校验与转换

- 按 RFC3339 解析 sampledAt/processStartedAt。
- 校验 workerVersion 非空、去除无意义首尾空白并限制长度。
- 校验 status 与 CPU/window 不变量。
- 校验 CPU 有限且 0–100、logicalCpuCount >= 1。
- 校验 activeJobs <= maxConcurrency、maxConcurrency >= 1。
- 使用通用 `ProcessMetricsSnapshot::is_consistent()` 再校验一次。
- 不直接相信上游 uptimeSeconds；可校验其与时间差的允许取整关系，或由 app 快照的 `uptime_seconds()` 在最终输出时计算。
- 所有失败返回统一 Unavailable，不带验证字段原文。

### 6.4 adapter 与 main 组装

adapter 新增 `admin_preview_worker_metrics.rs`：

```rust
pub fn admin_preview_worker_metrics_router(
    admin: AdminService,
    source: Arc<dyn PreviewWorkerMetricsSource>,
) -> Router;
```

Handler：

```text
authenticate_write(admin)
  → source.load_preview_worker_metrics().await
  → Available：app 快照映射为 protocol 完整 DTO；status 由 process.is_warming_up() 派生
  → uptimeSeconds 由 process.uptime_seconds() 派生，不在 app 快照重复保存
  → NotConfigured / Unsupported：映射为对应 200 判别联合
  → Err：503 preview_worker_metrics_unavailable
```

`main.rs` 在 API 模式创建/复用 PreviewService，将其作为 port 注入路由；不在 adapter 中导入 infrastructure，不在 handler 中创建 reqwest client。

## 7. 请求时序与故障语义

### 7.1 正常读取

```text
Admin             Server adapter        app port          PreviewService         Worker
  │ GET metrics        │                    │                    │                    │
  │───────────────────>│ authenticate_write │                    │                    │
  │                    │───────────────────>│                    │                    │
  │                    │                    │──── load metrics ──>│ GET internal/metrics│
  │                    │                    │                    │───────────────────>│
  │                    │                    │                    │  2s timeout/64KiB  │读缓存
  │                    │                    │                    │<──── typed DTO ─────│
  │                    │                    │<── app snapshot ───│                    │
  │<── strict 200 ─────│                    │                    │                    │
```

### 7.2 异常映射

| 故障点 | Server 行为 | Admin 行为 |
|---|---|---|
| Admin 自身 token 失效 | 401，不调用 Worker | 现有全局登出 |
| Admin 角色不足 | 403，不调用 Worker | 本地无权限 |
| 未配置 Worker | 200 not_configured | 显示未配置并停止轮询 |
| 旧 Worker 404 | 200 unsupported | 显示不支持并停止轮询 |
| 旧 Server/health-only 404 | 路由纯文本 404 | 显示不支持并停止轮询 |
| Worker 401/403 | 503，不透传 | 显示 Worker 不可用，不登出 |
| Worker 超时/连接失败/5xx | 503 | 保留旧值并警告 |
| Worker 返回非法/超限响应 | 503 | 不进入页面状态 |
| Worker 采样 warming_up | 200 warming_up | 显示采样中并更新成功时间 |
| Server 正在关停 | 不再准入；在途请求受现有 drain 约束 | 不伪造新成功快照 |

## 8. 超时、取消与关停

### 8.1 超时预算

| 环节 | 预算 |
|---|---|
| Worker 进程采样 | 每 5 秒，独立后台任务 |
| Server → Worker metrics | 2 秒总超时，禁重定向 |
| Server → Worker 响应体 | 64 KiB 上限 |
| Admin → Server 前端兜底 | 约 5 秒后 abort |
| Worker 正常关停 | 复用现有 10 秒总预算 |
| Server 正常关停 | 复用现有 45 秒总预算 |

监控请求不能等待 Worker 转换槽位，也不能占用转换 Semaphore。

### 8.2 Worker 关停顺序

1. 取消 admission、关闭 listener。
2. 在同一 drain deadline 内调用采样器 `shutdown()`，reader 随后返回不可用。
3. 按现有逻辑 drain/中止 HTTP 与转换任务。
4. 释放 Handle；二次信号的强制退出语义不变。

### 8.3 请求取消

- Admin abort 会取消当前 HTTP 等待，不应创建新的后台 Worker 请求。
- Server handler 被 drop 时，reqwest 请求随 future 取消；最多由 2 秒超时兜底。
- Worker 内部 metrics handler 只读缓存，无需启动后台任务。
- Worker 转换请求的取消仍走现有转换清理链，任务计数 Guard 必须跟随实际后台任务，而不是 HTTP 等待者。

## 9. Admin 技术实现拆分

本次使用 Worker 专用 `usePreviewWorkerMetricsPolling`（或 Worker 卡片内独立状态），**不抽取双消费者通用 hook、不重构现有 Server 指标轮询**。当前 Server 卡片还包含 unsupported/forbidden/unauthorized 和 settingsSettledRef 等耦合状态，抽象不足时强抽会破坏既有行为。

Worker 专用实现显式区分：

```text
ok / warming_up              → 写真实数据、更新 lastSuccessMono、继续调度
not_configured / unsupported → 不写指标数据、不更新成功时间、设置终态并停止调度
401 / 403                    → 认证/权限分支并停止调度
503 / 网络错误                → 保留旧值、更新错误、按 30 秒规则弱化
```

要求：

- Server/Worker 各自持有独立 in-flight 和 AbortController；现有 Server 状态机保持不变；
- 手动与自动复用在途 Promise；
- 只有 ok/warming_up 清除 Worker 停止标记；
- not_configured/unsupported 同时阻止计时轮询和 visibility 补拉；
- 对 status、数值范围、必需字符串和时间格式做运行时校验；
- warming_up 也算一次成功响应；
- Worker 503 不修改 Server 的 lastSuccessMonoRef；
- 更新 Playwright 默认 mock，确保 `unexpectedRequests=[]`。

## 10. 分阶段迁移与回滚

### 阶段 A：共享采集抽取

- 新增 process-metrics 叶子 crate。
- Server 现有 system-metrics 的 wire、权限、采样和关停测试全部保持不变。
- 若任何 Server 行为变化，停止后续 Worker 接入，先修正抽取回归。

### 阶段 B：Worker 能力

- 加入采样器注入、内部 metrics、任务计数、405 和关停。
- 保持 `/healthz`、`/convert`、错误状态与转换清理兼容。
- 旧 Worker 对新路径继续 404；不为对齐去修改旧实现。

### 阶段 C：Server 聚合与协议

- 新增 app port、infrastructure client、adapter route、protocol DTO 和 OpenAPI/Schema。
- 使用 mock Worker 覆盖全部上游异常与向前兼容字段。

### 阶段 D：Admin 与部署验收

- 落地 Worker 专用轮询与卡片，再补 Vitest/Playwright；不重构现有 Server 指标轮询。
- 真实 Compose 验证未启动、正常、排队、错误 Token、取消清理和 SIGTERM。

### 回滚

| 版本组合 | 行为 |
|---|---|
| 新 Admin + 旧 Server | 404 → 不支持，停止 Worker 轮询，其他卡片正常 |
| 新 Server + 旧 Worker | Worker 404 → unsupported |
| 新 Worker + 旧 Server | 新内部端点空闲存在，`/convert` 不受影响 |
| 共享 crate 抽取异常 | 回退抽取提交，Server 恢复原采集实现 |
| 生产仅需关闭 Worker | Server 不配置 Worker → not_configured；PDF 直出不变 |

无数据库回滚、无消息积压迁移、无 DSH Session Log 变更。

## 11. 测试与验证矩阵

### 11.1 共享 crate

- 当前 Server process metrics 的全部单元/真实进程测试原样通过。
- warming_up、正常、零分母、NaN/Inf、RSS 字节、线程 null、15 秒边界、panic/abort/cancel。
- 两个 crate 的采样器实例互不影响，各自只读取自己的 PID。

### 11.2 Worker

- 无/错 Token 401 且不读指标；正确 Token 200；405 Allow 正确；no-store。
- 首次 warming_up、正常、采样失败/终止/过旧 503。
- activeJobs/queuedJobs 覆盖：
  - 等待许可；
  - 获取许可；
  - 上传中；
  - 转换中；
  - 读取结果；
  - 等待超时；
  - HTTP 断连但后台仍清理；
  - 转换失败/panic；
  - 最终全部归零。
- `/healthz` 与 `/convert` 现有测试全部通过。
- 日志和响应不包含文件、任务、路径、Header、Token 或正文。

### 11.3 Server/协议

- Owner/Admin/Bootstrap 200；Auditor/Member 403；无/错/Mobile/Connector token 401。
- not_configured 不发 HTTP；旧 Worker 404 → unsupported。
- 上游 401/403/500/timeout/非法 JSON/超 64 KiB → 统一 503。
- 上游额外字段被忽略；下游仍严格输出固定 schema。
- active > max、CPU 非有限、状态/null 不一致、非法时间均拒绝。
- Worker 失败不触发 Admin 全局登出，不读取业务数据库，不占用转换槽位。

### 11.4 Admin

- 正常、warming_up、active/queued、not_configured、unsupported、503、401/403、30 秒 stale。
- 手动/自动不重叠；隐藏/卸载 abort；停止态不在回前台时自动补拉。
- 手动重新检测成功后恢复轮询；Worker 错误不影响 Server 指标。
- 非法响应不进入状态；前端兜底 abort 生效。
- typecheck、生产构建、Vitest 和真实浏览器 E2E 通过。

### 11.5 真实部署

- `make check-server-rs` 与协议/跨组件门禁通过。
- Compose 使用 `office-preview` profile，Worker 不发布端口。
- 非 root、只读 rootfs、`cap_drop=ALL`、tmpfs 下指标可读。
- 未启动 Worker、错误 Token、正常、处理中、排队、断连清理和 SIGTERM 均实测。
- 未执行 ARM64、公网、长稳或真实多实例时，明确记录为未验收。

## 12. 风险与最终边界

| 风险 | 控制措施 |
|---|---|
| 共享 crate 抽取引入 Server 回归 | 阶段 A 独立落地，现有 Server 契约和测试先行 |
| 计数在 HTTP 断连时提前清零 | Active Guard 与许可一起放入后台任务 |
| 监控被大响应/慢 Worker 消耗资源 | 2 秒超时、64 KiB 上限、typed 校验、无重定向 |
| 上游认证错误误伤 Admin 会话 | Server 消化为专属 503 |
| Worker 主进程指标低估 LibreOffice 压力 | 强制口径说明，active/queued 辅助，P1 才评估进程树/cgroup |
| 多副本数据互相跳变 | P0 明确单实例，不将多次响应包装为聚合 |
| 监控端点变成隐性控制入口 | 仅 GET 白名单字段，不提供重启、清队列或配置修改 |

本设计的完成标准是：不破坏现有 Server/Worker 行为，以最小新依赖交付可验证的 Worker 单实例只读监控，并为后续 LibreOffice/cgroup 与多实例监控保留明确扩展边界。

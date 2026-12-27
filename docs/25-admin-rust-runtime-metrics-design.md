# 系统设置：Rust 版本与 Server 资源监控产品方案

- 文档状态：产品与技术方案（已按评审结论实施；验证结果见文末）
- 日期：2026-12-27
- 范围：Web Admin「系统设置」、Rust Server 只读运行指标接口
- 配套技术选型：[Rust Server 资源监控与日志体系技术选型](26-rust-observability-technology-selection.md)
- 后续扩展：[Preview Worker 服务监控方案](28-preview-worker-monitoring-design.md)
- 效果图：[优化后的系统设置](../prototype/previews/admin-settings-runtime-metrics.png)
- 可离线打开的高保真原型：[HTML](../prototype/previews/admin-settings-runtime-metrics.html)
- 效果图数据：全部为演示数据，不代表真实 Server 采样结果

## 0. 结论与推荐决策

1. **将页面工具链版本项标签统一显示为「Rust 版本」，值显示真实构建工具链版本。** Rust 版本由构建期注入，避免升级工具链后仍显示旧版本或硬编码值。
2. **不直接重命名线上 `goVersion` 字段。** 该字段被 Rust Server、Admin、CLI 与 JSON Schema 共同使用（名称中的前缀仅为历史 wire 槽位，不代表后端语言）；值统一由 Rust Server 的构建期 `rustc` 版本提供，Admin 显示「Rust 版本」。
3. **新增独立只读接口 `GET /v1/admin/system-metrics`，不改变 `/v1/admin/settings`。** 自动刷新只读取进程快照，不重复触发 settings 中的数据库探测。
4. **首版展示 CPU 使用率、内存 RSS、运行时长、线程数。** 统计对象是当前 `dsh-connect-server` 主进程，而非宿主机、整个 Docker Compose、Connector、PostgreSQL 或 preview-worker。
5. **服务端每 5 秒采样，前端页面可见时每 10 秒读取一次缓存快照。** CPU 根据连续采样计算；首次未形成窗口时显示「采样中」，不能返回伪造的 `0%`。
6. **采样健康与业务健康分开。** 最新采样失败、采样任务终止或服务端快照过旧时返回 503；前端单次失败保留旧值并警告，距最后一次成功响应超过 30 秒才显示「数据可能已过期」。
7. **首版不做趋势图、告警、宿主机监控和进程控制。** 先保证数值真实、口径明确、失败可见，再评估历史趋势和 Prometheus。

## 1. 当前工程事实与问题

### 1.1 页面与权限现状

- Admin 页面位于 `apps/admin/src/pages/SettingsPage.tsx`；本期落地后会在挂载和手动点击「刷新」时并行请求 `/v1/admin/settings` 与 `/v1/admin/system-metrics`，并在页面可见时每 10 秒自动轮询指标。
- 页面包含「Server 运行配置」「数据库健康」「尚未接入的能力」三张卡片；新增资源区不改变「尚未接入的能力」，效果图及图内注释说明其为聚焦本次改动而省略。
- 路由与 Server 均只允许 Owner/Admin；Bootstrap token 可读取管理设置。Auditor/Member 不可读取，前端隐藏不能替代 Server 鉴权。
- Admin 使用 React 19、Ant Design 6，现有依赖已足够实现指标卡、Tooltip、Progress 和状态提示，无需新增图表库。
- `apps/admin/e2e/admin.spec.ts` 会把未匹配的 `/v1/**` 请求记入 `unexpectedRequests` 并要求为空；新增指标请求必须同步增加 Playwright mock，否则 CI 的管理后台 E2E 会失败。

### 1.2 版本错标的根因与当前状态

- 方案设计前，前端 `SettingsPage.tsx` 曾把标签硬编码，而 Rust `server-rs/crates/adapter/src/admin_settings.rs` 返回字面量 `rustc 1.100.1`，造成标签与值语义冲突。
- 当前 `SettingsPage.tsx` 固定显示「Rust 版本」标签，并渲染 `settings.goVersion` 中的 Rust 工具链值。
- 当前 `admin_settings.rs` 的 `rust_version` 由 `server-rs` 主入口从构建期注入的 `DSH_CONNECT_BUILD_RUSTC` 提供，写入既有 wire 字段 `goVersion`。
- `server-rs/rust-toolchain.toml` 当前固定工具链为 `1.100.1`；升级工具链时构建脚本会读取 Cargo 实际使用的 `RUSTC` 版本，不再依赖运行时代码字面量。
- 此处的「Rust 版本」指**编译工具链版本**，不是 Server 应用包版本 `0.4.1`；P0 不为此新增应用版本字段。

### 1.3 为什么不能直接改 settings 字段

`AdminRuntimeSettings` 当前为 12 个全必填属性，且 `additionalProperties: false`；字段集合由 `protocol/schemas/v1/admin.schema.json`、`protocol/openapi.yaml`、`server-rs/crates/protocol/` 的 serde DTO、Rust adapter 测试与 Admin 类型共同约束。直接新增 `rustVersion`、删除 `goVersion` 或把监控字段并入 settings，会扩大兼容面并破坏现有 wire 契约。

因此采用：

- 原 settings 字段集合与 `goVersion` 字段名保持不变；
- Rust 将 `goVersion` 的值来源改为构建期注入的 `DSH_CONNECT_BUILD_RUSTC`（规范化为形如 `rustc 1.100.1` 的两段形式），Admin 显示「Rust 版本」标签；
- 新资源监控走独立 Rust 扩展端点，并在公共协议中注明其实现边界。

### 1.4 监控能力缺口

- `/healthz` 只表示进程存活，`/readyz` 表示就绪/数据库可用，均不包含 CPU、内存或运行时长。
- 进程资源采集器与 `AdminSystemMetrics` DTO 已随本期落地；Prometheus `/metrics` 仍未提供。
- `server-rs/crates/infrastructure/src/runtime.rs` 的 `TaskSupervisor` 只负责后台任务所有权与关停，且当前主程序未使用它；不能假定把它直接接入即可满足现有有界关停预算。
- 生产镜像中的 Rust Server 以非 root 用户运行；读取自身进程 CPU/RSS 不需要新增 capability、宿主机 `/proc` 挂载或特权模式。

## 2. 用户、场景与目标

### 2.1 目标用户

- Owner：确认部署实例的运行状态，升级后核对 Rust 工具链版本。
- Admin：在会话异常、响应变慢或容器重启后，快速判断 Server 进程是否存在明显资源压力。

### 2.2 核心场景

1. **升级核对**：管理员打开系统设置，一眼看到「Rust 版本 / rustc …」，不被历史遗留文案误导。
2. **运行巡检**：管理员无需登录宿主机，即可看到当前 Server 的 CPU、RSS、运行时长和线程数。
3. **故障初判**：资源接口失败或数据过期时，管理员能区分「监控数据不可用」与「数据库连接失败」，不会把单一指标失败误判为整站离线。
4. **后端不支持降级**：后端没有新指标端点时，配置和数据库卡片继续可用，资源区显示明确的中性不支持状态。

### 2.3 成功标准

- 页面显示的运行时标签与值来源始终一致。
- 页面所有资源数字都能追溯到明确指标口径、采样时间和统计对象。
- 自动刷新不触发数据库探测，不产生重叠请求，页面隐藏后暂停。
- 任一指标未知时显示「— / 采样中 / 不可用」，不展示假数据。
- 监控任务自身失败时不会无限重放旧的 `200 status="ok"`。

## 3. 页面信息架构与视觉效果

```text
系统设置
├── 页面说明与手动刷新（同时刷新配置和最新指标快照）
├── 部署管理提示（保持现状）
├── Server 运行配置
│   └── 工具链版本 → 标签显示「Rust 版本」，值来自构建期 rustc 版本
├── Server 资源占用（新增）
│   ├── 当前 Server 进程
│   ├── 指标可用状态、自动刷新频率、最近采样时间
│   ├── CPU 使用率
│   ├── 内存占用 RSS
│   ├── 运行时长与启动时间
│   ├── 线程数
│   └── 统计口径说明
├── 数据库健康（独立状态，不随指标轮询）
└── 尚未接入的能力（保持现状）
```

![优化后的系统设置效果图](../prototype/previews/admin-settings-runtime-metrics.png)

### 3.1 视觉与文案

- 延续当前暗色背景、紫色品牌选中态、卡片边框和双列 `Descriptions`，不另起一套视觉语言。
- 版本项使用代码样式，标签固定为「Rust 版本」，值由构建期注入。
- 资源卡片标题固定为「Server 资源占用」，旁边使用中性的「当前 Server 进程」，保证指标不可用/不支持态也不自相矛盾。
- 正常态显示「指标可用」，不用「运行中」暗示所有业务均健康。
- 原型图内直接标注「演示数据 · 非真实采样」，Server 地址使用 `connect.example.com`，不沿用可能属于真实环境的内网地址。
- 主指标使用大数字，说明文字弱化并底部对齐；CPU/RSS 提供 Tooltip 解释。
- 首版不用折线图营造“专业感”：没有历史数据时不绘制伪趋势。

### 3.2 推荐文案与格式化

| 位置 | 文案/规则 |
|---|---|
| 页面副标题 | 查看 Server 当前生效的只读运行配置、进程资源与数据库健康状态 |
| CPU Tooltip | 当前 Server 进程全部线程的 CPU 使用率，按 `sysinfo` 可见 CPU 数归一化到 0–100%，基于最近一次采样窗口计算 |
| RSS Tooltip | 当前 Server 进程占用的常驻物理内存，不含 Swap，也不包含数据库、Connector 或 preview-worker |
| 统计范围 | Rust 实现仅统计当前 Server 主进程，不含数据库、Connector 与 preview-worker |
| 首次 CPU 采样 | 正在建立 CPU 采样窗口，其余可用指标正常显示 |
| 线程数不支持 | 当前平台不支持线程数采集；显示 `—`，不是 `0`，也不是「采样中」 |
| 指标请求失败 | 资源指标暂时不可用；配置与数据库状态不受影响 |
| 保留旧值时 | 当前显示最后一次成功响应中的数据，采样于 HH:mm:ss |
| 后端不支持 | 当前后端不支持进程资源指标 |
| 不支持态详细说明 | 当前 Server 未提供进程资源指标接口；可能为未启用 API 模式、较早版本或未开放该扩展的后端 |
| 数据库刷新说明 | 随页面加载/手动刷新，不自动轮询 |

运行时长避免刚重启时显示 `0 天 0 小时`：大于等于 1 天显示 `X 天 Y 小时`；大于等于 1 小时显示 `X 小时 Y 分`；不足 1 小时显示 `X 分 Y 秒`；不足 1 分钟显示 `Y 秒`。

## 4. 指标定义与接口方案

### 4.1 指标口径

| 指标 | 字段 | 口径与展示 |
|---|---|---|
| CPU 使用率 | `cpuUsagePercent: number \| null` | `Process::cpu_usage()` 的单核口径除以同一 `System` 的 `cpus().len()`，范围 0–100；首次窗口未完成时为 `null` |
| 可见逻辑核 | `logicalCpuCount: integer` | 必须等于本次计算所用的 `system.cpus().len()`，不得换成 `available_parallelism()` 等其他来源 |
| CPU 采样窗口 | `sampleWindowMs: integer \| null` | 两次样本完成点之间的单调时钟实测毫秒数；`warming_up` 时为 `null`，正常时最小为 1 |
| 内存 RSS | `memoryRssBytes: integer` | 当前进程常驻物理内存；锁定 `sysinfo` 版本并确认 `Process::memory()` 单位为字节，前端按二进制单位格式化 |
| 运行时长 | `uptimeSeconds: integer` | 同一采样时刻计算 `floor(sampledAt - processStartedAt)`；进程重启后重新计时 |
| 启动时间 | `processStartedAt: date-time` | 当前进程启动时间；进程重启后应变化 |
| 线程数 | `threadCount: integer \| null` | 当前 Server 进程线程总数；平台不支持时为 `null`，不影响其他指标状态 |
| 采样时间 | `sampledAt: date-time` | 后台采样器在窗口结算时写入不可变快照；HTTP handler 原样返回，绝不能重写为响应时间 |
| 快照状态 | `status` | `ok` / `warming_up`；`warming_up` 当且仅当 `cpuUsagePercent == null`，采集失败使用标准错误响应 |

CPU 归一化公式固定为：

```text
logicalCpuCount = system.cpus().len()  // 必须大于 0
cpuUsagePercent = clamp(Process::cpu_usage() / logicalCpuCount, 0, 100)
```

分母是 `sysinfo` 可见 CPU 数，**不是 cgroup CPU quota**。容器若被 quota 限制到较少 CPU，页面百分比可能无法达到 100%；准确的 quota 口径属于 P1，不能在 P0 悄悄混用分母。

所有计算结果先检查分母非零和 `is_finite()`，再 clamp 到 `[0, 100]`；NaN/无穷值视为本次采样失败，不得进入 `serde_json`。

### 4.2 新端点

`GET /v1/admin/system-metrics`

正常响应为裸 JSON 对象，不增加 `{data: ...}` 信封。示例数值仅为演示：

```json
{
  "status": "ok",
  "sampledAt": "2026-12-27T04:34:08Z",
  "sampleWindowMs": 5003,
  "processStartedAt": "2026-12-21T00:16:42Z",
  "uptimeSeconds": 533846,
  "cpuUsagePercent": 3.8,
  "logicalCpuCount": 8,
  "memoryRssBytes": 90602291,
  "threadCount": 16
}
```

首次 CPU 窗口未形成时：

```json
{
  "status": "warming_up",
  "sampledAt": "2026-12-27T04:34:08Z",
  "sampleWindowMs": null,
  "processStartedAt": "2026-12-27T04:34:03Z",
  "uptimeSeconds": 5,
  "cpuUsagePercent": null,
  "logicalCpuCount": 8,
  "memoryRssBytes": 90177536,
  "threadCount": 16
}
```

- 权限与 settings 一致：Owner/Admin/Bootstrap 可读；无凭据、错误凭据、Mobile access token 或 Connector device token 均 401，Auditor/Member 403。
- 实现必须复用 `authenticate_write`，不能因这是 GET 就误用允许 Auditor 的 `authenticate_read`。
- 复用 `json_response`/`error_response` 的 `Cache-Control: no-store` 和 v1 错误结构。
- 最新采样失败、采样任务已终止/正在关停，或服务端按单调时钟发现最近成功快照超过 15 秒，均返回 503 `metrics_unavailable`、`retryable=true`；错误文案固定且通用，不返回 OS 错误、内部路径或秘密。
- 未提供该路由的旧版本后端返回 404（当前 Rust Server 路由级 404 为 `text/plain`），前端必须按 `err instanceof ApiError && err.status === 404` 判定不支持，不能依赖 `err.code === 'not_found'`。
- `api_enabled=false` 的 health-only 模式不挂管理路由，沿用当前设置页错误边界。

### 4.3 Schema 与 OpenAPI 约束

- 在 `protocol/schemas/v1/admin.schema.json` 新增 `AdminSystemMetrics`；响应全部字段列入 `required`，`additionalProperties: false`。
- 可空字段沿用仓库 `anyOf: [{...}, {"type":"null"}]` 风格：`cpuUsagePercent`、`sampleWindowMs`、`threadCount`。
- `cpuUsagePercent` 非空时 `minimum:0, maximum:100`；`logicalCpuCount` `minimum:1`；`memoryRssBytes`、`uptimeSeconds` `minimum:0`；`sampleWindowMs` 非空时 `minimum:1`；`threadCount` 非空时 `minimum:0`。
- `processStartedAt`/`sampledAt` 使用 `format: date-time`；`status` 仅允许 `ok`、`warming_up`。
- 契约测试固定不变量：`status == "warming_up"` 当且仅当 `cpuUsagePercent == null`；此时 `sampleWindowMs == null`。`threadCount == null` 不改变 `status`。
- `protocol/openapi.yaml` 使用 `tags: [admin]`、唯一 `operationId: getAdminSystemMetrics`、两种既有 Bearer security；200 `$ref` 到新 `AdminSystemMetrics`，401/403 复用现有组件。
- 503 在 path 中内联 `application/json` 的 `ErrorResponse` `$ref` 和 v1 示例；不为该需求假定已有 `ServiceUnavailable` 组件。
- 描述明确这是 `server-rs` 提供的只读扩展端点，并在 Rust adapter/server 测试中覆盖路由与权限行为。
- 可非破坏性补充 `goVersion` 的 description，说明它是历史字段名、当前值由 Rust 构建期 `rustc` 版本提供。修改 `/v1/admin/settings` description 时保持与现有 schema/契约约束一致（含 owner/admin 措辞要求）。

### 4.4 首版不返回的字段

- 不返回命令行、环境变量、数据库 URL、Token、工作目录、附件目录或任何本地路径。
- 不返回宿主机总 CPU/内存，避免 Linux 容器中把 `/proc/stat` 的宿主机口径误当容器口径。
- 不返回虚拟内存 VSZ 作为“内存占用”，避免地址空间大小被误解为真实物理内存压力。
- 不推断容器内存限额，不计算内存占用百分比；首版仅展示 RSS 绝对值。

## 5. 采集、版本来源与前端交互

### 5.1 服务端采样与健康状态

P0 以 `sysinfo = "=0.34.2"` 为评审基线；若实施时更换版本，必须重新核对 CPU 刷新要求、memory 单位和 API 语义，不能只更新 lockfile。

采样器使用单个长生命周期 `System`：

1. 启动时初始化 CPU 列表，建立系统 CPU 与当前 PID 的首次基线。
2. 每 5 秒按该版本要求刷新系统 CPU 基线及当前 PID 的 CPU/RSS/线程信息；采样间隔必须大于 `MINIMUM_CPU_UPDATE_INTERVAL`。
3. 第一次只建立 CPU 基线，发布 `warming_up`；后续以同一 `System` 的 `cpus().len()` 归一化，写入不可变快照。
4. `sampleWindowMs` 使用 `std::time::Instant` 测量样本完成点差值，不写死 5000。
5. `tokio::time::interval` 显式设置 `MissedTickBehavior::Skip`，避免休眠唤醒后 Burst 补触发形成毫秒级伪窗口。

建议使用 `tokio::sync::watch<SamplerState>` 发布容量为 1 的最新状态。状态不能只有最后成功值，至少包含：

- 最近可用快照及其服务端单调时钟采样点；
- 最新一次采样是否失败；
- 采样任务是否已终止或正在关停。

Handler 只读取状态，不等待下一次采样、不访问 PostgreSQL。最新失败、任务终止或服务端快照超过 15 秒时返回 503；仅 CPU 窗口未形成时返回 200 `warming_up`；正常时返回 200 `ok`。采样失败用 `tracing::warn!` 在状态迁移时记录一次或限频记录，只含失败类别，不含路径/秘密，避免每 5 秒重复刷日志。

任务生命周期与 `server-rs/crates/server/src/main.rs` 现状一致：

- 用 `build_runtime` 收到的主 `shutdown` token（或 child token）驱动 `tokio::select!` 采样循环；
- 采样器句柄/所有权放进 `ApiRuntime` 或专用 owner struct；
- 在 `shutdown_components` 增加 `run_bounded(components_deadline, "process metrics sampler", ...)`；
- 不裸用当前未接入主流程且无界等待的 `TaskSupervisor::shutdown()`。

如同步系统调用在目标环境出现可见阻塞，再移入受控 `spawn_blocking`；首版不预设复杂调度框架。

### 5.2 Rust 版本来源与兼容

- 在 `server-rs/crates/server/build.rs` 使用 `std::env::var("RUSTC")` 取得 Cargo 实际编译器，执行 `--version`；不得从 PATH 猜测另一个 `rustc`。
- 输出 `cargo:rustc-env=DSH_CONNECT_BUILD_RUSTC=...` 与 `cargo:rerun-if-env-changed=RUSTC`。构建失败、输出为空或不以 `rustc ` 开头时直接让构建失败，不回退硬编码。
- P0 展示规则明确为取完整输出的前两段，例如把 `rustc 1.100.1 (hash date)` 规范化为 `rustc 1.100.1`；前端原样渲染并允许代码标签折行。
- `crates/server` 通过 `env!("DSH_CONNECT_BUILD_RUSTC")` 读取，并经 `AdminSettingsConfig` 注入 adapter；`cargo:rustc-env` 只对所属 package 可见，不能在 adapter 直接读取 server build script 的变量。
- 更新 `server-rs/crates/infrastructure/tests/admin_settings.rs` 中对 `rustc 1.100.1` 的硬编码断言，改为校验非空和版本形态；adapter 测试通过配置注入固定示例。
- 工具链升级仍需按发布流程同步两个 Dockerfile 的 `ARG RUST_VERSION`、`rust-toolchain.toml` 与 `Cargo.toml` 的 `rust-version`，但不再需要修改运行时代码或 Admin 文案。
- 运行时不执行 `rustc`，不依赖生产镜像安装 Rust 工具链。

### 5.3 前端刷新、竞态与过期判定

- 首次进入：并行请求 settings 与 system-metrics，分别管理 loading/error，互不阻塞。
- 自动刷新：页面可见时每 10 秒请求一次 system-metrics；使用 `setTimeout` 链，在上一轮 `finally` 后安排下一轮，禁止重叠请求。
- 手动刷新：同时刷新 settings 和 system-metrics；若指标请求在途，复用同一 in-flight Promise，或者取消旧请求后只应用最新响应，二者选一并由测试锁定，不能并发重复请求。
- 配置与指标分别维护组件级 AbortController/in-flight 状态；手动请求同样携带 signal。隐藏、卸载、角色失去权限和登出时统一 abort 并清理计时器。
- 401 交给现有全局 `onUnauthorized` 登出回调，不再重试；403 在资源区本地显示无权限，正常流程中 Auditor/Member 已被 `canView` 拦截，不发送请求。
- 404 进入「当前后端不支持」状态，在当前页面会话内停止 10 秒自动轮询；仅手动刷新或重新进入页面时再探测，避免未支持端点的后端下持续制造无效请求。
- `sampledAt` 与 `processStartedAt` 统一使用现有 `formatDateTime` 按浏览器本地时区展示；不得通过 `Date.now() - Date.parse(sampledAt)` 混用浏览器与 Server 墙钟判断过期。
- 前端记录每次成功响应到达时的 `performance.now()`。可见页内用定时器检查距最后一次成功响应的单调间隔；超过 **30 秒**才切换为「数据可能已过期」。30 秒大于 5 秒采样周期、10 秒拉取周期与正常 RTT/抖动之和。
- 单次请求失败仅显示黄色提示并保留旧值，不清空配置，也不把旧数据继续标成实时正常；超过 30 秒未成功后弱化旧值。重新可见时立即刷新。
- 首版不提供刷新频率输入框或永久配置，减少无必要设置项。

## 6. 状态与异常设计

| 状态 | 页面表现 | 禁止行为 |
|---|---|---|
| 首次加载 | 配置和资源区分别 Skeleton；已有数据时不整卡闪烁 | 不用一个 loading 清空整页 |
| CPU 采样中 | CPU 显示「—」和「采样中」，RSS/运行时长正常显示 | 不把未知 CPU 显示成 0% |
| 线程数不支持 | 线程卡显示「—」和平台不支持说明，其他指标可为 `ok` | 不显示 0，不误标为 CPU warming_up |
| 正常 | 绿色「指标可用」、采样时间、四项指标 | 不把“能取到指标”等同于所有业务健康 |
| 单次指标失败 | 保留最后成功值，黄色提示与最后采样时间 | 不清空配置，不推断 Server 已停止 |
| 持续失败/无旧值 | 资源区显示「暂不可用」和重试按钮 | 不显示演示数字代替真实值 |
| 超过 30 秒未成功 | 标签改为「数据可能已过期」，保留最后值并弱化 | 不使用浏览器/Server 墙钟差，不继续显示实时正常 |
| 后端不支持/404 | 显示中性不支持说明；其他卡片正常；停止自动轮询 | 不将其当作整页 500 |
| 401/403 | 401 统一登出；403 资源区本地提示，Server 强制鉴权 | Auditor/Member 不发送指标请求 |
| 数据库失败 | 仅数据库卡片显示失败，资源指标仍独立展示 | 不用 CPU/RSS 正常覆盖数据库异常 |

## 7. 工程改造范围与兼容边界

| 层 | 改动 | 明确不改 |
|---|---|---|
| Protocol | 增加 system-metrics path、`AdminSystemMetrics` wire schema、DTO/响应示例与扩展说明 | `AdminRuntimeSettings` 12 字段、`goVersion` 名称、healthz/readyz body |
| Rust app | 定义纯数据 `ProcessMetricsSnapshot` 与窄读取 port，供 adapter 查询当前状态 | 不创建通用 Repository，不引入事件总线，不改 domain |
| Rust protocol | 只放 camelCase serde wire DTO | 不让 infrastructure 依赖或返回 wire DTO |
| Rust infrastructure | 实现 app port；当前进程采样器、连续 CPU 状态、`SamplerState` 与快照 | 不读 DSH 文件，不采集其他进程，不访问数据库 |
| Rust adapter | 新 `admin_system_metrics` 模块；复用 `authenticate_write`，把 app 快照映射为 protocol DTO，复用 no-store/错误响应 | 不错用 `authenticate_read`，不泄露内部错误 |
| Rust server | 唯一 composition root；构建期版本注入、采样器组装、`ApiRuntime` 所有权与有界关停 | 不在 adapter 读取 server 的 build.rs env，不运行时调用 rustc |
| Admin | 动态版本标签、独立 API 类型、资源卡片、单一 in-flight、AbortSignal、可见页轮询与状态；更新 Vitest 和 Playwright mocks | 不修改真实权限，不新增重型图表库 |
| CLI | 本期可不变 | 不把 `settings get` 强行改为监控命令 |

新增公共协议路径后，同步：

- `protocol/openapi.yaml`、`protocol/schemas/v1/admin.schema.json`、`protocol/README.md`；
- Rust app/protocol/infrastructure/adapter/server 与测试；
- `apps/admin/src/api/client.ts`、设置页、Vitest 和 `apps/admin/e2e/admin.spec.ts`；
- `server-rs/README.md` 的 Admin API 列表，注明 system-metrics 为 Rust 专属扩展；
- 若引入 `sysinfo`，提交更新后的 `server-rs/Cargo.lock`。

Playwright 至少覆盖：默认 `ok` mock、`goVersion` 以 `rustc ` 开头时显示「Rust 版本」的断言、404 不支持态用例，并保持 `unexpectedRequests == []`。该端点由 `server-rs` 提供，不要求未升级的旧版本后端实现。

## 8. 分期与优先级

### P0 / 本期：真实、只读、可降级

1. 修正工具链版本标签与值显示，Rust 编译器版本改为构建期来源。
2. 新增 system-metrics 快照接口与受管理的 5 秒采样任务。
3. Admin 新增四项指标卡、10 秒可见页轮询和完整异常状态。
4. 完成权限、契约、单元、集成、Admin Vitest/Playwright 与真实容器检查。

### P1 / 后续有需求再做

- 有可靠 cgroup v2 数据时展示容器内存限额与 CPU quota 口径。
- 需要排障复盘时再增加有界历史趋势；优先评估 Prometheus/Grafana，而非在 Admin 自研长期时序存储。
- preview-worker、Connector、PostgreSQL 分别监控；不能混入当前 Server 主进程数字。
- 阈值配置、告警通知、重启进程均另行立项，不在只读设置页隐式增加。
- 采样器内部计数、快照年龄等自监控指标随 Prometheus 方案评估，不假定 P0 已有这些观测出口。

## 9. 验收标准与实施门禁

### 9.1 版本与兼容

- 后端显示「Rust 版本」和规范化后的真实构建期 `rustc` 版本（形如 `rustc 1.100.1`）。
- `/v1/admin/settings` 仍是原有 12 字段，`AdminRuntimeSettings` schema、Rust serde DTO 与 Rust adapter/Admin 测试对字段集合的断言一致通过。
- 工具链升级后无需修改运行时代码或 Admin 文案硬编码。

### 9.2 指标正确性

- CPU 在连续样本形成前为 `null`；形成后公式、字段范围和 Tooltip 一致，`logicalCpuCount` 与实际分母严格相同。
- 非有限 CPU 结果、零 CPU 分母、错过采样周期均进入明确失败/重采路径，不产生 500 序列化异常或伪 0。
- 持续 CPU 压测时指标上升，空闲后下降；至少与一次独立系统观测做趋势对照，不只断言字段存在。
- RSS 使用字节并通过二进制单位格式化；`uptimeSeconds` 与同一快照时间差一致，进程重启后启动时间改变。
- 多浏览器并发读取共享同一采样器，不增加采样次数，不互相等待。
- 最新采样失败、任务终止或服务端快照超过 15 秒时返回 503，不能无限重放旧的 `200 ok`。

### 9.3 权限与异常

- Owner/Admin/Bootstrap 200；Auditor/Member 403；无/错 token、Mobile access token、Connector device token 401。
- 401、403、纯文本 404、503、warming_up、threadCount=null、30 秒未成功均有前端测试。
- 响应与日志不包含 token、数据库 URL、命令行、环境变量、路径或会话内容。
- 未提供 system-metrics 的旧版本后端与 health-only 模式下，配置页不发生未捕获异常，也不会持续轮询不支持的指标端点。

### 9.4 刷新与视觉

- 页面可见时按设计刷新；隐藏、卸载和登出后无继续轮询；手动与自动请求不会重叠。
- 手动刷新同时更新配置和指标；自动刷新不触发数据库探测。
- 桌面四列、窄屏两列、手机单列均无横向溢出；卡片头允许换行，指标说明底部对齐且小屏可换行。
- Tooltip、加载和错误文字可读；原型图内明确标注演示数据。
- 保留现有敏感字段白名单测试，确保意外返回的秘密不会渲染。

### 9.5 后续实施时的必跑验证

1. `make check-server-rs`：格式、Clippy、PG-only 依赖与 `cargo test --workspace --locked`；按 CI 口径提供 PostgreSQL 18 的 `DSH_CONNECT_TEST_DATABASE_URL` 并设置 `DSH_CONNECT_REQUIRE_PG=1`，确保 PG 集成测试未跳过（覆盖 settings、system-metrics 与 Rust 路由/中间件测试）；确认提交更新后的 `Cargo.lock`。
2. 协议一致性核对：确认 `protocol/openapi.yaml`、`protocol/schemas/v1/admin.schema.json` 与 `server-rs/crates/protocol/src/admin_settings.rs`、`admin_system_metrics.rs` 的字段集合一致（`make check-server-rs` 不直接解析 OpenAPI YAML，不能把它当作 YAML 校验证据）。
3. `make test-admin`、`npm --prefix apps/admin run build`、`make test-admin-e2e`：覆盖类型、Vitest、生产构建和更新后的 Playwright mocks。
4. 在目标 Alpine 容器以非 root、`cap_drop=ALL`、只读 rootfs 条件验证自身 CPU/RSS 读取，并执行 warming_up、CPU 压测趋势、采样失败和关停验证。

跨组件链路可运行 `make test-e2e`（构建 Rust Server 并执行 Connector Host 仿真 E2E，详见 [CI/CD 与发布运维](11-ci-cd.md)）；它不直接覆盖 Admin 资源卡片或 `system-metrics` 采样正确性，后者以上述 Rust HTTP 集成测试与 Admin E2E 为准。未实际执行真实 Host、ARM64、公网或长稳验证时，继续明确保留为未验收项。

## 10. P0 可观测性与验证边界

P0 只承诺现有能力能够支撑的观察方式：

- 通过结构化 access log 按 `route=/v1/admin/system-metrics` 统计状态码与耗时；日志不含 query、Header、正文或原始资源 ID，详见[配套技术选型](26-rust-observability-technology-selection.md)。
- 通过采样器状态迁移/限频 `tracing::warn!` 发现持续采样失败，不虚构已有自指标上报。
- 上线实测资源接口延迟、快照更新与采样开销，并结合容器平台观测 Server 自身 CPU/RSS，避免监控本身成为负担。
- 请求成功率看板、连续失败计数、采样器存活与历史快照年龄等指标，如需长期留存和告警，并入 P1 可观测方案，不在 P0 宣称已经具备。

## 11. 实施结果与验证记录

方案已落地：Rust 构建期工具链版本、system-metrics 采集/快照/接口、Admin 四项指标与完整状态，以及主 Server 结构化日志、MatchedPath 和 `http_request_id` 均已接入真实代码。

已实际执行：

- `make check-server-rs`：格式、全 workspace Clippy、PG-only 依赖、workspace 测试与文档测试通过。
- 真实采样器 HTTP 集成、warming_up/503/关停、真实 PG18 settings、Server 信号/关停与真实中间件层组合测试通过。
- Admin typecheck、生产构建通过；Vitest 在**默认 5 秒超时**、`--maxWorkers=2` 下 19 文件、85/85 通过；系统 Chrome Playwright 15/15 通过。

保留的验证边界：

- 默认无参数 `npm test` 在共享机器高负载、19 worker 下仍有 1 个未修改的 PoliciesPage 用例触发 5 秒超时（84/85）；未修改全局超时配置，降低 worker 后同一默认时限全部通过。
- 未执行真实 Linux/Alpine 非 root、`cap_drop=ALL`、只读 rootfs 下的指标检查，未做 CPU 压测趋势、休眠唤醒、ARM64、公网或长稳验收。
- Admin E2E 使用真实浏览器与 mock API，不等于真实运行 Rust Server 的跨进程浏览器联调。

上述未覆盖项不得因静态检查、模拟接口或已有局部测试结果而被描述为通过。

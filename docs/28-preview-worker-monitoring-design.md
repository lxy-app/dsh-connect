# Preview Worker 服务监控产品与架构方案

- 文档状态：方案与原型（已实施；验证记录见文末）
- 日期：2026-12-27
- 关联方案：[Server 进程监控](25-admin-rust-runtime-metrics-design.md)、[可观测性技术选型](26-rust-observability-technology-selection.md)
- 详细技术设计：[Preview Worker 监控详细技术设计](29-preview-worker-monitoring-technical-design.md)
- 高保真原型：[HTML](../prototype/previews/admin-preview-worker-metrics.html) / [PNG](../prototype/previews/admin-preview-worker-metrics.png)
- 原型数据：全部为演示数据，非真实 Server 或 Worker 采样

## 0. 结论先行

1. 在现有「Server 资源占用」之后新增独立的 **「Preview Worker 资源与任务」**卡片，不把 Worker 指标混入 Server 进程。
2. 采用 **Worker 自采集 → Server 管理端聚合 → Admin 独立轮询**：Worker 新增内网 Bearer `GET /internal/metrics`，Server 新增 Owner/Admin 只读 `GET /v1/admin/preview-worker/metrics`，Worker 不对公网或 Admin 直接开放。
3. 主指标为 CPU、RSS、处理中任务、排队任务；次级信息为 Worker 版本、运行时长、线程数和启动时间。
4. **CPU/RSS 只代表 Worker 主进程，不含 LibreOffice 子进程。** 转换高负载时主进程指标可能仍然较低，因此必须同时展示处理中/排队任务，不能用主进程低 CPU 误判转换链路空闲。
5. 处理中/排队来自 Worker 内新增的 RAII + 原子计数；Semaphore 只能提供剩余许可，无法推导等待队列长度。
6. 未配置、Worker 不支持、Worker 暂不可用是三种不同状态；未配置时明确提示 **PDF 原文件预览不受影响**。
7. P0 不做 LibreOffice 进程树资源聚合、多 Worker 聚合、历史趋势、转换成功率、告警或远程进程控制。

## 1. 当前工程事实

- Worker 是独立 Rust crate 和独立容器，主 Server 只通过内网 HTTP 调用 `/convert`，LibreOffice 不进入主 Server 进程。
- Worker 当前仅提供 `/healthz` 与 `/convert`；`DSH_CONNECT_PREVIEW_WORKER_TOKEN` 必填，转换使用 Bearer 鉴权。
- Worker 使用 `Semaphore` 限制并发，默认 2、允许 1–64；许可在输入写入前获取，并覆盖输入落盘、LibreOffice 转换、PDF 读取和取消清理。
- 当前没有进程指标接口，也没有 active/queued 计数。仅读 `available_permits()` 无法得到准确的等待队列数量。
- Server 已有 system-metrics 的后台采样、快照健康、权限和 Admin 轮询实现，可复用其指标口径与交互经验。
- Compose Worker 位于 `internal: true` 的 `preview-internal` 网络，不发布宿主端口；`office-preview` profile 默认不启动。
- Server 未配置 Worker 时，PDF 直出仍可用，只有 Office 转换返回 `preview_unavailable`。
- 仓库仍可能使用不包含新内部接口的旧 Worker；已鉴权后的 `/internal/metrics` 404 应映射为「不支持」，不能冒充真实指标。

## 2. 用户问题与核心场景

### 2.1 目标用户

Owner/Admin 在文档预览变慢、转换积压或 Worker 容器异常时，需要判断：

- Worker 是否配置、是否提供监控、能否返回真实采样；
- 当前主进程 CPU/RSS 与运行时长是否异常；
- 是否有任务正在占用转换槽位，是否有任务等待；
- 当前 Worker 是否刚重启，是否支持本次监控接口。

### 2.2 核心场景

1. **日常巡检**：在同一系统设置页分别查看 Server 与 Worker，不需要进入容器执行命令。
2. **转换积压**：处理中达到并发上限且排队增加时，优先判断为 Worker 槽位压力，而不是仅看主进程 CPU。
3. **未启用 Office 预览**：看到「未配置 Worker」，同时知道 PDF 原文件预览仍可用。
4. **容器未启动/网络异常**：看到「Worker 监控暂不可用」，并提示检查 `office-preview` profile、内网连通与 Token 配置。
5. **版本回退**：旧 Server 或旧 Worker 不支持时显示稳定降级状态，不影响 Server 配置、Server 指标和数据库健康。

### 2.3 成功标准

- 指标对象、统计范围、采样时间和任务口径均可解释。
- 任意请求取消、超时、断连或 panic 后，处理中/排队计数最终都能回收。
- Worker 失败不会污染 Server 指标状态；Worker 上游 401 不会导致 Admin 自身会话被登出。
- 未配置/不支持状态不产生无意义的永久自动请求。

## 3. 页面与原型

### 3.1 信息架构

```text
系统设置
├── Server 运行配置（保持现状）
├── Server 资源占用（保持现状）
├── Preview Worker 资源与任务（新增）
│   ├── 独立服务 · 当前 Worker 进程
│   ├── 指标可用 / 采样中 / 排队中 / 暂不可用 / 未配置 / 不支持
│   ├── CPU 使用率
│   ├── 内存占用 RSS
│   ├── 处理中任务 / 并发槽位
│   ├── 排队任务
│   ├── Worker 版本、运行时长、线程数、启动时间
│   └── 统计口径与转换健康边界
├── 数据库健康（保持独立）
└── 尚未接入的能力（保持现状）
```

![Preview Worker 监控效果图](../prototype/previews/admin-preview-worker-metrics.png)

### 3.2 指标优先级

| 层级 | 指标 | 产品理由 |
|---|---|---|
| 主指标 | CPU 使用率 | 判断 Worker 主进程 CPU 趋势；按同一 `sysinfo` CPU 数归一化 |
| 主指标 | 内存 RSS | 判断 Worker 主进程常驻物理内存；不推断容器限额 |
| 主指标 | 处理中任务 / 槽位 | 反映已占槽位的上传、转换、读取和取消清理 |
| 主指标 | 排队任务 | 直接反映等待并发槽位的任务压力 |
| 次级信息 | Worker 版本 | 判断是否支持内部监控接口及当前运行包版本 |
| 次级信息 | 运行时长/启动时间 | 识别重启和运行周期 |
| 次级信息 | 线程数 | 辅助运行时诊断；平台不支持时显示 `—` |

「处理中」不能改名为「LibreOffice 转换中」：槽位在转换前输入写入和转换后结果读取期间也会被占用。

### 3.3 推荐文案

| 场景 | 文案 |
|---|---|
| 正常 | 指标可用；每 10 秒自动刷新；采样于 HH:mm:ss |
| 主进程范围 | CPU/RSS 仅统计 Worker 主进程，不含 LibreOffice 子进程 |
| 处理中 Tooltip | 已占用并发槽位的任务，包括输入落盘、文档转换、结果读取与取消清理 |
| 排队 Tooltip | 已通过 Worker 请求校验、正在等待并发槽位的任务数 |
| 未配置 | 未配置 Office 转换 Worker；PDF 原文件预览不受影响 |
| 不支持 | 当前 Server 或 Worker 不支持进程资源监控，可手动重新检测 |
| 暂不可用 | Worker 监控暂时不可用；Server 指标与数据库状态不受影响 |
| 恢复提示 | 检查 office-preview profile、Server–Worker 内网连通和 Token 配置 |
| 健康边界 | 指标可用不代表每一次文档转换均成功 |

## 4. 指标与采集口径

| 字段 | 类型 | 定义 |
|---|---|---|
| `status` | `ok \| warming_up` | 仅描述采样状态，不是转换成功率或完整服务健康 |
| `workerVersion` | string | Worker 构建包版本，如 `0.4.1`，来自 `CARGO_PKG_VERSION` |
| `sampledAt` | date-time | 后台采样器写入不可变快照的时间，handler 不重写 |
| `processStartedAt` | date-time | 当前 Worker 主进程启动时间 |
| `uptimeSeconds` | integer | 同一快照时刻计算的非负运行秒数 |
| `cpuUsagePercent` | number/null | 与 Server 相同的归一化口径；首次窗口为 null |
| `logicalCpuCount` | integer | 与 CPU 计算完全相同的 `system.cpus().len()` |
| `memoryRssBytes` | integer | Worker 主进程 RSS 字节，不含 Swap、VSZ 或 LibreOffice |
| `threadCount` | integer/null | Worker 主进程线程数；macOS 等平台不支持时为 null |
| `sampleWindowMs` | integer/null | 单调时钟实测采样窗口；warming_up 时为 null |
| `activeJobs` | integer | 当前已占槽位任务数，必须满足 `0 <= activeJobs <= maxConcurrency` |
| `queuedJobs` | integer | 当前正在等待槽位的任务数，允许非负整数 |
| `maxConcurrency` | integer | Worker 当前生效的并发槽位数，默认 2 |

`activeJobs + queuedJobs` 不是原子事务快照，不能因两个独立原子值在极短窗口内出现组合抖动而误判服务失败。每个字段必须单独合法；不增加无意义的总和一致性断言。

多副本/负载均衡下，一次响应只代表被命中的 Worker 实例。P0 按当前单 Worker 配置设计，不把多次轮询的不同实例拼成聚合值。

## 5. 总体架构与模块边界

```text
Admin（Owner/Admin）
  │ GET /v1/admin/preview-worker/metrics（每 10 秒，页面可见时）
  ▼
Rust Server adapter：authenticate_write
  │ 应用层窄端口
  ▼
infrastructure PreviewService / Worker HTTP client
  │ GET {preview_worker_url}/internal/metrics
  │ 原 Bearer Token、禁重定向、no_proxy、2 秒总超时、64 KiB 响应上限
  ▼
Preview Worker
  ├── 共享进程采样器（5 秒 + watch 最新状态）
  └── activeJobs / queuedJobs 原子计数
```

### 5.1 共享进程采集 crate

现在已有 Server 与 Worker 两个真实消费者，建议新增 **零 Server 内部依赖的叶子 crate** `crates/process-metrics`：

- 仅依赖 `sysinfo`、`time`、`tokio`、`tokio-util` 和必要的 tracing。
- 放纯数据快照、长生命周期采样器、Handle/Reader、CPU 归一化、RSS/线程读取、15 秒过期与关停逻辑。
- 不依赖 Server app/domain/adapter/infrastructure，不包含 Axum 或 wire DTO。
- Server app 可 re-export 快照并保留窄 `ProcessMetricsSource`；infrastructure 用薄 newtype 实现该 port，避免孤儿规则问题。
- Server 现有 API 不变；Worker 使用同一锁定 sysinfo 版本，避免复制约数百行 CPU/生命周期逻辑后漂移。
- Worker 仍是独立 composition root，不反向组装 Server 业务层。

Worker main 持有采样器 Handle，reader 通过 `Worker::builder`/构造函数注入；关停时以子 token 停止，并纳入现有 10 秒总预算。

### 5.2 Worker 内部接口

`GET /internal/metrics`

- 复用 `/convert` 的 Bearer Token 和常量时间比较，鉴权失败不读取指标。
- handler 只读后台缓存，不在请求中新建 `System`、不等待下一次采样。
- 200 返回真实 `ok`/`warming_up`；采样失败、任务终止或快照超过 15 秒返回 503。
- 所有响应 `Cache-Control: no-store`。
- `/internal/metrics` 的 405 必须返回 `Allow: GET, HEAD`，不能落入当前非 healthz 一律 POST 的硬编码。
- Go Worker/旧 Rust Worker 对该路径返回 404；差分测试不能要求旧实现出现新路由。
- 不返回文件名、附件 ID、任务 ID、命令行、环境变量、路径、Token 或转换正文。

### 5.3 Server 聚合接口

`GET /v1/admin/preview-worker/metrics`

- 仅 `api_enabled=true` 的 Rust Server 提供；Go Server/health-only 保持路由级纯文本 404。
- 先执行 Admin 自身 `authenticate_write`，再读取 Worker；Admin 自身失效仍返回 401。
- adapter 不直接依赖 infrastructure；通过应用层窄端口/闭包由 server main 注入 PreviewService 能力。
- Worker 基础 URL 从已校验的 `preview_worker_url` 派生 `/internal/metrics`，不能在已拼接的 `/convert` 后二次拼接，也不新增重复 TOML 配置。
- 使用现有禁重定向/no_proxy client，并显式设置 **2 秒请求总超时**；不能复用 90 秒转换超时作为监控等待时间。
- 响应体设置如 64 KiB 上限，按 typed struct 解析并校验关键字段。
- 上游解析采用向前兼容策略，不因 Worker 未来新增字段立即失败；对 Admin 输出则使用严格 DTO，schema 为全 required、`additionalProperties: false`。
- 不透传上游 body、状态码、URL 或错误原文。

## 6. 公共响应与兼容语义

采用 200 裸 JSON 判别联合，避免把正常未配置或旧 Worker 不支持误作持续故障：

### 已配置且支持

```json
{
  "status": "ok",
  "workerVersion": "0.4.1",
  "sampledAt": "2026-12-27T04:34:08Z",
  "processStartedAt": "2026-12-24T20:16:42Z",
  "uptimeSeconds": 202646,
  "cpuUsagePercent": 6.4,
  "logicalCpuCount": 8,
  "memoryRssBytes": 134846669,
  "threadCount": 18,
  "sampleWindowMs": 5002,
  "activeJobs": 1,
  "queuedJobs": 0,
  "maxConcurrency": 2
}
```

`warming_up` 使用同一完整字段结构，但 `cpuUsagePercent=null`、`sampleWindowMs=null`，其他字段仍为真实值。

### 未配置

```json
{"status":"not_configured"}
```

Server 未配置 URL/Token 时不发上游请求。

### 不支持

```json
{"status":"unsupported"}
```

已鉴权 Worker 对 `/internal/metrics` 返回 404 时使用，表示旧版或不包含该扩展的 Worker。

### 暂不可用

Worker 401/403、连接失败、超时、5xx、非法响应或 Worker 采样 503 均由 Server 转换为：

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

**Worker 上游 401 不能直接透传到 Admin**：现有客户端会把非白名单 401 当作 Admin 会话失效并触发全局登出。上游认证错误必须转化为 503，Token 修正后后续轮询可自愈。

OpenAPI/JSON Schema 使用 `oneOf` 表达完整指标、`not_configured`、`unsupported` 三类 200 响应；每个分支字段全 required、`additionalProperties: false`，并保留 warming_up 双 null 不变量。

## 7. 任务计数的准确插入点

在 Worker `execute` 内、完成 `/convert` 的鉴权与输入校验之后插桩；非法请求不计入任务。

### queuedJobs

- 在 `acquire_owned()` 的 timeout 等待开始前加 1。
- 使用 RAII Guard 的 Drop 减 1，覆盖获得槽位、等待超时、Semaphore 关闭和 HTTP future 被 drop。
- 获得槽位时先结束 queued Guard，再增加 activeJobs。
- 禁止在 `.await` 返回后手写唯一的减计数路径，否则断连取消会泄漏计数。

### activeJobs

- 获取 permit 后加 1，定义为持槽在途作业。
- 递减 Guard 与 `_permit` 一起 move 进 `tokio::spawn` 的任务，随槽位最终释放。
- 覆盖输入落盘、LibreOffice 转换、PDF 读取和取消清理。
- 禁止在 `conversion.await` 后直接减：HTTP 断连可能只 detach JoinHandle，而后台转换与槽位仍在运行。

使用 `AtomicUsize` 与 RAII Guard；测试必须覆盖等待、执行、取消、超时、断连和任务 panic 后的最终回收。

## 8. Admin 状态机与刷新

- Server 与 Worker 指标使用独立 state、AbortController、in-flight Promise、计时器和最后成功单调时间。
- 首次与手动刷新并行读取 settings、Server metrics、Worker metrics，互不清空对方卡片。
- Worker 页面可见时每 10 秒读取；隐藏、卸载、失去权限时 abort 并清理计时器。
- `not_configured` / `unsupported` 设置统一停止标记，同时阻止周期轮询和重新可见时的自动补拉；手动「重新检测」允许单次请求。
- 只有返回 `ok` / `warming_up` 才清除停止标记并恢复自动轮询。
- 503 有旧值时保留并显示黄色警告，距最后成功响应超过 30 秒后标记过期；无旧值时显示不可用与重试。
- `warming_up` 属于成功响应，应更新最后成功时间。
- 对 status 和关键数值做前端运行时校验；现有 `request<T>` 的类型断言不等于运行时校验，非法值不进入页面状态。
- 增加约 5 秒前端兜底 abort，避免 Server 请求卡死导致 in-flight Promise 永久阻塞后续轮询。
- 桌面四列、窄屏两列、手机单列；长版本和时间允许换行，卡片标题不被裁切。

## 9. 状态与异常矩阵

| 状态 | Worker 卡片 | 自动轮询 | 其他区域 |
|---|---|---|---|
| 首次加载 | Skeleton，不显示旧演示数字 | 首次请求 | 不受影响 |
| 正常 | 指标可用与真实采样时间 | 10 秒 | 独立 |
| warming_up | CPU/窗口显示采样中，其余真实值 | 继续 | 独立 |
| 槽位已满且有排队 | 任务区突出排队；指标状态仍可与任务压力分开 | 继续 | 独立 |
| 未配置 | 未配置 + PDF 不受影响 | 停止，手动重探 | 独立 |
| Server/Worker 不支持 | 不支持 + 手动重新检测 | 停止，手动重探 | 独立 |
| Worker 连接/认证/采样失败 | 有旧值则保留并警告，无旧值显示暂不可用 | 继续 | 不影响 Server/DB |
| 超过 30 秒未成功 | 数据可能已过期并弱化旧值 | 继续 | 独立 |
| Admin 401/403 | 沿用全局登出/本地无权限 | 停止 | 按现有权限规则 |
| Worker 重启 | 新启动时间与运行时长可观察 | 继续 | 不伪造连续性 |

## 10. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| 不含 LibreOffice 导致低估转换资源 | 主进程指标可能看起来很低 | 页面明确口径；以 active/queued 辅助；P1 评估进程树/cgroup |
| active/queued 在取消路径泄漏 | 长期显示虚假积压 | RAII Guard + 后台任务持有 + 定向故障测试 |
| 共享 crate 抽取影响现有 Server | 既有指标回归 | 保持 Server API 不变，复用现有测试与真实进程验收 |
| 监控复用 90 秒转换超时 | Admin 请求长时间卡住 | 独立 2 秒上游超时与约 5 秒前端兜底 |
| 上游 401 触发 Admin 登出 | 错误配置干扰管理员会话 | Server 消化为 503，不透传状态码 |
| Worker 未随 profile 启动 | 无容器/无日志，误判未配置 | 以 Server 配置区分未配置与不可用，并提示检查 profile |
| 多 Worker 负载均衡 | 不同轮询命中不同实例 | P0 明确单实例口径；多实例发现/聚合另行设计 |

## 11. 分期实施

### P0：当前方案

1. 抽取零内部依赖的共享进程采样 crate，保持 Server 现有契约。
2. Worker 新增采样器、内部 metrics、任务计数、405/鉴权/关停与故障测试。
3. Server 新增窄端口、Worker client 聚合、公共 endpoint 和 OpenAPI/Schema。
4. Admin 新增独立卡片、状态机、轮询、运行时校验和 Vitest/Playwright。
5. 真实 Compose 使用 `office-preview` profile，在非 root、只读 rootfs、`cap_drop=ALL` 下验证 Worker 指标和优雅关停。

### P1：有明确需求再做

- LibreOffice 进程树或 Worker cgroup 整体 CPU/RSS。
- 多 Worker 实例发现、逐实例卡片和聚合。
- 历史趋势、转换耗时、成功/失败率与告警。
- Prometheus/OpenTelemetry 和统一日志平台。
- 远程重启、清空队列或修改并发等写操作不进入当前只读页面。

## 12. 验收标准

### 指标与故障

- CPU/RSS/启动时间与 Server 使用同一口径；Worker 首窗口不伪造 0%。
- activeJobs 永不超过 maxConcurrency，queuedJobs 非负；所有取消/超时/断连路径最终回收。
- 处理中明确包含上传/转换/读取/清理，不误称为仅 LibreOffice 转换。
- Worker 采样失败、终止和快照过旧不会无限返回旧 200。
- 未配置时不发上游请求；旧 Worker 404 映射为 unsupported；上游 401 不触发 Admin 登出。

### 接口与安全

- Owner/Admin/Bootstrap 可读取；Auditor/Member 403；无/错/Mobile/Connector token 401。
- 响应严格符合 oneOf schema，200 与错误均 no-store；Worker 上游新增可选字段不会破坏向前兼容解析。
- 监控请求不排队等待转换槽位，不访问业务数据库，不泄露内部 URL、Token、路径、文件或任务内容。
- Go Server/health-only/旧 Worker 均有明确降级，不影响 PDF/Office 既有错误语义。

### Admin 与验证

- 覆盖正常、warming_up、排队、未配置、不支持、503、401/403、30 秒过期、隐藏/卸载和手动重探。
- 更新 Playwright 默认 mock 与 `unexpectedRequests=[]`，验证 Worker 失败不影响 Server 卡片。
- 运行 `make check-server-rs`、Admin typecheck/build/Vitest/E2E，以及按协议影响执行真实 Rust 跨组件检查。
- 真实 Compose 验证至少覆盖 Worker 未启动、正常、处理中、排队、取消清理、错误 Token 和 SIGTERM；未实际执行的环境不得标为通过。

## 13. 原型交付边界

方案、独立 HTML 原型和 PNG 效果图均已落地为生产实现；原型已渲染桌面与 600px 单列布局，图中指标均为演示数据。实际验证记录见文末。

## 14. 实施与验证记录

已完成共享 process-metrics crate、Worker 内部指标与任务计数、Server 聚合端点、Admin 独立卡片和专用轮询，以及 Dockerfile/Compose 验证接线。

已实际执行并通过：

- `make check-server-rs`：格式、全 workspace Clippy、PG-only 依赖、单元/集成/真实二进制与文档测试全部通过。
- Worker 全量测试连续多轮通过，覆盖鉴权、405、 warming_up、上传/转换/读取、取消/超时/断连/panic 后的任务计数回收，以及真实旧 Worker 差分。
- Server 上游聚合测试覆盖未配置零请求、旧 Worker 404、上游 401/403/5xx、重定向、2 秒超时、64 KiB 边界、非法响应和向前兼容字段。
- 真实 Rust Server 二进制 + 独立 PG18 + mock Worker 验证公共路由、真实 Owner 登录、Server 指标独立性和版本组合降级。
- Admin typecheck、生产构建通过；rebase 到最新 `v0.4` 后，Vitest 在默认超时、2 worker 下 136/136 通过；系统 Chrome E2E 22/22 通过。
- 真实 Compose `office-preview` 在最新 `v0.4` 上复验：Server、Worker、Admin 均健康；Worker 内网鉴权与真实进程快照、Server 直访和 Admin Nginx 代理指标均通过。Server SIGTERM 259ms、Worker SIGTERM 166ms，均为 exit 0；临时容器、网络和数据卷已清理。

验证边界：

- Admin 浏览器 E2E 使用 mock API；真实 Compose 验证的是直访/代理 API，不等于真实浏览器连接真实 Server 的完整视觉联调。
- 未执行 CPU 压测趋势、休眠唤醒、ARM64、公网、长稳或多 Worker 实例验收。
- Worker 主进程指标不含 LibreOffice 子进程，不能据此宣称整个转换容器的资源占用已覆盖。

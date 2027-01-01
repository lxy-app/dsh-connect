# Connector 适配 DSH 0.4.1-alpha.1 升级方案

- 文档状态：P0 / P1 已实施并通过分层验证；真实 DSH 安装与 Agent 闭环验收未执行
- 版本：v1.0
- 日期：2027-01-01
- 适用范围：`connector/dsh-plugin`、`protocol/`、`server-rs/`、`apps/mobile-shared/`、`apps/mobile/`、`apps/mobile-harmony/`
- 上游：[dsh-v0.4.1-alpha.1 发布日志](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.1-alpha.1)
- 关联文档：`docs/02-product-design.md`、`docs/04-implementation-roadmap.md`、`protocol/README.md`

## 0. 结论与已定决策

| 项 | 决定 |
|---|---|
| Connector 版本 | `0.4.2`（`package.json` 与 `src/index.ts` 的 `VERSION`） |
| DSH 兼容范围 | `engines.dsh: ^0.4.1-alpha.1`，放弃 DSH 0.4.0 及更早 |
| 会话预设 | 纳入 P1：创建路径 `standard` / `ptc`；读取路径 `standard` / `cordis` / `ptc`，`cordis` 只为升级前已存在的会话保留；`cordis` 创建在 Connector 侧失败关闭 |
| 提问 `timeout` 变体 | 留在桌面，不转发手机 |
| 实施顺序 | P0（Connector 0.4.2）→ 隔离 profile 真实 DSH 验收 → P1（协议 / Server / Connector / Mobile 同步） |

Server 与 Mobile 的版本号随发布流程确定，本方案不预设。

## 1. 现状与核查证据

### 1.1 版本门禁

- 运行中的 DSH 为 `0.4.1-alpha.1`（`cordis_inspect` 的 `Runtime.getVersion`）。
- `connector/dsh-plugin/package.json` 的 `engines.dsh` 为 `^0.4.0-alpha.1`。用 DSH 自带的 `semver` 实测 `satisfies('0.4.1-alpha.1', '^0.4.0-alpha.1')` 为 `false`：区间内没有与 `0.4.1` 同三元组且带预发布标签的比较项。
- profile `web` 以 `link:` 引用本地 Connector 并列入 `dsh.profile.bundles`，按规则会被跳过。未读取启动日志确认（`plugin_manager` 需要审批）。

### 1.2 编译期

用 `0.4.1-alpha.1` 的 `@deepseek-ai/dsh-api-session-controller`、`dsh-api-settings-controller`、`dsh-system-prompt`、`dsh-workspace`、`cordis` 类型，对 Connector 的 `src` 与 `test` 做临时 `tsc` 检查（仓库外临时目录，已清理）：0 错误，与 `0.4.0-alpha.1` 基线一致，`test/dsh-0.4-contract.test.ts` 的编译期断言全部通过。

### 1.3 Host 契约差异

| 面 | 0.4.0-alpha.1 | 0.4.1-alpha.1 | 影响 |
|---|---|---|---|
| `engines.dsh` | `^0.4.0-alpha.1` | 需要 `^0.4.1-alpha.1` | bundle 被跳过 |
| `agentPresets` | `recompose` | `select(agent, id)` | Connector 不调用，无影响 |
| `sessionController.create` | 回显请求的 preset | `resolve` 后回显 canonical id，`cordis` 归一为 `standard` | 显式 `cordis` 回显不一致 |
| 预设目录 | `standard`、`cordis` | `ptc`（默认）、`chat`、`standard`（`availability: legacy`）、`minimal`（hidden）；`cordis` 是 `standard` 的别名 | 默认新会话是 `ptc` |
| `user-questions/request` | `wait?` | `wait?` 与 `timeout: { id }` 互斥 | 新变体未被识别 |
| `SessionState` | `queue`、`running` | 增加 `cursor`、`active`、`pendingInput` | 兼容，队列 `placement` 不变 |
| `SessionPromptValue` | `accepted` | `accepted: true`、`admitted?` | 空闲时可能直接进入 step admission |
| `sessionController.resumeQueue` | 无 | 新增 | 未使用 |
| `turn/end` | `{ turn }` | `{ turn, reason }` | Connector 只用事件存在性 |
| `approval/request` | waterfall | 签名不变 | 无 |
| Cordis | `ctx.effect` 等 | `ctx.effect` 仍在；非 live fiber 注册抛 `FiberError('NOT_LIVE')` | 卸载竞态需要兜底 |

### 1.4 尚未核实

- 启动日志中的跳过原因。
- `projections().values.agentPreset` 对升级前的 `cordis` 会话返回日志原始 ID 还是 canonical ID。按 `presetForSession` 与 Remote schema 的描述应为日志原始 ID，实施时用真实 Host 确认。
- `timeout` 变体到点时 `request.signal` 是否 abort。
- 真实 DSH 闭环（配对、创建、prompt、`turn/end`、队列、审批、模型）尚未执行。

## 2. P0：Connector 0.4.2

### 2.1 版本与依赖

- `package.json`：`version` 改为 `0.4.2`；`engines.dsh` 改为 `^0.4.1-alpha.1`；四个 DSH devDependencies 改为 `0.4.1-alpha.1`；`peerDependencies` 的 `@deepseek-ai/cordis` 改为 `~4.3.1-alpha.1`。
- `src/index.ts` 的 `VERSION` 改为 `0.4.2`。
- 用 npm 刷新 `package-lock.json`，不要生成 `pnpm-lock.yaml`。
- `src/host-api.ts` 顶部注释与契约测试名称从 0.4.0 改为 0.4.1。

### 2.2 `cordis` 创建失败关闭

- `src/lib/host-session-adapter.ts` 的 `create()`：在调用 `controller.create` 之前校验 `agentPreset`，只接受 `standard`，其余（含 `cordis`）返回 `unsupported_parameter`。不调用 Host，避免留下孤儿会话，也不静默映射为 `standard`。
- `preset.get()` 保持只认 `standard` 与 `cordis`；`ptc` 仍返回 `status: unknown`，直到 P1 与 Server 一起放宽。

### 2.3 提问 `timeout` 变体

- `src/lib/interaction-bridge.ts` 的 `#relayQuestion`：当 `request.timeout !== undefined`，或 `wait` 不是 `{ callId }` 形状时，`#skip('question', 'unsupported-question-shape', …)` 并 `next()`，桌面原生提示保持。
- 补单测：`timeout` 变体不产生 `interaction.request` 事件，也不打开 pending。

### 2.4 生命周期兜底

- `InteractionBridge.attach()` 给 `ctx.on` 加 try/catch：失败时记一条 info（Host 正在卸载）并保持桌面链路。`src/index.ts` 的自动启动已有 try/catch。

### 2.5 契约测试

- `test/dsh-0.4-contract.test.ts` 改为 0.4.1：新增 `SessionState`（`cursor`、`active`、`pendingInput`）、`SessionPromptValue.admitted`、`SessionFollowRequest.activate` 的编译期断言。
- 新增 `cordis` 创建被拒绝、`timeout` 变体留在桌面的单测。

### 2.6 P0 验证

- `npm --prefix connector/dsh-plugin run typecheck`、`npm --prefix connector/dsh-plugin test`（需要 Node `^24.22.3 || >=26.13.1`，本机用 fnm 的 v26.15.1）。
- `make test-connector`、`make test-e2e`。

## 3. P1：协议 v1 扩展 `ptc`

### 3.1 语义

- 创建：省略表示跟随桌面默认（现在通常是 `ptc`）；显式 `standard`（传统模式）或 `ptc`（智能体模式）。
- 读取：`status=ready` 返回 `standard`、`cordis` 或 `ptc`；`cordis` 只出现在升级前创建的会话上。
- 不暴露 `chat` 与 `minimal`。

### 3.2 协议

- `protocol/schemas/v1/commands.schema.json` 的 `SessionCreateParams.agentPreset` 枚举改为 `["standard", "ptc"]`。
- `protocol/schemas/v1/mobile.schema.json`：创建请求枚举改为 `["standard", "ptc"]`；`preset` 响应枚举改为 `["standard", "cordis", "ptc"]`。
- `protocol/openapi.yaml` 的两处描述、`protocol/README.md` 的两段、`docs/02-product-design.md` 的会话模式段。

### 3.3 Server

- `server-rs/crates/adapter/src/sessions.rs`：allowlist 改为 `standard` / `ptc`；`cordis` 返回 400 `invalid_request` 并更新文案。
- `server-rs/crates/app/src/prompt.rs`：同样的 allowlist 与文案。
- `server-rs/crates/protocol/src/mobile_controls.rs` 的 `is_valid_for`：`ready` 接受 `standard`、`cordis`、`ptc`。
- `server-rs/README.md` 的对应描述；不改 canonicalization，若 golden 夹具覆盖 `agentPreset` 则按现有规则补例。
- 验证：`make check-server-rs`。

### 3.4 Connector

- `src/types.ts`：创建用 `SessionAgentPreset` 改为 `'standard' | 'ptc'`；读取 DTO 单独放宽为 `'standard' | 'cordis' | 'ptc'`。
- `src/lib/host-session-adapter.ts`：`create()` 接受 `standard` 与 `ptc`；`preset.get()` 的 `ready` 接受 `standard`、`cordis`、`ptc`。
- `test/model-selection.test.ts`、`test/host-session-adapter.test.ts`、`test/command-handler.test.ts`、`test/server-e2e.ts` 的预设用例同步。

### 3.5 Mobile

- `apps/mobile-shared/types/mobile.ts`：`MobileAgentPreset` 改为 `'standard' | 'ptc'`；`MobileSessionPreset.agentPreset` 改为 `'standard' | 'cordis' | 'ptc'`。
- `apps/mobile-shared/components/agent-preset-picker.tsx`：选项改为「跟随桌面默认」「智能体模式 `ptc`」「传统模式 `standard`」，移除「创作模式」。
- `apps/mobile-shared/components/agent-preset-badge.tsx` 与 `apps/mobile-shared/hooks/use-agent-preset.ts`：`ptc` 显示「智能体模式」；`standard` 与 `cordis` 显示「传统模式」（`cordis` 在 0.4.1 是 `standard` 的别名，升级前的会话按传统模式运行）。文案在实现时确认。
- `apps/mobile/src/lib/mobile-api.ts` 与 `apps/mobile-harmony/src/lib/mobile-api.ts` 的 `parseSessionPreset` 接受 `ptc`；两端 `new-session-screen.tsx` 与单测同步。
- 验证：`npm --prefix apps/mobile run check`、`npm --prefix apps/mobile test`、`npm --prefix apps/mobile run build:bundles`、`npm --prefix apps/mobile-harmony run check`。

### 3.6 兼容与发布顺序

- 新增枚举值对旧端不兼容：旧 Server 拒绝 `ptc`（400）；旧手机对 `ready` 加 `ptc` 抛 `invalidResponse`，`use-agent-preset` 捕获后按未知处理，不会崩溃。
- 旧手机显式选「创作模式」：新 Server 直接返回 400；旧 Server 加新 Connector 由 Connector 返回 `unsupported_parameter`。两种情况都是明确错误，不静默降级。
- 发布顺序：Server → Connector → Mobile。Connector 0.4.2 在 P1 之前可以独立安装，此时行为是拒绝 `cordis`、读取仍只认 `standard` 与 `cordis`。

## 4. 真实 DSH 验收清单

- 隔离安装：在 `.tmp/dsh041` 安装 `@deepseek-ai/dsh@0.4.1-alpha.1`，不动现有 `web` profile；`link:` 本地 Connector；确认 Loader 行 `include:dsh-connect-connector` 为 active，面板与 RPC 可用。
- 闭环：配对 → 授权 → `session.list` → `session.create`（省略、`standard`、`ptc`；`cordis` 应被拒绝）→ `session.prompt` → `turn/end` → `session.sync` → `queue.list` / `queue.update` → `cancel` → `model.catalog` / `model.select` → `preset.get`（含升级前的 `cordis` 会话与 `ptc` 会话）→ 审批（普通模式与 Auto 模式）→ 附件。
- 队列与准入：空闲且队列为空时发送；运行中发送；Stop 后队列保留再发送。
- Auto 权限模式：确认拒绝即最终、只有审查失败才询问用户；手机审批保持失败关闭。
- 失败提示：`turn/end` 的 `reason` 与工具结果的 `isError` 在手机上显示正常。
- pi-ai 1.12 目录：已保存模型不可用时返回 `model_unavailable`。
- 环境检查：`dsh --profile web --dump-config` 复核覆盖。profile 中 `ui-chat` 覆盖了 `transcriptView`，按升级指南复核；profile 没有 `preset-*` 覆盖。
- 未执行前不得宣称通过；Host 仿真 E2E 不等于真实 DSH 验收。

## 5. 确认不适用的升级条目

| 条目 | 理由 |
|---|---|
| `ctx.use()` 代替 `ctx.plugin()`、`ctx.serial()` / `ctx.bail()` 终止判断、`isBailed` | Connector 不导入 cordis；三个监听器返回 Promise 或决策对象，从不返回 `false` |
| `FiberError`、`fiber.signal`、`fiber.uid`、`runtime.fibers` | 均未使用；`ctx.effect` 仍存在 |
| `agentPresets.recompose` 改为 `select` | 不调用 `agentPresets` |
| `writeText` / `writeBytes` 的 `FsWriteOptions`、SSH 协议 4 | 不使用 Host 写文件 API，自有状态与专家文件用 node `fs` |
| deepseekAccount 拆分 | 不使用 |
| 本地 shell provider、schedule 清理、CUA preset、工作区安装目录、侧栏文本预览、`tool.call.annotation` | 不涉及：Connector 不提供 shell、不创建工作区、不注册 `tool.call` slot |
| 浏览器二进制 Remote 结果改为 `Blob` | 客户端不读二进制 Remote 结果，Host RPC 为纯 JSON |
| `SessionSnapshot.pendingSubmissions` 改为 `inbox` | 客户端不读该快照，也不自渲染 `conversation.chat.flow` |

## 6. 文档与发布同步

- 根 `AGENTS.md`：`engines.dsh` 说明改为 `^0.4.1-alpha.1`，并注明不再支持 0.4.0。
- 根 `README.md`：两处「Host API 兼容 DSH `^0.4.0-alpha.1`」；安装包表新增「`0.4.1-alpha.1` 及以上 → `@lxyapp/dsh-connect@0.4.2`」，并把原 `0.4.x` 行收窄为 `0.4.0`（含 `0.4.0-alpha.1`）→ `@lxyapp/dsh-connect@0.4.1`。
- `protocol/README.md`、`server-rs/README.md`、`apps/mobile/README.md`、`apps/mobile-harmony/README.md`、`docs/02-product-design.md` 的会话模式描述。
- `docs/27-attachment-preview-dataflow-and-storage.md` 的 DSH 版本列与 `docs/32-expert-distribution-technical-design.md` 的基线描述按需更新。
- 实施与文档分提交。

## 7. 风险与回滚

- 放弃 DSH 0.4.0：旧桌面会拒绝 0.4.2，需要保留 0.4.1 包并更新安装说明。
- 预发布 semver：`^0.4.1-alpha.1` 不接受 `0.4.2-alpha.x`，届时需要再放宽。
- `cordis` 失败关闭会让旧手机的「创作模式」报错，是明确错误而不是静默降级。
- P1 的枚举扩展需要 Server、Connector、Mobile 协同发布。
- 回滚：Connector 回退到 0.4.1 并重新 `link:`；Server 与 Mobile 未改则没有回滚面。
- `timeout` 留在桌面：若产品需要手机回答限时问题，先验证 `signal` 行为再单独设计。

## 8. 实施顺序

1. 从 `develop` 拉分支 `fix/connector-dsh-0.4.1`。
2. P0 改动与单测，运行 `make test-connector` 与 `make test-e2e`。
3. 隔离 profile 的真实 DSH 验收并记录证据。
4. P1 跨组件改动、各层检查与 `make test-e2e`。
5. 文档同步提交，发布 Connector 0.4.2。

## 9. 实施记录（2027-01-01）

- 分支 `fix/connector-dsh-0.4.1`。P0 提交「fix(connector): 适配 DSH 0.4.1-alpha.1 版本门禁与会话预设退役」，P1 提交「feat: 会话预设扩展 ptc 并退役 cordis 创建」，文档同步单独提交。
- `package-lock.json` 重新生成：四个 DSH 开发类型包为 `0.4.1-alpha.1`，`@deepseek-ai/cordis` 实际解析 `4.3.1-alpha.2`（满足 peer `~4.3.1-alpha.1`）。
- 最终行为：创建接受 `standard` / `ptc`，`cordis` 由 Server 返回 400 `invalid_request`（旧 Server 时由 Connector 返回 `unsupported_parameter`），均不触发 Host create；`preset.get` 的 `ready` 接受 `standard` / `cordis` / `ptc`。
- 手机端：选择器为「跟随桌面默认 / 智能体模式 `ptc` / 传统模式 `standard`」；徽标 `ptc` → 智能体模式，`standard` 与 `cordis` → 传统模式，其余 → 模式未获取。

### 已执行验证

| 层 | 命令 | 结果 |
|---|---|---|
| Connector | `npm test`（typecheck + build + node:test） | 447/447 通过 |
| Rust Server | `make check-server-rs` | 通过（格式、Clippy、515 项测试） |
| Mobile 主线 | `npm run check`、`npm test`、`npm run build:bundles` | 通过，359/359，bundle 导出成功 |
| 鸿蒙壳 | `npm run check` | 通过 |
| 跨组件 | `make test-e2e`（真实 Rust Server + 独立 PG18 容器 + 可控 Host 仿真） | 通过，含 standard/ptc 创建回显、重放/冲突与 cordis 拒绝 |

### 未执行

- 真实 DSH 0.4.1-alpha.1 的安装、插件激活、配对与 Agent 闭环（第 4 节清单）；E2E 的 Host 为仿真。
- 旧会话 `cordis` 投影 ID、`timeout` 变体到点行为的真实 Host 确认。
- iOS/Android 原生构建与真机、鸿蒙 HAP 构建与真机。


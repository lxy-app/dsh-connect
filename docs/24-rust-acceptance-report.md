# Rust Server 验收报告（2026-12-23 历史快照）

> **历史快照说明（2026-12-23）——非当前验收结论**
>
> 本文件仅保留 **2026-12-23（UTC）** 当日与 Rust Server 直接相关的验收留档，不代表当前实现或验收状态。当日的旧服务端基线测试、跨实现对比与接管记录已按现行架构清理删除。
>
> 当前唯一 Server 是 `server-rs/` 下的 Rust Server，只使用 **PostgreSQL 18**，业务配置只读取 `--config` 指定的 **TOML** 文件（默认 `api_enabled = false` 仅健康模式），Office 预览由独立的 Rust `preview-worker` 承担。最新实施待办、验证证据与未完成项以 [server-rs/TODO.md](../server-rs/TODO.md) 和 [server-rs/README.md](../server-rs/README.md) 为准；CI 与发布口径见 [CI/CD 与发布运维](11-ci-cd.md)。

日期：2026-12-23（UTC）。分支：`v0.4`；当日记录的工作树改动尚未提交。

## 当日结论（历史）

当日 Rust 垂直切片通过了单元测试与真实 PostgreSQL 18 集成测试，但完整跨组件 E2E 与真实 DSH 模型凭据下的 Agent 执行验收尚未完成，不能据此宣称完整 v1 兼容或生产可用。此后代码已继续演进（例如 `/v1/sessions*` 与现役跨组件 E2E 已接入 CI），不得把下文当日失败项当成现状。

## 当日已通过的验证（仅保留直接验证项）

### Connector

- `npm --prefix connector/dsh-plugin test`：**422 个测试全部通过**，包含 TypeScript、生产构建和测试构建。

### Rust Server

- `make check-server-rs` 通过，含 rustfmt、Clippy `-D warnings` 和 PG-only 依赖树检查。
- **72 个单元测试 + 21 个真实 PostgreSQL 18 / HTTP / WS 集成测试通过**（当日测试数量留档，不回填后续数字）。

## 当日未通过的完整验收与限制

### Rust 完整 E2E（当日状态）

使用预编译 `dsh-connect-server`、真实 PostgreSQL 18 和 Connector Host 仿真执行 E2E：

- Server 正常启动并完成迁移。
- `/v1/devices` 连续两次返回 200，配对轮询通过；随后在 `/v1/sessions` 步骤失败，该 bootstrap 会话列表接口当日尚未实现，返回空 404，测试报 `Unexpected end of JSON input`。
- 因此该快照不是“Rust 已通过完整 E2E”的证据，也不能据此宣称生产兼容。

### 真实 DSH 安装态（当日状态）

- `dsh --version` 与运行态 `Runtime.getVersion` 均为 **0.3.0-rc.4**。
- 仅在 workspace 的隔离 `.tmp/dsh-acceptance-home` 安装本地 `@lxyapp/dsh-connect`，没有修改现有用户 profile。
- 安装成功，导出的组合配置包含 `dsh-connect-connector`。
- 隔离 Headless 启动时插件保持 `pending`，因为该 profile 缺少 `sessionController`、`workspaceRegistry`、`connection`、`webServer`、`workspaceFiles`、`fileUploads`、`modelController` 等所需挂载服务；随后停止了测试进程。
- 没有在隔离环境完成真实 Agent 执行，也没有把 pending 当作真实 Host 可用。

临时 PostgreSQL 容器当日已清理。隔离 DSH 测试目录保留在 `.tmp/`，仅为本地验收产物。

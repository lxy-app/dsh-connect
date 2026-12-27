# Rust Server 验收报告（2026-12-23 历史快照）

> **历史快照说明（2026-12-23）——非当前验收结论**
>
> 本文件冻结记录 **2026-12-23（UTC）** 当日的代码与验收状态。下文所有测试数量（如 422、72 + 21）、差分覆盖描述、E2E 失败位置（`/v1/sessions` 返回 404）、DSH 版本（`0.3.0-rc.4`）以及“未实现 / 未通过 / 必要条件”清单均保留当日原文，**不回填后续新数字，也不把当日未执行或未通过的验收改写为通过**。
>
> 最新实施待办、逐项验证证据与未完成项一律以 **[server-rs/TODO.md](../server-rs/TODO.md)** 为准，并参考 [server-rs/README.md](../server-rs/README.md) 与 [CI/CD 与发布运维](11-ci-cd.md)。此后代码已继续演进（例如 `/v1/sessions*` 已实现），因此下文关于 `/v1/sessions` 404 和“生产切换前的必要条件”第 1 条的描述只代表 2026-12-23 当日状态。截至最新记录，Rust 完整跨组件 E2E 仍未通过（当前停在明确不实现的退役旧 Expert 接口），真实 DSH Agent 闭环验收也未完成；Go Server 仍是生产实现与差分基线。当前 Docker 发布镜像（`lxyapp/dsh-connect` 与 preview-worker）虽已为 Rust 产物，但不等于生产基线切换；Go 回滚仅有源码编译二进制的验证，没有随 CI/CD 发布的 Go 回滚 Docker 镜像。

日期：2026-12-23（UTC）。分支：`v0.4`；本报告记录的工作树改动尚未提交。

## 结论

**Go Server 保持生产实现，Rust Server 暂不切换生产。**

当前 Rust 垂直切片通过单元、真实 PostgreSQL、双 Server 差分与回滚门禁，但完整现有 E2E 尚未通过，真实 DSH 也没有完成带所需服务和模型凭据的 Agent 执行验收。

## 已通过的验证

### Go Server

- `go -C server vet ./...` 通过。
- PostgreSQL 18 与 SQLite 的 `go -C server test ./...` 均通过。
- 现有 Go 跨组件 E2E 在 PostgreSQL 18 和 SQLite 均通过，覆盖配对、会话 CRUD、prompt/follow/cancel、模型、Expert、附件、个人配对、审批和离线恢复等既有清单。

### Connector

- `npm --prefix connector/dsh-plugin test`：**422 个测试全部通过**，包含 TypeScript、生产构建和测试构建。

### Rust Server

- `make check-server-rs` 通过，含 rustfmt、Clippy `-D warnings` 和 PG-only 依赖树检查。
- **72 个单元测试 + 21 个真实 PostgreSQL 18 / HTTP / WS / 双二进制集成测试通过**。
- Go/Rust 双二进制差分通过，覆盖登录、严格错误、prompt 幂等、配对与 bootstrap devices、session.list/transcript、model.catalog/select、附件、generated-expert、interaction。
- Rust 写入后由 Go 接管同一数据库的 Access/Refresh、prompt 和 model.select 持久重放通过。

## 未通过的完整验收与限制

### Rust 完整 E2E

使用预编译 `dsh-connect-server`、真实 PostgreSQL 18 和现有 Connector Host 仿真执行同一 E2E：

- Server 正常启动并完成迁移。
- `/v1/devices` 已连续两次返回 200，配对轮询通过；随后 E2E 在现有 Go 步骤 `/v1/sessions` 处失败，该 bootstrap 会话列表接口尚未实现，返回空 404，测试报 `Unexpected end of JSON input`。
- 因此这不是“Rust 已通过完整 E2E”，也不能据此宣称生产兼容。

### 真实 DSH 安装态

- `dsh --version` 与运行态 `Runtime.getVersion` 均为 **0.3.0-rc.4**。
- 仅在 workspace 的隔离 `.tmp/dsh-acceptance-home` 安装本地 `@lxyapp/dsh-connect`，没有修改现有用户 profile。
- 安装成功，导出的组合配置包含 `dsh-connect-connector`。
- 隔离 Headless 启动时插件保持 `pending`，因为该 profile 缺少 `sessionController`、`workspaceRegistry`、`connection`、`webServer`、`workspaceFiles`、`fileUploads`、`modelController` 等所需挂载服务；随后停止了测试进程。
- 没有在隔离环境完成真实 Agent 执行，也没有把 pending 当作真实 Host 可用。

## 生产切换前的必要条件

1. 补齐 `/v1/sessions` 及完整 E2E 所需的其余 bootstrap/Admin API，或建立明确分阶段、可回滚的替代验收入口。
2. 重跑同一 PostgreSQL 18 E2E 至通过，并保留 Go 回滚演练。
3. 准备具备所需 DSH 服务挂载的隔离 profile，使用明确授权的测试模型凭据执行真实 Host/Agent 闭环；没有该环境时继续标记未验证。
4. 真实 DSH 验收完成前，不发布 Rust 替代 Go 的生产结论。

临时 PostgreSQL 容器已清理。隔离 DSH 测试目录保留在 `.tmp/`，仅为本地验收产物。

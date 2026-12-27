# Web Admin 对齐升级与验证指南

本文覆盖 Admin 对齐工作的 M0–M5 工程边界、升级注意事项和验证命令。原型仍是独立模拟页面，不能替代真实 Server、Connector 或浏览器验证。

## 1. 功能边界

| 批次 | 真实工程范围 |
|---|---|
| M0 | Admin RBAC、Admin 禁止修改 Owner、最后 active Owner 事务保护、移动 WSS 吊销与失效收紧 |
| M1 | Admin OpenAPI、设备桌面/手机 Tab、稳定 pairingId、真实配对向导、组件与浏览器测试基线 |
| M2 | 访问策略 CRUD、用户预览、默认拒绝、策略/grant/桌面交集、全链路收紧、revision 与 before/after 审计 |
| M3 | 只读会话元数据、真实概览指标、唯一 prompt 准入趋势、IANA 时区和部分快照 warning |
| M4 | 只读审批核对、远程审批开关与 TTL、运行时只读设置；不包含 Admin 审批决定 |
| M5 | 明暗主题、正式应用图标、响应式、完整回归与升级/回退说明 |

## 2. 升级注意事项

### 访问策略

M2 后，手机不再仅凭已有 active grant 获得访问。有效权限为：

```text
用户所有启用策略按工作区求并集
∩ 手机 active grant
∩ 桌面当前开放的工作区与 scopes
```

升级后需要 Owner/Admin 为用户配置访问策略。无策略或策略被停用时不返回可见桌面；已有 grant 不构成绕过。策略启停、成员或规则变化会关闭相关手机的既有事件流，客户端按恢复流程重新鉴权。

### 审批策略

M4 的远程审批策略由 Server 持久化，包含 `remoteEnabled`、`ttlSeconds` 和 `revision`。TTL 默认 600 秒，上限为 86400 秒（1 天）；缩短 TTL 时，现有待处理项按新规则收紧，提高 TTL 不延长已有卡片。现行 Connector 对共享跨端卡以 Server TTL 扣除 1 秒传输裕量作为截止，`DSH_CONNECT_INTERACTION_GRACE_MS` 仅用于旧 Server 无 TTL 提示时的兼容窗口。Server 重启会清空内存中的待处理交互并失败关闭。关闭远程审批不会伪造批准，也不会删除桌面原生审批链。

生物识别、APNs/FCM 和其他未接入能力不得在 Admin 中显示为已生效。Rust Server 的业务配置与凭据由挂载的 TOML 文件（`--config` 指定，限制文件权限，如 `0600`）或秘密管理设施提供，Server 不读取 `.env` 或环境变量覆盖，也不经 Admin API 下发。

### 数据库迁移

数据库 schema 由 SQLx 版本化迁移管理（脚本位于 `server-rs/migrations/`，内嵌于 Rust Server 二进制）。仅在 TOML 同时设置 `api_enabled = true` 与 `run_migrations = true` 时，启动阶段才执行迁移；`api_enabled = true` 但 `run_migrations = false` 时只校验 baseline 与关键表，未迁移或不兼容则拒绝启动。数据库仅为 **PostgreSQL 18**；升级前使用 `pg_dump`/`pg_restore` 或实例快照等既有 PostgreSQL 备份恢复流程备份，并在备份副本上验证迁移后再切换。

## 3. 回退边界

- 新增表和列属于加法式迁移，但不能据此认定回退到旧版本 Rust Server 二进制都安全；回退前须确认目标版本能读取当前 schema 与 `idempotency_records`/`durable_command_states` 中的在途状态。
- **回退到不包含访问策略强制的版本会改变安全边界。** 必须暂停移动控制或经过单独的安全评审，不能把数据库可打开等同于业务安全回退。
- 回退到不包含审批策略的版本会恢复该版本的固定审批行为；不得假设新的动态 TTL/开关仍然生效。回退到 TTL 上限 600 秒的旧版本前，应先把策略降回 600 秒或以下；旧 Connector 收到超过 600000 毫秒的 TTL 会失败关闭并交还桌面链，不能按一天窗口执行。
- 任何回退都不能删除 DSH 本地会话。会话事实源仍是 Connector 通过 Host API 获取的 Session Log。

## 4. 验证命令

```sh
# Server：Rust 格式、Clippy（含 PG-only 依赖检查）与 workspace 测试
make check-server-rs

# Server：真实 PostgreSQL 18 集成测试（使用具备 CREATEDB 权限的独立维护库）
DSH_CONNECT_REQUIRE_PG=1 \
DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
make check-server-rs

# Admin：TypeScript + Vitest
make test-admin

# Admin：独立 Chromium/Chrome 浏览器测试
(cd apps/admin && npx playwright install chromium)   # 首次需要
make test-admin-e2e                                  # 从仓库根目录执行
# 已有系统 Chrome 时：
PLAYWRIGHT_CHANNEL=chrome make test-admin-e2e

# Connector + Rust Server 可控 Host 仿真（PostgreSQL 18）
make test-e2e

# Admin 生产构建
make admin-build
```

`make check-server-rs` 在未提供 `DSH_CONNECT_TEST_DATABASE_URL` 时可能跳过数据库集成测试，发布前必须显式执行带 `DSH_CONNECT_REQUIRE_PG=1` 的用例；`DSH_CONNECT_TEST_DATABASE_URL` 不要指向日常开发库或生产库。`make test-e2e` 默认使用独立临时 PostgreSQL 18（需 Docker），也可用 `DSH_CONNECT_E2E_DATABASE_URL` 指定专用测试库。

浏览器测试通过 `page.route` 模拟 Admin API，验证真实浏览器中的导航、表单、状态和错误反馈；不连接真实 Server。Server 权限与协议由 Rust Server 测试（含 PostgreSQL 18 集成测试与 v1 契约 fixture）验证，Connector E2E 使用可控 Host 仿真。

## 5. 发布前仍需单独验收

- 真实 DSH 插件安装、启动、启停、升级、卸载与回退。
- 真实 Agent 执行、审批、取消和事件恢复。
- 移动真机生物识别、通知和原生能力（若后续接入）。
- 实际部署环境的备份恢复、升级和回退演练。

静态检查、组件测试、浏览器 mock 和可控 Host E2E 均不能替代上述验收。

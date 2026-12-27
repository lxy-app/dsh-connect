# P0 实现与验证记录

- 日期：2026-10-28
- 实现基线：Protocol v1、Rust Server（`server-rs/`，PostgreSQL 18）、DSH Connector（P0 原始验证时版本为 `0.1.0`）
- DSH 适配基线：`0.2.1-rc.3`

> 说明：本文保留 P0 阶段打通的协议闭环、跨端契约修复项与真实 DSH 验收清单；旧服务端测试记录已清理，验证命令已更新为当前 Rust Server（TOML 配置、PostgreSQL 18）用法。本次文档更新未重新执行测试，下文复验命令不构成新的通过结论。

## 1. 当前结论

P0 代码纵向闭环已实现：

```text
调试客户端 → Rust Server → 出站 Connector WSS → Host 适配层
           ← REST / WSS ← 命令结果与事件 ← sessionController
```

桌面面板通过正式 `/dsh-connect` unary RPC 完成配对与授权；会话命令和事件不经过该 RPC。

**P0 闭环依赖单元测试、跨语言集成测试和可控 Host 仿真。真实 DSH 插件生命周期与真实 Agent 执行验收必须单独记录，不能由仿真结果替代。**

## 2. 自动化验证

在仓库根目录执行：

| 命令 | 范围 |
|---|---|
| `make check-server-rs` | Rust 格式、Clippy、PG-only 依赖检查与 workspace 测试（Store、配对、权限、路由、幂等、事件与 Hub） |
| `make vet` | Rust Clippy 与 PG-only 依赖静态检查 |
| `make test-connector` | Connector 类型检查、构建与配对、传输、输入、Host DTO、权限、游标、审批 answerer 和插件入口测试 |
| `make test-e2e` | 构建并启动 Rust Server，运行真实 Connector 协议代码与可控 Host 仿真（PostgreSQL 18） |

必须强制运行真实 PostgreSQL 18 集成测试时，使用具备 `CREATEDB` 权限的独立维护库：

```sh
DSH_CONNECT_REQUIRE_PG=1 \
DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
make check-server-rs
```

`make test-e2e` 默认使用独立临时 PostgreSQL 18 环境（需 Docker），也可用 `DSH_CONNECT_E2E_DATABASE_URL` 指定专用测试库；不要复用日常开发或生产数据库。

E2E 覆盖：

1. `pair.start → pair.challenge → pair.authorize → pair.complete`。
2. `session.list/create/page/prompt/follow/unfollow/cancel`。
3. opening snapshot、持久 `seq` 事件和临时 assistant stream。
4. 同一 prompt requestId 只到达 Host 一次。
5. 使用持久设备令牌建立新出站连接。
6. Connector 断开后 `device_offline` 快速失败。

## 3. 已修复的跨端契约问题

- `pair.authorize` 补齐必填 requestId。
- `session.create` 在 Server 和 Connector 两侧统一要求 `prompt` scope。
- 临时流不再被 Server 重新编码为持久 `seq:0`。
- Session List/Page/Prompt DTO 与 OpenAPI/JSON Schema 对齐。
- 历史 cursor 按 Host 语义映射为排他 `beforeSeq`。
- Workspace 归属来自 `workspaceRegistry.sessionIds`，不信任客户端自报值。
- follow 使用闭包补 sessionId；snapshot 校验 `header.id`。
- 自动重连失败不再阻塞重新配对；授权完成前预初始化命令适配，消除首命令竞态。
- Workspace registry 每次整体替换并逐帧复查 active follow，detach/move 会撤销旧授权。
- requestId 同时绑定 method 与规范化 params，避免 create/cancel 错返旧结果。
- Transport generation 防止 stop/start 竞态复活旧连接；pending challenge 断连即失效。
- App 事件 WS 关闭通过 followId 显式 unfollow，替代订阅不会被旧清理误杀。
- 明确未提交的 offline prompt 不落永久幂等记录，恢复后可沿用原 requestId 重试。

## 4. 真实 DSH 验收清单

以下项目必须实际执行后才能宣称 P0 通过门槛：

- [x] 本地 tarball 已通过 Desktop CLI 安装，并写入 desktop Profile bundles（2026-10-28）。
- [ ] Running Host 显示 Connector active，DSH 正常启动。
- [ ] Connector 加载失败不会破坏 DSH 启动。
- [ ] 桌面面板可生成挑战、核对指纹并显式授权。
- [ ] 未授权前 Server 无法列出会话。
- [ ] 仅授权工作区的会话可被远程访问。
- [ ] `create → follow snapshot → queue prompt → durable turn/end` 成功。
- [ ] 同 requestId 重试不产生重复提示词。
- [ ] `steer` 与 `cancel` 行为同桌面 DSH 一致。
- [ ] Server 断线自动重连，DSH 重启后重新列出并恢复会话。
- [ ] 启用、停用、热更新、升级、回退和卸载行为明确且无残留加载项。

## 5. 手动 smoke path

1. 执行 `make db-up` 启动 PostgreSQL 18；复制 `server-rs/config.example.toml` 为 `server-rs/config.toml`，设置强随机 `bootstrap_token`、`database_url`，并设置 `api_enabled = true`、`run_migrations = true`（首次可在 TOML 配置 `owner_email`/`owner_password` 幂等引导 Owner），然后运行 `make run-server`。注意默认 `api_enabled = false` 只提供健康检查，不能执行下面的业务 smoke。
2. 在 shell 中设置 `export DSH_CONNECT_URL='http://127.0.0.1:8787'` 与 `export DSH_CONNECT_TOKEN='<config.toml 中的 bootstrap_token>'`，执行 `npm --prefix connector/dsh-plugin run debug -- pair-code` 生成一次性桌面配对码。
3. 在真实 DSH Connector 面板输入 Server、配对码和桌面名称。
4. 核对指纹，选择最小工作区和 scopes，确认授权。
5. 用调试客户端 `devices` / `list --device <dev_id>` / `create --device <dev_id> --workspace <ws_id>` 验证真实设备与会话。
6. 先 `follow --device <dev_id> --session <session_id>`，再用稳定 `--request-id` 执行 `prompt`。
7. 观察真实持久事件和对应 turn/end；重复同一 requestId。
8. 验证 cancel、Server 重启、Connector 重连和 DSH 重启。

调试客户端完整命令详见 [Connector 文档](../connector/dsh-plugin/README.md)，Server TOML 配置与运行方式详见 [Rust Server 文档](../server-rs/README.md) 与 `server-rs/config.example.toml`。

# AGENTS.md — Rust Server

- 本目录是并行开发的 Rust workspace；现有 `server/` Go Server 在迁移验收前仍是生产实现。
- 数据库只支持 **PostgreSQL 18**。不得加入 SQLite/MySQL/`sqlx::Any`、方言 trait 或对应兼容测试。
- 保持 `adapter → app → domain` 与 `infrastructure → app/domain` 的依赖方向；只有 `crates/server` 负责跨层组装。
- `domain` 不依赖 HTTP、异步运行时、ORM 或日志框架；`protocol` 只承载版本化 wire DTO，不泄漏 DSH Host 类型。
- 不为未来业务创建空层、通用 `Repository<T>`、事件总线、无第二实现的 trait 或逐实体同构 DTO。按真实用例扩展 COLA 结构。
- REST 输入必须严格拒绝未知字段。透明中继需要 raw JSON 时，只在协议/适配边界保留，不在领域内部传播任意 JSON。
- 所有后台任务必须有明确所有者、取消语义、有界队列和关停路径；不能跨 `.await` 持普通互斥锁，也不能用无界 channel 掩盖背压。
- 秘密使用安全类型保存，禁止把 Token、数据库 URL、会话正文或原始 WSS 帧写入日志和错误。
- CLI 只能通过版本化 Server API 管理能力，不直连数据库或 DSH；新增写命令必须定义非交互确认、机器输出和幂等语义。
- 修改后运行 `make check-server-rs`。新增 PostgreSQL 行为时必须运行真实 PostgreSQL 18 集成测试，不以编译或 SQLite 结果代替。

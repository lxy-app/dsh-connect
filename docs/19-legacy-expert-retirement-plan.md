# 旧 Expert 功能退役与数据清理记录

> **2026-12-27 当前更新**：用户明确要求移除旧专家逻辑且不再兼容回退。旧 Session 状态投影、`session.expert.get`、移动端只读拦截、桌面 `ExpertRecovery`/`ExpertSessionWarning`、私有墓碑 Source 与 Connector 旧 Runtime 已删除；普通发送和新 Generated Expert 发送不再读取旧会话状态。旧专用发送的历史幂等回放、Admin 历史审计和数据库记录保留，未做物理清库。下文其余 R0–R4 内容仅作历史决策记录，其中“必须保留旧会话兼容/禁发保护”的要求已被本次明确决策取代。

- 状态：**用户已明确只清理与新专家创建/逐条调用无关的旧 Expert 代码；R1 停写与旧 `/expert` 命令注销已在工作树源码落地，运行中的 Profile 尚未重载，旧数据未物理删除。** 旧本机草稿/快照及 Server 发布记录拟永久删除仍属之后的独立不可逆批次，**DSH Session Log 与 Server 审计保留**。当前新建的本机专家通过独立目录、`dshc-expert-<name>-<digest12>` Skill 与「＋ 专家」浮层逐条调用，不依赖旧 `EXPERT_COMMAND='expert'`。当前 DSH rc.5 缺少可验证的原生发送前强守卫：旧历史会话禁发依赖只读状态提示和移动端投影守卫，不得宣称浏览器原生发送绝对拦截；请新建普通会话继续。新创建入口见 [AI 创建 MVP](20-expert-ai-creation-mvp.md)。
- 本轮 R0 范围由用户确认：**先盘点当前开发工作区与本机 DSH Profile，不访问远端 Server、其他桌面或生产数据。**本机 Profile 中 `@lxyapp/dsh-connect@0.2.0` 为已启用的本地链接包（`link:/Users/liwei/MyWorkspace/dsh-connect/connector/dsh-plugin`，通过只读 bundle 列表核验）。本轮不通过读取 DSH 内部文件或浏览器令牌获取数据：尚无获授权的 Host 业务读取入口能返回旧域表数量，因此实际草稿/快照及历史会话引用数仍**未知**，不能推断为零。
- 当前数据库与迁移基线已核对：唯一 Server 为 `server-rs`（Rust + SQLx），只支持 PostgreSQL 18；配置只读 `--config` 指定的 TOML（`api_enabled=true` 时才连接业务库，`run_migrations=true` 时才由 [PgDatabase](../server-rs/crates/infrastructure/src/postgres.rs) 执行 `server-rs/migrations/` 内嵌 SQL migration）。baseline migration 只新增缺失表/列/索引并调整已知幂等索引，**不删除业务行或旧 Expert 表**。因此 R4 若最终要删旧表，必须在 `server-rs/migrations/` 新增显式 SQL migration 并配套备份恢复演练；不能用 `make db-reset` 替代数据处置。
- **当前真实 Host 能力限制（2026-12-05 只读 Inspect 核对）**：`Service.listService({service:'sessionController'})` 未列出 `registerPromptGuard` 或 `setRequiredPromptGuards`，`Service.listService({service:'agentLoop'})` 未列出 `registerClaimGuard` 或 `wakePending`。当前 Connector 专家 runtime 的 native guard 仅在这些可选方法均存在时才启用，故在此安装版不能把保留 `EXPERT_GUARD_ID` 当作已验证的桌面原生发送硬门。旧 `agent/pre-step` 可在 LLM 步骤报错但不能证明发送前没有写入 user/message；不改 DSH 源码的前提下，**全面停用旧专家同时保证所有历史会话原生 Send 绝不误投普通助手仍需独立可行性验证**。这与 Server/Connector 可拦截的远程发送不是同一保证。
- 旧 UI-only 切片曾移除旧下拉框，并保留 `ExpertRecovery`/`ExpertSessionWarning`。**截至当前方案**，用户又确认新「＋ 专家」浮层：其 Host 路径通过独立 `GeneratedExpertSkillProvider`，会话短引用对应 `dshc-expert-*`，不依赖旧 `expert` 命令。当前链接 bundle 曾按用户确认重新加载，新入口已用于真实单条会话测试；这不授权此后的 Profile 操作，也未执行清库、`db-reset`、重置工作树、删除 Session Log 或审计。P1 的新资产模型另见后续独立资产安全契约。

## 本机 R0 源码盘点（历史快照，不代表当前源码或运行数据）

| 区域 | 当时/现行对应范围 | 特别提醒 |
|---|---|---|
| `connector/dsh-plugin/src/lib/experts/`（历史路径，现已删除） | 旧本机域读写与历史 Session 解释模块 | 该目录此后已随旧专家清理删除，不再作为现行源码入口 |
| `server-rs/crates/`（现行 Server） | 旧 Expert 写/专用路由多数已不注册；保留部分历史只读 GET、DTO，以及 `domain/src/command.rs` 的 `SessionExpertPrompt` 常量与 `infrastructure/src/idempotency.rs` 的历史 method 回放条件 | 历史幂等回放 method 不等于仍在提供旧专家服务；清理代码前按调用图区分只读审计/回放与退役入口 |
| `server-rs/migrations/` | 内嵌 SQL 中保留旧 `experts`、`expert_releases` 表与索引 | SQLx 按版本账本执行 migration；已执行文件不改写，永久删表须新增显式 SQL migration，不会自动 drop |
| `apps/mobile-shared/` | 6 个专家命名组件/Hook/库 | 双壳各自还有界面、API 与测试；不能只删共享文件 |
| `apps/admin/src/` | 至少 5 个含 `Expert` 名称的页面/测试文件 | 管理路由与 API client 也含旧审核契约 |
| `protocol/schemas/v1/` | `expert.schema.json` | OpenAPI/AsyncAPI 与公共 schema 仍含 Expert 字段 |

以上仅按文件路径匹配核查源码，**没有对本机旧领域表、Server 数据库或 Session Log 做实际条数盘点**。本机 DSH Profile 的 Host 业务数据不能由 Cordis Inspect 查询代读；取得 Owner 授权的正规只读接口前，不直接读 DSH 内部文件或浏览器凭据。

## R0 时点的事实与风险（历史记录）

以下 4 条记录 R0/R1 当时的源码形态；其中 `ExpertRecovery`、`ExpertSessionWarning`、私有墓碑 Source、旧 `ExpertRuntime` 与旧本机快照目录此后已按文首 2026-12-27 决策清理，不要当作当前仍存在的前端/Connector 模块。

1. R0 时点桌面侧旧管理页源码仍在（标签不可达），会话 UI 曾注册 `ExpertRecovery`、`ExpertSessionWarning` 和 `/dsc-expert-*` 私有命令 Source；本机 `dsh_connect_experts` 域有 `drafts/installed/catalog_state` 三张表。当时若直接删除私有命令接管而保留未决请求备份，可能导致草稿误走普通提交。现行 Connector 入口见 [Client](../connector/dsh-plugin/src/client.ts)。
2. Host 的专家角色通过 Session 事实与系统提示装配。当时 Connector 普通 `session.prompt`、双端手机普通发送不能因移除选择器自动识别旧专家选择；先删 guard、投影或数据会产生静默普通发送或状态未知（此历史兼容前提已被 2026-12-27 用户决策取代）。桌面 Host 适配见 [桌面会话适配](../connector/dsh-plugin/src/lib/host-session-adapter.ts)。
3. R0 时点 Server 旧 Expert 包含 Connector 反向提交/目录、移动列表/会话/发送、Admin 审核接口，删接口代码不会自动删数据库表。现行 `server-rs` 中 5 个退役接口不实现，仅保留部分历史只读接口与幂等回放引用，见 [domain 命令枚举](../server-rs/crates/domain/src/command.rs)、[幂等 Store](../server-rs/crates/infrastructure/src/idempotency.rs) 与 [Admin 访问路由](../server-rs/crates/adapter/src/admin_access.rs)。
4. 旧移动 `read/prompt` grant 即可能列出/使用个人专家，不应把旧数据迁为新个人资产。新资产使用独立 ID 与权限边界；旧 manifest 的原字节摘要与不可变版本思想可借鉴，但不复用旧设备归属/组织公开目录。现行 Server 移动路由见 [Mobile 路由](../server-rs/crates/adapter/src/mobile.rs)，资产方案见后续独立 AI 资产 RFC。

## 退役顺序与验收门

| 阶段 | 允许的非破坏性动作 | 出口条件 |
|---|---|---|
| R0 证据/备份 | 只读统计本机旧表与 Server PostgreSQL 18 数据库的记录数量、引用关系和当前已选/未决会话；制定脱敏备份与可回读恢复测试。**不在聊天或日志显示正文/令牌**。 | 明确在哪些设备和实例存在数据；备份可恢复且归属明确；未知状态单独列出 |
| R1 安全门（源码已实施，运行部署待确认） | 旧专家创建/安装/审核/发布/远程发送停写；旧 API 经原鉴权后结构化拒绝新请求，旧同 ID 幂等 accepted/unknown 原样回放而不重派；Client 墓碑接管 `/expert` 与 `/dsc-expert-*`，新 generated-expert Skill 独立。 | Connector/Server/双壳构建测试与隔离真实 Host/GUI 核验；桌面原生发送在插件半加载/缺席时**仍有不能由本插件保证的残余风险**，不作为“绝不误发”通过声明。 |
| R2 UI 清理（源码已实施，运行部署待确认） | 旧专家下拉、旧桌面不可达管理页、移动双壳新选择/专用发送、Admin 审核页面已退出；旧冻结请求恢复区域、私有墓碑 Source、历史状态提示和移动只读投影仍保留。 | UI 不再提供旧专家选择；加载的 Client 不把旧 `/dsc-expert-*`/`/expert` 命令草稿当普通消息；隐藏 UI 不冒充清空历史。 |
| R3 只读遗留 | 保留必要的旧版本/ref/摘要解析、历史只读投影和不可用提示、已知撤回记录；新 AI 资产的发布/下载使用全新模型与用户归属。 | 不依赖旧 ExpertRelease 表提供新的资产目录；无自动迁移；PostgreSQL 18 与新旧 Connector 组合均失败关闭 |
| R4 永久删除 | 在 **R0–R3 均通过且再次确认对象** 后，先封写/冻结，再按批准清单删除旧本机草稿与快照、旧 Server 专家根与发布记录，执行回读与恢复演练；保留 DSH Session Log、审计和删除操作凭证。 | 无活跃旧写入、无未解决请求或遗漏设备，清理范围和结果可核对；失败可恢复 |

**R1 必须先于完整 R2/R4**：旧会话禁发策略未选定/未验收时，不能撤掉 Host 运行时或私有命令拦截。2026-12-05 已完成一个**UI-only 例外切片**：普通会话输入栏不再渲染旧专家下拉选择框；旧 Host runtime、私有 Source、冻结请求只读恢复提示与历史状态警告仍保留，旧会话既有角色语义未改，旧功能并未因此清零。此切片没有使旧会话自动退出专家，用户应新建普通会话而不是假设旧会话已切换；任何 R1 退役/永久清理仍需单独设计与验证。

## 拟保留与移除的边界

- **保留（作为遗留安全兼容，不算新功能）**：识别历史 Session 专家选择/未知状态的投影、必要的 native guard 与普通发送拦截、旧私有 slash 草稿失败关闭接管、原 requestId/备份只读对账、删除前的精确快照/撤回事实读取。删数据后这些保护仍须能仅凭 Session 事实判断“历史专家会话”，不能依赖已清的正文表。
- **可在新资产实现里重新设计/复用算法**：严格 DTO、原文字节 SHA-256、不可变版本 ID、并发修订与撤回水位；不可把旧 `expertId/version`、`original_device_id` 或旧组织审核记录自动归给新 Owner。
- **退役**：旧专家创作/安装/组织审核写、远端选择/发送、独立选择器/移动弹层/管理页、公开旧目录；外部旧请求返回明确不可用，不静默降级。
- **保留不可改写的历史**：DSH Session Log 与 Server 审计；当正文最终被删除时，历史只显示 ID/时间/不可用状态，不重算 SHA、不改写 Session 内容。

## 正式清理前要核对的清单（不是本次删除授权）

- 明确所有真实运行实例与本机 Profile 的目标路径，确认备份目录、持有人、加密/保留期限；每个数据库分别记录旧 Expert/ExpertRelease 数量、仍在 `submitted/published` 的版本数、未完成幂等请求数与审计引用数。当前仅检查源码，**没有读取实际数据库或秘密，不能声称无数据**。
- 清理本机时区分 `dsh_connect_experts` 的草稿/安装/撤回状态、浏览器 localStorage 冻结原文与正在运行的页面；已接受但未确认的 requestId 不能盲删。确认 DSH Session Log 事实可独立识别旧角色，即使删除快照也不会把下一条解释为普通助手。
- 数据库 schema 只通过 `server-rs/migrations/` 新增 SQL migration 变更，由 SQLx `Migrator` 按版本账本执行；变更前确定保留历史数据/读取兼容的策略，**不改写已应用的 migration 文件**。历史表永久清理需要单独显式 `DROP`/迁移 SQL，baseline migration 不会自动 drop 旧表。禁止 `make db-reset`。
- 跨端验证：Connector Node suite、`make check-server-rs`（Rust workspace 与 PostgreSQL 18 集成测试）、Admin 构建、iOS/Android 与 Harmony 检查，以及 `make test-e2e` 跨组件仿真；真实 DSH 验证旧会话、断线/重连、插件缺席与半加载、历史 slash 草稿，静态检查不能替代运行验收。

## 旧 `expert` 菜单项与新专家的切割（2026-12-05 最新核查）

- **历史来源**：旧 Runtime 曾注册 `ctx.commands.register({name:'expert'})`，其描述就是用户截图中的英文。当前源码已移除这一注册；DSH `CommandDefinition` 无隐藏菜单字段，旧注册仍存在于尚未更新的运行中 Profile。新专家只由独立 [GeneratedExpertSkillProvider](../connector/dsh-plugin/src/lib/generated-expert-skill-provider.ts) 提供 `dshc-expert-*`，不依赖旧 `expert` 命令。
- **实际落地与残余风险**：旧 `ExpertRuntime.prompt()` 内部曾执行 `ctx.commands.execute('/expert …')`；旧本机 RPC 与移动专用 prompt 已在生产分派入口停写，旧命令注册从源码移除。正常加载的浏览器 Client 用墓碑 Source 拦截手输 `/expert` 和 `/dsc-expert-*`，Host `agent/pre-step` 拒绝漏入模型的旧字面输入；这**不保证** Client 半加载或整个插件缺席时消息不会先被 DSH 当普通消息准入、清稿。用户最新要求以不误伤新专家创建/使用为界直接清理旧代码，接受旧功能退役带来的残余风险；不将这种风险误报成已解决，不把旧调用重定向到普通 `session.prompt`。
- **历史读取独立（历史方案，部分前提已被取代）**：当时的 `projection.ts`（旧文件，现已随旧运行时清理删除）曾用于识别历史 `command/run` 的 `expert` 名与 Session 角色/未决状态；`get/reconcile`、旧草稿冻结原文和撤回水位当时保持可读。`expert-preselect` 是另一条宿主命令，当时安装版 rc.5 缺 native guard 且 select/wake RPC 已禁用。

### 按依赖顺序收口的代码范围（历史 R1/R2 收口记录，部分前提已被 2026-12-27 决策取代）

1. **R1 已实施（只针对旧 Expert，绝不泛化到 `expert.creation.*` 或 `dshc-expert-*`）**：Connector Owner 旧写入、旧本机 `/dsc-expert-*` 与手输 `/expert` 的 Client Source 均停写/留稿；原冻结记录的只读对账仍在，Host `agent/pre-step` 拒绝漏入旧字面指令（不能撤销已准入消息）。Server 旧移动 expert/prompt 和 Admin 审核写在原鉴权后稳定拒绝，移动双壳对历史选中/未知投影阻断普通发送。当前 Connector 普通远端 prompt 在原 `prompt` grant/真实会话归属核验后、同 Session 串行锁内，以完整旧请求事实（含未公布到 selected/built wire 的 unknown）拒绝旧会话；新版投影把任何旧请求标成 `status:unknown` 供移动 UI 拒绝。**旧版 Connector 仍可能绕过此新增校验，不能将 Server 单独描述成所有版本的旧会话普通发送硬门。Router 的旧 requestId 幂等记录是独立门槛**：持久相同参数 accepted 和 outcome_unknown 原样回放，异参冲突；在途相同 ID 等待原 flight，新 ID 退役拒绝，不进 executeDirect/不改数据库。当前 DSH 没有已核实的通用发送前 `registerPromptGuard`，故旧会话桌面原生 Send、半加载与插件完全缺席仍不能宣称绝对失败关闭，不能用 `agent/pre-step` 报错冒充消息未入账。
2. **R2 入口退役（历史 R2 记录）**：旧 `ExpertManager` 的不可达 UI 与桌面旧写入口曾收敛，Server Connector `expert.submission.create` 及旧目录 `expert.catalog.list/get` 停写。现行 `server-rs` 不实现旧审核写接口，仅保留 [Admin 访问路由](../server-rs/crates/adapter/src/admin_access.rs) 中受原权限保护的历史只读 GET（**不能当成新个人资产 ACL**）和审计；Admin [App 路由](../apps/admin/src/App.tsx) 的旧审核导航/页面已退出。旧移动专用接口与当时的只读拦截前提已被文首 2026-12-27 更新取代。协议与数据库中保留的历史 DTO/表仅为兼容与审计留档，并非支持新操作。
3. **仅清理旧路径依赖的代码（按调用图核对，不按文件名批量删）**：全量搜索 `EXPERT_COMMAND`、`ExpertRuntime`、`expert.*`、`session.expert.*` 与 schema 引用，按调用图逐项核对。`server-rs/crates/` 下需区分历史幂等回放/审计引用（如 [domain 命令枚举](../server-rs/crates/domain/src/command.rs)、[幂等 Store](../server-rs/crates/infrastructure/src/idempotency.rs)）与已删除的旧运行时入口；`protocol/openapi.yaml`、`asyncapi.yaml`、`schemas` 及前端共享/双壳引用也需分批核对。新 `expert.creation.*`、`GeneratedExpertSkillProvider`、短引用 codec 与 `/dshc-expert-*` 守卫不得误删。非专家专用的 `server-rs` 文件及用户未提交的其他改动一律原样保留，不使用 `git reset/clean`。
4. **持久化清理另作不可逆批次**：先盘点每一台桌面 `dsh_connect_experts` 域的 drafts/installed/catalog_state、浏览器冻结备份、PostgreSQL 18 中旧 Expert/ExpertRelease/幂等记录、历史 Session 引用；制定逐实例脱敏统计、加密备份与演练回读。`server-rs` 的 baseline migration 不会删旧表；在备份、独立的历史只读替代与停写验收后，在 `server-rs/migrations/` 新增显式 SQL migration（不改写已应用 migration），并验证迁移账本、重启与旧表引用清理结果。清理路径只允许精确旧域/旧表，**不得删除新 `DSH_HOME/dsh-connect/generated-experts` 或整个 `dsh-connect` 父目录**。保留审计和 Session Log，不重写历史引用。**另行让用户确认精确实例、目录/表、备份与不可逆操作**，再执行物理删除。

### 需要先通过的故障矩阵

- 旧桌面 Client 半加载、整插件缺席、历史 `/dsc-expert-*` 草稿恢复、旧用户主动输入 `/expert …`、管理员/手机调用旧方法、离线/超时与同 `requestId` 重试：分别区分**尚未进入 Host、Host 已接受但前端未知、Host 明确拒绝**；对已持久化 accepted、outcome_unknown 和同 ID 异参冲突做跨版本用例，不能把已接受操作误报为“已退休拒绝”，更不能换 ID 盲重发。正常插件加载时检查无普通助手误发、草稿/只读历史可核对；整个插件缺席或无发送前钩子的 rc.5 半加载窗口应明确作为不能由插件独立保证的风险门槛，不用测试名称冒充已通过。
- 当前 Skill 单条调用：完整 `dshc-expert-<name>-<digest12>` 仍注册并可经原生 Send/Enter 调用，编辑后旧 token 拒绝，旧 `expert` 命令从菜单消失而新生成专家不消失；不会将旧 `ExpertRef` 或旧 catalog 数据自动当成新的 `userId` 所属资产。
- 已执行验证（当时工作树记录，仅保留非 Server 项）：Connector Node **300 项通过**，Admin `make test-admin` **26 项通过**及 `make admin-build`、Mobile 主线 `check`/`test` **217 项通过**/`build:bundles`、Harmony `check`/`test` **164 项+14 脚本通过**，`git diff --check` 通过。现行 Server 验证须另行运行 `make check-server-rs`（PostgreSQL 18）与 `make test-e2e`，不在此回填为已执行；移动真机/HAP 仍未验收。独立新 generated-expert Skill 的完整真实发送在本轮之前由用户手工确认一次；本轮旧菜单退役代码当时已构建，但重载当前 Profile 的审批被取消（后续源码清理状态见文首 2026-12-27 更新）。

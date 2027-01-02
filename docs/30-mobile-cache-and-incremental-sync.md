# 移动端缓存与增量同步实施说明

日期：2026-12-27

## 目标与边界

本方案解决三类问题：单次读取失败被误报为“桌面离线”、首页和会话冷启动缺少本地数据、最新 30 条消息被反复拉取。

保持既有架构约束：

- DSH Session Log 是会话事实源；SQLite 和内存状态只是可重建读模型。
- Server 不读取 DSH 文件，也不持久化会话正文；Connector 继续负责移动端安全投影。
- 前台 WSS 只负责低延迟流式展示和事件通知，HTTP 同步负责可靠恢复，不运行后台常驻 WSS 服务。
- `assistant.stream` 坐标与持久 `(sessionId, seq)` 严格分离。
- 缓存授权只用于展示；prompt、审批、取消和模型写操作仍由 Server 与 Connector 在线复核。

## P0：连接状态与轮询治理

iOS/Android 和鸿蒙会话页统一使用共享状态机和轮询策略：

- 后台静默读取第一次失败时保留历史、草稿和布局，不立即展示“桌面离线”。
- 连续至少 2 次失败且自首次失败持续至少 8 秒后才进入 degraded；成功后立即复位。
- `network_error` 和 `timeout` 只表示 Server/网络问题，不据此判定桌面离线；只有持续 `device_offline` 才将 Connector 标记为可能离线。
- 手动刷新等显式操作仍立即给出具体错误；明确撤权会立即提示并清理目标会话缓存。
- 页面可见且 App 在前台时保持 WSS；健康 WSS 下每 30 秒保留一次安全读。
- WSS 断开时，等待回复每 1.8 秒、空闲每 5 秒进行兜底读取；页面失焦或 App 后台停止普通轮询和会话流。

## P1：主线 SQLite 读模型

主线 `apps/mobile` 使用既有 `expo-sqlite`，`apps/mobile-shared` 只保存纯 TypeScript 类型、游标和合并算法，不直接依赖原生 Expo 模块。鸿蒙保留独立存储适配边界。

数据库按规范化 `serverUrl + user.id` 组成 `account_scope`，不保存 Access/Refresh Token。首页只有 `/access`、owned devices 和 sessions 三者都成功且 sessions 不含 `warnings` 时才原子替换快照，避免 HTTP 200 的部分聚合结果覆盖完整缓存。

主要表：

- `mobile_cache_home` / `mobile_cache_devices` / `mobile_cache_owned_devices` / `mobile_cache_sessions`：授权设备、工作区权限投影和会话摘要。
- `mobile_cache_transcripts`：会话 active、历史 cursor、turnEndSeq 等展示状态。
- `mobile_cache_messages`：以 `(account_scope, device_id, session_id, seq)` 为主键的消息 upsert，每个会话保留最新 500 条。
- `mobile_cache_sync_cursors`：`{projectionVersion, throughSeq}`，与增量消息在同一事务中写入。

行为：

- 首页和会话页先渲染缓存，再后台校验；有缓存时不重新进入全屏 loading。
- 完整 upsert 集合与 latest 30 展示窗口分离；大批量快照或增量不会因展示裁剪而丢失 older 或 SQLite 数据。最新 30 条窗口前移时，被挤出的消息合并到 older。
- 历史页写入保留当前 Turn 状态，只更新老消息和历史 cursor；历史进度同步到 `transcriptRef`，不会被下一次 delta 回写覆盖。
- 退出、替换登录和失效凭据按账号清理；明确 403/会话越权只清理目标会话。账号与同步请求代次拒绝旧写入，projection 替换在同一事务中完成，清理失败会显示明确提示。
- 缓存读写失败不阻断在线请求；个别损坏 JSON 行被跳过。
- SQL 使用参数绑定，数据库连接上的读写与事务按 Promise 队列串行化。

鸿蒙当前使用内存高水位进行增量同步，不宣称具有 SQLite 离线缓存。

### 2027-01-01：抽屉缓存与按设备加载

- 会话页挂载时预读首页 SQLite 快照；抽屉打开立即展示已有数据，再后台刷新权限和会话，不清空可用内容。
- 会话查询先由 `/access` 确认最终选中设备，再按 `deviceId` 加载；切换设备只请求目标设备，并按设备执行 single-flight 和响应代次检查。
- 没有 `read` 工作区的设备不发会话查询；无权限、加载中、部分不可用和真实空列表分别展示，不再统一显示为 0。
- 带 `warnings` 的会话响应保留上一可用快照，不将缺失数据当作真实空列表。旧缓存中没有会话行的设备先保持未确认，等待完整网络结果。
- 抽屉只用部分设备数据更新内存，不调用 `writeHome`；首页仍只在完整、无 warning 的结果下写 SQLite。

本次验证：Mobile 368/368 测试、ESLint、TypeScript 和 iOS/Android JS bundle 导出通过。原生 `expo-sqlite`、真实设备渲染和弱网交互仍未做真机验收。

### 2027-01-02：会话 tab 导航与分页性能优化

- 最近聊天恢复按账号 Scope 在进程内只执行一次，且只针对没有显式 tab 的冷启动；主动切换 tab、清除筛选或从聊天返回首页都直接展示会话列表，不再触发 `router.replace` 形成中间页或返回循环。
- 首页初次加载使用 `limit=50` 和 `nextCursor` 分页，`FlatList` 以 `initialNumToRender=12`、`maxToRenderPerBatch=12`、`windowSize=7` 窗口化渲染并 memo 卡片；分页标题显示“已加载 N 个会话”，全部加载后才显示真实总数。滚动到底部继续补页，搜索/状态筛选需要全局结果时逐页补全，失败不自动重试。
- 首页聚焦刷新有 30 秒节流，初次分页完成前不让全量 silent 请求占位。完整刷新递增分页代次，使旧分页响应失效；账号/筛选代次同时隔离权限与设备响应。旧内容在静默刷新期间保持显示，不再整页 loading；首次恢复需要 fresh 会话结果，失败时展示缓存列表和错误重试入口，不会卡在加载页。
- 只有无筛选、无 warnings 且无 `nextCursor` 的完整聚合结果才可调用 `writeHome`。单页、部分页和设备/工作区筛选结果只更新内存，绝不替换全量首页缓存；离线、部分失败不删除旧缓存。
- 本次验证：Mobile 409/409 测试、ESLint、TypeScript、iOS/Android JS bundle 导出与鸿蒙 `npm run check` 通过。真机路由切换、FlatList 滚动帧率、原生 SQLite、弱网与 HAP 验收仍未执行。

### 2027-01-02：会话列表筛选与目录增量同步

- 会话列表新增可选 `status=running|idle` 与 `query` 文本筛选，响应新增 `total/running` 表示筛选后、分页前的全局总数和运行中数量。筛选同时应用于标题、工作区名和桌面名，大小写不敏感且 `query` 上限 256 字符；未传 `limit` 时保持原全量响应兼容。
- 设备会话查找列表下推状态和文本筛选，使用 `total/running` 显示全局计数。只有旧 Server 未返回这些计数时，才继续使用逐页补全的本地搜索兜底。
- 新增 `session.summary` 目录事件：带 Connector 校验 `workspaceId` 元数据的 `session.event` 在原 bucket 照常广播，追加到设备与工作区隔离的 `__catalog__:<workspaceId>` 目录桶，数据仅包含允许的消息类型提示，不包含正文、工具参数或真实会话标识；`/v1/mobile/session-catalog/ws` 只转发匹配握手工作区的摘要事件，缺少元数据时 fail closed，不执行 Host `session.follow/unfollow`，不生成伪 DSH Session。设备会话查找列表可见时按当前设备/工作区订阅，事件后 300ms 防抖刷新第一页，离屏立即关闭。
- 目录订阅同样执行移动 token、workspace read、visibility/RevocationRegistry、慢消费者和服务端关停检查，可恢复断线有界重连，撤权停止重连并刷新授权状态；目录断开不影响其他目录订阅和既有 `assistant.stream`。目录事件只来自已有会话事件流，未 follow 的会话不保证产生摘要，30 秒聚焦刷新和手动刷新仍是必要兜底。
- 本次验证：主线 Mobile 416/416、Connector 456/456、双端 check、iOS/Android JS bundle 导出、`make check-server-rs` 和 `make test-e2e`（真实 Rust Server/Connector + 受控 Host 仿真）通过；隔离 PostgreSQL 18 下目录工作区隔离、撤权、Mobile follow 和 bootstrap 恢复测试通过。iOS/Android/鸿蒙真机路由与滚动、弱网重连、真实 DSH 和 HAP 验收仍未执行。

## P2：`session.sync` 增量协议

新增 additive v1 接口，既有 `/messages` 和 `session.transcript` 完全保留：

```text
GET /v1/mobile/sessions/{sessionId}/sync
  ?deviceId=...&workspaceId=...&afterSeq=...&limit=...

Connector command: session.sync
```

响应核心字段：

- `mode=snapshot|delta`：首次、冷启动或无法证明连续时使用 snapshot；只有可证明连续覆盖时才使用 delta。
- `messages`：完整移动端投影 upsert，按持久 seq 排序。
- `throughSeq`：本响应覆盖的 DSH log 高水位，不是 `max(message.seq)`；空消息也能推进水位。
- `hasMore`：只表示更新方向仍有 delta 页面。
- `historyCursor` / `historyHasMore`：只用于既有 `/messages` 向回加载历史。
- `projectionVersion`：变化时清空该会话缓存和游标，再从 snapshot 重建。

Connector 的 `SessionSyncResult` 不含路由身份；Server 在 RPC 前后重验 read，并补充 `sessionId/deviceId/workspaceId`。`session.sync` 与 `session.transcript` 一样是非持久只读命令，不写 durable/idempotency 记录。

### Connector 算法

- Host 没有 `afterSeq` 参数，Connector 只使用现有 `events` 的 `throughSeq`、`beforeSeq` 和 `maxMessages`。
- delta 固定观测上界，按事件记录数控制页面，最多 3 次 delta 读取，预留第 4 次给 snapshot 回退。
- 只有连续持久 seq 段覆盖 `(afterSeq, throughSeq]` 才返回 delta；序列空洞、超预算、预算裁剪、工具上下文或附件挂载不完整时回退 snapshot。
- `turn/start`、`turn/end` 和未闭合 `tool/call` 作为上下文保留，工具结果仍能生成正确摘要、时长和 turn。
- 客户端游标异常大于日志末尾时，返回空 delta 和真实 Host cut，允许客户端向后校正；不伪造未来高水位。

### App 恢复

- 新 Server/Connector：先读 SQLite 或内存游标，再按 `afterSeq` 追平；单轮最多 4 页，后续同步继续。
- 旧 Server：404 后回退 `/messages`，当前页面不再高频探测 `/sync`。
- 旧 Connector：`method_not_supported` 后走相同回退。
- snapshot 对齐基准窗口；projectionVersion 变化时先清缓存再重建。
- WSS 的临时流文本不写持久游标，持久事件和 turn/end 触发增量追平。

### P1：轮次生命周期元数据与超长正文无损补拉

- `/sync` 与 `/messages` 响应可携带顶层 `turns: MobileTurnInfo[]`（与 `messages` 分离），记录 `turn/start`/`turn/end` 的 `startSeq`/`endSeq`、`reason`、`durationMs` 和安全 `errorMessage`；客户端按 `turn` 合并且**已关闭事实不被旧开放事实覆盖**。因此即使没有新的 assistant 消息，迟到的 `turn/end`（中止/失败/token 上限/中断）也能到达移动端状态条，并抑制非 `completed` 轮次的自动朗读。
- 超过 32 KiB UTF-8 的单条正文在列表中返回 `partialText: true` + 内联预览（<=12 KiB）与 `fullTextBytes`，不再截断正文后冒充全文；客户端自动经 `GET /v1/mobile/sessions/{sessionId}/message-content`（command `session.message.fetch`）按 UTF-8 对齐字节分片拉取全文，严格核对连续偏移后整体替换该消息的 `text`（同一 `seq`，兼容现有按 seq 去重与缓存），补全前暂停该轮手动/自动全文朗读。`projectionVersion` 随该投影升级为 3，触发旧缓存自动快照重建。

完整协议见 [protocol/README.md](../protocol/README.md)。

## 验证记录

已执行：

- 主线 Mobile：336/336 测试通过，ESLint 和 TypeScript 通过；iOS/Android JS bundle 导出成功。
- SQLite：使用 Node 24 `node:sqlite` 真实 SQLite 引擎验证 WAL、持久化重开、账号隔离、500 条裁剪、参数绑定、回滚、撤权清理和并发序列化。
- Connector：425/425 测试通过，覆盖 snapshot/delta、连续分页、工具上下文、序列空洞回退和既有 transcript 兼容。
- Rust Server：`make check-server-rs` 全量通过（rustfmt、Clippy、PostgreSQL-only 依赖检查、workspace 构建与测试）；`/sync` 参数、响应身份和命令单元测试覆盖在内。
- 跨组件 E2E：真实 Rust Server + Connector + 独立 PostgreSQL 18 + 可控 Host，通过 snapshot、空 delta、未来游标修复、非法参数和 visibility 403。
- 协议：JSON/YAML、内部引用和 AJV 正/负样本校验通过。

未执行或不等同于：

- 未在 iOS/Android 真机或模拟器加载原生 `expo-sqlite`，未验证原生数据库文件保护、冷启动体验和弱网 UI。
- 未构建鸿蒙 HAP 或执行鸿蒙真机同步验收；鸿蒙当前只有内存增量，没有 SQLite 持久缓存。
- JS bundle、可控 Host E2E 不等于真实 DSH Agent 全链路或原生构建验收。
- 后台远程推送仍按独立设计推进，本次没有启用 APNs/Huawei Push Kit，也没有后台常驻 WSS。

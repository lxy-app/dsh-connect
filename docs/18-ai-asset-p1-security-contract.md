# AI 资产 P1：设备认领与主动发布安全契约（设计稿）

- 状态：**历史分发安全设计，当前暂停实施**。2026-12-05 用户转向参考 experts-management，先做单人专家 AI 创建的本机管理；本文件关于跨设备发布/下载/设备认领的 P1 切片不是现行实施任务。当前入口见 [AI 创建 MVP](20-expert-ai-creation-mvp.md)。一台桌面同一时刻仅有一名个人资产 Owner 的决定保留，旧专家不进入 P0 AI 资产盘点。首个跨设备发布资产类型未定，不据此预先开启专家/Skill/MCP 的发布按钮。
- 依据：[AI 资产总方案](17-ai-asset-management-armory-rfc.md)。P0 只读切片尚未在真实 DSH Profile 中安装验收；本稿不替代该验收，不更改运行中 Profile 或旧专家数据。

## 1. 事实与不能复用的授权

- 桌面 `Device` 虽有可选归属字段 `owner_user_id`（个人配对归属，见 [app 设备模型](../server-rs/crates/app/src/device.rs)），但设备配对归属、设备身份与本文的个人资产 Owner 认领不是同一证明；已认证 Connector WSS 只证明设备令牌。旧专家提交以 WSS `deviceId` 为来源，**设备身份、配对码创建者、管理员身份、远控 `read/prompt` grant 均不是个人资产所有权证明**。[设备 Store](../server-rs/crates/infrastructure/src/devices.rs)、[Connector WSS](../server-rs/crates/adapter/src/connector/route.rs)；旧专家提交接口已退役，`server-rs` 不实现。
- Server 有真实的登录用户身份：Mobile access token 对应 `userId`，Admin 登录 session 也有真实用户；Admin bootstrap bearer 是合成 Owner，**不得持有或认领个人私有资产**。[Mobile 路由](../server-rs/crates/adapter/src/mobile.rs)、[Admin 身份](../server-rs/crates/adapter/src/admin.rs)。
- 旧设计针对的移动专家列表用工作区 `read` grant 列出桌面所有 installed 快照（含 `origin=personal`），`prompt` grant 还可选择使用；旧组织提交的正文对 Owner/Admin/Auditor 开放。**新目录 ACL 无法补救旧接口的个人可见性**，旧组织发布不能自动提升为私有（这是设计时针对旧接口的核查结论；旧移动专家专用列表与旧本机快照目录此后已退役/删除，现行移动路由与保留的 Admin 历史只读路由见 [Mobile 路由](../server-rs/crates/adapter/src/mobile.rs) 与 [Admin 访问路由](../server-rs/crates/adapter/src/admin_access.rs)）。

## 2. P1 切片与不可变边界

| 切片 | 最小交付 | 出口条件 |
|---|---|---|
| P1a 设备认领 | 一个登录真实用户发起、桌面 Owner 当面确认的短时单次挑战；绑定/解绑/换主、绑定修订与审计 | 用户、设备、实例三方一致；一设备仅一活跃个人 Owner；解绑后原文读取立刻失败 |
| P1b 旧接口隔离 | 旧个人专家远程列表/会话状态/选择/发送均处理 Owner 未知或不匹配；旧组织提交与历史只读不被重写 | 非 Owner 无新个人正文、无个人专家新 Turn；旧 Connector 不能静默绕开新校验 |
| P1c 主动发布目录 | 已认领 Owner 在本机逐项预览、确认后发布不可变版本；Server 按 `userId` 隔离个人目录 | 未选择的本机资产零上传；目录元数据不含正文、路径或秘密；重复请求稳定 |
| P1d 按需下载安装 | 另一台同一用户已认领桌面浏览目录，Owner 指定版本后申请原文、验摘要、预览差异、明确安装 | 列目录不触发下载；未装不显示 ready；失败不覆盖旧版，撤权后不得新增使用 |

P1a/b 在 P1c/d 上线前完成。资产种类按实际 Host 能力分别开关：role-only 专家不具备 Skill/MCP 执行能力；Skill 的目录与 Agent scope 核验、MCP 的连接/工具与本机凭据路径，各需单独通过验证，不能因通用目录完成就一起开放。执行权限仍取现有 `user × desktop × workspace × scope` 策略交集，**资产所有权只控制定义，不给会话提权**。

## 3. 双向认领的建议协议

1. 已登录真实 `userId`（Admin 真实 session 或 Mobile 身份，禁止 bootstrap）为指定 `deviceId` 申请一次挑战；Server 仅保存 challenge 摘要、用户 ID、设备 ID、实例 ID、到期时间、状态与随机请求 ID，不暴露任何设备或用户令牌。建议短时有效（如 2 分钟）；期限最终由安全评审决定。Server 不得因用户有该设备的远控 grant 而自动认领。
2. 桌面本机 Owner-only RPC 显示**请求账号、Server 实例标识、设备名称/指纹、过期时间**，用户核对并明确确认；Connector 仅通过当前已认证的 WSS 发送挑战 ID + 桌面确认事实，不接收手机/Server 指定的任意工作区或路径。拒绝、超时、离线均失败关闭。
3. Server 在事务中验证真实用户仍 active、设备非 revoked、挑战未用且未过期、`deviceId` 与已认证 WSS 相同、目标设备尚无不同活跃 Owner；原子消费挑战并以 CAS 写入单一绑定 `deviceId,userId,revision,status,confirmedAt`。并发确认只有一方成功；重复同请求仅返回原成功修订，不能重新绑定。两端回读同一 revision 后才在 UI 显示“已认领”。
4. 解绑/换主由当前绑定本人在登录态发起且桌面 Owner 确认；若设备或用户已被管理员吊销/禁用，Server 可直接强制撤销**资产读取权**并审计，但不得因此授予另一人所有权。换主先撤销旧 binding、增加 revision，再经新挑战绑定；不继承旧用户私有缓存、发布权或下载权。

绑定只证明“允许将此桌面作为该用户的个人资产设备”，**不自动授予其他登录用户的桌面远控权限**；共享桌面仍可通过团队资源和现有远控策略使用，但不能将他人的个人库挂到同一桌面。

## 4. 发布、目录、下载与安装的分离

- `Asset` 与 `AssetRelease` 使用独立新命名空间，`ownerUserId` 从已认证的绑定解析，不接受客户端提交的 `ownerUserId`；`releaseId + digest + immutable content` 固定。不要复用旧 `expertId+version` 全局唯一约束或旧组织 release 原文。个人草稿留本机，Server 只保存经用户逐项发布的版本。
- 发布操作：Owner 本机针对**一个**候选生成预览（资产身份、类型、来源、文件/变量**键名**、作用域、正文摘要/体积和风险），确认后以稳定 `requestId` 和预览 digest 发送。Server 再查 WSS 设备身份、绑定 revision、active 用户、单项大小与允许的无秘密格式；并发编辑用 expectedRevision/CAS。只有持久写入成功才回应“已发布”；请求结果未知时同 ID 查询/重试，不自动创建新版本。无网时保持本机，不自动排队上传整个盘点。
- 目录操作：用户登录态仅列自己或被授权团队的**受限元数据**。按设备视图不得下发个人内容；即使目录内可见，也显示“Server 有版本，本机未下载”，不能标“已安装/可用”。目录快照可以分页，但**不能以 list 为幌子拉正文或建本机缓存**。
- 下载操作：Owner 在目标桌面选具体 release 后，本机 Owner RPC 显示下载范围；Server 对该次请求重新验证用户、WSS `deviceId`、绑定 revision、`ownerUserId`、未撤回与版本摘要，提供受限正文；Connector 原文字节比对摘要。仅下载不得安装/执行。若用户在手机端浏览目录，手机不获原文或远程安装权限。
- 安装操作：桌面 Owner 另行查看版本/本机冲突与作用域差异并明确确认；安装后再读目标 Host 事实，失败显示 unavailable，不伪装成 ready。Skill/MCP 不承诺通用原子回滚；安装目标不可由 Server 或手机指定任意绝对地址。密钥只在本机凭据通道配置，不进入资产正文、Server 日志或审计。

候选端点名称沿用 [总方案的接口草案](17-ai-asset-management-armory-rfc.md) 作为讨论用语，不是已冻结 OpenAPI/AsyncAPI；正式实现时同时更新协议、Server/Connector/双壳客户端与 E2E。

## 5. 撤权、旧专家与失败关闭

- **授权核验时点**：发布/下载在入站和返回原文前复核 binding revision、user active、device status、asset owner 与撤回水位；每次新 Turn 再查目标设备安装事实和已知撤回。解绑、设备吊销、用户禁用立即废止待处理挑战/下载资格，关闭相关流并审计；本地私有缓存先不可读、再安全清理并回报，不能把“清理尚在执行”说成“已经删净”。已经送达的旧数据不能从离线设备远程抹除，线下撤回不是即时生效保证。
- **旧专家保持独立**：P0 新资产盘点不展示旧 installed 专家，Connector 面板旧「专家」标签也已移除；本机旧快照、会话功能与组织审核数据暂保留，不物理清除或自动迁移。旧 `original_device_id` 与本机 `origin=personal` 都不能证明 `userId`；需要逐项经本人确认和可验证绑定后才可选择在**新库重新发布**，绝不改变旧 releaseId/摘要或历史 Session Log。
- **P1 上线硬门**：旧移动 `list/get/prompt` 与 Connector 已安装专家投影都要同时审计，未知 Owner 的旧 personal 从远程目录与**新 Turn** 失败关闭；无法校验的旧 Connector 不得走可绕开归属的专家新发送。已选历史会话引用应保留只读状态，后续使用报明确错误，不能默默换普通助手；组织专家仍按原发布/撤回事实处理。当前任何旧接口残留都不允许宣称“个人私有访问已保障”。
- **个人内容保密**：Server 需做大小限制、静态加密、备份恢复、严格 ACL 与审计，管理员不能因角色默认读取个人正文。目录元数据仍可能敏感（名称、MCP 主机名、变量键名），仅授权主体可见，审计不记录原文和秘密。sha256 只保证字节一致，不证明 Skill/MCP 安全。

## 6. 发布门的验证矩阵

- 身份：同一设备并发两用户认领、挑战超时/重放/被盗用、错误实例或设备、bootstrap、禁用用户、换主及 revision 失效；PostgreSQL 18 事务与并发语义。
- 访问：本人双设备成功，另一人有 `read/prompt` grant 却列不到个人正文且不能发送旧 personal 专家；管理员/Auditor 不可读个人正文；老客户端不能降级为普通 prompt；撤权与下载竞态、离线缓存、目录不触发正文传输。
- 版本与内容：重复 requestId、并行发布、摘要冲突、坏包/路径穿越/软链接、Skill scope 同名冲突、MCP 凭据字段拒绝、设备安装中断补偿、旧历史只读。
- 验收口径：契约测试、Server PostgreSQL 18 集成测试（`make check-server-rs`）、Connector Node 测试、跨组件 E2E 与真实 DSH 两设备/断网/恢复；静态检查、仿真与本机测试均不能替代真实 Host 或手机真机验收。

## 7. 尚待决定（不自动假定）

- 首个上线资产种类与次序：role-only 专家、Skill 和 MCP 可分批；本轮用户未选，不据“跳过”擅自开启其中任何发布或安装入口。
- 历史已选专家的远程后续使用在归属未知时的具体 UX；默认拒绝新发送并保留只读历史，不擅自清空记录。
- 实例标识、挑战有效期、账号展示脱敏方式、离线缓存的物理清理时限、内容加密与备份方案，需工程与安全评审后定具体数值。

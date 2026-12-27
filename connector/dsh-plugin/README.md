# DSH Connect Connector（P0）

这是实际的 DeepSeek Harness 桌面 Connector，不是根目录的交互原型。

当前兼容 **DSH `^0.4.0-alpha.1`**（对应插件 `0.4.1`），不再支持 0.3.x 或 0.2.x；Node 要求 `^24.22.3 || >=26.13.1`。DSH 0.4.x（含 `0.4.0-alpha.1`）请安装 `@lxyapp/dsh-connect@0.4.1`；DSH 0.3.x 请安装 `@lxyapp/dsh-connect@0.3.3`；DSH 0.2.x 请安装 `@lxyapp/dsh-connect@0.2.x`。DSH 按 `engines.dsh` 这一 SemVer 范围做兼容性预检，范围外会在启动时直接禁用 bundle，侧边栏不会出现 Connector 面板，不能使用“版本豁免”代替适配。

0.4 适配核对了 `v0.3.0-rc.1` 至 `v0.4.0-alpha.1` 的相关升级指南和实际运行接口。Workspace 不再暴露 `Workspace.path`，Connector 统一通过 `workspace.defaultEnvironmentId` 与 `workspaceRegistry.environments.mainDirectory()` 读取默认 Environment 的主目录；线上 `WorkspaceInfo.path` 的名称与含义保持不变，授权仍按稳定 workspace id 和真实 `sessionIds` 归属执行，附件根目录无法解析时失败关闭。Session list 仍只发送 `cursor`，历史仍使用 `SessionController.events()`；`agents.create()`、prompt/follow/projection、反馈、附件、上传、模型选择与交互事件的现有公开调用保持兼容，未把 AgentFactory 的内部迁移误套到 `agents.create()` 调用方。Web Client 的 inputTriggers、`sessions.sessionOf`、conversation input、userText、现有 Slot 与 `useTheme` 均已对照 0.4 源码及实时 Slot 目录核对，manifest 也补齐了直接使用的 Client 包。旧专家 guard API 缺席不会跳过历史预选事实检查，含退役历史的 Session 继续失败关闭。

DSH 0.4 自身会把 Workspace/Schedule 持久数据升级到新版本，并可能在新会话轮次写入旧版无法读取的事件；本 Connector 不执行也不回退这项 Host 数据迁移。若需要保留回退 DSH 0.3 的能力，必须在首次启动 0.4 之前停止 DSH 并备份 `<DSH_HOME>/storages/workspace.json`、`schedule.json`（或对应 SQLite 数据库）；已经运行 0.4 后，不要仅靠降级 Connector 或 DSH 试图回滚。上游模型目录也可能删除旧模型或推理档位，升级后出现 `model_unavailable` 时应先在 DSH 中重新选择有效模型。

`@deepseek-ai/dsh-*` Host 包由 DSH 运行时提供，不写入运行时 `peerDependencies`。`@deepseek-ai/dsh-api-session-controller@0.4.0-alpha.1`、`@deepseek-ai/dsh-api-settings-controller@0.4.0-alpha.1`、`@deepseek-ai/dsh-system-prompt@0.4.0-alpha.1` 与 `@deepseek-ai/dsh-workspace@0.4.0-alpha.1` 只作为 `devDependencies`，供编译期 Host DTO 合约测试使用。升入未验证的 DSH 版本后仍须重新核对 Host 方法签名、事件 DTO、插件生命周期和真实 Agent 闭环，不能只放宽版本范围。

从 `0.2.3` 起，Host 先按路由的 `auth: 'required'` 完成准入，再把已认证 Peer 传给路由 handler。Connector 的 `/dsh-connect` RPC 因此直接使用该 Peer；若在插件作用域内再次调用 `connection.admit()`，Cordis 会因该作用域未注入 `connection.authentication` 而抛错，Host 只回空体 HTTP 400（面板显示 `transport failure for /dsh-connect/status.get: HTTP 400`）。旧版 0.2.x 不向 handler 传 Peer，仍走本地准入回退，两代 Host 共用同一路由实现。

## 已实现

- 持久化 npm bundle，Host 命名导出 `apply/inject`。
- DSH 侧边栏桌面面板：Server 配置保存、一次性配对码、桌面名称、指纹核对、工作区多选和动作授权。首次授权用“查看并推进”（`read + prompt + cancel`，默认）或“仅查看”（`read`）替代技术 scopes 复选框；“允许远程审批”（`approve`）和语音能力均为独立选项且默认关闭。工作区仍须逐项明确选择，不会默认全选。配对完成后仍可在“桌面授权范围”的高级编辑器中随时增减工作区和动作（`pair.updateGrants`，无需重新配对）。手机权限由后端用户策略与这里开放的桌面范围取交集，不再提供逐手机申请审批卡片。高级工作区授权支持三态全选、名称/路径搜索、“仅看已选”和固定高度列表内滚动；搜索与筛选不改变已有选择，全选始终作用于全部工作区，空工作区或空动作不能保存。面板品牌色使用石墨/银白令牌，按宿主实际背景亮度切换明暗主题和主按钮对比前景色，不继承宿主的高饱和品牌色。
- P0「专家 → 本机资源盘点」页提供 Owner-only `asset.local.list` 只读盘点：选择工作区后列举该工作区 cwd 下 Skill registry 的全局层胜出项，以及全局 MCP manager 的名称与连接状态；只展示最多 200 项，不返回 Skill 正文/路径、MCP 连接配置、密钥或错误详情。旧版专家的**当前 Connector 面板标签已移除**，其数据与原有会话/远程链路未删除；旧版专家也不在新资产盘点中展示或自动迁移。Skill 的 scoped preset 层、未完成发现和不受 manager 管理的 MCP 均不构成“未安装”结论；连接状态也不代表会话实际可调用。盘点不会发布到 Server、自动拉取、下载、安装或改变会话权限。个人资产后续须逐项主动发布到 Server，其他设备按需下载安装，详见 [AI 资产 RFC](../../docs/17-ai-asset-management-armory-rfc.md)。
- 新「专家 → 专家管理」页的单人专家创作（首个切片）：输入自然语言需求后通过独立 DSH Agent 生成受限 JSON/角色 MD 候选；模型下拉框通过 `modelController.catalog()` 读取当前可用 provider/model，默认选中 DSH 默认模型，允许切换及切回，且只把确认的选择用于本次生成，不写回全局默认模型；目录加载有明确状态，失败或无可用模型时可在保留描述的情况下手动重试；描述在提交前按 UTF-8 的 4096 字节上限校验。生成进行中锁定选择；Host 在启动任务前重新校验精确 provider/model，已失效选择失败关闭并刷新目录。失败区域按错误码提供安全的原因与处理建议，输出字段校验单独归为 `invalid_draft`；Connector 自有 `ProtocolError` 的清洗诊断和错误码放在折叠技术详情中，模型目录与提供方原始错误文本不透传，RPC 日志也只记录清理后的错误码。传输或状态查询结果未知时停止“正在生成”状态和自动轮询，保留原任务跟踪并提供手动重新查询，同时锁定已有专家编辑；检测到原请求已有 Session 时只引导人工核对与显式停止跟踪，不把重复读取缓存伪装成恢复。所有未知状态都不能换 requestId 盲目重发。用户可编辑预览，确认后仅写入 `$DSH_HOME/dsh-connect/generated-experts/<name>/`（未配置 `DSH_HOME` 则使用 `~/.dsh/dsh-connect/generated-experts/<name>/`）中的 `.codebuddy-plugin/plugin.json` 与 `agents/agent.md`；与旧 `dsh_connect_experts` 草稿/安装快照隔离；新建文件只注册为仅用户可调用的独立 Skill，不开放旧持久专家会话或 Server 发布。该 Agent 的输入进入 DSH Session Log 并发送到所选模型提供方，Host 作用域拒绝工具执行；测试用替身，不调用真实模型。用户确认后，当前运行 Profile 中的本地链接 bundle 已重新加载（管理器返回 `applied`，Client 面板 Slot 活跃）；隔离真实 DSH `0.2.2-rc.5` Host + 假模型的 Agent 创建/独立进程恢复/本机保存通过。**本轮模型切换、错误详情与列表布局尚未完成浏览器视觉验收或真实付费模型调用**，不可据此承诺页面交互与实际模型输出一定成功。
- 新单条专家使用（**此前纯文本路径已由用户手工确认：弹窗/短标识/原纯文本保留，新测试会话一次原生 Send/Enter 收到精确 Skill 注入并按角色回答；本轮带附件改动通过源码核对、Connector 全套测试（`npm test`，320 项）和隔离真实 Skill Registry + tool-skill 注入 spike，尚未重载当前 Profile，也未在真实浏览器用真实 PNG/文件验收**）：会话输入栏「＋ 专家」打开可搜索单人专家弹窗，选中并确认后在原有纯文本前插入 `专家 · 名称` 原子引用，保留用户草稿；**截图、图片和普通文件附件不再拦截**，选择、切换和移除只改写开头文本 span（`slash/input-insert-reference` / `slash/input-insert-text`），不读取、不复制、不丢失、不重排附件；**选择后不在输入栏追加常驻提示文本**：`专家 · 名称` 引用 chip 本身即确认，触发按钮固定为 28px 单行（`flex:none` / `flex-wrap:nowrap`），长文案不再换行撑高输入框；@ 引用、其他起始 slash 命令、原生 Quote 和发送/执行中状态仍拒绝，原因改走宿主 composer 的 error toast（`SessionInput.notify`），不占用输入栏布局，旧 Host 缺少 `notify` 时只保留本地状态。本条仍由原生 Send/Enter 发送：引用 codec 在发送前调用 Owner-only `expert.invocation.check`，核对完整修订号仍存在、Host 守卫已就绪且 Skill 仍解析到本提供者，通过后才转换成 `/dshc-expert-<name>-<digest12>`；编辑后旧引用不能加载新版正文。任何核对失败都保留草稿和附件、不提交，也不会按普通助手发送；仅含附件的草稿序列化为裸指令，与文本、附件作为同一条消息只提交一次，重试沿用原生 requestId 语义。Host `agent/pre-step` 守卫在插件可监听时常驻并前置：除未知、被编辑、被其他提供者覆盖、畸形、多个 token 外，还要求本步确实带有该 token 的 `skill-invocation` 注入，否则拒绝，不降级为普通助手；纯文本裸 token 仍拒绝，与附件同一条消息的裸 token 允许。消息已被接受后才在模型边界被拒绝时，输入框上方显示原因以及“消息文本和附件仍在会话记录中、模型没有运行”的说明，可关闭（`expert.invocation.status/dismiss`）。若 source 整体缺席，结构引用序列化失败会留稿；若它退化为普通文本则不可执行 sentinel 在 Host 插件仍存在时被拒绝。注册 `userInvocable:true/modelInvocable:false` 的名字空间，**整套插件缺席时 DSH 仍可能把失效 /name 当普通文本**；这是用户确认接受的风险。
  - 专家引用的会话展示只改变表现层：桌面 Client 在支持 `uiConversation.userText` 时以更高优先级匹配消息开头的完整 `dshc-expert` token，使用插件自有的轻量引用控件显示与输入框同一 `newExpertSelected` 词典键；加载中显示中性“专家”，旧修订显示“已更新”，删除或读取失败回退原指令并提示。名称解析通过 Owner-only `expert.presentation.get` 只读元数据与修订标记，不读取 `agent.md`，按 token 合并查询并定时刷新；缺少扩展点时静默保留原生展示。chip 的悬停标题和隐藏选区源保留原始指令，Session Log、模型输入、原生发送、守卫和草稿均不改写。移动 transcript 同样保留原始 `text`，仅附加可选 `expert={command,displayName?,status}` 供双端 App 展示，字段缺失或不可用回退原文。
  - 专家会话的自动兜底标题在 Host 源头可读化：DSH 从首条原始用户消息生成 `source=fallback` 标题后，Connector 核对对应消息确为完整 `dshc-expert` 调用，在 Session 发布边界后的微任务中追加一个新的 fallback 标题；有正文时去除指令并截取正文，纯附件或空正文先显示“专家会话”，可读取显示名时再精炼为“专家 · 名称”。原始用户消息、原始标题事件和正常模型 Provider 标题均保留，用户改名及并发更新的较新标题优先，专家读取失败不暴露内部 token。该兼容路径不替换全局标题 Provider、不调用自动 `rename()`，桌面与移动端继续消费同一 DSH `title` 投影；只处理插件加载后新产生的原始自动兜底，不批量改写历史标题，也不改变标题模型自身的输入。
- 专家头像基础能力（Issue #123）：无头像历史数据通过 `expert.avatar.get` 获得稳定默认字符与配色，无需迁移；自定义 PNG 以独立 `avatar/` 资源目录和 `avatarRevision` 保存在本机专家下，支持创建随专家确认写入、正文编辑保留，以及头像独立新增/替换/恢复默认和双重 CAS。头像不进入专家内容修订、Skill token、角色正文或移动消息协议；资源缺失、损坏、超限或非法元数据只回退默认头像，不影响完整专家读取和调用。基础层本身不包含创建/编辑 UI、AI 生成、上传裁切或跨端展示，内置资源由 #124 交付；PNG 校验覆盖签名/IHDR、尺寸/字节边界与内容摘要，不等同于完整像素解码或浏览器视觉验收。
- 内置专家头像资源与通用选择器（Issue #124）：`assets/expert-avatars/v1/` 提供 12 套专业轻写实 3D 造型及男女各一的真实 PNG，Owner-only `expert.avatar.builtin.list` 每次重新读取并校验资源，返回版本化 data URL 和逐资源不可用状态；单个损坏项不影响其他候选，整包错误不泄露路径。Client 的 `ExpertAvatarPicker` 支持全部/男性/女性筛选、可访问候选名、大图预览、图片失败回退、取消、恢复默认和精确资源版本草稿，AI 生成/上传仅保留禁用扩展位。选用只回调上层草稿，组件由 #125 挂载到创建/编辑页；真实浏览器视觉/键盘验收在页面接入后单独核对。`scripts/generate-expert-avatars.py` 仅在维护者更新头像资源后手动执行：它校验 24 张已检入 PNG 的格式、尺寸、模式与 40 KiB 上限，并重建 manifest 和联系表；不合成图片，正常构建和运行不依赖 Python。
- 创建/编辑头像闭环（Issue #125）：专家草稿预览提供 96px 与小尺寸头像、默认预览、选择/更换、恢复默认和待保存状态。新建保存可携带内置 `assetId + avatarRevision`，Host 重新读取真实资源并复核；编辑文字省略头像字段以精确保留，只换头像或同时修改使用内容/头像双重 CAS，JSON、Markdown、头像在同一 stage 整体换版且旧目录完整备份。`expert.avatar.default.get` 为未保存草稿提供默认预览，取消弹窗不改草稿，取消编辑/覆盖草稿需确认，保存冲突保留文字与头像草稿。管理列表/选择弹窗展示由 #126 接入，AI 生成或上传仍未实现；真实浏览器与当前 Profile 验收状态应单独记录，不能用 VM 测试代替。
- 专家管理与选择弹窗头像展示（Issue #126）：本机新建专家列表在名称/职业左侧显示 40px 头像，「＋专家」卡片改为头像+文本横向布局并附独立选中勾选；复用 `expert.avatar.get/default.get`，按 name+displayName 合并并发读取，成功缓存 30 秒、失败缓存 5 秒且最多 256 项，打开目录和保存成功后主动失效并通知已挂载视图，旧代际迟到结果不得覆盖新头像。加载/损坏/版本失败回退确定性默认头像，不增加不可用专家计数；未保存草稿仍只在编辑预览。搜索、选用、切换、移除、发送前精确 revision、原始 slash、文字与附件顺序均不改变。长描述最多两行，头像和按钮不参与嵌套点击。真实浏览器明暗主题、50 条候选、键盘和读屏验收仍需在当前 Profile 重载后执行。
- `/dsh-connect` 自定义 unary RPC，仅 owner peer 可调用；会话流不经过该 RPC。
- 单条主动出站 Connector WSS，心跳、指数退避、设备令牌重连和固定背压上限。
- `session.list/create/page/transcript/prompt/follow/unfollow/cancel` Host 适配；`session.transcript` 保留 user/assistant 对话文本，并把 `tool/call` + `tool/result` 投影成单行步骤（`toolName`、脱敏摘要、状态、耗时、turn）；工具参数、命令输出、推理内容以及注入的 runtime/time/skill context 不进入移动 transcript；历史分页未显式指定 cut 时省略 `throughSeq`，由 Host `events()` 在观察到的日志末尾读取并返回精确 `cursor`；list 的 cached/sequenced projection 只用于列表投影和运行状态，不再作为历史水位，超出体积预算时优先保留最新消息。
- `session.list` 最近八条诊断只在当前 Host 内存中保留请求哈希、固定阶段、时间、Host 耗时、响应字节数和固定发送错误分类（含 `payload_too_large`），由 Owner-only `status.get` 在 Connector 面板显示最近五条；不持久化原始请求标识、Token、工作区路径或会话正文。列表帧超过 64 KiB 时，Connector 立即回传小型 `payload_too_large` 错误，不再让 Server 将发送失败误报成 15 秒桌面超时；此保护不截断会话，也不代替完整列表分页。源码构建不会自动改变已运行插件，加载新代码需另行确认。
- 使用 `workspaceRegistry.sessionIds` 校验真实 session → workspace 归属，默认拒绝；归属变化会撤销旧权限和 active follow。
- prompt 与模型选择全链路 `requestId` 去重，超时后不盲目重新提交。
- `session.model.catalog` 组合 `modelCatalog + projections`，只读目录不唤醒冷 Agent；省略 `sessionId` 时仅校验 workspace read grant 并调用 `modelCatalog`，返回 `new-session` 草稿投影，不创建 Session、不读 projections 或 resolve Agent；`session.model.select` 重新校验 provider/model/reasoningEffort 后直接调用公开 `agent.model.select`，prompt 与切换按 sessionId 串行，迁移未完成时失败关闭。
- `session.preset.get` 先校验 Session 的 read 权限与真实 workspace 归属，再读取 `projections({sessionId}, signal)`；仅 sequenced 的 `standard|cordis` 返回 ready，迁移、缺失或未知值返回 unknown，null 返回 not_found。查询不创建/修改 Session、不 resolve Agent、不改桌面默认。
- `session.feedback.list/put/delete` 通过可选 `ctx.get('messageFeedback')` 调用 Host，三者均要求 prompt scope 并校验真实 Session 归属；版本冲突、目标缺失、空白/超长 note 分别归一化为 conflict、not_found、invalid_request、payload_too_large，旧 Host 返回 method_not_supported。反馈只写 Host Session Log；Connector 仅在进程内 requestId cache 防重，不写 Connector 持久状态，Server 也不保存反馈结果。
- 附件收发：支持 `session.attachment.fetch` 按会话附件索引与声明基线读取工作区交付文件并回传 Server；`session.prompt` 支持手机已上传附件的 image/file content parts 及本机 Generated Expert 引用 prompt（含附件路径），移动端查看器另提供系统分享与 Android SAF 保存。
- follow opening snapshot、持久事件去重/空洞检测、assistant stream 独立坐标；移动端 follow 使用 `compact` 省略大快照，assistant stream 归一化为 `start/delta/end` 文本增量；最后一个 App 事件连接关闭后显式 unfollow。
- 插件卸载/断连时取消 Host 调用和旧 follow；恢复以 DSH snapshot 为准。
- 通过同一条已认证出站 WSS 发送 `request` 信封：`pair.updateGrants` 更新桌面自身授权范围，`interaction.audience` 查询当前有无具备用户级 `approve` 权限的 active 手机（旧 Server 仍按“正在轮询”判定）。
- 旧 Expert 专用链已进入**停写退役**：全局 `/expert` 命令不再注册，旧桌面 Owner RPC 的新建/准备/提交/目录安装/专用发送，以及旧移动远程目录和专用发送均明确返回 `method_not_supported`，不会回落普通 `session.prompt`。旧 `/dsc-expert-*` 草稿与手输 `/expert` 在浏览器 Client 正常加载时由墓碑 Source 拦截并留稿；旧 Session 投影、冻结请求只读对账、Admin 历史详情与原数据仍保留，不声称已永久清库。已接受的旧 requestId 仍按 Server 持久结果回放，未知结果不得换 ID 盲重发。
- 旧 Runtime 保留 `dshConnectExpert` 历史事件折叠与当前角色的只读防护；当前 Connector 会在普通远端 prompt 准入前检查旧请求事实，在 `agent/pre-step` 拒绝历史旧会话进入模型，新「＋ 专家」浮层也拒绝在旧状态/未知状态会话插入新 Skill 引用；旧会话风险提示与核对状态改在输入框上方的 Composer dock 常驻横幅展示，不再进入 28px 工具行（`dsc-expert-warning`），避免长文案撑高输入框。专家状态读取对未直接加入 Workspace 的子智能体/侧边 Session 使用 `sessionQuery.traceSession()` 沿 `parentSession` 血缘解析所属 Workspace；普通子智能体不再误报旧专家风险，血缘或历史仍无法确认时继续失败关闭。当前 DSH rc.5 缺少可验证的原生发送前强守卫：旧 Session 的浏览器原生 Send 仍可能先写入 user/message 或清除草稿，即使随后拒绝模型请求。应新建普通会话继续；插件缺席/半加载时 `/expert` 仍可能被当普通文本。新本机 AI 创建/单条 `dshc-expert-*` Skill 路径独立，不受旧命令退役影响。物理数据删除及迁移需另行确认，参见 [退役计划](../../docs/19-legacy-expert-retirement-plan.md)。

## 安全边界

- 未确认桌面授权前不接受会话命令。
- 首次授权不默认选择任何工作区，必须由桌面用户逐项勾选并点击“确认授权并上线”。个人配对挑战会显示 Server 派生的目标账号（显示名和邮箱），用于在授权前核对错码。控制级别默认“查看并推进”，实际提交 `read + prompt + cancel`；切换到“仅查看”后只提交 `read`。`approve` 与 `speech` 始终默认关闭，只能独立显式开启；每次重新配对都重置为空工作区和安全 scopes，不继承上次高风险授权。`pair.authorize` 的请求结构与 Host/Server 校验不变。
- 创建会话也要求 `prompt` scope。
- 原生语音识别与朗读使用独立 `speech` scope，默认关闭。Connector 动态探测可选 `speechController` / `readAloud` Host 服务；录音分片只在内存中组装为一次完整 WAV 转写，朗读按持久 `sessionId + messageId` 逐帧拉取。Server 与 Connector 均校验用户/工作区归属，撤销、登出或断线会取消相应 Host 工作，音频不进入 Session、附件或审计正文。ASR 完成调用与 TTS 拉取受当前 120 秒命令上限约束，不能在超时后换 requestId 盲目重试。
- 不支持任意 `cwd`、任意 Shell 或远程关闭审批。附件只接受会话中明确声明的交付文件：手机仅持有不透明 id，Connector 校验工作区边界、敏感名单、符号链接与声明基线后通过 Host `workspaceFiles` 读取，不提供任意路径读盘。正文 Markdown 图片只在目标路径与同轮声明精确匹配时改写为 `dsh-attachment://<id>`；普通链接、同名文件和歧义重复声明不做猜测，也不修改 DSH Session Log。
- DSH 0.4 的多目录 Environment 当前仅以默认主目录作为 Connector 附件与相对链接根目录；其他资源目录中的路径会失败关闭，不会退回进程 cwd 或自动扩大授权边界。
- 远程审批/提问使用 `prepend` 注册 `approval/request` 与 `user-questions/request` answerer，先查询 Server `interaction.audience`：新版 Server 在有获授权 active 手机时转发请求，不以 App 是否保持前台/最近轮询为准；旧 Server 的 `watching` 查询沿用旧行为，因而未升级 Server 时仍可能无法跨端展示。
- DSH 0.4 带固定/持久权限动作的 `approval` intent 始终留在桌面，不把“始终允许/拒绝”等选项平铺成手机通用回答。超过移动端上限、id/选项标签需改写、重复或长 `plan-review` 正文等无法无损表达的提问也整批交回桌面，不截断后作答；Connector 停止或重配时，未答请求先撤回手机副本，再交回桌面原生 answerer。
- 同一条 pending 请求可在手机会话页、桌面 DSH 对应会话的 `conversation.input.dock` 和桌面 Connector 面板同时展示。桌面会话内卡严格按 Slot 提供的 `sessionId` 筛选：切换会话会重挂载，不闪现其他会话的卡，按 2 秒轮询更新；新卡到达时仅播报一次读屏提示，倒计时不持续播报。它是 composer 上方可滚动的**内嵌共享卡，不是原生模态弹窗**，复用宿主 `--dsh-chat-content-width` 与正文同宽居中，窄列和嵌入会话按正文两侧留白同步收缩；加载失败暂停本页决定，Owner-only RPC 拒绝则隐藏卡，结果不确定时持续标为待确认且不盲目重试。该 Slot 注册独立 id `dsh-connect-approval`（order 5），不覆盖 DSH 自身答复器。Owner 可在任一桌面入口直接“允许一次”“拒绝”或回答问题（多选/自定义按 DSH 校验），通过 owner-only `interaction.decide` RPC 与手机 `interaction.respond` 争夺 Connector 同一待处理状态，只有第一个有效决定生效；迟到的一端被拒绝。桌面“转到 DSH 会话处理”仍先撤销手机副本，再启动 Host 原生答复链，按钮本身不批准。
- 新版 Server 的 `interaction.audience.ttlMs` 是窗口权威值，Connector 减去 1 秒传输裕量后作为 `interaction.request.expiresAt`，**不再被默认 60 秒 grace 截短**。Admin 的 Server TTL 默认 600 秒、可设 30–86400 秒；已存在的卡片不因配置变化延长。仅在 Server 不提供 TTL 时，`DSH_CONNECT_INTERACTION_GRACE_MS` 作为旧版回退窗口（默认 60 秒，可设 1000–86400000 毫秒，旧版无 TTL hint 时最多 6 秒）。窗口结束或断线时撤回手机副本，再调用 `next()` 交给桌面原生答复链；中途收紧 Server TTL 可提前使手机副本失效。
- 没有符合授权条件的手机时直接走桌面原生链，手机不会收到无法处理的副本。
- 桌面授权可在面板中随时收窄或放宽：通过 `pair.updateGrants` 保存并经 Server 接受后，Connector 持久化新范围并立即重建本地 Host 策略，后续指令（包括已授权手机发起的指令）都按新范围校验，无需重新配对，也不删除 DSH 本地会话。手机实际权限由“设备所有者派生范围 ∪ 启用的共享策略”与桌面当前开放范围、本人空间可见性共同取交集，不提供逐手机访问申请卡片；被桌面收窄的 scope 重新勾选保存后即按该交集恢复生效。若旧设备记录缺少 `approve`，在“桌面授权范围”中勾选“远程审批”并保存即可向 Server 与本地策略开放桌面侧 `approve` grant；手机能否处理审批仍受远程审批策略与用户有效权限约束。未授权时 Connector 不转发任何审批，桌面链保持原样。
- 只有同时具备 `approve` scope 且会话所属工作区已授权时才转发；Server 侧还要求手机 grant 含 `approve`，形成双重校验。撤回、离线、无答案都不会伪造批准。
- 手机 App 前台每 2 秒轮询并在回到前台时立即刷新；新版 Server 对新请求的转发资格由授权及 active 状态决定，手机是否前台只影响发现和刷新延迟，不影响桌面审批卡生成。当前未实现 APNs/FCM 推送；手机在后台时不保证及时看到请求。
- Server/Connector 不直接读写 DSH Session Log 文件。
- 模型切换不调用会保存部署默认值的 `sessionController.selectModel`，不调用 `agentDefaultModel.saveSelection`，也不通过读改写恢复默认值；只追加当前 Session 的 `model/selection` 事件。
- 设备令牌不会通过状态 RPC 返回。P0 本地状态文件权限为 `0600`；生产版本仍应接入系统 Keychain/Keystore 或 DSH secret store。

默认 Connector 状态文件：

```text
~/.dsh-connect/connector.json
```

开发/测试可用 `DSH_CONNECT_STATE_FILE` 覆盖。状态文件包含设备凭据，不应提交到仓库或发送到其他 Server。写入在同一 Host 进程内按文件名串行并原子替换；不要让多个 DSH 进程共享同一状态文件。损坏状态会按未配对失败关闭，用户需重新配对。

正式面板通过 `settings.update` 保存 Server 地址和桌面名称。未保存界面配置时，`DSH_CONNECT_URL`（兼容别名 `DSH_CONNECT_SERVER_URL`）仅作为初始连接地址；用户在界面保存后，持久配置优先于环境变量。更换已配对 Server 必须明确确认并重新配对，旧设备令牌不会发送到新 Server。

若配对在 `pair.complete` 传输或本地凭据落盘前中断，Server 不会恢复明文设备令牌。面板会使旧 challenge 失效；请生成新配对码重配，不要复用旧指纹或旧 challenge。`pair.start` 和 `pair.authorize` 发出后最多等待 15 秒；超时或收到不匹配 requestId 的回包不会写入设备凭据，超时后同样必须使用新配对码重试。

Host 注入必须包含 `workspaceFiles`：授权上线前会初始化附件读取能力，在 Cordis 中读取未声明注入的服务会直接失败，导致 `pair.authorize` 尚未发往 Server 就终止。

## 插件包

```sh
cd connector/dsh-plugin
npm install
npm run typecheck
npm run build
npm pack --dry-run
```

插件源码统一使用 TypeScript，位于 `src/`；`src/host-api.ts` 集中声明当前 DSH Host 契约，`src/types.ts` 声明 Connector 协议 DTO。`tsc` 将 Host 与 Web Client 构建到 `dist/`，Cordis 运行时只加载构建后的 JavaScript，不直接加载 `.ts`。DSH Web Client 通过经典脚本加载 `dist/client.js`，因此构建末尾会运行 `scripts/strip-client-export.mjs` 移除 TypeScript 自动添加的 `export {}`；删除该步骤会导致 `Unexpected token 'export'` 并阻止 Web 启动。调试客户端位于 `src/bin/`，测试位于 `test/`，均不进入运行时发布物。

运行时包包含 `dist/` 和 `cordis.patch.yml`，`package.json` 中声明了 `dsh.bundle.patch` 与 Web client。它是持久化 bundle，不能放入只支持受限动态 VM 的 Host runner。

安装时使用 DSH Plugin Manager 的本地 npm bundle 流程，并确认 DSH 版本与 `engines.dsh` 一致。真实安装、启停、升级和卸载必须按 `docs/04-implementation-roadmap.md` 验证；语法检查和打包成功不等于生命周期验收通过。

macOS Desktop 也可使用自带 CLI（路径按本机安装位置调整）：

```sh
APP='/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
CLI='/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'

ELECTRON_RUN_AS_NODE=1 "$APP" "$CLI" plugin --profile desktop add \
  '/absolute/path/to/lxyapp-dsh-connect-0.4.1.tgz'
ELECTRON_RUN_AS_NODE=1 "$APP" "$CLI" plugin --profile desktop why \
  '@lxyapp/dsh-connect'
```

CLI/pnpm 成功只表示包已安装并加入 Profile，不能证明 running Host 已 apply。必须在 Plugins 页确认 active；最快回退是先将 bundle Off，完整卸载命令为：

```sh
ELECTRON_RUN_AS_NODE=1 "$APP" "$CLI" plugin --profile desktop remove \
  '@lxyapp/dsh-connect'
```

pnpm/依赖日志位于 `~/.dsh/profiles/desktop/.plugin-manager/logs/operation-*/pnpm.log`。

## 桌面 RPC

Host `ctx.provide('dshConnectConnector')` 供 Host 内集成使用，Web 面板通过 `/dsh-connect` 调用：

| Endpoint | 用途 |
|---|---|
| `status.get` | 非敏感连接状态、配置来源，不返回设备令牌 |
| `workspace.list` | 当前 DSH 工作区基线 |
| `settings.update` | 校验并保存 Server 地址和桌面名称；已配对 Server 变更需确认 |
| `pair.start` | 校验配对码并等待桌面确认 |
| `pair.authorize` | 显式提交工作区和 scopes |
| `pair.cancel` | 取消待确认配对 |
| `connection.connect` | 使用已配对凭据重连 |
| `connection.disconnect` | 主动断开，不删除 DSH 会话 |
| `interaction.pending` | Owner-only 本地查看待处理审批/问题详情和截止时间 |
| `interaction.decide` | Owner-only 本地一次性批准、拒绝或回答，争夺同一 pending 状态；无法从手机/Server 调用 |
| `interaction.takeover` | Owner-only 撤回手机副本后转入 DSH 原生界面，不自动批准 |
| `expert.creation.model/start/status/save/get/update/list` | 新本机单人专家创建与修订，Owner-only；仅写独立 `generated-experts` 目录；save/update 可携带严格内置头像选择，update 按需提供双重 CAS |
| `expert.presentation.get` | Owner-only 专家引用显示名与 ready/updated/unavailable 状态；按 token 缓存，只读元数据和修订标记，不返回 `agent.md` |
| `expert.avatar.get` | Owner-only 当前头像只读投影；返回默认字符/配色或带独立 `avatarRevision` 的受控 PNG data URL，头像损坏仅回退，不返回路径或 `agent.md` |
| `expert.avatar.default.get` | Owner-only 未保存草稿的默认头像预览；仅接收安全 `name/displayName`，返回确定性字符、配色和默认 revision |
| `expert.avatar.builtin.list` | Owner-only 内置头像目录；逐资源重新校验，返回 12 组男女 PNG data URL、实际内容修订、目录修订和不可用项，不调用模型、不返回文件路径 |
| `expert.invocation.check/status/dismiss` | Owner-only 单条专家发送前核对（精确修订仍在、Host 守卫就绪、Skill 仍解析到本提供者）、模型边界拒绝原因查询与关闭；只返回 `expert_changed` / `expert_unavailable` / `invalid_request`，不返回专家正文、文件或注册表细节 |
| `expert.draft.list`, `expert.session.get/reconcile` | 旧专家草稿与历史 Session/请求的 Owner-only 只读兼容 |
| 旧 `expert.draft.upsert/prepare`, `expert.personal.save`, `expert.submission.submit`, `expert.catalog.list/install`, `expert.local.list`, `expert.session.prompt/select/wake/reconcileMalformed` | 新操作已退役，原 Owner 鉴权后返回 `method_not_supported`，不提交普通 prompt |

## 调试客户端

先启动 Go Server，再使用源码目录中的客户端（不会打入 Connector 运行时包）：

```sh
export DSH_CONNECT_URL='http://127.0.0.1:8787'
export DSH_CONNECT_TOKEN="$DSH_CONNECT_BOOTSTRAP_TOKEN"

npm --prefix connector/dsh-plugin run debug -- pair-code
npm --prefix connector/dsh-plugin run debug -- devices
npm --prefix connector/dsh-plugin run debug -- list --device dev_xxx
npm --prefix connector/dsh-plugin run debug -- create --device dev_xxx --workspace workspace-id
npm --prefix connector/dsh-plugin run debug -- follow --device dev_xxx --session session-id --cursor 0
npm --prefix connector/dsh-plugin run debug -- prompt --device dev_xxx --session session-id --text '继续修复测试' --request-id req_stable_1
npm --prefix connector/dsh-plugin run debug -- page --device dev_xxx --session session-id --limit 50
npm --prefix connector/dsh-plugin run debug -- cancel --device dev_xxx --session session-id
```

`accepted` 仅表示 DSH 准入，完成必须等待对应 turn 的持久 `turn/end`。重复逻辑请求应复用相同 `--request-id`。

Connector 不依赖 Host 的 resume cursor：从 `0.2.2-rc.5` 起 Host follow 不接受 resume cursor。外部 cursor 只记录客户端已确认水位，Connector 始终获取最新 opening snapshot（`recovery:'latest_snapshot'`），再按 `(sessionId,seq)` 去重或用 page 修复空洞；不会伪称 Host 从旧 cursor 回放。

## 测试

```sh
npm test
npm run test:e2e
```

- `npm test`：执行严格类型检查和 `tsc` 构建，再运行配对、权限、输入、游标、传输、Host DTO 和插件入口 TypeScript 单元测试；其中 Host DTO 合约测试按 `devDependencies` 里的 `@deepseek-ai/dsh-api-session-controller@0.4.0-alpha.1`、`@deepseek-ai/dsh-api-settings-controller@0.4.0-alpha.1`、`@deepseek-ai/dsh-system-prompt@0.4.0-alpha.1` 与 `@deepseek-ai/dsh-workspace@0.4.0-alpha.1` 类型编译。
- `npm run test:e2e`：执行类型检查后，构建并启动真实 Go Server，使用真实 Connector 协议/适配代码和可控 Host 仿真完成全闭环，包括模型目录、Session-only 切换、`model/selection` 事件与幂等重放；它会自动清理临时 Server 和状态。

默认仍构建 Go Server。需要验证其他预编译实现时，设置 `DSH_CONNECT_E2E_SERVER_BINARY` 为绝对路径（或相对仓库根目录的路径）；测试会跳过 `go build`，但以相同环境变量启动该二进制，并保留全部 HTTP/WSS/Connector 断言。Rust Server 另设 `DSH_CONNECT_E2E_SERVER_TOML=1`，测试会生成临时 TOML（写入 `api_enabled = true`、`run_migrations = true`、`attachments_mode = "readwrite"` 与 Owner 引导配置）并通过 `--config` 启动，业务配置不再使用环境变量；该模式强制要求预编译二进制且 `DSH_CONNECT_TEST_DATABASE_DIALECT=postgres`（并提供 `postgres://` 数据库 URL）。

针对 Rust 明确排除退役旧 Expert 接口的边界（见 [server-rs/TODO.md](../../server-rs/TODO.md)「用户明确排除的 5 个退役 Expert 接口」），脚本提供显式开关 **`DSH_CONNECT_E2E_SKIP_RETIRED_EXPERT=1`**：

- 仅允许字面量 `'1'`，且仅允许与 `DSH_CONNECT_E2E_SERVER_TOML=1` 同用（其他非空取值、或非 Rust TOML 模式都会在启动 Server 前报错退出）。
- 只集中跳过上述 5 个排除接口中本 E2E 覆盖的 **2 个 Mobile 退役接口断言**：`GET /v1/mobile/devices/{deviceId}/experts` 与 `POST /v1/mobile/sessions/{sessionId}/expert/prompt`（原断言期望 Go 墓碑路由返回 `method_not_supported`，而 Rust 按边界既不注册业务路由也不注册墓碑路由）。跳过时启动日志会打印跳过名单，末尾 JSON 输出 `skippedRetiredExpert` 名单且不将其计入 `coverage`。
- **其他断言全部保留不变**，包括现役 Generated Expert 目录、精确 revision prompt/重放/变更拒绝和 transcript Expert 展示投影。不开该开关时默认行为与原先完全一致（含完整退役墓碑断言）。

本地用 Rust 二进制 + PostgreSQL 18 运行现役跨组件 E2E（需先建一个独立空库，Rust 会按 TOML `run_migrations = true` 自动迁移）：

```sh
DSH_CONNECT_TEST_DATABASE_DIALECT=postgres \
DSH_CONNECT_E2E_DATABASE_URL='postgres://dsh@127.0.0.1:5432/dsh_connect_e2e_rust?sslmode=disable' \
DSH_CONNECT_E2E_SERVER_BINARY='server-rs/target/debug/dsh-connect-server' \
DSH_CONNECT_E2E_SERVER_TOML=1 \
DSH_CONNECT_E2E_SKIP_RETIRED_EXPERT=1 \
npm run test:e2e
```

2026-12-27 本地在隔离原生 PostgreSQL **18.3** 上以 `server-rs/target/debug/dsh-connect-server` + 可控 Host 实测该现役路径连续 **10/10 通过**，CI `e2e` job 的 `Run Rust cross-component E2E (active surface)` 步骤也复用同一 Rust 二进制执行该命令口径。另外，为避免 WS 101 升级完成早于 Host follow 建立导致的 `model.select` 丢事件竞态，Mobile 事件流在 `open()` 后会先等 `follow.result` 就绪（与 Bootstrap 流等 `session.snapshot` 一致），不改动任何断言。

Rust 只运行 PostgreSQL 18 路径，Go 默认路径仍同时覆盖 PostgreSQL 18 与 SQLite。即便 Rust 现役 E2E 通过，它也只是协议与跨组件集成验证，**不代表 Rust 已完整对齐 Go v1 或具备生产替换资格**。

E2E 是协议与跨语言集成验证，**不是实际 DSH 生命周期或真实 Agent 执行验收**。实际 DSH smoke path 应为：

```text
create → follow snapshot → prompt(queue,稳定 requestId)
→ durable user/assistant/tool events → 对应 turn/end
→ 同 requestId 重试不重复 → cancel → 重连 snapshot 对齐
```

## 当前尚未包含

- APNs/FCM 推送：尚未接入；会话运行中的回复通过 `/v1/mobile/events/ws` 实时流更新并在断流时回退轮询/分页刷新，待处理审批由手机端前台定时轮询与回前台刷新获取。
- 会话中途切换 Agent Preset 与多实例 Server：新建会话已支持选择“跟随桌面默认 / `standard` / `cordis`”并提供只读 `session.preset.get` 投影，但已创建会话不支持中途更换 Agent Preset（仅支持模型切换）；多实例 Server 共享 Hub、flight、限流与审批 pending 状态不在当前单实例架构内。
- 大于 64 KiB 的单帧分块发送：Connector `maxPayload` 默认 64 KiB，超限会明确报 `payload_too_large` 并依靠 snapshot/page 恢复，不会静默丢弃。
- 系统安全存储中的设备密钥，以及 Connector 请求结果的持久化缓存。

## 许可证与品牌

本包原创代码以 `AGPL-3.0-only` 授权，完整许可证、版权说明和品牌政策分别随包附带于 `LICENSE`、`NOTICE` 与 `TRADEMARK.md`。修改后分发本包或提供受其覆盖的网络服务时，应遵守 AGPL 的对应源代码义务。

随包 `icon.svg` 及其他 DSH Connect 官方品牌素材不以 AGPL 授权。公开修改版与 fork 应更换官方品牌，不得冒充官方版本；详细边界见随包品牌政策。第三方依赖仍遵循各自许可证。

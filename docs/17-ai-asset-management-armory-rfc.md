# DSH Connect AI 资产管理方案（参考 dsh-armory）

- 状态：**历史方案，2026-12-05 已暂停实施：用户决定不再以 dsh-armory 作为专家管理参考，改借鉴 experts-management，先做单人专家 AI 创建的本机管理；Skill/MCP、跨设备发布及团队能力后置。本文早期的 P1–P4 顺序不再是当前实施计划。** P0 Skill/MCP 只读盘点源码存在，尚未通过真实 Host/视觉验收；现行专家创建范围见 [AI 创建 MVP](20-expert-ai-creation-mvp.md)。
- 基线：DSH `0.2.2-rc.5`、DSH Connect v1；参考 [dsh-armory](https://github.com/2026heshao/dsh-armory/tree/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c)（2026-12-05 核对 main 提交 `aef319d2387aeb5dd04c0ec0fdd6b24b4670293c`）
- 决策：**个人资产（包括专家、Skill、MCP）默认只在本机；用户逐项主动发布到 Server 的个人私有目录后，其他本人设备只显示可下载目录，由本机 Owner 按需下载安装，不自动拉取正文或安装。可执行 Skill/MCP 每台设备须本机确认，密钥不跨设备。**团队共享仍有发布治理，但不得挡住个人本机创建与使用。
- 范围：资源目录、主动发布到 Server、按设备下载安装与安装状态、Skill/MCP/专家关系；插件市场、执行权限和移动端交互仅明确边界，不在本 RFC 擅自改 DSH Profile、部署第三方代码或清理现有专家数据。

## 1. 为什么调整

当前产品将“专家”做成了独立的治理流程：个人草稿→本机快照→提交审核→组织发布→设备安装。上一轮已简化为个人专家三字段“保存并启用”、提交审核可选，但**仅专家定义**可走组织目录；Skill/MCP 仍不能作为跨设备资产使用，专家 M1 的三个依赖数组只能为空。用户真正要的是**一个面向个人和团队、在私有化实例内跨设备共享 AI 资产的管理面**，专家只是其中一种资产。

[dsh-armory README](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/README.md) 提供“已装资源看板→详情/状态→市场发现→安装→会话召唤”一条面向个人的路径；[设计说明](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/design.md) 区分全局/项目 MCP、连接状态与实际工具可见性；[装备清单源码](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/loadout.js#L27-L67)只导出资源身份、来源及 MCP 主机名/配置**键名**，不带技能正文或密钥值，导入差异是预览而非实际迁移（主机名/键名仍可能泄露敏感元数据）。Connect 可借鉴它的**发现、已安装/可用状态、按设备预览、轻量使用入口**，不照搬它的单机文件目录、市场数量/外网来源、工具挂载机制或“导出清单=跨设备同步”。尤其参考项目的[专家会话映射](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/session-persona.js#L27-L38)存于插件私有 `session-persona.json`（最多 64 条），并非 DSH Session Log 的业务事实；Connect 不能据此认定远程/冷恢复/多设备引用可追溯。具体源码核对与未证实处见第 10 节。

## 2. 产品定位与体验

一句话：**AI 资产库管理“有什么、归谁、分享给谁、哪些设备可用”；DSH 管“本机安装、真实运行与会话事实”。**

- 一个入口“AI 资产”，默认显示“我的 / 团队共享 / 本设备”，每页用“专家 / Skill / MCP”筛选。搜索、来源、版本、安装状态、依赖/风险、最近使用可见；不要求用户先理解发布版本、sha256、Agent Preset。
- 个人创作：专家继续三字段本机即用；Skill 可以从本机文件夹导入/编写；MCP 可以导入**不含密钥的配置模板**。本机创建或发现不等于发布，默认**不上传**。用户在本机逐项选择“发布到 Server”、预览待上传内容/作用域后，才将受限定义发布到本人私有目录；离线发布请求只能明确标为“待发布”，不得声称 Server 已有该资产。取消发布或撤回 Server 版本与卸载本机资源是两种不同操作。
- 团队分享：从“我的资产”选择“共享给团队”→审核/发布不可变版本（策略可配置）→可见成员自行在自己的设备安装；组织管理员不因此取得用户会话或个人资产。个人使用不等待组织审核。
- 新设备：只获取授权目录的受限元数据，显示“Server 有版本 / 本机未下载 / 缺环境或授权 / 已安装但不可用 / 可使用”；用户主动选择版本后，目标设备才下载原文并校验摘要。纯文本专家需本机确认安装后才能选用。Skill 文件、stdio MCP 命令、远程 MCP 连接等执行能力先给文件/命令/域名/权限差异预览，由**本机所有者**显式确认安装/启用；缺密钥时走设备本机配置，不能在手机上填写/分发凭据。
- 会话页“召唤”：只展示目标设备真实可用且当前用户可使用的资源。专家沿用已验证的会话选择与原生发送语义；Skill/MCP 的快捷入口不能伪装成赋权。桌面原生发送的既有私有 slash 草稿与插件缺席/半加载误发风险不因资产库而自动消失。

## 3. 三层对象、两条身份线

| 对象 | 事实源 | 内容与生命周期 |
|---|---|---|
| `Asset` / `AssetRelease` | Connect Server 私有化实例 | `assetId, kind, ownerPrincipal, visibility=private/team, revision, releaseId, sha256, source, metadata, dependencyRefs, compatibility`；发布版本不可变，私有草稿允许编辑；Skill 正文/专家指令可作为受限内容对象存储。MCP 仅无秘密模板。 |
| `DeviceInstallation` | 目标桌面的 DSH/Connector | `releaseId, digest, profile/workspace, localPath 或配置身份, active/disabled/failed, resolvedDependencies, lastVerified, knownWithdrawal`；Server 仅保存设备自报的脱敏投影，不能代替本机 Host 验证。一个资产可装到多台设备，版本可不同。 |
| `SessionUse` | **DSH Session Log** | 专家选中版本、实际生效 Turn、Skill 调用与工具结果；Server 只中继授权命令和非正文审计，不存会话正文。资源撤回不改写历史。 |

**身份线一（目录所有权）**：个人库绑定 Server 登录 `userId`，团队库绑定 `teamId` 及成员角色；设备归属只决定发布来源/下载目标，不等于资源所有权，也不等于账号身份。同一用户在两台桌面上可浏览同一份已发布个人资产目录，但在目标设备主动下载并安装前不能使用。个人资产原文只对**已证实由本人控制且由本人绑定**的桌面按用户指令开放下载；共享桌面/不同 Owner 的设备即便当前用户具备 `prompt` grant，也不能取得私有正文，必须由资源所有者显式共享并由目标设备 Owner 审批。这是 **P1 的硬门槛**：当前 Connector Owner-only 本机 RPC 只识别桌面 peer，Server 旧专家反向接口只识别设备 WSS 身份，设备表没有“本人拥有此设备”的可用证明。必须先设计登录用户与设备 Owner 的双向认领、解绑与撤权；**不可由旧配对关系推断 userId**。建议认领采用短时单次挑战：已登录用户发起 → 桌面 Owner 在本机看到目标账号与实例并确认 → Server 将当前已认证 Connector 设备绑定该 userId → 两端读回同一绑定修订；换主/解绑先撤个人资产下载权、清理本机私有缓存并审计，现有团队/远控 grant 单独处理。具体协议仍需安全评审。

**身份线二（执行权限）**：`user × desktop × workspace × scope` 的现有策略交集，与“可查看/编辑/分享资产”的 RBAC 分离。看见 MCP 模板不意味着设备已连、用户有业务数据权限；手机配对不授予 `prompt`、安装或审批。团队资产可见范围不能扩大已有桌面 grant。

资产引用使用稳定 ID + 不可变版本 + 内容摘要；`ExpertRef` 原有 `expertId/version/sha256` 保持兼容。编辑形成新版本/草稿，设备升级是显式动作；原 Session 继续引用旧版，缺失旧版必须报错，不偷偷替换最新版。多设备编辑个人草稿采用 `expectedRevision` 乐观锁，冲突给差异/复制成新草稿，不做最后写入覆盖。

## 4. 各类资产的不同准入（不把三个东西抽象成同一种“安装”）

| 类型 | 服务器保存 | 桌面动作 | 会话使用与权限 |
|---|---|---|---|
| **专家** | 名称、描述、指令与精确依赖**引用**；只有用户主动发布后才进入 Server 私有目录；团队发布版不可变。 | 本机三字段创建即用；另一设备主动选择已发布 role-only 版本、下载并核验后才安装使用；未来“装配能力”只在专家详情的高级关联，不给三字段表单增负担。 | 原 DSH 专家角色装配/Session Log 投影；Skill/MCP 依赖未就绪则不可用，不把引用等同授权。 |
| **Skill** | 限量可审计的 `SKILL.md` 与必要资源文件（摘要树/总大小/路径清单/许可证/来源），禁密钥/软链接/越界/设备绝对路径；外部导入先标来源与信任等级。 | 明确预览文件差异、本机 Owner 确认安装到 DSH 实际可发现的位置；目录/工作区同名冲突先决议，不静默覆盖；安装后在**目标 Agent 的 cwd/scope** 调技能 registry 的 snapshot/get 核对最终胜出项、正文和是否允许模型调用，而不只看文件路径与摘要；内容重读/热更新竞态必须单独验收。 | 用户手动调用与模型自动调用分开；禁用自动调用不等于删除或撤回。Skill 文本是非可信内容，不能越过 DSH 工具/审批权限。 |
| **MCP** | 连接模板：稳定服务器身份、transport、公开地址/启动依赖、能力期望与非秘密变量**名称**；拒绝含 token 的 URL、literal header/env、任意 `!!js`。 | 本机确认执行命令/连接地址与工作区作用域，密钥经 DSH 本机凭据通道配置；用官方或已验证的 Host 配置/作用域接口管理，修改前预览，启停/重连/卸载分别处理。 | “已配置 / 已连接 / 工具已注册 / 当前会话可调用 / 业务权限已授权”五态分开；执行期由 Host 和 MCP 服务端各自鉴权。 |

插件/Bundle 暂作**依赖与来源展示**，不纳入个人库的一键跨设备代码安装；需要 Profile 变更/构建脚本时应走独立 Owner 审批和 DSH 插件管理器，不由 Server 或手机远程批量安装。模型与凭据也不算可同步的“资产正文”。

## 5. 主动发布与按需安装：Server 目录不是设备安装队列

1. 桌面 Owner 在本机创建/导入并校验；本机提交可用版本，不等待 Server，也不自动上传。用户逐项选择“发布到 Server”、预览待上传内容/作用域并确认后，才上传该项受限定义（非秘密；有身份和内容摘要、版本幂等键）；拒绝未知字段、超限/恶意归档。发布成功必须等待 Server 确认并展示版本；未发布的本机资产不进入 Server 目录，离线请求只能显示“待发布”，不得标记“已发布”。
2. Server 按本人/团队 ACL 回答可见资产的**元数据目录**、不可变版本与撤回状态，不向其他设备自动推送原文、创建本地缓存或安装任务。目标设备 Owner 主动选择具体版本并请求下载时，Server 再核对用户身份与设备归属，返回受限原文；Connector 校验原文字节摘要，下载不等于启用 Skill/MCP，也不向模型注入内容。
3. 目标设备在下载/安装前展示安装计划：`already-present / newer / conflicts / missing-env / incompatible / requires-confirmation / installed-unavailable / ready`；Owner 确认后**在真实 Host 能力验证通过的类型上**应用本机 DSH 支持的存储或配置，安装完成再读 Host 事实回报状态。Skill 文件可以设计 staging/保留旧版/失败回退；MCP 的 live 配置或 Bundle/Profile 重载**不能先假定有通用原子安装与回滚 API**，须在隔离 Host spike 定义部分成功、重启待生效和补偿清理。命令/项目路径绝不由手机或 Server 指定任意绝对地址。
4. 本地用户/手机选择资产前双重检查：Server 以用户策略∩桌面 grants 控目录与远程请求，Connector 以实际 Session→workspace、安装摘要、已知撤回和 Host 可调用事实复核。移动侧仅能调用已有受限资源，不提供“远程安装 Skill/MCP/插件”通道。
5. 离线：已安装且未获知撤回的个人/团队版本可按现有本机策略继续使用，离线设备**不能保证组织撤回即时生效**；已知撤回须耐久记录并从下一 Turn 拒绝，历史只读不删除。若团队资产需强制短时失效，应另加在线租约模式并明确离线不可用，不假装旧水位是即时吊销。
6. 设备卸载与目录删除分离；删除共享定义会有历史版本/会话引用，不应物理清除已在用的内容。停用新使用、撤回发布、设备卸载、永久删除分别给风险预览与明确确认；迁移前不自动删除旧专家表和本机快照。

**完整性不等于信任**：sha256 只能证明版本字节未变，不能证明 Skill 安全或 MCP 服务器可信；来源标识、审核、执行前权限预览、运行时审批、企业服务端鉴权仍各司其职。Server 上的资产正文需静态加密/访问控制、大小限制、备份恢复和审计；跨用户/团队不能因公开市场标签而越权读取。

## 6. 作用域与技术边界

- 全局与项目 MCP 的差异值得借鉴：[`dsh-armory` 的项目配置](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/workspace-config.js#L98-L151) 使用 `<workspace>/.dsh/mcp.json`，[项目运行时](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/workspace-runtime.js#L1202-L1303) 按 `(wsPath,serverName)` 共享连接并向属于项目的 Agent scope 逐会话投射工具，另用 `restrict({deny})` 屏蔽全局工具。**这属于参考插件的自有实现**，不是 Connect 或 DSH `0.2.2-rc.5` 已具备的通用资产同步接口；上游[项目生命周期文档](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/project-mcp-lifecycle.md#验证锚点) 也注明真实 Host 集成自动护栏缺口。Connect 首版仅在目标 Host 已受支持的 profile/工作区配置能力上做安装；同名作用域、创建/恢复前工具可见性、撤销、共享连接安全与跨客户端进程需真实 Host spike 验证。**MCP 连接成功不等于工具可调用**：宿主断连时可能暂保留工具声明但调用失败，还应分别读取工具注册、目标 scope 与调用结果；凭据仅通过目标 Host 现有本机凭据引用/模板展开路径，不由 Server 代填。
- 不直接跨设备发布 `.dsh/mcp.json` 或整份 `cordis.patch.yml`：前者是参考插件的私有格式，[导入文档](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/json-import.md) 明示 DSH 自身不读该项目文件；后者含机器路径、配置层归属或凭据表达式。Server 仅保存用户主动发布的可移植意图，再由**目标设备**按需下载并生成/应用经确认的本地配置。
- 不假设已安装 `dsh-armory`、可调用其私有 RPC 或与其共管同一个 profile MCP 条目。若未来适配，优先做只读发现/导入导出适配器，再以受控 Host 接口写入；同名条目仅一个 owner，卸载只动自己安装的内容。不得按 README 示例把源码直接复制成 Connect 的“官方 DSH API”。参考源码的[项目 MCP 写入口](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/index.js#L1931-L1989)只见路径规范化，静态核查未证实对外 RPC 可及性或完整工作区授权；Connect 的跨设备入口必须重新实现用户策略∩桌面 grant∩真实工作区归属校验，**规范化路径不等于授权**。参考的[技能安装路径](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/lib/wb-market.js#L988-L1059)在来源提供 file.sha256 时才做逐文件比对，替换旧目录前删除旧版且未见回滚；Connect 需强制内容摘要树并采用可回滚切换，不能照搬。
- 本机 Agent preset/插件组合在会话创建时确定；专家更换角色可以从下一执行步骤生效，但不能宣称动态换掉 preset 或天然改变工具授权。MCP 工具可见性、模型选择、子 Agent 继承、技能目录冲突都应按实际 Host/Agent scope 验收。
- 手机发起的 MCP-backed 专家**暂不开放**：当前专用移动专家请求没有将可信移动操作者身份传到 MCP 的 Turn/服务端执行上下文，不能借桌面 Owner 密钥代替该用户的数据授权。完成身份委托/业务数据范围验证前只支持 role-only 的移动专家。

## 7. 接口草案与复用点（不是现行协议）

| 边界 | 新增候选 | 复用/注意 |
|---|---|---|
| Server 资产库 | `GET /v1/assets?scope=mine&kind=...`（或 `scope=team`；仅元数据）、`POST /v1/assets/{id}/releases`（明确发布）、`GET /v1/assets/{id}/releases/{releaseId}/download`（明确下载）、`POST .../share`、`POST .../withdraw` | 严格 DTO、RBAC 和审计；原文下载单独按用户身份及设备归属授权，sha256/版本冲突；个人不可被团队管理员默认读取。不得将目录查询变成隐式正文拉取。 |
| Connector 出站 | `asset.release.publish`, `asset.catalog.list`, `asset.release.download`, `asset.device.report`（均认证 WSS，具体 wire/幂等另定） | 可复用既有 `expert.submission.create/catalog.*` 的连接身份与下载摘要校验思路；不得把新方法强塞入旧 DTO 或拿设备身份冒充用户。发布和下载分别由本机 Owner 发起并绑定可信 `userId`；不能由设备 WSS 身份自行发布或批量下载。 |
| 本机 Owner RPC | `asset.local.list`, `asset.publish.preview/apply`, `asset.download.preview/apply`, `asset.install.preview/apply`, `asset.enable/disable`, `asset.device.status` | 与当前 `expert.personal.save` 同级的 Owner-only 本机能力；下载/安装命令需阶段令牌/内容摘要、明确确认、作用域固定枚举、不可任意 cwd/Shell。 |
| Mobile | 目标桌面的可用摘要/状态 + 已支持的专家选择 | 继续 `read/prompt` 双闸和 Connector 二次校验；M1 不开放远程安装、配置凭据或 MCP-backed 专家。 |

Server 侧 DB 只增资产/不可变发布版本/ACL/设备报告与审计，不建第二个 Session 日志，也不建自动推送安装队列。大文件用受控 blob 存储，元数据由 `server-rs` 通过 SQLx 写入 PostgreSQL 18，表结构变更通过 `server-rs/migrations/` 新增 SQL migration 完成；不要一次通过旧 `ExpertRelease` 表强行容纳三种资产。线上 v1 契约改动须同步 OpenAPI/AsyncAPI/schema、`server-rs` DTO/Store、Connector/Admin/双壳客户端与 E2E；旧版本明确不支持、不降级为普通 prompt。

## 8. 现有专家实现如何迁移

- **保留但先隔离**：本机草稿与不可变安装快照、`ExpertRef` 三元组、精确本机选择/移动端专用准入、Session Log 投影、组织审核/撤回单调水位、Admin RBAC、只读历史。当前移动专家列表按目标工作区 `read` grant 枚举该桌面**全部**已安装快照（含 `origin=personal`），不能以新资产库的个人 ACL 遮住旧接口后宣称“仅本人可见”：P1 上线前必须同时修改旧移动列表/选择接口与 Connector 投影，给本机个人专家绑定可验证 owner 或在无法归属时从远程目录和 prompt 中隐藏；历史已选会话的继续使用与失败关闭须单独评审。P0 只读盘点不可扩大这个可见面。
- **提升但不直接归私**：现有 `ExpertRelease` 映射为资产库 `kind=expert` 的只读兼容视图或一次性迁移记录；发布/撤回并行期间，原 releaseId/摘要映射必须可追溯，不能重编译 `roleText` 或改变 SHA。旧组织提交的原文原本可被 Owner/Admin/Auditor 查看，且 Expert 的 `original_device_id` 与 `expert_id+version` 唯一约束按设备/全局设计；**不能未经所有者确认把历史提交提升为本人私有库，更不能直接共用旧唯一约束做跨设备编辑**。新个人库使用独立命名空间/版本表与 ACL；旧客户端继续旧接口，待新客户端的目录/安装路径在 PostgreSQL 18 与离线条件下验证后再收敛。
- **拆开**：原“提交审核”只用于分享到团队；个人保存成功仅在本机启用，不向 Server 发起发布。用户日后逐项选择“发布到 Server”、确认预览后才尝试将不可变版本发布到**本人**的私有目录；网络失败保留本机即可用，并只对这次明确发起的操作标识“待发布”。其他设备仅浏览目录，用户主动下载安装；跨设备安装的个人专家不能冒充已安装的团队 release。
- **推迟**：专家关联 Skill/MCP 作为独立资产的**可选引用**，不把依赖数组非空直接写进当前 role-only v1/v2 manifest（现行双端均拒绝）；新契约/编译版本要独立设计、失败关闭，并先通过真实工具策略与移动身份验证。
- **不清理**：旧快照、版本水位、既有未提交工作树中的专家文件及其他用户改动。本 RFC 不批准执行 `db-reset`、修改安装中的 DSH Profile 或自动迁移数据库。

## 9. 分期实施与验收门

| 阶段 | 可交付最小闭环 | 发布门 |
|---|---|---|
| P0 本机资产盘点 | Connector 只读列举可观察的 Skill/MCP 来源/作用域/本机状态；旧专家管理标签从 Connector 面板移除，**不在 AI 资产盘点显示**；已有快照、会话与组织审核数据保持不变，也不自动纳入新个人库；资产页和会话选择分离；Server 发布与团队库入口仅设计，不提供未验证的上传/下载/安装动作。首切片 Skill registry 仅观察指定 cwd 的全局层，MCP manager 仅覆盖全局管理器；未发现不等于未安装，连接不等于可调用。 | 真 Host 与 Profile/Agent scope 验证，不读取/上送密钥，不覆盖外部管理条目。 |
| P1 个人发布与按需安装 | 专家三字段本机即用；用户逐项发布专家/经审查的 Skill 定义或 MCP 无密钥模板到本人 Server 私有目录；另一台已绑定本人设备仅浏览元数据，用户选择版本后按需下载、预览并安装。 | 双设备、断网/重试幂等、冲突/并行发布、身份解绑、旧快照与摘要/权限测试；未选择的资产绝不上传，目录浏览绝不下载正文，秘密不跨设备。 |
| P2 团队共享 | 个人资产可选提交团队，审核/不可变发布/撤回、ACL 与逐设备安装；旧专家库兼容。 | Owner/Admin/Member/Auditor 权限、越权、撤回、离线水位、设备冲突、坏包/路径穿越、回滚。 |
| P3 会话调用和用量 | 仅目标设备真实 ready 的专家/技能/工具出现在召唤入口；本机工具账本从 DSH 事件聚合，若要跨设备统计仅上传脱敏聚合。 | 恢复/fork、工具集合与 guard、子 Agent、移动 actor 数据授权；无真实 Host 验证不开放 MCP-backed 移动专家。 |
| P4 外部市场（可选） | 第三方目录只做发现、来源/许可证/风险提示；引入前先快照审查，不直连云市场变成本地永久信任。 | 供应链、签名/摘要、许可、下架、外网/私有化离线部署、安装脚本审批。 |

验证口径：Server PostgreSQL 18 集成测试（`make check-server-rs`）、Connector Node 测试、Admin 构建、移动双壳检查与 Rust Server 跨组件 E2E（`make test-e2e`，口径见 [CI/CD 与发布运维](11-ci-cd.md)）；这些**不替代**真实 DSH 创建/恢复/卸载、项目/全局工具可见性、浏览器视觉、手机原生与鸿蒙 HAP/真机。P1 的单一 Owner 认领、旧接口隔离与主动发布安全边界详见[安全契约设计稿](18-ai-asset-p1-security-contract.md)；先评审该契约与凭据边界，再动协议、`server-rs` migration/Store 或 Profile。

## 10. 参考资料与证据等级

- 上游功能描述：[README](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/README.md)、[设计与限制](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/design.md)、[JSON 导入](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/json-import.md)、[项目 MCP 生命周期](https://github.com/2026heshao/dsh-armory/blob/aef319d2387aeb5dd04c0ec0fdd6b24b4670293c/docs/project-mcp-lifecycle.md)。README 的市场数量/兼容声明是上游自述，**不是**本机 DSH `0.2.2-rc.5` 或 Connect 的验收事实。
- Connect 相关代码入口：[Connector 入口](../connector/dsh-plugin/src/client.ts)、[Server prompt 用例与 Generated Expert 准入](../server-rs/crates/app/src/prompt.rs)、[Server 移动路由](../server-rs/crates/adapter/src/mobile.rs)、[Admin 历史只读 Expert Release 路由](../server-rs/crates/adapter/src/admin_access.rs)、[既有专家 RFC](12-expert-module-technical-design.md)、[首轮实施记录](14-expert-m1-implementation.md)。旧本机 `experts/` 运行时目录与旧移动/组织专家写接口此后已删除或退役；本节资产库接口仍为未实施的 RFC 草案，不等于已发布产品。
- DSH 已安装版文档：`dsh-doc/references/practices.md`（Session Log 事实源、作用域工具策略与组件注册）、`compositions.md`（preset 与 Bundle 关系）、`mcp-bundle.md`（MCP 配置由 Bundle/Profile 承载）。参考插件的私有 RPC/项目文件不是 DSH 官方公开接口；未安装或运行该插件验证本机 GUI。当前会话未提供 OpenViking 的专用 `rule_search` 工具，未完成该项专项规则检索；按仓库 AGENTS 和可用官方文档进行了约束核对。

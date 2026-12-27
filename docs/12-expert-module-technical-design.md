# 专家模块技术设计（实施前 RFC）

- 状态：**RFC 已评审；首轮实现按 M1 契约推进，发布门仍需独立验收**
- 基线：DSH `0.2.2-rc.5`，DSH Connect 协议 v1
- 日期：2026-11-30
- 范围：桌面专家创作、组织审核发布、逐桌面安装、桌面/手机选择与会话使用

> 本文是目标架构和实施门槛，不是已实现能力。[交互原型](../prototype/dsh-connect-prototype.html)仅模拟交互；本文的 `expert.*` API、会话事件和数据表均为**提案**，不得当成当前 DSH/Connect 的现成接口。2026-12-03 获准开始实现后，实际收窄范围、Host 证据和复审修正记录于 [首轮实现契约](14-expert-m1-implementation.md)；任何实现或仿真结果都不自动解除本文的发布门。当前唯一 Server 实现为 `server-rs`（Rust + PostgreSQL 18，TOML 配置）；旧组织 Expert 的写接口与移动专用接口已退役，`server-rs` 只实现其中未排除的现役/历史只读面（边界见 [server-rs 实施待办](../server-rs/TODO.md)），下文涉及退役旧接口的组织目录方案仅作历史 RFC 提案。

## 1. 产品决策与非目标

已确认：

1. 专家是**独立于 Agent Preset 的角色配置**，包含角色说明、工作方法和边界，以及声明性的必需 Skill 和允许使用的 MCP 范围；它不赋予工作区、工具或 MCP 权限，也不变更 Preset/模型。
2. 使用前初始化可检查、加载、连接已有能力；**安装缺失 Skill、配置 MCP 凭据、扩大授权必须单独显式确认**。必需依赖不满足时不发送，不静默退回普通助手。
3. 新会话选择是草稿：初始化并由桌面确认后才发送首条指令。已有会话仅在空闲且无排队/待发送消息时允许明确切换；历史共享，从切换后的下一条 Turn 起生效。`accepted` 只是指令准入，Turn 完成另看 `turn/end`。
4. 本机使用仍受 DSH 权限/审批约束，不依赖手机授权。手机 `read` 可查看专家状态，只有目标桌面+工作区的 `prompt` 才可选/切；手机不能安装专家或配置 MCP。专家允许清单只能收窄既有权限。
5. 个人草稿在本机；审核发布不可变版本、手动安装和更新，管理员不因审核取得会话正文。撤回版本对已同步撤回的桌面从下一条起禁用，不删除历史；**离线且尚未收到撤回的桌面允许继续使用缓存版本**，重连获知撤回后将状态持久化，再离线也不能复活。此策略不保证平台撤回即时到达离线设备，界面须明示。

首版不做：专家自动安装/启用 Skill、自动配置 MCP 或凭据、自动升级、远程选择未安装专家、跨专家自动合并会话历史、把专家当新 Preset、用用户提示词冒充系统角色。任意 Shell、任意文件路径和新增远程授权都不属于专家配置。

## 2. 已核对基线与需补的 Host 能力

| 项目 | 当前已确认事实 | 本设计的增量 |
|---|---|---|
| 会话创建 | `sessionController.create` 可指定已注册 `agentPreset`；Connector 远程只接受 `standard`/`cordis`。完整 Preset 在首个 Turn 后不能原地改。 | 专家选项与 Preset 并列，不修改 Preset；支持在 blank Session 或后续 Turn 绑定专家。 |
| Prompt | 现有远程 `session.prompt` 只有 `requestId`、`sessionId`、`queue/steer` 与文本/文件内容，没有专家选择字段。 | 使专家选择和对应用户提交在 **Host 同一会话串行准入边界**生效，防止选择成功、指令使用旧角色。 |
| 角色文本 | `systemPrompt.section` 支持按 Agent scope 注册贡献，每个 model step 组装；system 文本变化可在 Session log 留下模型可见事件。 | 还需要不可变专家 ID/版本/摘要、选择序号及 Turn 生效边界的**持久业务事实**。单有 system 文本或进程内 Map 不够。 |
| 技能/MCP | Host 有 `skills.snapshot/get`、`mcpManager.list/probe`、`tools.restrict/guard`；`mcpManager` 仅观察 Host-managed 服务器，`probe` 也不证明目标 Agent 的完整工具集或业务权限。 | 在真实 Agent scope/cwd 核对 Skill 实际胜出项；按 Agent admitted tool set 核对精确 MCP 工具/资源，执行期 guard 默认拒绝越界。动态变更需实测。 |
| 持久存储 | `storageDomain` 可持久保存 schema 校验的本机目录/安装状态。 | 只用于专家定义、安装状态和撤回水位；**不能替代 DSH Session Log 作为会话选择事实源**。 |
| UI | 运行时可见 `conversation.input.left`、`conversation.input.overlay` 等插槽，未证实原生「＋」菜单有不遮挡旧功能的条目扩展点。 | 优先在 DSH 官方扩展点加「专家」，不得覆盖 composer/bar 或靠 DOM 注入假菜单；`#` 不改变现有 `@` 文件引用。 |

**阻断点 H1a（所有专家会话的先决条件）**：当前未发现受支持的“专家 ID/版本/摘要 + 首条 Turn 生效”持久事实及恢复契约。需由 DSH 上游补充正式事件/投影与准入面，或通过真实 Host spike 证明某种**现有受支持的持久事件**可完整表达；不能随意 `Session.append` 未知类型，也不能依赖 Connector KV、Server 表、`system/message` 文本解析或实验性 plugin record。H1a 不通过，**新会话专家也不能上线**。**阻断点 H1b（已有会话切换）**：首 Turn 后还须证明选择与下一条输入在 Host 同一会话准入域内可串行、耐久、按 requestId 对账并精确从目标 Turn 生效。若仅 H1b 不通过，可先交付经 H1a 验证的新会话专家；不能靠 `agentPreset` 代替专家身份。

**阻断点 H2**：是否可在不重做原生 composer 的前提下给「＋」增加专家入口、在 blank Session 与既有 Session 展示准确状态，需在匹配版本真实桌面验证。Slot 存在不等于「＋」菜单自身可扩展。

| 候选运行方案 | 取舍 |
|---|---|
| 一位专家 = 一个 Agent Preset | DSH 会话创建可选择 Preset，但已开始会话的 Preset/插件修订锁定；违背已确认的“专家独立于 Preset”，**否决**。 |
| 把角色文本塞进用户 Prompt 或单独放 Connector/Server KV | 不能提供系统角色与可恢复的会话事实，容易绕过能力边界，**否决**。 |
| 通用 Host 专家扩展 + 会话持久选择事实 + 每步 scoped 系统段/工具 guard | 与产品决策一致；以 H1a/H1b、H2 真实验证和必要上游契约为**采用前提**，不是现成能力。 |

## 3. 组件与事实归属

```text
Web Admin ── 审核/发布/撤回 ── Rust Server（server-rs：目录/审核/审计）
                                      │ 仅中继授权命令、目录元数据
Mobile ───── HTTPS/WSS ───────────────┤
                                      ▼
                    Desktop Connector / 专家 Host 扩展
                      ├─ 本机专家草稿与安装状态（storageDomain）
                      ├─ Skill/MCP 现状核验与工具收窄
                      ├─ 专家系统段（agent-scoped systemPrompt）
                      └─ DSH Session Log（专家选择/实际 Turn 生效事实）
```

- **DSH Session Log**：唯一的会话事实源；专家选择与每 Turn 的实际引用必须能经恢复、历史分页和 fork 得到一致结果。Session projection 是该日志的派生视图；手机状态不能以客户端缓存或 Server 审计表冒充。
- **Desktop**：个人草稿、已安装不可变专家内容、版本状态、最近一次撤回同步水位。设备之间不共享安装事实；同名不同 ID 不能混用。MCP 凭据仍留在 DSH 既有凭据服务，不进专家清单。
- **Server**：组织目录、审核材料、版本/撤回状态、独立目录可见策略（成员/组/设备/工作区，只能再收窄原有 grant）、设备命令幂等及不含会话正文的审计。Server 不读 DSH 私有文件，不存会话消息或系统提示词的会话实例副本；专家发布的结构化行为与编译角色文案属于目录内容，需大小限制和敏感信息审查。
- **Mobile/Admin**：只呈现 Connector/Server 的授权投影；设备离线时 UI 可以保留上次只读快照，但不得把缓存“已就绪”当成可发送状态。

## 4. 数据契约（候选，不是现行协议）

```ts
interface ExpertReleaseV1 {
  expertId: string;                // 全局稳定 ID，显示名可重复
  version: string;                 // 发布后不可变；本机草稿单独版本空间
  sha256: string;                  // 规范化清单摘要；下载后逐字节/规范化校验
  origin: 'personal' | 'catalog';
  title: string;
  roleLabel: string;
  summary: string;
  scenarios: string[];
  behavior: { identity: string; objectives: string; workflow: string; outputFormat: string; guardrails: string; clarification: string };
  roleText: string;                // 发布时编译并冻结，不在设备上用新版模板重新编译
  compilerVersion: string;         // 编译模板/顺序可复现
  requiredSkills: { name: string; contentSha256: string; source: string }[]; // 精确解析后核对实际胜出项
  requiredMcp: { serverId: string; toolNames: string[] }[];
  allowedMcp: { serverId: string; toolNames: string[]; resourceUris?: string[] }[]; // 共享资源工具逐 URI 精确准许
  minDshVersion?: string;
  manifestVersion: 1;
}
interface SessionExpertRef {
  expertId: string;
  version: string;
  sha256: string;
  effectiveFromTurn: number;       // Host 确认值；不是 UI 自算
  selectionSeq: number;            // DSH 持久日志的提交位置
}
```

约束：`requiredMcp ⊆ allowedMcp`；`allowedMcp=[]` 表示专家不能调用 MCP，而不是“不限制”。Skill 引用仅表明必须能从目标 Agent scope + workspace 解析，**不携带 Skill 内容、下载 URL、可执行脚本或凭据**；DSH SkillSummary 并不保证版本字段，因此以实际解析出的来源和内容摘要核验，不能把清单中的期望当成已安装事实。MCP 条目是精确 `server`/`tool` 标识，不允许 `*` 或动态匹配；运行期最终工具集合只能是 DSH 已授权可用集合与专家允许集合的交集。目录发布须冻结**最终角色文本、依赖引用及摘要**，不会因为编辑个人草稿改变既有发布版本。

状态分离：
- 平台：`draft → submitted → approved/published | rejected(reason) → withdrawn`；新修订提交新版本，不覆盖旧版本。
- 单桌面安装：`not-installed → downloading → verifying → installed-ready | installed-unavailable(reason) | failed(reason)`；手动更新以新版本并存/替换的明确流程执行，未确认不能改变旧会话引用。
- 单会话：`none → staged(local UI) → initializing → ready(Host acknowledged) → effective(turn marker)`；异常转 `failed/unknown`，不把 staged/accepted 显示成 effective。

## 5. 生命周期与提交边界

### 5.1 创作、审核、发布、安装

1. 桌面用户手写或 AI 辅助生成草稿；确认后仅本机保存。提交时生成不可变快照（角色配置 + 依赖清单 + 摘要），显式向平台提交，不上传其他会话/工作区正文。
2. Owner/Admin 中被赋予“审核专家”的角色可查看**该申请本身**、批准/拒绝并提供原因；发布产生新的不可变版本，审计操作者与决定。审核权限不包含读取其他会话正文。是否允许自审需在 Admin RBAC 落地前补充审批规则。
3. 桌面显式选择发布版本，下载并校验来源、摘要、格式/兼容性；向用户列出缺失 Skill、MCP 及需要单独授权的动作。**确认安装专家配置 ≠ 同意安装 Skill/配置 MCP/提权**；没有授权时只保存“不可用”而不是冒充“已就绪”。移动端不能调用安装命令。
4. 撤回作为目录元数据与各设备同步水位传播。**已知撤回优先于缓存安装状态且写入本机耐久存储**；离线且尚未知撤回时允许继续缓存版本，新联网后收到撤回即阻断下一条；不删本机 Session Log。

### 5.2 初始化与能力收窄

每次从 none/另一专家切入，在目标桌面执行非安装型 preflight（可使用既有配置的连接/探测，不能擅自改配置）：

- 用固定 `expertId+version+sha256` 解析本机清单，确认未处于**已知撤回**状态；比较 DSH 兼容性，在目标 Agent scope/cwd 下执行 `skills.snapshot/get` 并校验结果完整、最终胜出的来源和内容摘要。缺失 Skill 提示桌面用户去明确的安装流程，不能由移动端静默操作。
- `mcpManager.list/probe` 仅能辅助检查 Host-managed 服务器，preset-scoped/static MCP 不归它管理；`probe` 可连接并关闭独立测试实例，不能据此声称目标 Agent 工具集或授权就绪。还须在目标 Agent 真实 admitted tool set 下检查精确工具身份、服务器连接与数据权限。缺凭据由桌面所有者在 DSH 凭据流程显式处理，不在专家清单、Server 或手机保存秘密。
- 由 Host 插件在 awaited `agent/created`（含恢复）为精确 Agent 注册一次**读取可信会话投影的动态** `systemPrompt.section` 和策略，blank 会话后续选择只改变投影而不重复注册同名 section；注册的释放同时受 Agent 和插件自身 effect 约束。切回普通助手时显式解除专家角色文本/附加 guard，使权限回到 DSH 原有策略而非专家缓存状态。`system/message` 是模型实际文本而非专家选择业务事实。`tools.restrict` 可收窄部分已知全局工具的 schema/lookup/执行，但未必覆盖同 scope 动态注册工具，不能单独当安全机制；默认拒绝的同步 `tools.guard` 必须核验精确工具名，还要对共享 `list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource` 检查 `arguments.server`/资源 URI，必要时在 MCP 服务端按用户范围再强制。DSH 原有工具审批仍有效。**移动用户数据范围是否能贯彻到 MCP 工具内部是单独上线门槛**；无法证明时该 MCP 专家只允许本机使用，手机不可选择。
- 专家策略在派生 Agent、子代理及嵌套工具路径上必须保持单调收窄：若子执行者无法继承用户主体、专家引用及 MCP guard，需禁止该专家触发有 MCP 权限的委派，不能以父 Agent 的提示词代替权限传递。
- preflight 缓存只优化性能；发送前重验桌面安装、**已知**撤回、授权与工具集；同步 guard 仅能使用已耐久提交的本机状态，不在调用时发起异步平台查询。平台专家版本撤回的准入规则按 **Turn 边界快照**：已开始 Turn 不因新到撤回而被追溯改角色，下一 Turn 拒绝；**独立的工具/数据权限即时撤销**仍由 DSH/MCP 执行边界拒绝，不因 Turn 快照绕过。未进入新 Turn 前的依赖失效必须失败关闭。

### 5.3 新会话与已有会话切换

**目标 Host 扩展（待 H1a/H1b spike 证实，并非现有接口）：**在同一 Session writer/Turn 准入串行边界里，检查空闲且无 queue/steer/pending input、精确工作区及 `prompt` 授权、专家版本及依赖，并将 `requestId + 输入摘要 + 专家 ID/版本/摘要` 的意图与下一条用户输入关联为可恢复事实；在目标 Turn 首次 model step 组装前挂载 Agent-scoped 专家系统段和工具收窄。只有已提交且可重建的专家选择才能显示 ready；观察到目标 Turn 的持久生效标记后显示 effective。现有 `Session.append(batch)` 不能被假定具有跨进程崩溃原子性：**必须在真实 Host 验收预写意图/持久 barrier、选择与输入仅一方落盘时的恢复对账、重复 requestId 去重**；无法证实则返回 outcome unknown 并阻止盲重试，不能宣称 exactly-once。Prompt 的 `accepted` 不代表 Turn 完成。

- 新会话：`session.create`（仍按现有 preset 语义）→ 可选模型/附件准备 → 专家初始化/确认 → 发送首条指令；任何专家/模型/附件准备失败均保留草稿和同一创建 `requestId`，不得先以普通助手发送再补专家。
- 已有会话：选择只修改 UI 草稿；确认时不改正在运行的 Turn，服务器和 Host **共同检查 idle + 空 queue/steer**。为避免检查与发送之间插队，推荐让下一条 `session.prompt` 带 `expectedExpertRef` 与 `expectedSessionSeq`，Host 在独占准入中原子校验/提交选择与输入；具体事件/接口仍由 H1b 验证决定。队列、steer、并发客户端、session fork 与冷恢复必须有明确冲突错误，不能靠前端锁。
- 本轮不承诺“先发单独 `select` 再发普通 `prompt`”能实现精确边界；那会引入无人发送时已改角色、并发旧 prompt 抢先及超时后重复切换。业务命令仍使用稳定 `requestId`，未知结果按原 ID 查询日志/投影，不生成新 ID 重试。

## 6. 协议与 API 变更草案

以下均须按现有协议 v1 的严格解码/向后兼容策略逐项落地；新客户端先检查 capability，旧 Server/Connector 明确返回 `method_not_supported`，**不得静默退回普通模式**。

| 层 | 候选接口 | 权限/事实 | 注意 |
|---|---|---|---|
| Creator / Desktop | `POST /v1/connector/experts/submissions`（最终路由随设备身份入口确定） | 桌面所有者显式提交不可变审核快照；不使用 Admin token、移动 token | 本机草稿不得后台自动同步；提交确认来源与角色文案。 |
| Admin | `GET /v1/admin/experts/submissions`，`POST .../{id}/approve`、`POST .../{id}/reject`，`POST .../versions/{version}/withdraw` | Owner/Admin 中细分审核权限，审计；发布清单不是会话正文 | 禁止审核读任意 Session 正文；发布和撤回带版本冲突保护。 |
| 设备目录 | 个人草稿和安装清单只保留本机；**仅用户显式提交审核的不可变专家快照**上传平台，设备只报告最小的安装版本/可用性/撤回水位元数据。桌面管理界面 GET 已发布版本、显式下载/更新；Server 按设备认证提供内容与摘要 | **桌面本机发起**安装；与手机 REST 完全隔离 | 现有桌面 WSS/HTTP 出口如何传输审核快照须设计，不沿用移动 Access Token；绝不自动同步个人草稿全文。 |
| Mobile | `GET /v1/mobile/devices/{deviceId}/experts?workspaceId=…` | `read` 可看安装/就绪摘要，`prompt` 控制可选择性 | 列表仅是快照；真正命令必须 Connector 复核安装与真实 Session→workspace。 |
| Mobile | `GET /v1/mobile/sessions/{sessionId}/expert?deviceId=…&workspaceId=…` | `read`，返回 DSH sequenced projection 或 unknown | 包含 current/pending、ID/版本/摘要/生效 Turn/seq/错误；不返回角色全文或凭据。 |
| Mobile | 扩展现有 `POST /v1/mobile/sessions/{sessionId}/prompt` 的可选 `expertSelection`/`expectedSeq`，或者经 Host spike 选定一个等价的原子命令 | `prompt`，幂等 `requestId` | 不另开一条可重放的“自动切换”命令；未安装/旧版本/不空闲/缺依赖皆拒绝。 |
| Connector | 只读 `expert.local.list`、`session.expert.get`、具专家选择的 `session.prompt` | `read`/`prompt` allowlist、严格 DTO | `session.create` 的 `agentPreset` 继续原有含义，不能把 expertId 塞进去。 |

建议错误代码语义（最终名称依项目错误模型）：`expert_not_installed`、`expert_version_conflict`、`expert_revoked_known`、`expert_dependency_missing`、`expert_mcp_unavailable`、`expert_switch_busy`、`expert_selection_unknown`、`expert_unsupported_host`。每个失败附可操作的修复建议；`unknown` 不当作失败后可无脑重试。

改动矩阵：`protocol/openapi.yaml`、`protocol/asyncapi.yaml`、`protocol/schemas/v1/` → `server-rs/crates/protocol/`（wire DTO）、`server-rs/crates/app/`（用例与 port）、`server-rs/crates/adapter/`（REST/WS 路由与鉴权）、`server-rs/crates/infrastructure/`（PostgreSQL Store 与审计）及 `server-rs/migrations/`（显式 SQL migration） → `connector/dsh-plugin/src/types.ts`、`src/host-api.ts` 与 Host adapter → `apps/mobile-shared/` DTO/API/hooks/组件和两端路由壳 → `apps/admin/`。数据库结构变更只在 `server-rs/migrations/` 新增 SQL migration，由 SQLx `Migrator` 按版本账本执行，不改写已应用的 migration 文件。

## 7. 授权、幂等与隐私

- 目录读取不赋予远程控制。手机列可用专家和读取当前状态要求目标桌面/工作区的 `read`；选择、切换和发送必须同时满足用户策略、桌面 grant、`prompt`，Connector 通过 Host 再验证实际 Session→workspace。桌面本机使用不要求手机 grant，但始终受 DSH 的工具/审批边界约束。
- 专家 `allowedMcp` 只收窄当前可用工具集合，**不能自行开通 MCP 服务器、授权数据范围、允许 Shell 或批准工具**。每条 MCP 工具调用最终由 DSH Host 的同步 guard（包括共享资源工具的 `server`/`URI` 参数）及目标 MCP 的真实用户/数据范围强制，Prompt 文案不是安全边界。
- **手机发起 MCP-backed 专家的身份传递**：当前移动 `session.prompt` relay 只有会话/内容等字段，尚无可信移动操作者身份传至目标 Turn/MCP 的机制。提案是 Server 根据已认证手机上下文签发受众绑定、短时有效、不可由手机伪造的执行上下文（actorId、mobileDeviceId、desktopId、workspaceId、scope、requestId、有效期与策略修订），Connector/Host 验证并将其绑定该 Turn 及异步工具调用；MCP 必须支持可验证的**用户级委托/数据域授权**，不能拿桌面所有者凭据替手机访问业务数据。若委托和每次执行校验未通过实测，Server 列表返回 `selectable=false` 且 Host 再次拒绝手机对所有需要该 MCP 的专家的选择/发送，仅允许桌面本机使用；不可只靠角色说明或手机 UI 过滤。
- `server-rs` 的 `DurableCommandService` 与 `PgIdempotencyStore` 按 actor + `requestId` 做持久幂等，并结合 method/device/params hash 判定同参回放或 `idempotency_conflict`，但 Host 应用成功与 Server 结果持久化之间仍有崩溃窗口，Connector 缓存也不跨重启。Host 中的**持久意图与选择/输入事实**须能按 requestId 和请求摘要对账；无法确认是否执行时返回 `outcome_unknown`，原 ID 留待恢复，不因超时生成新 key；绝不声称 Server 在进程硬崩溃后相对 DSH Host 提供端到端 exactly-once。`expertSelection` 进入 hash。
- 不保存密钥、MCP 原始调用结果、工作区文件或会话正文到专家库/审计。审计仅含 actor、deviceId、workspaceId、sessionId、expertId、version/digest、requestId、动作和结果；组织管理员不凭审核角色获得会话内容。
- 发布配置即使只是文本也属于不可信输入：限制长度/字符、审核社会工程和伪装权限要求，清晰标出组织发布者与版本，保留普通系统/安全指令的优先级；禁止执行包和任意 URL。

## 8. 离线、更新、撤回与恢复

| 场景 | 目标行为 |
|---|---|
| 桌面离线于 Connect Server，但 DSH/模型/所需本地能力可用 | 已安装且**未获知撤回**的版本可在桌面本机继续使用；不得暗示平台撤回即时到达。手机远控不可提交。 |
| 桌面重连收到版本撤回 | 先耐久写入本机已知撤回，再拒绝后续 Turn；显示替换/普通助手的显式选择，不删旧 Session。之后离线仍拒绝。 |
| 安装新版本/卸载旧版 | 手动操作；旧会话保存原引用，未安装旧版时旧会话下一条拒绝，不能自动使用新版。历史仍可读。 |
| 已开始 Turn 中依赖失效/撤回到达 | 不追溯改变已组装的 model step；工具调用仍执行现有安全/审批检查，下一条拒绝。具体进行中 Turn 的处理在 Host spike 与威胁评审中确定。 |
| 手机/Server/Connector 重连 | 用 DSH 专家投影 opening snapshot + seq 恢复，去重补洞；本地缓存仅是显示占位。目录/安装元数据有独立版本和同步水位。 |
| 老 Session、未知事件或 Host 版本不支持 | 返回 `unknown/unsupported` 并禁止选择；已有普通会话仍可照常运行，不伪造“默认专家”。 |

## 9. UI 集成边界

- 桌面新/旧会话：在原有「＋」菜单加专家入口，`#` 只触发本机列表，`@` 仍归文件引用；已选/待生效/当前 ID+版本在原 composer 附近展示。安装/审核页面不替代原生会话页。若上游无专用「＋」条目插槽，优先新增上游扩展点，而不是替换 `conversation.composer.bar` 或检查 DOM 私自挂事件。
- 手机/Pad：+→专家仅展示**目标桌面**安装并经过授权过滤的可用版本；`read` 只显示当前事实，`prompt` 才展示可选按钮。没有权限、设备离线、依赖未就绪、版本已知撤回分别给出原因。手机不下载专家，不配置语音播报；语音设置仍在「我的」。
- 管理后台：目录审核/版本撤回独立于会话正文；不把审核详情设计成读取 Session transcript。

## 10. 实施顺序（每阶段有独立门槛）

0. **Host spike / 决策门**：在真实 DSH `0.2.2-rc.5` 分别验证 H1a（新会话的持久专家身份/首条生效/恢复）、H1b（同会话下一 Turn 的原子与崩溃对账）、Agent 重建、step 前角色贡献、包含共享资源工具的默认拒绝策略，以及 H2 原生「＋」扩展。记录真实接口、错误及不可行项；**H1a 不通过则不开发专家会话执行，H1b 不通过则只可先做 H1a 已验证的新会话专家，H2 不通过不得用 DOM 注入伪装原生入口**。
1. **桌面本机闭环**：先做个人专家 schema/版本、本机安装与能力诊断、blank 新会话第一条、重启与已知撤回；在真实 Agent 验证日志投影/模型输入和工具权限。**仅 H1b 通过后**加入已开始会话下一 Turn 切换。
2. **组织目录闭环**：审核/驳回/发布/撤回、设备下载校验、手动更新、审计与离线同步；权限审核不读取会话正文。
3. **远程闭环**：协议/Server 用例与适配层双重授权和幂等、只读列表/投影、手机/Pad 新会话展示与首条使用、跨端 E2E；**仅 H1b 通过后**开放已有会话切换。不支持该能力的旧版本 Server 显式返回不支持，不静默降级。
4. **交付验收**：真实 DSH 安装、启停、升级、卸载、重连、Agent 执行；两移动壳检查、主线 bundle 导出，并分别做真机/原生验收。仿真 E2E、静态检查和原型浏览器点击均不能替代真实 Host/移动设备验收。

## 11. 验证矩阵与发布阻断

- **事实源**：创建/选择后杀进程、冷恢复、fork、旧 Session、系统提示词变更、按 Turn 查专家 ID/版本/digest，Client/手机看到同一 `seq`；`system/message` 模型实际内容匹配但不能是唯一身份记录。
- **时序**：运行中、有排队项、有 steer、有 pending input、两客户端并发切换/发送、模型切换与附件上传穿插、选择成功但 Prompt 未接受、Host ack 丢失及 Server 崩溃；不得出现双提交或旧角色偷跑。
- **依赖/安全**：Skill 解析不完整、MCP 等待凭据/断连/工具改名、用户和桌面授权分别撤回、会话归属篡改、跨用户跨设备读取/使用、专家 allowlist 越权工具调用；不得静默降级。
- **目录**：审核拒绝、发布版本不可覆盖、下载损坏、安装中断/回滚、手动更新、撤回在线/离线/再次离线、卸载已被会话引用的版本；不删除历史也不复活已知撤回。
- **兼容**：旧 Connector/Server、不同 DSH 版本、新 schema 的严格输入拒绝、两移动壳与 Web Admin RBAC、功能开关关闭及回退；不触碰已存在的普通会话路径。

**发布阻断**：未证明 H1a 的“DSH 持久专家事实 + 首条 Turn 生效”时不能上线任何专家会话；未证明 H1b 的“已有会话下一 Turn 原子切换/崩溃对账”时不能上线已有会话切换；MCP 用户数据权限或最终工具 guard 无法真实强制时，不能向手机开放 MCP-backed 专家。仅展示静态专家标签不算可用。

## 12. 已知尚待拍板的细项

1. 管理员是否可自审？建议禁止普通审核员自审；单 Owner 部署可在显著审计下例外。
2. `requiredSkills` 的版本标识和同名多来源冲突：以 Host 实际解析的身份/摘要为准，初版仅精确匹配，避免猜测版本范围。
3. MCP 数据级用户授权如果由第三方服务独立实现，桌面如何携带手机用户身份且避免使用桌面所有者凭据代行？无法证明时手机不可选择需要该 MCP 的专家。
4. 专家角色文本变化、模型换代和 system prompt 历史重放如何与当前 Agent scope 一致？必须通过真实 Host spike 验证，不能从 HTML 原型推断。

## 13. 依据与当前验证状态

- 仓库：[产品设计](02-product-design.md#L137-L145)、[系统架构](01-system-architecture.md#L8-L18)、[实施路线](04-implementation-roadmap.md#L7-L13)、[原型边界](03-prototype-guide.md#L23-L39)、[Connector Host API](../connector/dsh-plugin/src/host-api.ts#L77-L115)、[创建限制](../connector/dsh-plugin/src/lib/host-session-adapter.ts#L291-L309)、[Server 持久命令幂等](../server-rs/crates/app/src/durable_command.rs)、[移动 prompt 授权](../server-rs/crates/infrastructure/src/prompt.rs)、[协议 Schema](../protocol/schemas/v1/commands.schema.json#L28-L45)。
- 本机 DSH `0.2.2-rc.5` 的只读 Host Inspect 确认 `sessionController`、`systemPrompt`、`skills`、`mcpManager`、`sessionProjections` 等方法；[插件实践](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-agent-preset/skills/dsh-doc/references/practices.md#L7-L21>)明确未知 Session 事件和实验性 plugin record 不可作为长期插件数据方案，[系统提示词说明](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-system-prompt/README.md#L25-L70>)说明 Agent scope 与每步装配，[本机持久域说明](</Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-storage-domain/README.md#L25-L73>)说明非会话持久数据存储边界。
- 本文没有运行 DSH 插件、变更 profile、执行真实 Agent 或移动端测试。工作树原有多处未提交变更；此文档不表示那些源码已构建或已加载到当前 DSH。所有拟定接口须在实施时重新以目标运行版本 Host Inspect 和端到端验证确认。

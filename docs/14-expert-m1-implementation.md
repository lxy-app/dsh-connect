# 专家模块首轮实现契约

- 状态：**历史首轮契约（旧组织 Expert 流程已退役）**。当前唯一 Server 为 `server-rs`（Rust + PostgreSQL 18，TOML 配置）；旧移动专家列表/专用发送与 Admin 审核写接口不在 `server-rs` 实现（见 [退役记录](19-legacy-expert-retirement-plan.md) 与 [server-rs 实施待办](../server-rs/TODO.md)）。下文保留首轮接口与 Host 研究背景，现行移动端单条专家调用见 [AI 创建 MVP](20-expert-ai-creation-mvp.md)。
- 基线：`main@bc26d3cc6`、DSH `0.2.2-rc.5`、Connector `0.2.0`、协议 v1
- 权威输入：[RFC](12-expert-module-technical-design.md) 与 [最新主原型](../prototype/dsh-connect-prototype.html)
- 本文只固定跨端实现接口；任何静态 UI、仿真 E2E 或 spike 均不等于正式发布门通过。

## 1. 本轮产品切片

1. 桌面端「我的专家」：手写个人草稿、保存本机、冻结不可变试用快照、显式提交审核。AI 辅助生成如果没有接入真实模型，不提供伪造按钮。
2. 桌面端「专家库」：浏览组织已发布版本、显示来源与能力约束、桌面所有者显式下载安装/更新。
3. Admin「专家库与审核」：查看申请与已发布版本、批准/驳回、撤回；创作入口只在桌面，不提供 Admin 新建专家。
4. 桌面/手机新会话选择专家；已有会话明确确认后从下一条输入切换。普通助手是显式退出专家的选项。
5. 第一阶段只开放 role-only 清单：Skill/MCP 字段存在但非空即失败关闭；不自动安装依赖、配置凭据或扩大权限。专家首条/切换先支持文本，附件在专用准入尚未证明前明确阻止，不退回普通 prompt。

已有会话切换虽然进入实现，但仍须通过 RFC 的 H1b 验收后才能发布；未通过时隐藏该入口，不影响新会话切片。

## 2. 不可变内容

```ts
interface ExpertRefV1 { expertId: string; version: string; sha256: string }
interface ExpertManifestV1 {
  manifestVersion: 1;
  expertId: string;
  version: string;
  title: string;
  roleLabel: string;
  summary: string;
  scenarios: string[];
  behavior: {
    identity: string; objectives: string; workflow: string;
    outputFormat: string; guardrails: string; clarification: string;
  };
  roleText: string;
  compilerVersion: 'dsh-connect-role-v1';
  requiredSkills: [];
  requiredMcp: [];
  allowedMcp: [];
  minDshVersion?: '0.2.2-rc.5';
}
```

`manifestJson` 不包含 sha256；sha256 是精确 UTF-8 原文的传输封套字段。原文最大 64 KiB，严格拒绝额外字段、非空依赖、URL/脚本/凭据。发布版本不可覆盖，修订必须形成新 release。

本机 `storageDomain=dsh-connect-experts` 仅保存 drafts、installed、catalogState。个人草稿不自动同步；试用使用冻结快照。Session 当前专家只能由 Session Log 投影重建。

## 3. Host 与 Connector

### 3.1 会话命令

新增独立方法，旧 Connector 必须明确 `method_not_supported`，不得回退 `session.prompt`：

```text
expert.local.list       read   {workspaceId}
session.expert.get      read   {sessionId,workspaceId}
session.expert.prompt   prompt {sessionId,workspaceId,mode:"queue",content:[{type:"text",text}],clientTimeZone?,expertSelection:ExpertRefV1}
```

`expertSelection` 允许 `null` 的 Host 内部命令表示退出专家；线上 Mobile DTO 切换普通助手时也必须传显式 `clearExpert:true`，而不是省略后误用当前选择。请求 envelope 的 requestId 进入现有持久幂等哈希。

Host 使用 `/expert` 的正式 `command/run/done` 作为选择意图，requestId 关联 inbox/user；不新增 SessionEvent、不用实验 plugin record。要求：

- `runMaintenance` 内做 preflight、持久 flush；await 后无 await 地复核 open Turn、队列、安装版本、已知撤回、真实文本和摘要，再 steer。
- 按 requestId + 输入摘要 + 确定性 MessageId 关联真实内容；同 ID 不同内容冲突。
- per-request 区分 selected/pending/claimed/admitted/request-built/error/unknown。只有目标 user/message 后的 request/header 才能标 request-built；普通输入不能推进他人的 effective。
- 仅真实 pending 可对同一 MessageId 去取消/重新唤醒；admitted/request-built 可幂等返回；canceled、claimed-not-admitted、无法定位或恢复中断一律 outcome_unknown，不伪造 accepted。
- post-steer flush；存储错误、busy、依赖错误与 unknown 分开。
- pre-step 在专家版本/摘要变化（包括退出专家）时设置 startsRequestSeries，保证留下 request-built 边界。
- projection 提供 schema-validated wire view；恢复/fork/checkpoint+tail 一致，fork 继承选定角色但不继承子会话的新完成证据。

`request-built` 不等于 Provider 已收到、模型执行或 Turn 完成；多事件写入不宣称 exactly-once。

### 3.2 桌面 Owner-only RPC

复用 `/dsh-connect` 本机 RPC，全部要求 owner：

```text
expert.draft.list / expert.draft.upsert / expert.draft.prepare
expert.submission.submit
expert.catalog.list / expert.catalog.install
expert.local.list / expert.session.get / expert.session.prompt
```

### 3.3 Connector 已认证 WSS → Server

```text
expert.submission.create  {submissionRequestId,manifestJson}
expert.catalog.list       {}
expert.catalog.get        {releaseId}
```

设备身份只取 WSS 连接。相同设备 + submissionRequestId + 相同原文重放首次响应；不同原文冲突。同 expertId/version 不允许不同摘要覆盖；后续版本默认只允许原提交设备。`catalog.list` 只含 published 摘要；`catalog.get` 对 published/withdrawn 返回精确原文与状态，供安装和撤回同步。

## 4. Admin REST

```text
GET  /v1/admin/experts/submissions?status=...
GET  /v1/admin/experts/submissions/{releaseId}
POST /v1/admin/experts/submissions/{releaseId}/approve {expectedRevision}
POST /v1/admin/experts/submissions/{releaseId}/reject  {expectedRevision,reason}
POST /v1/admin/experts/versions/{releaseId}/withdraw   {expectedRevision,reason}
```

无 Admin 创建接口。Owner/Admin 审核，Auditor 只读，Member 拒绝。状态：`submitted → published | rejected`，`published → withdrawn`。revision 乐观锁，冲突 409。当前设备 ID 不证明自然人，不宣称已阻止同人自审。审计不含 manifest、roleText、prompt、审核理由正文或会话内容。

## 5. Mobile REST 与交互

```text
GET  /v1/mobile/devices/{deviceId}/experts?workspaceId=...
GET  /v1/mobile/sessions/{sessionId}/expert?deviceId=...&workspaceId=...
POST /v1/mobile/sessions/{sessionId}/expert/prompt
```

列表 read 可见；selectable 还需 prompt。条目仅含 ExpertRef、title、roleLabel、summary、origin、status、selectable、blockers，不含 roleText/凭据。当前状态来自 sequenced Host projection 或 unknown。

专用 prompt body：

```ts
{
  requestId: string; deviceId: string; workspaceId: string;
  expertSelection: ExpertRefV1 | null;
  clearExpert?: boolean; // 仅 expertSelection:null 时允许 true
  text: string;
  timeoutMs?: number;
}
```

专家首条和已有会话下一条切换都走该专用接口。`accepted` 只表示 Host 准入；UI 再读 Host 状态。M1 附件在 create/发送前明确阻止并保留草稿。

交互遵循最新主原型：

- 新建会话保持设备/工作区、原有 preset 与草稿；专家通过更多选项/本机列表选择。
- 已有会话选择后先显示待切换，再由用户确认；Host 成功后从下一条生效，正在执行的 Turn 不改写。
- 切回普通助手是明确操作；选择失效、设备离线、无权限、依赖缺失、已知撤回均失败关闭。
- 不提供伪造的独立咨询、多专家协作或 MCP 授权按钮。

## 6. 桌面入口

- DSH Connect 主面板增加“专家”，包含“我的专家/专家库”和真实创作、试用、提交、安装流程。
- 会话输入优先使用官方扩展点；`conversation.input.left` 可放紧凑专家入口，overlay 只承载选择面板。不得替换 composer/bar、检查私有 DOM 或伪造原生「＋」菜单。
- `#` 只通过公开 input state/actions 触发本机列表，不改变既有 `@` 引用。空间与 preset 控件保持原位，切换专家不清空草稿。

## 7. 验证

必须覆盖：manifest/摘要/未知字段、目录自然幂等与 RBAC、审核 revision、撤回、旧 Connector、双重授权、离线与 requestId、同/异请求并发、Host 状态机、恢复/fork/cache、普通输入交错、桌面入口静态契约、移动草稿保护。

完成前分别运行 Server PostgreSQL 18 集成测试（`make check-server-rs`）、Connector、Admin、Mobile/Harmony 与跨组件仿真测试（`make test-e2e`，口径见 [CI/CD 与发布运维](11-ci-cd.md)）。真实 DSH 安装/启停/升级/卸载、真实模型、桌面视觉、iOS/Android 原生和鸿蒙 HAP/真机必须单独报告，不得由静态结果替代。

## 8. 首轮独立复审后的强制修正

1. Host 真实顺序可能为“目标 user/message → runtime-context user/message → request/header”。Projection 必须按 step 绑定目标，不能用会被普通/上下文消息清空的单一 lastUserRequestId。
2. 每个 await 后同时检查调用方与 maintenance 取消信号；最终准入重新检查远程 prompt grant。steer 后取消/失败只报 outcome_unknown。
3. post-steer flush 也是并发窗口。普通 Connector prompt 与专家必须共享 Session 准入锁；原生桌面输入若没有同一 Host 契约，已有会话切换继续保持 H1b 未通过，不得宣称安全发布。
4. 目录刷新和重连必须逐个核对本机已安装的 catalog releaseId；撤回先持久化再准入，目录列表消失不等于撤回。
5. 本机安装/撤回采用 per-key 串行或 Host 原子 update，禁止 check→put 竞态复活撤回。
6. 桌面请求成功后退役 requestId；只有失败/未知保留。accepted 后只有新读取的 ready Host current/pending 精确匹配才解除本地锁，读取失败不得释放。
7. Connector RequestCache 与 Server 持久命令幂等层（`DurableCommandService`）两层都必须允许专用方法在同一 fingerprint 的 outcome_unknown 后重新对账；在途合并、不同输入冲突，其他命令/错误不得放开。

## 9. 本轮生产运行时验证记录

2026-12-03 使用独立 `DSH_HOME`、真实 DSH `0.2.2-rc.5` Agent Loop/Session JSONL/sessionProjections 和本地可控模型适配器，直接加载本轮构建的生产 `ExpertRuntime`；未修改当前 DSH Profile、未读取现有凭据、未调用外部模型。临时脚本与报告位于忽略的 `.tmp/expert-production-spike/`，不是产品交付代码。

已实际观察：

- 个人草稿冻结后，首个真实 Agent 请求使用对应冻结 roleText。
- 在目标输入提交后、以原生 Host 等价路径插入普通用户输入，首个模型请求只包含专家目标；普通输入在后续 Turn 执行，request-built 仍绑定原 MessageId，同 requestId 重放不新增逻辑输入或模型调用。
- 新进程恢复后保留原专家；显式 `expertSelection:null + clearExpert:true` 的请求移除专家 roleText，projection 返回 currentClear。
- 在输入已持久化、驱动尚未唤醒时以独立进程退出码注入崩溃，恢复后使用原 requestId/MessageId 执行，只有一条目标用户消息并形成 request-built。
- 真实 storage-json 首次运行发现命名约束，已将域/表固定为 `dsh_connect_experts`、`drafts`、`installed`、`catalog_state`，并增加同一生产正则的回归测试。

这些结果证明本轮生产运行时的核心 Host 路径，不等于插件安装/升级/卸载、真实模型服务、桌面视觉、原生移动构建或真机验收通过。

## 10. 三字段创作模式（2026-12-03 用户确认）

桌面“我的专家”从平铺治理字段收敛为 **名称、描述、指令**。名称同时作为 roleLabel，描述用于目录/选择器，指令直接表达做什么、如何做、避免什么；版本默认从 1 开始，使用默认头像，不增加没有真实能力依据的头像上传或 Skill/MCP 编辑。

清单兼容规则：

- `compilerVersion=dsh-connect-role-v2` 时必须有非空 `instructions`，不得同时携带 `behavior`，并要求 `roleText === instructions`（保留原文，不裁剪）。
- 既有 `dsh-connect-role-v1` 继续要求六段 behavior，不包含 instructions，roleText 仍按原编译器精确匹配。
- `manifestVersion` 保持 1；新增字段由既有严格 schema 管理，发布版本不改写。Server、Connector、Admin 均按 compilerVersion 走对应分支，未知编译器失败关闭。
- 旧本机草稿只有在用户编辑保存后才转换为 v2；编辑首次读取可把六段内容合并为指令文本，不能直接丢弃。新草稿不再要求场景和独立角色称谓输入。
- 内容在已有不可变快照后发生变化时，本地递增数值/语义版本，避免用户隐藏版本字段后意外覆盖同版本。版本值仍进入不可变 ref 和摘要。
- 角色指令在 `instructions` 与 `roleText` 中分别出现一次，冻结和保存时必须以**完整 manifestJson 的 UTF-8 字节数**执行 64 KiB 限额，不以单字段字符数代替。Server 与 Connector 均拒绝 URL/脚本/凭据模式及 C0 控制字符；标识符字符集一致，Unicode 展示字段按字符限额、完整 JSON 按 UTF-8 字节限额。

该改动只影响创作、校验与审核展示；Host 会话和移动端仍消费不可变 roleText，不改变授权、切换或恢复协议。

回归记录（非 Server 部分）：Connector 测试 285/285；Admin 测试 41/41 与生产构建通过。旧 Server 测试与联调记录已移除；跨端联调与真机/当前 Profile 验收须基于现行 `server-rs`（PostgreSQL 18）重新执行，不在此回填。

## 11. 桌面原生发送的一键化决策与门槛

用户希望专家选定后继续使用 DSH 原生发送/Enter，不出现第二个“用专家发送”按钮。DSH `0.2.2-rc.5` 的 `InputBar` 对普通正文直接走默认 sink；`conversation.input.left` 只提供旁列控件，没有发送前拦截。可见 `/expert` 命令方案也不能完整保真 quotes/引用，并且默认命令源与插件 source 的 Enter 注册顺序不以 `order` 排序；不能把它伪装成透明接管。

用户曾同意探索 **Host 插件会话级预先切换**：点击专家时先把选择写入目标 Session Log，成功后直接用原生发送，允许其他客户端先触发下一次实际组装。独立隔离 spike 与生产 `ExpertRuntime` 的首轮/恢复/清空实验均证明**角色可以在下一次系统提示词组装时生效**（生产验证位于 `.tmp/expert-preselect-production/first-verified.json`、`resume-verified.json`、`clear-verified.json`），但这不等于发送链安全。支持 in-history 的模型可能仍在历史 system 消息中看见旧角色；“切回普通”仅表示最新系统指令已清除专家。

**安全否决（独立复审 P0）**：DSH `0.2.2-rc.5` 的 Agent Loop 在调用 `systemPrompt.assemble` 前已经从 inbox claim 并移除了完整 `UserMessage`。若专家在预选后被撤回、本机版本丢失或摘要校验失败，插件 `roleFor()` 于 assemble 抛错，Host 结束 error Turn，但尚未写入 `user/message`，也未回插被 claim 的输入。原生 composer 先前已清除草稿，正文、附件或引用可能丢失。公开 `agent/pre-step` 在 assemble 之后才触发，无法在此失败点保留原消息；不能静默降级成普通助手。故当前 DSH 版本**不得发布预选+原生单按钮**，仅保留已验证的受控专家专用发送与失败关闭。

上游解阻要求：DSH 提供公开、可验证的提交准入或 claim 前校验，以及失败时完整原样保留/恢复草稿与 `UserMessage`（含附件、引用）的契约；或者提供原生发送前完整草稿快照与可 veto 的插件接缝。完成真实 Host 故障注入（撤回、缺安装、角色校验失败）和前端草稿恢复验证后，才能重新评估单按钮。前述 preselect 隔离成功仅为方案探索，不应被描述为完成或发布验收。

进一步故障注入排除了“在 `pre-step` 把消息 `inbox.prepend` 回去并拒绝本轮”的插件补救：独立真实 Host 中两次不可用操作均能短暂恢复同一 MessageId 的 pending 消息且无模型请求，但正常关闭 Agent 时 `dsh-agent-loop/src/index.ts:515` 会对已 ready 的 Agent 执行 `cancel({kind:'disposed'},{keepInbox:false})`，把这批 pending 消息从持久 inbox 清除。下次进程恢复时 pending=0，原文及文件/图片引用均不可再找回。证据位于忽略的 `.tmp/expert-requeue-spike/`；故该补救同样不能上线。

作为**已结束的隔离方案研究**，DSH `0.2.2-rc.5` 标签源码中曾实现正式 `session/prompt-guard` 事实、Host/浏览器准入守卫和 Loop inbox 保全；未修改已安装 GUI。`.tmp/expert-native-host-spike/report.json` 使用该上游构建及生产 `ExpertRuntime` 做六阶段真实 Host 测试：选专家先记 guard→command/run→done，原生等价输入使用新角色；真实上传文件和 PNG 经 `sessionController.prompt` 被 accepted 后撤回专家，Loop 在 claim 前给出 `AGENT_CLAIM_DENIED`，原 MessageId、text/image/file refs 仍待发，冷恢复及插件卸载后仍拒绝继续送出；在 `prepareCall` 期间撤回同样无 `user/message`/模型请求。该 Host-only 结果不覆盖 Web Lexical quote、浏览器附件对象跨 HMR 或当前已安装版本；单按钮发布须待 Connector 复审与真实 GUI/浏览器验证完成。正式上游接口见 [原生发送准入 RFC](<15-expert-native-send-admission-rfc.md>)。隔离 Chromium 已补充联合测试：选择 RPC 被挂起时，原生 Enter 被 Client 守卫拒绝、Lexical `@` 引用及草稿保留且 Host inbox 为零；选择精确对账后同一草稿通过原生 Enter 恰好一次，系统段为选中专家且未调用旧专家 RPC。有效文件和 PNG 在有无 Connector 的隔离 Web 中均完成上传；附件组合实际点击后，测试-only `RouteOnlyAdapter` 未给视觉模型提供 compaction 所需 `context.contextWindow` 时，Host 写入待发消息后在 `user/message` 前返回 `MODEL_SWITCH_COMPACTION_FAILED`，同一原 MessageId、file/image/text 顺序仍在 nextTurn 队列，flush 后独立磁盘读取同样存在；仅在测试上下文补容量并显式 `expert.session.wake` 后，原 ID 一次入账且无重复 inbox 插入。另一条正常隔离浏览器路径中，有效文件+PNG 经原生 Send 同序成为持久 `user/message`，专家 system 段匹配，未调用旧专家 RPC；模拟已知撤回的 Client RPC 状态拒绝发送并留住草稿和两张附件卡。引文目前仅是字面文本，不是原生 quote UI；模拟撤回不是实际 Host catalog 撤回，模型的成功回复和第二进程冷恢复也未在联合浏览器测试中验收。

## 12. 阶段性决定：不改 DSH，暂时关闭桌面专家发送

用户拒绝独立“用专家发送”按钮且明确要求**不修改 DSH 源码**，在了解不支持完整原生输入后曾确认探索纯文本命令模式：空草稿选择专家，插入可见前缀，由 DSH 原生 Send/Enter 调 Connector 自有 claim 再调用 Owner-only `expert.session.prompt`。但对安装版 DSH `0.2.2-rc.5` 的进一步只读核对发现**新的发布阻断**：`InputFacade.restoreCommand()` 在 Client 命令 source 未挂载、插件卸载/HMR 或目录恢复失败时留下字面前缀；Enter-time adjudication 若没有 claimant，默认普通消息 sink 会发送整条前缀/正文。插件自身缺席时无法负责拦截，因此即使只有纯文本，也不能保证“绝不误发给普通助手”。直接复用默认 `/expert` 还存在零附件 handler 错误被 Client 视为 success 而清稿；附件与结构化引用/quote 仍无法保真。用户进一步确认：暂时关闭 Connector 桌面专家选择与发送（含 Owner 本地专家 Session 写入 RPC `prompt/select/wake/reconcileMalformed`），保留三字段创作、目录/审核与移动端 `session.expert.prompt` 原子准入；历史 Session 事实与已安装专家不清除。**现有 DSH 普通 composer 不受插件控制**，历史已有专家选择的会话仍可用原生 Send；若专家已撤回，旧 DSH 的装配错误仍有消息丢失风险。桌面须显示只读警告，要求先在移动端显式切回普通助手或新建普通 Session；这只是人工规避，不能宣传为技术强制阻断。桌面 `/expert` Host 命令仍应保留注册以避免未知 slash 回退普通发送，但其 handler 只接受移动端受控 runtime.prompt 的内部调用，直接手输命令只记错误而不提交 user/message。安装版 DSH `0.2.2-rc.5` 的独立 headless Agent Loop/JSONL 隔离试验（新建全新 DSH_HOME，分别创建与恢复两个进程）证明 Owner select/prompt/wake/reconcileMalformed **四项**均拒绝且不增加 command/run、user/message 或 Turn；直接手输 `/expert` 记录 command/run+done(error)，但不追加 user/message；移动内部 prompt 的角色注入及重启后显式 clear 有效。Connector 289/289 项测试通过。当前 Profile 的已安装本地链接 `@lxyapp/dsh-connect` 经 `set_bundle(false)`→`set_bundle(true)` 可逆重载，操作结果两次均 `application:applied`；Client live Inspect 确认 `conversation.input.left` 仅有 `dsh-connect-expert-warning`，overlay 没有专家选择项。
## 13. 后续确认：仅插件实现并恢复桌面纯文本专家命令

用户在 2026-12-05 明确改变第 12 节的暂时禁用决定：**不改 DSH 上游源码；接受整个 Connector 缺席、或 Host 仍在而浏览器 Client source 半加载期间的私有 slash 草稿误发风险**。选专家放在输入框外侧，进入可见版本绑定命令，复用原生 Send/Enter；成功后该专家继续作用于本会话，直到明确改选／切回。桌面 Owner-only `expert.session.prompt` 与精确只读 `expert.session.reconcile` 在产品源码中重新开放，select/wake/reconcileMalformed 仍禁；只承诺纯文本。首条命令若 Host 收下但在角色装配前撤回，通过等候 exact user/message 入账及 flush 才让 Client 清稿；超时/失败留本机可复制原稿供人工核对到新会话重发，不自动生成新 requestId。后续普通原生消息遇撤回可能被安装版 DSH 先 claim 后失败，用户已接受可能丢失。附件、quote 和结构化 `@` 引用不承诺发送：在固定 rc5 下双重校验编辑器实时/本地存储草稿结构，含附件或引用／quote 则拒绝并留稿；原生 Quote text 与已认领命令同时出现时，隔离浏览器发现 DSH 会静默不插卡，不宣称 quote 可用。

隔离原型报告在 `.tmp/expert-command-candidate/EXPERIMENT.md`（Node 300/300；安装版真 Host 与隔离 Web 浏览器）。移植后的产品 Connector 先在不接触当前 Profile 的 `.tmp/expert-product-integration-check-3/` 单独编译，Node **304/304** 通过；同一隔离 dist 使用安装版 ASAR rc5 真 headless Host、本地假模型，在全新 Session create/resume/mobile-style 三独立进程中验证首次 exact user/message+flush、专家系统段、同 ID 恢复不自动重发及移动内部路径，见 `.tmp/expert-product-real-host/report.md`。旧 `dist` 制品备份在忽略的 `.tmp/rollback-expert-profile-20261205-01/dist/` 并核对哈希。用户授权后，当前 Profile 的本地链接插件停用→产品包 `npm test` **304/304**→重新启用；插件管理器报告 enabled/active，live Client Inspect 已看到输入栏外侧 picker 与存量警告，overlay 无第二专家发送入口。当前 GUI URL 可达但匿名访问 HTTP 401；用户刷新后确认当前已登录页面的输入框左侧出现默认显示「选择下一条身份」的专家选择下拉框，这只验证入口存在，未在当前真实会话发送专家消息。未修改 DSH 上游安装包或将历史补丁安装到应用。

## 14. 个人专家即建即用（简化管理）

用户确认参考 experts-management 的低门槛创作，但保留 DSH Connect 跨端授权和可选的组织共享：个人专家只填名称、描述、指令；“保存并启用”在 Owner 本机同步保存草稿和不可变可用快照，无须提交审核、发布或从专家库再安装。可选“提交审核”使用该快照的精确原文；组织发布、安装和撤回仍沿用既有权限与摘要校验，旧草稿和会话事实不删除。旧 `expert.draft.upsert/prepare` 继续兼容，新 `expert.personal.save` 是本机 Owner-only RPC，不增加 Server 远程写入端点。此阶段不开放 Skill/MCP 配置，也不把参考项目逐条 `/expert-名称` 技能注入机制直接替换当前会话持续身份与移动端原子准入。

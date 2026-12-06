# 专家原生发送准入：DSH 上游扩展 RFC

状态：**此 DSH 上游补丁方案未发布且未安装，当前安装版 DSH 不修改。** 用户最初只放宽“整个插件缺席时可能误发”，随后又明确放宽 Host 在、浏览器 Client source 半加载时的误发风险，授权移植**仅插件实现**的专家私有命令与输入框外选择器，并要求如实警示。用户确认专家从下一条开始持续作用于本会话，接受以后撤回引起的后续消息丢失；首条故障至少保留可复制浏览器原稿，接受人工到新会话核对重发，不要求原会话自动恢复。隔离候选构建 300/300，真实安装版 DSH Host+Web 覆盖纯文本发送、测试版无效精确 ref 拒绝留稿、真正 `@` 引用拒绝及原生 quote 组合态不可达；最终每 requestId 冻结备份版也完成浏览器验证，双标签两条独立并发请求仍仅 VM 证据。产品 Connector 源码已定向移植，原包与隔离副本均通过 **304/304** Node 测试及 SQLite Connector–Server E2E；隔离产品 dist 使用安装版 ASAR `0.2.2-rc.5` 真 Host 本地假模型三阶段均退出 0。用户授权的当前 Profile 本地链接 `@lxyapp/dsh-connect` 经停用→生产构建/回归→启用，两次插件管理操作均为 `application:applied`；live Client Slot Inspect 已见外侧专家选择器和存量警示、无额外发送按钮。当前 GUI URL 可达但匿名访问 401，没有已登录页面视觉截图；请刷新页面后核对。上游 DSH `app.asar` 与历史 `dsh-v0.2.2-rc.5` 补丁均未修改或安装。

## 问题与安全门槛

当前 DSH 原生输入在 `sessionController.prompt` 返回 accepted 后会清空浏览器草稿；Agent Loop 先从 inbox claim 完整 UserMessage，再调用 `systemPrompt.assemble`，之后才执行 `agent/pre-step`。若专家已被撤回或本机版本缺失，装配专家段抛错，被 claim 的正文、图片/文件、引用还未写入 `user/message`，且原生草稿已清。`pre-step` 里 `inbox.prepend` 后拒绝本轮也不足以恢复：ready Agent 正常销毁时 `cancel({kind:'disposed'},{keepInbox:false})` 会清除刚回插的待发消息；持久写入失败时同样丢失。

不能把无专家角色当普通助手执行，也不能用插件重组 Lexical 引用、quotes 或附件。`request/header` 只证明构造请求，不表示模型执行或完成。

### 不修改 DSH 时的交付边界

当前安装版没有原生提交前 veto 或 claim 失败保全接口。仅改 Connector 无法保证原生 Send 一定绑定专家；显式 `/expert` 命令也只覆盖斜杠输入，公开 `CommandClaim` 不提供原生 quotes/结构化引用。补充核验两个纯插件规避候选仍不成立：① 在专家命令旁放 Connector 自有的结构化引用哨兵，插件缺席时普通 sink 若找不到引用序列化器确实会拒绝；但 claimed 命令从不调用此序列化器，且哨兵与命令是独立编辑节点，用户可单独删除或剪切哨兵、复制全稿再粘贴只保留纯文本，故不能作为不可绕过的失败关闭标记。② 改用原生 Agent Preset，新会话可持久选择，但 Preset Registry 整体缺席时 Session Controller 会用仅 model selection 的普通构成恢复；已启动 Agent 可保留卸载前的 revision，撤回又可能发生在 inbox claim 之后。两种方案均无法满足“插件缺席仍不误发＋失效不丢消息”。替换 composer、DOM 拦截或把专家规则拼进用户正文也不能补齐此契约。在早期用户不接受任何误发的阶段，曾暂时关闭 Connector 桌面专家选择与发送，只给历史会话只读风险警示；这不是对 DSH 原生 Send 的强制阻断。

### 本轮选择：插件纯文本命令模式

用户在这一历史阶段明确**不修改 DSH 源码、不保留第二个专家发送按钮，也不接受专家文本误发给普通助手**。曾确认探索的纯文本命令模式因新证据被否决：安装版 `InputFacade.restoreCommand()` 在插件 source 缺席或恢复失败时留下字面别名；原生 Enter adjudication 没有 claimant 时退到普通消息 sink，整个命令正文可能按普通提示送出，且插件缺席时不可能由插件拦截。直接使用默认 `/expert` claim 时，零附件的 Host handler 错误仍可被 Client 当 success 清空草稿；命令回调也不能完整保真结构化引用或原生 quote。故仅靠 Connector 源码不能同时满足三项限制；不实施自有 alias、不移除按钮后冒称普通发送已接管。在当时的风险取舍下，曾暂时关闭 Connector 桌面专家选择与发送及其 Owner 本地专家 Session 写入 RPC（含历史畸形命令修复）；后续用户已改变选择，当前实现见本节末尾与 [移植验收记录](<16-expert-command-candidate-handoff.md>)。已选过专家的旧会话保留 Session 事实：当前 DSH 普通 composer 不受插件控制，仍可能携带旧专家角色或遇撤回后装配失败；桌面只读警告要求先在移动端显式切回普通助手或新建普通 Session，属于人工规避，**不是技术强制阻断**。保留 `/expert` Host 命令注册防止未知斜杠退到普通 sink，同时只允许移动受控 runtime.prompt 内部触发；用户直输命令应失败且不能提交 user/message。

### 再评估：插件缺席与半加载的风险不同

用户后续只放宽**整个 Connector 插件缺席时** `/expert` 字面命令可能退化为普通消息，允许像 `experts-management` 一样把专家选择器放在输入框外侧；专家从下一条开始持续作用于本会话，接受后续原生消息在已选版本失效时可能丢失。首条消息即使 Host 已接受，旧 Agent Loop 仍会先 claim 后装配：用户要求保留浏览器可复制的原稿，接受人工在新会话核对后重发，不要求原会话自动恢复。当时用户**尚未放宽半加载**（Host 在、Client source 尚未注册／HMR 空窗）时误发普通助手的风险；随后已明确放宽，见下文。

隔离候选 `.tmp/expert-command-candidate/` 使用私有 `/dsc-expert-<UUID>` CommandClaim、精确 ref 绑定、先持久化原 requestId/纯文本备份、等待 exact `user/message` 并 flush 后才允许 Client 清稿；DSH rc.5 的完整草稿快照只有私有只读 `draftSnapshot` 与 `dsh.conversation.<sessionId>` 存储可见，因此 quote/reference 以双重版本固定检查拒绝，而非宣称原生命令支持它们。隔离测试 300/300；安装版真 Host 的本地假模型与注入撤回试验验证正向与 Host 危险窗口；隔离浏览器 HOME2/HOME3 确认纯文本原生发送、精确版本错误留稿和真实 `@` 引用拒绝，HOME4 发现原生 Quote text 在已持有命令 chip 时点击无插卡、先 Quote 则 picker 拒绝，仍需标注原生 quote 组合态未完整验收。最终每 requestId 独立冻结备份的候选构建已在隔离浏览器复验，首条纯文本发送与精确 ref 无效时的备份跨第二 tab reload 可见；两 tab 独立并发发两条仍仅 VM 证据。此后产品源码已定向移植，当前 Profile 在用户授权下启用，实际运行范围和验收见 [专家命令移植与验收](<16-expert-command-candidate-handoff.md>)。

**半加载风险（用户现已明确接受）**：已保存的私有 slash 草稿在 Client source 暂缺时由 `InputFacade.restoreCommand()` 退成字面 token；原生 Enter 的 adjudication 无 claimant 即送普通 sink。此时 Host 插件可以仍在，不能把它混称为“整个插件缺席”；Host `sessionController` 当前没有为普通原生 prompt 注册持久拒绝的准入扩展。用户随后在 2026-12-05 明确改变取舍，选择**不改 DSH 上游并启用隔离原型，接受插件完全缺席及浏览器半加载时可能误发普通助手**。因此该风险不再阻断当前产品移植，但必须在 UI 常驻提示、操作窗口提醒和文档中如实表述；当前 Profile 已启用插件，live Slot 注册已核实；用户刷新后确认已登录页面可见「选择下一条身份」下拉选择器，但尚无真实会话专家发送验收。

## 官方契约 A：Client 提交前准入

在原生按钮与 Enter 共用的 Input submit transaction 中引入**每 Session 可注册且有确定顺序**的 `beforeSubmit` guard，作用范围仅普通 prompt，不作用于原生命令/steer/stop。回调读同一编辑器版本的不可变快照：sessionId、原文/结构化 reference occurrences、quotes、有序 attachmentIds 和上传就绪状态、提交 mode、稳定 submission requestId。现有 `DraftSnapshot` 仅有 text/references/command/quotes，**没有附件**，不能直接冒充完整快照。

返回 allow/deny（固定错误码与本地化提示）；异常、超时、编辑器版本变化和服务卸载都应失败关闭。deny 不清正文、引用、附件，也不向 Host 提交；允许后至 Host accepted 前仍锁定同一快照。网络结果不确定时保留同 requestId 和草稿，先对账原准入，不以新 ID 盲重发。accepted 仍只表示已准入，不是 Turn 完成。

## 官方契约 B：Host 权威准入

在 `sessionController.prompt` 的真实准入路径中，完成参数、附件所有权/授权校验以后、写 inbox 和返回 accepted **以前**运行 session-scoped guard。对该 Session 的预选专家做精确版本/摘要、安装、已知撤回和工作区归属校验；撤回或不确定时返回 typed RemoteError，不写 inbox、不返回 accepted。其判定必须与写入在相同的串行域内，重试同一 requestId 先找已提交事实，不能在已准入后把同一次请求说成确定拒绝。移动端与非浏览器 caller 同样受权威校验；Client guard 只是及早保留 UI 草稿，不能替代 Host。

预选选择事实在 Session Log 中持久存在，插件卸载或 Host guard 未注册时不得默默变成普通助手并准入。隔离上游已新增**强制 guard 存在**的通用 `session/prompt-guard` 事实：只要某 Session 的当前选择需要专家而对应处理器缺失，就在 admission 前明确拒绝；不能只依赖可被卸载的插件回调是否存在。仅在 `pre-step` 回插、或仅加入 Host pre-claim guard，都不足以满足浏览器草稿保留。

## 官方契约 C：持久要求与执行前保全

经用户确认，Session Log 新增业务无关的正式非 ignorable `session/prompt-guard` 事件，完整后态记录 `requiredGuardIds`。没有事件的旧会话无需 guard；有事件的会话在提供方缺失、卸载或重复注册时必须在 Host accepted 前拒绝。旧版 V4 reader 遇新正式事件应拒绝而非忽略；新 reader 应在重启、fork 的精确前缀和 checkpoint 恢复时获得同一要求。新增事件须按 DSH 已发布格式完成双向兼容审查、生成目录与中英文 acknowledgement，不能拿实验 `plugin:` 记录承载安全事实。

**仅入队前校验不够**：被接受的用户消息可能排队期间遇到专家撤回。Agent Loop 在 claim 前须按当前 guard 校验将领取的完整消息；在 claim 后、真正 `user/message` 落盘前仍有异步装配窗口，任一失败必须保留原始 MessageId 和全部附件/引用。单纯的 `Session.append([inbox/spliced, user/message])` 只有内存批量原子性，JSONL 崩溃可能留下完整的删除行、残缺的 user 行；更稳妥的方案是直到单条 `user/message` 持久化才从 inbox 投影移除已认领消息。正常 Agent teardown 不得再清除尚未交付的已接受待发消息；显式用户取消保留独立语义。阻断时避免自动重试忙循环，提供明确可恢复的队列状态/人工唤醒动作。该 Loop 改动需同步架构文档、投影 checkpoint 版本、SDK/snapshot 预期输出并做真实持久化故障注入。

## Connector 接线（上述上游契约通过后）

桌面点击专家，使用正式 Session Log 事实持久预选 exact ExpertRef，待确认后显示“从下一次实际组装起生效，其他客户端可能先发送”。Client guard 读取当前选择状态并做本机快速校验，Host guard 在普通 prompt 入队前复核。只有受支持的正式事件与 `sessionProjections` 可作选择事实；不得写自定义 Session 事件或实验 plugin record。旧移动端 `session.expert.prompt` 单条消息原子准入保持不变。组件不替换 `conversation.composer.bar`、不 DOM monkeypatch，不使用额外发送按钮；切回普通助手显式记 `expert:null`，不宣称删除历史 system 消息。

## 验收矩阵

1. 原生按钮与 Enter 分别覆盖纯文本、文件、图片、quote、reference；拒绝后草稿结构、附件顺序与对象全部不变。
2. 撤回、缺安装、摘要不符、工作区搬迁、离线、超时、guard 卸载均拒绝在 accepted 前；Host inbox 和 UserMessage 不变，明确展示原因。
3. 发送与撤回并发、**已接受队列消息随后撤回**、ACK 丢失后同 ID 对账、双客户端抢先发、重启与 fork、插件升级/卸载，都不重复、不误报且不丢消息。
4. 在真实 DSH Agent Loop 与真实 Web 编辑器路径下做故障注入；SQLite/PG、Connector、移动端和 Admin 原兼容测试不得退化。仿真单测和正常路径隔离 spike 不能替代撤回/存储失败验收。

## 事实来源与实施位置

安装版 DSH `0.2.2-rc.5` 的原始事实来源：`dsh-client-ui-conversation/src/client/input/{facade.ts,machine.ts}`；`dsh-client-ui-conversation/src/client/contract/draft-editor.ts`；`dsh-api-session-controller/src/{index.ts,commands.ts}`；`dsh-agent-loop/src/{agent.ts,index.ts,inbox.ts}`。隔离补丁基于公开 tag `dsh-v0.2.2-rc.5`，位于项目忽略的 `.tmp/upstream-dsh-rc5/`；新接口 A/B/C **仅存在于这份未发布源码**，不是当前 GUI 的服务。Client 实时 Inspect 此前超时，隔离 Chromium 已验证 Connector guard 动态装载、选择在途留稿、对账后原生文本/`@` 引用路径及有效文件/PNG 同序入账；真实原生 quote UI 与当前安装版仍未验证。详细失败证据与 Host 六阶段隔离验证见 [专家 M1 实施记录](<14-expert-m1-implementation.md>)。

## 上游补丁与验收现状

完整可应用的上游差异保存在 [DSH `dsh-v0.2.2-rc.5` 专家原生发送补丁](<patches/dsh-v0.2.2-rc.5-expert-native.patch>)，包含源码、正式 Session 格式记录、生成目录、双语文档和 TS/Python/Web 已验证金样本；目标基线是该 tag 的提交 `9c2670d3bce5275e0d1610272958121af87787bb`。在**干净、同版本**的 DSH 检出中先运行 `git apply --check <补丁>` 再应用；不得对正在运行的 `app.asar` 直接覆盖。补丁在隔离工作树已通过 `git apply --reverse --check` 与 `git diff --check`，不等于已被上游合并或 Desktop 发布。

已执行：上游 `build:artifacts` 8/8、`build:check` 2/2；Agent Loop 528/528、TS SDK 41/41 无密钥快照回放、Python SDK `sdk-snapshot`/`sdk-restart` 金样本刷新后复验、隔离真实 Host 六阶段及 Web 原生附件/引文/引用专项 16/16。完整 `doc-sync` 的内容门禁已通过，仍有本机原生 addon/codesign 环境失败；全量 Web 回归也未通过（部分 Forge 界面用例失败），不能将专项通过写成全站通过。Connector 联合浏览器已验证选择挂起时原生 Enter 留稿、对账后原稿以专家角色提交；有效文件+PNG 通过原生 Send 同序成为持久 `user/message`，模拟已知撤回时草稿和两张卡片留存。测试-only 模型容量缺失导致装配失败后，同一原 MessageId 和 file/image/text 在磁盘 inbox 保留，修正测试上下文并手动 wake 后一次入账；这不是第二个 Host 进程的冷恢复或模型成功答复。原生 quote UI、真实 Host catalog 撤回在上述**补丁方案**联合浏览器中仍未覆盖。DSH 上游补丁没有安装到当前 GUI；Connector Profile 仅应用了后来确认的桌面禁用版本。

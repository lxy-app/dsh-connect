# 专家 AI 创建 MVP（借鉴 experts-management，单人、本机管理）

- 状态：**本机专家创建/编辑及逐条调用的弹窗与短引用源码已在用户确认后重载当前链接 Profile；Connector 339 项测试通过，当前 `conversation.input.left` 的 `dsh-connect-generated-expert-picker` Slot 为 active。用户刷新后手动确认：点「＋ 专家」打开搜索弹窗、选中后显示短标识、原纯文本保留；随后在新测试会话按 DSH 原生 Send/Enter 发送一条不含敏感信息且要求不调用工具的消息，反馈“正常生效”，本次会话收到精确 `dshc-expert-ai-application-product-manager-2b32da27748a` Skill 指令注入，模型按该角色一句话回答。** 这是单条实际调用证据，不覆盖插件缺席、撤回竞态或长文本/附件；Skill/MCP 依赖、持续会话切换、跨设备发布仍不在此范围。
- 参考：[experts-management 固定提交](https://github.com/weibaohui/experts-management/tree/5c76bf3c3cf0481ad393da121a84d0d0165604d9)；其中用户输入自然语言、独立 Agent 生成 JSON+角色 MD、预览编辑后明确创建的两阶段流程可借鉴。插件对专家的会话调用通过 Skill 和字面 slash；后续逐条使用切片只借用此**单条调用语义**，不复刻其可变文件名、技能依赖或持久会话身份。

## 当前首个切片

1. 桌面 Owner 在「AI 资产」页输入单人专家描述。界面告知：输入会发给 DSH 当前配置的模型提供方，且在独立 Agent Session 中留下可追溯日志；不要输入密钥或敏感信息。无模型配置时明确失败，不临时安装第三方模型。
2. Host 建立独立 Agent，读取当前默认模型，只限制本 Agent（不改配置/工作区 grant）；通过 Agent scope 的工具 guard 拒绝执行任何工具，但目前模型仍可能看见工具 schema 并尝试调用，此时生成结果拒绝。生成作业立即返回 ID，轮询状态；仅在 Session Log 出现已完成 turn 和非空 assistant 文本、且没有工具调用或结果时，解析 `json` 与 `markdown` 围栏并严格校验候选。超时/中断/非完成 turn 不能报告成功。生成请求只缓存输入摘要和状态，不向状态响应回传输入原文；Agent Session Log 本身按 DSH 现行事实源保留，可能出现在普通会话列表，不是“隐形且无痕”的私有后台任务。
3. 浏览器将生成结果作为**可编辑**原始 JSON 与 Markdown 文本展示。模型输出是不可信候选，不得由 AI 决定 `ownerUserId`、Tool/MCP 权限或文件绝对路径；JSON 严格只接 `name,expertType=agent,displayName,description,profession`，限制大小与安全名字；Markdown 限制字节数。必须由 Owner 点“确认保存到本机”才写入。
4. 本地新根 `$DSH_HOME/dsh-connect/generated-experts/<name>/`（无 `DSH_HOME` 时 `~/.dsh/dsh-connect/generated-experts/<name>/`），写 `.codebuddy-plugin/plugin.json` 与 `agents/agent.md`；与旧 `dsh_connect_experts` 域、旧 `ExpertRelease` 表和 WorkBuddy/第三方插件目录隔离。保存不写旧 installed、不送 Server、不加入任何会话。已存在的本机专家可按文件内容修订号作 CAS 编辑：写入新目录并保留隐藏的上一版备份，改名、旧版本覆盖或内容不完整均失败关闭。后续逐条使用切片只从**已完整保存**的本机文件注册 `dshc-expert-<name>-<修订号前12位>`，`modelInvocable=false/userInvocable=true`；编辑后旧 token 不指向新版正文。已有旧数据与历史会话事实保持不变。
5. 会话输入栏「＋ 专家」打开原生 `dialog`：可按名称、职业、描述搜索，选中后确认“选用”。允许保留已有**纯文本**，拒绝附件、其他引用和其他起始 slash 命令；输入区已有本插件专家引用时，重新打开可「更换专家」或「移除专家」，保留正文。打开前捕获草稿 revision、选中后异步读精确专家修订、重新核对实时草稿，再通过 `slash/input-insert-reference` 插入人类可读的 `专家 · 名称` 原子引用，确认/移除后焦点返回原生输入框，取消后返回按钮。引用的持久/剪贴板文本为不可执行的 `/dshc-expert-invalid`；原生 Send/Enter 只有在插件仍加载、引用 codec 对完整修订再次校验成功后才序列化为真实 `/dshc-expert-<name>-<digest12>`。**提交前 codec 失败会留稿；若提交已被 Host 接受后才在 `agent/pre-step` 发现撤回或覆盖，模型请求会拒绝，但 DSH 可能已经清掉浏览器草稿，不能保证全路径留稿。** 该选择只对一条消息生效，不切换会话身份、不创建第二发送按钮。Host `agent/pre-step` 在插件仍加载时对未知、被编辑、被其他提供者覆盖的 token 以及空正文返回拒绝。DSH 原生 `/name` 在**整套插件缺席**时仍可能当普通文本发送：用户已知悉并同意此参考方案风险；不能宣称绝对失败关闭。
6. 仍不支持专家团、团队发布、Skill/MCP 关联、手机创建或远程安装；旧专家退役及数据清理另见 [退役计划](19-legacy-expert-retirement-plan.md)，绝不因此自动删除旧草稿/快照。

## 验证门槛

- 纯校验与文件保存使用临时目录测试：越界名字、未知键、团队类型、超限/空正文、重复名字、软链接根、已存在文件不覆盖；业务错误不泄漏模型原文或密钥。
- Agent 工作以 fake Host 测试：同 requestId 复用、不一致内容冲突、Host scope 禁工具、未完成/截断/异常输出拒绝、生成无保存。Owner RPC 同时验证非 Owner 拒绝和未知字段；CLI/Host 更新后才做真实模型请求及成本告知验收。
- **隔离真实 Host 记录（2026-12-05）**：用户确认后在新建 `HOME=DSH_HOME`、清空继承环境的临时 headless Profile 下，挂载已安装 ASAR DSH `0.2.2-rc.5` 的真实 AgentLoop 和进程内假模型。第一进程以本源码编译的 `ExpertGenerationJobs` 运行 `agents.create → followup → whenIdle → 持久 turn/end → JSON/MD 校验 → ExpertCreationFiles.create`，模型调用 **1 次**、生成和保存均通过，退出码 0；第二独立进程 `agents.resume` 恢复同一 Session 并读取已完成 `turn/end`，同 requestId 的 `sessionExists` 拦截再次创建，额外模型调用 **0 次**，退出码 0。该 spike 没有调用外部模型、改当前 Profile 或打开替代 Web server；它不证明浏览器 UI、真实模型返回格式、编辑故障恢复或跨进程文件锁可靠。
- **隔离真实 Host 逐条调用（2026-12-05）**：另建全新 `HOME=DSH_HOME` 的 headless Profile，使用已安装 ASAR DSH `0.2.2-rc.5`、本源码编译产物和本地假模型；真实 Skill Registry 确认候选 `dshc-expert-quality-mentor-80cee68c0eca` 仅用户可调用，`/name` 后模型请求包含角色标记（假模型调用 1 次）。编辑本机角色后再次发送旧 token，Host `agent/pre-step` 拒绝，假模型调用仍为 1 次，进程退出码 0。该验证仅证明隔离 Host/假模型的注册、注入和旧修订拒绝，不证明浏览器按钮、真实模型、插件完全缺席或手机路径；临时目录与 fake Session 已清理。
- Connector 类型检查/构建/Node 全套测试：**339 项通过**，其中包含 Reference codec 的确切 slash 输出、修订变化/畸形 ref/中断时拒绝、无效 sentinel 阻断与旧私有 Source 回归。当前 Profile 的本地链接 Connector 经本轮用户确认后停用/启用（两次 `application: applied`）；Client Slot Inspect 显示输入栏左侧 `dsh-connect-generated-expert-picker` 为 active。用户在认证 GUI 中手工确认弹窗、短标识、纯文本保留；随后在新测试会话以原生 Send/Enter 发起一条“用一句话说明角色和职责，不调用工具”的消息，本会话收到精确 Skill 注入并按角色回答。这**不等于验证所有模型、工作区、插件缺席与撤回竞态**；旧持久专家会话发送与原生工具硬门未随本切片改变。

## 后续待核实

- Agent 生成 Session 的生命周期、作业取消与 DSH restart 后的查询恢复；当前进程内状态丢失时必须标“未知结果”，不得默默新建请求并重复计费。
- 多进程同时写同名专家时的目录预留与跨文件原子性：当前使用 `mkdir` 原子保留新名字与 `.complete` 内容摘要标记；编辑会保留隐藏的上一版备份。崩溃可能留下不完整目录/锁文件，管理列表会明确报告不可用数量并继续显示其他完整条目，但仍需人工核对恢复；备份何时清理尚未定义。基于本机同一用户的符号链接祖先竞态尚不能用 Node `O_NOFOLLOW` 完全消除；上线前应在受控私有目录与单进程约束下验证，不能宣称完全消除 TOCTOU。用户确认前不执行物理删除。
- 真实 DSH 0.2.2-rc.5 上创建 Agent 的所有额外系统提示/工具声明、提示注入与失控调用边界。guard 拒绝工具执行不等于模型看不到工具 schema，也不等于外部模型提供方已具备数据隔离承诺。

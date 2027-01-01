# DSH 桌面连接中心 P1 实施设计

- 日期：2026-12-31
- 状态：实施中
- 上游：[产品方案 §11.3](23-ssh-desktop-client-product-design.md)、[技术 RFC](34-ssh-desktop-client-technical-design.md)、[P0 实施记录](35-ssh-desktop-client-p0-implementation.md)
- 工程：[apps/desktop](../apps/desktop/README.md)

## 1. 目标与阶段边界

P1 解决大量实例的查找、切换、资源回收和配置迁移问题，不改变「SSH 直连已经运行的远端 DSH Web」这一产品定义，不接入 Connect Server、Connector、protocol v1 或 PostgreSQL。

实施按可独立验收的交付块推进：

1. **实例目录与批量控制**：收藏、搜索、分组与拖拽修改分组、实例切换快捷键、批量断开、全部重连。
2. **配置迁移**：可视化选择 SSH Config 文件和 Host；无秘密配置导出、导入预览、重复合并与固定端口冲突处理。
3. **多窗口与页面休眠**：不同实例可在独立窗口显示；后台页面支持手动/自动休眠与恢复。
4. **复杂链路和平台专项**：ProxyJump/Bastion、Windows/Linux 各自 OpenSSH、凭据和签名验收。没有真实环境证据时不宣称完成。

受控远端启动、团队目录、任意 Shell、跨实例会话搜索和 DOM 状态抓取仍不在范围内。

## 2. 不可变安全约束

- Electron Main 在连接的整个生命周期固定持有 `127.0.0.1:<localPort>`；批量操作、窗口切换和休眠不得制造端口重绑窗口。
- OpenSSH 仍只能由 Rust supervisor 启动；自定义 SSH Config 只通过固定 argv 的 `-F <absolutePath>` 传入，不能拼接 Shell 命令。
- `ssh -G` 必须解析用户选择的同一份配置；Master、`-O check`、`-W` 和 HostKey 预检不得回退到另一份配置。
- `StrictHostKeyChecking=yes`、App `known_hosts`、显式首次信任和密钥变化阻断保持不变。ProxyJump 未通过专项前继续以 `ssh_option_unsupported` 失败关闭。
- 远端页面始终无 Node、无 Preload、无特权 IPC，保持 `contextIsolation/sandbox/webSecurity`；Shell IPC 只接受已登记窗口的本地主框架。
- 每个连接保留原 `connectionId → partitionKey` 归属。导入、窗口切换和休眠不得把 Cookie、LocalStorage 或 IndexedDB 转移到另一实例。
- 密码、口令、Token、Cookie、完整登录 URL、私钥内容和会话正文不得进入导出文件、Profile 快照或日志。

## 3. 实例目录与批量控制

### 3.1 目录

- 复用现有 `group`、`favorite` 和 Profile 原子 Store，不为纯 UI 搜索词、选中态或快捷键状态建立持久副本。
- 搜索只匹配本地实例元数据（名称、分组、SSH 目标、远端端口），不读取远端页面或会话内容。
- 收藏用于筛选；拖拽到分组只修改该 Profile 的 `group`，不递增 `profileRevision`。修改显示或组织元数据不得改变 `connectionId`、partition、固定本地端口或连接代次。
- 空搜索、空分组和空收藏显示真实空状态，不生成演示实例。

### 3.2 快捷键

- `Cmd/Ctrl+K` 打开本地实例搜索与切换器。
- `Cmd/Ctrl+1…9` 在当前窗口已打开实例间切换。
- `Cmd/Ctrl+Shift+]/[` 前后切换已打开实例。
- 快捷键只触发本地 Shell 行为，不刷新目标页面，不新建重复隧道；输入框内除明确的切换器快捷键外不截获普通文本输入。

### 3.3 批量动作

- 批量断开只接受显式选择去重后的本机 `connectionId` 集合，单批最多 1000 项；不存在的项返回 `profile_not_found`，不影响其他项执行。
- 「全部重连」只处理动作开始前 `desiredState=connected` 或 `phase=error` 的实例，即用户已经打开或连接失败待恢复的连接；不得把干净断开、从未打开的 Profile 一键启动。
- 重连通过现有 reducer 的 `reconnect_now` 和每连接串行队列执行，使用新 `attemptId`，复用原 listener（若仍有效）和固定 Origin。
- 批量启动并发初始上限为 4；结果逐项返回稳定错误码，不能把单点失败汇总成虚假的全成功。
- 同一连接上的批量动作与用户单点动作必须经过同一 `actionQueues`，避免 disconnect/connect 越过彼此。

## 4. SSH Config 与安全配置迁移

### 4.1 SSH Config Host 导入

- 用户通过系统文件选择器明确选择配置文件；应用只读取该文件的有界文本用于 Host 列表预览，不默认遍历 `.ssh` 目录或读取私钥。
- Host 列表仅接受显式别名，排除 `*`、`?`、`!` 模式项和通配块；重复别名只显示一次，数量与文件大小有上限。
- 用户勾选 Host 后，Main 使用 `/usr/bin/ssh -G -F <所选文件> <alias>` 获取生效值并做现有不支持选项预检。UI 展示 SSH 用户、端口和解析后主机摘要，不展示私钥内容。
- Profile 保存用户选择的绝对 `configPath`，后续 Master、`-W`、`-O check` 和 HostKey 预检全部使用同一路径。`-F` 按 OpenSSH 语义不再叠加系统级 `/etc/ssh/ssh_config`；文件中的 `Include` 仍由 OpenSSH 展开。
- 本阶段沿用现有 Profile 的显式端口覆盖模型：导入预览把生效端口写入 `ssh.port`，Master/check/channel 继续传 `-p`，并明确提示该固定值会覆盖配置文件中的 `Port`。未被 Profile 显式覆盖的用户和其他指令遵循同一份 OpenSSH 配置；不复制私有配置快照。
- 配置求值可能涉及该文件自己的 `Match exec`。文件选择和预检界面必须提示这一点；`ssh -G` 使用固定 argv、输出上限和超时/进程清理，不把预览描述成“不会执行任何配置内命令”。
- `ProxyJump`、`ProxyCommand` 和活动 `RemoteCommand` 在专项验收前逐条拒绝；其他 Host 不得因此无法导入。

### 4.2 配置导出

采用独立、严格的有界 JSON envelope，不直接导出 Chromium 分区或原样复制本地 Store：

- 固定 `format: dsh-desktop-profiles` 与 `schemaVersion: 1`；包含导出时间和非敏感 Profile 字段。
- 不包含 `partitionKey`、`lastSafeError`、`credentialId`、密码、私钥内容、Token、Cookie、完整登录 URL 或运行时字段。
- `configPath` 与 `privateKeyPath` 只是本机路径引用，导出界面需明确提示其隐私含义；它们绝不授予目标机器上的自动访问权限。
- 文件由用户选择保存位置，以 `0600` 创建；限制导出 Profile 数量和序列化大小。

### 4.3 导入预览与重复合并

- 导入与导出统一使用 `MAX_TRANSFER_BYTES = 5 MiB`、Profile 上限 1000，避免合法长备注导出后无法回读；严格拒绝未知字段、非规范 UUID、非法端口、非回环本地/远端地址和额外秘密字段。
- 在写入前按 `connectionId`、SSH/远端端点和本地端口生成预览：新增、同 ID 重复、同地址重复、端口冲突分别可见。
- 同 ID 默认「跳过」；用户可选择「更新」或「保留两者」。更新保留本机 `connectionId`、partition、固定本地端口与 `createdAt` 并递增 revision；保留两者生成新 UUID、新 partition 和明确分配的新固定端口。
- 不同 ID 的同地址条目只警告不强制阻止；不同 ID 的固定端口冲突必须重新分配或跳过，不能覆盖现有实例端口。
- 整批校验和决策完成后一次原子写入；任一未解决错误使整批不写入。被更新实例先安全断开再广播新 Profile，跳过项不得断开现有连接。
- 端口分配使用真实空闲端口探测并避开 Store 已用端口；分配到 listener 独占 bind 之间仍由 `local_port_unavailable` 失败关闭兜底，不宣称消除操作系统级 TOCTOU。

## 5. 多窗口与窗口级身份

- 一个远端连接在同一时刻只归属一个窗口和一个远程 `WebContentsView`；首版多窗口用于同时查看不同实例，不复制同一实例的多个活跃页面。
- 在另一窗口选择已打开实例时聚焦其所属窗口；如需迁移，必须先销毁旧视图、在新窗口按原 generation/Origin/partition 重建，并清理旧窗口 active 状态。
- Main 维护 `windowId → shell WebContents / active connection / bounds` 与 `connectionId → ownerWindowId` 双向关系。所有视图 IPC 都带由 Main 从 sender 解析的窗口身份，Renderer 不能指定任意 owner。
- 快照可广播给所有本地 Shell，但 HostKey/Askpass 只路由到连接所属窗口，避免两个窗口同时保留可答副本。
- 关闭拥有连接的非最后窗口时，默认断开该窗口拥有的连接并销毁视图；关闭不拥有连接的窗口不影响其他实例。退出应用仍清理全部 listener、Master 和页面。
- 窗口标题、顶部身份条和当前颜色只从该窗口 active Profile 派生，不能显示另一窗口的实例身份。

## 6. 后台页面休眠

### 6.1 语义

- 休眠只销毁本地后台 `WebContentsView`，保留固定 listener、SSH Master、generation、network gate 和远端 DSH/Agent 任务。
- 连接状态与页面状态分离：`ready/degraded` 表示链路，`active/hibernated` 表示本地页面；不得把休眠显示为远端停止或 SSH 断开。
- 休眠会丢失远端页面未提交草稿。手动休眠前明确提示；自动休眠只针对不可见页面，默认关闭，用户可显式选择有界时间设置。
- 恢复在同一连接原 generation、固定 Origin 和持久 partition 上创建全新页面，不自动更换端口、不复制其他实例存储。

### 6.2 竞态与清理

- 休眠、恢复、崩溃、重连、窗口关闭和删除都经过每连接串行队列；旧 `webContentsId` 的迟到事件不得销毁新页面。
- 真正休眠后清除 Runtime 的旧 `webContentsId`，记录独立 `viewState` 与休眠时间。隧道失效和自动重连期间保留“用户希望页面休眠”的意图，probe 成功不得自动重建页面；主动断开或终态 error 才清回 `none`，下次显式连接可重新建页。
- 页面 crashed 不能伪装成用户休眠；连接进入 reconnecting/disconnected 后自动休眠计时器必须取消。
- 激活休眠实例时先唤醒页面，再设置可见与 bounds；wake 失败显示真实错误，不保留空白假就绪页。

### 6.3 提示、焦点与壳恢复

- HostKey / Askpass DTO 携带 `generation`；同相位跨代重连也必须立即淘汰旧提示，防止秘密提交到过期 attempt。
- Main 保存可重放的 pending prompt 列表，本地 Shell 初始化时主动拉取并与订阅去重；壳菜单不提供默认 Reload/ForceReload，渲染进程重载后也不能让认证入口永久消失。
- HostKey 信任写盘或其他可重试响应失败时保留当前提示与输入；只有成功或明确 `prompt_not_found` 才能关闭。失败关闭的操作按现有语义仍进入断开/取消流程。
- 菜单 accelerator 是壳快捷键的唯一分发路径，不与 DOM keydown 双写。打开弹窗先隐藏原生视图并聚焦 Shell，关闭后聚焦新的活动远程 WebContents；ResizeObserver 不得反复抢焦点。

## 7. 验证矩阵

| 层 | 必测内容 |
|---|---|
| 纯逻辑 | 搜索/分组纯函数、导入 envelope、重复决策、端口分配、批量集合去重和并发上限 |
| Store | 原子合并、同 ID 更新保留 partition、跳过不写入、损坏输入失败关闭 |
| 状态机/Service | 批量与单点串行、只重连已打开实例、休眠不清隧道、迟到事件隔离 |
| OpenSSH | `-F` 在 Master/check/channel 与 `ssh -G` 一致传递；TS/Rust argv 完全一致；不支持选项拒绝 |
| Renderer | 收藏/搜索/拖拽、快捷键、批量结果、导入预览、休眠提示与窗口身份 |
| Electron GUI | 两窗口不同实例、激活/关闭/迁移、后台休眠与恢复、远程页面无桥接权限 |
| 真实环境 | 自定义 SSH Config 的真实 sshd、ProxyJump/Bastion、签名 App 资源回收、Windows/Linux 专项 |

标准静态检查、fixture 和 jsdom 不能替代真实 Electron GUI、真实 sshd/DSH、签名包或跨平台验收。每次实施记录必须列出实际执行命令、通过数量和明确未执行项。

## 8. ProxyJump 专项边界（用户已确认）

- 仅支持 **主机密钥已预信任 + SSH Agent 的单跳 ProxyJump**。密码、私钥口令、多跳和自动指纹发现不在本专项内，继续以稳定错误失败关闭。
- 每次 attempt 使用私有隔离 HOME：内层 jump 只能读取 App 生成的最小配置及用户选择的配置，强制 `StrictHostKeyChecking=yes`、`UpdateHostKeys=no`、`ControlMaster=no`、`ControlPersist=no`、`ForwardAgent=no`、`PermitLocalCommand=no`、`RemoteCommand=none`、`KnownHostsCommand=none` 和 BatchMode。
- 隔离配置先写安全默认值再 Include 用户配置，防止内层复用用户已有 ControlMaster、向跳板转发 Agent 或执行额外 HostKey 命令。`ProxyCommand`、活动 `RemoteCommand` 和 `KnownHostsCommand` 仍全量拒绝。
- 跳板或目标 HostKey 未知时，不得从本机直连目标 `ssh-keyscan`，也不得进入错误的普通指纹确认循环；返回 `proxy_host_key_unverified`。只有两跳均通过严格校验才允许 `ready`。
- 真实验收使用独立 Docker 网络：目标 SSH 端口不发布到宿主机，bastion 只允许转发目标 `:22`，以不同测试密钥认证两跳并验证 ControlMaster、`-W`、DSH Probe 和资源清理。该场景不声明密码、多跳或自动信任能力。

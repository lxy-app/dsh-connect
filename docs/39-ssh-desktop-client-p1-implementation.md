# DSH 桌面连接中心 P1 实施记录

- 日期：2026-12-31
- 状态：**P1 主体与预信任 Agent 单跳 ProxyJump 已验证；跨平台和发布专项尚未完成**
- 上游：[产品方案](23-ssh-desktop-client-product-design.md)、[技术 RFC](34-ssh-desktop-client-technical-design.md)、[P1 实施设计](38-ssh-desktop-client-p1-design.md)、[P0 实施记录](35-ssh-desktop-client-p0-implementation.md)

## 1. 当前交付范围

### 实例目录与批量控制

- 收藏切换/筛选、名称/分组/SSH 目标/远端端口搜索、分组展示与拖拽修改分组。
- 已打开实例标签、`Cmd/Ctrl+K` 切换器、数字标签与前后切换快捷键；快捷键只经 Main 菜单分发，不与 DOM 重复触发。
- 批量断开、全部重连，最多 4 个并发并逐项返回真实结果；失败、待确认和降级不得显示为全成功。
- Profile 连接配置与显示/组织元数据分离：只有 SSH、远端、固定本地端点和重连配置变化才递增 `profileRevision`；保存串行化与乐观锁防止旧表单回滚。
- `generation` 保持单调；配置更新复用状态机 `profile_updated`，旧 listener 回调按实例与代次隔离。
- 在途 Askpass/probe 可取消，迟到的 Master start 按捕获的 generation/attemptId 补偿清理，不能产生孤儿进程。

### SSH Config 与配置迁移

- 用户通过 Main 原生文件选择器选择 SSH Config；仅枚举文件内显式 Host，排除通配块，不递归展开 Include。
- 每个 Host 独立 `ssh -G` 预检，支持逐项失败原因；默认不固化默认私钥路径或本机用户覆盖。
- `ssh.configPath` 在 `ssh -G`、Master、`-W`、`-O check` 和 HostKey 预检中以独立 `-F` argv 一致传递；TS/Rust argv 逐字节校验。
- 配置文件大小、Host 数量、预检输出和超时均有上限；超时/超限清理整个进程组，不解析截断输出。
- `KnownHostsCommand` 活跃配置失败关闭，Master/slave 同时固定 `KnownHostsCommand=none`，阻止预检后配置变化引入外部命令。
- 配置包采用严格 `dsh-desktop-profiles` v1 envelope，统一 5 MiB/1000 条上限，不携带秘密、`credentialId`、运行时或 Web 数据。
- 导入预览支持新增、同 ID、同地址、端口冲突标签；同 ID 默认跳过，可选更新/保留两者，端口冲突必须显式重新分配或跳过。
- 默认 `add` 的本地端口在预览和提交前都做真实回环 bind 检查，OS 占用时失败关闭并引导 `reassign`；bind 到正式 listener 之间的 TOCTOU 仍由 `local_port_unavailable` 兜底。
- 整批在 Store 队列内重新校验并一次原子写入；新增/更新/复制同步到 ConnectionService，不自动启动新实例。
- ConnectionService 在 Profile 写锁内从 `store.list()` 权威状态同步内存，写盘后不再逐条执行可能失败的 upsert。活动实例的 `update` 不自动重连：`needsReconnectForProfile/runtimeProfile` 明确展示当前隧道旧目标与已保存新目标，用户手动断开后才应用新配置。
- 跨机或变化的 `configPath`/私钥路径必须通过 Main 文件选择器重新授权；通用 `profile.save` 不能新增任意 `configPath`。
- 导出使用同目录临时文件、`0600`、fsync 和原子 rename。

### 页面休眠与提示恢复

- `viewState` 与 `ConnectionPhase` 正交：`none/creating/active/hibernated`。
- 手动休眠真销毁本地 WebContents，保留 listener、network gate、Master、generation 与远端任务；唤醒复用原 Origin/partition/generation。
- 自动重连和系统 resume 不自动复活休眠页；迟到 create/crash/attach 只清理精确句柄。
- 自动休眠默认关闭，可选 5/15/30 分钟不可见；设置独立持久化，非关键设置损坏不得阻止 App 启动。
- 自动休眠设置损坏只回退 `0`（off）；非数字/NaN/Infinity 写入以 `settings_invalid` 拒绝。
- HostKey/Askpass DTO 带 generation；pending prompt 可拉取恢复，同相位跨代提示立即失效。
- HostKey 信任写盘前核对 generation/profileRevision/attemptId/phase；写盘失败保留提示与输入供重试。
- 本地 Shell 菜单移除默认 Reload/ForceReload；弹窗支持 Escape、焦点圈定和远程视图/Shell 焦点交接。

### 多窗口（模型 A）

- 不同实例可分窗口显示；同一 `connectionId` 同一时刻最多一个远程 WebContents，重复打开聚焦原窗口，不迁移、不复制。
- Main 以 `BaseWindow.id` 注册窗口，Shell IPC 从 sender/mainFrame/预期 URL 反查窗口；Renderer 不能伪造窗口归属。
- 快照可广播，HostKey/Askpass 只路由到所属窗口； pending prompt 查询也按窗口过滤。
- 窗口有独立 active/bounds/标题和实例身份；自动休眠按所有窗口是否均不可见判断。
- 关闭非最后窗口只清理该窗口视图和所属连接，不影响其他窗口；退出仍清理全部资源。

### 多连接页签与沉浸模式（整合 PR #150）

- 每个 Profile 最多一个页签、最多 9 个；`openTabs` 持久化身份与顺序，主窗口重启恢复页签但不自动发起 SSH，新建空窗口不借用其他窗口的活动实例。
- 侧栏支持展开与 64px 窄栏；普通模式由本地壳占据窗口、远程视图限制在 workspace 内，沉浸模式每窗口独立把远程视图铺到全内容区，壳缩成顶部悬浮控制条并始终置顶。
- 页签激活同时更新壳身份和 Main 的 active/displayed view；沉浸中切换页签也调用 `connection.set-active`，不会只改变 React 标题而保留旧原生视图。
- 后台认证提示只显示所属实例的确认角标，不抢占当前页签；沉浸模式在悬浮控制条中显示提示，用户主动处理时才退出沉浸并打开模态。

### 实例管理入口与删除反馈（2027-01-01）

- 实例卡片提供 `⋯` 和右键菜单，顶部身份栏提供当前实例管理入口；非当前卡片可直接编辑，不切换页签、不自动连接，也不要求先断开。
- 菜单、编辑弹窗和删除弹窗统一计入 Shell overlay：打开期间隐藏远端原生视图并保留实例身份，关闭后恢复原视图。菜单支持方向键、Tab 焦点圈定、Escape 和背景关闭。
- 删除改为带实例名称、SSH 摘要和本地/远端影响说明的专用确认弹窗；删除中禁止重复提交，失败保留弹窗与可重试入口。
- `ConnectionService.removeProfile` 按 `disconnect → clearWebData → store.delete` 顺序执行，分别返回 `profile_disconnect_failed`、`profile_web_data_clear_failed`、`profile_store_delete_failed`；任一阶段失败均短路，不伪装全部完成。连接串行队列内复核已到 `disconnected` 且 listener 已释放，并发重复删除的 `profile_not_found` 按目标状态已达成做幂等成功处理。
- Main 在删除成功后向所有窗口广播 `profile-deleted`，同步移除卡片、页签、批量选择、提示和过期编辑/删除状态；其他实例与远端 DSH/Agent 不受影响。
- `test:workspace-smoke` 增加顶栏菜单、编辑弹窗、卡片删除确认和真实 Profile 删除步骤，使用 CDP 鼠标事件；原 fixture 仍不可达，不创建远端 WebContentsView，因此不能作为原生遮挡验收。
- 编辑体验 P1：表单分为基本信息与连接配置；按被编辑实例的 dirty 字段和 `desiredState` 显示“保存并重连”，元数据保存不触发重连提示。取消、关闭、表单内及全局 Escape 统一经过未保存守卫，busy 中不关闭，二次确认只退出确认层；常见保存错误映射为可修复文案，`stale_profile_revision` 保留草稿，只有显式点击“加载最新配置”才替换为最新 revision/updatedAt。

### 预信任 Agent 单跳 ProxyJump

- 仅支持显式 `configPath` 中单跳 `[user@]host[:port]` + `authMethod=agent`；密码、私钥口令、多跳、嵌套跳板、URI、ProxyCommand、RemoteCommand 和自动指纹发现继续拒绝。
- 每次 attempt 创建私有 `0700` HOME 和 `0600` 配置，先写严格 HostKey、禁 ControlMaster/ControlPersist/Agent 转发/本地与远程命令/KnownHostsCommand/BatchMode，再 Include 用户配置。外层与内层 jump 都继承这份 `-F`。
- bastion 在同一隔离配置下二次预检，拒绝嵌套跳板与非法目标；stop/shutdown 清理 HOME。任一跳未知密钥返回 `proxy_host_key_unverified`，不直连 keyscan、不进入普通指纹确认循环。
- supervisor 在正常 stop 与 Main 父死清理时也按严格 `dshc-pj-home-*` 前缀、OS 临时目录直属子项和非符号链接约束回收隔离 HOME；伪造路径、越界目录与直连无 homePath 不得被删除。
- 真实双容器验收中目标 SSH 端口不发布到宿主机，不同 Agent 密钥认证两跳，ControlMaster/-W/DSH Probe 和资源清理通过。该结果不声明密码、多跳或自动信任能力。
- 额外真实负向验收分别覆盖未预信任目标与未预信任跳板，均返回 `proxy_host_key_unverified`，未触发普通指纹确认或直连 keyscan。

## 2. 已执行验证（当前中间证据）

| 验证 | 当前结果 |
|---|---|
| `npm --prefix apps/desktop run typecheck` | 通过 |
| `make test-desktop`（TypeScript + 单元/fixture + 生产构建） | 2027-01-01 实例管理 P0/P1、独立审查修复与最新桌面主题/品牌基线整合后 43 个测试文件通过、2 个默认跳过；467 项通过、9 项默认环境门控跳过；main/preload/renderer 构建通过 |
| `npm --prefix apps/desktop run test:rust` | supervisor 41 + e2e 17、Askpass 9 + e2e 10，共 77 项通过 |
| Linux 容器原生测试（Rust 1.100.1） | supervisor 40 + e2e 17、Askpass 9 + e2e 10，共 76 项通过；含 `sockaddr_un` 平台差异、进程组与父死清理 |
| Linux 容器 Clippy / rustfmt | 两 crate `cargo clippy --all-targets -- -D warnings` 与 `cargo fmt --check` 均通过 |
| `make test-desktop-real-sshd` | 5/5 通过：Agent、加密私钥、密码/HostKey 变化、自定义 `-F`、预信任 Agent 单跳 ProxyJump；打包专项 1 项按环境跳过 |
| `make test-desktop-real-dsh` | 真实 DSH 3 组通过：Token 登录/流式 Turn/上传与文件读取、同主机配对、选择性 logout；Electron WebView partition 与 Cookie 隔离通过 |
| `make test-desktop-smoke` | 真实 Electron 主窗口 Shell IPC、连接/提示/设置查询、第二窗口创建与 Preload `getWindowContext`、第二窗口关闭和注册表回收通过；`sandbox: true`，最终日志无 IPC handler 错误 |
| `npm --prefix apps/desktop run test:workspace-smoke` | 原有真实 Electron 页签/窄栏验收此前通过。本次新增管理菜单、编辑和删除步骤后，执行被当前运行环境的 Chromium sandbox 初始化权限拒绝；提权通道不可用，**扩展版未取得运行通过证据** |
| `package:mac` / `desktop-verify-package` | P1 x64 Developer ID App/DMG/ZIP 已生成；`codesign`、Team ID、Hardened Runtime、fuses、ATS、helpers 和打包 smoke（`sandbox: true`）通过；未公证 |
| `make test-desktop-packaged-helpers` | 最终签名 App 内签名 supervisor/Askpass 6/6 通过：3 种认证、HostKey、预信任单跳 ProxyJump、`-F` 和 20 次重连（Main FD 30→30、supervisor FD 8→8） |
| `make test-desktop-package-baseline` | **未通过**：签名 App 启动、Profile 保存、HostKey 信任与 SSH Master 到 `ready` 成功，但随后远程 `WebContentsView` 页面请求在 `onBeforeRequest` 放行后未收到响应头，停在 `ready:creating` 直至 45 s 超时；休眠回收与父死基线因此未取得通过证据 |
| `git diff --check` | 通过（最终检查） |

真实 `-F` 验收发现并修复了普通单测未覆盖的问题：`HostKeyAlias` 在非 22 端口下必须使用裸 alias 作为 `known_hosts` 查找键，不能写成 `[alias]:port`。修正后真实 alias 解析、显式信任、ControlMaster/channel 和清理均通过。

## 3. 独立复核与已修复问题

- 目录 QA 发现配置保存回滚、generation 重置、旧 listener 误杀、重连假成功、在途断开阻塞和 HostKey 失败后入口丢失；已补 19 项并发对抗与 26 项 prompt/可访问性测试并通过。
- 生命周期复核促成视图代次/精确句柄清理、持久 Session listener 去重和休眠不被重连复活。
- 迁移复核发现写盘/内存同步、`update` 自动重连、认证组合、设置损坏和导入取消/重试边界；已补权威 Store 对齐、`needsReconnectForProfile/runtimeProfile`、认证跨字段校验、设置降级、token 重试与 OS 端口检查，并由合并后的 429 项测试覆盖。
- ProxyJump 复核与实测确认外层 `-F` 会传给内层 jump；据此以隔离 HOME + bastion 二次预检约束两跳。真实单跳和既有 OpenSSH 场景共 5 项通过，默认门控下全部真实用例均跳过。
- #150 合并复核修复了窗口布局与 presentation 竞态、模态被原生视图重新遮挡、菜单无条件抢焦点、stale owner 新窗假选中和连续 prompt 标题不同步；新增持久化顺序恢复与沉浸切换 native view 两项回归。

## 4. 尚未完成 / 不得宣称

- 多窗口真实 Electron 第二窗口 smoke 已通过；更完整的多实例并排、原生文件对话框、菜单快捷键和焦点仍需人工/专项验收。
- 本次实例管理优化尚未完成真实远端 `WebContentsView` 下的原生 `getVisible()/getBounds()/contentView.children` 层级验收；扩展后的本地壳 smoke 也因 sandbox 权限未运行通过。不得据此宣称真实连接态遮挡问题已完成 GUI 复验。
- 真实 DSH 双实例回归、休眠期间远端 Agent 持续推进、Service Worker 后台行为尚需最终执行。
- 最终签名 App 的资源基线本轮已尝试但未通过（页面请求在 `onBeforeRequest` 放行后未到达响应头，停在 `ready:creating` 超时）。根因尚未定位，休眠后 renderer/RSS 回收和父死清理不能宣称已在 P1 签名 App 上通过；单测中的父死与 `test:packaged-helpers` 的进程回收通过不能替代该基线。
- ProxyJump 密码、多跳、嵌套跳板、自动指纹发现仍未支持；这些组合继续以 `ssh_option_unsupported` 失败关闭，未知密钥使用 `proxy_host_key_unverified`。最终签名 App 的跳板链路、父死清理和资源基线未执行。
- Linux 容器原生测试已通过；Windows 原生桌面，以及 Windows/Linux 的 Electron、凭据、签名与打包验收未执行，Docker Linux 不能替代这些平台门。
- Apple 公证、arm64/universal2 和自动更新仍按 P0 记录未验收。

因此，当前只能宣称上述已列代码与验证结果，**不能宣称 P1 全阶段、完整 MVP、跨平台或发布验收完成**。关闭第二窗口产生的迟到布局 IPC 只按已注销 Shell 的陈旧事件忽略，其他来源和其他 IPC 仍严格拒绝。

## 5. 最终验收待办

1. 在最终签名 App 上复核多窗口、休眠资源回收和父死清理；补休眠期间远端 Agent 持续推进与 Service Worker 行为验收。
2. 补多实例并排、菜单/焦点与原生导入导出对话框人工验收。
3. 在最终签名 App 上补 ProxyJump 父死清理与资源验收；Windows/Linux 作为独立专项实施和验收，不以本轮其他功能通过代替。

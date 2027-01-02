# DSH 桌面连接中心（P0 + P1 实施中）

独立 Electron 桌面客户端，通过 SSH 打开已经运行的远端 DSH Web。它**不是**现有 DSH Connect Connector，不启动或依赖 Rust Server、PostgreSQL、protocol v1、移动端配对授权或后台审计。

## 当前实现状态

已实现首个 P0 工程切片：

- Electron `45.8.2`、TypeScript 严格模式、React 本地壳与独立 npm lockfile。
- 严格 ConnectionProfile / Runtime DTO、Profile 原子 JSON 持久化、实例增删改和连接状态展示。
- 固定 `127.0.0.1` 本地监听、代次检查、并发与速率限制、背压和 half-close。
- OpenSSH Master / `-W` / `-O check` 参数构造，Askpass 环境隔离。
- 真实 DSH 未登录入口 Probe：`GET /` 的 401 登录页 + `GET /pairing/client.js`。
- 本地壳窄 IPC、实例身份 UI、远程 `WebContentsView` 最小权限策略和按 partition 清除 Web 数据。
- 多连接页签：每个 Profile 一个页签、最多 9 个、后台默认保活、打开去重、邻接关闭，以及“断开保留页签 / 关闭并移除页签 / 删除实例”的独立语义。页签偏好只恢复身份和顺序，重启后不会自动发起 SSH。
- 实例卡片 `⋯` / 右键与顶部身份栏提供编辑、删除双入口；无需切换页签或先断开。菜单和弹窗打开时隐藏远端原生视图，删除后通过 `profile-deleted` 同步清理所有窗口的卡片、页签和过期编辑状态。
- 编辑表单按基本信息与连接配置分组；仅活动实例的 SSH、端点或重连配置变化显示“保存并重连”和草稿风险，元数据保存不重连。取消、关闭和全局 Escape 统一经过未保存保护，busy 中不关闭，修订冲突保留草稿并可显式加载最新配置，常见保存失败使用可修复文案。
- 实例栏展开 / 64px 窄栏、普通顶部身份条、后台认证提示队列，以及当前活动页签的沉浸模式。沉浸只改变本地壳和视图 bounds，不刷新 DSH、不断开 SSH；系统全屏保持独立。
- 连接 reducer、有限重连、HostKey / Askpass prompt DTO，以及受控 DSH fixture 的完整集成测试。
- 原生 Rust supervisor：JSONL 控制面、UDS length-prefixed 数据桥、进程组管理、父死清理和 `-O check` PID 归属验证。
- TypeScript supervisor client / MasterAdapter、真实 crate + fake OpenSSH 协议集成测试。
- `ssh -G` 不支持选项预检、keyscan 指纹发现、显式信任后原子写入 App known_hosts。
- Rust Askpass helper 与 Main AskpassBridge：私有 UDS、一次性 capability、过期/重复/断连拒绝、secret/cancel 回传及退出清理。

当前 P1 已实现的代码能力：

- 实例收藏、搜索、分组折叠与拖放、已打开标签、Main 菜单快捷键、批量断开、重连所选与全部重连。保存串行化，使用 revision 乐观锁和单调 generation。
- 可视化 SSH Config Host 选择与逐项预检；自定义 `configPath` 在 `ssh -G`、Master、`-W`、`-O check` 和 HostKey 流程中一致使用 `-F`。
- 无秘密配置包导出/导入、同 ID/同地址/端口冲突预览与原子合并；变化的本地文件引用需通过 Main 重新授权，导入更新不会自动重连活动实例。
- 模型 A 多窗口：不同实例可分窗口显示，同一实例不复制远程 WebContents；窗口级 IPC sender、身份、提示路由和关闭清理。
- 手动/自动后台页面休眠与唤醒：保留 SSH 和远端任务，原 Origin/partition/generation 恢复，重连不自动复活；自动休眠默认关闭。
- 原实例页面恢复：当前实例可显式“重新加载页面”，保留 SSH、generation、固定 Origin、partition 和 Web 数据；运行期 API 返回 401 时，当前精确 WebContents 自动回到该 Origin 的 DSH 原生登录页，避免空白列表和重复恢复循环。
- Prompt 代次隔离、重载恢复、HostKey 失败重试、Escape/焦点圈定和 Shell/远程视图焦点交接。

当前边界：

- 主进程已接入 `OpenSshMasterAdapter + GuardedMasterAdapter`；连接失败只返回稳定错误，不伪造已连接。
- Askpass helper 与协议测试已通过；密码 / 加密私钥口令已在真实 sshd 上验收，签名包内验证使用独立 `test:packaged-helpers` 命令。
- 真实 PAM OpenSSH/sshd 已通过：独立 Agent、私钥口令、密码、HostKey 信任与变化，以及 ControlMaster/-W 和清理。
- 真实 DSH 双实例已通过：Token 登录、同远端配对、WS 流式与持久 Turn、上传 receipt、文件读取、选择性 logout 和 Electron partition 隔离。
- 预信任 HostKey + SSH Agent 的单跳 ProxyJump 已通过真实双容器验收（目标不发布 SSH 宿主端口）。密码、私钥口令、多跳、嵌套跳板、自动指纹发现和 ProxyCommand 仍不支持；未知跳板/目标密钥返回 `proxy_host_key_unverified`，不进入普通指纹确认。
- Linux 容器内 supervisor 40 单测 + 17 e2e、Askpass 9 + 10 已通过（共 76 项），包含进程组与父死清理；Windows 原生桌面、Windows/Linux 的 Electron/凭据/签名/打包验收仍未执行。Apple 公证、自动更新和 arm64/universal2 也未执行，签名与发布包状态见 `docs/35`。
- 单元测试、fixture、构建和 Electron smoke 均不等于真实 SSH / DSH / 签名验收。

## 实例栏

- 「＋ 添加」可手动创建实例、导入 SSH Config 或导入配置包。右上角「⋯」提供导出配置和全部重连，后者会重建所有已打开实例的页面，不受搜索和收藏筛选限制。
- 可按名称、分组、SSH 目标或远端端口搜索。点击组名折叠或展开，搜索和只看收藏时自动显示匹配项。把实例拖到其他组即可更改分组，空的「未分组」仅在拖动时出现。
- 点击「选择」进入多选，点击实例行只切换勾选状态。「全选」仅选当前筛选结果，改变搜索会取消隐藏项的选择。可批量断开，或确认后重连所选的已打开实例（含连接失败的实例）。重连会重建页面，未提交的草稿可能丢失。操作部分失败时保留失败项供重试，按 Esc 或「取消」退出。
- 点击顶部身份栏左侧的分栏图标可切换实例栏，向左箭头表示收起，向右箭头表示展开。
- 展开时默认宽 300px，拖动右边缘或聚焦后用左右键可在 280–320px 间调整，双击恢复默认。窗口宽度不超过 950px 时固定为 280px。收起为 64px 窄栏后显示所有实例，展开时恢复原筛选。

## 界面风格

本地壳的配色、圆角、字号和控件尺寸对齐 DSH 原生主题（`dsh-client-ui-theme` 的 light / dark token），不使用紫色品牌色：深色主题页面底色 `#151517`、实例栏 `#1B1B1C`，浅色主题为 `#FFFFFF` / `#F9FAFB`，主按钮、焦点环和状态色都取 DSH 对应主题的值。这些取值是复制而不是引用：远端 DSH Web 是独立的 `WebContentsView`，壳不向它注入 CSS，也不修改远端 `app.asar`。

- 实例默认色是 DSH 蓝 `#4176E6`。2026-12 的旧默认紫色 `#928BFF` 只在显示时映射为当前默认色（`resolveProfileColor`），不改写已保存的 Profile；其他自定义颜色原样显示。
- 添加 / 编辑实例的「基本信息 → 标识颜色」提供 8 个预设色、原生取色器和六位 Hex 输入，可恢复默认，并在保存前预览展开实例栏与 64px 窄栏效果。窄栏头像文字按背景自动选择深色或浅色。
- 颜色只在保存成功后写入 Profile；非法 Hex 会保留草稿并提示修正。只修改颜色属于元数据更新，不重连、不刷新远端页面，也不会出现「保存并重连」。
- 本地壳默认跟随系统外观，点击实例栏底部的齿轮可切换系统 / 浅色 / 深色，偏好保存在本地。壳的主题与远端 DSH 的主题互相独立。
- 左上角品牌标是产品应用图标（`apps/mobile/assets/images/icon.png`）：浅色主题用原图标，深色主题用反色版（炭黑底 + 暖白标）。两版由 `scripts/build-brand-icons.py` 生成到 `src/renderer/assets/`。
- 应用图标沿用 DSH Connect 现有图标，不属于本地壳样式。

## 运行

要求 Node.js 24。不要从仓库根目录假设 npm workspace；使用 `--prefix` 或进入本目录。

```sh
npm --prefix apps/desktop ci
npm --prefix apps/desktop run dev
```

或在仓库根目录：

```sh
make desktop-install
make run-desktop
```

本地 Profile 位于 Electron `app.getPath('userData')` 下的 `profiles.json`，自动休眠设置位于同目录 `settings.json`。密码、Token、Cookie 和完整登录 URL 不写入 Profile；持久 Web 分区则由 Chromium 管理。删除实例使用带实例名称和影响说明的确认弹窗，依次断开、清除该实例 Web 数据并删除 Profile；三个阶段分别以 `profile_disconnect_failed`、`profile_web_data_clear_failed`、`profile_store_delete_failed` 失败关闭。删除前在连接串行队列内复核 listener 已释放，并发重复删除按幂等成功处理；不停止远端 DSH/Agent，也不删除远端会话或文件。配置包导出只含非秘密连接字段，可能包含本机 `configPath`/私钥路径引用，导入这些引用时需要重新选择授权。

应用显示名为 `DSH Connect`（`package.json` 的 `productName`），macOS 原生菜单的应用名、隐藏与退出项随之显示该名称。旧版本未配置 `productName`，其用户数据目录为 appData 下的 `@dsh-connect/desktop`；升级后若该目录仍存在会继续沿用，避免丢失已有 Profile、known_hosts、设置与 Web 分区，新安装则使用 `DSH Connect` 目录。

DSH 重启后如果工作区会话列表没有恢复，在当前实例的 `⋯` / 侧栏右键菜单选择“重新加载页面”，即可重建前端列表和流，无需删除实例或清空 Web 数据；未提交草稿可能丢失。若出现 DSH 登录页，直接在其 Token 输入框粘贴**本次启动最新打印的完整 DSH 链接**即可在原实例内换 Cookie。Desktop 不接收或保存该 Token，旧启动 Token 也不要跨进程复用。

需要隔离开发或验收数据时，可显式设置 `DSHC_DESKTOP_USER_DATA=/绝对路径`；该路径会在非打包运行和 smoke 模式下生效。不要把它指向日常配置目录。页签、活动页签和窄栏偏好只保存非敏感实例 ID 与布局状态。

常用快捷键：

- `Cmd/Ctrl + Shift + \`：展开 / 收起实例栏。
- `Cmd/Ctrl + K`：打开实例切换器。
- `Cmd/Ctrl + Shift + Enter`：进入 / 退出当前页签的沉浸模式。
- `Cmd/Ctrl + 1…9`：激活对应位置的连接页签。
- `Cmd/Ctrl + Shift + ] / [`：下一个 / 上一个连接页签。
- DSH Web 原生左侧栏继续使用 `Cmd/Ctrl + Option + B`；系统全屏继续使用平台标准入口。

## 验证

```sh
# TypeScript + 单元/fixture 测试 + 生产构建
npm --prefix apps/desktop test

# Rust supervisor（独立 crate）
npm --prefix apps/desktop run test:rust

# 构建后启动真实 Electron，输出 smoke 标记并退出；需要 macOS GUI 会话
npm --prefix apps/desktop run test:smoke

# 隔离 Electron + 自建测试 Profile：管理入口、编辑、删除、页签、窄栏与截图；需要 macOS GUI 会话
npm --prefix apps/desktop run test:workspace-smoke

# 显式启动隔离 PAM OpenSSH 容器，验证真实认证与 HostKey
npm --prefix apps/desktop run test:real-sshd

# 启动两个真实 DSH Web，验证登录、WS、文件、配对与 partition 隔离
npm --prefix apps/desktop run test:real-dsh
```

根目录等价命令：

```sh
make test-desktop
make test-desktop-rust
make test-desktop-smoke
npm --prefix apps/desktop run test:workspace-smoke
make test-desktop-real-sshd
make test-desktop-real-dsh
```

`test:workspace-smoke` 使用文档保留地址和空 SSH Agent，不连接真实 DSH，也不读取用户凭据；通过 CDP 鼠标事件验证顶栏管理菜单、编辑弹窗、卡片删除确认和真实 Profile 删除，并覆盖页签、窄栏及截图。截图写入 `.tmp/workspace-visual/`，测试 Profile 在结束后清理。它不会创建远端 `WebContentsView`，只验证本地壳视觉、交互和 Store 生命周期，不替代真实远端视图遮挡、真实 SSH 或真实 DSH 双实例验收。

## macOS 打包、签名与公证

桌面产品名为 `DSH Connect`（应用包 `DSH Connect.app`），macOS 图标使用移动端图标 `apps/mobile/assets/images/icon.png`（对应 `build/icon.png` 与由 `iconutil` 生成的 `build/icon.icns`）。

Electron 安装与打包下载统一使用 `https://npmmirror.com/mirrors/electron/`；electron-builder 二进制下载镜像为 `https://npmmirror.com/mirrors/electron-builder-binaries/`。`package:mac` 生成 **x64**，`package:mac:arm64` 生成 **arm64**（输出在 `release/mac-arm64/`）；`verify:package`、`smoke:package` 等脚本会自动选择已存在的 `release/mac/DSH Connect.app` 或 `release/mac-arm64/DSH Connect.app`，也可通过参数或 `DSHC_PACKAGED_APP_PATH` 指定。universal2 未验证。

```sh
# CSC_NAME 不含 "Developer ID Application:" 前缀；证书私钥只由 macOS 钥匙串使用
CSC_NAME='你的证书名称 (TEAM_ID)' npm --prefix apps/desktop run package:mac

# 验证 Developer ID、Team ID、Hardened Runtime、fuses、asar 和两个原生 helper
npm --prefix apps/desktop run verify:package

# 启动最终签名 App，验证打包资源和 Chromium sandbox，自动退出
npm --prefix apps/desktop run smoke:package

# 对最终无修改 App 的本地 Shell Preload API 做 CDP preflight
npm --prefix apps/desktop run test:package-cdp

# 最终签名 App + 真实 PAM sshd：0/1/2 实例资源基线与 Main SIGKILL 5 秒清理
npm --prefix apps/desktop run test:package-baseline

# 使用 App 内签名 helper 跑真实 PAM sshd：3 种认证 + HostKey + 20 次重连回收
DSHC_PACKAGED_APP_PATH="$PWD/apps/desktop/release/mac/DSH Connect.app" \
  npm --prefix apps/desktop run test:packaged-helpers
```

发布物位于 `apps/desktop/release/`。`package:mac` **不自动公证**。只有配置真实公证凭据后才运行 `release:mac`：

- 推荐：先由本机用户用 `xcrun notarytool store-credentials` 自行保存 Keychain Profile，再只把 **Profile 名称** 放入 `APPLE_NOTARY_KEYCHAIN_PROFILE`。不要把密码发到聊天或写入仓库。
- 也支持 `APPLE_API_KEY` + `APPLE_API_ISSUER` + `APPLE_API_KEY_PATH`，或 `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`。
- `APPLE_NOTARY_KEYCHAIN_PROFILE=名称 npm --prefix apps/desktop run release:mac` 会在 DMG/ZIP 生成前完成 notarytool、stapling 和 stapler 验证；失败即构建失败。
- 公证完成后运行 `npm --prefix apps/desktop run verify:package -- --notarized`，额外检查 stapler 与 `spctl`。

签名配置使用 Hardened Runtime，不包含 `disable-library-validation` 或 `get-task-allow`。两个 Rust helper 通过 `extraResources` 放在 `Contents/Resources`，不会从 asar 内执行。

资源基线报告写入 `release/resource-baseline.json`。它使用最终签名 App、真实 PAM sshd 和静态 DSH 登录 fixture，证明进程/FD/视图回收，不等同于真实模型长流、大文件或公证负载验收。

## 模块边界

```text
src/shared/                 平台无关 Profile / Runtime / IPC DTO 与纯校验
src/main/connection/        纯 reducer + ConnectionService 编排
src/main/ssh/               OpenSSH 参数、固定 listener、supervisor 适配
src/main/store/             原子 JSON 与 Profile Store
src/main/web/               DSH Probe、Web 策略和实例视图
src/main/window/            多窗口注册、IPC sender 与窗口身份
src/preload/                仅本地壳的窄 IPC
src/renderer/               本地 React 实例管理 UI，不是 DSH 业务 UI
native/ssh-supervisor/      Rust OpenSSH 进程所有权与父死清理
native/ssh-askpass/         一次性 Askpass 原生 helper 与私有协议
```

详细约束见 [技术设计](../../docs/34-ssh-desktop-client-technical-design.md)、[P1 实施设计](../../docs/38-ssh-desktop-client-p1-design.md) 和本目录 `AGENTS.md`。当前实施与未验收项见 [P1 实施记录](../../docs/39-ssh-desktop-client-p1-implementation.md)。

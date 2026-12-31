# DSH 桌面连接中心 P0 实施记录

- 日期：2026-12-30
- 状态：P0-0/P0-1 纵向切片、真实 OpenSSH/DSH、macOS x64 Developer ID 签名包与生产资源基线已完成；Apple 公证按用户选择暂缓
- 上游：[产品方案](23-ssh-desktop-client-product-design.md)、[技术 RFC](34-ssh-desktop-client-technical-design.md)
- 工程：[apps/desktop](../apps/desktop/README.md)

## 1. 已交付

### Electron 工程与本地壳

- 独立 `apps/desktop/` npm 工程与 lockfile；Electron `45.8.2`、TypeScript 严格模式、React、electron-vite 6。
- `BaseWindow + WebContentsView` 分离本地壳与远端页面；本地实例增删改、分组、颜色、连接状态与错误展示。
- 窄 Preload IPC，校验 Shell sender / main frame / URL；远程页面不加载 Preload 或特权 API。
- `dist/` 三端构建路径固定；smoke 使用隔离 Chromium userData，不改变生产路径或关闭 sandbox。

### Profile、状态机与持久化

- 严格 ConnectionProfileV1 / RuntimeConnection、全量 ConnectionPhase、稳定 SafeErrorCode。
- `connectionId` / partition 派生、固定本地端口、编辑与创建端口冲突拒绝、Profile 原子 JSON 写入及损坏失败关闭。
- 纯 reducer 处理连接幂等、取消、断开、重连、降级、HostKey 和 Askpass prompt；`attemptId` 仅作资源标签。
- ConnectionService 串联实际 listener、MasterAdapter、Probe、视图和清理；修复了 HostKey 新 generation 被旧 listener 闭包拒绝的问题。

### 固定 listener 与 OpenSSH

- Electron 固定持有 `127.0.0.1:<localPort>`，重连不释放；外部 bind 冲突失败关闭。
- channel 并发/速率限制、代次检查、背压、half-close、错误监听和幂等清理。
- 独立 Rust supervisor：
  - stdin/stdout JSONL 控制协议，未知字段拒绝、行/缓冲上限。
  - 私有 UDS + token HELLO，9 字节 big-endian 帧，DATA/EOF/CLOSE/ERROR。
  - Master / `-W` 参数与 Askpass 环境隔离，slave 完整 BatchMode 回退参数。
  - `setsid` 进程组、SIGTERM→SIGKILL、waitpid、ControlPath 与私有目录清理。
  - macOS kqueue + 控制管道 EOF + 父 PID 检查，父死后有界清理。
- TypeScript SupervisorClient / OpenSshMasterAdapter 实现真实 JSONL/UDS 数据桥、响应关联、背压、崩溃重启和 `-O check` PID 验证。
- `ssh -G` 预检拒绝 ProxyJump / ProxyCommand / RemoteCommand；keyscan 计算 SHA256 指纹，显式信任后串行原子写 App known_hosts。
- 独立 Rust Askpass helper 与 Main AskpassBridge：私有 UDS、一次性 capability、60 秒过期、secret/cancel 回传、重复/迟到/断连拒绝、Master 与 App 退出清理；secret 不进入 reducer、快照、Profile 或日志。
- 隔离 PAM OpenSSH 容器与真实验收 harness：临时密钥、独立 agent、虚拟密码、真实 HostKey 信任与变化，以及完整连接和清理。
- 两个隔离真实 DSH Web 与本地 Messages fixture：Token 登录、同远端配对、WS 流式与持久 Turn、上传 receipt、二进制文件读取、presence/选择性 logout，以及 Electron partition 隔离。

### Web 与 Probe

- 当前 DSH `0.4.0-rc.1` 入口模型：`GET /` 的 401 登录页 + `GET /pairing/client.js`；不把 `/ui/` 或未登录 `__DSH_BOOT__` 当入口。
- 精确 Origin / WS scheme 归一化、回环 Token 外链阻断、外部导航确认、权限与设备选择默认拒绝。
- 每实例持久 partition、删除实例与清除 Web 数据、远程标题/bounds 覆盖防护。
- 安全销毁使用 Electron 45 实际 API：`webContents.close({ waitForBeforeUnload: false })`。

### macOS 签名包与生产加固

- electron-builder 26 生成 x64 App、DMG、ZIP；Electron 安装与打包统一使用 npmmirror 中国镜像。
- Rust supervisor / Askpass 通过 `extraResources` 放在真实 `Contents/Resources` 路径；App、helper 使用相同 Developer ID / Team ID，Hardened Runtime 开启，不包含 `disable-library-validation` 或 `get-task-allow`。
- 签名前写入并回读验证 Electron fuses：RunAsNode、NODE_OPTIONS、CLI inspect 和 file:// 额外特权关闭；Cookie 加密、asar integrity、OnlyLoadAppFromAsar、Wasm trap handlers 开启。
- 本地 Shell 使用只读 `dsh-shell://` 标准自定义协议，保留 file:// fuse 加固；ATS 全局 arbitrary loads 关闭，仅保留回环 HTTP 例外。
- 生产 smoke 新增原生资源、renderer/preload 文件和真实 Shell 桥断言。修复了 sandbox 下 ESM Preload 不注入的问题，改为显式 CJS `index.cjs`，保持 `sandbox: true`。
- 修复生产 Main 未把 `HostKeyStore` 传给 ConnectionService 导致真实“信任”必失败的问题；该路径最终由未修改签名 App 的 CDP + 真实 PAM sshd 验收覆盖。
- 修复失败/取消后的陈旧 auth prompt 清理与失效弹窗无法关闭问题；新增 20 次失败尝试及 Renderer 回归测试。
- 新增最终签名 App 的 CDP 黑盒 harness，使用真实 Shell Preload IPC、隔离 PAM sshd 和静态 DSH 登录 fixture 采样 0/1/2 个远程 WebContentsView，并执行 Main SIGKILL 父死验收。

## 2. 已执行验证

| 验证 | 结果 |
|---|---|
| `npm --prefix apps/desktop test` | TypeScript 检查通过；15 个测试文件、169 项测试通过，真实环境用例默认跳过；三端生产构建通过 |
| `npm --prefix apps/desktop run test:rust` | Rust 格式/Clippy 已核对；supervisor 48 项 + Askpass 19 项测试通过 |
| `make test-desktop-real-sshd` | 真实 PAM OpenSSH/sshd：Agent、加密私钥、密码与 HostKey 变化 3 项全部通过 |
| `make test-desktop-real-dsh` | 真实 DSH 双实例 3 组验收 + Electron WebView partition 隔离全部通过 |
| `npm --prefix apps/desktop run test:smoke` | 真实 Electron 启动，输出 `desktop_smoke_ok`、`profiles: 0`、`sandbox: true`，退出码 0 |
| `npm --prefix apps/desktop run package:mac` | npmmirror 下载；x64 Developer ID App、DMG、ZIP 真实生成 |
| `npm --prefix apps/desktop run verify:package` | App/helper codesign、Team ID、x86_64、Hardened Runtime、禁止 entitlements、fuses、asar 与 ATS 全部通过 |
| `npm --prefix apps/desktop run smoke:package` / `test:package-cdp` | 最终签名 App 原生资源、sandbox、CJS Preload 桥与自定义协议 CDP 全部通过 |
| `make test-desktop-packaged-helpers` | App 内签名 helper + 真实 PAM sshd 4/4：三种认证、HostKey 变化及 20 次重连；Main FD 20→20、supervisor FD 8→8 |
| `make test-desktop-package-baseline` | 最终签名 App 0/1/2 实例各 27 个样本；Main SIGKILL 后 97ms 清理 5 个原生进程和 2 个 ControlPath |
| `git diff --check` | 通过 |

覆盖的关键路径包括：

- 受控 DSH fixture 下 `Profile → listener → channel → 401 入口 Probe → ready`。
- 断开、再连接、Master 失效期间外部 `bind` 固定端口返回 `EADDRINUSE`。
- 未知 HostKey → 用户确认 → 原子写 known_hosts → 新 attempt → ready。
- 真实 crate + fake OpenSSH 的 Master / channel 启停、回显、半关闭、背压、错误码和崩溃恢复。
- 真实父进程 SIGKILL / 控制管道 EOF 后，Master、channel、ControlPath 与私有目录有界清理。
- 16 MiB 与 4 MiB 数据流背压完整性、乱序响应、坏帧、迟到帧、stderr 洪泛和僵死进程升级清理。
- 真实 Rust helper + UDS 的 secret/cancel、错误与重复 capability、超时、权限拒绝、断连清理，以及 secret/prompt 不泄露。
- 真实 OpenSSH ControlMaster / `-W` / `-O check`：Agent、私钥口令、密码、首次 HostKey 信任、变化阻断和断开清理。
- 真实 DSH Token 登录、同远端配对、WS Assistant 流式与持久 Turn、上传 receipt、二进制文件读取、presence/选择性 logout，以及 Electron LocalStorage/Cookie 隔离。
- 最终签名 App 的 0/1/2 实例 CPU/RSS/FD/进程基线：RSS p50 约 273.4 / 409.3 / 469.4 MiB，Main FD p50 为 69 / 106 / 139；详细数据见 `apps/desktop/release/resource-baseline.json`。

## 3. 明确未执行 / 未完成

- 未验证真实网络黑洞与真实系统睡眠唤醒；Main SIGKILL 父死已在最终签名 App 上验收。
- 未验证 blob/srcDoc 预览和更完整 DSH 原生页面能力（如模型设置、麦克风、Office iframe 等）。
- 已完成 x64 Developer ID / Hardened Runtime；按用户选择未执行 Apple 公证、stapling、Gatekeeper/quarantine 首启。arm64/universal2 与自动更新未验收。
- 未实现 ProxyJump 实际链路；当前配置预检只负责明确拒绝。
- 0/1/2 基线使用静态 DSH 登录 fixture；未进行真实模型长流、大文件传输资源验收或性能阈值冻结，未做跨平台适配。

因此，本记录证明 **macOS x64 签名包及其实际 SSH/DSH/生命周期路径可运行**，但不宣称公证发布门、完整 P0 或 MVP 已全部通过。

## 4. 下一步顺序

1. 如恢复发布：配置 notarytool Keychain Profile，执行公证、stapling、Gatekeeper/quarantine 首启。
2. 补真实网络黑洞、睡眠唤醒、真实模型长流与大文件资源验收，再冻结容量阈值。
3. 在 Apple Silicon 单独构建并验收 arm64/universal2。

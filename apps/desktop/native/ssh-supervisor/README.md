# dsh-ssh-supervisor (`ssh-supervisor`)

macOS OpenSSH `ControlMaster` 与按需 `ssh -W` 子进程的原生监督器（独立 Rust 二进制 crate），依据 `docs/34-ssh-desktop-client-technical-design.md` 第 5 节实现。

- 包名：`dsh-ssh-supervisor`；库名：`ssh_supervisor`；二进制名：`ssh-supervisor`。
- 依赖最小：`serde`（derive）、`serde_json`、`libc`（无 Tokio、无 SSH 库、无 Shell）。
- 单进程、单线程 `poll(2)` 非阻塞事件循环（无工作线程池、无锁共享状态），每个 OpenSSH 子进程在 `pre_exec` 中 `setsid()` 成为独立 session/进程组 leader（`pgid == child_pid`）。
- 默认 `ssh` 可执行文件为 `/usr/bin/ssh`；所有子进程一律通过 `std::process::Command` 固定 argv 数组直接 `exec`，**绝不经过 Shell**。

> **验证边界声明**：本目录代码已完成纯单元测试与“假 OpenSSH + 真实 supervisor 二进制”集成测试，但**尚未完成真实 OpenSSH/sshd、真实 DSH、Askpass helper 闭环、Apple Developer ID 签名 + Hardened Runtime 打包验收**，因此**不等于 docs/34 P0 已通过**。详见文末「验证状态与未覆盖项」。

---

## 1. 构建与测试

```sh
# 在 apps/desktop 下（package.json 已配置）：
npm run test:rust

# 或在 crate 目录直接执行：
cargo test --offline
cargo clippy --offline --all-targets -- -D warnings
cargo fmt --check
cargo build --release --offline
# 产物：target/release/ssh-supervisor（本机 x86_64 实测约 669 KiB，strip+lto）
```

打包要求（Main 侧负责，不在本 crate 内执行）：
- 通过 `extraResources` 放到真实文件路径（不能从 asar 内执行），使用与主 App 相同的 **Developer ID Application** 身份签名并开启 Hardened Runtime，**不得开启 `disable-library-validation`**。
- 本机仅实测了当前机器默认架构（x86_64）；arm64 / universal2 需在目标机器另行构建与验收。
- 生产 Main 启动 supervisor 时**不需要也不应传 `--ssh-path`**（默认即 `/usr/bin/ssh`）；`--ssh-path` 仅供自动化测试注入假 OpenSSH 或显式测试覆盖。

---

## 2. CLI 参数

全部为可选固定 flag，未知 flag 立即以退出码 `2` 失败并在 stdout 写一行 JSON 错误：

| Flag | 默认 | 说明 |
|---|---|---|
| `--ssh-path <abs>` | `/usr/bin/ssh` | OpenSSH 可执行绝对路径（测试可传假 ssh） |
| `--runtime-dir <abs>` | `$TMPDIR`（路径超 90B 限制时回退 `/tmp`） | 私有会话目录的父目录；生成路径超 90 字节时失败关闭 |
| `--parent-pid <pid>` | `getppid()` | 显式指定要监控的父 PID（用于测试或特殊启动方式）；指定后不启用 `getppid()` 变化检查，仍启用 kqueue `NOTE_EXIT` 与 ESRCH 检查 |
| `--max-channels <n>` | `256` | 全局同时存活 channel 进程上限（含正在终止尚未 reap 的进程） |
| `--max-channels-per-master <n>` | `64` | 单 Master 活跃 channel 上限 |
| `--max-channel-rate <n>` | `120` | 全局每秒新建 channel 上限（单 Master 另有每秒上限 `min(n, 60)`） |
| `--grace-ms <ms>` | `1000` | SIGTERM→SIGKILL 等待宽限期，范围 `50..=4000`（保证总清理预算远低于 5 秒） |

---

## 3. 控制面协议（stdin / stdout JSON Lines）

- stdin 只接收 JSON Lines（UTF-8，`\n` 结尾，兼容 `\r\n`），stdout 只输出 JSON Lines。二进制数据**绝不**出现在 stdin/stdout。
- 单行上限 **65536 字节**：超长行只回一次 `protocol_error`（`id: null`）并丢弃至下一个换行后自动重新同步，后续正常命令不受影响。空白行忽略。
- 每条请求必须带 `id`（非空字符串 ≤128 字节，或无符号整数 `u64`）和 `cmd`。
- **严格拒绝未知字段**、缺失字段或错误类型（返回 `protocol_error`，`id` 若可解析则回显原 `id`）。
- `message` 永远是静态英文描述，不回显用户输入、路径参数值或秘密。
- stdout 写队列上限 2 MiB；若 Main 长期不读 stdout 导致队列打满，supervisor 失败关闭清理全部子进程后以非零码退出。

### 3.1 首行 Hello（supervisor 启动后主动输出）

```json
{
  "type": "hello",
  "version": 1,
  "pid": 12345,
  "parentPid": 12300,
  "dataSocketPath": "/var/folders/.../T/s1a2b3c4d5e/d",
  "dataToken": "32-hex-chars",
  "maxFrameBytes": 65536,
  "maxChannels": 256,
  "maxChannelsPerMaster": 64,
  "maxChannelRatePerSec": 120,
  "sigtermGraceMs": 1000
}
```

### 3.2 响应与事件信封

响应：
```json
{ "type": "response", "id": "r-1", "ok": true, "result": { } }
{ "type": "response", "id": "r-2", "ok": false, "error": { "code": "profile_invalid", "message": "static message" } }
```

异步事件：
- Master 退出（自然退出、被外部 kill、主动 `stop` 后都会发）：
  ```json
  { "type": "event", "event": "master_exit", "attemptId": "a1", "generation": 1, "pid": 2345, "code": 255, "signal": null, "reason": "exit", "errorCode": "ssh_auth_failed" }
  ```
- Channel 退出（终止并已 reap 后发出）：
  ```json
  { "type": "event", "event": "channel_exit", "attemptId": "a1", "channelId": "c1", "channelHandle": 7, "generation": 1, "pid": 2350, "code": null, "signal": 15, "reason": "stopped", "errorCode": null }
  ```
- `reason` 取值：
  - Master：`"exit"`（自然退出）、`"signal"`（外部信号杀死）、`"stopped"`（主动 `stop` 或 supervisor 停止流程）。
  - Channel：`"exit"`、`"signal"`、`"stopped"`（`stop` 命令）、`"closed_by_client"`（收到数据帧 `CLOSE`/`Error`）、`"master_exit"`（所属 Master 退出被连带清理）、`"bridge_lost"`（数据桥断开）。
- `errorCode` 在退出码为 0 或属主动清理原因（`stopped`/`closed_by_client`/`master_exit`/`bridge_lost`）时为 `null`；否则为第 6 节稳定错误码。**从不输出原始 stderr 文本**，内部仅以 8 KiB 有界环做模式分类。

### 3.3 命令

#### `start_master`

```json
{
  "id": "r1", "cmd": "start_master",
  "attemptId": "uuid-or-id",
  "generation": 1,
  "connectionId": "optional-conn-id",
  "target": "dev.example.com",
  "user": "developer",
  "port": 22,
  "authMethod": "agent",
  "authMode": "batch",
  "privateKeyPath": "/Users/me/.ssh/id_ed25519",
  "askpassPath": "/App/Contents/Resources/askpass",
  "askpassCapability": "optional-capability",
  "systemKnownHostsPath": "/Users/me/.ssh/known_hosts",
  "appKnownHostsPath": "/Users/me/Library/Application Support/DSH/known_hosts",
  "globalKnownHostsPath": "/etc/ssh/ssh_known_hosts"
}
```

字段规则：
- `attemptId`（必填）：1..=64 字节，字符集 `[A-Za-z0-9_-]`，不得以 `-` 开头。
- `target`（必填）：≤255 字节，禁止 `-` 开头、控制字符、空白及 shell/config 特殊字符（`" ' \ / \` $ ; & | < >`）。
- `user`：可选，≤64 字节，禁止 `-` 开头，字符集 `[A-Za-z0-9_.-]`；提供时传 `-l <user>`。
- `port`：可选默认 `22`，范围 `1..=65535`；始终显式传 `-p <port>`（避免 ssh_config 改写端口导致 TOCTOU 直连到错误端口）。
- `authMethod`：`"agent"`（默认推断）/ `"private_key"` / `"password"`。
  - `agent`：不得带 `privateKeyPath` 或 `askpassPath`；Master 用 `-o BatchMode=yes -o NumberOfPasswordPrompts=0`，不给 Askpass env。
  - `private_key`：必须给 `privateKeyPath`（绝对路径，`-i <path>`）；给 `askpassPath` 时 Master 走 interactive Askpass，否则 BatchMode。
  - `password`：必须给 `askpassPath`，不得给 `privateKeyPath`；Master 用 `BatchMode=no`、`NumberOfPasswordPrompts=1` 及 Askpass env。
- `authMode`：可选 `"batch"` / `"interactive"`（与 `src/main/ssh/openssh-args.ts` 一致）。不给时按上述规则推断；显式 `interactive` 必须提供 `askpassPath` 且非 `agent`。
- `askpassCapability`：可选（1..=128 字符 `[A-Za-z0-9_-]`），仅 interactive Master 允许，作为 `DSH_SSH_ASKPASS_CAPABILITY` 环境变量只传给 Master。
- `systemKnownHostsPath`：默认 `$HOME/.ssh/known_hosts`；`appKnownHostsPath` 可选，非空且不能与 system 相同，禁止 `/dev/null`。两者以 OpenSSH config 双引号语法合并为 `UserKnownHostsFile="sys" "app"`（与 `openssh-args.ts` 的 `quoteSshConfigValue` 一致）。
- `globalKnownHostsPath`：默认 `/etc/ssh/ssh_known_hosts`。

**ControlPath 所有权**：Main **不能**指定任意 ControlPath。supervisor 在私有会话目录（`0700`）下为每个 attempt 新建独立私有目录（`0700`、当前 euid 所有、`lstat` 非符号链接、排他创建），ControlPath 固定为 `<attempt_dir>/m`，并在 spawn 前强校验**字节长度 ≤ 90**（低于 macOS `sun_path` 104 上限）。绝不复用、查询或删除用户已有 ControlMaster socket。

成功响应（argv 已在内部启动，结果不回传完整 argv/环境以免日志泄密）：
```json
{ "attemptId": "a1", "pid": 2345, "masterPid": 2345, "controlPath": "/.../m", "generation": 1 }
```

#### `start_channel`

```json
{
  "id": "r2", "cmd": "start_channel",
  "attemptId": "a1", "generation": 1,
  "channelId": "uuid-or-id",
  "channelHandle": 7,
  "remoteHost": "127.0.0.1",
  "remotePort": 3080
}
```

- `channelId`：1..=64 字节 `[A-Za-z0-9_-]`，活跃期内唯一。
- `channelHandle`：**由 Main 预分配**的 `u32 >= 1`（`0` 保留给桥级 `HELLO`），活跃期内唯一。Main 应在发送 `start_channel` 请求**之前**就在本地 `Map<channelHandle, Duplex>` 中登记好接收端，彻底消除控制管道与数据 socket 跨 fd 乱序问题。
- `generation`：可选；若提供则必须与 Master 记录的 `generation` 严格相等，否则返回 `stale_event_ignored`（不 spawn）。
- `remoteHost`：仅允许 `"127.0.0.1"` 或 `"::1"`（MVP 远端回环，禁止把 supervisor 变成通用内网转发器）；`::1` 自动格式化为 `[::1]:port`。
- `remotePort`：`1..=65535`。
- 前置失败关闭检查（全部满足才 spawn）：
  1. 数据桥已连接且完成 `HELLO` 认证（否则 `channel_bridge_unavailable`）。
  2. `attemptId` 存在且 Master 未被停止、`child.try_wait()` 未退出（否则 `attempt_not_found` / `master_not_running`）。
  3. ControlPath 当前存在且 `lstat` 为 unix socket，attempt 私有目录仍为 `0700` 非符号链接且属主为当前 euid（否则 `master_not_ready`）。
  4. 活跃 channel 数、单 Master 数、每秒新建速率未超限（超限快速返回 `ssh_channel_limit_exceeded`）。
- Channel argv 固定带 `-T`、`ControlMaster=no`、`ControlPath=<cp>`、`BatchMode=yes`、`NumberOfPasswordPrompts=0`、`ConnectTimeout=5`、`StrictHostKeyChecking=yes`、与 Master 完全一致的 `UserKnownHostsFile`/target/user/port/`privateKeyPath` 参数以及 `-W <remoteHost>:<port>`。环境变量**显式剔除 `SSH_ASKPASS`、`SSH_ASKPASS_REQUIRE`**，即使 ControlPath 存在极小 TOCTOU 窗口导致 OpenSSH 回退直连，也只能非交互 BatchMode 连同一 sshd。

成功响应：
```json
{ "attemptId": "a1", "channelId": "c1", "channelHandle": 7, "pid": 2350 }
```

#### `stop`

支持两种目标（必须至少给一个 `attemptId` / `channelId` / `channelHandle`）：
1. **单个 channel**：`channelId` 或 `channelHandle` 指定。若同时提供 `channelId`/`attemptId`/`channelHandle`/`generation` 多个字段，全部必须与记录匹配；任一不匹配返回 `stale_event_ignored` 且**绝不 kill 任何进程**（防止旧 attempt 迟到回调误杀新 channel）。
2. **Master 及其全部 channel**：仅 `attemptId`（可带 `generation` 校验；不匹配同样拒绝 kill）。先标记 `master.stopping=true`（立即阻断新 `start_channel`），停止并 reap 该 attempt 全部 channel，再停止并 reap Master，最后删除自建 ControlPath 与 attempt 目录。

终止序列（channel 与 master 均如此）：先关桥接 stdio → 若仍存活发进程组 `SIGTERM`（`kill(-pgid, SIGTERM)`）→ 有界等待（默认 `sigtermGraceMs`，停止单目标时上限 1500ms，每 5ms 检查 `try_wait` 并持续排空 stderr 防阻塞）→ 仍存活发进程组 `SIGKILL` → `waitpid` 回收并继续排空 stderr。

- 目标已不存在时幂等返回 `ok: true`，`result: { "stoppedChannels": [], "stoppedMaster": false, "alreadyClean": true }`。
- 正常执行时，`channel_exit` / `master_exit` 事件先发出，`stop` 响应在所有目标**已清理并回收完成后**才发出：
  `{ "stoppedChannels": [...], "stoppedMaster": true/false, "alreadyClean": false }`。

#### `check`

三种模式：
1. 无 `attemptId`/`channelId`/`channelHandle`：返回总体健康状态 `{ running, pid, parentPid, parentAlive, activeMasters, activeChannels, dataBridgeConnected, dataBridgeAuthenticated }`。
2. 指定 `channelId` 或 `channelHandle`：返回 `{ tracked, running, pid, channelId, channelHandle, attemptId }`；若 `generation` 不匹配返回 `stale_event_ignored`。
3. 指定 `attemptId`（可选 `generation`、`runOwnershipCheck` 默认 `true`）：
   - `generation` 不匹配返回 `stale_event_ignored`。
   - Master 未在运行：先执行该 attempt 的连带清理，返回 `{ tracked: true, running: false, ownershipVerified: false, errorCode: "tunnel_lost", ... }`。
   - 在运行且 ControlPath 为 socket 且 `runOwnershipCheck=true` 时，执行固定 argv（无 Shell、BatchMode、独立进程组、stdin `/dev/null`、stdout/stderr 各最多 8 KiB 有界读取）：
     `ssh -T [-l user] -p port [-i key] -S <cp> -o BatchMode=yes -o NumberOfPasswordPrompts=0 -o ConnectTimeout=5 -O check <target>`
     超时上限 `1500ms`（超时对检查进程组 SIGKILL 并回收，`errorCode: "ssh_timeout"`），期间持续检查父进程存活（父死不阻塞在 check 上）。从 stdout+stderr 解析 `Master running (pid=N)` 并要求退出码为 `0` 且 `N == supervisor 持有的 master pid`：
     ```json
     { "attemptId": "a1", "tracked": true, "running": true, "pid": 2345, "controlPath": "/...", "controlPathSocket": true, "ownershipVerified": true, "reportedPid": 2345, "checkExitCode": 0, "checkSignal": null, "errorCode": null }
     ```

#### `shutdown`

- 停止所有 channel 与所有 Master（SIGTERM → 有界等待 → SIGKILL → 全部 `waitpid` 回收），删除全部自建 ControlPath socket 与 attempt 私有目录、关闭并删除 `d` 数据 socket 文件、删除私有 session 目录。
- 清理全部完成后才将 `shutdown` 响应写入 stdout 并同步有界刷新（最多 2s），随后进程以退出码 `0` 退出：
  `{ "cleaned": true, "cleanedMasters": N, "cleanedChannels": M, "remainingMasters": 0, "remainingChannels": 0 }`。

---

## 4. 数据面协议（Length-Prefixed 帧桥）

### 4.1 为什么采用帧桥而非 `SCM_RIGHTS` FD passing

Node.js 原生 `net` 模块**无法**从 Unix domain socket 接收 `SCM_RIGHTS` 传递的 fd（不引入原生 Node addon 做不到把 child stdio fd 交给 Electron 直接 pipe）。因此 supervisor 采用可纯 TS 实现的长度前缀二进制帧桥，同时把控制面（stdin/stdout JSONL）与数据面完全隔离，避免二进制数据污染控制协议。Electron 侧只需把每个 `channelHandle` 包成 `Duplex` 即可与普通 TCP socket 双向 `pipe`。

### 4.2 连接与 HELLO 握手

- `dataSocketPath`（`<session_dir>/d`）位于私有 `0700` 目录内，socket 文件权限 `0600`；路径长度 ≤100 字节。
- Main 用 `net.createConnection({ path: dataSocketPath })` 建立**一条全双工持久连接**（`UnixStream`）。
- 同时只允许一条活跃数据连接；已有连接时额外接入的连接会被立即关闭（防止劫持）。前一条断开后才接受下一条重新握手。
- 连接建立后 **15 秒内** Main 必须发送首帧 `HELLO`（`kind=5`，`channel=0`，`payload` 为 `hello.dataToken` 的 UTF-8 字节）。
  - 校验通过：supervisor 返回 `HELLO_ACK`（`kind=6`，`channel=0`，空 payload），此后才允许 `start_channel` 与 `DATA` 帧。
  - 校验失败或超时或首帧非 `HELLO`：立即关闭该数据 socket（返回未认证状态，可重连），不影响已运行 Master。
- 数据 socket 断开或收到**任何畸形帧**（长度超限、未知 kind、非法 channel=0、EOF/CLOSE 带 payload、重复 HELLO 等）：supervisor 关闭数据 socket，并**终止所有活跃 channel**（fail-closed，防止失去数据接收端后 `-W` 堆积或帧错位写入别的 channel stdin）。Master 保留运行，Main 可重新连接 `dataSocketPath` 再握手并重建 channel。

### 4.3 帧格式

固定 **9 字节 big-endian 头**：

| 偏移 | 长度 | 字段 | 说明 |
|---|---|---|---|
| 0 | 4 | `payloadLen: u32` | 仅 payload 字节数，≤ **65536** |
| 4 | 4 | `channelHandle: u32` | channel 句柄（`HELLO`/`HELLO_ACK` 必须为 0） |
| 8 | 1 | `kind: u8` | 见下表 |
| 9 | `payloadLen` | `payload` | 原始字节 |

| `kind` | 名称 | 方向 | `payload` 约束 | 语义 |
|---|---|---|---|---|
| 1 | `DATA` | 双向 | `1..=65536` 字节 | Main→子进程 stdin；子进程 stdout→Main |
| 2 | `EOF` | 双向 | 空（`len=0`） | 半关闭写方向。Main→supervisor：把此前所有 `DATA` 写入子进程 stdin 后关闭 child stdin；supervisor→Main：child stdout 已到 EOF（此前所有 `DATA` 均已入队） |
| 3 | `CLOSE` | 双向 | 空（`len=0`） | 关闭并终止 channel。Main 发来时 supervisor 关闭并回收 `-W`，回发 `CLOSE` 作为确认；channel 自然结束时 supervisor 在 `EOF` 后发出 `CLOSE` |
| 4 | `ERROR` | 双向 | `1..=128` 字节错误码 | 短 ASCII 错误码（Main 发来等价于 `CLOSE` 关闭该 channel；supervisor 保留用于发送稳定错误码） |
| 5 | `HELLO` | Main→sup | `1..=128` 字节 | `channel` 必须 0，dataToken UTF-8 字节 |
| 6 | `HELLO_ACK` | sup→Main | 空 | `channel` 必须 0 |

规则：
- `channel` 句柄的 `CLOSE`/`EOF` 顺序保证：同一 channel 的所有 `DATA` 都排在 `EOF`/`CLOSE` 之前（FIFO 编码进同一 `sock_out` 队列）。子进程快速退出时 supervisor 在关闭其 stdout fd 前会先**排空内核管道剩余字节**再发 `EOF`+`CLOSE`，不截断响应末尾。
- 对于未知或已关闭 `channelHandle` 的迟到 `DATA`/`EOF`/`CLOSE`/`ERROR` 帧：**忽略并计入统计**，不报错也不影响其他健康 channel（多路复用正常乱序容忍）。
- 若 child stdout 已 EOF 但 Main 超过 5s 仍未半关闭/关闭 channel stdin，supervisor 会触发清理并关闭该 channel（防止半开连接永久占用 `-W` 进程）。

### 4.4 有界缓冲与背压（内存严格有界）

| 缓冲/资源 | 上限与水位 |
|---|---|
| 单条控制 stdin 行 | ≤64 KiB，超长按行丢弃重同步 |
| 帧解码器残余缓冲 | 最多 1 个未完整帧（≤ `65536 + 9` 字节）；每次只从 socket 读 ≤16 KiB，且在入站高水位时停止读 socket |
| 每 channel 入站 `in_buf`（Main→child stdin） | 硬上限 **256 KiB**；任一 channel ≥192 KiB 或全局合计 ≥8 MiB 时停止读数据 socket，回落到 <64 KiB / <4 MiB 后恢复（迟滞） |
| 出站 `sock_out`（child stdout→Main 帧） | child stdout 可读时在高水位 **2 MiB** 停止读子进程 stdout，降到低水位 **1 MiB** 后恢复（迟滞）；停读时内核 pipe 缓冲填满，`ssh -W` 自然暂停写本地 pipe，背压通过 SSH master 传回远端 TCP |
| 单轮公平性限额 | 每 tick：数据 socket 最多读 256 KiB、写 512 KiB；每 channel 最多写 stdin 16 KiB、读 stdout 32 KiB；每轮 `poll` 超时 ≤50ms |
| stderr（master 与 channel） | 持续非阻塞排空至 **8 KiB 环形缓冲**（只保留尾部用于错误分类，从不回传原文），不会撑满 stderr 管道导致 ssh 死锁 |

### 4.5 Electron Main 侧接入要点（给 `supervisor-client.ts` / `openssh-channel.ts`）

```ts
// 1. spawn supervisor（shell: false；保持默认 /usr/bin/ssh）
//    读取 stdout 第一行 JSON 得到 hello = { dataSocketPath, dataToken, ... }
// 2. 连接数据 socket 并完成 HELLO：
//    const dataSock = net.createConnection({ path: hello.dataSocketPath, allowHalfOpen: true })
//    // 发送 9B 头 [payloadLen=tokenBytes.length][channelHandle=0][kind=5] + tokenBytes
//    // 收到 kind=6（HELLO_ACK）后才允许 start_channel。
// 3. start_channel 之前先注册 handle 映射（channelHandle 由 Main 递增分配、>=1 且不重复）：
//    channelsByHandle.set(handle, duplex)
//    然后发送 start_channel { attemptId, channelId, channelHandle: handle, generation, remoteHost, remotePort }
// 4. Duplex 包装：
//    _read() 无需特殊处理（桥自身有界背压），收到 kind=1 调 push(payload)（返回 false 仅代表 JS 侧内部缓冲水位）
//    _write(chunk, enc, cb) 编码 kind=1 帧写入 dataSock；dataSock.write 返回 false 时等 'drain' 后 cb()
//    _final(cb) 发送 kind=2 EOF（半关闭 channel stdin，允许继续收响应）后 cb()
//    destroy(err, cb) 发送 kind=3 CLOSE（若尚未收到对端 CLOSE）并 cb(err)
//    收到 kind=2 -> push(null)（结束 Duplex 可读端，Node 会自动触发 'end'）
//    收到 kind=3 / kind=4 / channel_exit 事件 -> 幂等 close（推送 EOF + destroy/清理 Map 项）
// 5. loopback-listener.ts 中：
//    listenerSocket 为 allowHalfOpen: true，与 channel Duplex 双向 pipe，任一端 close/error 用幂等 cleanupOnce() 关闭另一端。
// 6. 持续消费 supervisor stdout（即使只关心 response 也要把 event 路由给状态机），避免 stdout 背压触发 supervisor 失败关闭。
```

---

## 5. 父死、EOF 与进程组安全保证

- **三重父死/失联监控同时开启**：
  1. macOS `kqueue` fd 注册 `EVFILT_PROC` / `NOTE_EXIT`（`EV_ADD | EV_CLEAR`），`poll` 监听 kqueue fd 可读并 drain 事件；注册时若父进程已退出（`ESRCH`）立即判父死。
  2. 每轮 `poll`（≤50ms 超时）检查 `getppid()` 是否仍等于期望父 PID（reparent 到 1/launchd 即父死）及 `kill(expectedPid, 0)` 是否返回 `ESRCH`。kqueue 能捕捉僵尸未回收阶段的退出，弥补 `kill(pid, 0)` 对僵尸进程返回存活的盲点。
  3. stdin 控制管道 `EOF`（`read` 返回 0）或 stdout 控制管道写失败（`EPIPE` 等，说明 Main 已不读控制管道）立即触发清理退出。
- **父死清理硬门（要求 <5s）**：检测到父死立即对所有受管子进程**并发先发送各自进程组 SIGTERM**（`kill(-pgid, SIGTERM)`，绝不发信号给已被 `waitpid` 回收的 PID），统一有界等待 `sigtermGraceMs`（默认 1000ms，期间非阻塞排空 stderr），再对剩余组发送 `SIGKILL`，`waitpid` 回收全部 leader 子进程，删除自建 ControlPath 与 attempt 目录、`d` socket 与 session 目录，最后以退出码 `0` 退出。SIGKILL 一个僵死进程不需要等待 grace。
- **信号处理**：`SIGTERM`/`SIGINT`/`SIGHUP` 使用无 `SA_RESTART` 的 `sigaction` 处理器写非阻塞自管道，reactor 立即唤醒并走同一套优雅清理（退出码 `0`）。`SIGPIPE` 在 supervisor 忽略（写关闭 socket 返回 `EPIPE` 而非自杀），在子进程 `pre_exec` 恢复为 `SIG_DFL`。信号处理器在 `Supervisor::new` 返回前（spawn 任何子进程之前）就安装完毕。
- **Panic / Drop 兜底**：维护无锁活跃 PGID 注册表；Rust panic hook 和 `Supervisor::drop`（展开析构）都会对尚未清理的已登记子进程组发 `SIGKILL`、`wait` 回收并清理 socket 目录。注意：若 **supervisor 自己被外部 SIGKILL**，进程内任何代码都无法执行——因此 Main 必须监听 supervisor 进程 `exit`，一旦 supervisor 意外退出立即关闭固定 listener 与远程页面（符合 docs/34 §3.1/§5.6 分工）。
- **磁盘清理安全**：只删除经 `lstat` 确认为 socket 的 `m`/`d` 文件，且仅当父目录经 `lstat` 确认为非符号链接、`0700`、属主为当前 euid 时才操作；目录删除一律用非递归 `remove_dir`（非空或含普通文件时拒绝删目录，**绝不使用 `remove_dir_all` 或 `rm -rf` 清理 supervisor 目录**）。

---

## 6. 环境白名单与错误码

### 6.1 子进程环境白名单

- 子进程先 `env_clear()`，仅保留：`PATH`（**固定** `/usr/bin:/bin:/usr/sbin:/sbin`）、以及父进程中存在的 `HOME`、`SSH_AUTH_SOCK`、`LANG`、`LC_ALL`、`LC_CTYPE`、`TMPDIR`、`USER`、`LOGNAME`（值含控制字符则跳过）。Electron 中的模型 Key、`DSH_*`、Token 等一律不继承。Master `stdin` 为 `Stdio::null()`（密码绝不走 stdin）。
- Askpass env（`SSH_ASKPASS=<askpassPath>`、`SSH_ASKPASS_REQUIRE=force`、可选 `DSH_SSH_ASKPASS_CAPABILITY`）**只在 `is_master=true` 且显式 interactive Askpass 时**构造；其他 Master 和所有 `-W` channel 在构造后再次显式 `remove` 这些键（双保险）。
- Master 固定参数含 `-M -N -T -a -x`、`ControlMaster=yes`、`ControlPersist=no`、`-N` 不后台 `-f`、`UpdateHostKeys=no`、`StrictHostKeyChecking=yes`、`GlobalKnownHostsFile=/etc/ssh/ssh_known_hosts`、`CheckHostIP=no`、`ClearAllForwardings=yes`、`Tunnel=no`、`ForwardAgent=no`、`ForwardX11=no`、`PermitLocalCommand=no`、`RemoteCommand=none`、`ServerAliveInterval=15`、`ServerAliveCountMax=3`、`TCPKeepAlive=yes`，顺序与 `openssh-args.ts` 一致。

### 6.2 错误码清单

遵循 `docs/34` §9.1 的稳定码：
`profile_invalid`、`host_key_unknown`、`host_key_changed`、`dns_failed`、`network_unreachable`、`ssh_auth_failed`、`tunnel_start_failed`、`tunnel_lost`、`ssh_channel_failed`、`web_unreachable`、`ssh_channel_limit_exceeded`、`ssh_timeout`、`stale_event_ignored`、`ssh_unknown_failure`。

Supervisor 传输/资源协议专用码（建议 Electron Main 映射到 `SafeErrorCode` 或特定控制动作）：

| Supervisor code | 触发场景 | 建议 Main 处理 / 映射 |
|---|---|---|
| `protocol_error` | JSON 语法错误、未知/缺失/多余字段、未知 `cmd`、超长行、CLI 参数错误 | 视为编程错误/协议失步：拒绝对应请求；若持续出现按 `tunnel_lost`/`tunnel_start_failed` 重启 supervisor |
| `attempt_not_found` | `start_channel` 引用了不存在的 `attemptId` | `tunnel_lost`（检查 Master 是否已退出） |
| `master_not_running` | `start_channel` 时 Master 已死或正在停止 | `tunnel_lost` |
| `master_not_ready` | `start_channel` 时 ControlPath socket 尚未出现或私有目录权限不符 | 连接准备期短暂 `tunnel_start_failed` 重试由 Main 状态机决定（Main 应在 `check` 通过后再开 channel） |
| `channel_not_found` | 预留（当前查询/停止未找到均幂等成功或 `tracked:false`） | 幂等忽略 |
| `channel_already_exists` | `channelId` 或 `channelHandle` 与活跃 channel 冲突 | `profile_invalid`（Main 分配器 bug） |
| `master_already_exists` | 同一 `attemptId` 已有存活 Master 又调 `start_master` | `profile_invalid`（Main 应复用现有或先 `stop`） |
| `channel_bridge_unavailable` | 数据桥未连接/未认证就请求 `start_channel` | `tunnel_start_failed`（检查数据桥握手状态） |
| `shutdown_in_progress` | `shutdown` 中或正在清理退出时收到新命令 | `stale_event_ignored` |

`stderr` 分类规则（保守，不猜测未明确匹配的文案）：
- Master：host key 变更（`host_key_changed`）优先于未知主机（`host_key_unknown`）；DNS（`dns_failed`）；网络不可达（`network_unreachable`）；超时（`ssh_timeout`）；认证失败（`ssh_auth_failed`）；其他非零退出统一 `ssh_unknown_failure`（`code`/`signal` 另带数值）。
- Channel：远端拒绝/转发失败（`connection refused` / `open failed` / `connect failed` / `administratively prohibited`）归类 `web_unreachable`（配合 docs/34 §5.1.1 的 `degraded` 语义，不影响 Master）；其余明确模式同上，兜底 `ssh_channel_failed`。

---

## 7. 代码结构

```text
src/
  main.rs          # CLI 参数解析、umask(077)、panic hook 安装、启动 Supervisor
  lib.rs           # 模块导出
  error.rs         # 稳定错误码常量与 SupervisorError（静态 message）
  sys.rs           # libc 安全封装（fcntl、pipe、信号自管道、进程组信号、PGID 注册表）
  validate.rs      # target/user/port/路径/known_hosts 引号/IPv6 -W/90B ControlPath 校验
  argv.rs          # Master / channel / -O check 固定 argv 与环境白名单（与 openssh-args.ts 对齐）
  protocol.rs      # JSONL 请求解析（严格拒绝未知字段）、参数语义校验、有界 LineFramer
  frames.rs        # 9B 头二进制帧编解码器（增量、严格长度/类型校验）
  bridge.rs        # 数据桥 UDS 连接/HELLO 认证、非阻塞双向搬运、半关闭与水位背压
  classify.rs      # 8 KiB stderr 环与 stderr 模式分类、Master running (pid=N) 解析
  parent_watch.rs  # macOS kqueue EVFILT_PROC/NOTE_EXIT + getppid/ESRCH 检查
  supervisor.rs    # 状态表（masters/channels）、命令处理、poll reactor 与生命周期清理
tests/
  fixtures/fake_ssh.rs  # 纯 std 测试专用假 OpenSSH（rustc 临时编译，绝不进 release 产物）
  supervisor_e2e.rs     # 对真实编译出的 ssh-supervisor 二进制的端到端集成测试
```

---

## 8. 验证状态与未覆盖项（如实边界）

### 已在本机执行通过（macOS x86_64，Darwin 24.6.0，rustc/cargo 1.100.1）

- `npm run test:rust`（位于 `apps/desktop`）：**46 个测试全部通过**（32 个单元测试 + 14 个真实 supervisor 二进制集成测试）。
- `cargo clippy --offline --all-targets -- -D warnings`：零警告通过。
- `cargo fmt --check`：通过。
- `cargo build --release --offline`：通过，产物约 669 KiB。
- 覆盖内容包括：
  - 固定 argv 与 `src/main/ssh/openssh-args.ts` 五种场景（batch/interactive Master、IPv4/IPv6 channel、`-O check`）**逐字节完全一致**（已用 Node 执行 TS 基准生成期望值固化断言），无 `-L`/`-R`/`-D`/`-f`，BatchMode 与 interactive 分离，完整 fallback 参数，`::1` 方括号，known_hosts 引号转义、Askpass 环境只给 interactive Master 且 slave 显式剔除、环境白名单不泄露 `DSH_TOKEN`/API key。
  - 协议错误（坏 JSON、未知字段、未知命令、选项注入 `-oProxyCommand=...`、超长行重同步、错误恢复、幂等 `stop`、防误杀绑定校验 `stale_event_ignored`）。
  - 帧桥握手认证（错误 token/未握手拒绝）、二进制与 64KiB 帧多路复用隔离、半关闭与 EOF/CLOSE 顺序、快速子进程退出末字节不截断、坏帧头断开桥与迟到未知句柄帧忽略、高水位暂停 stdout 读取、4 MiB 大流量暂停读取后背压完整性。
  - 生命周期与资源清理：`stop` 单 channel / 整个 attempt、`shutdown` 返回前已回收全部进程、6 轮建连/断开循环无进程/目录/套接字残留、外部 `SIGTERM` 信号清理、Drop 兜底回收；清理辅助函数防删普通文件与符号链接目录单测。
  - `check` `-O check` 真实 UDS 连接与 PID 归属（正确 PID 通过、错误 PID 判 `tunnel_lost`、hang 住 `-O check` 超时 `ssh_timeout` 并 SIGKILL 回收检查进程）。
  - 远端拒绝单 channel 归类 `web_unreachable` 而 Master 不重启；kill -9 Master 后所有 `-W` 与其进程组孙进程被清理、ControlPath 被删除、对已死 attempt 的 20 次并发 `start_channel` 全部失败且 0 新进程产生。
  - **忽略 SIGTERM 的子进程**确实经历 grace 等待后升级为 `SIGKILL`（验证 `signal=9`）并被 reap。
  - 父死硬门：通过 `__parent_helper` 让 supervisor 的真实父进程被 `SIGKILL`、同时保持 stdin 控制管道写端**不关闭**（只能依赖 kqueue `NOTE_EXIT`/`getppid` 检测），Master、Channel、各自进程组内孙进程、supervisor 本身及 ControlPath/私有目录全部在 **实测约 10ms** 内清理完成（硬门断言 `<5s`）；另有 `--parent-pid` 监控指定 PID 路径测试。

### 明确未完成 / 未在本 crate 内实现（不得宣称 P0 通过）

1. **未运行真实 OpenSSH 连接真实 sshd**：测试中所有 target 均指向假 OpenSSH 脚本/二进制的 `.invalid` 域名；真实 ControlMaster 协商、`-W` direct-tcpip、真实 `ServerAlive` 黑洞超时、Agent/私钥/密码真实认证均未验证。
2. **Askpass helper 本身不在本 crate 内实现**：supervisor 只负责按规则给 Master 传 `SSH_ASKPASS`、`SSH_ASKPASS_REQUIRE=force` 与可选 capability 环境并给 helper 可执行路径；helper 与 Electron 的一次性 capability IPC、密码/口令提示绑定需另由 Main/Askpass helper 实现并验收。
3. **`ssh -G` 配置预检与 ProxyJump/ProxyCommand 拦截未内置在 supervisor**：supervisor 未传 `-F`，因此会按 OpenSSH 默认读取用户 `~/.ssh/config`。docs/34 §5.2 要求连接前由 Main 执行带超时的 `ssh -G <target>`，若 `proxyjump`/`proxycommand` 非空则返回 `ssh_option_unsupported`——**Main 必须在 `start_master` 前做这个预检**（当前 argv 没有 `-o ProxyJump=none`，因为按设计要显式报错而非静默忽略）。
4. **`ssh-keyscan` 首次主机密钥发现与 App known_hosts 写入（docs/34 §5.3）不在本 crate**：supervisor 强制 `StrictHostKeyChecking=yes` 和已知 hosts 参数；未知主机指纹展示、keyscan、用户确认与原子写 known_hosts 由 Main 或后续独立流程完成。
5. **真实 DSH HTTP/WebSocket 探针、并发容量/FD/RSS 基线与性能**：4 MiB 帧桥背压完整性已测，但未测真实多实例 DSH 流式、大文件上传下载与 WS 心跳。
6. **Apple 签名、公证与打包门**：未做 Developer ID 签名、Hardened Runtime、arm64/universal2 构建、公证与打包后 Main 被 `kill -9` 的验收。当前父死测试在未签名的测试构建二进制上运行。
7. **非 macOS 支持**：仅支持 Unix/macOS 语义（kqueue 在非 macOS 编译时退化为 `getppid`/`kill(pid,0)` 轮询兜底，但不构成 Linux/Windows 支持承诺）。

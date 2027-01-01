# `dsh-connect` CLI 使用文档

`dsh-connect` 面向 AI Agent（例如 DeepSeek Harness）和运维人员，通过 **DSH Connect Server 的版本化 REST API** 管理能力。它**不是**数据库客户端，也不是绕过 Server 权限模型的通道。

当前已交付范围（第一阶段 + 第二阶段业务写）：

- 版本化 API client（纯 `rustls`、禁重定向、自定义 CA、超时、URL/HTTP 安全策略）。
- `DSH_CONNECT_TOKEN` 优先、OS keyring 后备的安全凭据链。
- `auth login` / `auth logout` / `auth status` 与 15 组只读管理命令的真实进程闭环。
- **17 个普通业务写命令**（§4.1）：统一 `--yes` 非交互确认（未带 exit `3`、零网络/零 stdin 读取）、`--dry-run` 离线脱敏计划（与 `--yes` 互斥）、稳定 `requestId`（getrandom 生成一次或显式 `--request-id`）与回显、CAS `--revision`（409 → exit `8`）、一次性配对码/邀请码默认不打印与显式 `--print-code`、**绝不自动重试写请求**。
- 稳定的单行 JSON envelope、结构化错误和文档化退出码。

**明确不在范围内 / 永不实现：**

- **个人 `/v1/me/*` 写命令**：留待后续阶段，当前未声明 `/v1/me` 相关命令（未声明的命令由 `clap` 以 usage 错误拒绝，退出码 `2`）。
- **退役 Expert 写与 Admin 代答 interaction 永不实现**：不提供 `experts approve/reject`、`interactions decide/respond` 等命令；Server v1 契约只允许 mobile decision 流程回答 pending interaction。
- 不直连 PostgreSQL、不依赖 `sqlx` 或 `crates/infrastructure`，不读取 `.env` 文件、Server TOML 配置、DSH 目录/会话文件，不执行任何 Shell 或外部子进程。所有远程数据只来自版本化 HTTP API（`/v1/...`）。

---

## 1. 构建与运行

工具链固定在 `server-rs/rust-toolchain.toml`（当前 Rust `1.100.1`）。

```sh
# 在仓库根目录构建 release 二进制（默认 feature，不包含任何测试后端）
make build-cli
# 产物：server-rs/target/release/dsh-connect

# 通过 Make 运行（ARGS 透传 CLI 参数）
make run-cli ARGS="--help"
make run-cli ARGS="--server http://127.0.0.1:8787 overview"

# 或直接 cargo 运行/测试
cd server-rs
cargo build --release --locked -p dsh-connect-cli
cargo run --locked -p dsh-connect-cli -- --help
cargo test -p dsh-connect-cli --locked
```

`make run-cli` 会触发根 `Makefile` 自身的 `.env` `include`/`export` 逻辑（例如把 `.env` 中的 `DSH_CONNECT_URL`、`DSH_CONNECT_TOKEN` 注入子进程环境）。CLI **本身从不打开或解析 `.env` 文件**；它只读取当前进程环境中已存在的指定环境变量。如需完全脱离 shell 或 Make 环境运行，使用 `env -i HOME="$HOME" .../dsh-connect ...` 或在自动化脚本中显式控制环境变量。

### 1.1 可复现 release tar.gz 包与安装校验

```sh
# 在仓库根目录构建 host target 的可复现 release 包（默认 feature、--locked、不含 test-support）
make package-cli
# 等价 host 别名：
make package-cli-host

# 可选参数（环境变量或 make 变量）：
#   CLI_TARGET             目标 triple（默认 rustc -vV 的 host）
#   CLI_PACKAGE_DIR        输出目录（默认 <仓库根>/.tmp/cli-package，或 bin/ 等已忽略路径）
#   CLI_EXPECTED_VERSION   非空时必须等于 Cargo package dsh-connect-cli 版本，否则失败
```

- **本地产物路径**：`.tmp/cli-package/dsh-connect-<version>-<target>.tar.gz` 与同目录的外层 `SHA256SUMS`（覆盖该目录下已有的全部 `dsh-connect-*.tar.gz`）。当前 Cargo package 版本来自 `server-rs/Cargo.toml` `[workspace.package] version`（`dsh-connect-cli` 为 `version.workspace = true`，当前 `0.4.2-dev.1`）。Cargo 二进制在已忽略的 `server-rs/target/<target>/release/`，默认输出在已忽略的 `.tmp/` 下，不污染源码目录。
- **压缩包内文件**：根目录固定为 `dsh-connect-<version>-<target>/`，其中恰好包含 6 个文件（无子目录）：
  - `dsh-connect`（权限 `0755`）
  - `LICENSE`、`NOTICE`、`TRADEMARK.md`（均来自仓库根目录）与 `CLI.md`（来自 `server-rs/CLI.md`，权限 `0644`）
  - `SHA256SUMS`（覆盖上述前 5 个文件，按文件名排序，可用 `sha256sum -c` 或 `shasum -a 256 -c` 校验）
- **可复现性**：打包脚本 `scripts/ci/package-cli.sh` 按固定排序显式传入 6 个文件（`--no-recursion`，不扫描目录），使用 `ustar` 格式、`mtime=0`（`TZ=UTC touch -t 197001010000.00`）、`uid/gid=0`、空 `uname/gname`、macOS 上去除 xattrs/AppleDouble（`--no-mac-metadata --no-xattrs`、`COPYFILE_DISABLE=1`）以及 `gzip -n -9`（无压缩头时间戳/文件名）。同一源码、同一 target 目录与工具链下重复打包得到字节一致的 `.tar.gz`（本机已实测对比）；不同机器或工具链之间不承诺 bit-identical。
- **每次打包内建 smoke 与 SHA 校验**：脚本先把归档解压到独立临时目录，检查恰好 6 个预期文件并在包内执行 `SHA256SUMS` 校验，再以 `env -i`（仅保留隔离 `HOME`、`TMPDIR`、`PATH`）执行该归档内二进制 `./dsh-connect --version` 与 `--help`，断言 `--version` 精确等于 `dsh-connect <version>`，最后写出并校验外层 `SHA256SUMS`。`CLI_SKIP_SMOKE=1` 仅供交叉架构无法执行二进制时跳过进程执行（仍校验归档、内/外层 SHA256，并用 `lipo -archs` 核对目标架构）；默认 `0`，host 打包必定真实执行 smoke。

本地或从 GitHub Release 下载后的安装与校验步骤：

```sh
# 本地包（macOS 用 shasum；Linux 换成 sha256sum）
cd .tmp/cli-package
shasum -a 256 -c SHA256SUMS

version=0.4.2-dev.1
target=x86_64-apple-darwin   # 按本机架构改为 aarch64-apple-darwin 等已分发 target
tar -xzf "dsh-connect-${version}-${target}.tar.gz"
cd "dsh-connect-${version}-${target}"
shasum -a 256 -c SHA256SUMS   # 复核包内二进制与文档哈希

mkdir -p "$HOME/.local/bin"
install -m 0755 dsh-connect "$HOME/.local/bin/dsh-connect"
"$HOME/.local/bin/dsh-connect" --version
"$HOME/.local/bin/dsh-connect" --help
```

从 GitHub Release 下载时，先下载对应 `dsh-connect-<version>-<target>.tar.gz` 和 Release 顶层统一 `SHA256SUMS`（覆盖全部 3 个平台 `.tar.gz`），在同一目录执行 `shasum -a 256 -c SHA256SUMS`（Linux 为 `sha256sum -c SHA256SUMS`）后再解压并做上述包内二次校验。注意：

- 当前二进制未做 Apple 代码签名/公证；SHA256 校验只能证明内容未被篡改，不能替代来源信任。
- `make package-cli` 虽经根 `Makefile` 加载 `.env` 到 make 环境，但脚本 smoke 使用 `env -i` 清空环境运行二进制；安装后直接运行二进制只读取进程环境变量，不读 `.env`。

### 1.2 CI 发布工作流与真实验证边界

工作流：`.github/workflows/release-cli.yml`（`Release CLI`）。所有第三方 Actions 均固定到完整 40 位 commit SHA。

- **触发与门禁**：tag push 过滤 `cli-v*`（tag 必须为 `cli-v<严格 SemVer>`，如 `cli-v0.4.2-dev.1`、`cli-v0.4.2-rc.1`）和手动 `workflow_dispatch` dry-run（输入 `version`，如 `0.4.2-dev.1`）。复用 `scripts/ci/release-version.sh cli` 解析并输出 `version`/`stable`/`tag`，用 `cargo metadata --locked --no-deps` 校验版本与 `dsh-connect-cli` Cargo package 版本一致，并用 `scripts/ci/verify-ci-gate.sh` 要求当前 commit 最近一次 `CI Gate` check run 为 `completed`/`success`。
- **构建矩阵**（`fail-fast: false`）：
  - `macos-arm64`：`macos-15`（Apple Silicon arm64）原生构建 `aarch64-apple-darwin`，原生执行 `--version`/`--help` smoke。
  - `macos-x64`：`macos-15`（arm64）交叉编译 `x86_64-apple-darwin`。不用原生 Intel 标签的原因：`macos-13` 已于 2025-12 被 GitHub 退役，而当前原生 Intel 标签 `macos-15-intel` 尚未被仓库 CI 固定的 `actionlint@v1.7.7` 收录（直接写会报 `label "macos-15-intel" is unknown`）。该矩阵项在 runner 的 Rosetta 2 可用时执行 `--version`/`--help` smoke，否则跳过执行并用 `lipo -archs` 验证 `x86_64`，不宣称已运行。
  - `linux-x64`：`ubuntu-24.04` 原生构建 `x86_64-unknown-linux-gnu`，原生执行 smoke；`publish` 在 `ubuntu-24.04` 下载后还会再次对 Linux 二进制执行 smoke。
  - 矩阵上传 workflow artifacts `cli-<label>`（含对应 `.tar.gz` 与该目录 `SHA256SUMS`，保留 14 天）。不包含 Linux arm64、Windows 或 musl 产物。
- **publish 语义（对齐 `release-server.yml`）**：仅 `github.event_name == 'push'`（即 tag push）运行，经 `release` Environment 人工审批，job 权限 `contents: write`，使用 `${{ github.token }}`（作为 `GH_TOKEN`），无需额外 PAT Secret。下载全部矩阵 artifact 后逐个验外层 SHA、确认 3 个目标压缩包齐全、逐个验包内 SHA、在 ubuntu 上 smoke Linux 二进制并生成统一 `SHA256SUMS` 作为 Release 附件。稳定版本（`stable=true`）先查询已有非草稿、非预发布 `cli-v` 稳定版本（不受 `server-v`/`connector-v` 或 prerelease tag 干扰）并用 `scripts/ci/require-newer-version.mjs` 阻止 SemVer 回退或同版本覆盖，再以 `--latest` 创建标题为 `CLI <version>`、`--generate-notes` 的 Release；预发布版本传 `--prerelease --latest=false`（对齐 `release-server.yml` 的 prerelease/latest 处理）。工作流串行（`concurrency: release-cli`，`cancel-in-progress: false`）。
- **dry-run 行为**：手动触发只执行 `verify` 和三平台 `build`（上传 workflow artifacts 供检查），`publish` 因 `if` 条件跳过，不创建 GitHub Release、不推送 tag、不访问生产 Server。

**真实执行状态（截至本次切片，不夸大验证范围）**：

- 已在本机真实执行：本机环境为 `Darwin x86_64`（rustc host `x86_64-apple-darwin`，Rust `1.100.1`），执行了 `make package-cli` 与 `make package-cli-host`，完成上述归档构建、`--version`（`dsh-connect 0.4.0`）与 `--help` smoke、内外层 `SHA256SUMS` 校验、两次构建归档 SHA256 一致性对比、`CLI_EXPECTED_VERSION` 不一致失败用例、`bash -n`（脚本与 `release-cli.yml` 全部 `run` 块）、YAML 解析与 `actionlint` v1.7.7 全量检查。`shellcheck` 本机未安装，未单独运行。
- **未执行**：GitHub Actions 上 `release-cli.yml` 的任何 job（含 dry-run）；`macos-arm64`、CI 上的 `macos-x64`（含 Rosetta 分支）与 `linux-x64` 矩阵在各自 runner 上的真实构建或运行（本机只实测了 `x86_64-apple-darwin`，未用 Docker/musl，也未在 Linux 或 arm64 机器运行）；`release` Environment 审批、稳定版防回退的真实 GitHub API 查询、任何 tag 推送或 GitHub Release 创建。

---

## 2. 全局参数与环境变量

全局 flag 均可放在子命令之前或之后（`clap` `global = true`）。

| 参数 / 环境变量 | 默认值 | 说明 |
|---|---|---|
| `--server <URL>` | 环境变量 `DSH_CONNECT_URL` | Server 基础 URL。**flag > env，无默认生产地址**；两者都缺失时退出码 `2`（`code=missing_server_url`，envelope `serverUrl: null`）。 |
| `--account <NAME>` | `default` | OS keyring 账户维度名（详见 §3 keyring 键格式）。要求 1..=128 字节、无首尾空白、无控制字符、不含 `\|`。 |
| `--timeout-ms <MS>` | `30000` | 单次 HTTP 请求总超时（毫秒），范围 `1..=600000`。连接超时上限为 `min(timeout, 10s)`。 |
| `--ca-cert <PEM_FILE>` | 无 | 追加信任的 PEM CA 证书 bundle 路径（可含多张 PEM 证书）。只追加信任根，**绝不关闭证书链或主机名校验**。文件不可读或不含合法 PEM 证书时退出码 `14`。 |
| `--allow-insecure-http` | 关闭 | 显式允许非 loopback 主机的明文 `http://`。loopback（`127.0.0.0/8`、`::1`（含 IPv4-mapped）、`localhost`）的 HTTP 无需此 flag。 |
| `--output <json\|text>` | `json` | 成功输出格式：`json` 为稳定单行 JSON envelope；`text` 为人类可读摘要。失败始终输出 stderr 单行 JSON envelope，不受此参数影响。 |
| `--yes`（写子命令专用） | 关闭 | 非交互确认执行写操作。**只有显式带 `--yes` 才会发送写 HTTP 请求**；未带 `--yes`（也未带 `--dry-run`）时退出码 `3`（`kind="confirmation"`, `code="confirmation_required"`），**零网络请求、零 stdin 读取、零 keyring 读取**。与 `--dry-run` 互斥。 |
| `--dry-run`（写子命令专用） | 关闭 | 离线脱敏计划：输出 `data = {dryRun:true, method, path, query, body, requestId}`（`body` 中任何 `password` 字段恒为 `"<redacted>"`），**零网络请求、零 stdin 读取、零 keyring 读取**，不要求本地有凭据。与 `--yes` 互斥（同传由 clap 拒绝 → exit `2` usage）。 |
| `--request-id <ID>`（写子命令专用） | `getrandom` 生成一次 | 显式指定稳定 `requestId` 用于幂等重试关联（非空、≤128 字节、无 NUL/CR/LF）。缺省时用 `getrandom` 生成 32 随机字节 base64url（`req_<43 chars>`），每次进程调用只生成一次。 |

凭据相关环境变量（**只读进程环境，不读 `.env` 文件**）：

| 环境变量 | 用途 |
|---|---|
| `DSH_CONNECT_TOKEN` | Bearer token（Admin session `adm_...` 或 bootstrap token）。非空（trim 后）时**优先级最高，完全不访问 OS keyring**。 |
| `DSH_CONNECT_PASSWORD` | `auth login` 未传 `--password-stdin` 时的密码来源。显式 `--password-stdin` 优先级更高。 |

**禁止的明文 flag：**

- 不支持也不接受 `--token` 或 `--token=...`：由 `clap` `try_parse_from` 拒绝，退出码 `2`，`error.code = "plaintext_token_forbidden"`，stderr 输出单行 JSON，**绝不回显传入的 token 字符串**。
- 不支持也不接受 `--password` 明文 flag：同样由 `clap` 以 usage 错误拒绝（退出码 `2`），stderr JSON 不回显参数值。密码只经 `--password-stdin` 或 `DSH_CONNECT_PASSWORD` 提供，避免进入 shell history 与进程列表。

---

## 3. 凭据解析与 OS keyring

### 3.1 凭据查找优先级

除 `auth login` 外的所有命令：

1. 若进程环境 `DSH_CONNECT_TOKEN` trim 后非空：直接使用该 token，`credentialSource = "env"`，**零 keyring 访问**。若 token 含空白或控制字符（不能安全放入 `Authorization` header），失败关闭退出码 `4`（`invalid_credential`），不发出网络请求、不回显 token。
2. 否则查询 OS keyring；命中时 `credentialSource = "keyring"`。
3. keyring 无该条目（`NoEntry`）时视为无本地凭据：只读命令和 `auth status` 返回退出码 `4`（`missing_credential`），**零网络请求**。OS keyring 后端本身故障（如 Locked、Secret Service 不可用、超时）返回退出码 `14`（`credential_store_read_failed`），**不**误报为 `4`。

Bearer token 只通过 `Authorization: Bearer <token>` header 发送（header 标记 `sensitive`），绝不放进 URL query、Cookie 或请求体。`auth login` 调用公开登录接口时不发送任何 `Authorization` header。

### 3.2 OS keyring 实现与键格式

使用 `keyring` `4.2` 的 `v1` store：

- macOS：Keychain Services（`security-framework`）。
- Windows：Windows Credential Manager（`windows-sys`）。
- Linux / Unix：Secret Service over D-Bus（`zbus-secret-service-keyring-store` + `secret-service` `crypto-rust`，使用纯 Rust `zbus` 与 RustCrypto AES/CBC/HKDF/SHA2）。

整条 CLI 依赖树（含 musl target tree）**不包含** `openssl`/`openssl-sys`、`native-tls`、`aws-lc`/`aws-lc-sys`、C `libdbus`（`dbus` crate）或 `sqlx` 等任何 SQL 数据库驱动。

Keyring 键格式固定为：

- `service`：`lxyapp.dsh-connect`
- `username`：`<canonical-origin>|<account>`，其中 `<canonical-origin>` 是规范化后的 tuple origin `scheme://host[:port]`（默认端口省略，例如 `http://127.0.0.1:8787` 或 `https://connect.example.com`），`<account>` 为 `--account` 值（默认 `default`）。

因此不同 `--server` origin、不同 `--account` 的 token 互相隔离。CLI 永远只写 OS keyring，**不存在明文 token 文件回退**。

### 3.3 `auth login` 与 `auth logout` 详细语义

#### `auth login --email <EMAIL> [--password-stdin] [--print-token]`

- `--email` 必填（trim 后非空、`<=254` 字节、无 NUL/CR/LF）。
- 密码来源：`--password-stdin`（读取 stdin 全部内容并仅去掉末尾一个 `\n` 及可选 `\r`，上限 64 KiB，须为 UTF-8）优先；未给 `--password-stdin` 时取 `DSH_CONNECT_PASSWORD`。
- 缺少密码或密码为空：退出码 `4`（`missing_password`），零网络请求。
- 请求：`POST /v1/admin/auth/login`，严格 JSON `{"email":"...","password":"..."}`，无 `Authorization` header。
- 成功响应校验：必须是合法 JSON 且含 `adm_` 前缀的安全 token、非空 `expiresAt` 和 `user` 对象；否则视为协议违约退出码 `15`（`invalid_login_response`），**不写入 keyring**，错误信息不回显原始 body 或 token。
- **默认模式（不加 `--print-token`）**：将 `adm_` token 写入 OS keyring（service/username 见上），stdout 输出单行成功 envelope，`data` 形如：
  ```json
  {"account":"default","credentialSource":"keyring","credentialStored":true,"expiresAt":"2027-01-01T00:00:00Z","tokenPrinted":false,"user":{"id":"usr_...","role":"owner"}}
  ```
  `data` **不含 `token` 字段**，CLI 在写出前还会校验序列化结果中不包含刚签发的 token 字符串；stdout/stderr 均不会打印 token 或密码。
  若 keyring 写入失败：返回退出码 `14`（`credential_store_write_failed`），stdout 为空，错误信息不含 token，`hint` 提示可重试或改用 `--print-token`。
- **显式 `--print-token` 模式**：**完全不访问（不写也不读）OS keyring**，stdout 成功 envelope 的 `data` 含明文 token（仅此模式）：
  ```json
  {"account":"default","credentialStored":false,"expiresAt":"2027-01-01T00:00:00Z","token":"adm_...","tokenPrinted":true,"user":{"id":"usr_...","role":"owner"}}
  ```
  调用方应通过管道直接消费，避免把含 `data.token` 的 JSON 写入持久日志。

#### `auth logout`

1. 先按 `DSH_CONNECT_TOKEN` > keyring 解析现有 token（用于服务端吊销），随后**无条件**尝试删除本地 keyring 中 `<canonical-origin>|<account>` 对应条目（幂等；条目不存在视为清理成功）。
2. **只有以下情况返回成功（exit `0`，`ok:true`，stdout 单行 JSON，stderr 空）：**
   - 服务端返回 `204`：`data` 含 `{"localCleared":true,"clearedLocalCredential":true,"serverRevoked":true,"serverStatus":204,"hadCredential":true,"credentialSource":"keyring"|"env","account":"..."}`。
   - 服务端返回 `401`（token 已失效，视为可接受）：`serverRevoked:false, serverStatus:401`，其余字段同上，`clearedLocalCredential:true`。
   - 本地原本无任何凭据：跳过服务端请求（零请求），本地删除成功后返回 `ok:true`，`serverRevoked:false, serverStatus:null, hadCredential:false`。
3. **服务端其它非 2xx/非 401 状态（如 `500`）或网络/TLS/重定向/超时失败：**
   - 本地 keyring 已清理的，仍按**真实服务端或传输错误**返回**非零退出码**（例如 `500` → `12`、`internal_error`；网络失败 → `13`；超时 → `11`），**stdout 严格为空**，stderr 为单行错误 JSON。
   - 此时 **`error.details` 必须包含 `"clearedLocalCredential": true`**（同时保留服务端脱敏后的 `details` 字段），明确告知本地凭据已清、远端会话未被确认吊销。绝不因本地成功而掩盖远端失败。
4. **本地 keyring 清理失败**（无论服务端是否返回 `204`）：
   - 退出码 `14`（`credential_store_delete_failed`），`kind="local"`，`stdout` 为空，`error.details.clearedLocalCredential` 为 `false`（本地凭据可能仍存在，失败关闭）。

#### `auth status`

- 无本地凭据：退出码 `4`（`missing_credential`），零请求。
- 有凭据：调用 `GET /v1/admin/auth/me` 向服务端验证并读取当前身份。成功 `data` 为 `{"user":{...},"credentialSource":"env"|"keyring","account":"..."}`，不含 token。token 失效返回 `401` → 退出码 `5`。

---

## 4. 命令清单、端点与角色/bootstrap 边界

`data` 字段对只读端点为对应版本化 API 响应 JSON 的**原样透传**（不二次包装、不裁剪未知字段）；普通只读请求收到 `204` 时返回 `data: null`。所有查询参数均经 form-urlencoded 编码，路径参数经 path-segment percent-encoding 编码（UTF-8、空格、`/`、`?`、`#` 等正确转义）。

| 命令 | 方法 | 版本化端点 | 允许凭据 / 角色边界 | 参数与说明 |
|---|---|---|---|---|
| `auth login` | `POST` | `/v1/admin/auth/login` | 公开（不发送 Bearer） | `--email` 必填；密码 `--password-stdin` 或 `DSH_CONNECT_PASSWORD`；`--print-token` |
| `auth logout` | `POST` | `/v1/admin/auth/logout` | Admin session `adm_` token 或 bootstrap bearer（无 body） | 本地 keyring 总是尝试清理；仅 `204`/`401`（或本地无凭据且本地清理成功）退出 `0` |
| `auth status` | `GET` | `/v1/admin/auth/me` | 任意 active Admin 角色（`owner`/`admin`/`auditor`/`member`）或 bootstrap（synthetic owner） | 返回 `user` + `credentialSource` + `account` |
| `overview` | `GET` | `/v1/admin/overview` | `owner`/`admin`/`auditor` 或 bootstrap（`member` → 403 / exit 6） | `--tz <IANA>` → query `tz`（非法 IANA 由 Server 返回 `400` → exit 12） |
| `users list` | `GET` | `/v1/admin/users` | `owner`/`admin`/`auditor` 或 bootstrap | 无密码或 hash 返回 |
| `users access-preview` | `GET` | `/v1/admin/users/{userId}/access-preview` | `owner`/`admin`/`auditor` 或 bootstrap | `{userId}` 由位置参数 `USER_ID` 或 `--user-id` 提供（两者同给必须一致）；`{userId}` 路径编码 |
| `devices list` | `GET` | `/v1/admin/devices` | `owner`/`admin`/`auditor` 或 bootstrap | 固定管理面端点（**不是** bootstrap-only 的 `/v1/devices`）；`hasToken` 仅为布尔值 |
| `mobile-devices list` | `GET` | `/v1/admin/mobile-devices` | `owner`/`admin`/`auditor` 或 bootstrap | 手机登录设备摘要 |
| `sessions list` | `GET` | `/v1/admin/sessions` | `owner`/`admin`/`auditor` 或 bootstrap | 聚合全部可用桌面的 display-safe 会话元数据与 `warnings`；`--device`（别名 `--device-id`）/`--workspace`（别名 `--workspace-id`）**只做本地精确事后过滤**，绝不作为 query 发送（`--device` 同时本地收窄 `warnings`） |
| `sessions page` | `GET` | `/v1/sessions/{sessionId}/page` | **仅 bootstrap token**（Server 契约 `requireAdmin` / bootstrap-only） | `--device`（别名 `--device-id`）必填；`{sessionId}` 用位置参数 `SESSION_ID` 或 `--session-id`；可选 `--cursor`（≤4096 字节）、`--limit`（1..=200，缺省由服务端取 50）、`--command-timeout-ms`（1..=120000 → query `timeoutMs`）。用 Admin session token 调用会被服务端 `401` 拒绝 → exit `5`（`auth`） |
| `interactions list` | `GET` | `/v1/admin/interactions` | `owner`/`admin`/`auditor` 或 bootstrap | 只读 pending 审批/提问详情，CLI 不提供 Admin 代答接口 |
| `policies list` | `GET` | `/v1/admin/policies` | `owner`/`admin`/`auditor` 或 bootstrap | 访问策略列表与 `revision` |
| `approval-policy get` | `GET` | `/v1/admin/approval-policy` | `owner`/`admin`/`auditor` 或 bootstrap | 远程审批策略与 `revision` |
| `pairing-codes list` | `GET` | `/v1/admin/pairing-codes` | `owner`/`admin`/`auditor` 或 bootstrap | 最近生命周期记录，**不含明文配对码或 hash** |
| `invitations list` | `GET` | `/v1/admin/invitations` | `owner`/`admin`/`auditor` 或 bootstrap | 邀请生命周期元数据，**不含明文邀请码或 hash** |
| `audit list` | `GET` | `/v1/admin/audit` | `owner`/`admin`/`auditor` 或 bootstrap | `--actor`、`--action`、`--device-id`（别名 `--device`）、`--result`、`--from`、`--to`、`--limit`（1..=500）、`--offset`（≥0）；空字符串参数省略不发送 |
| `settings get` | `GET` | `/v1/admin/settings` | **仅 `owner`/`admin` 或 bootstrap**（`auditor`/`member` → 403 / exit 6） | 运行时 TTL/附件设置与 DB 连通状态 |

说明：`mobile-devices list` 在 `admin_mobile_device_router` 中使用 `authenticate_read`（owner/admin/auditor），`settings get` 仅允许 owner/admin。所有角色/bootstrap 强制均由 Server 执行，CLI 只做参数与本地凭据准入，绝不把权限检查留给客户端自觉。

### 4.1 普通业务写命令（第二阶段）

所有下表写命令共享统一准入顺序（先 `--dry-run` / 确认门，再本地校验与 stdin/keyring/网络）：

1. `--dry-run` → 离线脱敏计划（`data.body` 无 body 时为 `null`，`password` 恒脱敏为 `"<redacted>"`），零请求、零 stdin。
2. 未带 `--yes` → 退出码 `3`（`confirmation_required`），错误 `requestId` 回显，零请求、零 stdin、零 keyring。
3. `--yes` → 纯本地参数校验（非法 ID/枚举/revision/必填项缺失 → exit `2` 零请求；`users create` 缺密码 → exit `4` 零请求）→ 读取密码（仅 `--password-stdin` 时读 stdin）→ 解析凭据（`DSH_CONNECT_TOKEN` > keyring，无凭据 exit `4` 零请求）→ **发送恰好一次 HTTP 请求（绝不自动重试）**。

`requestId` 幂等与回显规则：

- `sessions create` / `sessions prompt` / `sessions cancel` 使用 **bootstrap API** `/v1/sessions*`（严格 `deny_unknown_fields` DTO：`sessionId` 只在路径，prompt/cancel body **不含** `sessionId`；其它非 session 写端点 body **绝不**加 `requestId`）。`requestId` 放进 session 写 JSON body；超时（`request_timeout`、`command_timeout`、HTTP `504`）与 `outcome_unknown` 退出码 `11`（`timeout`），`device_offline` 或 `details.submitted == false` 可证未提交退出码 `10`。
- 显式相同 `--request-id` + 相同输入的重试由调用方发起，CLI 不自动重发；由 Server 持久幂等回放。超时、协议错误、409 冲突或网络失败均不生成第二个请求。
- **回显位置**：session 写成功 `data` 对象中总含有效 `requestId`（`data.requestId`）；所有普通写失败的 `error.requestId` 与 `error.details.requestId` 均回显该稳定 `requestId`（同时保留 Server 脱敏 `details` 字段与 `retryAfterSeconds` 等）。非 session 写成功 `data` 为服务端 JSON 原样透传；任何写收到 `204` 时 `data` 恒为 `null`。

| 写命令 | 方法 | 版本化端点 | 请求体 / 查询参数 | 角色/bootstrap 边界与成功 `data` |
|---|---|---|---|---|
| `sessions create` | `POST` | `/v1/sessions` | body `{requestId, deviceId, workspaceId, timeoutMs?}`：`--device`（别名 `--device-id`）、`--workspace`（别名 `--workspace-id`）必填；`--command-timeout-ms`（1..=120000）可选 | **bootstrap token only**（Admin token 401→exit `5`）。`data` 含 `sessionId` 等结果与 `requestId` |
| `sessions prompt` | `POST` | `/v1/sessions/{sessionId}/prompt` | body `{requestId, deviceId, mode, content, clientTimeZone?, timeoutMs?}`：sessionId（位置参数或 `--session-id`）、`--device`、`--mode queue\|steer`、一个或多个非空 `--text`（别名 `--content`，拼成 `[{"type":"text","text":...}]`）必填；`--client-time-zone`、`--command-timeout-ms` 可选 | bootstrap token only。`data` 为结果对象并含 `requestId` |
| `sessions cancel` | `POST` | `/v1/sessions/{sessionId}/cancel` | body `{requestId, deviceId, timeoutMs?}`：sessionId、`--device` 必填，`--command-timeout-ms` 可选 | bootstrap token only。`data` 含 `requestId`（若返回 `204` 则 `data:null`） |
| `users create` | `POST` | `/v1/admin/users` | body `{email, displayName, password, role?}`：`--email`、`--display-name`（别名 `--name`）必填，`--role`（`owner/admin/member/auditor`）可选（缺省由 Server 取 `member`）；密码 `--password-stdin` > `DSH_CONNECT_PASSWORD`（必须非空） | owner/admin（创建 owner 仅 owner）。`201` user JSON；密码永不打印，若响应意外含明文密码触发泄漏防护拒写 stdout |
| `users update` | `PATCH` | `/v1/admin/users/{userId}` | body 仅含提供字段：`displayName`/`role`/`status(active\|disabled)`；密码仅在 `--password-stdin` 或 `DSH_CONNECT_PASSWORD` 提供时含 `password`；全未提供时 body 为 `{}`（Server 合法 no-op） | owner/admin（角色/状态修改按 Server owner 规则）。`200` user JSON |
| `users delete` | `DELETE` | `/v1/admin/users/{userId}` | 无 body | **仅 owner**（其余角色 403→exit `6`）。`204` → `data: null` |
| `devices rename` | `PATCH` | `/v1/admin/devices/{deviceId}` | body `{"deviceName": name}`：`deviceId`（位置参数或 `--device-id`）与 `--device-name`（别名 `--name`）必填 | owner/admin。`200` 设备 JSON |
| `devices revoke` | `POST` | `/v1/admin/devices/{deviceId}/revoke` | 无 body | owner/admin。`200` `{"status":"revoked"}` |
| `devices delete` | `DELETE` | `/v1/admin/devices/{deviceId}` | 无 body | owner/admin。`204` → `data: null` |
| `mobile-devices revoke` | `POST` | `/v1/admin/mobile-devices/{mobileDeviceId}/revoke` | 无 body：ID 用位置参数或 `--mobile-device-id` | owner/admin。`200` `{"status":"revoked"}` |
| `policies create` | `POST` | `/v1/admin/policies` | body `{name, description?, enabled?, memberIds?, rules?}`：`--name` 必填，`--description`、`--enabled [<bool>]`（裸 `--enabled` 为 `true`）、可重复 `--member-id`（非空时写入 `memberIds`）、`--rules '<JSON array>'`（本地校验为 JSON 对象数组） | owner/admin。`201` 策略 JSON（含 `revision`） |
| `policies update` | `PATCH` | `/v1/admin/policies/{policyId}` | body `{revision, name?, description?, enabled?, memberIds?, rules?}`：**`--revision` 必填且 ≥1**（`policyId` 位置参数或 `--policy-id`），其余字段可选，只包含提供的字段 | owner/admin。`200` 策略 JSON；`409` → exit `8` |
| `policies delete` | `DELETE` | `/v1/admin/policies/{policyId}` | **`revision` 放 query**（`--revision` 必填 ≥1），**无 body** | owner/admin。`204` → `data: null`；`409` → exit `8` |
| `approval-policy update` | `PATCH` | `/v1/admin/approval-policy` | body `{revision, remoteEnabled?, ttlSeconds?}`：**`--revision` 必填 ≥1**，至少一个 `--remote-enabled [<bool>]` 或 `--ttl-seconds`（30..=86400） | owner/admin。`200` 策略 JSON；`409` → exit `8` |
| `pairing-codes create` | `POST` | `/v1/admin/pairing-codes` | 无 body；`--print-code` 可选 | owner/admin。`201`；**默认删除 `code`/`codeHash` 并输出 `codePrinted:false`**，同时用序列化硬包含检查拒绝任何含明文码的 `data` 写出；显式 `--print-code` 才在 `data.code` 输出明文并设 `codePrinted:true`。明文码绝不进 stderr |
| `invitations create` | `POST` | `/v1/admin/invitations` | **body 至少 `{}`**（无选项时就是 `{}`）；`--expires-in-hours`（1..=720）→ `expiresInHours`，`--note`（别名 `--internal-note`）→ `internalNote`；`--print-code` 可选 | owner/admin。`201`；默认 `data` 为 `{invitation: ..., codePrinted: false}`（无明文码并受硬包含检查保护），显式 `--print-code` 才含 `data.code` 且 `codePrinted:true`。明文码绝不进 stderr |
| `invitations revoke` | `POST` | `/v1/admin/invitations/{invitationId}/revoke` | **无 body**（`invitationId` 位置参数或 `--invitation-id`） | owner/admin。`200` invitation 投影（不含明文码） |

所有 ID 路径参数位置参数与 `--xxx-id` 同时给出时必须相等（否则 exit `2` usage，零请求）。

---

## 5. JSON Envelope 与输出纪律

### 5.1 成功 envelope（stdout，单行，stderr 为空）

默认 `--output json` 下，成功时 **stdout 恰好一行 JSON**（以 `\n` 结尾，字符串内部换行转义为 `\n`），**stderr 为空**：

```json
{"command":"users.list","data":{"users":[{"id":"usr_1","email":"owner@example.com","role":"owner"}]},"ok":true,"schemaVersion":1,"serverUrl":"http://127.0.0.1:8787"}
```

字段（固定 5 个顶层键）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `schemaVersion` | number | 恒为 `1`（CLI envelope 版本，区别于协议 body 内的 `v`） |
| `ok` | boolean | 恒为 `true` |
| `command` | string | 稳定点分命令名：认证与只读（`auth.status`、`auth.login`、`auth.logout`、`overview`、`users.list`、`users.access-preview`、`devices.list`、`mobile-devices.list`、`sessions.list`、`sessions.page`、`interactions.list`、`policies.list`、`approval-policy.get`、`pairing-codes.list`、`invitations.list`、`audit.list`、`settings.get`）以及写命令（`sessions.create`、`sessions.prompt`、`sessions.cancel`、`users.create`、`users.update`、`users.delete`、`devices.rename`、`devices.revoke`、`devices.delete`、`mobile-devices.revoke`、`policies.create`、`policies.update`、`policies.delete`、`approval-policy.update`、`pairing-codes.create`、`invitations.create`、`invitations.revoke`） |
| `serverUrl` | string | 已验证的规范化基础 URL（无尾斜杠、无 userinfo/query/fragment）；命令进入执行后失败 envelope 同样使用该规范化字符串 |
| `data` | any | 命令结果 JSON（见上节）；`204` 时为 `null` |

`--output text` 仅在成功时输出人类可读文本（首行 `<command> ok (<serverUrl>)` + 缩进 `data` JSON），不作为 Agent 解析契约；Agent 应始终使用默认 `json` 并按 `schemaVersion == 1 && ok == true` 解析。

### 5.2 失败 envelope（stderr，单行，stdout 为空）

任何业务/网络/凭据/协议/clap 参数失败时，**stdout 严格为空**，**stderr 恰好一行 JSON**（以 `\n` 结尾）：

```json
{"command":"users.list","error":{"code":"forbidden","details":null,"httpStatus":403,"kind":"forbidden","message":"role member cannot perform this action","retryable":false,"hint":"the current credential role cannot call this endpoint"},"ok":false,"schemaVersion":1,"serverUrl":"http://127.0.0.1:8787"}
```

顶层固定为 `{schemaVersion: 1, ok: false, command, serverUrl, error}`（`command` 为已知命令的点分名；clap 解析失败且无法归属已知命令时为 `"unknown"`，绝不填入原始未知参数值；clap 解析阶段或 Server URL 解析前失败时 `serverUrl` 为 `null`）。

`error` 字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `kind` | string | 稳定类别（与退出码一一对应，见 §6）：`usage`、`confirmation`、`credential`、`auth`、`forbidden`、`notfound`、`conflict`、`rate`、`unavailable`、`timeout`、`api`、`transport`、`local`、`protocol` |
| `code` | string | Server v1 `error.code`（如 `unauthorized`、`forbidden`、`not_found`、`conflict`、`rate_limited`、`device_offline`、`command_timeout` 等），或本地稳定 code（如 `plaintext_token_forbidden`、`missing_credential`、`redirect_rejected`、`request_timeout`、`invalid_response_json`）；无 v1 envelope 的非 2xx 按状态回退（如 `http_502`） |
| `message` | string | 错误描述（已脱敏；不回显原始响应 body 或 CLI 参数值） |
| `retryable` | boolean | 优先取 Server `error.retryable`；本地/传输错误按语义给出（超时、连接失败为 `true`；usage、权限、TLS 证书失败为 `false`） |
| `httpStatus` | number \| null | HTTP 状态码；未收到 HTTP 响应或本地失败为 `null` |
| `details` | any | Server `error.details`（已脱敏，无则 `null`）；`429` 时若响应带数字 `Retry-After` header 且 `details` 未含 `retryAfterSeconds`，补充该字段；`auth logout` 远端失败时含 `clearedLocalCredential: true` |
| `requestId` | string（可选） | 响应 header `X-Request-Id`（合法时） |
| `hint` | string（可选） | 面向 Agent 的安全处理提示（不含秘密） |

`--help` / `-h` / `--version` / `-V` 及 `dsh-connect help`：输出正常人类可读文本到 **stdout**，**stderr 为空**，退出码 `0`。无子命令直接运行 `dsh-connect` 属于 usage 失败：输出 stderr 单行 JSON（`kind="usage"`），stdout 为空，退出码 `2`。

### 5.3 脱敏保证

- `Authorization` header 值在 `reqwest` 中标记 `sensitive`；CLI 不初始化 tracing 请求日志，不输出 header 或 body 调试内容。
- 错误对象序列化前及构造时经过双层 `Redactor` 处理：
  - 精确替换已知秘密字符串（`DSH_CONNECT_TOKEN`、keyring token、登录密码、刚签发的 token）；
  - 掩码 `Bearer <credential>` 后跟的非空白 token；
  - 掩码 `adm_`、`dct_`、`dpt_` 前缀的 token 形态字符串（不影响 `dev_`、`mob_`、`usr_`、`req_` 等普通 ID 及 `errorCode`/`code` 字段）；
  - 递归掩码 JSON `details` 中键名以 `token`/`tokenhash`/`password` 结尾或属于 `password`/`secret`/`authorization`/`pairingCode`/`invitationCode`/`activationCode` 的字段值。
- 非 JSON 错误响应（例如反向代理 HTML `502`/`503` 页面）**不把原始 body 放进错误信息**，仅保留 HTTP 状态与结构化回退 code。`3xx` 响应不输出未经验证的 `Location` query。

---

## 6. 退出码与 `error.kind` 对照表

| 退出码 | `error.kind` | 含义与典型触发 |
|---|---|---|
| `0` | （无错误） | 成功（`ok:true` 到 stdout；`--help`/`--version` 纯文本到 stdout）；`auth logout` 满足 §3.3 的成功条件 |
| `2` | `usage` | clap 参数/子命令错误（含 `--token`、`--password`、未声明的业务写命令、缺失必填参数、flag 取值超范围）、无子命令、缺少 `--server`/`DSH_CONNECT_URL`、非法 Server URL（含内嵌凭据、query/fragment、非 http/https）、非 loopback HTTP 未加 `--allow-insecure-http`、本地参数格式/长度非法。以上均**零网络请求** |
| `3` | `confirmation` | 普通写命令未提供 `--yes`（且未提供 `--dry-run`）时非交互确认失败关闭：`code="confirmation_required"`，**零网络请求、零 stdin 读取、零 keyring 读取**，回显 `requestId` |
| `4` | `credential` | 本地无凭据（`DSH_CONNECT_TOKEN` 与 keyring 均无，`missing_credential`）、token 含非法 header 字符（`invalid_credential` / `stored_credential_invalid`）、`auth login` 缺密码（`missing_password`）。均**零网络请求** |
| `5` | `auth` | 服务端 `401` / `unauthorized`：session 无效或过期、密码错误，或 Admin session 调用了 bootstrap-only 端点（如 `sessions page`） |
| `6` | `forbidden` | 服务端 `403` / `forbidden`：角色不足（如 `member` 调管理读接口、`auditor` 调 `settings get`）、账号被禁用等 |
| `7` | `notfound` | 服务端 `404` / `not_found`（资源不存在或未注册路由回退） |
| `8` | `conflict` | 服务端 `409` / `conflict` / `idempotency_conflict` / `request_in_flight` 等冲突 |
| `9` | `rate` | 服务端 `429` / `rate_limited` / `email_verification_attempts_exceeded` |
| `10` | `unavailable` | 可证明未提交/目标不可用：`device_offline`、`details.submitted == false`、`invitation_email_unavailable`、`preview_unavailable` |
| `11` | `timeout` | 超时或结果不确定：本地 HTTP 超时（`request_timeout`）、服务端 `504` / `command_timeout`、或 `outcome_unknown`。不得为写操作盲目换新 `requestId` 重发 |
| `12` | `api` | 其它 Server API 错误：如服务端返回的 `400 invalid_request`、`500 internal_error`、`502 method_not_supported`、非 v1 错误 JSON 的其它 4xx/5xx（含无 envelope 的 `503`） |
| `13` | `transport` | 传输/TLS/连接失败：`tls_error`（TLS 握手或证书链/主机名验证失败）、`connect_failed`（DNS/TCP 连接失败）、`transport_error`，或 `redirect_rejected`（服务端返回 `3xx` 重定向，客户端禁跟随） |
| `14` | `local` | 本地 I/O 或凭据库失败：OS keyring 读写/删除后端失败或超时、`--ca-cert` 文件不可读/非合法 PEM、stdout 写入失败、HTTP client 初始化失败 |
| `15` | `protocol` | 服务端响应违反协议契约：非 204 的 2xx 返回非 JSON（`invalid_response_json`）、响应体超过 16 MiB（`response_too_large`）、登录响应缺少合法 `adm_` token / `expiresAt` / `user`（`invalid_login_response`）、过滤所需字段类型违约（`invalid_response_shape`） |

---

## 7. TLS、重定向、超时与请求安全细节

- **纯 `rustls`**：`reqwest` 关闭默认 feature（避免 `default-tls`/`native-tls`），仅启用 `json` 与 `rustls-tls-webpki-roots`（`ring` crypto provider，非 `aws-lc`），并在 builder 显式 `.use_rustls_tls()`。根证书 = 内置 WebPKI 公共根 + `--ca-cert` 追加证书。没有也不提供跳过证书或主机名校验的参数。
- **禁止重定向**：`reqwest::redirect::Policy::none()`，不会跟随 `301`/`302`/`303`/`307`/`308` 或 HTTPS→HTTP 降级跳转；任何 `3xx` 都直接失败为退出码 `13`（`redirect_rejected`），不会把 Bearer token 发往跳转目标。
- **超时**：`--timeout-ms` 约束整个请求及响应体读取（默认 30s），超时映射退出码 `11`（`request_timeout`）。
- **响应体有界**：最大读取 16 MiB，超出即中止并返回退出码 `15`（`response_too_large`）。
- **无隐式重试**：CLI 不自动重发请求，不做跨进程 `requestId` 复用或猜测；只读命令超时/失败是否重试由调用方按 `error.retryable` 决定。

---

## 8. 测试隔离与真实钥匙串边界

```sh
cd server-rs
cargo test -p dsh-connect-cli --locked
```

- 测试分两层（当前共 **65 项**：33 项单元测试 + **32 个真实进程测试函数**）：
  1. 单元测试（`src/`）：URL/HTTP/编码策略、envelope 单行格式、脱敏器、错误码映射、keyring `NoEntry`/错误字节映射纯函数（不调用 OS API）、`CredentialStore` 优先级与失败分支、写 body/path/requestId/密码脱敏构造纯函数。
  2. **真实进程测试**（`tests/` 下 `process_contract.rs`、`process_auth_flow.rs`、`process_read_commands.rs`、`process_write_commands.rs` 四个文件共 32 个测试函数，通过 `env!("CARGO_BIN_EXE_dsh-connect")` 启动二进制）：连接测试内真实 `127.0.0.1` TCP HTTP/1.1 mock 及 `tokio-rustls`（ring）HTTPS mock（含自签测试 CA）。其中写命令测试覆盖：全部 17 个写命令未带 `--yes` 时 exit `3` 零请求（并用**保持打开且为空的 stdin 管道**证明零 stdin 读取）、`--yes`+`--dry-run` 互斥 exit `2`、`--dry-run` 脱敏与零请求零 stdin 零 keyring、全部 17 个写端点精确 method/path/query/body/Authorization header 与 `204 -> data:null`、`requestId` 默认生成回显与显式同 ID 同输入重放、超时与 `outcome_unknown` exit `11`（不自动重发）、CAS `409` exit `8`（不自动重发）、一次性配对码/邀请码默认零泄漏与 `--print-code`、对抗性 code 嵌套回显守卫拒写与密码错误脱敏、角色与 bootstrap 边界。
- **环境隔离**：每个子进程先执行 `.env_clear()` 清除测试 runner 继承的全部环境变量（包含所有 `DSH_CONNECT_*`），随后只显式设置隔离的 `HOME`、`TMPDIR` 和测试用环境变量。测试用例覆盖 env 优先级、清除变量后的无凭据行为，以及 `--token` 泄密回归。
- **绝不触碰真实 OS 钥匙串**：
  - 测试二进制通过 `Cargo.toml` 中 dev-dependency 自引用（`dsh-connect-cli = { path = ".", features = ["test-support"] }`）仅为 `cargo test` 编译启用 `test-support` Cargo feature。
  - 在 `test-support` 下，`default_store` 仅当显式设置了 `DSH_CONNECT_TEST_KEYRING_FILE` 且该路径位于隔离 `HOME` 之内时，选用 `FileTestCredentialStore`（0600 权限、0700 目录、原子写入、限制在 HOME 内；越界路径直接拒绝退出 `14`）。它与 `OsKeyringStore` 实现同一个 `CredentialStore` trait，因此 `auth login`（写）→ `auth status`/`overview`（读）→ `auth logout`（删）的**真实进程凭据存取链路**被完整执行。
  - **默认构建、`make build-cli` 与 `make package-cli`（均为 `cargo build --release` 默认 feature，无 `--features test-support`）完全不包含 `FileTestCredentialStore` 代码，也从不读取 `DSH_CONNECT_TEST_KEYRING_FILE`**（默认 feature 构建已由 `clippy --lib --bins` 与默认二进制字符串检查验证）。
  - 自动化测试**不调用**真实 macOS Keychain / Windows Credential Manager / Linux Secret Service 的增删改查；真实 OS 钥匙串的实际读写与弹窗/解锁交互属于**手工验收项**，当前不宣称已通过。
- **跨 crate 真实 Server 进程测试**：`crates/infrastructure/tests/cli_server.rs` 启动真实 Server 与 CLI 进程时使用隔离 `HOME`，登录采用 `--print-token` 后改用 `DSH_CONNECT_TOKEN` 环境变量，同样不读写真实 OS 钥匙串（运行门禁与命令见 §9）。

---

## 9. 剩余未实现范围与后续验收

截至第二阶段完成，仍未实现或留待后续的事项：

1. **个人中心 `/v1/me/*` 自服务写**（个人配对码、个人桌面设备/visibility、个人手机设备等自服务写）：本阶段未纳入，CLI **未声明** `/v1/me` 相关命令（输入会被 `clap` 拒绝为 exit `2` usage，绝不拼错端点调用 Admin 路径）。后续若实现，仅限非 bootstrap 的真实用户 session（bootstrap 由 Server 拒绝返回 `403` → exit `6` 如实透传），并复用同一 `--yes`/`--dry-run`/`--request-id` 确认与输出契约。
2. **永不实现的两类写**：
   - **退役 Expert 写**：`experts approve/reject/withdraw` 等 Server 已退役或拒绝新评审的写接口永不实现。
   - **Admin 代答 interaction**：Server v1 契约明确 Admin 只读投影 pending interaction，只有 mobile decision 流程可以作答；CLI 不在 Admin 面声明 `interactions decide/respond`（除非未来先变更协议与安全模型）。
3. **跨平台分发产物的跨平台实测与发布**：本地可复现打包目标 `make package-cli`（及 `make package-cli-host`，见 §1.1）和发布工作流 `.github/workflows/release-cli.yml`（见 §1.2）已提供；但当前仅在本机（`Darwin x86_64` / `x86_64-apple-darwin`）实测了 host 包构建、smoke、SHA256 与可复现性。CI 的 macOS arm64、macOS x64 交叉包、Linux x64 矩阵、dry-run、Environment 审批与真实 GitHub Release 上传均尚未执行，不宣称跨平台产物已在对应系统实测或已发布；Windows、Linux arm64、macOS 代码签名/公证不在当前分发范围内。
4. **真实环境验收（未实际运行的项不宣称通过）**：
   - **真实 Server 进程 E2E（`crates/infrastructure/tests/cli_server.rs`）**：用例 `cli_process_e2e_against_real_rust_server_and_pg18` 针对真实 Server 二进制与独立 PostgreSQL 18 临时数据库启动 Server 子进程（测试不停止数据库实例），执行 `auth login --password-stdin --print-token` 获取真实 `adm_` token，再经 `DSH_CONNECT_TOKEN` 环境变量运行 `auth status`、`overview`、`users list/create/delete`、`sessions list`、`invitations list/create/revoke`、`approval-policy get/update` 等命令，断言 JSON envelope、退出码、stdout/stderr、确认门零请求零 stdin、`--dry-run`、CAS 409、一次性 code 不泄漏及敏感字段排除。默认二进制路径为 `server-rs/target/debug/dsh-connect-server` 与 `server-rs/target/debug/dsh-connect`（可分别用 `DSH_CONNECT_RUST_SERVER_BINARY`、`DSH_CONNECT_CLI_BINARY` 覆盖）；未设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1` 时缺二进制或 PG URL 会显式跳过。强制执行方式（`DSH_CONNECT_TEST_DATABASE_URL` 需指向具备 `CREATEDB` 权限的独立维护库，切勿指向生产或日常开发库）：

     ```sh
     # 在仓库根目录执行（本次文档更新未运行）
     (cd server-rs && cargo build --locked -p dsh-connect-server -p dsh-connect-cli)
     DSH_CONNECT_REQUIRE_SERVER_E2E=1 \
     DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
     cargo test --manifest-path server-rs/Cargo.toml -p dsh-connect-infrastructure --test cli_server -- --nocapture
     ```

     当前 `.github/workflows/ci.yml` 尚未设置 `DSH_CONNECT_REQUIRE_SERVER_E2E=1`，CI 强制执行接入属于后续项。
   - 真实 OS keyring（macOS Keychain / Windows Credential Manager / Linux Secret Service）的实际读写与解锁交互手工验收（mock 进程测试只用隔离 HOME 内的 `test-support` 凭据替身，`cli_server` 进程测试使用 `--print-token` + `DSH_CONNECT_TOKEN` 环境变量并隔离 `HOME`，均不访问真实系统钥匙串）。

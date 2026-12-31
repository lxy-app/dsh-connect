# ssh-askpass

供系统 OpenSSH 使用的一次性 `SSH_ASKPASS` 原生 helper。它只在私有 Unix Domain Socket 上与 Electron Main 的 `AskpassBridge` 交换一个请求，不经过 Shell，不保存密码，也不把 prompt、capability 或 secret 写入日志。

## 协议

OpenSSH 通过环境变量启动 helper：

```text
SSH_ASKPASS=<本二进制路径>
SSH_ASKPASS_REQUIRE=force
DSH_SSH_ASKPASS_SOCKET=<私有 UDS 绝对路径>
DSH_SSH_ASKPASS_CAPABILITY=<一次性 capability>
```

helper 向 Main 发送：

```json
{"version":1,"type":"request","capability":"<32hex>","prompt":"<OpenSSH prompt>"}
```

Main 只返回以下一种：

```json
{"version":1,"type":"secret","secret":"..."}
{"version":1,"type":"cancel"}
```

- secret 成功时写一次 stdout；cancel / 错误不输出 secret 并非零退出。
- socket 必须属于当前用户、权限为 `0600`，父目录为 `0700`；拒绝符号链接、普通文件和宽松权限。
- 请求/响应均有大小与总时间限制；错误输出只使用静态文本，不包含路径、prompt、capability 或 secret。
- capability 由 Main 签发、限时并一次性消费。重复、迟到、过期、断连或旧 attempt 的请求不会得到 secret。

supervisor 只将 `DSH_SSH_ASKPASS_SOCKET` 注入交互式 Master；Agent、batch Master 和所有 `-W` slave 均不继承该路径或 Askpass capability。

## 构建与测试

在 `apps/desktop` 下：

```sh
cargo test --offline --manifest-path native/ssh-askpass/Cargo.toml
cargo clippy --offline --manifest-path native/ssh-askpass/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path native/ssh-askpass/Cargo.toml -- --check
cargo build --offline --release --manifest-path native/ssh-askpass/Cargo.toml
```

也可以与 supervisor 一起运行：

```sh
npm run test:rust
```

测试包括真实 helper 二进制与真实 UDS server 的 secret/cancel、重复 capability、错误响应、超时、权限、断连及日志防泄露。

## 验证边界

当前仅完成单元、二进制和 Main bridge 协议测试。**未连接真实 sshd，未执行 Developer ID 签名、Hardened Runtime 或打包后验收。** 打包时应把本二进制放到真实资源路径，与主 App 使用同一稳定签名身份；不得从 asar 内直接执行，也不得为通过测试关闭 library validation。

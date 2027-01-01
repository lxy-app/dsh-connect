# 隔离 OpenSSH/sshd 验收 fixture

仅用于 `test:real-sshd` 的临时容器，不是生产部署，也不包含任何真实凭据。

- Alpine 3.23 + `openssh-server-pam`，支持真实 publickey、password 和 keyboard-interactive 认证。
- 每次启动生成新的临时 Ed25519 host key，支持 HostKey 变化测试。
- 测试用户 `dsh`；公钥从 `/fixtures/authorized_keys` 复制到用户目录，密码仅取 `DSH_TEST_PASSWORD` 虚拟值且不回显。
- 默认仅允许 `127.0.0.1:3080` 的 direct-tcpip；专用跳板测试可用 `DSH_TEST_PERMIT_OPEN` 改为目标容器的 `:22`。禁止 remote forwarding、Agent/X11/StreamLocal forwarding 和 root 登录。
- Python fixture 仅在容器内 `127.0.0.1:3080` 提供生产 Probe 所需的 401 登录页和匿名 pairing JS，不发布宿主机端口。跳板场景中目标容器也不发布 SSH 宿主端口。

构建：

```sh
docker build -t dsh-connect-sshd-fixture:local apps/desktop/test/fixtures/sshd
```

验收：

```sh
make test-desktop-real-sshd
```

测试 harness 负责临时容器、密钥、agent 和清理。此 HTTP fixture 不等于真实 DSH 双实例、签名或发布验收。

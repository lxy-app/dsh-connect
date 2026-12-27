# DSH Connect 生产 HTTPS/WSS 反向代理终止示例

本目录提供**明确的 TLS 终止边界**配置示例，用于把手机、桌面 Connector（含配对）和 Web 管理后台的公网流量统一收敛到 **HTTPS / WSS**，而后端容器与 Admin 容器的明文 HTTP 只留在回环或容器内部网络。

> **验证状态声明（请先阅读）**
> - 本次改动只做静态配置与说明：**未修改 Server / CLI / Rust 源码，未改动 README / Makefile / CI，未在本环境运行 Docker**。
> - 已在 macOS 上从源码构建隔离 Nginx 1.27.3，对宿主机示例执行真实 `nginx -t`，并以自签 CA 完成 HTTPS `/healthz` 与 WSS echo 测试；Compose CLI 的配置校验也已通过。**尚未执行 Linux/容器内的 `nginx -t`、真实公网域名 CA 证书签发或续期验证**。
> - 示例中的 ACME 说明**不是**自动签发/续期实现：证书获取与续期必须交给你的外部 ACME 客户端或证书服务。首次上线前请在目标 Linux 主机自行执行 `nginx -t` 和下文自检步骤。

## 1. 文件清单与拓扑

| 文件 | 用途 |
|---|---|
| `docker-compose.tls-nginx.yml` | 独立运行的容器化 TLS 终止 Nginx（暴露 80/443，配置和证书均 `:ro` 只读挂载） |
| `tls-nginx/default.conf.example` | 容器版 Nginx `server`/`map`/`upstream` 配置（挂载为 `/etc/nginx/conf.d/default.conf`） |
| `host-nginx/dsh-connect.conf.example` | 宿主机系统 Nginx 示例（直接反代 `127.0.0.1:8787`，可选同源托管 `127.0.0.1:8080` Admin） |
| `server-config/https-overlay.toml.example` | 需**合并**进 `server-rs/config.toml` 的片段（`server_url`、`trusted_proxy_cidrs` 等） |
| `.gitignore` | 忽略 `deploy/` 下的私钥与证书文件及目录，防止误提交 |

两种拓扑**二选一**即可，都保证后端明文端口不直接暴露公网：

- **拓扑 A · 容器化边缘 Nginx（本目录自带 Compose）**
  `公网客户端 --HTTPS/WSS--> tls-nginx 容器(443) --HTTP(仅 Docker 内部桥接网络)--> server 容器(8787)`
  同时宿主机仍只通过 `127.0.0.1:8787` 暴露后端明文端口，方便本机排障。
- **拓扑 B · 宿主机系统 Nginx**
  `公网客户端 --HTTPS/WSS--> 宿主机 Nginx(443) --HTTP(127.0.0.1)--> server 容器(127.0.0.1:8787)`
  若同时把 `location /` 指向 `127.0.0.1:8080` 的 Admin 容器，Web 页面与 `/v1` API 同域名且 API 只经过**一跳**反代。

## 2. Compose 默认绑定与健康检查语义

根目录两个 Compose 文件的宿主机明文端口均改为**默认仅绑定回环地址 `127.0.0.1`**，并保留显式变量覆盖能力：

| 服务 / Compose 文件 | 宿主机端口映射默认值 | 显式覆盖变量 |
|---|---|---|
| `server`（`docker-compose.server.yml`） | `127.0.0.1:${DSH_CONNECT_HTTP_PORT:-8787}` | `DSH_CONNECT_HTTP_BIND`（绑定 IP）、`DSH_CONNECT_HTTP_PORT` |
| `server-rs`（`docker-compose.server-rs.yml`） | `127.0.0.1:${DSH_CONNECT_HTTP_PORT:-8787}` | 同上 |
| `admin`（`docker-compose.server-rs.yml`） | `127.0.0.1:${DSH_CONNECT_ADMIN_HTTP_PORT:-8080}` | `DSH_CONNECT_ADMIN_HTTP_BIND`、`DSH_CONNECT_ADMIN_HTTP_PORT` |

- 只有明确需要直接对内网网卡开放明文端口时，才显式设置 `DSH_CONNECT_HTTP_BIND=<指定内网IP>` 或 `0.0.0.0`；**不要把无 TLS 的 8787 直接暴露到公网**。
- **区分容器内监听地址与宿主机绑定地址**：
  - `server-rs/config.toml` 里的 `listen_addr` 在容器部署时必须设为 `"0.0.0.0:8787"`，否则容器外的 Docker 网络流量和宿主端口转发都无法到达进程。
  - 防公网暴露由 Compose `ports` 的 `127.0.0.1:...` 绑定负责，而不是靠把容器 `listen_addr` 改成 `127.0.0.1`。
- **既有 health / dependency / 网络隔离保持不变**：
  - Server 与 Admin 镜像的 `HEALTHCHECK` 在容器内部请求 `127.0.0.1`（8787 / 8080 的 `/healthz`），与宿主机端口绑定在 `127.0.0.1` 互不冲突；`docker-compose.server-rs.yml` 中 `admin` 对 `server-rs` 的 `depends_on: condition: service_healthy` 照常工作。
  - `preview-internal` 仍为 `internal: true`，`preview-worker` 仍只接入 `preview-internal`，边缘 `tls-nginx` **不会**接入 `preview-internal`。

## 3. 后端 `server-rs/config.toml` 必配项（安全关键）

后端只读取挂载的 TOML，**不读取 `.env` 里的后端环境变量**。Compose 的 `.env` 只用于 Compose 自己的端口变量（如 `DSH_CONNECT_HTTP_PORT`、`DSH_CONNECT_HTTP_BIND`）和 Worker 环境变量，切勿混用。

请将 `deploy/server-config/https-overlay.toml.example` 中的键**合并**进现有 `server-rs/config.toml`（同名键在 TOML 中只能出现一次，不要整文件覆盖丢掉原有 `bootstrap_token`、`database_url`、Owner 等配置）：

```toml
listen_addr = "0.0.0.0:8787"
server_url = "https://connect.example.com"
trusted_proxy_cidrs = []  # 失败关闭默认；生产多用户上线前必须按 3.2 节改为真实代理 CIDR
api_enabled = true
run_migrations = false
attachments_mode = "readwrite"
attachment_dir = "/data/attachments"
```

> 为什么片段默认写 `trusted_proxy_cidrs = []`：这是为了不伪造一个碰巧撞上真实网段的假 CIDR。留空 `[]` 时后端忽略 `X-Forwarded-For`，限流和审计看到的来源 IP 会全是代理 IP，不会伪造成功。正式开放多用户访问前必须按 3.2 节填入真实代理 CIDR。改完 `config.toml` 后需重启后端容器使其重读（如 `docker compose -p dsh-connect -f docker-compose.server.yml restart server`，以你的启动命令为准）。

### 3.1 `server_url` 必须是外部 `https://` 源站地址

- **必须写 `https://<公网域名>`**，例如 `server_url = "https://connect.example.com"`。非 443 外部端口必须带上端口，例如 `https://connect.example.com:8443`。
- **禁止**写 `http://127.0.0.1:8787`、`http://localhost:8787`、`http://server:8787`、`http://192.168.x.x:8787` 等明文或内网地址。
  - 原因：`server_url` 会通过配对响应和管理设置返回给桌面 Connector 与手机 App，客户端由它派生 REST 地址和 WSS 地址（Connector 会把 `https:` 转为 `wss:` 并连接 `/v1/connector/ws`，移动端同样基于它构造 `/v1/mobile/events/ws`）。若填成 `http://`，跨不可信网络的配对码、Bearer Token 和会话内容都会以明文传输，直接违反生产安全边界。
- **只写 origin（协议 + 域名 + 可选端口），不要带子路径前缀**（如不要写 `https://example.com/dsh`），反代也必须挂在域名根的 `/v1/`、`/healthz` 上，因为客户端会直接拼接 `/v1/...` 路径。

### 3.2 `trusted_proxy_cidrs` 只信任真实代理的 CIDR

Rust Server 的 `SourceIpResolver`（见 `server-rs/crates/domain/src/source_ip.rs`）行为如下：

1. 仅当**直接 TCP 对端 IP**（`ConnectInfo` socket peer）落在 `trusted_proxy_cidrs` 内时，才会解析 `X-Forwarded-For`（下称 XFF）；否则直接返回 socket 对端 IP。
2. 解析 XFF 时**从右往左**跳过列表内的受信代理地址，遇到第一个不受信的 IP 就停下；链条中存在非法 token 或空段时失败关闭，退回直接对端 IP。

因此配置纪律是：

- **严禁填写 `0.0.0.0/0` 或 `::/0`（也不建议填整个大内网段如 `10.0.0.0/8` 图省事）**。一旦全段受信，攻击者在请求头里自带 `X-Forwarded-For: 1.2.3.4`，反代用 `$proxy_add_x_forwarded_for` 追加后链条变成 `1.2.3.4, 攻击者真实IP`，解析器会跳过攻击者 IP（因为也被你设为受信了）一直走到最左端的 `1.2.3.4`，导致按 IP 限流和审计来源被任意伪造。
- **填反代在后端眼里实际的来源地址段**，而不是公网域名、不是 `127.0.0.1`（除非代理与后端真的共享同一个 loopback 网络命名空间，普通 Docker 容器端口转发下 `127.0.0.1` 不是代理来源）：
  - **拓扑 B（宿主机 Nginx → `127.0.0.1:8787`）**：数据包进入容器 bridge 时源地址通常被 NAT 成后端所在 Docker 网络的**网关 IP**（如 `172.20.0.1`）。查后端 bridge 子网与网关（在部署机执行）：
    ```sh
    docker network inspect dsh-connect_default --format '{{range .IPAM.Config}}{{.Subnet}} gw={{.Gateway}}{{end}}'
    ```
    可将网关精确写成 `/32`，例如 `"172.20.0.1/32"`。若实际环境开启了不同的 userland-proxy 源地址策略导致来源不同，以实际观察到的对端 IP 为准。
  - **拓扑 A（`tls-nginx` 容器 → `http://server:8787`）**：后端看到的直接对端是 `tls-nginx` 容器在共享 Docker 网络上的 IP。查子网与该容器 IP：
    ```sh
    docker network inspect dsh-connect_default --format '{{range .IPAM.Config}}{{.Subnet}}{{end}}'
    docker inspect dsh-connect-tls-nginx --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}'
    ```
    `tls-nginx` 重建后 IP 可能变化，若直接写单个容器 IP `/32` 会因换 IP 失效。填该 bridge 的实际子网 CIDR（如 `172.20.0.0/16`，以命令输出为准）可以容纳 IP 漂移，但要注意：**同一 bridge 子网内的其他容器也会被允许伪造 XFF**。因此不要在该后端 `default` 网络上运行任何不可信容器；想精确到固定 `/32`，可先查出子网后在边缘 Compose 中为 `tls-nginx` 配置固定 `ipv4_address`（并相应加进 `trusted_proxy_cidrs`）。
  - **多层代理（CDN / 云负载均衡在 Nginx 前面）**：`trusted_proxy_cidrs` 需同时包含直接连后端的代理所在 CIDR 以及真实 CDN/LB 回源 CIDR，保持示例中的 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`。右到左跳过受信 CDN 的逻辑会自动停在真实客户端 IP 上。不要只凭客户端自己传来的 `CF-Connecting-IP` 等头判断来源。
- **Web Admin 走两跳代理的情况**：若用独立 Admin 域名 `https://admin.example.com` 反代到 Admin 容器 8080，让浏览器请求 Admin 容器内 Nginx 的 `location /v1/`，那么链路是 `客户端 → 外层 TLS → Admin 容器 Nginx → server`。此时后端看到的直接 peer 是 Admin 容器 IP，XFF 链里还包含外层代理 IP，`trusted_proxy_cidrs` 必须同时覆盖这两层代理的真实地址段。Admin 容器 Nginx 已配置 `25m` body limit、`130s` 超时和完整 Upgrade/XFF 头，支持这种链式转发（但仍需把外层和 Admin 的代理地址都纳入受信范围）。

## 4. 反向代理行为说明

两套 Nginx 示例共同实现：

- **80 → 443**：`return 301 https://connect.example.com$request_uri;` 跳转到固定域名，避免用 `$host` 拼接造成 Host 头开放重定向。
- **443 TLS ≥ 1.2**：`ssl_protocols TLSv1.2 TLSv1.3;`，关闭 session tickets，仅启用现代 ECDHE AEAD 套件，启用后默认附带 HSTS（`max-age=15552000`，确认 HTTPS 长期稳定后再自行决定是否加长或加 `includeSubDomains`）。
- **HTTP/1.1 Upgrade / Connection**：`map $http_upgrade $connection_upgrade { default upgrade; '' close; }` + `proxy_http_version 1.1`，透传 `Upgrade`、`Connection`、`Host`、`X-Real-IP`、`X-Forwarded-For`、`X-Forwarded-Proto`。
- **长连与超时分层**（依据后端当前源码常量，不是随意拍的值）：

  | 路由 | 用途 | 代理超时与缓冲 | 依据 |
  |---|---|---|---|
  | `= /healthz` | 后端真实健康检查 | `proxy_read_timeout 10s`，关闭 Upgrade | 探活快速失败；转发到后端而非静态假 200 |
  | `= /v1/connector/ws` | 桌面 Connector 长连 + 未认证 `pair.start` 配对 | `proxy_read_timeout/send_timeout 3600s`，`proxy_buffering off` | Connector 服务端心跳间隔为 20s（`HEARTBEAT_INTERVAL`），远小于 3600s 空闲窗口 |
  | `= /v1/mobile/events/ws` | 手机端事件流 WSS | 同上 3600s | 事件流服务端每 20s 发心跳并响应 Ping/Pong |
  | `= /v1/events/ws` | 调试 / bootstrap 事件流 WSS | 同上 3600s | 同上 |
  | `/v1/` | 其余 REST API（兜底也允许 Upgrade） | `proxy_read_timeout/send_timeout 130s`，`client_max_body_size 25m` | 后端命令/交互/语音最大超时常量为 **120s**（如 `MAX_COMMAND_TIMEOUT` / `SPEECH_TIMEOUT`），130s 留出余量避免代理先超时截断响应；即使将来新增未单列的 `/v1/` WS，20s 心跳也能保持连接不被 130s 空闲超时切断 |

- **请求体上限 `25m`**：后端默认单附件上限 `max_attachment_bytes` 为 20 MiB（20971520 字节），上传路由的 body 限制为 `max_attachment_bytes + 1`。三处 Nginx 统一设 `client_max_body_size 25m`（Admin 镜像模板、容器 TLS 示例、宿主 Nginx 示例），避免浏览器或手机上传被代理提前以 413 拒绝。若日后在 TOML 调大 `max_attachment_bytes`，记得**同步调大三处 `client_max_body_size`**（`max_preview_bytes` 限制的是预览响应体大小，不受 `client_max_body_size` 影响）。
- **两种 `/healthz` 不要混淆**：
  - Admin 容器内 Nginx（`apps/admin/nginx.conf.template`）的 `/healthz` 仍是**本地静态 200**，专门供 Admin 容器自身 `HEALTHCHECK` 使用，保证后端重启时 Admin 容器探活不被级联拉垮。
  - 外层生产 TLS 反代（本目录两个示例）的 `location = /healthz` **转发后端真实 `/healthz`**，返回后端健康状态 JSON，供外部监控判断 API 后端是否存活。

## 5. 证书与私钥安全（只读挂载、私钥不入仓）

1. **目录与文件命名**：默认期望两个 PEM 文件：
   - `fullchain.pem`：服务器证书 + 中间 CA 链（完整链）。只给叶子证书会导致部分 Android 设备和命令行客户端报证书链不完整。
   - `privkey.pem`：与证书匹配的私钥（PKCS#8/PKCS#1 PEM），**不能带密码 passphrase**，否则 Nginx master 启动时卡在交互式输入密码。
2. **私钥不入仓**：
   - `deploy/.gitignore` 已忽略 `*.key`、`*.pem`、`*.p12`、`tls-certs/`、`certs/`、`private/` 等；根 `.gitignore` 也已忽略 `/server-rs/config.toml`。请勿用 `git add -f` 强制添加它们。
   - 私钥生成与 CSR 申请优先在部署机本地或密钥管理系统中完成，私钥不经过聊天工具、工单、日志或代码仓库传输。
3. **宿主机权限与只读挂载**：
   - 证书目录建议放在仓库外，或放在已被忽略的 `deploy/tls-certs/`，宿主机上设置最小权限：
     ```sh
     mkdir -p /srv/dsh-connect/tls
     # 将外部签发得到的证书与私钥复制到此目录（示意，非 ACME 实现）
     chmod 700 /srv/dsh-connect/tls
     chmod 644 /srv/dsh-connect/tls/fullchain.pem
     chmod 600 /srv/dsh-connect/tls/privkey.pem
     ```
   - 容器版 Compose 通过 `${DSH_CONNECT_TLS_CERT_DIR:-./tls-certs}:/etc/nginx/tls:ro` **只读挂载**证书目录，配置文件同样以 `:ro` 挂载到 `/etc/nginx/conf.d/default.conf`。官方 `nginx` 镜像 master 进程以 root 读取后降权 worker，因此宿主机 `0600 root:root` 私钥容器内可读；若你使用非 root 直接运行的自定义 Nginx 镜像（如 `nginx-unprivileged` 以 UID 101 运行），需确保文件属主/权限允许容器进程读取，同时仍保持宿主机其他普通用户不可读。
   - 在启用 SELinux 的发行版（Rocky/RHEL/Fedora）上，如容器读不到挂载文件，按你的 Docker 策略为目录打标签（例如卷挂载后缀 `:ro,Z` 或 `chcon -Rt svirt_sandbox_file_t <目录>`），`:ro` 本身不会绕过 SELinux 拒绝。
4. **Nginx 配置放在 `conf.d/` 而非 `templates/`**：官方镜像 entrypoint 会对 `/etc/nginx/templates/*.template` 执行 `envsubst`，容易把 `$host`、`$http_upgrade` 等 Nginx 变量当环境变量替换。本示例直接挂载到 `conf.d/default.conf:ro`，不经过 `envsubst`，Nginx 原生变量原样保留。

## 6. ACME 签发与续期边界（不在本仓库伪造实现）

- 本仓库**不内置、也未实现或验证 ACME 自动签发/续期**（不提供虚假的 certbot/acme.sh 自动申请脚本，也不承诺证书会自动更新）。
- 生产证书请通过你已有的正规渠道获取并续期：
  - 运维已有的外部 ACME 客户端（如你自己部署管理的 certbot / acme.sh / lego，建议使用 **DNS-01** 验证以免依赖 80 端口挑战路径）；
  - 云厂商证书服务或企业内部 CA 签发后下载 PEM 证书与私钥。
- **续期后重载**：证书文件被外部工具更新后，运行中的 Nginx 不会自动感知磁盘上新证书，必须由**你的外部续期工具配置 reload 钩子**触发：
  - 容器版示例：`docker exec dsh-connect-tls-nginx nginx -s reload`（或让外部工具执行 `docker compose -f deploy/docker-compose.tls-nginx.yml kill -s HUP tls-nginx`）
  - 宿主机版示例：`sudo nginx -s reload`
- 如果外部 ACME 客户端采用 **HTTP-01**：注意本示例 80 端口默认全量 301 到 HTTPS，且示例内未配置 `/.well-known/acme-challenge/` 的 webroot 共享目录。你需要在续期工具侧使用其 standalone/webroot 模式（自行在续期窗口配置挑战路径或临时接管 80），或改用 DNS-01。DNS-01 完全不依赖本机 80 端口，最适合这套仅重定向的 80 配置。

## 7. 启动与验证步骤（在目标 Linux 部署机执行）

以下命令供部署者在服务器上执行；本次代码变更流程未执行它们。

### 方式 A：容器化 TLS 终止 Nginx

1. 准备外部证书目录（例如 `/srv/dsh-connect/tls` 内含 `fullchain.pem` 与 `privkey.pem`），并编辑 `deploy/tls-nginx/default.conf.example`：把两处 `connect.example.com` 换成你的真实域名；若证书文件名不同，同步修改 `ssl_certificate` 和 `ssl_certificate_key`。
2. 确认后端 TOML 已按第 3 节合并并填好真实代理 CIDR，然后启动后端 Compose 项目（固定项目名为 `dsh-connect`，使默认网络名固定为 `dsh-connect_default`）：

   ```sh
   docker compose -p dsh-connect -f docker-compose.server.yml up -d
   ```

   > 若你实际使用的是 `docker-compose.server-rs.yml` 源码构建部署：服务名是 `server-rs` 而非 `server`，默认网络名通常是 `<目录名>_default`。请相应修改 `deploy/tls-nginx/default.conf.example` 的 `upstream` 中 `server:8787` 为 `server-rs:8787`，并在启动边缘代理时设置 `DSH_CONNECT_BACKEND_NETWORK=<实际网络名>`。`deploy/docker-compose.tls-nginx.yml` 是独立 Compose 文件，因此**没有**跨文件 `depends_on`；`server` 容器重建换 IP 后如遇到 502，重启一次 `tls-nginx` 让它重新解析 upstream 主机名即可。

3. 设置证书目录环境变量并先做配置测试，再启动：

   ```sh
   export DSH_CONNECT_TLS_CERT_DIR=/srv/dsh-connect/tls
   # nginx -t 会真实加载证书文件并解析 upstream，因此需证书已就位、后端 server 已启动：
   docker compose -f deploy/docker-compose.tls-nginx.yml run --rm --no-deps tls-nginx nginx -t
   docker compose -f deploy/docker-compose.tls-nginx.yml up -d
   ```

### 方式 B：宿主机 Nginx

1. 将 `deploy/host-nginx/dsh-connect.conf.example` 复制为 `/etc/nginx/conf.d/dsh-connect.conf`，替换域名与证书路径。
   - 若未运行 `docker-compose.server-rs.yml` 里的 Admin 容器（或任何监听 `127.0.0.1:8080` 的 Admin），把文件末尾 `location /` 内的反代内容改为 `return 404;`。
2. 校验并重载（宿主机需已安装 Nginx）：

   ```sh
   sudo nginx -t && sudo systemctl reload nginx
   ```

### 部署后自检清单（在目标服务器或外部测试机执行）

```sh
# 1. 80 跳转 443（Location 应为固定 https:// 域名）
curl -sI http://connect.example.com/v1/mobile/me | head -n 5

# 2. 443 /healthz 返回后端真实健康 JSON（而不是 404 或静态假响应）
curl -fsS https://connect.example.com/healthz

# 3. TLS >= 1.2 协商正常，旧版 TLS 1.1 被拒绝
openssl s_client -connect connect.example.com:443 -servername connect.example.com -tls1_2 </dev/null 2>/dev/null | openssl x509 -noout -subject -issuer -dates
openssl s_client -connect connect.example.com:443 -servername connect.example.com -tls1_1 </dev/null

# 4. 明文后端端口未绑定到公网网卡（在本机执行）
ss -ltnp | grep -E '8787|8080'    # 期望看到 127.0.0.1:8787 而不是 0.0.0.0:8787
curl -fsS http://127.0.0.1:8787/healthz
# 再从另一台外部机器确认公网 IP 的 8787 / 8080 连接被拒绝或超时（按你的防火墙策略）。

# 5. 来源 IP 与代理信任核对
# 确认 server-rs/config.toml 的 trusted_proxy_cidrs 已替换 [] 为真实代理 CIDR 后，
# 在 Web 管理后台审计记录或限流行为中核对客户端来源 IP 是否为真实客户端 IP 而非清一色代理 IP。
```

移动端与桌面 Connector 的 Server 地址均填写 `https://connect.example.com`（与 `server_url` 完全一致）。WSS 连接由客户端自动从该地址派生。

## 8. 适用范围提醒

- 本示例提供的是网络与 TLS 终止层配置，不改变权限模型：默认拒绝、配对授权、移动端 grant 校验、Token 哈希存储与吊销语义仍由 Server 和 Connector 强制执行。
- 按仓库当前说明，Rust Server 仍处于迁移推进阶段，部署配置可启动不等于业务接口已完成全部兼容验收；切换生产流量前仍需按 `server-rs/README.md` 与验收文档完成对应业务与故障链路验证。

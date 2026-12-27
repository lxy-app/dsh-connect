# CI/CD 与发布运维

本文说明 DSH Connect 的 GitHub Actions 质量门禁、制品发布和 Website 部署流程。工作流文件位于 `.github/workflows/`，可复用脚本位于 `scripts/ci/`。

## 1. 总体原则

- PR 和 `main`、`develop`、`v0.4` 分支推送只运行验证，不发布制品、不连接生产环境。
- Server、Connector 与 CLI 使用独立的组件版本标签（`server-v*`、`connector-v*`、`cli-v*`）；手动运行对应工作流只做 dry-run。
- 正式发布由受保护标签触发，并需要 `release` Environment 审批。
- Website 只能手动触发，真实部署需要 `production-website` Environment 审批。
- Server 生产主机滚动更新、移动原生包和真实 DSH 生命周期验收不在当前自动化范围内。

dry-run 可能读写 GitHub Actions 的依赖与构建缓存；CLI dry-run 还会上传临时 workflow artifacts（默认保留 14 天）供下载检查。dry-run 均不发布业务制品（不推送镜像或 npm 包、不创建 GitHub Release），也不连接生产主机。

## 2. CI 质量门禁

`CI` 工作流在以下事件运行：

- 以 `main`、`develop` 或 `v0.4` 为目标的 Pull Request。
- `main`、`develop`、`v0.4` 分支推送。
- 手动 `workflow_dispatch`；此时变更检测直接输出 `full=true`，运行全部组件检查和 actionlint。

工作流使用 Go 1.26、Node.js 24、Rust 1.100.1 和 PostgreSQL 18。`Server`、`Rust Server + PostgreSQL 18` 与 `Cross-component E2E` 三个 job 都在 job `env` 中显式设置 `DSH_CONNECT_REQUIRE_PG=1`：Go PostgreSQL 测试在数据库不可用时失败而不是跳过，Rust PG 集成测试在 `DSH_CONNECT_TEST_DATABASE_URL` 缺失或为空时失败而不是跳过。差分步骤另设 `DSH_CONNECT_REQUIRE_DIFFERENTIAL=1`（preview-worker 差分设 `DSH_CONNECT_REQUIRE_WORKER_DIFFERENTIAL=1`），缺少所需 Server/preview-worker 二进制时同样失败。

下表与 `.github/workflows/ci.yml` 的真实 job 一一对应（括号内为 job id），job 内部的步骤或测试文件不另列为独立 job：

| Job（job id） | 内容 | 变更触发范围（命中 `full` 时全部运行） |
|---|---|---|
| Changes (`changes`) | 完整 git 检出后用 `dorny/paths-filter` 计算组件输出；`workflow_dispatch` 直接置 `full=true` | 始终运行 |
| Workflow Lint (`workflow_lint`) | 安装固定版本 `actionlint@v1.7.7` 检查 `.github/workflows/*.yml` | `full`（`Makefile`、`.github/workflows/**`、`.github/dependabot.yml`、`scripts/ci/**` 或手动触发） |
| Server (`server`) | gofmt、`make vet`（`go vet ./...`）、`make test-server`（PostgreSQL 18 service + SQLite 两种方言）；job 内条件步骤 `Check ent generated code` 在 `full` 或 `ent` 过滤命中时执行 `make ent-gen`，同时拒绝已跟踪差异和新生成但未提交的文件 | `server/**`、`protocol/**`；ent 步骤的 `server/ent/schema/**`、`server/go.mod`、`server/go.sum` 均在 `server/**` 内，也会触发 `Server` job |
| Connector (`connector`) | 严格 TypeScript typecheck、构建（含 `strip-client-export.mjs`）、Node 测试、`npm pack --dry-run` | `connector/dsh-plugin/**`、`protocol/**` |
| Rust Server + PostgreSQL 18 (`server_rs`) | `make check-server-rs`（rustfmt、Clippy `-D warnings`、PG-only 检查、`cargo test --workspace --locked`，其中包含连接 PostgreSQL 18 的 migration、Store、认证、prompt、Mobile/事件 WS 以及 Admin Owner 幂等、登录/session、approval policy、审计等集成测试）；随后源码编译 Go preview-worker 并运行 Rust/Go preview Worker 差分测试；不替代 Go Server 验收 | `server-rs/**`、Go preview Worker（`server/cmd/preview-worker/**`、`server/internal/preview/**`）、`protocol/**`、根 `Dockerfile`、根 `.dockerignore` |
| Cross-component E2E (`e2e`) | 同一 job 内顺序执行：(1) `make test-e2e`：真实 Go Server（源码构建）+ Connector + 可控 Host，分别跑 PostgreSQL（经 `DSH_CONNECT_E2E_DATABASE_URL` 连预置 service 容器）和 SQLite；(2) 源码编译 Go Server 二进制与 Rust Server 二进制，运行 `dsh-connect-infrastructure` 的 `go_differential` 测试：登录/严格错误/prompt/重放/桌面配对/session.list/transcript/model.catalog/model.select/附件/generated-expert/interaction 等差分，以及 Rust 写入后 Go 接管凭据与幂等结果的 Go 回滚；(3) `Run Rust cross-component E2E (active surface)`：复用已编译的 Rust Server 二进制 + PostgreSQL 18 + Connector + 可控 Host 跑现役跨组件 E2E（显式跳过 TODO 排除的退役 Expert 段，口径见下文专节） | `server/**`、`server-rs/**`、`connector/dsh-plugin/**`、`protocol/**`、根 `Dockerfile`、根 `.dockerignore` |
| Admin (`admin`) | 类型检查、组件测试、生产构建、Chromium Playwright；失败时上传报告 artifact | `apps/admin/**`、`protocol/**` |
| Mobile JS (`mobile`) | ESLint、TypeScript、单元测试、iOS/Android JS bundle 导出 | `apps/mobile/**`、`apps/mobile-shared/**`、`protocol/**` |
| HarmonyOS Static Checks (`harmony`) | ESLint、TypeScript、单元测试 | `apps/mobile-harmony/**`、`apps/mobile-shared/**`、`protocol/**` |
| Website (`website`) | 类型检查、组件测试、静态导出及资源校验 | `website/**` |
| Docker Smoke (`docker`) | 先做静态 Compose 校验步骤 `Validate Compose configurations`：对 `docker-compose.server.yml` 和 `docker-compose.server-rs.yml` 分别运行默认 profile 与 `--profile office-preview` 的 `docker compose config -q`；步骤用隔离的空 `--env-file` 做插值，并临时创建空 `.env` 满足 `preview-worker` 的 `env_file` 声明（若工作区已存在 `.env` 则直接失败拒绝覆盖，退出时清理临时文件），不读取也不依赖开发者本地 `.env` 或 `server-rs/config.toml`，也不启动容器。随后构建 Rust Server 主镜像并做临时 PostgreSQL 18 + TOML API/migration 启动、健康检查、未授权 401 与 Owner 登录、非 root 和附件卷可写 Smoke；再构建独立 Rust `preview-worker` 镜像做健康检查及真实 LibreOffice DOC→PDF 转换；最后运行 `scripts/ci/compose-smoke.sh` 做真实 Compose 栈冒烟（`server-rs` + `office-preview` profile + `admin` + 临时 PostgreSQL 18，详见下文专节）。该 job `timeout-minutes` 为 60（为 `server-rs/Dockerfile` 与 `apps/admin/Dockerfile` 独立镜像构建预留时间） | `Dockerfile`、`.dockerignore`、`docker-compose.server.yml`、`docker-compose.server-rs.yml`、`server/**`、`server-rs/**`、`apps/admin/**`、`protocol/**` |

`apps/mobile-shared/` 同时触发主线 Mobile 和 HarmonyOS。根 `Dockerfile` 与 `.dockerignore` 同时命中 `server_rs`、`e2e` 和 `docker` 过滤，因此 Rust 镜像或构建上下文配置变化不会漏跑 Rust workspace、Go/Rust 差分与 Go 回滚验证。ent 一致性只是 `Server` job 内的条件步骤，Rust Admin 等 PG 集成测试包含在 `server_rs` 的 workspace 测试中，Go/Rust 差分与 Go 回滚是 `Cross-component E2E` job 的后半段步骤，都不是独立 job。

**Go 回滚与 Go 镜像事实**：当前 CI/CD 不构建也不发布 Go Server Docker 镜像。Go 回滚验证只在 `Cross-component E2E` job 中通过 `go -C server build -o "$RUNNER_TEMP/dsh-connect-go" ./cmd/server` 从源码编译出临时 Go Server 二进制，再与 Rust Server 二进制对同一 PostgreSQL 实例做差分和接管测试；它不依赖、也不证明存在任何可用于容器回滚的 Go 镜像。

### Cross-component E2E：Rust 现役面步骤（`Run Rust cross-component E2E (active surface)`）

该步骤在 `Cross-component E2E` (`e2e`) job 内执行，**直接复用前置 `Build both Server binaries` 已构建的 `${{ runner.temp }}/rust-target/debug/dsh-connect-server`**（设 `DSH_CONNECT_E2E_SERVER_BINARY` 后测试脚本不再执行 `go build`），通过 `npm --prefix connector/dsh-plugin run test:e2e` 运行 `connector/dsh-plugin/test/server-e2e.ts`。

- **数据库与启动模式**：job `env` 已设 `DSH_CONNECT_REQUIRE_PG: '1'`；步骤自身显式设置 `DSH_CONNECT_TEST_DATABASE_DIALECT=postgres`、`DSH_CONNECT_E2E_SERVER_TOML=1`、`DSH_CONNECT_E2E_SKIP_RETIRED_EXPERT=1`，并在同一 PostgreSQL 18 service 容器上先用 `psql` 新建独立空库 `dsh_connect_e2e_rust`（不占用 Go E2E 的 `dsh_connect_e2e` 或差分用的 `postgres` 库），由 Rust Server 在 TOML `api_enabled = true`、`run_migrations = true` 下从空库执行 migration 启动。脚本自动清理临时 Server、Connector 与状态目录。
- **`DSH_CONNECT_E2E_SKIP_RETIRED_EXPERT=1` 边界**：
  - 仅接受字面量 `'1'`（其他非空值直接报错退出），且仅允许与 `DSH_CONNECT_E2E_SERVER_TOML=1` 同用（TOML 模式本身要求预编译二进制、`DSH_CONNECT_TEST_DATABASE_DIALECT=postgres` 与 `postgres://` URL）；不满足条件在启动 Server 前 fail-closed。
  - 只跳过 `server-rs/TODO.md`「用户明确排除的 5 个退役 Expert 接口」中本脚本实际覆盖的 **2 个 Mobile 退役接口墓碑断言**（Go 保留返回 `method_not_supported` 的墓碑路由，Rust 按边界既不注册业务路由也不注册墓碑路由）：
    1. `GET /v1/mobile/devices/{deviceId}/experts`
    2. `POST /v1/mobile/sessions/{sessionId}/expert/prompt`
  - 跳过时脚本启动即打印跳过名单，JSON 汇总写入 `skippedRetiredExpert` 数组并移除对应 `coverage` 项；未开启开关时 `skippedRetiredExpert` 为空数组且完整执行原断言。其余 3 个 Admin 退役写接口（`approve`/`reject`/`withdraw`）本就不在 `server-e2e.ts` 内，不由本步骤声称覆盖。
  - **其余断言一律不动**：包括现役 Generated Expert 目录、精确 revision prompt、重放与 `expert_changed` 拒绝，以及 transcript Expert 展示投影等照常执行。
- **Mobile 事件流就绪屏障**：原脚本 `mobileEvents.open()` 只等 WebSocket HTTP 101 升级完成，随后立即发 `GET /model` 与 `POST /model`。Rust 在升级后于 `run_stream` 内重新做 Mobile token 鉴权与 `allow_read` PG 校验再发 `session.follow`，Host follow 在 `open()` 后约 9ms 才建立；未等就绪时 `model.select` 常在 Host follow 建立前完成，`model/selection` 事件被 Host fixture 丢弃（本地实测 10 次中 7 次非退役超时）。现与脚本 Bootstrap `/v1/events/ws` 等待 `session.snapshot` 的做法一致，在 `mobileEvents.open()` 后增加 `await mobileEvents.waitFor((message) => message.type === 'follow.result')` 就绪屏障（不修改、不放宽任何断言；Go 与 Rust 都在 Connector 完成 `session.follow` 后才下发 `follow.result`）。
- **本地实测与边界（诚实口径）**：本地隔离原生 PostgreSQL **18.3**（macOS x86_64）+ `server-rs/target/debug/dsh-connect-server` + 可控 Host 实测：开启开关连续 **10/10 通过**；未加就绪屏障前为 3/10 通过（7 次均超时于 `model/selection` WS 断言）；Go 预编译二进制默认路径（不开关）PostgreSQL 与 SQLite 均通过；Connector `npm test` 442 项单测与 `typecheck` 通过。GitHub `ubuntu-24.04` runner 上的真实 `e2e` job 尚未在 GitHub Actions 实际运行，首次云端结果以后续 CI 为准。可控 Host E2E 不等于真实 DSH 安装/启停/升级/卸载/真实 Agent 验收，也不代表 Rust 已获生产替换资格。

### Docker Smoke：真实 Compose 栈冒烟（`scripts/ci/compose-smoke.sh`）

Compose 冒烟步骤为 `Smoke test the Compose stack and graceful shutdown`，在独立 `preview-worker` LibreOffice 冒烟之后执行 `bash scripts/ci/compose-smoke.sh`（`PLATFORM` / `BUILDPLATFORM` 均为 `linux/amd64`）。它只验证现有 Rust/Admin 镜像与 Compose 配置，不修改也不改变 Go 命令、Go 构建或发布物语义（CI 仍不构建或发布 Go Server 镜像），所有 GitHub Action 仍固定完整 commit SHA 且未改动。

1. **mktemp 隔离与测试秘密（不读仓库 `.env` / `config.toml`）**：
   - 脚本以 `umask 077` 起步，用 `mktemp -d` 创建本次专属目录 `$WORK`（权限改为 `0711`，属主可写可读、其他用户只能穿越不能列目录），把仓库的 `docker-compose.server-rs.yml` 与 `server-rs/config.example.toml` 复制进 `$WORK`，从不读取仓库根的 `.env` 或 `server-rs/config.toml`（Docker build context 的 `.dockerignore` 也本就排除这两者）。
   - 用 `python3` `secrets` 现场生成随机测试秘密：写入 `$WORK/.env`（`0600`，供 `--env-file` 与 `preview-worker` 的 `env_file: .env` 使用）的 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`、`COMPOSE_SMOKE_PG_PASSWORD`，以及回环临时端口变量 `DSH_CONNECT_HTTP_BIND=127.0.0.1`、`DSH_CONNECT_HTTP_PORT=0`（Docker 分配临时端口，避免与 runner 其他服务冲突，宿主机端口通过 `docker compose port` 获取实际值）和 Admin 对应的 `DSH_CONNECT_ADMIN_HTTP_PORT=0`。
   - `$WORK/server-rs/config.toml` 从复制的 `config.example.toml` 覆盖已有顶层键（缺失键补齐）生成，并用 `tomllib` 校验语法与值：开启 `api_enabled=true`、`run_migrations=true`、`attachments_mode="readwrite"`（`attachment_dir="/data/attachments"`）、随机密码 Owner 引导、`listen_addr="0.0.0.0:8787"`，并配置 `preview_worker_url="http://preview-worker:8788"` 和与 `.env` 相同的 `preview_worker_token`。文件设为 `0444` 使容器内非 root 用户 `app`（UID 10001）可读，而其余含 token 的响应/临时文件保持 `0600`。
   - `$WORK/docker-compose.ci-override.yml`（`0600`）为每个服务设置本次随机项目名对应的 `container_name` 和 Server/Admin 专属镜像 tag（`lxyapp/dsh-connect-rs:ci-compose-<hex>`、`lxyapp/dsh-connect-admin:ci-compose-<hex>`），将 `build.context` 覆盖回仓库 checkout 绝对路径（`dockerfile` 分别保持 `server-rs/Dockerfile`、根 `Dockerfile` `target: preview-worker`、`apps/admin/Dockerfile`），并加入 `postgres` 服务（`POSTGRES_IMAGE` 默认 `postgres:18-alpine`，带 `pg_isready` healthcheck，只接 `default` 网络、不映射宿主机端口；`server-rs` `depends_on` 它为 `service_healthy`）。模板原有的网络边界保持不变：`preview-internal` 仍 `internal: true`、`preview-worker` 只接该网络、Admin 的 `depends_on` 仍要求 Server `service_healthy`。
   - 每次 `docker compose` 调用都显式传入 `--project-directory "$WORK"`、`--project-name dsh-compose-ci-<hex>`、`--env-file "$WORK/.env"`、两个位于 `$WORK` 的 `-f` 文件和 `--profile office-preview`；配置校验只运行 `config -q`，绝不把插值后的秘密打印到日志。

2. **同步构建、LibreOffice 镜像复用与 `up`**：
   - 依次执行 `config -q` 和 `docker compose pull postgres`。
   - 若前置步骤已构建的 `lxyapp/dsh-connect-preview-worker:ci` 在本地存在（可用 `PREVIEW_WORKER_IMAGE` 指定），override 直接把 `preview-worker.image` 指向它并**跳过 LibreOffice 镜像重建**；仅当该镜像本地不存在（如单独运行脚本）时才通过 `docker compose build ... preview-worker` 补建。
   - Server 和 Admin 镜像直接由 `docker compose build server-rs admin`（或补建预览时的 `... build server-rs admin preview-worker`）同步构建——因为 Compose 已实际构建 `server-rs/Dockerfile` 和 `apps/admin/Dockerfile`，脚本不再额外重复执行裸 `docker build`。随后 `docker compose up -d`。

3. **健康、Server/API 鉴权与登录、Admin 反代和 Worker 检查**：
   - 轮询 `server-rs`、`preview-worker`、`admin` 三个容器直到 Docker `HEALTHCHECK` 全部 `healthy`（默认超时 `HEALTH_TIMEOUT_SECONDS=150` 秒；出现 `unhealthy` 或容器退出立即打印日志失败退出）；再检查宿主机回环端口上 Server 与 Admin 的 `/healthz` 均为 200 且 body 为 `{"status":"ok"}`。
   - Admin 静态与反代：Admin `/` 和深链 `/login` 均返回含 `<div id="root">` 的 SPA 页面；未认证 `GET /v1/admin/users` 在 Server 直连和 Admin Nginx 反代下均为 401；错误密码 `POST /v1/admin/auth/login` 在直连和反代下均为 401。
   - 登录与 Bearer 会话：Server 直连 Owner 登录返回 200，提取 token 后 `GET /v1/admin/auth/me` 返回 200 且 `email` 匹配；经 Admin 反代 Owner 登录返回 200 拿到 token，携带它经反代访问 `/v1/admin/auth/me`（200 且 email 匹配）与 `/v1/admin/users`（200 且 `users` 含 Owner）成功；经 Admin 反代 `POST /v1/admin/auth/logout` 返回 204，随后原 token 访问 `/me` 返回 401（证明反代透传与 Server 吊销均真实生效）。
   - Worker 健康、网络隔离与 token 对齐：容器内 `/healthz` 返回 `ok`，从 `server-rs` 跨 `preview-internal` 访问 `http://preview-worker:8788/healthz` 返回 `ok`；断言 `preview-worker` 只挂载一个以 `_preview-internal` 结尾的网络且该 Docker network `Internal=true`；再从 `server-rs` 容器对 `http://preview-worker:8788/convert` 做 `/convert` Bearer 差分探测——无 token 返回 `401`、错误 token 返回 `401`，而匹配 token + 合法扩展名 `doc` + busybox `wget --post-data` 默认的 form Content-Type 返回 `415`（根据 Worker handler 顺序，`doc` 不会触发 `preview_unsupported` 415，因此该 415 必然是已通过 Bearer 鉴权和扩展名校验后的 `octet_stream_required`）。这证明跨容器网络与 `preview_worker_token` / `DSH_CONNECT_PREVIEW_WORKER_TOKEN` 一致；真实 LibreOffice DOC→PDF 转换仍由前置独立 Worker 冒烟步骤负责，避免在 Compose 里重复转换成本。

4. **优雅停机断言（`docker compose stop` / `down`）**：
   - 先单独对 Server 计时执行 `docker compose stop server-rs`（不传 `-t`，使用 Compose 文件的 `stop_grace_period: 60s`），随后检查：容器 `Running=false`、`ExitCode` 明确 `!= 137`（未被 SIGKILL）且 `== 0`（干净退出）、`OOMKilled=false`、墙钟停机耗时严格小于 `SERVER_STOP_BUDGET_SECONDS`（默认 **45s**，对应 Rust Server `SHUTDOWN_BUDGET=45s`，在 60s grace 预算内留 15s 余量），并且 `docker logs` 含 `"shutdown signal received; stopping admission"` 优雅停机日志。
   - 再计时执行 `docker compose stop` 停止其余服务（默认预算 `REMAINING_STOP_BUDGET_SECONDS=60s`），最后执行 `docker compose down --volumes --remove-orphans` 并断言 `docker compose ps -aq` 为空。

5. **`trap` 清理安全策略**：
   - `trap` 绑定在 `EXIT` 及 `INT`/`TERM`（信号分别转为退出码 130/143）上，入口先解除 trap 防止重入；失败时先打印 `docker compose ps` 和 `docker compose logs --no-color --tail 200` 诊断，再执行幂等 `docker compose down --volumes --remove-orphans --timeout 30`（容错 `|| true`）。
   - 额外按本次随机项目的精确标签 `com.docker.compose.project=dsh-compose-ci-<hex>` 兜底清理残留容器（`docker rm -f -v`）、网络（`docker network rm`）和卷（`docker volume rm`），只匹配本项目标签。
   - 镜像清理只 `docker image rm` 本次运行专属的 `server-rs`/`admin` `ci-compose-<hex>` tag，以及**仅当本脚本因镜像缺失而自己构建**时的 `preview-worker` tag；复用的前置 `:ci` LibreOffice 镜像、PostgreSQL 及其他共享/base 镜像一律保留，**绝不执行任何全局 `docker system/image/volume/network prune`**。最后只删除匹配 `*/dsh-compose-smoke.*` 的本次 mktemp 目录。

6. **本地运行要求与本次验证口径（诚实声明）**：
   - 本地真实运行：`bash scripts/ci/compose-smoke.sh`（需要 Docker Compose v2、`curl`、Python ≥ 3.11 的 `tomllib`，脚本兼容 macOS 自带 Bash 3.2；会在本机真实构建并启动 Compose 容器）。脚本所有相对配置、`env_file` 与 Compose `.env` 解析都落在 `$WORK`，因此即使本机仓库根存在 `.env` 或 `server-rs/config.toml` 也不会被读取。
   - **真实执行记录**：独立 Colima 中运行 `bash scripts/ci/compose-smoke.sh` 已通过：Server/Admin/Worker 三镜像真实构建成功，三个服务均 healthy，直连/反代登录、鉴权、logout 与 Worker 内部网络/token 校验通过，Server 以 exit 0 在 358ms 内优雅停止且非 137，Compose 全部容器/网络/卷清理。此前已通过 `bash -n`、YAML 解析、actionlint 与 14 组 mock 故障流程。GitHub `ubuntu-24.04` runner 上的真实 Compose job 尚未运行，首次云端结果仍以后续 CI 为准。

### Required CI Gate

`CI Gate`（job id `gate`，`if: always()`）始终运行，`needs` 包含 `changes` 及其余全部 10 个检查 job，并调用 `scripts/ci/check-gate.sh` 判定：`changes` 必须为 `success`；未选中的组件允许为 `skipped`，已选中的组件必须为 `success`；变更检测失败或任何已选中任务失败都会使 Gate 失败。

仓库设置中应把 **`CI Gate`** 配置为 `main` 的必需状态检查（若对 `develop`、`v0.4` 启用分支保护，同样只应要求 `CI Gate` 而非各组件任务），而不是分别要求所有可能按路径跳过的组件任务。

## 3. Rust Server + Worker 镜像发布

根 Dockerfile 的主 Server 镜像与独立 `preview-worker` 镜像均使用 Rust 构建，不再包含 Go Server 工具链或发布物。当前发布流水线不构建也不发布 Go Server Docker 镜像；CI 中的 Go 回滚仅使用源码编译的临时 Go Server 二进制做验证，不存在随本流程产出的 Go 镜像回滚制品。Admin 不内嵌于 Server 镜像，继续使用独立 Nginx 容器；Rust Server 的完整业务兼容与生产替换资格仍以专项验收为准。

工作流：`.github/workflows/release-server.yml`。

### dry-run

在 Actions 页面手动运行 **Release Server**，输入形如 `0.1.5` 的版本。工作流会：

1. 确认当前 commit 的 `CI Gate` 已成功。
2. 构建 `linux/amd64` Server 与独立 preview-worker 候选镜像。
3. 使用临时 PostgreSQL 18、TOML API 配置和 migration 运行 Rust Server 容器 Smoke Test，并通过 Worker `/healthz` 与真实 DOC→PDF 转换验证预览镜像。
4. 不登录 Docker Hub、不推送镜像、不创建 GitHub Release。

### 正式发布

1. 确认目标 commit 已合入 `main` 且 CI 成功，并完成真实功能发布门槛。
2. 选择未被使用的版本，创建受保护标签，例如 `server-v0.1.5`。
3. 标签工作流先构建和 Smoke Test，随后在 `release` Environment 等待审批。
4. 审批后的发布 job 会构建、加载并再次 Smoke Test；随后给**同一组已测试本地镜像**添加标签并推送：
   - `lxyapp/dsh-connect:0.1.5` 与 `lxyapp/dsh-connect-preview-worker:0.1.5`
   - 两个仓库各自的 `sha-<完整 commit SHA>`
   - 稳定版本额外更新两个仓库的 `latest`
5. 工作流记录 image ID 和两个镜像推送后的 digest，并创建同名 GitHub Release；预发布 Release 显式标记为 prerelease 且不设为 Latest。

同一组件的发布工作流全局串行，不能并行覆盖默认通道。稳定版本会读取当前 `latest` 镜像的 OCI 版本标签并阻止 SemVer 回退；当前无版本标签的旧镜像需要首次发布审批人工确认基线，本流程生成的新镜像均带版本标签。预发布版本（如 `0.2.0-rc.1`）不会更新 Docker `latest`。版本标签应按不可变制品管理，不要重复使用已发布版本号。

**此流程只发布镜像，不更新任何 Server 生产主机。** 主机部署仍需单独确认目标、数据库备份、迁移兼容性和回退方案。

## 4. Connector npm 发布

工作流：`.github/workflows/release-connector.yml`。

### 版本准备

在独立发布提交中同步 `package.json` 和 lockfile，例如：

```sh
cd connector/dsh-plugin
npm version 0.1.8 --no-git-tag-version
npm test
```

提交并合入后，以 `connector-v0.1.8` 标签触发发布。标签版本必须与 `connector/dsh-plugin/package.json` 完全一致。

### dry-run 与正式发布

手动 **Release Connector** 只运行 CI Gate 检查、版本一致性检查、Connector 测试和 `npm pack --dry-run`，不会读取 npm Token 或发布包。

标签发布会经过 `release` Environment 审批，随后：

- 稳定版本使用 npm dist-tag `latest`；预发布版本使用 dist-tag `rc`。
- 发布前读取当前 dist-tag 并按 SemVer 比较，禁止旧版本或同版本覆盖默认通道；同一组件的发布工作流全局串行。
- 使用 `NPM_TOKEN` 和 npm provenance 发布。
- 发布后查询 registry，确认对应版本可见。

npm 版本不可覆盖。如果发布在 registry 已成功但后续确认步骤失败，不要盲目重发或换版本；先核对 registry 与工作流日志，再人工处理。

## 5. CLI 二进制打包与发布

CLI（`dsh-connect`，crate `dsh-connect-cli`）的分发由本地可复现打包目标与独立发布工作流组成：

- 本地打包：`make package-cli`（默认构建 `rustc -vV` 报告的 host target）或别名 `make package-cli-host`，底层调用 `scripts/ci/package-cli.sh`。
- 发布工作流：`.github/workflows/release-cli.yml`（`Release CLI`）。
- 版本来源：`dsh-connect-cli` 使用 `version.workspace = true`，Cargo package 版本取自 `server-rs/Cargo.toml` 的 `[workspace.package] version`（当前 `0.4.1`，整个 Rust workspace 共享该版本号）。发布或 dry-run 输入的版本必须与 Cargo package 版本完全一致，否则 `verify` job 和打包脚本都会直接失败。
- 标签格式：`cli-v<SemVer>`（如 `cli-v0.4.1`、`cli-v0.4.1-rc.1`）。触发过滤为 `cli-v*`，复用的 `scripts/ci/release-version.sh cli` 强制校验严格 SemVer（`MAJOR.MINOR.PATCH`，可带无数字前导零的 prerelease 后缀）并输出 `version`、`stable`、`tag`。

### 包内容、可复现性与本地产物路径

每个 `<target>` 包（默认输出到 `.tmp/cli-package/`，可用 `CLI_PACKAGE_DIR` 覆盖；归档内根目录固定为 `dsh-connect-<version>-<target>/`）内包含一个根目录和其中恰好 6 个文件（无子目录或其他文件）：

```text
dsh-connect-<version>-<target>/
├── dsh-connect      # release 二进制，0755；cargo build --release --locked，仅默认 feature（不含 test-support）
├── LICENSE          # 仓库根 LICENSE
├── NOTICE           # 仓库根 NOTICE
├── TRADEMARK.md     # 仓库根 TRADEMARK.md
├── CLI.md           # server-rs/CLI.md
└── SHA256SUMS       # 覆盖上述前 5 个文件的 SHA256 清单（按文件名排序）
```

压缩包外的 `SHA256SUMS`（位于 `CLI_PACKAGE_DIR` 或 GitHub Release 附件中）覆盖该目录下的所有 `dsh-connect-*.tar.gz`：本地单 target 构建时含对应 target 的 `.tar.gz`；GitHub Release 上的统一 `SHA256SUMS` 覆盖全部 3 个平台 `.tar.gz`。

可复现性实现（`scripts/ci/package-cli.sh`）：

- 只打包显式给定的 6 个文件（`--no-recursion`），顺序固定且按 `LC_ALL=C` 排序，不遍历目录里的随机文件，也不包含随机临时目录名。
- 归一化元数据：`TZ=UTC touch -t 197001010000.00` 将 mtime 固定为 epoch `0`，`uid/gid = 0`，`uname/gname` 为空，`--format ustar`。
- macOS 上探测并传入 `--no-mac-metadata --no-xattrs` 且设置 `COPYFILE_DISABLE=1`，避免 bsdtar 写入 `._*` AppleDouble 或扩展属性；gzip 使用 `gzip -n -9` 去掉压缩头中的文件名和时间戳。
- 不污染源码目录：Cargo 构建产物在已忽略的 `server-rs/target/<target>/release/`，包暂存与默认输出都在已忽略的 `.tmp/`（或用户指定的 `CLI_PACKAGE_DIR`）。同一源码、同一 target 目录/工具链下重复打包在本机已验证 `.tar.gz` 字节一致；跨机器、跨工具链不承诺 bit-identical。

### 目标矩阵与真实执行边界

| 矩阵 label | Rust target | runner label | 构建与 Smoke 行为 | 当前验证状态 |
|---|---|---|---|---|
| `macos-arm64` | `aarch64-apple-darwin` | `macos-15`（Apple Silicon arm64） | 原生 release 构建；在 runner 上原生执行 `--version`/`--help` smoke；内外层 SHA256SUMS 校验 | **未执行**（本机不是 arm64，GitHub 矩阵未运行） |
| `macos-x64` | `x86_64-apple-darwin` | `macos-15`（arm64，交叉编译 target） | 通过 `rustup toolchain install 1.100.1 --target x86_64-apple-darwin` 交叉编译；若 runner 上 `arch -x86_64 /usr/bin/true` 成功（Rosetta 2 可用）则执行 `--version`/`--help` smoke，否则跳过执行并用 `lipo -archs` 验证 `x86_64`；内/外层 SHA256SUMS 始终校验 | **未执行**（未在 `macos-15` runner 构建或运行；Rosetta 分支未实测） |
| `linux-x64` | `x86_64-unknown-linux-gnu` | `ubuntu-24.04`（x64） | 原生 release 构建；在 runner 上原生执行 `--version`/`--help` smoke；内外层 SHA256SUMS 校验；`publish` 下载后再次原生 smoke Linux 二进制 | **未执行**（本机为 macOS，本次未使用 Docker/Linux 环境，CI 未运行） |

为什么 `macos-x64` 在 `macos-15` 上交叉编译，而不是直接用原生 Intel 标签：

- GitHub 已于 2025-12 退役 `macos-13`（退役标签会排队直到超时，不能使用）。当前原生 Intel macOS 标签是 `macos-15-intel`。
- 本仓库 `CI` 的 `Workflow Lint` 固定使用 `actionlint@v1.7.7`，该版本的内置标签列表早于 `macos-15-intel`，直接写 `macos-15-intel` 会报 `label "macos-15-intel" is unknown` 并使 `full` CI 失败。本切片未改动 `ci.yml` 或全局 actionlint 配置，因此选择 `macos-15`（arm64）+ `rustup target` 交叉编译 `x86_64-apple-darwin`（CLI 的 C/ASM 依赖只有 `ring`，`keyring` 在 macOS 走系统 Security framework，Apple SDK 支持双架构链接）。
- 交叉编译包在 CI 中至少完成架构（`lipo -archs`）和 SHA 校验；`--version`/`--help` 是否真实执行取决于 runner 的 Rosetta 2 可用性，日志与 `$GITHUB_STEP_SUMMARY` 不会把跳过执行写成已实测。后续若把 CI actionlint 升级到 `>= v1.7.8`（或显式配置标签），可改为 `macos-15-intel` 原生构建并原生 smoke。
- 不包含 Linux arm64（`ubuntu-24.04-arm`）、Windows 或 musl 静态构建：本切片未验证这些 runner/工具链组合，不生成也不宣称支持对应安装包。

**本切片本地实际执行与未执行清单（诚实口径）**：

- 本机环境：`Darwin x86_64`（Rust host triple `x86_64-apple-darwin`，Rust `1.100.1`）。
- 已在本机真实执行：`make package-cli`、`make package-cli-host`（因沙箱限制使用仓库内 `CARGO_HOME=.tmp/cargo-home` 与默认 `server-rs/target`，均不触碰源码文件）；产物 `.tmp/cli-package/dsh-connect-0.4.0-x86_64-apple-darwin.tar.gz` 的 `--version`（输出 `dsh-connect 0.4.0`）与 `--help` smoke、解压后内层 `SHA256SUMS` 与外层 `SHA256SUMS` 校验、两次构建归档 SHA256 字节一致性对比、`CLI_EXPECTED_VERSION` 不匹配拒绝测试、`bash -n scripts/ci/*.sh` 与对 `release-cli.yml` 每个 `run` 块的 `bash -n`、`actionlint` v1.7.7 全量检查（通过）、YAML 解析。`shellcheck` 本机未安装，未单独运行。
- 未执行：`release-cli.yml` 的任何 GitHub Actions job（含 dry-run）、上述三个 CI 矩阵目标在各自 runner 上的构建/运行、macOS arm64 与 Linux x64 二进制在本机的构建或运行、任何 tag 推送、`release` Environment 审批或 GitHub Release 创建。本流程也未执行 Apple Developer 代码签名/公证。

### 本地安装与校验方法

```sh
# 1) 本地构建 host 包（默认输出 .tmp/cli-package/；不会把包写进源码目录）
make package-cli
# 或使用显式 host 别名 / 自定义输出目录：
# make package-cli-host
# make package-cli CLI_PACKAGE_DIR="$PWD/bin/cli-dist"

# 2) 在包输出目录校验压缩包 SHA256
cd .tmp/cli-package
shasum -a 256 -c SHA256SUMS      # macOS；Linux 用：sha256sum -c SHA256SUMS
```

从 GitHub Release 下载安装时（把 `<version>` 和 `<target>` 换成对应值，例如 `0.4.1` 与 `aarch64-apple-darwin`、`x86_64-apple-darwin`、`x86_64-unknown-linux-gnu`）：

```sh
version=0.4.1
target=aarch64-apple-darwin   # 按本机架构选择
mkdir -p dsh-connect-install && cd dsh-connect-install
# 用浏览器或 gh release download cli-v${version} -p '*.tar.gz' -p 'SHA256SUMS' 下载两个文件后：
shasum -a 256 -c SHA256SUMS   # Linux: sha256sum -c SHA256SUMS

tar -xzf "dsh-connect-${version}-${target}.tar.gz"
cd "dsh-connect-${version}-${target}"
shasum -a 256 -c SHA256SUMS   # 复核包内二进制与文档；Linux: sha256sum -c SHA256SUMS

# 安装到用户目录（或加 sudo 装到 /usr/local/bin）
mkdir -p "$HOME/.local/bin"
install -m 0755 dsh-connect "$HOME/.local/bin/dsh-connect"
"$HOME/.local/bin/dsh-connect" --version
"$HOME/.local/bin/dsh-connect" --help
```

注意：二进制目前未做 Apple 代码签名/公证，macOS 首次运行可能受 Gatekeeper 策略限制；校验 SHA256 只证明文件未被篡改，不能替代对来源的信任判断。安装后连接 Server 仍需按 `server-rs/CLI.md` 的 §2/§3 配置（`--server` 或 `DSH_CONNECT_URL`、凭据与 TLS 参数）；从仓库根通过 `make run-cli` 运行时 Makefile 会导出 `.env`，而直接运行安装后的二进制只读取当前进程环境变量。

### dry-run 与正式发布

**dry-run（不发布）**：在 Actions 页面手动运行 **Release CLI**，输入 `version`（如 `0.4.1`，必须等于 Cargo package 版本）。工作流会：

1. `verify` job（`ubuntu-24.04`）：调用 `scripts/ci/release-version.sh cli "$MANUAL_VERSION"` 校验 SemVer；用 `cargo metadata --format-version 1 --locked --no-deps` 校验 `dsh-connect-cli` Cargo 包版本与输入一致；调用 `scripts/ci/verify-ci-gate.sh` 要求当前 commit 最近一次 `CI Gate` check run 为 `completed`/`success`。
2. `build` 矩阵：安装 Rust `1.100.1` 与对应 target，执行 `make package-cli`（`CLI_EXPECTED_VERSION` 再次强制版本一致），产出 `.tar.gz` 与 `SHA256SUMS` 并以 `actions/upload-artifact@v7`（固定 SHA）上传为 workflow artifacts `cli-macos-arm64`、`cli-macos-x64`、`cli-linux-x64`（保留 14 天）。
3. `publish` job 的 `if: github.event_name == 'push'` 条件不成立，整个发布 job 跳过：不创建 GitHub Release、不读取发布凭据、不推送任何 tag。

**版本准备（打标签前）**：`dsh-connect-cli` 与 Rust workspace 共享版本。修改 `server-rs/Cargo.toml` 的 `[workspace.package] version`（跨 0.x minor 版本升级时还需同步 `[workspace.dependencies]` 中 `dsh-connect-*` path 依赖的 `version` 约束）后，先在 `server-rs/` 运行不带 `--locked` 的 `cargo check -p dsh-connect-cli` 以同步更新 `Cargo.lock`（其中 `dsh-connect-cli` 等条目版本会变），提交 `Cargo.toml` 与 `Cargo.lock` 并确认该 commit 的 `CI Gate` 成功（分支 push 或在该 commit 上手动触发 `CI` 均可产生 `CI Gate` check run）。打包和发布全程带 `--locked`，`Cargo.lock` 未同步会直接失败。

**正式发布（仅 tag `cli-v*` push）**：

1. 维护者在已验证 commit 上创建并推送受保护标签，例如 `git tag cli-v0.4.1 && git push origin cli-v0.4.1`（仅在明确决定发布时执行；本切片未执行）。
2. `verify` 与三平台 `build` 矩阵通过（包含 CI Gate 检查、版本一致性、包构建、Smoke 与 SHA 校验）后，`publish` job 进入 `environment: release` 等待人工审批。job 权限仅 `permissions: contents: write`（顶层默认 `contents: read`、`checks: read`），认证使用 `${{ github.token }}`（作为 `GH_TOKEN` 传给 `gh`），无需额外 PAT Secret。
3. 审批通过后，`publish`（`ubuntu-24.04`）：
   - 用 `actions/download-artifact@v8`（完整 commit SHA）按 `pattern: cli-*` 分别下载三个 workflow artifact（不合并目录），逐个运行 `sha256sum -c SHA256SUMS` 验证外层哈希。
   - 检查恰好存在 3 个预期 `.tar.gz`（`aarch64-apple-darwin`、`x86_64-apple-darwin`、`x86_64-unknown-linux-gnu`），逐个解压并复核包内 `SHA256SUMS`，并在 `ubuntu-24.04` 上对 Linux x64 二进制实际执行 `--version`/`--help`。
   - 生成覆盖全部 3 个 `.tar.gz` 的统一 `SHA256SUMS`。
   - **稳定版本**（`stable=true`，无 `-` 后缀）：列出仓库内非草稿、非预发布且 tag 以 `cli-v` 开头的历史 Release 版本（排除 `server-v`/`connector-v`，避免被仓库全局 `latest` 误判；同时排除带 `-` 后缀的 tag），用 `sort -V` 取最高版本并调用 `scripts/ci/require-newer-version.mjs` 要求候选版本严格更高，防止 `latest` 回退或同版本覆盖（无历史稳定版时视为首个基线，由 `release` 审批确认）。随后 `gh release create "$tag" ... --title "CLI $version" --generate-notes --latest`。
   - **预发布版本**（`stable=false`，如 `0.4.1-rc.1`）：执行与 `release-server.yml` 一致的 `--prerelease --latest=false` 语义，只创建 prerelease Release，绝不标记为 Latest、也不触发稳定版本检查。
   - 发布附件为 3 个 `.tar.gz` 加统一 `SHA256SUMS`；`concurrency: release-cli` 且 `cancel-in-progress: false` 保证同一时刻只有一个 CLI 发布流程运行。

GitHub Release 与 tag 按不可变发布物管理，不要复用已发布版本号。若 `gh release create` 中途失败，先检查 Release 是否已部分创建及附件列表，人工核对清理后再处理，不要直接盲目重跑覆盖。**此流程只发布 GitHub Release 和 CLI 压缩包，不安装到任何主机、不更新 Server、不发布 Homebrew/npm 包，也不替代真实 Server 写命令闭环与真实 OS keyring 手工验收。**

## 6. Website 手动部署

工作流：`.github/workflows/deploy-website.yml`。

1. 手动运行 **Deploy Website**，选择已经通过 CI 的 commit。
2. 保持 `dry_run=true` 时只运行 Website 测试、构建和静态产物校验，不连接远程主机。
3. 确认需要上线后，设置 `dry_run=false`。
4. `production-website` Environment 审批通过后，工作流才会获得部署配置并：
   - 再次确认该 commit 的 `CI Gate` 成功。
   - 配置独立 SSH 私钥和预置的 host public key。
   - 通过 `make website-deploy` 构建、备份、上传、解压并检查关键文件。
   - 对首页、用户手册、图标、Sitemap 和实际 `_next` 资源执行 HTTPS Smoke Test。
   - 删除 runner 上的部署私钥。

部署沿用现有行为：远程旧站点先备份，新文件覆盖同名文件，但不删除远程独有的旧文件，也不是原子目录切换。需要回退时使用 `WEBSITE_BACKUP_DIR` 中对应时间的压缩包人工恢复，并重新执行线上 Smoke Test。

## 7. 必需的 GitHub 配置

### 分支与标签保护

- `main` 要求通过 PR 合入，并要求 `CI Gate` 成功。
- 建议要求分支在合入前与 `main` 保持最新。
- 仅允许维护者创建 `server-v*`、`connector-v*` 和 `cli-v*` 发布标签。

### Environments

- `release`：Docker Hub、npm 与 CLI GitHub Release 正式发布，配置维护者人工审批。
- `production-website`：Website 生产部署，配置维护者人工审批。

### Secrets

| Secret | 用途 |
|---|---|
| `DOCKERHUB_USERNAME` | Docker Hub 用户名 |
| `DOCKERHUB_TOKEN` | 仅具有目标镜像所需权限的访问令牌 |
| `NPM_TOKEN` | 仅具有 `@lxyapp/dsh-connect` 发布所需权限的 npm Token |
| `WEBSITE_REMOTE` | Website 部署用户和主机 |
| `WEBSITE_REMOTE_DIR` | 远程站点目录 |
| `WEBSITE_BACKUP_DIR` | 远程备份目录 |
| `WEBSITE_SSH_PRIVATE_KEY` | 仅用于 Website 部署的 SSH 私钥 |
| `WEBSITE_SSH_HOST_KEY` | `known_hosts` 格式的主机名和 SSH host public key |

真实凭据只写入对应 Environment 的 Secrets，不写入仓库、Issue、PR、日志或 `.env.example`。`WEBSITE_SSH_HOST_KEY` 必须预先可信地核对，不能在部署时通过 `ssh-keyscan` 直接信任未知主机。

## 8. 本地验证

```sh
# Shell 与 workflow 静态检查（actionlint 需单独安装）
bash -n scripts/ci/*.sh
actionlint .github/workflows/*.yml

# CLI host 包构建、Smoke 与 SHA256 校验（输出在 .tmp/cli-package/，不发布）
make package-cli
(cd .tmp/cli-package && shasum -a 256 -c SHA256SUMS)   # Linux: sha256sum -c SHA256SUMS

# 构建并验证 Rust Server 镜像（临时 PostgreSQL 18 + TOML API/migration）；只创建临时容器和卷
bash scripts/ci/docker-smoke.sh

# 真实 Compose 栈冒烟（server-rs + office-preview + admin；使用独立 mktemp 目录与测试秘密，会真实构建/启动容器）
bash scripts/ci/compose-smoke.sh

# Connector 包内容与发布前构建，不上传 npm
(cd connector/dsh-plugin && npm pack --dry-run)

# Website 测试与静态产物检查，不连接生产主机
npm --prefix website run check
npm --prefix website run build
```

GitHub Actions 固定到完整 commit SHA；`.github/dependabot.yml` 每周分组检查 Actions 更新。更新 Action 时仍需审查变更并运行完整 CI。

## 9. 验证边界

- Mobile JS bundle 不等于 Xcode/Gradle 原生构建或真机验收。
- HarmonyOS 静态检查不等于 HAP 构建、安装或真机验收。
- Connector 的可控 Host E2E 不等于真实 DSH 安装、启停、升级、卸载和 Agent 执行。
- Docker Smoke 使用临时 PostgreSQL 18、TOML migration 和 Owner 登录；其中真实 Compose 冒烟已在独立 Colima 实测通过，覆盖 `server-rs` + `office-preview` + `admin` 的健康检查、直连/反代鉴权与登录、Worker 网络/token 可达与优雅停机（非 137 SIGKILL、45s 预算内），不替代完整业务验收、移动端配对链路、公网 TLS 终止验收、生产数据库备份或回退演练。GitHub Actions 云端尚未实测。
- Website dry-run 不证明 SSH 凭据或线上部署已验收；只有明确关闭 dry-run 并完成审批后才会连接生产主机。
- CLI 本机 host 包构建与 smoke 只覆盖当前开发机（本切片为 `x86_64-apple-darwin`）；不等于 macOS arm64、macOS x64 交叉包或 Linux x64 包已在对应系统实测。`macos-x64` 在 Rosetta 2 不可用时只验证架构和 SHA256，不执行二进制。CLI 二进制未做 Apple 代码签名/公证，分发产物也不包含 Windows 或 Linux arm64。CLI dry-run 通过不等于 `release` Environment 审批、稳定版本防回退查询或真实 GitHub Release 上传已验收（publish 仅 tag push 运行）。

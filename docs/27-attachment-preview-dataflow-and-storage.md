# 附件与预览：数据流向、存储持久化与过期机制（代码现状）

> 整理日期：2026-12-27
> 性质：**按当前仓库代码逐条核实的现状参考文档**，与早期设计/分阶段实施记录 [06-mobile-attachments-design.md](./06-mobile-attachments-design.md) 互补。
> 当本文与旧设计稿的示意图或注释不一致时（例如附件索引是否落盘、blob TTL 是否真的清理），以本文标注的代码位置为准。

---

## 0. 核心结论（TL;DR）

1. **Connector（桌面 DSH 插件，常被称作“DSS 插件”）从不直接连接预览 Worker（`preview-worker`）。** 文件字节链路是：桌面文件 → Connector 读取 → HTTPS 上传到**主 Server** 存为 blob → 主 Server 需要转 PDF 时才通过**内网 HTTP** 把字节 POST 给 `preview-worker`。
2. **真正持久化附件的是主 Server 的磁盘附件目录（Docker 卷），不是预览 Worker，也不是数据库字节列。**
   - 原件 blob：`<attachment_dir>/<sha256前2位>/<sha256>`（Docker 内默认 `/data/attachments`）。
   - Office 派生 PDF：`<attachment_dir>/previews/<key前2位>/<key>.pdf`。
   - PostgreSQL 只存元数据与索引（`session_attachments`、`attachment_blobs` 表），**不存文件字节**。
   - `preview-worker` **完全无状态、无数据库、不挂附件卷**：只在临时目录（Compose 中为 tmpfs 内存盘 `/tmp`）转换，任务结束（无论成功/失败/取消）立即删除整个临时目录。
3. **“过期时间”目前只有数据库字段，没有自动清理。** 配置中的 `attachment_ttl_seconds`（默认 **7 天**）和硬编码行 TTL `ATTACHMENT_ROW_TTL`（**30 天**）都只用于写入 `session_attachments.expires_at` 和 Admin 展示；当前代码**没有后台 GC 删除过期的 blob、行或 `previews/*.pdf`，读取路径也不检查 `expires_at`**。因此时间久了，只要磁盘卷没被外部删除，文件仍原样留在主 Server 附件卷里，且可正常下载/预览。
4. **元数据与字节严格分离，路径不出桌面。** 手机只持有不透明 `attachmentId` 和手机 Bearer Token；桌面绝对路径只留在 Connector 的**内存索引**里；字节永远走独立 HTTPS 二进制端点，不走 WSS/JSON RPC（避开 64 KiB 帧上限）。

---

## 1. 组件角色与运行形态

| 角色 | 代码位置 | 在附件链路里的职责 | 当前默认形态 |
|---|---|---|---|
| **DSH 会话事实源** | 桌面 DSH Host（Session Log、`ctx.workspaceFiles`、`ctx.attachments`、`ctx.fileUploads`） | 保存会话事件与原始文件；提供受控读文件/读消息附件接口 | 桌面 DSH `^0.4.0-alpha.1` |
| **桌面 Connector 插件** | `connector/dsh-plugin/`（npm 包 `@lxyapp/dsh-connect`） | 从会话事件提取附件声明（不含路径下发）、维护内存索引、鉴权、按命令读字节并通过 HTTPS 上传/下载主 Server | TypeScript 插件，随桌面 DSH 加载，主动出站 WSS + HTTPS |
| **主 Server** | `server-rs/crates/adapter/src/attachments.rs`、`attachment_preview.rs` | 元数据学习入库、鉴权与状态机、下发 `session.attachment.fetch`、接收/存储 blob、直出 PDF/原件、调用 Worker 并缓存派生 PDF | Rust Server + PG 18 |
| **预览 Worker** | `server-rs/crates/preview-worker` | 仅做 Office → PDF 转换（LibreOffice Headless），无状态、无 DB、不持久化 | Rust 二进制 `dsh-connect-preview-worker`；可选 Compose profile `office-preview` |
| **移动端** | `apps/mobile/`（iOS/Android，Expo SDK 58）、`apps/mobile-harmony/`（鸿蒙，SDK 55 + RNOH） | 渲染附件卡、按需下载原件或 `/preview` PDF、有界轮询 202、本地缓存 + ETag 重验、本地阅读器渲染、显式保存导出 | 两个独立壳；通用类型/部分纯逻辑在 `apps/mobile-shared/` |

部署隔离要点（`docker-compose.server.yml`、`docker-compose.server-rs.yml`）：

- 主 Server 挂载持久命名卷 `/data/attachments`（`dsh-connect-attachments` 或 `dsh-connect-rs-attachments`），同时接入 `default` 网络和 `preview-internal` 网络。
- `preview-worker` 只属于 `office-preview` profile，**只接入 `internal: true` 的 `preview-internal` 网络**（无外网、边缘 Nginx 不接入、不发布宿主机端口）。
- `preview-worker` 容器配置：`init: true`、`read_only: true`（只读根文件系统）、`tmpfs: /tmp:size=512m,mode=1777`、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`HOME=/tmp`。

---

## 2. 总体数据流向图

```text
┌──────────────────── 桌面 DSH 所在机器 ────────────────────┐
│ DSH Session Log / 工作区文件 / Host 附件库                 │
│   │（1. 会话事件声明文件：present / dsh_im_return_file /   │
│   │      image|file 内容块 / 本地 Markdown 图片链接）       │
│   ▼                                                       │
│ Connector 插件 (@lxyapp/dsh-connect)                       │
│   · AttachmentIndex（纯内存 Map：att_id → 路径/ref + 基线） │
│   · 策略：workspace realpath 边界、敏感名、拒 symlink、20MiB│
│   │（3. 收到 WSS 命令 session.attachment.fetch 后读字节）  │
└───┼───────────────────────────────────────────────────────┘
    │ (2) transcript 元数据：attachmentId/name/mime/bytes/state
    │     （Server 收到响应后 learn_transcript 写入 PG）
    │ (4) 原件字节上传：POST /v1/connector/attachments/{att_id}
    │     （HTTPS application/octet-stream，Bearer deviceToken）
    ▼
┌──────────────────── 主 Server（Rust 默认）────────────────┐
│ PostgreSQL 18：session_attachments / attachment_blobs     │
│ 磁盘附件卷 attachment_dir（Docker 内 /data/attachments）：  │
│   · 原件 blob：<sha[:2]>/<sha>                             │
│   · 派生 PDF：previews/<key[:2]>/<key>.pdf                 │
│                                                           │
│ (5a) PDF / 图片 / 文本：直接读原件 blob 返回               │
│ (5b) Office 且 previews 未命中：后台任务（并发≤4）         │
│      POST {preview_worker_url}/convert                    │
│      （内网 HTTP，Bearer preview_worker_token，原件字节）  │
└───┬──────────────────────────────────────▲────────────────┘
    │ (5b) POST /convert 原件字节           │ 200 PDF（no-store）
    ▼                                      │
┌──────────────────── preview-worker ──────┴────────────────┐
│ 无数据库、无附件卷；tmpfs /tmp/dsh-connect-preview-<rand>/ │
│   source.<ext> → soffice --headless --convert-to pdf       │
│   → 读 source.pdf 返回 → TempDir Drop 删除整个临时目录     │
└───────────────────────────────────────────────────────────┘

手机 App：只用 attachmentId + 手机 Bearer Access Token 访问主 Server
  · 点卡片 → GET /v1/mobile/attachments/{id}[/preview]
  · 202 fetching / converting → 按 Retry-After 有界轮询（总预算 120s）
  · 200 → 校验大小/PDF 魔数 → 写 App 私有 cache → 本地阅读器渲染
  · 重开已有缓存 → 带 If-None-Match 重新鉴权，仅 304 复用本地副本
```

---

## 3. 全链路分阶段详解

### 3.1 阶段一：附件声明与索引（元数据进手机，路径留桌面）

#### 3.1.1 四类声明来源与 ID 规则

Connector 在投影 transcript 时扫描 DSH 会话事件（`attachment-extract.ts`、`host-session-adapter.ts`）：

1. `deliverables/presented`（DSH `present` 工具交付，`source='deliverable'`）。
2. 白名单工具 `dsh_im_return_file` 的 `tool/call` + 非错误 `tool/result`（`source='tool'`）。
3. 持久 `user/message` 等消息里的 `image` / `file` 内容块（`source='message'`，记录 DSH `sha256:...` 持久引用 `reference`，仅留在 Connector 内部）。
4. 助手正文里的本地 Markdown 图片（即使未 `present`，非外部 URL 且精确落在工作区也视为交付意图，`source='deliverable'`）。

`attachmentId` 计算规则（`connector/dsh-plugin/src/lib/attachment-extract.ts:255`）：

```text
att_ + base64url(sha256(sessionId \0 source \0 seq \0 index))[:24]
```

- 确定性：分页、重取、Connector 重启后同一声明 ID 不变。
- 不含路径/文件名、不跨会话复用（同一文件在不同会话 ID 不同，各自独立授权）。

#### 3.1.2 Connector 内存索引（注意：不落盘）

- `AttachmentIndex`（`connector/dsh-plugin/src/lib/attachment-index.ts:39-78`）是**纯内存 `Map<sessionId, Map<attachmentId, StoredDeclaration>>`**：
  - 路径型声明存 `{ path（绝对路径）, baseline: { dev, ino, size, mtimeNs }, workspaceId, ... }`。
  - 消息型声明存 `{ reference（DSH sha256 引用）, ... }`。
  - **每个 Session 最多 500 条**，超出淘汰最旧项；**不写磁盘**，进程重启后索引为空，靠下一次 transcript 投影重新扫描事件重建。
- 早期设计文档架构图中写过“内存 + 落盘”，当前代码实现只有内存。

#### 3.1.3 声明时安全策略

`evaluateAttachmentPath`（`connector/dsh-plugin/src/lib/attachment-policy.ts:88-131`）顺序执行：

1. 非空、长度 ≤1024、无 NUL、非 `scheme://` URL。
2. 敏感路径黑名单拒绝：`.ssh`、`id_rsa`、`id_ed25519`、`id_ecdsa`、`.aws`、`credentials`、`.env`、`.netrc`、`.npmrc`、`shadow`、`cookies`、`login data`，以及后缀 `.pem/.key/.p12/.pfx`（路径任意段命中都算）。
3. `lstat` 拒绝 final symlink、拒绝非普通文件；`realpath` 解析真实路径。
4. 必须位于 `workspaceRoot` 的 `realpath` 内，除非桌面配置显式开启 `allowOutsideWorkspace`。
5. 大小不超过 `maxBytes`（默认 **20 MiB**，Connector 侧 `DSH_CONNECT_MAX_ATTACHMENT_BYTES` 可调）。
6. 返回 `FileBaseline`（dev/ino/size/mtimeNs），供后续拉取时做防换包比对。

策略拒绝也会生成附件声明（带 `state='failed'` 或 `'unavailable'` 与 `errorCode`），让手机能展示原因而不是静默丢文件。

#### 3.1.4 挂载到消息与主 Server 学习入库

- Connector 将声明挂到**同一 turn 的最后一条 assistant 文本消息**；若该 turn 无 assistant 文本，则合成一条 `role='assistant'`、`delivery: true` 的虚拟消息挂载。
- Markdown 正文中的图片/文件链接仅在精确匹配当前 turn（或窗口中途开始时的候选集）且无歧义时改写为 `dsh-attachment://<attachmentId>`；DSH 原始 Session Log 不变。
- 手机请求 `GET /v1/mobile/sessions/{id}/transcript` 时，Server 经 WSS 向 Connector 发 `session.transcript`，收到结果后调用 `AttachmentService.learn_transcript`（`server-rs/crates/adapter/src/sessions.rs:1482`、`attachments.rs:407`）：
  - 跳过 `source == 'upload'` 的行，防止桌面声明伪造/覆盖手机上行记录。
  - 写入 PG `session_attachments`：初始 `state` 取 `known`/`failed`/`unavailable`，`expires_at = now + 30天`（`ATTACHMENT_ROW_TTL`）。
  - 冲突更新时**不覆盖 Server 侧状态与摘要**：`ready`/`fetching` 不回退，普通 `known` 不覆盖已有 `failed`；已有 `sha256` 时 `bytes` 以 `attachment_blobs` 实际长度为准。
  - 最后用 DB 里的 `state`、`error_code`、`sha256`、`mime`、`bytes` 覆盖消息中的 `attachments[]` 再返回手机。

### 3.2 阶段二：手机点击附件——端点与格式策略

#### 3.2.1 两端壳的端点差异（重要）

| 文件类型 | iOS / Android 主线（`apps/mobile`） | 鸿蒙壳（`apps/mobile-harmony`） | 手机端大小上限 |
|---|---|---|---|
| 图片（png/jpg/webp/gif 等） | `GET /v1/mobile/attachments/{id}`（`expo-image` 带 Bearer 加载，`cacheKey = sha256 ?? attachmentId`） | 同左 | Server `max_attachment_bytes`（默认 20 MiB） |
| MD / Markdown | `GET /v1/mobile/attachments/{id}`（原件）→ `MarkdownText` | 同左 | App 限 **2 MiB** |
| TXT / JSON / LOG | `GET /v1/mobile/attachments/{id}`（原件）→ 只读文本视图 | 同左 | App 限 **2 MiB** |
| HTML / HTM / `text/html` | 下载原件读文本 → `AttachmentHtmlPreview`（本地 WebView `source.html`，拦截外部导航，不注入凭据） | 下载原件读文本 → WebView `source.html` | App 限 **2 MiB** |
| **PDF** | **`GET /v1/mobile/attachments/{id}`（原件端点）**，`react-native-pdf` 本地阅读 | **`GET /v1/mobile/attachments/{id}/preview`**（Server 对 PDF 直出原件） | 主线 App 限 **20 MiB**；鸿蒙 PDF 常量上限 **50 MiB**（受 Server 上限约束） |
| **Office**（doc/docx/ppt/pptx/xls/xlsx） | **`GET /v1/mobile/attachments/{id}/preview`** → 本地 `react-native-pdf` | **`GET /v1/mobile/attachments/{id}/preview`** → 本地 `react-native-pdf` | App 对预览 PDF 限 **50 MiB** |
| 其他不支持格式（如 ZIP） | 打开统一查看器显示“暂不支持应用内预览”，保留“保存原文件” | 同左 | 原文件下载 ≤20 MiB |

为什么 PDF 在主线和鸿蒙走不同端点：
- 主线 `attachmentPreviewSpec`（`apps/mobile/src/lib/attachment-preview.ts:112-139`）给 `pdf` 返回 `source: 'original'`，只有 `office` 返回 `source: 'preview'`；`attachment-document.ts:88-90` 按 `spec.source` 选 `buildAttachmentUrl` 或 `buildAttachmentPreviewUrl`。
- 鸿蒙 `attachmentDocumentKind`（`apps/mobile-harmony/src/lib/attachment-documents.ts:63`）把 PDF 和 Office MIME 都映射为 `'pdf'`，而 `buildAttachmentDocumentUrl`（同文件 `:90-98`）对 `kind === 'pdf'` 一律拼 `/preview`。
- Server 的 `/preview` 端点本身支持 PDF 直出（见 3.5.1）。

#### 3.2.2 查看器触发原则

- 附件卡在列表里默认只展示文件卡，**不预先拉字节**；只有用户点开查看器（Modal mount）才发起下载。
- 图片进入全屏分页图片查看器；文档进入独立文档查看器，不与图片混排翻页。
- 原文件“保存/导出”走单独的 `downloadOriginalFile`（`GET /v1/mobile/attachments/{id}` 原件字节，非派生 PDF），再通过 Android SAF、iOS 系统导出面板或鸿蒙 `DocumentViewPicker` 保存到用户选择的系统目录。

### 3.3 阶段三：主 Server 鉴权与拉取状态机（`fetching`）

`/preview` 和原件下载共用 `authorize_mobile_attachment` + `ensure_mobile_attachment_ready`（`server-rs/crates/adapter/src/attachments.rs:203-379`）：

1. **鉴权顺序（全部 fail-closed）**：
   - 验证手机 `Authorization: Bearer <accessToken>` → 失败 `401`。
   - `attachments_mode != "off"` → `off` 时返回 `404`（伪装成功能未开启）。
   - `attachmentId` 格式合法 → 不合法 `400`。
   - 按 id 查 `session_attachments` 行 → 不存在 `404`。**归属参数只取自行记录，不信任手机 query/body**。
   - 以行上的 `device_id` + `workspace_id` 校验当前用户对 `read` 权限（`reads.allow_read`）→ 无权 `403`。
   - 粘性错误直接失败：`attachment_too_large` 返回 `413`；`attachment_unavailable`（桌面判定）/ `attachment_changed` / `attachment_denied` 返回 `409` 或 `404`（见 `writeAttachmentFailure`）。`attachment_unknown` 不再粘住后续请求，允许在 Connector 重建索引后重试。
2. **`/preview` 额外前置检查**（在触发拉取之前）：
   - 格式判断：`is_pdf`（`.pdf` 后缀或 `application/pdf` MIME）；否则查 `office_extension`（扩展名优先，仅当无扩展名时才按 Office MIME 推断；白名单 `doc|docx|ppt|pptx|xls|xlsx`）。
   - 非 PDF 且非 Office → `415 preview_unsupported`（`retryable: false`）。
   - Office 但未配置 Worker → `503 preview_unavailable`（`retryable: false`；注意 PDF 无 Worker 仍可预览）。
   - 声明 `record.bytes > max_preview_bytes`（默认 50 MiB）→ `413 payload_too_large`。
3. **状态机 `ensure_mobile_attachment_ready`**：

```text
known ──GET/preview──▶ fetching ──上传成功──▶ ready
 ▲                      │                       │
 │                      ├─失败(可重试)─▶ failed   │ 读盘发现 blob 丢失
 │                      │                       ▼
 └──────重新 GET────────┴──────────────  failed(unavailable) + attachment_expired
                        （unavailable 也可被重新 GET 触发拉取）

fetching 进行中再来请求 ──▶ 直接返回 202（不重复下发命令）
ready ─────────────────▶ 直接返回记录，不再请求桌面
```

- 触发拉取时：校验 `record.bytes <= max_attachment_bytes`（默认 20 MiB）→ 抢进程内拉取信号量（上限 **64**）→ `begin_fetch` 原子地把 `known/failed/unavailable` 更新为 `fetching`（只有赢家 `spawn_fetch`）。
- 后台任务 `run_fetch`（`attachments.rs:594-683`）通过 Connector WSS transport 下发 `CommandEnvelope`：
  - `method`: `session.attachment.fetch`（`SessionAttachmentFetch`）
  - `params`: `{ "sessionId": ..., "workspaceId": ..., "attachmentId": ... }`（不含路径）
  - `timeout`: **60 秒**（`ATTACHMENT_FETCH_TIMEOUT`）
  - 写审计 `attachment.fetch`（`started` / `failed`），只记元数据不记正文。
- 本轮 HTTP 立即返回 **202 Accepted**（`Retry-After: 1`、`Cache-Control: no-store`）：
  - `/preview`：`{"state":"fetching","retryAfterMs":1000}`
  - 原件下载：同走 `attachment_pending` 与 `Retry-After: 1`
- Server 启动时会调用 `recover_fetches()`：把上次进程遗留的所有 `fetching` 行重置回 `known` 并清 `error_code`，避免 Server 重启导致永久卡在 `fetching`。

### 3.4 阶段四：Connector 读文件并上传到主 Server

代码位置：`connector/dsh-plugin/src/lib/host-session-adapter.ts:1158-1179`、`attachment-fetch.ts:90-210`、`runtime.ts:272-332,389-438`；Server 接收端 `server-rs/crates/adapter/src/attachments.rs:1072-1319`。

#### 3.4.1 Connector 侧步骤

1. **收 WSS 命令**：Connector 主动出站建立的 WSS 收到 `session.attachment.fetch`（桌面不开任何入站 HTTP 端口）。
2. **二次权限与参数校验**：`#authorizeSession(sessionId, 'read', params.workspaceId)` 再验桌面 grant；`attachmentId` 必须匹配 `^att_[A-Za-z0-9_-]{8,64}$`；未装配附件通道报 `method_not_found`。
3. **查内存索引并在缺失时恢复**：`AttachmentIndex.get(sessionId, attachmentId)` 找不到时先重建一次当前 Session 的 transcript 与附件声明，然后重试；仍找不到才返回 `attachment_unknown`。这覆盖 Connector 重载后内存索引清空的冷启动窗口，不再要求手机先手工刷新 transcript。
4. **防换包与策略复查**（路径型 `deliverable`/`tool`）：
   - `isSensitivePath` 再次拒绝敏感名（`attachment_denied`）。
   - `lstat` 读当前 `FileBaseline` 与声明时 `baselineMatches`（dev/ino/size/mtimeNs 全等）→ 文件被替换/修改报 `attachment_changed`；文件消失报 `attachment_unavailable`。
   - 当前大小超 `maxBytes` 报 `attachment_too_large`。
5. **通过 Host 服务读字节（不直接用 Node `fs` 读）**：
   - 路径型：先以 `workspaceFiles.scopeOf(sessionId)` 取得 DSH 解析并授权的 `{ sessionId, roots }`，再调用 `workspaceFiles.readBytes(scope, { path }, {})`（走 DSH `maxFileBytes` 完整文件上限而非 2 MiB 窗口限制；检查 `result.eof === true` 确保读完整）。Connector 不手工拼装 `WorkspaceFileScope`。
   - 消息型：`ctx.attachments.readImage(ref)` 或 `attachments.readFileStream(ref)` 流式拼字节，Host 内部校验内容摘要与长度；字节数必须与声明 `bytes` 一致。
   - 同一 `attachmentId` 的并发 fetch 共享 `#inFlight` 中的同一个 Promise，只读盘和上传一次。
6. **HTTPS 二进制上传到主 Server**（不走 WSS JSON，因此不受 64 KiB RPC 帧限制）：

```http
POST {serverUrl}/v1/connector/attachments/{attachmentId}
Authorization: Bearer <桌面 deviceToken>
Content-Type: application/octet-stream
X-DSH-Attachment-Session: <sessionId>
X-DSH-Attachment-Bytes: <字节数>
X-DSH-Attachment-Sha256: <小写 hex sha256>

<原始文件二进制字节>
```

> 凭证区分：这里用的是 **Connector 的 `deviceToken`**（Server 只存其 hash）；不是手机 Access Token，也不是 `preview_worker_token`。

#### 3.4.2 主 Server 接收与落盘

1. 校验 `attachments_mode != "off"`、`att_` id 正则、`deviceToken` 有效。
2. 查 `session_attachments` 行并校验：
   - `record.device_id == identity.device_id`（不能替别的桌面填附件）；
   - `record.source != "upload"`（桌面声明不能覆盖手机上行记录）；
   - `X-DSH-Attachment-Session` 等于行上的 `session_id`。
3. 校验 `X-DSH-Attachment-Bytes` 非负且 `<= max_attachment_bytes`，流式读取 body（超过上限即拒绝 `413`），比对实际长度与声明一致，重算 sha256 并与 `X-DSH-Attachment-Sha256` 相等（不符均 `409`/`413`）。
4. 原子写盘 `write_blob`：目标 `<attachment_dir>/<sha[:2]>/<sha>` 已存在则直接复用；否则建父目录（`0700`）→ 写 `.upload-<rand>` 临时文件（`0600`）→ `sync_all` → 原子 `rename` 到目标路径。
5. 写 PG `attachment_blobs`（`ON CONFLICT (id) DO UPDATE SET last_used_at`），再 `complete_fetch` 把 `session_attachments` 更新为 `state='ready', sha256=..., bytes=...`。
6. 记录审计 `attachment.ready`，并通过 WSS 向该桌面会话广播事件 **`attachment.ready`**（`data: {attachmentId, bytes, sha256}`），让手机立即刷新/重新请求，而不必干等下一次轮询。
7. 若 Connector 命令最终报错或成功返回但行未变 `ready`，Server 用 `fail_fetch_if_fetching` 标记失败——只在仍是 `fetching` 时生效，**不会把并发中已被另一个上传置为 `ready` 的行覆盖成失败**。

### 3.5 阶段五：主 Server 预览编排（PDF 直出 / Office 转 PDF）

代码位置：`server-rs/crates/adapter/src/attachment_preview.rs`、`server-rs/crates/infrastructure/src/preview.rs`。

#### 3.5.1 PDF 直出

`state` 已为 `ready` 后：

- 校验 `record.sha256` 为合法 64 位 hex，读取 `<attachment_dir>/<sha[:2]>/<sha>` 字节并**重算 sha256 与记录比对**（不一致返回 500 `attachment digest mismatch`）。
- 若文件不存在（磁盘 blob 丢失）：把行标记为 `failed` / `attachment_expired`，返回 `unavailable`（见第 5 节）。
- 校验 `bytes.len() <= max_preview_bytes`（默认 50 MiB），`touch_blob` 刷新 `attachment_blobs.last_used_at`。
- 返回 `200 OK`：
  - `Content-Type: application/pdf`
  - `Content-Disposition: inline`
  - `X-Content-Type-Options: nosniff`
  - `Cache-Control: private, max-age=300`
  - `ETag: "<sha256>"`（若请求带 `If-None-Match` 匹配则返回 `304 Not Modified` 空体，同样带 ETag 与缓存头）

#### 3.5.2 Office 派生 PDF 缓存与转换编排

- **缓存键公式**：

  ```text
  key = hex( sha256( originalSha256 + "\0" + "libreoffice-pdf-v1" ) )
  ```

  其中常量 `CONVERTER_VERSION = "libreoffice-pdf-v1"`；key 不含扩展名，同一文件内容无论以 docx 还是无扩展名声明，只要 `sha256` 相同就共用同一个派生 PDF。

- **缓存路径**：`<attachment_dir>/previews/<key前2位>/<key>.pdf`。**不写任何数据库表**，`session_attachments` 状态机也不记录转换中状态（转换中只存在 Server 内存 flight registry）。
- **非阻塞轮询语义（`office_preview`）**：
  1. 先查 `previews/` 缓存文件：存在、是普通文件、大小在 `(0, max_bytes]`、以 `%PDF-` 开头 → 直接 `Ready` 返回（`ETag: "<key>"`），**不读取源 blob，也不 touch 原 blob**。若缓存损坏（空文件/非 PDF 魔数）则顺手删除该缓存文件并走重转。
  2. 查内存 `flights`（HashMap，上限 `MAX_PREVIEW_FLIGHTS = 1024`）：
     - 已有同 key `Running` → 返回 `Converting`（合并并发，不重复启动转换）。
     - 已有同 key `Failed`（失败记录在内存保留 `FAILED_FLIGHT_TTL = 30s`）→ 移除该失败项并返回一次对应错误；之后的显式请求可重新发起转换（**无后台自动重试循环**）。
     - 无 flight 但锁内复查磁盘缓存已存在 → 直接读缓存返回。
     - 否则登记 `Running` flight 并在 `TaskTracker` 里 spawn 后台任务 `run_conversion`，立即返回 `Converting`。
- **HTTP 响应映射**：
  - `Converting` → `202 {"state":"converting","retryAfterMs":1000}` + `Retry-After: 1` + `Cache-Control: no-store`。
  - `Ready { bytes, key }` → 校验 key 格式、大小与 `%PDF-` 魔数 → `200 application/pdf`，`ETag: "<key>"`、`Cache-Control: private, max-age=300`、`nosniff`、`inline`，支持 `If-None-Match` → `304`。
  - `WorkerNotConfigured` → `503 preview_unavailable`（`retryable: false`）。
  - `Unavailable`（如飞行表满 / 关停中）→ `503 preview_unavailable`（`retryable: true`）+ `Retry-After: 1`。
  - `TooLarge` → `413 payload_too_large`。
  - `Failed` → `409 preview_failed`（`retryable: true`，供用户手动点重试）。

#### 3.5.3 主 Server 后台转换任务（`run_conversion`）

代码：`server-rs/crates/infrastructure/src/preview.rs:525-708`：

1. 抢转换信号量 `convert_permits`（Rust 主 Server 上限 `MAX_PREVIEW_CONCURRENCY = 4`）；拿到许可后再查一次缓存避免重复网络转换。
2. 从磁盘读取源 blob `<attachment_dir>/<sha[:2]>/<sha>`，检查大小 ≤ `max_bytes` 并重算 sha256 与文件名比对；读取失败/摘要不符则任务失败。
3. 通过 `reqwest` 调用 Worker（禁用系统代理 `.no_proxy()`、禁跟随重定向、连接超时 `min(timeout, 10s)`、总超时 `timeout` 默认 **90s**）：

```http
POST {preview_worker_url}/convert
Authorization: Bearer <preview_worker_token>
Content-Type: application/octet-stream
X-DSH-Preview-Extension: <doc|docx|ppt|pptx|xls|xlsx>

<源 blob 完整字节>
```

   - 只传**白名单扩展名**，不传展示文件名、桌面路径或 `attachmentId`。
   - 主 Server 从 TOML `preview_worker_token` 读取独立预览共享密钥，Worker 从 `DSH_CONNECT_PREVIEW_WORKER_TOKEN` 读取同一密钥；它与桌面 `deviceToken`、手机 Token 完全独立。

4. 要求 Worker 返回 `200`，流式读取响应并累计不超过 `max_bytes`（默认 50 MiB），校验非空且 `%PDF-` 开头。
5. 原子写缓存 `write_cache_atomic`：在 `previews/<key[:2]>/` 下创建 `.preview-<pid>-<seq>`（`create_new`，权限 `0600`，目录 `0700`）→ 写入并 `sync_all` → 原子 `rename` 为 `<key>.pdf`；失败时清理临时文件。
6. 转换真正成功后调用 `attachments.touch_blob(original_sha256, now)` 刷新源 blob 的 `last_used_at`（缓存命中不刷新，且 touch 失败不影响主流程）。
7. 外层有 `tokio::time::timeout(inner.timeout, work)` 兜底与 `inner.cancellation` 取消（Server 关停时取消所有任务并等待回收）。

### 3.6 阶段六：preview-worker 内部处理（用完即毁）

代码位置：`server-rs/crates/preview-worker/src/worker.rs:117-164,216-343`、`converter.rs:32-260`、`config.rs`。

#### 3.6.1 入口校验顺序

`POST /convert` handler（`worker.rs:216`）严格按以下顺序拒绝：

1. `Authorization: Bearer`：对 token 做 SHA256 后常量时间比较（`ct_eq`）；不符 → `401 unauthorized`。
2. `X-DSH-Preview-Extension` 必须在 `["doc","docx","ppt","pptx","xls","xlsx"]` 中（**小写精确匹配**，主 Server 传值已转小写）→ 不符 `415 preview_unsupported`。
3. `Content-Type`（去参数并 trim）必须等于 `application/octet-stream` → 不符 `415 octet_stream_required`。
4. `Content-Length`（若提供且可解析）超过 `DSH_CONNECT_MAX_PREVIEW_BYTES`（默认 50 MiB）→ `413 preview_too_large`。
5. `DefaultBodyLimit::disable()` 关闭 axum 默认 body 限制，改由业务流式限长精确控制。

`GET /healthz` 无需鉴权，返回 `200 text/plain`、正文 `ok\n`、`Cache-Control: no-store`；其余路径 404、错误方法 405。

#### 3.6.2 临时目录与 LibreOffice 进程

1. 计算总截止时间 `deadline = now + DSH_CONNECT_PREVIEW_TIMEOUT`（默认 **90s**）。在 `deadline` 内抢并发信号量槽位（`DSH_CONNECT_PREVIEW_CONCURRENCY` 默认 **2**，**排队也消耗同一个超时预算**；排队超时返回 `504 conversion_timeout`）。
2. 用 `tempfile::Builder::new().prefix("dsh-connect-preview-").tempdir()` 在系统临时目录创建随机目录：
   - 裸机：系统 `TMPDIR` / `/tmp` 下。
   - Compose 容器：`/tmp` 是 512 MiB **tmpfs 内存盘**，且根文件系统只读，所以只可能写在这里。
3. 在截止时间内把 HTTP body 流式写入 `<临时目录>/source.<ext>`（`create_new`、权限 `0600`），累计超 `max_bytes` 拒绝 `TooLarge`，空文件拒绝 `EmptyInput`。
4. 在该目录下创建私有 `profile/` 目录（`0700`）作为 LibreOffice 独立用户配置目录，执行**无 Shell** 子进程（`converter.rs:227-260`）：

```text
soffice --headless --nologo --nodefault --nofirststartwizard --nolockcheck \
  -env:UserInstallation=file://<临时目录>/profile \
  --convert-to pdf --outdir <临时目录> <临时目录>/source.<ext>
```

   - `soffice` 路径由 `DSH_CONNECT_PREVIEW_SOFFICE` 指定，或依次查找 `soffice`、`libreoffice`（含 `/` 的相对路径先转绝对路径并防止 `ErrDot` 当前目录解析）。
   - 子进程环境变量最小白名单：`HOME=<临时目录>/profile`、`TMPDIR=<临时目录>`、`SAL_DISABLE_OPENCL=1`，外加非空的 `PATH`、`LANG`。**绝不继承 `DSH_CONNECT_PREVIEW_WORKER_TOKEN` 或其他 Worker 秘密环境变量。**

5. **超时 / 断连 / 关停清理**：
   - 子进程放入独立进程组（`ProcessGroupGuard`）。发生超时、取消（含 HTTP 请求 future 被丢弃/客户端断连触发的 `CancelRequestOnDrop`）或异常退出时，向**整个进程组发 SIGKILL**（不只杀 `oosplash` 直接子进程，孙进程也一起杀）并 `child.wait()` 回收。
   - 后台转换任务持有 `_permit`（并发槽）和 `_directory`（`TempDir`）直到清理完成才释放，避免“槽位已复用但旧 LibreOffice 还在跑”。
   - 读取 `<临时目录>/source.pdf` 校验非空、≤ `max_bytes`、`%PDF-` 魔数，以 `200 application/pdf`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store` 返回给主 Server。
6. **销毁**：函数返回（成功或任何错误分支）时 `TempDir` Drop 自动删除整个 `dsh-connect-preview-<rand>` 目录（含输入 `source.<ext>`、`profile/` 和输出 `source.pdf`）。Worker 没有任何持久化目录或数据库写入，容器重启 tmpfs 也全部清空。
7. 日志不打印 Token、文档内容、展示文件名或路径；转换错误对主 Server 也是通用错误，统一映射为 `preview_failed`。

### 3.7 阶段七：手机端轮询、校验与缓存重验

代码位置：`apps/mobile/src/lib/attachment-document.ts`、`attachment-preview.ts`、`attachment-original.ts`、`components/attachment-document-preview.native.tsx`。

- **202 有界重试**：
  - 解析 body `retryAfterMs` 或 `Retry-After`（秒），夹在 **`250ms ~ 5000ms`**（默认 1000ms）。
  - 终止条件：`attempt >= 121` 或累计耗时 `>= 120_000ms`（2 分钟），触发 `preview_timeout` 提示用户手动重试。正常 90s 转换预算在此之内。
  - 关闭预览 / 切换附件触发 `useEffect` cleanup → `AbortController.abort()` 取消请求与 sleep；单次 HTTP 请求（含读 body）超时 **30s**。
- **响应校验后才入缓存**：
  - `200`：校验 `Content-Length`（如有）与声明大小/上限一致 → 内存读 bytes → 校验字节数 ≤ 上限、`source === 'original'` 时字节数与 `attachment.bytes` 一致、PDF 文件校验 `%PDF-` 魔数 → 写入 `<fileName>.<seq>.tmp` 临时文件 → 校验临时文件 → 原子 `move` 到目标缓存文件 → 写 `.etag` 边车文件。
  - 注意：PDF 预览派生文件的 ETag 是缓存 key（64 位 hex 带引号），`normalizeAttachmentETag` 只接受 `"<64位小写hex>"`。
- **缓存复用必须经授权 304（不允许断网直接用旧缓存）**：
  - 本地有合法缓存文件和 ETag 时，重开仍发请求并带 `If-None-Match: <etag>`。
  - 只有收到 **`304`** 且本地文件再次校验通过、缓存代数（`cacheGeneration`）未变时才使用本地副本。
  - `200` 用新字节替换缓存；**`401` / `403` 立即清空整个文档预览缓存目录**；网络错误/断网直接报错展示重试，不展示旧内容。
- **本地缓存清理时机**：
  - `401`/`403`（文档或原文件下载各自清理对应目录）。
  - 退出登录、登录被替换、切换 Server 或账号清理时，`mobile-session-provider.tsx` 的 `bestEffortClearAttachmentDocuments()` 同时清理 `Paths.cache/attachment-documents` 和 `Paths.cache/attachment-originals`（best-effort）。
  - 系统可能清理 App 的 cache 目录；用户已显式导出到系统目录的文件不受上述清理影响。

### 3.8 补充链路：手机上行附件 → 进入 DSH → 再投影为可预览附件

手机不仅接收桌面文件，也可拍照/选相册/选文件随 prompt 发送（`docs/06` 第 20 节、代码 `attachments.rs:686-934`、`connector/dsh-plugin/src/lib/prompt-attachments.ts`）：

1. 手机选择后立即后台 `POST /v1/mobile/sessions/{sessionId}/attachments?deviceId=...&workspaceId=...`（需 `attachments_mode = "readwrite"` 且用户有 `prompt` scope；`read` 模式返回 404，单文件 ≤ `max_attachment_bytes` 默认 20 MiB）。
2. Server 校验后用 `upload_mime`（字节嗅探 + 扩展名补充）确定 MIME，直接写同一个 `<attachment_dir>/<sha[:2]>/<sha>` blob 和 `attachment_blobs` 行，并插入 `session_attachments`：`source='upload'`、`state='ready'`、`mobile_device_id` 绑定上传手机、`id` 为 Server 生成的 `atu_<rand>`、`expires_at = now + attachment_ttl`（默认 7 天）。返回 `201` 和 `attachmentId`。
3. 手机 `session.prompt` 只携带 `attachments: [{attachmentId}]`（最多 6 项）；Server `prompt_parts` 校验每个 id 属于**同一手机（`mobile_device_id`）、同一桌面、同一 Session、同一 workspace、`source='upload'`、`state='ready'`**，全部通过才下发给 Connector。
4. Connector 用 `deviceToken` 调 `GET /v1/connector/uploads/{attachmentId}` 从 Server 下载字节，调用 Host `fileUploads.uploadImageStream`（支持的图片）或 `fileUploads.uploadStream`（普通文件）得到 DSH 回执 `receiptId`，在 prompt content 中以 `{ type: 'file', receiptId }` 引用。
5. 持久 `user/message` 里的 `image`/`file` 内容块再次被 Connector 投影成 `source='message'`、`att_` 前缀的附件卡；此后任何有 `read` 权限的手机打开它时，走的是**第 3.1～3.7 节的桌面拉取链路**（由 Connector 通过 `ctx.attachments` 读取上传）。`atu_` 上行行本身主要是上传暂存与 prompt 准入凭证。

---

## 4. 文件存在哪里？持久化了吗？（总表）

| 位置 | 具体路径 / 载体 | 存的内容 | 是否持久化 |
|---|---|---|---|
| **桌面工作区 / DSH 附件库**（事实源） | 工作区文件系统路径；Host `ctx.attachments` 存储 | 原始文件 | **是**。dsh-connect 从不删除桌面文件 |
| **Connector 附件索引** | 进程内存 `AttachmentIndex`（JS `Map`） | `att_id → 路径/ref + baseline`（无文件字节） | **否**。不落盘；重启清空；每会话 500 条上限 |
| **主 Server 原件 blob** | `<attachment_dir>/<sha256前2位>/<sha256>`<br>· Docker：`/data/attachments`（镜像 `WORKDIR`），挂命名卷 `dsh-connect-attachments` / `dsh-connect-rs-attachments`<br>· 裸机：代码默认相对路径 `dsh-connect-attachments`，示例 TOML `./dsh-connect-attachments` | 桌面拉取原件 + 手机上行原件（内容寻址、跨附件跨会话去重） | **是（文件系统）**，容器重启/重建不丢（卷不被删的前提下）。文件字节**不进数据库** |
| **主 Server 派生 PDF 缓存** | `<attachment_dir>/previews/<key前2位>/<key>.pdf` | Office 转出的 PDF | **是（文件系统）**，与原件在同一个附件卷里，重启仍在；**无 DB 记录** |
| **PostgreSQL 18** | `session_attachments`、`attachment_blobs` | 元数据：id、device/session/workspace/mobile_device 归属、kind/name/mime/bytes、`sha256`、`state`、`error_code`、`created_at/updated_at/expires_at`；blob 的 `storage_path`、`last_used_at` | **是（数据库）**，但**不存文件字节** |
| **preview-worker** | 系统临时目录 `/tmp/dsh-connect-preview-<rand>/`（容器内为 tmpfs）下的 `source.<ext>`、`profile/`、`source.pdf` | 单次转换的输入、LibreOffice 配置和输出 | **否（纯临时）**。任务结束/失败/取消即删目录；容器重启 tmpfs 全清；无 DB、无附件卷 |
| **手机本地缓存** | `Paths.cache/attachment-documents/server-<hash>-id-<att_id>.<source-v1\|preview-v1>.<ext>`（+`.etag`）<br>`Paths.cache/attachment-originals/server-<hash>-id-<att_id>.original`（+`.etag`）<br>图片：`expo-image` 缓存（`cacheKey = sha256 ?? attachmentId`） | 已下载的原件或派生 PDF | 落在 App 私有 **cache** 目录（App 重启还在，但属缓存可被 OS 清）；每次重开必须 Bearer + `If-None-Match` 拿到 304 才复用；401/403、登出/换号即删 |
| **手机显式保存副本** | Android SAF 目录、iOS“存储到文件”所选位置、鸿蒙 `DocumentViewPicker` 目标 URI | 用户导出的原文件 | **是**，不受 App 缓存清理影响 |

---

## 5. 过期机制与“时间久了它存在哪里”（重点）

### 5.1 名义 TTL 字段 vs 代码实际执行

| 参数 / 常量 | 默认值与配置入口 | 代码里实际用途 | 是否触发删除或拦截 |
|---|---|---|---|
| `attachment_ttl_seconds`（TOML） | 默认 **7 天**（604800 秒），必须 >0 | 只写入**手机上行**行（`source='upload'`）的 `expires_at = created_at + ttl`；以及 Admin 设置接口字段 `attachmentTTLSeconds` | **否**。桌面交付声明不用它；读取、预览、prompt 校验均**不检查 `expires_at`** |
| `ATTACHMENT_ROW_TTL`（代码常量） | 硬编码 **30 天**（`attachments.rs:48`） | 只写入 transcript 学到的声明行的 `expires_at = now + 30天`（每次刷新 transcript 顺延） | **否**。注释本意是“元数据比字节留得更久，过期后手机仍能看到记录和不可用原因”，但当前没有实现字节清理或行过期判断 |
| `Cache-Control: private, max-age=300` | **5 分钟** | HTTP 响应缓存提示 + `ETag` 协商 | 不构成自动过期；App 每次重开都强制重验，401/403 清缓存 |
| Worker 临时文件生命周期 | ≤ `timeout`（默认 **90s**） | 单次 `/convert` 请求处理期 | **真实删除**：请求完成/失败/取消立即删临时目录 |
| Server 内存失败 flight 保留 | **30 秒**（`FAILED_FLIGHT_TTL`） | 给并发请求返回一次失败原因 | 仅内存去重/防风暴，30s 后允许显式重试，不落盘 |

**全仓源码核实结论（2026-12-27）**：

- 没有 `DELETE FROM attachment_blobs` / `DELETE FROM session_attachments` 的清理调用。
- `PgAttachmentStore::get` 只按 `id = ...` 查询，不附加 `expires_at > now` 条件；`authorize_mobile_attachment`、`prompt_parts` 也不判断 `record.expires_at`。
- `previews/` 目录没有任何 TTL、容量或定期扫描删除逻辑；只在读取时发现缓存文件为空 / 非普通文件 / 无 `%PDF-` 魔数时删除该坏文件并重建。派生 PDF 也无引用计数，原 blob 若消失不会触发对应派生 PDF 回收。

### 5.2 直接回答：时间久了它在哪里？

1. **在没有任何外部干预（不手动删文件/删卷、不改 `attachment_dir`）的情况下：**
   - 无论过了 7 天、30 天还是更久，**原件 blob 一直在主 Server 的 `<attachment_dir>/<sha[:2]>/<sha>`（Docker 卷 `/data/attachments`）里，派生 PDF 一直在 `previews/` 里，数据库行也一直在**。
   - 手机任何时候点开，只要还有 `read` 权限且 Access Token 有效，`state='ready'` 就会直接命中 Server 缓存返回，**不会因为超过 7 天/30 天而打不开，也不会重新找桌面拉取**。
2. **preview-worker 上找不到任何“存放久了”的历史文件。** 转换文件只存在于单次请求的几秒～几十秒内，完成后即删。运维在服务器上能找到的所有历史预览 PDF 都在**主 Server 的附件卷 `previews/` 子目录**下。
3. **真正会让手机打不开或触发重新拉取的情形：**
   - **情形 A：主 Server 磁盘上的原 blob 被外部删除/卷丢失/改了 `attachment_dir`**
     - 行原本 `ready`，读取时发现文件打不开 → Server 在 DB 里把行更新为 `state='failed', error_code='attachment_expired'`（`fail_fetch`），当次 HTTP 响应为 **404**，body 为 `{"state":"unavailable","errorCode":"attachment_expired"}`（`missing_blob` 传字面量 `"unavailable"` 给 `attachment_failure`）。因为 `attachment_expired` 不在粘性错误列表中，下一次 GET 读到 DB 的 `failed` 行仍会重新进入 `begin_fetch` 拉取。
     - 下次手机再 GET 原件或触发拉取时，`unavailable` 和这种非粘性 `failed` 允许重新进入 `fetching`，向桌面重拉原件（自愈，前提是桌面原文件仍在且未变）。
     - **孤儿派生 PDF 特例**：Office `/preview` 先查 `previews/<key>.pdf` 再读源 blob。如果**原 blob 被外部删了，但对应 `previews/*.pdf` 还在**，Office `/preview` 仍会正常 200 返回这份旧 PDF；只有派生 PDF 也未命中时，后台 `run_conversion` 读源 blob 失败，返回 `409 preview_failed`。
   - **情形 B：桌面源文件被删、移动或内容被修改**
     - 主 Server 已有 `ready` blob：手机照常读 Server 副本，不受影响。
     - 需要重新向桌面拉取时：Connector 的 `stat` / `baselineMatches` 失败 → 返回 `attachment_unavailable` 或 `attachment_changed`（**粘性错误 409**，App 显示原因且不提供重试）。
    - **情形 C：Connector 重启 / 索引淘汰导致找不到声明（已支持恢复）**
      - Connector 重启后内存索引清空，首次拉取发现索引缺失时会自动重建当前 Session 的 transcript 与附件声明，再重试读取和上传。
      - 若恢复前已经留下 `failed + attachment_unknown`，Rust Server 不再把它视为永久不可重试错误；后续 GET/`/preview` 会重新进入 `begin_fetch`，给修复后的 Connector 一次恢复机会。`learn_declarations` 保留旧状态的规则不变，不再阻止实际拉取。
   - **情形 D：权限收回或登录态失效（与 TTL 无关，立即生效）**
     - 用户对桌面/工作区的 `read` 权限被撤销、设备/用户被禁用：下一次请求立刻 `403`/`401`，手机收到后清空本地文档缓存。
     - 登出、切换账号/服务器：清空本机 `attachment-documents` 与 `attachment-originals` 缓存目录。
     - 已导出到系统“文件/相册”的副本不会被回收。
4. **运维手动回收磁盘的方式（当前版本）**：
   - 直接删除 `<attachment_dir>/previews/` 下的 `.pdf`：完全安全，下次访问会自动重新转换。
   - 删除 `<attachment_dir>/<sha[:2]>/<sha>` blob：下次访问会标记 `attachment_expired` 并尝试向桌面重拉；若桌面文件也已不存在，手机将无法再看该文件。
   - 若需要彻底清理 DB 元数据，目前只能由运维直接操作数据库删除对应 `session_attachments` 行（注意共享 `sha256` 的其他行不要误删 blob）。

---

## 6. 关键配置速查

### 6.1 主 Server

| 配置项 | TOML（默认） | 说明 |
|---|---|---|
| 附件开关模式 | `attachments_mode = "read"`（`off` / `read` / `readwrite`） | `off` 所有附件路由 404；`read` 允许下载/预览但禁止手机上行（上行 404）；`readwrite` 允许手机上行 |
| 附件根目录 | `attachment_dir`（代码默认 `"dsh-connect-attachments"`，示例 `./dsh-connect-attachments`；相对 CWD 解析） | Docker 镜像 `WORKDIR` 为 `/data/attachments`，因此容器内解析为 `/data/attachments`（命名卷挂载点）。previews 固定在其下 `previews/` |
| 单附件大小上限 | `max_attachment_bytes`（20971520 = 20 MiB） | 上传与拉取共同上限；Connector 也读自己的 `DSH_CONNECT_MAX_ATTACHMENT_BYTES` 环境变量（默认 20 MiB） |
| 上传行 TTL | `attachment_ttl_seconds`（604800 = 7 天，须 >0） | 目前只写 `source='upload'` 行的 `expires_at`，**不触发删除** |
| 预览 Worker URL | `preview_worker_url`（默认空） | 空时 PDF 直出可用，Office 返回 `preview_unavailable`。TOML 严格校验目前只允许 **`http`** scheme（`config.rs:227`） |
| 预览 Worker Token | `preview_worker_token`（配置 URL 时必填，header-safe 无空白/控制字符） | 主 Server 与 Worker 共享的内部 Bearer Token，独立随机生成 |
| 预览超时 | `preview_timeout_ms`（90000 = 90s，>0） | 主 Server 单次转换编排总超时（含连 Worker 与读写） |
| 预览单文件大小上限 | `max_preview_bytes`（52428800 = 50 MiB，>0） | 约束源 Office 文档和派生 PDF 的大小（同时影响 `/preview` 的 PDF 直出） |

### 6.2 preview-worker（独立进程，只读自己的环境变量，不读主 Server TOML）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `DSH_CONNECT_PREVIEW_WORKER_TOKEN` | 无（必填，空则启动报错） | `/convert` 的共享 Bearer Token；不会传给 LibreOffice 子进程 |
| `DSH_CONNECT_PREVIEW_LISTEN_ADDR` | `127.0.0.1:8788`（Dockerfile ENV 设为 `0.0.0.0:8788`） | 监听地址；Compose 中不发布宿主机端口 |
| `DSH_CONNECT_MAX_PREVIEW_BYTES` | 52428800（50 MiB） | 输入源文件与输出 PDF 字节上限 |
| `DSH_CONNECT_PREVIEW_TIMEOUT` | `90s`（时长格式） | 排队 + 写输入 + LibreOffice 转换的总超时预算 |
| `DSH_CONNECT_PREVIEW_CONCURRENCY` | `2`（1..=64） | 同时运行的 LibreOffice 转换进程槽位数（注意小于主 Server 的 4 并发 permit） |
| `DSH_CONNECT_PREVIEW_SOFFICE` | 空（依次找 `soffice`、`libreoffice`） | LibreOffice 可执行文件路径 |

---

## 7. 关键源码索引

以下路径均相对仓库根目录：

| 环节 | 文件与关键位置 |
|---|---|
| Connector 声明提取与 ID | `connector/dsh-plugin/src/lib/attachment-extract.ts`（`attachmentID` :255，`extractAttachmentCandidates` / `extractMessageAttachmentCandidates`） |
| Connector 路径/敏感名/基线策略 | `connector/dsh-plugin/src/lib/attachment-policy.ts`（`SENSITIVE_NAMES` :39、`evaluateAttachmentPath` :88、`FileBaseline` :9） |
| Connector 内存索引 | `connector/dsh-plugin/src/lib/attachment-index.ts`（`AttachmentIndex` :39，上限 500） |
| Connector 读字节与防换包 | `connector/dsh-plugin/src/lib/attachment-fetch.ts`（`AttachmentFetcher` :70，路径读 :103-159、消息读 :161-188、sha256 :190-209） |
| Connector HTTPS 上传/下载与 Host 读取适配 | `connector/dsh-plugin/src/lib/runtime.ts`（`#attachmentWiring` :272、`#uploadAttachment` :286、`#downloadAttachment` :319、`hostMessageAttachmentReader` :390、`hostAttachmentByteReader` :423） |
| Connector 命令入口与挂载 | `connector/dsh-plugin/src/lib/host-session-adapter.ts`（`attachment.fetch` :1158、`#attachDeclarations` :1232、`#mountAttachment` :1350）、`command-handler.ts`（`session.attachment.fetch`） |
| Connector prompt 附件回执 | `connector/dsh-plugin/src/lib/prompt-attachments.ts` |
| Rust 附件服务/上传/下载/状态机 | `server-rs/crates/adapter/src/attachments.rs`（`authorize_mobile_attachment` :203、`ensure_mobile_attachment_ready` :305、`learn_transcript` :407、`run_fetch` :594、`upload` :686、`connector_download` :975、`connector_upload` :1072、`serve_blob` :1321、`missing_blob` :1423、`write_blob` :1460） |
| Rust 预览 HTTP 适配 | `server-rs/crates/adapter/src/attachment_preview.rs`（`preview_attachment` :155、`serve_original_pdf` :285、`serve_inline_pdf` :322、`office_extension` :424） |
| Rust 预览核心（缓存 key / flights / 调 Worker） | `server-rs/crates/infrastructure/src/preview.rs`（`CONVERTER_VERSION` :28、并发/上限 :32-36、`office_preview` :284、`run_conversion` :525、`read_source_blob` :575、`request_worker_conversion` :605、`write_cache_atomic` :657） |
| Rust PG 附件 Store | `server-rs/crates/infrastructure/src/attachments.rs`（`put_blob`/`touch_blob`/`get`/`learn_declarations`/`begin_fetch`/`complete_fetch`/`fail_fetch`） |
| Rust 组装与路由挂载 | `server-rs/crates/server/src/main.rs`（`AttachmentService` :390、`CorePreviewService` :404、`PreviewService` :439、merge router :609） |
| Rust Worker 转换服务 | `server-rs/crates/preview-worker/src/worker.rs`（`execute` :117、`convert` handler :216、`authorized` :264、`write_input` :287、`read_converted_pdf` :323）、`converter.rs`（`convert` :32、`command_spec` :227）、`config.rs` |
| 主线 App 预览策略与下载缓存 | `apps/mobile/src/lib/attachment-preview.ts`、`apps/mobile/src/lib/attachment-document.ts`、`apps/mobile/src/lib/attachment-original.ts`、`apps/mobile/src/lib/attachment-loading.ts`、`apps/mobile/src/components/attachment-document-preview.native.tsx`、`apps/mobile/src/providers/mobile-session-provider.tsx`（缓存清理 :432） |
| 鸿蒙壳文档预览 | `apps/mobile-harmony/src/lib/attachment-documents.ts`、`apps/mobile-harmony/src/lib/attachment-document-loader.ts`、`apps/mobile-harmony/src/lib/attachment-original.ts` |
| 部署与配置 | `Dockerfile`（Worker target :27-47、`server-runtime` :54-73）、`docker-compose.server.yml`、`docker-compose.server-rs.yml`、`server-rs/config.example.toml` |

---

## 8. 已知设计缺口与后续可选改进（未实施）

当前代码现状带来一个运维/产品层面的已知缺口，如后续要改，建议单独立项并同步协议文档：

1. **附件与预览缓存只增不减**：
   - `attachment_blobs`、`session_attachments` 和 `previews/*.pdf` 没有任何定期清理；`attachment_ttl_seconds` 与 `ATTACHMENT_ROW_TTL` 仅写 `expires_at` 不生效；没有存储总容量淘汰机制。
   - 若要实现定期 GC，**动手前必须先确认产品语义**：7 天 `attachment_ttl_seconds` 是只清理手机上行暂存附件（`source='upload'`），还是也清理桌面交付的缓存副本？是否按 `last_used_at` 做 LRU？清理 `previews/` 是否跟随源 blob 一起删，并处理跨行共享同一 `sha256` 的引用计数？

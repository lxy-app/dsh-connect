# 移动端文件与图片展示方案设计

> **实施状态（2026-11-03）**：M1 主体已通过 PR #8 合入；第 1～3 节记录的是设计前断点，不代表当前代码仍完全未实现。后续真实链路审查又修复了 Mobile 附件字段丢失、`attachment.fetch` 方法名不匹配、Host 读取窗口超限、`attachment.ready` 被过滤、turn 错挂及 Server 重启后永久 `fetching` 等问题。当前验证与剩余边界见第 18 节。

## 1. 结论摘要

移动端看不到会话"返回的文件"，不是渲染问题，而是链路上有三处断点同时存在：

1. **Connector 只投影文本。** `session.transcript` 明确丢弃 `tool/call`、`tool/result`，`messageText()` 只拼接 `text` 内容块；`image`/`file` 内容块和 `deliverables/presented` 事件都在这一步被丢掉（`connector/dsh-plugin/src/lib/host-session-adapter.ts:231`、`:609`）。
2. **Server 没有附件通道（设计时）。** 当时协议里没有任何 attachment 概念，`MobileMessage` 只有 `text`，并且 Mobile REST JSON body 上限为 64 KiB（`server-rs/crates/adapter/src/mobile.rs` 的 `BODY_LIMIT`）、Connector Host RPC body 上限为 96 KiB（`connector/dsh-plugin/src/lib/host-rpc.ts` 的 `MAX_BODY_BYTES`），字节不能走事件流。
3. **App 没有附件模型与组件（设计时）。** 设计时 `MobileMessage` 无附件字段（现行类型位于 `apps/mobile-shared/types/mobile.ts`），`MessageRow` 只渲染 Markdown 文本（`apps/mobile/src/features/session/chat-screen.tsx`），而且产品上刻意隐藏工具消息。

本方案的一句话结论：

> **由 Connector 从会话事件里"声明"出文件元数据（不含字节、不含路径），随 transcript 下发给手机；手机点开时再由 Connector 按桌面侧校验后把字节上传给 Server 做受权缓存，手机通过独立 HTTPS 端点取图/下载。** 路径永不出桌面，`attachmentId` 不可猜测，字节不进 WSS/JSON。

分阶段落地（M1–M4，范围已确认）：M1 图片闭环（`present` 交付 + `dsh_im_return_file` 允许名单 + 全屏预览），M2 文件卡、交付卡与保存/分享，M3 消息附件与手机上行附件，M4 通知与离线增强。

## 2. 现状与断点

| 环节 | 现状 | 证据 |
|---|---|---|
| DSH 会话日志 | 已有 `deliverables/presented`、`image`/`file` 内容块、`tool/call`+`tool/result` | 见第 3 节 |
| Connector transcript | 只保留 `user/message`、`assistant/message` 的文本；工具与非文本块丢弃 | `host-session-adapter.ts:231`、`:609` |
| Connector 实时流 | 全量转发 `session.event`（`connector/dsh-plugin/src/lib/host-session-adapter.ts`），但手机只对 `assistant/message`、`user/message`、`turn/end` 触发刷新 | `apps/mobile/src/lib/session-stream.ts` |
| Server transcript | 设计时透传 Connector 结果、无附件字段；现由 Rust Server 学习声明并回填 `state` | `server-rs/crates/adapter/src/sessions.rs`、`server-rs/crates/adapter/src/attachments.rs` |
| Server 存储 | 设计时无附件表；现使用 PostgreSQL 18 的 `session_attachments` 与 `attachment_blobs` 表 | `server-rs/migrations/`、`server-rs/crates/infrastructure/src/attachments.rs` |
| 传输上限 | Mobile JSON body 64 KiB、Connector Host RPC body 96 KiB | `server-rs/crates/adapter/src/mobile.rs`、`connector/dsh-plugin/src/lib/host-rpc.ts` |
| App 渲染 | 纯文本/Markdown 气泡，无 Image/File 组件 | `chat-screen.tsx:1015`、`components/markdown.tsx` |

结论：DSH 侧"文件是存在的"，是 Connector 的展示契约把它过滤掉了；补齐需要贯穿三端的契约扩展，而不是只改 UI。

## 3. DSH 侧能力依据（当前适配 0.2.2-rc.5）

### 3.1 `present` 工具：DSH 原生的"交付文件"

`@deepseek-ai/dsh-tool-present` 声明最终交付物，成功后追加一条**持久会话事件**：

```ts
// dsh-tool-present/lib/types/types.d.ts
'deliverables/presented': {
  turn: number;
  callId: ToolCallId;
  files: { path: string; description?: string }[]; // 新声明存绝对路径
};
```

- `standard`、`ptc`、`cordis` 三个预设默认挂载该工具（`presets/standard.patch.yml:121`）。
- 可交付 shell 生成的文件，`maxFiles` 默认 8；不复制文件内容，只记录路径。
- 这是**跨工具、跨预设**的稳定来源，应作为一等来源。

### 3.2 消息附件：`image` / `file` 内容块

`dsh-llm` 的内容块里附件是**不可变引用**，没有路径、没有 base64：

```ts
interface ImageBlock { type: 'image'; attachment: ImageAttachmentRef; offloaded?: true }
interface FileBlock  { type: 'file';  attachment: FileAttachmentRef }
// ImageAttachmentRef: { attachmentId, mediaType, bytes, width, height, name? }
// FileAttachmentRef:  { attachmentId, name, bytes }
```

Connector 可用 `ctx.attachments.readImage(ref)` / `readFileStream(ref)` 取回校验过的字节（`@deepseek-ai/dsh-attachment`）。注意：目前生产适配器只有用户侧会带图片，assistant 侧图片属于前向兼容。

### 3.3 出站文件工具（IM 通道）：需要兼容

`@xmanrui/dsh-im` 注册了 `dsh_im_return_file`：参数 `{path}`，结果 `{artifactId, fileName, size}`，由通道在 turn 结束后上传发送。它**不写 `deliverables/presented`**，只在内存注册表里登记。若只支持 `present`，IM 场景生成并"返回"的图片在移动端仍然看不到。

兼容做法：识别 `tool/call` 的 `name` 在允许名单内、且同 `callId` 的 `tool/result` 不是错误，就从 `arguments.path` 取出路径作为候选。仅对允许名单生效，避免把任意工具的路径参数当文件外发。

### 3.4 文件读取能力

- `ctx.workspaceFiles.readBytes(scope, path, {range | {}}, signal)`：按 Session 解析相对路径，`lstat` 拒绝非常规文件与 final symlink，有 `maxBytes`/`maxFileBytes` 上限（`@deepseek-ai/dsh-api-workspace-files`）。
- `ctx.attachments.readImage/readFileStream`：校验摘要与长度后再返回字节。
- 沙箱策略可能拒绝读取某些路径，失败必须**关闭**而不是回退到 Node `fs` 直读。

### 3.5 传输约束

| 限制 | 值 | 影响 |
|---|---|---|
| Server Mobile JSON body | 64 KiB | transcript 不能内联图片字节（`server-rs/crates/adapter/src/mobile.rs`） |
| Connector Host RPC body | 96 KiB | 命令不宜回传文件字节（`connector/dsh-plugin/src/lib/host-rpc.ts`；Connector WSS 读上限另受 `ConnectorRouteConfig.read_limit` 约束） |
| transcript 文本预算 | 45 000 字符 | 附件元数据必须轻量 |
| 单条消息文本 | 4 000 字符 | 同上 |

因此字节必须走**独立二进制通道**，事件流只带元数据。

## 4. 目标与非目标

**目标**

1. 会话中被"交付/返回"的图片与文件，在移动端以卡片形式出现在对话里，可点开查看。
2. 图片支持全屏查看、缩放、多图切换；文件支持预览（文本类）、下载、保存/分享。
3. 不破坏现有产品偏好：**仍不展示工具调用与工具输出**，附件作为消息的一部分呈现。
4. 安全默认拒绝：手机不能列目录、不能按路径读取、不能访问未声明的文件。

**非目标**

1. 不做移动端桌面文件浏览器（不提供 `list`/任意 `read`）。
2. 不做全量会话文件同步；只缓存"被手机实际打开过"的文件。
3. 不做端到端加密（与 roadmap P3 一致，另立方案）。
4. 不改动会话正文的既有语义与权限模型。

## 5. 总体架构

```mermaid
flowchart LR
  subgraph Desktop["桌面 DSH + Connector"]
    SL["Session Log<br/>deliverables/presented<br/>image/file blocks"]
    IDX["附件索引<br/>path → attachmentId<br/>（内存 + 落盘）"]
    RD["字节读取<br/>workspaceFiles / attachments"]
    UP["HTTPS 上传"]
    SL --> IDX
    IDX --> RD --> UP
  end

  subgraph Server["Rust Server"]
    TR["transcript 投影<br/>（元数据学习）"]
    DB[("attachment 表<br/>+ blob 存储")]
    DL["受权下载端点<br/>GET /v1/mobile/attachments/:id"]
    EV["WSS attachment.ready"]
    UP --> DB
    TR --> DB
    DL --> DB --> EV
  end

  subgraph Mobile["Expo App"]
    MSG["消息 + 附件模型"]
    GRID["图片网格 / 文件卡"]
    VIEW["全屏预览 / 下载"]
    MSG --> GRID --> VIEW
  end

  DSH_SSE["transcript / session.event"] --> TR
  TR --> MSG
  DL --> VIEW
  EV --> MSG
```

三条设计原则：

1. **声明驱动（declaration-based）**：手机只能看到"会话里被显式声明交付"的文件；声明来自 `deliverables/presented`、消息附件块、允许名单工具。
2. **元数据与字节分离**：元数据随 transcript 走 JSON；字节走 HTTPS 二进制，拉取式缓存。
3. **桌面是唯一事实源与唯一读盘方**：Server 只做受权副本缓存，App 只持不可猜测的 `attachmentId`。

### 5.1 被否决的备选方案

| 方案 | 否决原因 |
|---|---|
| base64 内联进 transcript | 64 KiB 帧与 45 000 字符预算直接冲突；大图会打断流式与入库 |
| 桌面暴露直连 HTTP 供手机拉取 | 违反"桌面只出站"的架构前提，NAT/防火墙不可行 |
| Server 全量同步会话目录 | 隐私与容量都不可控，且违背"DSH Session Log 是唯一事实源" |
| 手机持有路径、按需请求 | 等于开放任意路径读取，泄露面过大 |

## 6. 数据契约

### 6.1 `MobileAttachment`

```ts
type MobileAttachment = {
  attachmentId: string;              // att_ + 24 字符 base64url，不含路径
  kind: 'image' | 'file';
  name: string;                      // 展示名，已去除路径
  mime: string;                      // 服务端嗅探后以服务端为准
  bytes: number;                     // 声明时的大小
  width?: number;                    // 图片内联尺寸，供布局占位
  height?: number;
  source: 'deliverable' | 'message' | 'tool';
  description?: string;              // present 的描述
  state: 'known' | 'fetching' | 'ready' | 'failed' | 'unavailable';
  errorCode?: string;                // state=failed/unavailable 时
  preview?: { kind: 'text'; text: string }; // 文本类前 1 KiB，可选
};
```

- `width`/`height` 让图片在字节到达前就占好位置，避免流式过程中跳动。
- `preview` 只对 `text/*`、`application/json`、`text/markdown` 生成，上限 1 KiB，计入 transcript 预算。
- `state` 由 Server 覆盖（Connector 只报 `known`），保证同一附件在不同手机上看到一致状态。

### 6.2 transcript 扩展

`MobileMessage` 增加可选 `attachments`，旧客户端忽略即可：

```json
{
  "id": "message-128",
  "seq": 128,
  "role": "assistant",
  "text": "已生成架构图，见附件。",
  "attachments": [
    {
      "attachmentId": "att_b7Qk2m9xT4pL0rVc8sN1",
      "kind": "image",
      "name": "architecture.png",
      "mime": "image/png",
      "bytes": 184320,
      "width": 1280,
      "height": 720,
      "source": "deliverable",
      "description": "本轮的架构图",
      "state": "known"
    }
  ],
  "occurredAt": "2026-11-02T11:37:13Z"
}
```

交付归属规则（避免把文件挂到错误的消息上）：

1. `present` 事件归属于它所在的 **turn**；渲染时挂到该 turn 的**最后一条 assistant 文本消息**上（通常是收尾回复）。
2. 该 turn 没有任何 assistant 文本时，合成一条 `role: "assistant"`、`text: ""`、`delivery: true` 的虚拟消息，`seq` 取交付事件 seq，App 渲染为"本轮交付 N 个文件"卡片。
3. 消息附件块归属于它所在的消息。
4. 同一 turn 多个 `present` 调用：按事件 seq 顺序累加，按 `name` 去重，保留最后一条描述（与 Web 端一致）。

### 6.3 `attachmentId` 规则

```text
att_ + base64url(sha256(sessionId \0 source \0 seq \0 index))[:24]
```

- **确定性**：同一文件在分页、重取、Connector 重启后 id 不变。
- **不含路径**：id 不携带任何路径或文件名信息，无法反推。
- **不跨会话复用**：同一文件被两个会话交付，得到两个 id，各自独立授权。
- 消息附件可用 DSH 的 `attachmentId` 作为 `index` 的一部分，保证同一附件块稳定。

### 6.4 状态机

```mermaid
stateDiagram-v2
  [*] --> known: transcript 学习到声明
  known --> fetching: 手机首次 GET / 下发 fetch 命令
  fetching --> ready: Connector 上传成功
  fetching --> failed: 读取/校验/上传失败
  failed --> fetching: 重试（可重试错误才允许）
  ready --> unavailable: blob 过期或被清理
  known --> unavailable: 文件已删除/路径失效
```

`ready` 是终态但不保证永存：blob 有 TTL 与容量回收，过期后回到 `unavailable`，重新 GET 可再次触发拉取（`unavailable` 允许重试一次以刷新声明）。

### 6.5 新增 Connector 命令

```json
{
  "v": 1,
  "type": "command",
  "requestId": "req_01J8...",
  "method": "session.attachment.fetch",
  "params": {
    "sessionId": "sess_...",
    "workspaceId": "ws_...",
    "attachmentId": "att_b7Qk2m9xT4pL0rVc8sN1"
  },
  "timeoutMs": 60000
}
```

返回值（`result`）：

```json
{ "status": "ready", "bytes": 184320, "sha256": "9f2c…", "mime": "image/png" }
```

错误码：`attachment_unknown`、`attachment_unavailable`、`attachment_changed`、`attachment_too_large`、`attachment_denied`；旧 Connector 不认识该方法时返回既有的 `method_not_found`。

### 6.6 新增 Server 端点

| 方法与路径 | 调用方 | 作用 |
|---|---|---|
| `POST /v1/connector/attachments/{attachmentId}` | Connector | 上传字节（`application/octet-stream`），幂等 |
| `GET /v1/mobile/attachments/{attachmentId}` | App | 取字节；未就绪时 `202` 并触发拉取 |
| `GET /v1/mobile/sessions/{sessionId}/messages` | App | 既有端点，响应新增 `attachments` 并回填 `state` |

可选：`GET /v1/mobile/attachments/{attachmentId}/meta` 用于只取元数据（App 当前用不上，可延后）。

上传请求头：

```http
POST /v1/connector/attachments/att_b7Qk2m9xT4pL0rVc8sN1
Authorization: Bearer <device token>
Content-Type: application/octet-stream
Content-Length: 184320
X-DSH-Attachment-Sha256: 9f2c...
X-DSH-Attachment-Session: sess_...
X-DSH-Attachment-Bytes: 184320
```

下载响应：

| 状态 | 含义 | 响应 |
|---|---|---|
| `200` | 就绪 | 字节 + `Content-Type` + `ETag` + `Cache-Control: private, max-age=300` |
| `202` | 正在拉取 | `{"state":"fetching","retryAfterMs":800}` + `Retry-After: 1` |
| `403` | grant 失效/工作区不匹配 | 既有错误信封 |
| `404` | 未知或已过期附件 | 既有错误信封 |
| `409` | 桌面侧文件已变更/删除 | `{"state":"failed","errorCode":"attachment_changed"}` |
| `413` | 超过上限 | 既有错误信封 |

### 6.7 新增移动事件（可选但推荐）

拉取完成后由 Server 向该 `(deviceId, sessionId)` 的移动 WSS 广播：

```json
{
  "v": 1, "type": "event", "kind": "attachment.ready",
  "deviceId": "dev_...", "sessionId": "sess_...",
  "data": { "attachmentId": "att_...", "bytes": 184320, "sha256": "9f2c…" }
}
```

App 可用它立即重载图片，无需轮询。Rust Server 的 `EventHub::broadcast`（`server-rs/crates/adapter/src/event_hub.rs`）已按 `(deviceId, sessionId)` 过滤订阅并对慢消费者断流，`AttachmentService` 在 blob 就绪后直接复用该通道广播 `attachment.ready`（`server-rs/crates/adapter/src/attachments.rs`）。

## 7. Connector 设计

### 7.1 新增模块

```text
connector/dsh-plugin/src/lib/
├── attachment-extract.ts   # 事件 → 声明（纯函数，易测）
├── attachment-index.ts     # sessionId → Map<attachmentId, 声明>；落盘重建
├── attachment-fetch.ts     # 读取字节 + 上传 Server
└── attachment-policy.ts    # 路径/大小/类型/敏感名单
```

### 7.2 声明提取流水线

在一次 `page()` 的 records 上按 seq 顺序扫描：

1. `deliverables/presented` → 每个 `files[i]` 生成一条声明（`source: 'deliverable'`，`index: i`）。
2. `user/message` / `assistant/message` → 遍历 `message.content`：
   - `image` / `file` 块 → 声明（`source: 'message'`，引用 DSH 附件）；
   - 其它块忽略。
3. `tool/call`（允许名单 `['dsh_im_return_file']`）→ 暂存 `callId → {name, arguments}`。
4. `tool/result` → 若 `message.toolCallId` 命中暂存且 `message.isError !== true`，解析 `arguments.path` 生成声明（`source: 'tool'`）。
5. 每条声明做一次 `stat`（`lstat` + `realpath`）取 `bytes`、`mtime`、`inode`，作为后续一致性校验基线；失败则跳过并计数（不阻塞 transcript）。

产出：`TranscriptMessage.attachments[]`，等宽、有序、去重。

### 7.3 路径与安全校验（`attachment-policy.ts`）

按顺序执行，任一失败即拒绝：

1. 路径非空、无 NUL、长度 ≤ 1024、非 URL。
2. `realpath` 后必须落在允许根内：
   - 默认：该会话 workspace 根；
   - 例外：`present` 声明且桌面设置 `allowOutsideWorkspaceDeliverables=true`（**默认 `false`**，已确认）。
   - 默认拒绝时仍登记元数据并置 `state=failed`、`errorCode=attachment_denied`，手机显示"该文件在工作区外，需在桌面开启允许"，便于用户理解而不是静默消失。
3. `lstat` 必须是 regular file；**拒绝 final symlink**（与 `workspaceFiles` 语义一致）。
4. 大小 ≤ `maxAttachmentBytes`（默认 20 MiB）；否则登记为 `state=failed`、`errorCode=attachment_too_large`，手机显示"文件过大，请在桌面查看"。
5. 命中敏感名单一律拒绝，与开关无关：`.ssh/`、`id_rsa`、`id_ed25519`、`.aws/credentials`、`.env`、`*.pem`、`*.key`、`/etc/shadow`、`Cookies`、`Login Data`。
6. 每次 fetch 重新 `stat`，与声明基线比对 `(dev, ino, size, mtimeNs)`；不一致返回 `attachment_changed`，**绝不发送变化后的内容**。

产物中不出现原始路径：Connector 只在内存/落盘索引里保存路径，对外只暴露 `attachmentId` 与展示名。

### 7.4 索引与重启重建

- 内存索引：`sessionId → Map<attachmentId, Declaration>`，随 `session.transcript` / `session.event` 增量更新。
- 落盘：`~/.dsh-connect/attachments/<sessionId>.json`（含声明与基线，不含文件内容），限制单文件 256 KiB、总条数 500。
- 重启后按需重建：先读落盘索引，缺失的会话在下次 transcript 请求时自然补齐。
- 索引失效（文件被删）不删除记录，标记 `unavailable`，便于手机看到明确状态而非"永远转圈"。

### 7.5 fetch 实现

```ts
async fetch(params, { signal }) {
  const decl = this.#index.require(params.sessionId, params.attachmentId); // 不在索引 → attachment_unknown
  const scope = await this.#workspaceScope(params.sessionId);
  const stat = await this.#stat(decl, scope);            // 变更 → attachment_changed
  const bytes = await this.#readBytes(decl, scope, signal); // ≤ maxAttachmentBytes
  const digest = sha256(bytes);
  await this.#upload(decl.attachmentId, bytes, digest);   // 等 Server 200 再返回
  return { status: 'ready', bytes: bytes.length, sha256: digest, mime: decl.mime };
}
```

- 上传必须**在命令返回前完成**，避免 Server 在命令超时后仍收到孤儿字节。
- 同一 `attachmentId` 并发 fetch 用 single-flight 合并，避免重复读盘与上传。
- 上传失败按 `attachment_failed` 返回，可重试；4xx（如 404 附件未知）不重试。

### 7.6 transcript 预算

- 每条消息最多 4 个附件，超出的折叠为 `+N`（元数据仍保留，UI 展开时再拉）。
- 45 000 字符预算按「正文 + 展示名 + `preview`」计算，`preview` 上限 1 KiB/附件；超预算时沿用现有逻辑从最旧的完整消息开始裁剪。
- 整体 JSON 需 < 60 KiB（留 4 KiB 余量给信封）。

## 8. Server 设计

本节对应 Rust Server workspace（`server-rs/`）：路由与拉取状态机编排在 `server-rs/crates/adapter/src/attachments.rs`，端口与记录类型定义在 `server-rs/crates/app/src/attachment.rs`（`AttachmentStore`、`AttachmentRecord`、`AttachmentBlob`），PostgreSQL 18 / SQLx 持久化实现在 `server-rs/crates/infrastructure/src/attachments.rs`（`PgAttachmentStore`），表结构由 `server-rs/migrations/` 的内嵌 SQLx 迁移创建。

### 8.1 数据模型（PostgreSQL 18 + SQLx）

应用层记录与 blob 结构（`server-rs/crates/app/src/attachment.rs`）：

```rust
pub struct AttachmentBlob {
    pub sha256: String,
    pub mime: String,
    pub bytes: i64,
    pub storage_path: String,
    pub created_at: OffsetDateTime,
}

pub struct AttachmentRecord {
    pub id: String,
    pub device_id: DeviceId,
    pub mobile_device_id: Option<MobileDeviceId>,
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    pub source: String,      // deliverable | message | tool | upload
    pub kind: String,        // image | file
    pub display_name: String,
    pub mime: String,
    pub bytes: i64,
    pub sha256: Option<String>,
    pub description: Option<String>,
    pub state: String,       // known | fetching | ready | failed | unavailable
    pub error_code: Option<String>,
    pub expires_at: OffsetDateTime,
}
```

数据库表映射（`server-rs/migrations/`）：

- `session_attachments`：`id` 为主键，另存 `source_seq`、`source_index`、`created_at`、`updated_at` 列；`mobile_device_id` 仅上行附件（`source = 'upload'`）填写，桌面声明附件为 `NULL`。索引为 `(device_id, session_id)`、`expires_at`、`state`。
- `attachment_blobs`：以内容 sha256 作为 `id` 主键去重，`AttachmentBlob.sha256` 对应此主键；`bytes`、`mime`、`storage_path` 与 `last_used_at` 用于读取与保留元数据维护。

`preview` 不落库：它只在 transcript 响应中透传，避免 Server 持久化文件内容（与 `docs/01-system-architecture.md` 12.2"默认不持久化完整会话正文"保持一致）。

字节与元数据分离：blob 按内容寻址落盘到 `<attachment_dir>/<sha256前2位>/<完整sha256>`（`write_blob` 先写同目录 `.upload-*` 临时文件，`sync_all` 后原子 rename，目录权限 `0700`、文件 `0600`），DB 只存索引与存储路径引用（避免 PostgreSQL TOAST 膨胀，天然去重）。

`attachment_dir` 是 TOML 配置项（默认 `./dsh-connect-attachments`），相对于 Server 进程工作目录解析；容器镜像工作目录为 `/data/attachments`，需挂载命名卷（如 `docker-compose.server-rs.yml` 的 `dsh-connect-rs-attachments`）持久保存，否则容器重建后 blob 丢失（元数据仍在，可重新拉取）。

### 8.2 学习型索引

Server 不需要手机或 Connector 单独上报桌面声明：**在处理 `GET .../messages`（`server-rs/crates/adapter/src/sessions.rs` 的 `read_transcript`）时调用 `AttachmentService::learn_transcript`**，将消息中的 `attachments[]` 转成 `AttachmentDeclaration` 后交给 `PgAttachmentStore::learn_declarations` upsert 进 `session_attachments`：

- 任何手机能看到的附件，Server 必然有对应行；未知 `attachmentId` 一律 `404`，从源头阻断枚举。
- 多手机天然共享同一附件行，状态一致。
- 声明类型 `AttachmentDeclaration` 不携带 `sha256` 与 `mobile_device_id`，桌面 transcript 不能伪造这两个由 Server 上行/拉取流程维护的字段。
- `learn_declarations` 直接忽略 `source = "upload"` 输入，也不修改已有 `source = "upload"` 行；描述、MIME、展示名等可刷新字段正常更新。

`state` 与 `bytes` 覆盖规则（以 `server-rs/crates/infrastructure/src/attachments.rs` 的 SQL 为准）：

- 已有 `ready` / `fetching` 状态不因新的 transcript 回落；`failed` 不被普通 `known` 刷新覆盖（保留错误码），显式重试由移动 GET 触发；Connector 上报非空错误状态时按声明状态更新。
- 行内已有 `sha256` 时，`bytes` 取 `attachment_blobs` 中对应摘要 blob 的字节数（保证元数据与已缓存原文件一致），无摘要时才采用声明的 `bytes`。

### 8.3 下载端点

Rust 路由（`AttachmentService::router`，`server-rs/crates/adapter/src/attachments.rs`）：

| 方法与路径 | 处理函数 | 调用方与说明 |
|---|---|---|
| `GET /v1/mobile/attachments/{attachmentId}` | `download` | App 取字节；未就绪时 `202` 并触发拉取 |
| `POST /v1/connector/attachments/{attachmentId}` | `connector_upload` | Connector 上传字节（`application/octet-stream`），幂等 |
| `POST /v1/mobile/sessions/{sessionId}/attachments` | `upload` | App 上行附件（需 `attachments_mode = "readwrite"`） |
| `GET /v1/connector/uploads/{attachmentId}` | `connector_download` | Connector 拉取手机上行 blob 字节 |

`GET /v1/mobile/attachments/{attachmentId}` 执行流程：

```text
1. MobileAuthService 校验 Bearer Access Token；按 attachmentId 查询 PgAttachmentStore，不存在 → 404。
2. authorize_mobile_attachment 使用行内 device_id / workspace_id / session_id 复核 read 权限（grant + 策略 + visibility），不信任客户端 query 参数。
3. ensure_mobile_attachment_ready 按行状态分支：
   - ready：进入 serve_blob，返回内容寻址 blob；
   - fetching：返回 202（{"state":"fetching","retryAfterMs":800} + Retry-After: 1）；
   - known / failed / unavailable：允许（重新）拉取 → 先检查 max_attachment_bytes（超限置 attachment_too_large 并返回 413），再获取进程内拉取并发信号量（满载返回可重试 503），随后 begin_fetch 原子条件更新为 fetching，只有抢到迁移的调用方 spawn_fetch 后台任务，本分支响应均为 202；
   - 其他未知状态：attachment_failure（有 errorCode 时 409，attachment_expired 或空错误码时 404）。
```

要点：

- **反向授权**：不信任查询参数里的 `deviceId`/`workspaceId`，一律用 DB 行内的归属校验，杜绝"拿着 A 会话的 id 走 B 工作区授权"。
- **触发拉取幂等与并发上限**：`begin_fetch`（`AttachmentStore` 端口与 `PgAttachmentStore` 实现）在数据库层原子完成 `known`/`failed`/`unavailable` → `fetching` 迁移，只有赢家下发 `session.attachment.fetch` 命令（60s 超时）；后台任务由 `TaskTracker` 持有，进程重启时 `recover_fetches` 将遗留 `fetching` 恢复为可重新拉取状态。
- **上传校验**：`connector_upload` 通过 `DeviceStore::authenticate(device_token_hash(token), ...)` 校验 Bearer device token（库中只存 SHA-256 hash），并校验设备与行内归属、`X-DSH-Attachment-Session` 等于行内 `session_id`、`X-DSH-Attachment-Bytes` 等于实际 body 字节数且不超过 `max_attachment_bytes`（超限 `413`）、`X-DSH-Attachment-Sha256`（64 位十六进制）等于 body 的 sha256（不一致返回 `409`）；成功后写入内容寻址 blob、调用 `complete_fetch` 置 `ready` 并经 `EventHub` 广播 `attachment.ready`。
- **响应头**：`serve_blob` 输出经校验/嗅探的 `Content-Type`、`X-Content-Type-Options: nosniff`、`ETag: "<sha256>"` 与 `Cache-Control: private, max-age=300`（移动下载）；内联白名单仅 `image/png|jpeg|webp|gif`、`text/plain`、`text/markdown`，其余带 `Content-Disposition: attachment`。底层 `serve_bytes`（`server-rs/crates/adapter/src/attachment_http.rs`）处理 `If-None-Match` → `304` 与 `Range` / `206` 分段请求。当行记录为 `ready` 但本地 blob 文件缺失时，`missing_blob` 将其标记为 `unavailable`（`attachment_expired`）并返回 `404`，后续 GET 可重新触发拉取。
- **CORS**：移动 Web 构建（react-native-web）需要 `Access-Control-Allow-Headers` 含 `Authorization`。Rust Server 在 `server-rs/crates/adapter/src/http.rs` 统一设置 `Authorization, Content-Type` 允许头，Origin 白名单读取 TOML `admin_origin`（未设置时使用本地回环开发默认值）。

### 8.4 缓存、去重与回收

- 去重：不同内容按 sha256 区分；相同内容重复上传直接复用内容寻址 blob（`write_blob` 对已存在目标直接返回）。
- TTL 元数据：桌面声明行按 30 天窗口写入 `expires_at`（`ATTACHMENT_ROW_TTL`）；上传行按 `attachment_ttl_seconds`（默认 7 天，604800 秒）写入 `expires_at`。移动读取 blob 成功后通过 `touch_blob` 刷新 `last_used_at`。
- 物理回收现状：**当前代码尚未实现后台定时删除过期 blob 的循环、LRU 总容量淘汰或全局存储容量上限配置**；`expires_at` 与 `last_used_at` 目前只作保留元数据记录，容量治理由部署卷监控兜底（另见第 18 节边界）。设计中"定期清理后行置 `unavailable`、下次 GET 重新拉取"属于后续增强方向；实现时须复用现有 `missing_blob` / `begin_fetch` 路径，不能删除仍被 `ready` 行引用的 blob 文件。
- 遗留状态恢复：Server 启动时通过 `recover_fetches` 恢复上一进程中断遗留的 `fetching` 行，避免永久卡在 `fetching`。

### 8.5 审计与限流

- 审计：附件拉取与上行分别记录 `attachment.fetch` 与 `attachment.upload` 动作（`server-rs/crates/adapter/src/attachments.rs`），只记归属 ID、`bytes`、结果与错误码，**不记路径，也不把文件内容写入审计 details**。
- 并发与载荷上限：拉取并发由 `MAX_ATTACHMENT_FETCHES`（默认 64）进程内信号量约束，满载返回可重试 `503`；上传请求体由路由 `DefaultBodyLimit` 限制在 `max_attachment_bytes` 附近（路由层设为 `max_attachment_bytes + 1` 以便返回业务化的超限错误而非框架默认错误页）。
- 命令超时：`session.attachment.fetch` 命令界为 60s（`ATTACHMENT_FETCH_TIMEOUT`），超时或失败将行置为 `failed` 并记录稳定 `errorCode`。
- 按用户/分钟的细粒度速率限制尚未在附件服务内单独实现，公网部署应在反向代理层配置请求速率限制。

### 8.6 配置项（TOML）

主 Server 的 `AppConfig` **只从 `--config` 指定的 TOML 文件加载业务配置**，不读取 `.env`，也不接受环境变量覆盖（`server-rs/crates/infrastructure/src/config.rs`，模板见 `server-rs/config.example.toml`）：

| TOML 键 | 默认值 | 说明 |
|---|---|---|
| `attachments_mode` | `"read"` | `"off"` / `"read"` / `"readwrite"`；`off` 关闭附件路由，`read` 仅允许下载，`readwrite` 额外开放手机上行 |
| `max_attachment_bytes` | `20971520`（20 MiB） | 单附件字节上限（正整数） |
| `attachment_ttl_seconds` | `604800`（7 天） | 上传 blob TTL 秒数（正整数） |
| `attachment_dir` | `"./dsh-connect-attachments"` | blob 存储目录，相对于进程工作目录解析 |

Office 预览 Worker 相关配置也在主 Server TOML 中设置（`preview_worker_url`、`preview_worker_token`、`preview_timeout_ms`、`max_preview_bytes`）；独立 preview-worker 进程自身的环境变量见第 21 节。

## 9. 移动端设计

### 9.1 类型与 API

```ts
// apps/mobile-shared/types/mobile.ts
export type MobileAttachment = { /* 见 6.1 */ };
export type MobileMessage = { /* 既有字段 */ attachments?: MobileAttachment[]; delivery?: boolean };

// apps/mobile/src/lib/mobile-api.ts
export function buildAttachmentUrl(serverUrl: string, attachmentId: string): string;
export async function downloadMobileAttachment(input: {
  serverUrl: string; token: string; attachmentId: string; name: string; sha256?: string;
}): Promise<{ uri: string; bytes: number }>;  // 落 FileSystem.cacheDirectory
```

图片直接用 `expo-image`：`<Image source={{ uri, headers: { Authorization: 'Bearer …' } }} cachePolicy="memory-disk" />`。`expo-image` 支持 `source.headers` 与 `prefetch(urls, { headers, cachePolicy })`（已装 `~58.0.18`），不需要额外轮子。

### 9.2 渲染位置与组件拆分

```text
apps/mobile/src/components/
├── attachment-grid.tsx     # 图片网格 + 点击
├── attachment-card.tsx     # 文件行卡 + 状态
├── attachment-viewer.tsx   # 全屏预览 Modal（缩放、翻页）
└── delivery-summary.tsx    # "本轮交付 N 个文件" 折叠组（M2）
apps/mobile/src/features/session/
└── use-attachment.ts       # 状态、下载、缓存、重试
```

`MessageRow` 在正文与 footer 之间插入 `<AttachmentList message={message} />`；`role === 'tool'` 仍不渲染（保持既有偏好），只在底部保留"已省略 N 个工具调用与输出"。

两个与既有逻辑的衔接点：

- **语音播报**：`text` 为空的交付卡不参与自动朗读；现有"最后一条 assistant 文本自动播报"（`chat-screen.tsx:428`）需跳过空文本，避免朗读空白。
- **去重与分页**：附件随消息 `seq` 合并，现有 `Map<seq, message>` 去重逻辑可直接复用；虚拟交付消息使用事件 `seq`，不会与真实消息冲突。

### 9.3 图片网格规则（390 pt 基准）

| 数量 | 布局 |
|---|---|
| 1 | 单图，宽度撑满，最大高 320，`contentFit="cover"` |
| 2 | 2 列，1:1 方格 |
| 3 | 2 列，首图跨 2 列（1 大 + 2 小） |
| ≥4 | 2×2 方格 + 右下角 `+N` 蒙层 |

- 圆角 12，间距 6，点击进入全屏。
- 未加载时用 `width/height` 占位 + 骨架色，避免消息高度跳动。
- `state !== 'ready'` 时先显示占位；`fetching` 时角标转圈。

### 9.4 文件卡

```text
┌──────────────────────────────────────┐
│ [PDF]  架构说明.pdf            1.2 MB │
│        2026-11-02 20:31   ·   下载 ↓  │
└──────────────────────────────────────┘
```

- 图标按 MIME 家族着色（pdf/doc/xls/zip/code/text/image）。
- 主行：文件名（1 行省略）+ 大小；次行：描述（若有）或类型 + 时间。
- 右侧状态：`下载` → 进度 → `打开`；失败显示 `重试`。
- `text/*` 且 ≤ 256 KiB：直接显示"预览"按钮，在本地 sheet 渲染纯文本（不依赖第三方 PDF 组件）。
- 其它类型：`打开` = 下载到缓存后调用系统打开（M2 引入 `expo-sharing`）。

### 9.5 全屏预览

- `Modal` + 黑色背景 + `react-native-gesture-handler` 捏合缩放/双击放大/拖拽，`reanimated` 驱动，退出时回弹。
- 多图横向 `FlatList` 分页，顶部 `3 / 7` 计数，底部文件名 + 大小。
- 顶部右侧：保存/分享（M2）、关闭；图片加载失败显示重试。
- 无障碍：`accessibilityLabel="第 3 张图片，共 7 张，architecture.png"`；支持系统字号放大。

### 9.6 状态与失败处理

| state | UI |
|---|---|
| `known` | 占位/灰底 + 名称与大小；点击触发拉取 |
| `fetching` | 骨架 + 角标 progress |
| `ready` | 正常图片/文件卡 |
| `failed` | 缩略图位显示错误图标 + "加载失败，点击重试"；文件卡显示错误码文案 |
| `unavailable` | "文件已在桌面删除或过期" + 隐藏打开按钮 |

补充两条客户端细节：

- **就绪后换 URL**：`ready` 后给图片 URL 追加 `?v=<sha256 前 8 位>`，避免图片缓存把早期的失败态或旧版本固化。
- **404 视为"索引未就绪"**：附件行通常由 transcript 学习而来；若首帧并发导致 `404`，界面按 `known` 处理并重试一次，不清空消息。

错误文案映射到现有 `describeMobileApiError` 风格，新增 `attachment_*` 分支（`apps/mobile/src/lib/mobile-api.ts`）。

### 9.7 性能与缓存

- **按需加载**：只有进入可视区才发请求（`expo-image` 默认懒加载行为 + `recyclingKey`）。
- **首屏流量**：M1 对 `bytes > 2 MiB` 的图片先显示占位、点击后才加载原图，`≤ 2 MiB` 自动加载；M2 规划增加 `?w=320` 缩略图变体（由服务端图片处理库解码并缓存，尚未实现前客户端仍走原图按需加载路径）。
- **预取**：进入会话时对本轮图片调用 `Image.prefetch([...], { headers, cachePolicy: 'memory-disk' })`，最多 6 张、单张 ≤ 2 MiB。
- **磁盘缓存**：图片由 expo-image 管理；文件下载到 `cacheDirectory/dsh-attachments/`，以 `sha256` 作文件名、以元数据 `bytes` 校验长度（sha256 内容校验需额外引入 `expo-crypto`，列为可选增强）。
- **清理**：登出、撤销授权、切换 Server 时调用 `Image.clearDiskCache()` 并清空附件目录，避免残留已失权内容。
- **内存**：全屏预览只保留当前图 ±1 张的高清资源；网格在 M1 用原图 + `contentFit`，M2 切到 `?w=320` 缩略图。

### 9.8 线框图

```text
┌─────────────────────────────────┐
│ ←  会话                    ⋯    │
├─────────────────────────────────┤
│                       你  20:31 │
│                帮我画一张架构图 │
│                                 │
│ DSH  20:32                      │
│ ┌─────────────────────────────┐ │
│ │ 已生成，见下图。            │ │
│ │ ┌─────────────────────────┐ │ │
│ │ │                         │ │ │
│ │ │        [ 图片 ]         │ │ │
│ │ │                         │ │ │
│ │ └─────────────────────────┘ │ │
│ │ architecture.png · 180 KB   │ │
│ │ ┌─────────────────────────┐ │ │
│ │ │ [MD] 架构说明.md  18 KB │ │ │
│ │ └─────────────────────────┘ │ │
│ │ 本轮交付 2 个文件   朗读 20:32│ │
│ └─────────────────────────────┘ │
│                                 │
│ ┌─────────────────────────────┐ │
│ │ 输入指令…              ↑    │ │
│ └─────────────────────────────┘ │
└─────────────────────────────────┘
```

## 10. 关键时序

### 10.1 声明与展示

```mermaid
sequenceDiagram
  participant D as DSH 桌面
  participant C as Connector
  participant S as Server
  participant A as App

  D->>C: follow: session.event (deliverables/presented)
  C->>C: 提取声明 + stat 基线
  C-->>S: session.event（既有转发）
  S-->>A: WSS session.event
  A->>S: GET /v1/mobile/sessions/:id/messages
  S->>C: session.transcript
  C-->>S: messages[].attachments[]（元数据）
  S->>S: upsert 附件行（学习）
  S-->>A: transcript（attachments, state=known）
  A->>A: 渲染图片占位 + 文件卡
```

### 10.2 首次打开图片

```mermaid
sequenceDiagram
  participant A as App
  participant S as Server
  participant C as Connector
  participant D as DSH 桌面

  A->>S: GET /v1/mobile/attachments/:id
  S->>S: 校验 grant + 行归属；state=known→fetching
  S-->>A: 202 {state:fetching}
  S->>C: command session.attachment.fetch
  C->>D: workspaceFiles.readBytes / attachments.readImage
  D-->>C: 字节
  C->>C: 重新 stat 比对基线 + sha256
  C->>S: POST /v1/connector/attachments/:id（字节）
  S->>S: 校验 sha/大小 → 写 blob → state=ready
  S-->>C: 200
  C-->>S: result {status:ready}
  S-->>A: WSS attachment.ready
  A->>S: GET :id（重载）
  S-->>A: 200 字节（ETag）
```

### 10.3 文件下载与保存

```text
点击文件卡
  → GET :id（必要时 202 → 等 attachment.ready）
  → 200
  → FileSystem.downloadAsync 到 cacheDirectory/dsh-attachments/<sha>-<name>
  → 校验字节数（sha256 内容校验需引入 expo-crypto，可选）
  → 文本：本地 sheet 预览
  → PDF/Office：expo-sharing 分享（M2）或系统打开
  → 图片：expo-media-library 保存到相册（M2，需权限）
```

## 11. 安全与隐私

| 威胁 | 攻击面 | 对策 |
|---|---|---|
| 手机按路径读取桌面任意文件 | 构造请求参数 | 手机**从不提交路径**；只提交不可猜测的 `attachmentId`；Connector 用自建索引校验 |
| 工作区越权 | 复用 A 工作区授权读 B 会话附件 | 行内归属反向校验；grant + workspace + device 三重校验 |
| 撤销授权后继续访问 | 已缓存 URL/字节 | 每次请求校验 grant；登出/撤销清缓存；blob 设 TTL |
| 敏感文件外泄（`~/.ssh`、`.env`） | 模型 `present` 了私钥 | 默认仅 workspace 内；敏感名单硬拒绝；桌面开关控制 workspace 外 |
| 符号链接逃逸 | `link → /etc/passwd` | `lstat` 拒绝 final symlink + `realpath` 根内校验 |
| TOCTOU（声明后被替换） | 声明安全文件，读取时换成敏感文件 | 记录 `dev/ino/size/mtimeNs`，fetch 时比对，变化即拒绝 |
| 类型欺骗（SVG/HTML 内联执行） | 恶意 MIME | magic bytes 嗅探；内联白名单；`nosniff`；非白名单强制下载 |
| 大文件 DoS | 单文件/批量 | 单文件 20 MiB、单轮 50 MiB、速率限制、`413` |
| 附件 id 枚举 | 遍历 id | id 含 session/seq 的 sha256，24 字符 base64url；未学习到的 id 直接 404 |
| 日志泄露文件名/路径 | 审计与日志 | 审计只记 id/大小/结果，不记路径与文件名 |
| 图片 EXIF 定位 | 相机原图 | M2 可选：Connector 上传前剥离 EXIF（需图片库，默认关闭） |
| 桌面被"钓鱼交付" | 模型诱骗用户批准 | 附件随消息展示 `source` 标识；桌面设置可关闭 workspace 外交付 |
| 恶意或异常的 Connector 声明 | 被篡改的插件把任意文件登记为交付 | 桌面安装本身是信任边界；服务端只接受"已被 transcript 学习过"的附件；全部拉取写审计 |

补充：附件内容不进入事件流、不进入 PostgreSQL 事件表，只在 blob 存储中；Server 重启不影响元数据。

## 12. 兼容与灰度

| 场景 | 行为 |
|---|---|
| 旧 App + 新 Server | 忽略 `attachments` 字段，行为不变 |
| 新 App + 旧 Server | 端点 404 → 附件区隐藏，不报错 |
| 新 App + 旧 Connector | `session.attachment.fetch` 返回 `method_not_found` → 复用现有"桌面 Connector 版本较旧"文案（`apps/mobile/src/lib/mobile-api.ts`） |
| 旧 Connector + 新 Server | transcript 无 `attachments`，一切照旧 |
| 未挂载 `present` 的预设 | 无交付事件；仅消息附件与工具兼容生效 |
| 关闭附件能力 | TOML `attachments_mode = "off"` → 附件端点返回 404、`learn_transcript` 跳过声明学习与状态回填 |

灰度建议：Server 的 `attachments_mode` 默认 `"read"`（可看可拉不可写）；Connector 侧 `attachments.enabled` 默认 `true`；`allowOutsideWorkspaceDeliverables` 默认 `false`；先在单桌面验证再全量。

协议兼容：`MobileMessage.attachments` 为可选字段，`protocol/schemas/v1/mobile.schema.json` 中 `additionalProperties: false` 需要在同一次改动里加入该字段，并在 `openapi.yaml` 记录新端点。

## 13. 分阶段落地

### M1：图片闭环（已确认先做）

| 端 | 改动 |
|---|---|
| Connector | `attachment-extract.ts`、`attachment-index.ts`、`attachment-fetch.ts`、`attachment-policy.ts`；transcript 投影；`session.attachment.fetch`；上传；允许名单工具（`dsh_im_return_file`）提取；单测 |
| Server | `session_attachments` 与 `attachment_blobs` 两张 PostgreSQL 表（SQLx 迁移）及 `PgAttachmentStore`；transcript 学习（`learn_transcript`）；`GET/POST` 端点；`attachment.ready` 广播；审计；TOML 配置 |
| Mobile | `MobileAttachment` 类型；`buildAttachmentUrl`；图片网格；最小"交付"虚拟消息（仅图片，保证无文本 turn 也能显示）；全屏预览（缩放）；状态与重试；`session-stream` 处理 `attachment.ready` |
| 协议 | `mobile.schema.json` + `openapi.yaml` + `asyncapi.yaml` 增补 |

验收：

- `present` 交付的 PNG 在手机以网格出现，点开可放大、翻页。
- 无 assistant 文本的 turn 仍能看到它交付的图片（最小交付消息，不要求完整交付卡）。
- 撤销 grant 后同一 URL 返回 403；重新授权后恢复。
- 25 MiB 的交付文件被拒（`413`），桌面显示原因。
- 桌面删除文件后手机显示 `unavailable`，不无限转圈。
- workspace 外的交付默认被拒，手机显示 `attachment_denied` 与原因。
- IM 场景经 `dsh_im_return_file` 返回的图片同样出现在手机（允许名单默认开启）。

### M2：文件卡、交付卡与保存

- 文件卡、文本预览、PDF/Office 下载后打开；`expo-sharing`、`expo-media-library`（需 `npx expo install` + 重建 dev build）。
- 完整交付卡组件 `delivery-summary.tsx`（数量、折叠、批量保存/分享）。
- 服务端可选缩略图变体（`?w=320`），降低弱网首屏成本。
- 验收：文本/PDF/图片保存与分享全链路；缓存清理在登出时生效。

### M3：消息附件与上行

- 消息 `image`/`file` 内容块投影（用 `ctx.attachments.readImage/readFileStream`）。
- 手机上行：选图/选文件 → 上传 Server → Connector 拉取 → `ctx.attachments.admitPromptContent()` → prompt content parts 扩展。
- 验收：用户在手机发一张图给桌面，桌面会话历史能看到该图。

### M4：通知与离线

- `deliverables/presented` 触发 APNs/FCM："本轮交付 3 个文件"。
- 后台预取策略与离线查看（加密缓存，另行设计）。

## 14. 测试计划

| 层 | 用例 |
|---|---|
| Connector 单测 | 事件→声明提取（含多文件、去重、turn 归属）；id 确定性；路径拒绝（越界、symlink、目录、NUL、敏感名单）；fetch 前后 stat 变更；single-flight；上传失败重试 |
| Connector E2E | 仿真 Host 发 `deliverables/presented` → transcript 带附件 → fetch → 假 Server 收到字节 |
| Server 测试（PostgreSQL 18） | 上传鉴权（错 device、错 session）；大小上限；sha 不符；学习型 upsert；`begin_fetch` 条件迁移与并发去重；下载 202/200/409/413；ETag/304 与 Range；grant 撤销后 403；并发 GET 只发一次命令 |
| 协议 | JSON Schema 校验新旧样例；openapi 契约测试 |
| 移动端 | `tsc --noEmit` + ESLint；手工矩阵（iOS/Android、深浅色、弱网、超长文件名、0/1/2/3/4/9 张图） |
| 安全 | 手机构造未知 id、跨会话 id、撤销后重放、超大 payload、`../` 与 symlink 场景 |

现行验证命令（在仓库根目录执行；本次文档更新未运行，不据此宣称通过）：

```sh
make check-server-rs        # Rust 格式、Clippy、PG-only 依赖检查与 workspace 测试

# 强制运行真实 PostgreSQL 18 集成测试（未配置 URL 时部分集成测试会跳过）
DSH_CONNECT_REQUIRE_PG=1 \
DSH_CONNECT_TEST_DATABASE_URL='postgres://dsh:dsh@127.0.0.1:5432/postgres?sslmode=disable' \
make check-server-rs

make test-connector         # Connector 类型检查、构建与单测
make test-e2e               # Rust Server + Connector + 可控 Host 跨端 E2E（PostgreSQL 18）
```

`DSH_CONNECT_TEST_DATABASE_URL` 指向具备 `CREATEDB` 权限的独立维护库（每个用例创建独立临时数据库），切勿指向生产或日常开发库；`make test-e2e` 默认使用独立临时 PostgreSQL 18 环境（需 Docker），也可用 `DSH_CONNECT_E2E_DATABASE_URL` 指定专用测试库。Office 预览转换链路另有集成测试目标 `server-rs/crates/infrastructure/tests/attachment_preview.rs`（可运行 `cargo --manifest-path server-rs/Cargo.toml test -p dsh-connect-infrastructure --test attachment_preview`）。

## 15. 风险与开放问题

| 风险 | 影响 | 缓解 |
|---|---|---|
| DSH 版本漂移（事件名/附件 ref） | 提取失效 | 所有版本相关逻辑收敛在 `host-session-adapter` 与 `attachment-extract`；锁定 rc.5；契约测试 |
| `present` 未挂载或模型不调用 | 无交付 | M1 兼容 `dsh_im_return_file` 允许名单；M3 增加"提示词约定"并在系统提示里引导 |
| 文件在声明后被修改 | 发错内容 | stat 基线比对 + 内容摘要 |
| 弱网大文件 | 体验差 | 20 MiB 上限、进度、Range、M2 缩略图 |
| 存储增长 | 成本 | 内容寻址去重、TTL、LRU、容量上限 |
| 撤销后本地缓存残留 | 隐私 | 登出/撤销清 expo-image 磁盘缓存与附件目录 |
| 手机端 `Image` 请求头在 Web 构建受限 | Web 预览失败 | 服务端 CORS 放行 `Authorization`；Web 用 fetch→blob URL 兜底 |

## 16. 已确认的决策

2026-11-02 与需求方确认，按下列结论执行：

| # | 决策 | 结论 | 影响 |
|---|---|---|---|
| 1 | workspace 外交付文件是否允许手机查看 | **默认不允许**；桌面开关 `allowOutsideWorkspaceDeliverables=false`，显式开启后仍写审计 | `present` 指向 `/tmp`、Downloads 等路径时，手机显示 `attachment_denied` 与原因；不静默隐藏 |
| 2 | 字节缓存策略 | **拉取式 + 点开才拉** | 手机不预取全量；首屏只加载 ≤ 2 MiB 图片，其余点击后加载 |
| 3 | M1 范围 | **只做图片**；文件卡、完整交付卡组件进 M2 | 无 assistant 文本的 turn 仍需最小"交付"虚拟消息，否则图片无处挂载 |
| 4 | 是否引入 `expo-sharing` / `expo-media-library` | **M2 引入**（`npx expo install` + 重建 Development Build） | M1 只做应用内预览，不提供保存/分享入口 |
| 5 | `dsh_im_return_file` 作为一等来源 | **默认开启 + 允许名单** | IM 通道返回的文件不再缺失；允许名单可配置关闭 |

第 5 项的理由：`dsh_im_return_file` 只在 IM 插件内存里登记文件，**不写 `deliverables/presented`**；只支持 `present` 会让"在 IM 里生成并返回图片"这一真实场景在手机上仍然看不到文件。把它作为一等来源并限定允许名单，可以在不外发任意工具路径参数的前提下补齐这条来源。

## 17. 附录

### A. 错误码

| 码 | 来源 | 含义 | 可重试 |
|---|---|---|---|
| `attachment_unknown` | Connector | id 不在会话声明索引 | 是（先自动重建 transcript；仍未知时可再次重试） |
| `attachment_unavailable` | Connector | 文件已删除、不可读或被沙箱拒绝 | 否（重载 transcript 后可能恢复） |
| `attachment_changed` | Connector | 声明后文件被修改 | 否 |
| `attachment_too_large` | Connector | 超过单文件上限 | 否 |
| `attachment_denied` | Connector | 路径策略或敏感名单拒绝 | 否 |
| `attachment_failed` | Connector | 读盘/上传失败 | 是 |
| `attachment_not_ready` | Server | 仍在拉取 | 是（202） |
| `attachment_expired` | Server | blob 过期 | 是（重新拉取） |

### B. 协议片段

```json
// GET /v1/mobile/attachments/att_... → 202
{ "state": "fetching", "retryAfterMs": 800 }

// GET → 409（桌面文件已变更）
{ "state": "failed", "errorCode": "attachment_changed" }

// POST /v1/connector/attachments/att_... → 200
{ "state": "ready", "bytes": 184320, "sha256": "9f2c…" }
```

### C. 与现有文档的关系

- 架构与安全基线：`docs/01-system-architecture.md` 第 9、12、13 节。
- 阶段与验收：`docs/04-implementation-roadmap.md`（本方案把 P3 的"图片和附件"提前为可独立交付的 M1/M2）。
- 移动端工程约束：`apps/mobile/AGENTS.md`（Expo SDK 版本化 API、lint/typecheck 门槛）。

## 18. 实施进展与验证记录（2026-11-03）

### 已合入与本轮修复

- M1 主体已由 PR #8 合入：协议附件模型、Server 学习型索引与 blob 下载、Connector 声明/读取/上传、Mobile 图片网格和全屏查看器。
- 本轮工作区继续修复真实闭环审查发现的问题：
  1. Mobile `parseMessage` 现在保留 `attachments` 与 `delivery`，否则 UI 永远收到空附件列表。
  2. Connector 的 `attachment.fetch` 方法名与命令分派保持一致，避免命令未到 Host 就返回 `method_not_found`。
  3. Host 字节读取改用完整文件契约 `{}`；不再把 Connector 的 20 MiB 上限错误当作 DSH 默认 2 MiB 的 ranged window。Connector 仍在读取前后执行 20 MiB 限制与基线校验。
  4. Server 移动 WSS 放行 `attachment.ready`；有待拉取附件时 App 保持实时监听，轮询仍作为兜底。
  5. 交付按 `candidate.turn` 归属到该轮最后一条 assistant 文本；无文本 turn 合成最小 delivery 消息，不再错挂上一轮。
  6. Server 启动时把上一进程遗留的 `fetching` 恢复为 `known`；桌面删除/不可读保留 `attachment_unavailable`，声明超限下载返回 `413`。
- 跨端 E2E 场景覆盖 `present → transcript → Host read → upload → mobile GET 200 + attachment.ready`，Host 仿真忠实执行 2 MiB 窗口与 32 MiB 完整文件限制，并校验手机收到逐字节一致的内容；现行通过 `make test-e2e`（Rust Server + PostgreSQL 18）复验。

### 验证记录与现行复验

以下为 2026-11-03 保留的客户端与 Connector 检查记录；旧服务端测试与服务端 E2E 通过结论已清理，本次文档更新未重新执行任何测试：

- Connector typecheck/build/test：当时记录 91 项通过。
- Mobile ESLint + TypeScript：当时记录通过；API/语音等 27 项测试通过，其中包含附件与 delivery-only transcript 解析回归。

当前服务端与跨端复验统一使用第 14 节列出的 `make check-server-rs`（含 `DSH_CONNECT_REQUIRE_PG=1` 的 PostgreSQL 18 集成测试）和 `make test-e2e`，未实际运行前不得补写通过结论。

### 仍需后续验收或实现

- 真实 DSH 会话 + 远端 Server + iPhone 已在 2026-11-03 完成附件图片验收，用户确认图片已显示；Android 真机仍未验收。Host 仿真 E2E 不等于这些门槛已通过。
- Mobile 的 `>2 MiB` 点击后加载和 Android 捏合缩放仍需补齐；当前全屏 `ScrollView` 缩放主要适用于 iOS。
- blob TTL 定时回收、LRU 与总容量执行仍未实现；当前只有配置、元数据时间与读取时 `last_used_at` 更新。
- M2 文件卡、文本预览、下载/保存/分享与完整交付卡，M3 消息附件和手机上行，M4 通知与离线增强均未开始。

### 图片原生加载与重试修复（2026-11-03）

- Grid 与全屏 Viewer 统一使用带 `loading / loaded / error` 状态的 `AttachmentImage`，不再把原生 HTTP/解码错误吞成空白灰块。
- `known / fetching` 下收到预期 `202` 后按秒有界重试；每次重试使用不含凭据的 `retry=<n>` 新 URL，避免失败 URL 记录阻断真正的新请求，`ready` 后仍以 sha256 同时版本化 URL 与缓存键。
- 非 pending 状态失败显示原因并支持点击重试；附件认证快照获取失败也会自动重试，不再整页停留于无 source 的空白状态。
- Mobile ESLint、TypeScript、30 项单元测试及 iOS/Android 生产 JS bundle 导出通过。
- 已用 iOS Simulator Development Build + 本地临时 HTTP 服务完成原生 smoke：首个请求返回 `202 application/json`，第二次 `?retry=1` 请求返回 `200 image/png`，测试图片真实显示。临时路由与服务已清理。
- 实际远端验收发现容器默认附件目录不可写且没有持久卷，导致上传快速失败；同时普通 transcript 轮询会把 `failed` 重置为 `known`，形成不断重试的循环。远端已挂载 `/data/attachments` 命名卷、修正应用用户写权限并恢复健康；Store 已保留传输/上传失败状态，移动 GET 作为显式重试边界。
- 修复后真实手机重新进入会话，两个附件均完成上传并进入 `ready`，字节已写入内容寻址目录，用户确认图片已经显示。附件状态回归的现行验证方式见第 14 节（`make check-server-rs` 与 PostgreSQL 18 集成测试），本次文档更新未重跑。

## 19. 正文图片与附件懒加载（2026-11-05）

### 展示与加载边界

- DSH 的 `![alt](desktop-path)` 不再在 Mobile 降级为无法打开的本地链接。Connector 仅在同轮附件路径精确匹配时，把 Mobile 投影中的目标改写为 `dsh-attachment://<attachmentId>`；原 Session Log、普通链接与歧义重复声明保持不变。
- 独立成段且能匹配当前消息图片附件的 Markdown 图片，在正文内使用 `contain` 展示；声明未携带宽高时，从原生 `onLoad` 读取真实尺寸并更新占位比例，不再固定为 16:10 或裁剪主体。
- 消息下方附件区统一为文件卡，默认不挂载图片加载器、不请求字节。正文图片与附件卡共享 MessageRow 的查看器；只有打开图片查看器才加载对应原图。
- `known` 附件不再单独触发会话实时等待；只有实际进入 `fetching` 的附件参与等待。普通网页链接和非图片附件行为不变。

### 验证

- Connector typecheck/build 与 97 项测试通过，覆盖精确路径、带空格 angle destination、普通链接、同名与歧义声明，以及 transcript 中的 Markdown 投影。
- Mobile ESLint、TypeScript、37 项测试与 iOS/Android 生产 bundle 导出通过，覆盖图片 AST、普通链接兼容、纯文本/TTS 投影和不透明 URI 校验。
- iOS Simulator 临时原生页使用两个独立附件完成 smoke：初始页面只请求正文引用的第一张图片，第二张附件卡没有请求；打开第二张附件后才产生其 GET，并在全屏查看器正确显示。临时路由与测试服务已清理。真实 DSH 会话的本次新交互与 Android 真机仍需另行验收。

## 20. 手机上行附件实现（2026-11-11）

### 已实现链路

```text
App 选择（ImagePicker / DocumentPicker）
  → POST /v1/mobile/sessions/{id}/attachments（原始字节 + 名称头）
  → Server 存 blob、登记 source=upload 的 ready 行，返回 atu_ 前缀 id
  → prompt 请求携带 attachments[]（服务端校验归属：同手机、同会话、同工作区）
  → Connector 从 GET /v1/connector/uploads/{id} 取回字节
  → 图片走 Host fileUploads.uploadImageStream，普通文件走 uploadStream
  → prompt content 统一以 { type: 'file', receiptId } 引用（Host 将图片回执还原为 image block）
  → 持久 user/message 的 image/file blocks 由 Connector 投影为 source=message 附件
  → 手机按需加载时由 Host attachments.readImage / readFileStream 读取原始字节
```

要点：

- **字节不走 prompt。** prompt 只传不可猜测的 attachmentId，Server 端 64 KiB JSON 限制不受影响。
- **归属反向校验。** `promptAttachmentParts` 拒绝非 `upload` 来源、跨设备、跨会话、跨工作区、未 ready 的 id；桌面交付（`deliverable`/`tool`）的 id 不能拿来当上行附件。
- **来源校验：** 上传要求 `prompt` scope（只读 grant 无法上传），TOML `attachments_mode = "readwrite"`；`read` 模式下上传端点返回 404 `attachment upload is disabled`（`server-rs/crates/adapter/src/attachments.rs`）。
- **名称安全：** 显示名不允许 `/`、`\`、NUL，最长 256 字符；MIME 以字节嗅探为准，识别为 `image/png|jpeg|webp|gif` 时按图片处理，其余按文件。
- **Connector 回执入口：** 图片经 `fileUploads.uploadImageStream` 保留图像模态，普通文件经 `uploadStream`；两者在 prompt 中都使用 `{type:'file', receiptId}`，由 DSH 自己解析图片回执，不把 Base64 塞进 RPC。
- **原始元数据：** Server 从已校验的上传行补充 `name`/`mime`，Connector 不再用 `atu_` id 替代文件名；旧 Server 未提供图片 MIME 时按字节签名识别，Host 缺少图片上传能力时明确拒绝，不静默降级为文件。
- **纯附件与持久投影：** Connector 不再强制文字 part；持久 `user/message` 的图片/文件块会挂回对应用户消息。手机使用日志坐标生成的 `att_` id，DSH 的 `sha256:` 持久引用仅留在 Connector 内，读取前仍校验会话授权和大小。实时与快照 WSS 中的用户附件块也会剥离，仅作为安全 transcript 的刷新信号。
- **手机归属：** 上传行记录 `mobile_device_id`，prompt 同时校验手机、桌面、会话与工作区，另一台授权手机也不能引用不属于自己的上传。
- **并发与传输预算：** 同一草稿的重试和发送共享上传 Promise，只产生一个 Server id；message/deliverable/tool 共用 12 项附件上限和 63 KiB 消息体预算（为响应信封预留 1 KiB）。

### 移动端交互

- 入口仍是输入区 `＋` → 「更多输入选项」，三个磁贴：拍照 / 照片与视频 / 添加文件。
- 选中后进入输入区上方的草稿条，可逐项移除、失败单项重试、继续添加；最多 6 项，单文件 20 MB。
- 存在附件时发送按钮可用，支持图文混发与纯附件发送；发送前保证所有附件处于 ready，否则不提交 prompt。
- 选择后立即后台上传，失败停留在草稿条并可重试，不阻塞继续输入。
- 发送使用上传完成后的最新附件快照；补传或重试成功后会携带新返回的附件 id，任一失败则保留草稿并阻止提交，不再静默退化为纯文字。

### 本轮验证

- 2026-11-11 客户端与 Connector 历史记录：Connector TypeScript 检查与 130 项测试通过（覆盖纯附件 prompt、图片/文件回执、用户消息持久投影、WSS 持久引用剥离、统一传输预算与两类 Host 字节读取）；Mobile lint、typecheck、109 项测试与 iOS/Android bundle 导出通过；鸿蒙壳 lint、typecheck 与 111 项测试通过。
- 服务端覆盖范围（现行代码位置）：图文/纯附件上行、原始元数据保留、双手机归属与设备令牌下载逻辑位于 `server-rs/crates/adapter/src/attachments.rs` 与 `server-rs/crates/infrastructure/src/attachments.rs`，现行复验运行 `make check-server-rs` 及配置 `DSH_CONNECT_REQUIRE_PG=1` 后的 PostgreSQL 18 集成测试。
- 跨端 E2E 场景：手机图片/文件原始字节上传 → Connector 下载 → Host 图片/文件回执 → 纯附件 prompt 闭环，现行通过 `make test-e2e`（Rust Server + PostgreSQL 18）复验。

旧服务端测试与数据库矩阵 E2E 结论已清理；本次文档更新未重新执行上述测试，不据此宣称新的通过结果。

### 未完成与边界

- 当时鸿蒙壳可编译，但 RNOH 暂无 `expo-image-picker` / `expo-document-picker` 的 JS API（`@expo-harmony` 版只提供原生模块桩），只能明确提示「鸿蒙版暂不支持选择附件」；2026-11-23 已通过独立鸿蒙原生选择器模块补齐，见第 23 节。
- 未做 iOS/Android 真机验收；附件选择、相机权限与上传只在静态检查、单元测试和受控 Host 跨端测试中验证。
- 未做真实 DSH 0.2.2-rc.1 的完整 Agent 冒烟；图片完整解码、持久消息内容与真机相机仍需在安装更新后的桌面 Connector 和手机 App 后验收。

## 21. 文档与 Office 应用内预览（2026-11-21）

### 预览策略

- 附件卡仍只在点击后加载字节。图片沿用现有全屏分页查看器；文档进入同一个 Modal 外壳，但不与图片混排翻页。
- MD 使用现有 `MarkdownText` 解析器渲染标题、列表、代码块与表格，不把文档放进执行 HTML/JavaScript 的 WebView。TXT/JSON/LOG 使用只读文本视图。
- PDF 下载到应用缓存后由本地 PDF 组件阅读；DOC/DOCX/PPT/PPTX/XLS/XLSX 通过 `GET /v1/mobile/attachments/{attachmentId}/preview` 获取服务端转换后的 PDF。
- 手机只携带 `attachmentId` 与 Bearer Token。通用文档下载器负责有界 `202` 重试、取消、手动重试、字节校验和安全缓存；原文件与 PDF 预览使用不同缓存键。缓存重开也必须重新鉴权：携带 `If-None-Match`，仅在授权后的 304 使用本地副本，200 替换缓存，401/403 清理，断网不直接展示旧内容。

### Server 与独立 Worker

- PDF 可直接预览；Office 预览由独立 Rust `server-rs/crates/preview-worker` 中的 LibreOffice Headless 完成。主 Server（`server-rs/crates/adapter/src/attachment_preview.rs` 与 `server-rs/crates/infrastructure/src/preview.rs`）与桌面 Connector 都不执行办公套件，Server 只处理 Connector 已授权上传的 blob。
- 令牌与地址分两侧配置且值必须一致：主 Server 在 TOML 中设置 `preview_worker_url`、`preview_worker_token`（以及可选 `preview_timeout_ms` 默认 `90000`、`max_preview_bytes` 默认 `52428800` 即 50 MiB）；独立 preview-worker 进程读取自身环境变量，令牌键为 `DSH_CONNECT_PREVIEW_WORKER_TOKEN`（其余环境变量为 `DSH_CONNECT_MAX_PREVIEW_BYTES`、`DSH_CONNECT_PREVIEW_TIMEOUT`、`DSH_CONNECT_PREVIEW_CONCURRENCY` 默认 2、`DSH_CONNECT_PREVIEW_SOFFICE`、`DSH_CONNECT_PREVIEW_LISTEN_ADDR` 默认 `127.0.0.1:8788`，见 `server-rs/crates/preview-worker/src/config.rs`）。Worker 只接受固定 Office 扩展名白名单，不接收桌面路径或展示文件名；转换使用临时目录、无 Shell 的进程调用、输入/输出上限与超时。
- 预览端点的 `202` 分为 `fetching`（桌面原文件拉取中）与 `converting`（PDF 生成中）；成功只返回 `application/pdf`。`preview_unavailable`、`preview_unsupported`、`preview_failed` 分别表示未配置 Worker、不支持格式和转换失败。
- PDF 派生文件按原文件 sha256 与转换器版本生成缓存键，存于 `<attachment_dir>/previews/<key前2位>/<key>.pdf`（`server-rs/crates/infrastructure/src/preview.rs`），原子发布并支持 ETag/304。转换状态不写入原附件的 `known/fetching/ready/failed/unavailable` 状态机。

### 部署与验收边界

- 主 Server 镜像（根 `Dockerfile` 默认目标或 `server-rs/Dockerfile`）不包含 LibreOffice。根 `Dockerfile` 的 `preview-worker` target（Rust `dsh-connect-preview-worker` 二进制，可运行 `make build-preview-worker` 构建）与 `docker-compose.server-rs.yml` 的 `office-preview` profile 提供可选独立容器；本地也可设置 `DSH_CONNECT_PREVIEW_WORKER_TOKEN` 后运行 `make run-preview-worker`（需本机 LibreOffice）。容器不发布宿主机端口，使用 `init`、只读根文件系统、临时 `/tmp`、移除 Linux capabilities、`no-new-privileges` 和无外部访问的内部网络。Worker 默认最多并发执行 2 个转换，排队也受超时约束；LibreOffice 子进程只获得最小环境白名单，不继承 Worker Token。
- 新增 PDF 原生组件后必须重新构建 iOS/Android Development Build 与鸿蒙 HAP。JS bundle、ESLint、TypeScript 和单元测试不能代替真实文档版式、分页、缩放、中文及权限收回的原生验收。
- PPT 动画/音视频不属于 PDF 静态预览范围；加密、损坏、超限文件应明确失败，不能无限等待。MD 内相对路径资源只有在另行显式交付并获得不透明附件 id 时才允许打开。
- 未实现上传进度百分比、断点续传与后台上传；大文件在弱网下仍是一次性请求。

### 本轮验证

- Server 预览覆盖场景：PDF 直出/304、Office `fetching → converting → 200`、single-flight、缓存、失败手动重试与撤权 403。对应实现与测试位于 `server-rs/crates/adapter/src/attachment_preview.rs`、`server-rs/crates/infrastructure/src/preview.rs` 及 `server-rs/crates/infrastructure/tests/attachment_preview.rs`；现行复验运行 `make check-server-rs` 与配置 `DSH_CONNECT_REQUIRE_PG=1` 后的 PostgreSQL 18 集成测试，本次文档更新未重跑，不宣称新的通过结论。
- 真实转换（历史记录）：ARM64 Worker Docker 镜像曾构建成功，并通过实际 LibreOffice 完成 DOC、DOCX、PPTX → PDF 与非空 `%PDF-` 输出校验。`scripts/ci/preview-worker-smoke.sh` 接收已构建的 Worker 镜像（通过 `IMAGE` 环境变量指定）执行真实 LibreOffice DOC→PDF smoke；本地可先运行 `make build-preview-worker` 构建 Rust Worker 镜像。复杂版式、中文字体和移动阅读器视觉仍需设备验收。
- 跨端复验：附件预览与上传闭环通过 `make test-e2e`（Rust Server + Connector + 可控 Host，PostgreSQL 18）执行；Host 仿真不能当作真实 DSH 生命周期验收。
- Rust Worker 独立部署现状：Office Worker 为独立 Rust crate（`server-rs/crates/preview-worker`），本地 `make run-preview-worker`、镜像 target `preview-worker` 与 Compose `office-preview` profile 均运行 Rust 二进制；复杂版式和移动端视觉验收边界不变。
- 主线 Mobile：ESLint、TypeScript、135 项单元测试、iOS/Android JS bundle、Expo prebuild 配置解析及 Expo Doctor 20/20 检查通过。
- 鸿蒙：ESLint、TypeScript、130 项单元测试、Hermes 导出与 unsigned HAP 原生构建通过；PDF/Blob HAR、CMake/C++ Package 已进入构建结果。
- 协议与发布：OpenAPI YAML、Compose 配置、全部 GitHub Actions actionlint 通过。真实移动设备上的版式、缩放、中文显示、取消和缓存清理仍待验收。
- 鸿蒙真机修正：初次白板日志确认文件已下载，但旧 PDF 包缺少匹配运行时实现。升级为 `@react-native-ohos/react-native-pdf@7.1.0` / 上游 `7.0.4` 后，兼容补丁必须保留其有效 ArkTS `PdfViewPackage`。已在 XYAO-W00（API 24）用签名 Release HAP 验证 DOCX 中文标题、正文、列表、表格显示及滚动到第二页；缩放、取消和撤权清理仍另行验收。

## 22. 正文文件链接与原文件下载（2026-11-21）

### 问题

助手正文中以 Markdown 普通链接交付的文件（如 `[报告.docx](/work/a/报告.docx)`）在移动端点击后提示"无法打开链接"。根因：Connector 只改写 Markdown **图片**链接为 `dsh-attachment://<id>`，普通文件链接保留桌面路径；移动端 `openLink` 只接受 `http/https/mailto`，其他 scheme 直接拒绝。

### 方案

1. **Connector 普通链接投影**：`rewriteAttachmentLinks` 同时处理 `![image](path)` 和 `[file](path)`，仅对路径精确匹配、非歧义的交付声明改写为 `dsh-attachment://<id>`。相对路径在 Connector 内按受权工作区根目录解析，且不得逃出该根目录；跳过 inline code span 中的示例链接。DSH Session Log 不变，桌面路径不离开 Connector。
2. **中途窗口兼容**：transcript 是滑动窗口，页面可能缺少 `turn/start`，助手消息 turn 为 0。此时回退到"该消息之前已声明的候选文件"做匹配，仍然只做精确路径匹配，不借用后续 turn 的文件。
3. **正文工作区图片**：助手消息里的本地 `![alt](path)` 即使没有单独 `present`，也会被视为交付意图。Connector 仅接受 PNG/JPEG/WebP/GIF 本地路径，并继续执行工作区边界、敏感名称、符号链接和大小校验；外部 HTTP 图片、普通文件链接和代码示例不会因此变成附件。匹配成功后，独立成段的图片由两端 `MarkdownText` 直接内嵌显示。
4. **Mobile 正文链接分发**：`openLink` 先解析 `dsh-attachment://` URI，在当前消息 `attachments[]` 中查找并调用 `onOpenAttachment`，复用现有查看器；未匹配时提示"附件不可用"，不退化为系统浏览器。普通 `http/https/mailto` 行为不变。
5. **不支持格式的下载页**：ZIP 等没有应用内预览器的附件也必须打开统一查看器，显示"暂不支持应用内预览"并保留原文件下载按钮；不得在 `openAttachment` 中静默返回。附件卡同样可进入该下载页。
6. **HTML 本地 WebView 预览**：HTML/HTM 与 `text/html` 先按原附件链路下载到 App 私有缓存并读取为文本，再用 WebView 的 `source.html` 直接渲染，避免鸿蒙 `file://` 访问受限导致黑屏；允许原型脚本运行，不注入 Token 或 Server 地址，外部导航被拦截，本地文件访问和通用跨域访问关闭。原附件大小限制仍为 2 MiB。
7. **原文件下载**：新增 `downloadOriginalFile`，走 `GET /v1/mobile/attachments/{id}` 获取原始字节（非 PDF 预览衍生文件），支持 202 有界重试、ETag/304 缓存重验、字节校验和原子落盘。缓存键与文档预览缓存隔离。
8. **真正保存到本地**：Android 通过 SAF 选择目录并创建真实文档；鸿蒙通过原生 `DocumentViewPicker` 选择保存位置并复制到返回 URI，两端均校验最终文件字节数。iOS 使用系统导出面板，由用户选择“存储到文件”。不得以 `Share.share` 或系统分享代替本地保存，也不得把 App 私有缓存显示为已下载。

### 安全边界

- 手机只持有不透明 `attachmentId`，不接触桌面路径。
- 原文件缓存复用前携带 Bearer + `If-None-Match` 重新鉴权；仅授权后的 304 可以使用缓存。
- 401/403 清理原文件缓存；登出/替换登录时同时清理文档预览和原文件缓存。
- 用户已显式导出到系统目录的副本不反向删除。

### 验证

- Connector：类型检查通过，链接改写测试覆盖普通链接、angle-bracket、相对路径、混合图片+文件、code span 跳过、歧义拒绝、“窗口从中途开始”回退，以及未 `present` 的工作区 Markdown 图片；全量 147 项测试通过。
- 真机日志：Connector 对真实会话的 `[wps-objectives-m1.html](prototypes/wps-objectives-m1.html)` 返回 `dsh-attachment://att_...`，确认相对路径与中途窗口两条链路均生效。
- 主线 Mobile：ESLint、TypeScript、139 项单元测试、iOS/Android JS bundle 全部通过。
- 鸿蒙：ESLint、TypeScript、130+3 项单元测试通过；签名 Release HAP 构建、安装和首屏启动通过。
- 下载与原文件导出：已通过 DOCX 附件卡验证（PDF 预览 + 系统分享面板显示原始文件名）；正文链接的最终点按交互仍需真机手动确认。
- 注意：长消息收起时仍使用完整 Markdown 渲染，仅按可见高度裁剪；可见正文链接可直接点击，展开入口只在已完成且实际超出预览高度时出现。

### 本地保存与 HTML 源码预览（2026-11-22）

- Android 使用 `StorageAccessFramework` 选择目录、创建文档、写入并校验原文件，重名使用数字后缀，失败删除未完成文件；不再调用系统分享。
- 鸿蒙新增可重复构建的 `modules/harmony-file-export` 原生模块，使用 `DocumentViewPicker` 与 `fs.copy` 保存，随后通过 `fs.open` / `fs.stat(fd)` 比较源和目标字节数，只有校验一致才返回 `saved`。保存 URI 不进入日志或返回给 JS。
- iOS 保留系统导出面板，由用户明确选择“存储到文件”，不宣称静默保存成功。
- 鸿蒙 HTML/HTM 先缓存到 App 私有目录并读取为文本，再使用已修补的 `@react-native-ohos/react-native-webview` 的 `source.html`，由 ArkWeb `loadData` 渲染；补丁同步写入构建使用的 HAR，使用空白页初始化并保护控制器生命周期。允许原型脚本运行，外部导航在原生层拦截，本地文件访问和通用跨域访问关闭，不注入凭据或远程站点地址。原文件大小上限 2 MiB；ZIP 等仍为“不支持预览+保存”。
- 验证：主线 Mobile 146 项、鸿蒙 134+3 项测试及两端 ESLint/TypeScript 全部通过。原生保存面板、取消、真实落盘和本地 WebView 显示需通过原生构建与真机验收，不能以静态检查代替。

### 鸿蒙 HTML 空白修复（2026-11-22）

- 真机冷启动日志显示，RNOH 网络请求使用的 WebCookieManager 在 Worker 线程抢先加载 ArkWeb，随后主线程创建 Web 实例报 `Init nweb failed`。在 EntryAbility 主线程、RNOH 启动前同步调用 `initializeWebEngine()` 后，最小 HTML 正常显示，控制器绑定与页面完成事件均恢复。
- 初始化通过 `plugins/with-arkweb.js` 配置插件生成；WebView 补丁同步覆盖 npm 源码、HAR 和 ohpm 副本，移除未经绑定的定时初始化、销毁时刷新等操作，并在原生层拦截 HTML 外部导航。
- 预览使用已鉴权下载的文本，不直接导航到带 `Content-Disposition: attachment` 的下载接口；增加 15 秒加载超时和重新加载入口。开发模式补齐共享组件的 `react/jsx-dev-runtime` 映射。
- 已通过鸿蒙 ESLint/TypeScript、134 项业务单测和 10 项构建脚本测试。Debug/Release 签名 HAP 构建和覆盖安装通过；PAD（API 24）实测最小页面的中文与样式、按钮 JavaScript、外部导航拦截及失败超时提示，用户确认原始 `html-preview-test.html` 已正常。临时诊断路由已移除；关闭 Metro 后，最终 Release 冷启动及原始附件渲染、脚本交互再次通过。旋转、分屏及其他附件格式本次未重新验收。

### 鸿蒙文档预览展示优化（2026-11-22）

- 顶部合并为“关闭 / 文件名 / 保存”工具栏，按实际安全区避让系统区域。取消固定大块黑色留白、底部文件名和 HTML 常驻限制说明，正文使用剩余空间，保留 HTML 文件自身样式。
- 文件名单行中间省略；关闭与保存操作至少 44vp 点击区域。工具栏跟随 App 主题，图片查看器保留原有布局。
- 外部导航仍在原生层拒绝，同时通知预览页短暂显示“预览中暂不支持打开外部链接”；通知不参与是否放行的决定。重复提示更新计时，关闭或重新加载时清理。
- 加载失败显示“暂时无法预览”和重新加载入口；保存入口始终留在工具栏。保存成功提示“已保存到所选位置”，用户取消时不再弹窗。
- 验证：鸿蒙 ESLint/TypeScript、134 项业务测试与 12 项脚本测试通过。原生通知测试覆盖外部网页、邮件、本地文件、允许的内联地址、通知异常和补丁升级幂等性。
- Release 签名 HAP 构建、PAD 覆盖安装及启动通过；本次原始附件页面布局、链接提示、保存反馈及旋转/分屏仍待真机交互验收。

### MD 预览长度不一致（2026-11-22）

- PAD 日志确认 `README.md` 的界面元数据为 8,872 字节，HTTP `Content-Length` 与收到的字节均为 9,066；失败发生在下载完整性校验，尚未进入 Markdown 渲染。
- 问题根因：早期学习型 upsert 在保留已上传摘要和 ready 状态的同时，仍从后续 transcript 覆盖 `bytes`，使返回的附件元数据与已缓存原文件不一致。
- 修复将上传后长度归属到摘要对应的 blob 记录，刷新时同时修复旧错误值，并使用摘要条件更新防止与上传完成竞态。现行 Rust 实现在 `PgAttachmentStore::learn_declarations`（`server-rs/crates/infrastructure/src/attachments.rs`）中通过 SQL `CASE` 在已有 `sha256` 时取 `attachment_blobs` 的字节数，并保护 `ready`/`fetching`/`failed` 状态与 `upload` 行不被声明刷新覆盖。客户端长度校验保持不变，临时诊断代码已移除。
- 修复生效需要更新并重启 Rust Server（`server-rs/`）；更新后关闭旧预览、退出并重新进入会话再打开附件，以重新获取历史消息中的附件元数据（仅刷新最新消息可能保留已加载的旧消息）。当时完成部署后，PAD 上原始 `README.md` 的大小已由 8.7 KB 修正为 8.9 KB；重开预览、标题/列表/链接渲染及长文滚动均通过真机验证。HTML 展示此前已由用户确认正常。
- 现行复验：附件状态与字节一致性测试位于 `server-rs/crates/infrastructure/src/attachments.rs` 与 `server-rs/crates/adapter/src/attachments.rs` 测试模块，运行 `make check-server-rs`（含配置 `DSH_CONNECT_REQUIRE_PG=1` 与 `DSH_CONNECT_TEST_DATABASE_URL` 的 PostgreSQL 18 集成测试）及 `make test-e2e` 验证；本次文档更新未重跑，部署由用户手动完成。
- 现行镜像构建：根 `Dockerfile` 默认目标构建 Rust Server（`dsh-connect-server`，启动参数为 `--config /app/config.toml`，挂载 TOML 到 `/app/config.toml` 并挂载持久卷到 `/data/attachments`），`preview-worker` target 构建 Rust Office Worker，也可使用 `server-rs/Dockerfile` 与 `docker-compose.server-rs.yml`；Admin 静态站点由 `apps/admin/Dockerfile` 独立构建部署，不再与 Server 二进制打进同一镜像。

## 23. 鸿蒙原生附件选择（2026-11-23）

### 实现

- 新增可重复构建的 `apps/mobile-harmony/modules/harmony-attachment-picker`，由 Expo Harmony autolinking 生成并链接 HAR；不修改 CNG 生成的 `harmony/`，不引入主线 SDK 58 的 picker 依赖，也不改协议、Server、Connector 或共享上传逻辑。
- 拍照使用系统 `cameraPicker`，只生成图片并写入预创建的应用缓存文件，不额外写入系统相册；相册使用未废弃的 `photoAccessHelper.PhotoViewPicker` 多选图片；普通文件使用 `DocumentViewPicker` 多选任意类型。相册与文档的系统临时 URI 不直接交给 JS，而是复制到应用缓存并比较源/目标字节数；超过 20 MiB 在复制前拒绝。
- 原生返回缓存 `file://` URI、原始显示名、MIME 和大小。缓存路径使用随机 UUID 与受限扩展名；MIME 优先由 Uniform Type Descriptor 推导，无法识别时为 `application/octet-stream`，不把未知图片伪标为 JPEG。
- JS 严格解析原生 JSON 结果，沿用 `createAttachmentDraft` 和现有 6 项、20 MiB、重名去重、上传、失败单项重试及 prompt 门槛。原生异常在选择器边界统一转成「无法添加附件」提示，取消不报错；旧 HAP 缺少模块时明确要求重新构建并安装。
- `PhotoAccessHelper` 在整批复制后释放，多选中途失败清理本批已生成缓存；发送前和失败重试期间保留缓存，不把临时授权 URI 当作持久文件。每个页面用所有权集合管理成功选择结果，未准入、移除、页面放弃和 prompt 成功均释放对应缓存，晚于页面退出返回的选择直接丢弃；删除只接受原生模块生成的 UUID 缓存文件名，JSON 严格解析失败也回收其有效缓存 URI。
- 上传完成会采用 Server 返回的权威 `kind`，HEIC 等非 PNG/JPEG/WebP/GIF 格式按普通文件展示，避免本地 `PhotoType.IMAGE` 与乐观消息类型不一致。
- 两个 Composer 入口不变；文件草稿卡补齐 188 宽度和卡内重试布局，相册入口文案收敛为「选择照片」，与实际能力一致。

### 验证边界

- 鸿蒙 ESLint、TypeScript、142 项业务测试与 12 项构建脚本测试通过；新增覆盖原生结果映射、数量截断、取消、非法 URI/MIME/大小、错误信息、缓存删除路径白名单及既有附件/新建会话回归。
- 完整 `setup:native` 与 unsigned HAP 构建通过，新模块已进入自动生成的 Expo host provider、OHPM HAR 依赖和运行时能力清单；ArkTS、C++/CMake 与 HAP 打包成功。构建未配置签名，未据此宣称安装或真机验收。
- 主线 Mobile ESLint、TypeScript、149 项测试与 iOS/Android 生产 JS bundle 导出通过；本次未修改主线或共享业务代码。
- 系统选择器、临时授权复制、相机写入、缓存读取和真实移动上传必须经新 HAP 的真机交互验收。静态检查、单元测试、模块自动链接或原生构建本身均不等于这些真机路径已通过。

## 24. 鸿蒙上传 URI 修正（2026-11-23）

### 真机问题与修复

- Release HAP 上选择图片后已出现草稿，但上传在读取本地文件时失败。Pad 日志明确给出 `ExpoModuleError: Only an empty or localhost file authority is allowed`，调用栈位于 `new File(uri)` 的 `decodeFileUri`；请求尚未发往 Server，因此这次失败不能归因于附件模式、反向代理或上传权限。
- 原生 `fileUri.getUriFromPath` 会生成带 bundle/provider authority 的系统 URI，适用于系统 Picker 与 `fs.copy`，但不能直接传给 Expo File System。修复后原生文件操作继续使用该系统 URI，返回 JS 的缓存地址改用 Expo Core 公共 `fileUriFromPath`，生成无 authority、正确转义的绝对 `file:///...`；JS 解析同步拒绝非空且非 localhost 的 authority，形成回归防线。
- 鸿蒙 `describeMobileApiError` 与主线对齐：若后续 Server 明确返回 `attachment upload is disabled`，提示管理员开启 `readwrite`，不再误报为找不到用户或授权。

### 验证

- 鸿蒙 ESLint、TypeScript、144 项业务测试与 12 项构建脚本测试通过；新增覆盖空/localhost/bundle authority URI、非法原生结果和附件模式错误文案。
- Release prebuild 与签名 HAP 构建成功，`verify-app` 校验代码签名、证书链及 debug Profile 后覆盖安装到 XYAO-W00（API 24）。产物 SHA256 为 `7463ab1ca456dc002b49f1dbc782756e5bdb56cbd5b28a4e673a515011b732e2`。
- 真机复验通过系统 PhotoPicker 选择一张图片后成功进入上传 ready 状态，JPG 文件卡显示约 510 KB 且发送按钮可用，未再出现 `decodeFileUri` authority 异常。复验只选择并上传附件，没有发送 prompt 或修改会话正文。

## 25. 鸿蒙 Pad 会话弹层居中（2026-11-23）

- expanded 的附件与模型弹层原先只设置 `justifyContent: 'center'`，在默认纵向 flex 下仅控制垂直位置，限宽 sheet 会贴左。两处 overlay 增加 `alignItems: 'center'`，保持 compact 底部弹层不变。
- 真机复验确认附件弹层在 expanded 下水平、垂直居中；与上一节的实际上传使用同一 Release 签名 HAP。

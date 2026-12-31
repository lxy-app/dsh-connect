# 本地 Messages 模型 fixture

仅用于本机测试与真实 DSH 双实例验收的确定性 DeepSeek/Anthropic Messages 兼容服务。只使用 Node 原生 `node:http`（ESM `.mjs`，无需安装依赖），只绑定 `127.0.0.1` 的随机空闲端口（`0`），**不发起任何外网请求、不读取真实凭据，也不落盘**。它不是外部真实模型服务。

## 启动与关闭

```sh
node apps/desktop/test/fixtures/messages/server.mjs
```

监听成功后，stdout 只输出一行 JSON（端口以实际为准）：

```json
{"event":"listening","ready":true,"host":"127.0.0.1","port":54321,"baseUrl":"http://127.0.0.1:54321"}
```

- 进程持续运行直到收到 `SIGINT` 或 `SIGTERM`；收到信号后停止监听、清理流式定时器与活动 SSE 连接、关闭全部连接、清空内存文件表并以退出码 `0` 退出。
- 运行期间不打印请求头、`x-api-key`、`Authorization`、请求正文或会话内容；错误响应也只返回固定文案，不回显解析器报错片段或输入内容。

## 接口

| 方法 | 路径（含别名） | 行为 |
|---|---|---|
| `GET` | `/healthz` | `200` `{"status":"ok","ok":true}`，供就绪检查 |
| `GET` | `/models`（别名 `/v1/models`、`/anthropic/v1/models`） | `200` JSON，`data` 恰有一个 `id: "deepseek-flash"` 的条目，并声明 `api_capabilities.anthropic_messages` 供 DSH 模型目录解析 |
| `POST` | `/v1/messages`（别名 `/anthropic/v1/messages`、`/messages`） | 校验 JSON 顶层为含 `messages` 数组的对象（否则 `400`），不校验 `x-api-key` / `Authorization`（任意 dummy 或缺省均可），始终返回 `200 text/event-stream` SSE |
| `POST` | `/v1/files`（别名 `/files`、`/anthropic/v1/files`） | 支持 `multipart/form-data` 的 `file` 字段、JSON 或原始字节；返回文件元数据并保存在内存中供复用 |
| `GET` / `DELETE` | `/v1/files`、`/v1/files/:id`（同样支持上述别名前缀） | 列举/查询/删除内存中的文件元数据，便于验证后续复用与回收 |
| `POST` | `/v1/chat/completions`（补充别名，非必需） | OpenAI `chat.completion.chunk` 格式 SSE，两个内容 chunk 拼接同为 `DSH fixture reply`，最后 `finish_reason: "stop"` 与 `data: [DONE]` |

### Messages SSE 序列

`/v1/messages`、`/anthropic/v1/messages`、`/messages` 每次按顺序发送带 `event:` 与 `data:` 的 Anthropic Messages 帧（`data.type` 与 `event` 一致）：

1. `message_start`（含 `message.usage`）
2. `content_block_start`（`index: 0`，`text` 块）
3. `content_block_delta`（`text_delta`，文本 `"DSH fixture "`）
4. `content_block_delta`（`text_delta`，文本 `"reply"`）
5. `content_block_stop`
6. `message_delta`（`delta.stop_reason: "end_turn"`，`usage.output_tokens`）
7. `message_stop`

两个文本增量 chunk 拼接结果固定为 **`DSH fixture reply`**。流以 `message_stop` 结束并关闭响应，**不发送 `data: [DONE]`**（DSH `dsh-llm-deepseek` 会把每个 SSE `data` 当 JSON 解析）。客户端中途断开连接不会导致进程崩溃。

### Files 元数据字段

`POST /v1/files` 返回示例字段（`id` 每次随机生成，时间字段为 ISO 8601 字符串）：

```json
{
  "id": "file_...",
  "type": "file",
  "filename": "image.png",
  "mime_type": "image/png",
  "size_bytes": 1234,
  "bytes": 1234,
  "created_at": "2026-12-30T04:00:00.000Z",
  "expires_at": "2027-01-06T04:00:00.000Z"
}
```

字段名与 `dsh-llm-deepseek` 的 `parseFileObject` 对齐（`created_at` 必须是可解析的字符串，`type` 为 `"file"`）。上传内容只在请求内存中计量字节数，元数据按 `id` 缓存在内存 Map 中，进程退出即清空。

## 与 DSH 对接示例

`dsh-llm-deepseek` 的规则：Messages 在 `baseURL` 下追加 `/v1/messages`（若 `baseURL` 已以 `/v1` 结尾则直接复用），Files 追加 `/v1/files`，而模型列表请求固定打到 origin 根路径 `/models`。因此以下 `baseURL` 均可直接指向本 fixture：

```sh
export DEEPSEEK_BASE_URL="http://127.0.0.1:<port>"          # 请求 /v1/messages、/v1/files、/models
# 或 export DEEPSEEK_BASE_URL="http://127.0.0.1:<port>/anthropic"  # 请求 /anthropic/v1/messages
export DEEPSEEK_API_KEY="dummy"                             # 任意非空 dummy；fixture 不校验也不记录
```

模型 ID 使用 `deepseek-flash`（或使用请求体中任意非空 `model` 字符串，SSE `message.model` 会原样带回）。启动 harness 的脚本应解析 stdout 首行 JSON 的 `port` 字段，使用 `GET /healthz` 做就绪确认，并在测试结束时向子进程发送 `SIGTERM` 等待退出。

本 fixture 只替代模型与 Files 提供方；真实 DSH 进程能否完成回合、会话持久化与双实例链路仍需由对应验收测试实际运行判定。

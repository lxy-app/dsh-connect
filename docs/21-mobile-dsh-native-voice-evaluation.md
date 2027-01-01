# 移动端使用 DSH 原生语音能力评估

- 评估日期：2026-12-19
- 核对环境：本机 DSH Desktop `0.3.0-rc.4`（`Runtime.getVersion`）、DSH Connect `0.3.3`；Connector 声明兼容 DSH `^0.3.0-rc.1`。
- 核对方式：只读查看已安装 DSH 的服务目录、配置目录与语音相关源码，以及本仓库现有移动端语音实现。**没有调用真实识别/合成服务、没有修改 DSH Profile，也没有做真机验收。** 下文“可行”是架构可行性判断；后续实现及静态/仿真验证状态见下节。

## 结论摘要

**可以使用，但不能把 DSH Web 的语音按钮或浏览器插件直接搬进移动端。** DSH 把语音能力放在 Host 进程里；手机是 DSH Connect 的远程客户端，不是 DSH Web Client。可用的边界是：

| 语音环节 | DSH 原生提供 | 移动端结论 |
|---|---|---|
| 麦克风采集、权限、按住说话 | 不提供。DSH 的只有浏览器端 `MediaRecorder` / Web Audio 插件 | 手机继续用 `expo-audio` 等原生能力自己完成。DSH 的“本地识别”指 **Host 所在机器**，不是手机。 |
| 语音输入（ASR） | Host `speechController.transcribe`，可由 DeepSeek 云端或 Host 本地 SenseVoice 提供 | **可通过 Connector 桥接**。手机先把完整录音转成 16 kHz 单声道 PCM16 WAV；DSH 只收完整录音，没有流式字幕。推荐录音期间先分片上传，松手后只剩 DSH 转写耗时（见第 5 节）。 |
| 语音播报（TTS） | Host `readAloud.plan` / `synthesize`，DeepSeek 云端 TTS 逐段流式返回 PCM | **可通过 Connector 桥接**。只能读 Session 中已完成的持久 assistant 消息；需要新增授权与流式中继。`synthesize` 以 200 ms 帧返回，首帧到达即可开始播放；DSH 原生只有开始/停止，产品已确认暂停、进度、语速及对应偏好不在范围内。 |
| DSH 账号、凭据、计费、Provider 选择与准备 | Host 的 `deepseekAuth` / `speechToText` / `textToSpeech` 统一处理 | 可以由 Host 处理，手机不拿 DSH 账号或 DeepSeek Key；但费用记在桌面 Host 的凭据上，需要桌面所有者明确同意。 |

因此，“用 DSH 原生”只是在 **Connector 进程内复用 Host 的语音 Provider 与朗读控制器**，不是新增一个 DSH Connect 配置项就能完成。它是跨 Connector、Protocol、Server、移动端双壳的特性。既然已确认不需要暂停、进度、语速控制及对应移动端偏好，DSH 原生播报的主要体验差距已经消失；仍建议先作为现有系统语音/火山方案之外的**可选后端**接入，验证通过后再决定是否收敛旧 Provider。

> **范围决定（2026-12-19，含后续确认）**：产品确认可移除暂停/继续、进度定位、语速控制及相应的移动端偏好；语音输入接受**说完后上传完整录音**，不要求边说边出字。朗读仍使用 DSH 的流式 PCM 帧，收到首帧即可播放，不需要等整条回复合成完成；但对象必须是已完成并持久化的回复，不能朗读仍在生成中的消息。音色仍受 DSH Host 全局设置限制。

## 后续更新：移动端本地暂停与续播

本文 2026-12-19 的评估与实施记录反映当时的范围。当前移动端已在本地播放器实现暂停与续播，Host 仍只处理合成、拉取和停止。轻点声波时暂停原生音频队列，保留播放位置与缓冲，停止发起新的拉取。已发出的请求可以完成，迟到的音频不会自动恢复播放。点击三角形沿用同一播放会话续播，长按停止才清空队列并取消桌面任务。暂停不会取消已开始的合成，未拉取完的流长时间暂停后可能因空闲超时失效。

## 实施状态（2026-12-19）

评审后已按修正方案完成源码实现，保留系统语音与火山 Provider，新增可选“DSH 原生（桌面）”：

- **Connector**：`native-speech.ts` 动态探测可选 `speechController` / `readAloud`，不把实验服务加入静态 inject。ASR 以 16 KiB 分片在内存中收集，固定开始时的 Provider/语言，松手后组装一次规范 WAV 并只调用一次 `transcribe`；重复 finish 失败关闭，取消可中止已提交的 Provider。TTS `start` 只做 plan，`next` 默认每次拉一帧并按真实消息归属逐次复核；停止、授权变更、离线和插件释放都会中止上游。
- **Server / Protocol**：新增 `speech` scope 和 8 个 Connector 方法、对应 Mobile REST 端点及严格 schema。普通操作同时要求桌面 grant 与有效用户策略；上传/播放操作绑定用户、手机登录设备、桌面和工作区。撤销后只有登记过的原发起者能执行清理；登出、设备/用户吊销、策略收紧会主动取消登记操作。音频不进入 Session 持久事件、附件或审计正文。
- **移动端双壳**：共享有界上传器保证顺序、尾包 flush、取消和稳定 finish requestId。iOS/Android 用独立 WAV/AudioPlaylist 播放器，鸿蒙用现有原生 PCM 输出；DSH 不暂停、不调速、不写火山缓存、不做任意文本试听，也不静默回退。只对 `idPersistent=true` 的已完成 assistant 回复开放朗读；每次 TTS next 带稳定 requestId，弱网重放不会跳过 PCM。
- **已验证（当时非 Server 项记录）**：Connector 419 项测试通过；主线 Mobile 静态检查及 278 项测试、iOS/Android bundle 导出通过；鸿蒙静态检查、174 项应用测试和 14 项脚本测试通过；Admin 生产构建通过。现行 Rust Server 语音链路由 [speech.rs](../server-rs/crates/adapter/src/speech.rs) 与 [speech_vertical.rs](../server-rs/crates/infrastructure/tests/speech_vertical.rs) 等测试覆盖，需通过 `make check-server-rs`（PostgreSQL 18）验证，本次未重跑。
- **未验证/限制**：没有调用真实 DeepSeek ASR/TTS，没有做 iOS/Android 原生构建、鸿蒙 HAP 构建或真机语音验收；E2E 的 Host 仿真不等于真实 DSH 语音 Bundle。当前 ASR finish、TTS start/next 受 120 秒 Connector/Server 命令上限约束，超时必须失败并使用原 requestId 查询/重放，不能换新 ID 盲重试。若必须支持更长的本地 SenseVoice 推理，应另做后台 job/status，而不是绕过 AbortSignal。

## 当前 DSH 实际提供了什么

以下为 `0.3.0-rc.4` 安装包中的事实。语音相关能力仍带 `experimental` 命名，且是可选 Bundle，不是所有 DSH 安装都一定加载。

### 1. 语音输入

Host 服务目录中有 `speechController`、`speechToText`。对应实现包为：

- `@deepseek-ai/dsh-experimental-speech-to-text`：具名识别 Provider 注册表；
- `@deepseek-ai/dsh-experimental-api-speech-to-text`：`speech` Remote；
- `@deepseek-ai/dsh-speech-to-text-deepseek`：`deepseek-asr` 云端 Provider；
- `@deepseek-ai/dsh-experimental-speech-to-text-sensevoice`：`sensevoice-local` 本地 Provider；
- `@deepseek-ai/dsh-experimental-voice-input-bundle` 与 `dsh-experimental-client-ui-voice-input`：可选 Bundle 和浏览器 UI。

`speechController` 给客户端的核心方法是：

```text
catalog()                                  Provider、选择、语言与录音上限
follow(signal)                             catalog 的状态流
configure({ providerId?, language? })      写 Host 的全局识别偏好
prepare(providerId, { downloadSource? })   开始/加入 Host 拥有的模型准备任务
cancelPreparation(providerId)              取消准备
transcribe({ audioBase64, providerId?, language? }, signal)
    -> { text, audioSeconds, inferenceSeconds }
```

关键限制：

- `transcribe` 只接受**完整录音**的规范 WAV：16 kHz、单声道、PCM16，base64 传入；默认 `maxAudioBytes = 4 MiB`、`maxDurationSeconds = 120`（均由控制器配置）。没有流式识别、临时字幕或识别历史。
- `transcribe` 不激活 Agent、不提交消息、不写 Session 事件；识别文本由调用方决定是否放进草稿。
- 云端 `deepseek-asr` 发往 Host 所配 DeepSeek origin 的 `/v1/tools/asr`，用 Host 的 DeepSeek 账号或 API Key 鉴权，按音频时长计费。该接口没有幂等键，Provider 不自动重试；桥接层也不能把一次超时当作可安全重放的请求。
- 本地 SenseVoice 跑在 **Host CPU** 上，首次准备需要下载模型（INT8 约 239 MB，另有运行时和 VAD），不是手机端模块。没有 DeepSeek 凭据且本地模型未准备时，输入不可用。
- 当前云端 Provider 只声明 `auto` 语言提示；本地 Provider 声明 auto/中/英/粤/日/韩。识别语言由 Host 的 Provider 决定。

本机实际核对：`Service.listService` 列出了 `speechController` 与 `speechToText`；Host 配置目录中存在 `speech-to-text`、`speech-to-text-deepseek`、`speech-to-text-sensevoice`、`api-speech-to-text` 这些条目。截图中的“听写 · 云端识别”也说明当前机器走的是 DeepSeek 云端识别。

### 2. 语音播报

Host 服务目录中有 `textToSpeech` 与 `readAloud`。对应实现包为 `dsh-text-to-speech`、`dsh-text-to-speech-deepseek`、`dsh-read-aloud`、`dsh-client-ui-read-aloud`、`dsh-read-aloud-bundle`。

`readAloud` 的核心方法是：

```text
follow(signal)                 ready / sign-in-required / unavailable，以及 voices、voice、sampleRate
configure({ voice })           写 Host 的全局音色偏好
plan({ sessionId, messageId }, signal)
    -> { seq, segments[{ start, end }], dispatchBelowMs, sampleRate, voice }
synthesize({ sessionId, messageId, seq, voice, start, end }, signal)
    -> AsyncIterable<{ pcm }>      200 ms 一帧的 base64 PCM16 单声道
sample({ voice, language }, signal) -> AsyncIterable<{ pcm }>    Host 固定句子的试听
```

关键事实：

- `plan` 从 Host 的 Session 持久日志读取**已完成的 assistant 消息**，在 Host 内把 Markdown 转成朗读文本并分段；`plan` 不把整条文本发给客户端。`synthesize` 只接受该消息当前配置下的一个规划段，因此不能借这个接口朗读任意文本。
- 音频为 16-bit 单声道 little-endian PCM；唯一的 TTS Provider 是 `deepseek-tts`，发往 `/v1/tools/tts`，24 kHz，音色只有 `stella`（默认）和 `tide`，单次请求最多 5000 字符，按提交字符计费。凭据同样来自 Host 的 `deepseekAuth`。
- DSH Web UI 的播放方式类似“先取 plan，在已收音频快到期时才请求下一段，边收边播”；`dispatchBelowMs` 默认 15 秒。这样提前停止时不会为尚未听的内容计费。
- 当前 `readAloud` **没有暂停、进度定位或语速控制，也不能朗读仍在流式生成的回复**；只能读最终消息。但音频输出本身是流式的（200 ms 一帧），客户端可以在收到首批帧后立即播放。离开 Session、取消或断开连接会中止合成。
- DSH 的 `readAloud` Remote 在 liveshare 中被列为仅所有者可用，备注正是合成费用由所有者支付。这与 DSH Connect 的多用户远程授权模型不完全一致。
- 本机 `Service.listService` 已列出 `textToSpeech` 与 `readAloud`；配置目录中存在 `text-to-speech`、`text-to-speech-deepseek`、`read-aloud` 条目。

## 为什么移动端不能直接调用

1. 移动 App 只认识 DSH Connect Server 的 `/v1/mobile/*` 与事件流。DSH 的 `speech` / `readAloud` 是 DSH Web 的 Typert Remote，需要通过 DSH Web Connection 的认证与 `/api` 通道；手机没有 DSH Web 的登录态，也不应拿到它。
2. DSH 自带的语音输入控件是浏览器插件：`MediaRecorder` 录音、Web Audio 转 WAV、`AudioContext` 播放。React Native 不能直接复用这些实现，且 App 没有运行在 DSH Web 页面里。
3. DSH Connect Server 不在 DSH 进程内，也不应读取 DSH 文件或 Session 日志。**唯一合理的调用点是 Connector**：它本来就是 DSH Host 里的 Cordis 插件，可以通过 `ctx.get(...)` 取得可选 Host 服务（现有代码已用同样方式动态获取 `messageFeedback` 等可选服务）。

所以“使用 DSH 原生能力”的正确含义是：

```text
手机录音/播放（自做）
  -> DSH Connect Server（新协议端点与授权）
  -> Connector（新语音桥）
  -> DSH Host 的 speechController / readAloud（原生能力）
```

## 接入需要补的东西

### 1. Connector 语音桥与能力探测

- 用 `ctx.get('speechController')`、`ctx.get('readAloud')` 做运行时能力探测，而不是只看版本号。当前安装包的语音相关包都是 `0.3.0-rc.4`，但 Connector 声明的最低兼容版本是 `^0.3.0-rc.1`；不能假定 rc.1 也有这些实验服务。缺失或未启用时，移动端应看不到“DSH 原生”相关能力，不影响现有语音。
- 在 `connector/dsh-plugin/src/host-api.ts` 增加这些 Host 面的最小结构类型，在各方法调用处转发 `AbortSignal`。`transcribe` 的失败要保留 `speech/transcription-failed` 的 `code`，朗读失败保留 `readAloud/synthesis-failed` 的 `code`；移动端只显示本地化文案，不显示 Host 诊断细节。
- 与 DSH 的“选择后不中途换 Provider”保持一致：一次录音选定 Provider 后失败就失败，不在连接器层偷偷回退到火山或系统语音。移动端若不是自动选择，不改变 Host 的全局偏好。
- 朗读要从 `follow` 读取 Host 当前是否可用、当前音色、采样率；不要在手机端复刻 DSH 的 autoOrder 或凭据判断。

### 2. 协议与 Server 通道

语音端点已按本节方案实现（见上文「实施状态」）；以下是设计时核对的通道约束，仍适用于理解分片与帧预算：

- Server 语音路由的 JSON body 上限 `BODY_LIMIT` 为 64 KiB（`server-rs/crates/adapter/src/speech.rs` 的 `DefaultBodyLimit`），Connector WebSocket 传输默认 `maxPayload` 也是 64 KiB（`connector/dsh-plugin/src/lib/transport.ts`）；`server-rs` Connector 路由自身的 WS 读上限 `CONNECTOR_READ_LIMIT` 为 448 KiB（`server-rs/crates/adapter/src/connector/route.rs`），但端到端有效载荷仍受上述较小上限约束。
- 16 kHz 单声道 PCM16 约为 32 KB/s；120 秒原始 WAV 约 3.84 MB，base64 后约 5.12 MB；即使 2 秒录音的 base64 也已超过 64 KiB（扣除 JSON 开销后更早触顶）。因此识别不能走现有 `POST` JSON/WS 命令。
- 播报可以按 DSH 的 200 ms 帧转发：24 kHz 时一帧 PCM 为 9,600 字节，base64 约 12.8 KB，放入现有 64 KiB 帧有空间；但**仍然需要新的流式协议**，不能把音频混进 Session 的持久 `seq` 事件。逐帧转发也让“首帧即播、不等整条回复合成完”成为可能。

建议的最小协议设计：

- **语音输入**：专用原始音频上传 HTTP 端点（不做 base64 放进 JSON），带会话/工作区鉴权、大小与时长上限。Connector 收到后编码为 DSH 要求的 base64 WAV，调用 `speechController.transcribe`；返回只含文本和限额元数据。音频是短命数据，不写附件表、不写审计正文、不写 Session。
- **语音播报**：按 `sessionId + messageId` 请求 plan，仅把分段边界与帧类型发给手机；手机在播放接近当前段末尾时再请求下一段。Connector 调用 `synthesize`，把每帧 PCM 作为临时流事件中继。取消、断线或切换消息时必须取消对应的 `AbortSignal`。音频帧不是 `seq` 事件，不能重放进历史。
- **幂等与重试**：ASR/TTS 均按量计费且没有幂等键。自动重试会造成重复计费；桥接层只能提供显式重试，并避免超时后盲重发。TTS 的提前停止应通过取消流尽量停止后续段的合成。

### 3. 授权、计费与数据边界

现有的 `read / prompt / cancel / approve` 授权不够。只读权限的用户若通过朗读把回复发到 Host 所有者的 DeepSeek 账号，会产生费用并把回复文本交给云服务；因此至少需要新增明确的**语音权限**（可再分 ASR 与 TTS，或作为单独的桌面授权开关），并由 Server 校验、Connector 再校验 session → workspace 归属。

- 需要桌面所有者明确同意“声音由哪一方的 DSH 凭据支付、文本/音频会离开设备到 Host 或 DeepSeek”。输入会把音频发到桌面 Host；选择云端 Provider 时再由 Host 发到 DeepSeek。朗读会把助手回复发送到 TTS 服务。现有移动端火山方案则把凭据保存在手机 SecureStore 并直连火山。
- 新权限必须随撤销/收回授权立即失效，和现有 grant 一致；连接器收到取消要停止上游请求。
- 不应为此把 DSH 账号令牌复制到手机，也不应让 Server 读 DSH Session 文件拼朗读文本。`readAloud.plan` 已经在 Host 内读取并校验消息。
- 若服务器支持多个用户，Host 的 DSH 凭据只有一个：需要决定是仅设备所有者可用，还是允许被授权的其他用户消耗所有者的额度。

### 4. 移动端改动与产品限制

- 保留现有系统语音和火山 Agent Plan 两条链路，新增“DSH 原生（桌面 Host）”为可选 Provider。当前实现、凭据存储和流式识别在 `apps/mobile/src/providers/voice-provider.tsx`、`apps/mobile/src/features/session/use-voice-transcription.ts`、`apps/mobile/src/lib/volc-asr.ts`、`apps/mobile/src/lib/volc-tts.ts`；鸿蒙壳有独立副本。新能力要同时接线两个壳，不能只改 `mobile-shared`。
- 录音：手机自己申请麦克风权限并输出 16 kHz 单声道 PCM16；按 DSH 的规范封 WAV（含长度校验），遵守 Host 通过 `catalog` 公布的字节/时长上限。当前火山通路已经能取 16 kHz 单声道 `useAudioStream`，但现在是边录边发 WebSocket。DSH 仍以完整 WAV 为一次提交单位，但手机可以在录音期间先分片上传、由 Connector 凑齐后提交（见第 5 节）；没有中间文字。
- 播报：只在 `MobileMessage.idPersistent === true` 的已完成 assistant 消息上显示按钮；`message.id` 才是 DSH 的持久 `message.id`（`apps/mobile-shared/types/mobile.ts`）。合成中未落盘的消息、仅有 `message-{seq}` 的显示回退消息、用户消息和工具消息不能直接交给 `readAloud`。DSH `plan` 的 seq 与 DSH Connect 的事件 seq 也不能混用。
- 按 2026-12-19 范围决定，现有移动端的暂停/继续、进度定位、语速控制及对应偏好可以移除；DSH 原生朗读只提供开始/停止即可。这样无需为了暂停/语速额外做本地缓冲播放器或改 DSH 上游；提前停止时仍应取消未开始的段，避免为未听内容继续计费。DSH 没有按设备保存的独立音色，`configure` 改的是 Host 全局偏好，不宜由手机静默修改；试听可用 Host 固定句子的 `sample`。是否保留现有播报缓存（它不属于上述已移除范围）需另行决定。
- 已确认语音输入接受完整录音后转写：DSH 原生识别没有中间字幕，体验从“边说边出字”变成“说完后等待最终文本”。播报则不需要等整条回复合成完：`synthesize` 的 PCM 帧可边收边播；仍不能朗读正在生成的回复，必须等消息完成并可用 `messageId`。

### 5. 松手后低等待：录音期间分片上传

DSH 的转写边界仍是完整录音，但**不必等松手才开始上传**。把“流式上传”做在 DSH 外围，可以去掉松手后的上传耗时；DSH 的 API 不需要改。

1. **开始录音**：创建新的上传会话 `uploadId`。手机把 `useAudioStream` 取得的 16 kHz 单声道 PCM16 按约 500 ms 切片（约 16 KiB 原始 PCM，base64 约 21.3 KiB），通过独立的 HTTP 上传端点逐片发送，带 `uploadId + seq` 和现有访问令牌。Server 校验鉴权与录音上限后，立即用小消息转发给 Connector；Connector 只在内存中按序追加。每片小于上述 64 KiB 的语音 body / Connector 默认帧上限，不需要放开整段音频的 5 MB 消息。
2. **松手**：发送结束片与 `end`。Connector 检查总字节/时长，补齐规范 WAV 头，然后**只调用一次** `speechController.transcribe`。计费仍是一次完整录音。Server 与 Connector 都不落盘。
3. **取消、断线、切会话或超时**：丢弃该 `uploadId` 的缓存，不调用云识别；状态不写入 DB、附件、审计正文或 Session。上传分片失败可以按 `uploadId + seq` 显式重传去重，但**转写请求不自动重试**。
4. **上限**：以 `speechController.catalog()` 为准（当前默认 4 MiB / 120 秒），Server 与 Connector 两侧都检查；超限应提前停止并提示。

这样松手后的关键路径从“剩余全量上传 + Server 转发 + 转写”缩为“结束片到达 + 转写”。录音越长、上行越慢，收益越大；短句主要省掉几百 KB 的上传，但**DSH 转写本身仍需等待整段结果**，流式上传不能消除它。需要先用 Spike 量出松手到最终文本的分段耗时，再决定是否值得做。

还可以进一步缩短体感等待：

- **预热 Provider**：进入语音界面或按下录音前读取 `catalog`/`follow`；已就绪就不要临时准备。本地 SenseVoice 的模型下载和唤醒应经用户确认后再 `prepare`，云端 DeepSeek Provider 没有模型下载步骤。
- **句末静音预提交（可选，需注意计费）**：仍按住但检测到句末静音时，先用当前已有音频发起一次 `transcribe`；松手时若没有新增语音就采用结果，否则取消并提交最终版本。它能把常见短句的转写时间藏进“按住说话”的时间里，但被取消的请求仍可能已经计费。
- **真正的“边说边出字”**：DSH `0.3.0-rc.4` 的官方识别 Provider 只有完整转写，没有中间结果 API。可行路径是用现有 Volc/系统 ASR 先出临时字幕、松手后用 DSH 最终文本替换（双识别、双计费、文字可能跳变），或推动 DSH 上游增加流式转写接口。不要用不断增长的整段音频反复提交来冒充流式，也不要随意按 VAD 切碎多次提交后直接当最终结果：会重复计费，并有边界丢字/重复、语句不连续的质量风险。

## 不推荐的做法

- 手机或 Server 直连 DSH Web 的 `/api/speech/*`、`/api/readAloud/*`：需要 DSH Web 认证，绕过现有 Connector 信任边界，远程手机还必须知道 DSH 的本机地址。
- 从 Server 读 Session 日志自己拼朗读文本：违反“Session Log 只由 Connector 通过 Host API 读取”，也重复实现 DSH 的 Markdown 朗读和分段规则。
- 把录音塞进现有附件上传并长期保存：DSH 的语音约定是临时音频，不进 Session 事件；附件会有 TTL、可下载和审计语义，不匹配。
- 把 DSH 的实验语音服务当作所有安装都有的稳定 API 并作为唯一语音来源，或替换现有系统/火山 Provider。

## 建议

1. **先做小范围只读探针/Spike，不要直接改产品默认值**：在 Connector 内确认 `speechController.catalog()`、`readAloud.follow()` 的状态，再用 Host 的真实凭据各试一次 ASR 与一条已完成消息的朗读。确认 Provider 可用性、当前权限、真实接口行为与计费。
2. 若产品接受 Host 凭据付费和新权限：先交付“DSH 原生语音”作为**可选后端**，提供开始/停止式的单条消息朗读，以及**录音期间分片上传、松手后一次性提交 DSH** 的语音输入；播报按 DSH 的 PCM 帧边收边播。保留系统语音/火山为默认或可切换。暂停、进度、语速及对应偏好按范围决定移除，不再作为接入前置条件。分片上传不改变 DSH 的批量转写语义，也不保证松手后立即出字。
3. 若不能接受多用户共享桌面 Host 的计费，或需要保留按设备的音色/播报缓存等 DSH 原生没有的体验：可以继续保留现有系统语音/火山方案，或先只把 DSH 原生作为可选后端，不要把它当成唯一语音来源。

关键待确认项：Host 凭据由谁付费、被授权用户是否可以用、是否允许回复文本/录音离开设备、是否接受 DSH 实验 API 的版本漂移、是否启用可能重复计费的句末静音预提交，以及是否需要为 per-call 音色等剩余差异修改 DSH 上游。

## 本评估的证据与验证状态

- 已做：只读检查本机 DSH `0.3.0-rc.4` 的 `Runtime.getVersion`、Host 服务目录、Host 配置目录与上述语音相关包 README/类型/实现；检查本仓库 Connector 可动态获取可选 Host 服务的现状、Server/Connector payload 上限、现有移动端语音实现与 `idPersistent`。
- 未做：没有通过 DSH `transcribe` 发过音频、没有调用过 `readAloud` 或真实 DeepSeek ASR/TTS，也没有在 iOS/Android/HarmonyOS 真机上验证；DSH 包 README 自己也说明其测试使用回环服务替身，没有用有效凭据访问生产语音接口。因此本文不声称真实接口、费用或语音质量已验收。

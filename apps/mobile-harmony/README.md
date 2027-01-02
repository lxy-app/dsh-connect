# DSH Connect HarmonyOS

DSH Connect 的鸿蒙运行时壳。与 `apps/mobile/` 的 iOS/Android 主线并列：**共享业务源码，但不共享 Expo 依赖版本或原生构建产物**。

当前基线为 Expo SDK 55.0.31 + RNOH 0.84.1，已在 HUAWEI Mate 80 Pro（HarmonyOS 7 / API 26）上完成签名 HAP 构建、安装、用户登录和真实远程 DSH 会话验证。

新建会话与主线共用“创建 → 可选会话模型应用 → 附件上传 → 首条 prompt”编排和语音转写 Hook。会话模式独立于模型，默认「跟随桌面默认」时创建请求省略 `agentPreset`（不等同 `standard`），可显式选择「智能体模式」(`ptc`) 或「传统模式」(`standard`)；DSH 0.4.1 起 `cordis` 退役，旧会话徽标按传统模式显示；显式创建结果缺少模式或与选择不一致时禁止发送首条指令。新建页从工作区模型目录读取可选模型，选择先保存为本地草稿，提交时使用独立稳定 requestId 应用到新 Session，不修改桌面默认；模式与请求标识在重试时保持不变，失败重试不会重复已确认的模型切换。火山 ASR 依赖实时音频原生模块；拍照、相册图片与普通文件通过 `harmony-attachment-picker` 原生模块进入同一附件草稿和上传链路，不以静态检查代替 HAP 与真机验收。

「会话」Tab 直接返回当前聊天或新会话草稿，切换 Tab 保留当前详情并暂停隐藏聊天的同步。冷启动按服务器、账号和手机登录设备隔离上次选择，仅用标识重新查询对应桌面、工作区的可读会话。无选择或无法确认时进入「新会话」，不默认打开列表首项。手机可从左上角或“继续已有会话”打开抽屉，Pad 保留常驻主栏。顶部选择模式，输入框上方可切换桌面和工作区，点击发送时才在在线且有 `read + prompt` 权限的工作区创建。设备页保留“我的设备 / 共享设备”、空间可见性提示以及按设备查找会话入口。以上行为仍需鸿蒙真机验收。

会话侧边栏与 Pad 常驻主栏共用工作区排序模式：至少两个已授权工作区时显示入口，支持专用手柄拖动和无障碍上移/下移。仅包含工作区 ID 的展示偏好写入 App 私有文档目录，按 Server、账号和桌面隔离，并同步到新建会话与设备页；撤权、新增、更名、损坏数据回退和默认选择规则与主线一致。拖动手势、重启恢复、离线及真机无障碍操作仍需在鸿蒙手机与 Pad 上验收。

会话过程与主线共用有序分组：整轮标题只显示状态和用时，不提供整轮折叠；相邻工具步骤形成可独立折叠的过程组，可见中间回复与最终回复始终留在折叠区外。组身份使用首个成员的事件 seq，手动开合状态优先于运行态默认值。会话标题下保留设备名、在线标识和工作区名。输入框「＋ → 更多输入选项」底部只读展示会话模式，只读用户可在模型区域查看。进入会话和手动刷新时读取 preset，未知或失败时显示「模式未获取」。执行中且有 `cancel` 权限时，输入框内部右侧显示与「＋」、发送和语音入口并存的主题中性实心圆形停止按钮；录音时入口保持可触达，仅有 `cancel` 权限时位于只读 composer 右侧；确认后仅取消当前会话的当前 Turn。用户气泡与主线共用专家引用展示：有效可选投影显示「专家 · 显示名」，旧修订提示「已更新」，字段缺失或不可用回退原始指令文本；该展示不改变 transcript 原文，专家选择另由共享选择弹层完成，显示投影不用于发送或推断名称。静态检查不等于鸿蒙真机视觉验收。

Markdown 表格与主线共用列宽计算和渲染结构：表头增加留白，短表铺满可用宽度，超宽时在表格内部横向滑动；横滑手势、滚动指示和实际视觉效果仍需 HAP 真机验收。

## 账号激活与登录

鸿蒙端与 iOS/Android 使用同一邀请制账号流程：首次使用时，必须先在浏览器打开邀请人提供的 `/activate#code=...`，完成邀请码校验、邮箱验证码确认和密码设置，再返回 App 使用 Server 地址、邮箱和密码登录。App 内没有邀请码输入或注册入口，邀请码不能代替账号密码。

邀请激活固定创建 `active` 的 Member，只建立账号身份，不授予设备、空间或 scope，也不能代替 Web/桌面使用的桌面配对码。个人桌面在 Web 激活后的首台设备引导或“我的设备”中接入；跨用户共享仍由访问策略和桌面显式授权决定。Owner/Admin 的 `POST /v1/admin/users` 仍是受信 break-glass 运维通道，因此并非所有 active 账号都必然经过邀请与邮箱验证。

## 回复操作与消息反馈

- 新建会话和聊天输入框聚焦时，模型入口与模型列表使用跟随主题的单色图标。支持 DeepSeek、Kimi、Claude、OpenAI、Gemini、Qwen，未识别时显示立方体。
- 最终回复尾部与主线共用“复制 → 点赞 → 点踩 → 朗读”操作条。播放时显示五条动态声波，轻点暂停，再点三角形继续，播放或暂停时长按停止。鸿蒙系统 TTS 不支持暂停，轻点即停止。输入区上方不再显示播放控制条。
- 复制使用 `expo-clipboard@55.0.17` 与 `@expo-harmony/expo-clipboard` 原生适配，通过 Autolinking 调用真实 `setStringAsync`。只写剪贴板，不申请 `READ_PASTEBOARD`；新增模块后必须重新 `setup:native` 并构建 HAP。
- 系统 TTS 与 Android 一样只提供停止，不调用鸿蒙未实现的 `Speech.pause()/resume()`；火山 PCM 播放仍支持真实暂停/续播。
- 反馈只面向具有 `idPersistent=true` 的闭合回复，要求 `prompt` scope，经 DSH Host `messageFeedback` 写入 Session Log。分类、详情、撤销和版本冲突逻辑与主线一致；Server 不保存反馈结果或持久幂等副本。

## 环境要求

- Node.js 24（npm / Metro / prebuild）。
- DevEco Studio 6.1+，含 HarmonyOS SDK、OHPM、Hvigor、hdc。
- 真机开启开发者模式；安装前需要本机签名材料。
- 不需要 Android SDK 或 adb。

## 安装与检查

```bash
npm ci --legacy-peer-deps
npm run check       # ESLint + TypeScript
npm run doctor      # DevEco / SDK / Metro / RNOH 诊断
```

本工程独立维护 `package-lock.json`。不要因为 `apps/mobile/` 升级而修改本目录版本；先看上游支持矩阵。

## 品牌主题

`src/constants/theme.ts` 与主线 Mobile 使用同一套银白品牌令牌：浅色 accent 与 textSecondary 统一为品牌炭黑 `#232529`，分别覆盖灰色按钮、次级文字与未选中图标，主文字保持 `#181B20`；深色图标白 `#F4F6F8`，语义状态色独立保留。深色会话页与主线对齐 WorkBuddy：背景 `#1A1A1A`、用户气泡 `#383838`、时间居中显示在消息组上方。应用图标与启动资源由 `assets/logo-candidates/build-icon-assets.py` 生成；原生图标变化需重新执行 `setup:native` 和 HAP 构建，静态检查不代表真机视觉验收。

## 启动 Metro

```bash
npm start
```

公开的开发 Server 地址可在启动命令中指定：

```bash
EXPO_PUBLIC_DSH_CONNECT_SERVER_URL=https://dsh.lxy.app npm start
```

`EXPO_PUBLIC_*` 会进入 JS 包，只能放公开地址，不能放 token 或密钥。当前 DevEco 内置 Node 18 与 `@expo/env` 的 `util.parseEnv` 不兼容；原生构建不要依赖本目录 `.env`，请在命令环境中传入公开变量。

## 生成原生工程

```bash
npm run setup:native
```

该命令依次执行：上游 HAR 补丁 → Expo CNG prebuild → OHPM 安装 → 解压副本修正。`harmony/` 是生成物并已忽略，不要手改作为永久方案。`patch-upstream.sh` 也会调用 `patch-safe-area.sh`，让 safe-area-context 5.6.4 从主窗口同步读取 inset，避免冷启动竞态返回全零；`patch-pdf-autolinking.sh` 仅在旧包缺少 ArkTS Package 时移除无效注册；检测到有效 `PdfViewPackage` 与 `RTNPdfView` builder 时必须保留自动链接，避免原生视图白屏。`patch-audio-routing.sh` 会让 `expo-audio` 只在真正切换听筒/扬声器时调用系统输出路由，避免普通 TTS 播放或 ASR 录音在 Pad 上被无路由变更的 `System error` 阻断。`patch-networking-base64.sh` 修复 RNOH 0.84.1 的二进制 HTTP 请求体：解码 React Native 传入的 Base64 后发送原始字节，否则拍照上传会把 JPEG 当成 Base64 文本存储，手机和桌面均无法预览。

## 签名与 HAP 构建

如需真机安装，先生成 DevEco 调试签名材料，并把签名配置保存到本目录之外的本地 JSON5 文件：

```json5
{
  name: 'default',
  type: 'HarmonyOS',
  material: {
    certpath: '/absolute/path/to/debug.cer',
    storeFile: '/absolute/path/to/debug.p12',
    profile: '/absolute/path/to/debug.p7b',
    storePassword: '...',
    keyAlias: 'debugKey',
    keyPassword: '...',
    signAlg: 'SHA256withECDSA',
  },
}
```

然后执行：

```bash
export EXPO_HARMONY_SIGNING_CONFIG_FILE=/absolute/path/to/signing.json
npm run setup:native
npm run build:hap
```

产物位于：

```text
harmony/entry/build/default/outputs/default/entry-default-signed.hap
```

未设置签名文件时可以构建 unsigned HAP，但不能宣称真机安装通过。签名文件、口令、证书和私钥均不得提交。

构建 Release 时执行：

```bash
npm run build:hap -- release
```

Debug / Release 使用不同的 autolinking 快照；构建脚本检测变体切换时会自动重新执行 `setup:native`，也可单独运行 `npm run setup:native -- release`。

安装到已连接设备：

```bash
hdc install -r harmony/entry/build/default/outputs/default/entry-default-signed.hap
```

也可以在仓库根目录一条命令完成签名 Release 构建与安装（需要先安装本工程 npm 依赖）：

```bash
export EXPO_HARMONY_SIGNING_CONFIG_FILE=/absolute/path/to/signing.json
make run-harmony
```

该命令先检查签名文件和 `hdc` 设备，重新执行 Release `setup:native` 以确保签名配置生效，然后构建并安装。连接多台设备时通过 `HDC_TARGET=<hdc list targets 中的设备标识> make run-harmony` 指定目标；设备未连接、构建失败或未产生签名 HAP 时不会安装。`make run-mobile-harmony` 仍只启动开发 Metro。

## 代码结构

```text
apps/mobile-harmony/
├── src/app/           # 鸿蒙 Expo Router 壳；当前根导航使用 Slot
├── src/platform/      # 平台实现与适配边界
├── src/shims/         # 鸿蒙 API 兼容与明确降级
├── modules/harmony-audio-stream/ # ArkTS AudioCapturer 实时 PCM 原生模块
├── modules/harmony-pcm-output/   # ArkTS AudioRenderer 连续 PCM 朗读模块
├── modules/harmony-attachment-picker/ # 系统拍照、相册图片与文件选择模块
├── modules/harmony-file-export/  # DocumentViewPicker 原附件本地保存模块
├── scripts/           # 可重复的补丁、prebuild 和 HAP 构建脚本
├── vendor/            # 固定版本的上游 JS 与鸿蒙 HAR 提供包
├── app.json           # bundleName、权限、SDK 与 Expo 模块配置
├── app.config.js      # 从本地环境变量注入签名文件，不写入口令
└── metro.config.js    # RNOH resolver、双 React 与 @shared/* 映射
```

通用业务代码放在 `apps/mobile-shared/`。平台差异不要写进共享目录；主线也不要为了鸿蒙修改 SDK 版本。

## 会话朗读：连续 PCM 与回退

- 火山 Agent Plan TTS 优先使用 `harmony-pcm-output` 的单个 ArkTS `AudioRenderer`：WebSocket 一次发送完整回复文本，持续接收 24 kHz/单声道/Int16 PCM；网络包只做 16-bit 采样对齐即即时写入原生 1 MiB 有界队列（不攒满 1 秒大块才投递），原生队列满时由 `write` 背压限流；原生先蓄满约 2 秒起播预缓冲（或 `finish` 短句直接起播，弱网最多等 3 秒）才启动 `AudioRenderer`，欠载后关闸重新蓄水再连续播放而非滴一口播一口，避免断供接缝的卡顿与顿挫，内部重缓冲不改变界面播放状态。不等整篇 MP3 合成完成。仅在首声之前失败、原生模块缺失或倍速超出原生支持范围时，回退现有整篇 HTTP MP3；已出声后失败不从头重播。暂停与取消由现有会话状态机控制。
- 可选 DSH 原生语音复用同一 16 kHz 录音模块与 `harmony-pcm-output`：ASR 边录边分片上传，松手后由桌面完整转写；TTS 仅对持久 assistant 回复逐帧拉取 24 kHz PCM，轻点暂停时保留本地播放位置和缓冲并暂停拉取，续播沿用同一播放会话。未拉取完的流长时间暂停后可能因桌面空闲超时失效。DSH 朗读不使用火山缓存、倍速或任意文本试听。需要桌面和账号策略同时授予 `speech`，撤销或停止会通知 Connector 取消 Host 工作；静态检查不等同该路径的真机验收。
- 流式连接中的首包、帧间超时与完整完成标记仍由 `volc-tts-stream` 检查；PCM 只在整篇音频成功接收后发布为完整缓存。HTTP 同 key 缓存发布等待可由当前播放取消，但不会取消其他等待者的发布任务。TTS Endpoint 只允许 HTTPS/WSS，以免明文发送 API Key；开发构建仅记录时长与文本长度，不记录正文或 API Key。
- 2026-11-28 SGT-AL00 真机反馈：PCM 流式首声快、播报连续；退后台朗读停止、回前台继续。原因是新建的 AudioRenderer 不被 Expo Audio 的后台任务统计，已有 `audioPlayback` 声明并不替自研播放器保活。PCM 模块现自行激活 AVSession，并只在后台且仍播放时申请 `audioPlayback` 长时任务；暂停、回前台、结束时释放任务。此修复需重新构建签名 HAP 并真机复测，尤其注意 PCM 与 HTTP MP3 回退在同一 Ability 上的后台任务切换。
- 该接口是**流式音频输出**，自动朗读仍从已完成的 `final.text` 开始；不是 Agent 边生成文本边播。原生模块变更须重新 `setup:native` 并构建/安装 HAP。静态检查与模块代码不能证明后台和锁屏可用；务必在鸿蒙手机与 Pad 上分别验证长回复、弱网、暂停/续播、录音打断、切后台和锁屏。

## 附件选择与文档预览

- 会话与新建会话的“更多输入选项”支持拍照、选择照片和添加文件。`harmony-attachment-picker` 使用系统 CameraPicker / PhotoViewPicker / DocumentViewPicker；相册与文档先复制到 App 私有缓存并校验字节数，拍照直接写入预创建缓存文件。JS 只接收缓存 URI、名称、MIME 和大小，再复用现有 6 项、20 MiB、上传、单项重试与 prompt 链路；缓存在未准入、移除、页面放弃或发送成功后回收。该原生模块必须经 `setup:native`、重新构建并安装 HAP 后才能验收。
- 文件卡点击后才下载；MD/TXT/JSON/LOG 在应用内阅读，HTML/HTM 与 `text/html` 下载到 App 私有缓存后，读取为文本后通过 `@react-native-ohos/react-native-webview` 的 `source.html` 预览（最大 2 MiB），允许原型脚本运行、在原生层拦截外部导航且不注入凭据。预览加载超过 15 秒会显示重试和保存提示。PDF 与 Office 转换结果使用本地 `react-native-pdf`。Office 预览依赖 Server 的可选 preview-worker，不需要桌面安装办公套件。缓存重开必须经 Bearer + `If-None-Match` 鉴权并收到 304，401/403 或断网不会直接展示旧缓存。
- 所有附件的“保存”按钮复用原附件下载与校验缓存，再由 `harmony-file-export` 打开系统 `DocumentViewPicker` 并复制到用户选择的 URI；复制后校验字节数，取消或失败不提示成功，不使用 `Share.share` 代替本地保存。该原生模块必须经 `setup:native`、重新构建并安装 HAP 后才能验收。
- PDF 原生依赖锁定为 `@react-native-ohos/react-native-pdf@7.1.0`（上游 `react-native-pdf@7.0.4`）与对应 BlobUtil；该版本提供面向 RNOH 0.84 的 ArkTS `PdfViewPackage`。Expo/RNOH 版本保持 SDK 55.0.31 + RNOH 0.84.1。修改这些依赖后必须重新执行 `setup:native` 和 HAP 构建。
- 已验证 Hermes 导出、unsigned HAP 构建，以及 XYAO-W00（HarmonyOS 6.1 / API 24）上的签名 Release 覆盖安装。实测 DOCX 经 Worker 转 PDF 后，中文标题、正文、列表和表格正常显示，并可连续滚动到第二页。缩放、取消和缓存清理仍需继续验收。

## Pad 自适应

- `harmony.orientation: default` 允许系统旋转；布局由 `@shared/hooks/use-responsive-layout` 按当前窗口宽高计算，不按设备型号判断。竖向窗口宽度达到 744、横向窗口宽度达到 1024 才进入 expanded，窄分屏仍保持 compact。
- compact 保留底部 Tab 和模态会话抽屉；expanded 使用 76 dp 导航 rail、300/324 dp 常驻会话主栏和独立详情。会话与新建页支持主从布局，会话主栏位于按会话身份重建的 Provider 外；会话详情切换使用 `router.setParams` 保留 route key，同会话重复点击直接忽略，只有从新建页进入已有会话才跳转路由。
- 消息阅读区限制为 760 dp，新建表单为 680 dp；模型和更多输入弹层在 expanded 下居中并限宽 520 dp。设备卡片双列展示，个人页限制阅读宽度，待办复用导航 rail；待办详情主从未在本轮开启。
- 非会话页面未提供主栏时，不预留 300/324 dp 的主栏或分隔线；内容使用导航 rail 右侧完整区域。待处理保留标题和数量、720 dp 居中阅读区及轻量空态，不重复展示“去处理”横幅；审批仍在卡片内完成。设备按剩余宽度排一/两列，末行单卡保持列宽；个人页及设置阅读区居中。
- 本次布局变更的真机验收待执行：横/竖屏与窄分屏切换，待处理空/单条/多条及权限提示，设备 0/1/3 台，个人页长内容滚动；返回会话检查草稿、附件、选择与阅读位置。静态检查和 JS 导出不代表上述真机验收通过。
- `AdaptivePage` 保持同一棵 detail 组件树，旋转时不给布局或页面添加 key，避免清空草稿、附件和模型状态。该行为仍需在鸿蒙 Pad 真机上验证旋转、分屏、安全区、键盘和语音。
- 2026-11-21 已在鸿蒙 Pad 的签名 Release HAP 上验证：覆盖安装后保留登录态，横屏 expanded 导航 rail、已有会话详情与本地图标正常渲染。导航栏与聊天按钮的本地 PNG 使用 React Native `Image`，避免 SDK 55 的 `expo-image` 初始化崩溃；远程附件图片不在本次修复与验收范围内。
- 2026-11-21 同设备复验会话主栏：修复常驻抽屉未撑满高度导致滚动区为零的问题；工作区分组、会话标题/状态、右侧时间和底部状态栏正常显示。
- 2026-11-21 同设备两次冷启动复验顶部安全区：系统状态栏与导航 rail、设备主栏、会话标题及操作按钮不再重叠；主窗口同步 inset 补丁经完整 `setup:native -- release`、签名 HAP `verify-app` 和覆盖安装验证。

## 当前边界

- 原生 Stack 在本基线上出现白屏，因此使用 Slot；恢复前必须真机验证。
- `expo-speech-recognition` 无鸿蒙实现，当前 shim 不代表系统 ASR 可用。
- 火山 ASR 通过本地 `harmony-audio-stream` 原生模块采集 16 kHz 单声道 Int16 PCM，再按约 200 ms 聚包发送；支持边说边返回识别文本。该原生模块与麦克风权限变更必须重新执行 `setup:native`、构建并安装 HAP，不能仅靠 Reload 验收。
- 手机端先在 Web 激活账号，再使用 Server 地址、邮箱和密码登录，不需要扫码配对，也不在 App 输入邀请码。已完成真实远程会话、拍照发送附件、连续 PCM 朗读及会话页远程审批的指定真机路径验证；附件取消/超限及其他选择路径、手机语音识别的稳定性、长审批卡与键盘等边界仍须按设备和场景复验，不能将已测正常路径视为全场景通过。
- 静态检查和 JS bundle 不等于 HAP 构建或真机通过。
- 生产跨网络必须使用 HTTPS/WSS；hdc reverse forwarding 只用于开发调试。

### HTML WebView 初始化与原生补丁

`plugins/with-arkweb.js` 在 EntryAbility 的主线程 `onCreate` 中、启动 RNOH 前同步初始化 ArkWeb，避免网络请求的 CookieManager 在 Worker 上抢先加载内核。该插件必须排在 `@expo-harmony/prebuild-config` 之前（Harmony mods 逆注册顺序执行），由配置生成原生入口，不手改生成物。

华为的 [initializeWebEngine 文档](https://developer.huawei.com/consumer/cn/doc/harmonyos-references-V13/js-apis-webview-V13/) 要求在主线程初始化且每个应用生命周期调用一次；不要用定时器或 Worker 执行初始化。

`scripts/patch-webview.sh` 同步修补 npm 源码、实际参与构建的 `rn_webview.har` 和 ohpm 已解包副本；只改 npm 源码不会进入 HAP。补丁以 `about:blank` 初始化，仅在 `onControllerAttached` 后加载 HTML，销毁时保护未绑定的控制器，并在原生层拒绝 HTML 文档外部导航。修改后必须重新 `setup:native`、构建并安装 HAP。

HTML 继续通过现有文档下载器鉴权和校验，WebView 只接收文本。不要直接加载附件下载接口：Server 对 HTML 返回 `Content-Disposition: attachment`，并非网页预览响应。

调试模式下，共享 TSX 的 `react/jsx-dev-runtime` 与生产模式的 `react/jsx-runtime` 均映射到本壳锁定的 `react-harmony`，避免 Metro 从共享目录解析失败。

2026-11-22 验证：ESLint/TypeScript、134 项业务测试和 10 项脚本测试通过；Debug 与 Release 签名 HAP 均构建并覆盖安装成功。API 24 PAD 实测 HTML 显示、JavaScript 按钮、外部导航拦截及超时提示，关闭开发服务后最终 Release 中的原始 HTML 附件显示和交互正常。旋转、分屏和其他附件格式未在本次重新验收。

### 文档预览展示

- 文档使用跟随主题的 56vp 顶部工具栏，集中显示关闭、文件名、保存；长文件名中间省略。页面按安全区避让系统栏，正文占据剩余空间，不再保留黑色底栏或重复文件名；图片继续使用原有图片查看器。
- HTML 不显示常驻的“外部导航已禁用”。原生层拒绝导航后发送通知，页面显示 3.5 秒提示，不打开外部应用；通知失败仍拒绝导航。使用独立的无等待通知标识，避免复用其他导航的锁。
- 打开过程只显示简短状态，失败保留重新加载与顶部保存入口。文档保存成功短暂提示，取消保存静默返回；关闭预览会取消下载和清理提示计时器。
- 本次展示优化的 ESLint/TypeScript、134 项业务测试与 12 项脚本测试通过；新增覆盖原生拦截通知、通知失败时继续拦截以及旧补丁升级。
- Release 签名 HAP 构建、PAD 覆盖安装及启动通过；本次原始附件页面布局、链接提示、保存反馈及旋转/分屏仍待真机交互验收。

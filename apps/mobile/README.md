# DSH Connect Mobile

DSH Connect 的 iOS / Android 移动客户端，基于 **Expo SDK 58、React Native 0.88、React 19.3 和 TypeScript**。

## 当前状态

已建立工程、Expo Router、明暗主题、原生首页，并完成真实用户登录、用户级桌面访问授权与会话查看：

- 手动输入 Server 地址、用户邮箱和密码；密码不持久化。
- 邀请制内测账号必须先在浏览器打开邀请人提供的 Web 激活链接，完成邀请码与邮箱验证；App 不提供邀请码输入或账号注册入口。
- 调用 `/v1/mobile/auth/login` 获取独立登录设备身份与 Access/Refresh Token。
- 使用系统 Keychain / Keystore 保存凭据。
- 启动时校验 `/v1/mobile/me`，Access Token 即将过期时自动轮换；API 调用遇到 401 时自动刷新一次并重试。
- 设备页并行加载 `/v1/mobile/devices` 和 `/v1/mobile/access`，仅在主动查找会话时额外加载会话分页。“设备”页按“我的设备 / 共享设备”分组：自己拥有的桌面即使没有 grant 或全部空间隐藏也仍显示，并展示可见/总空间计数；access 中额外出现的桌面视为共享。零可见空间时禁用“查看会话”并提示到 Web 端恢复空间，空设备列表提供个人接入指引，不再要求联系管理员。
- “工作区”已迁入会话左侧抽屉，按桌面分组；每个工作区默认展开 5 条会话，支持查看更多与收起。抽屉在会话页挂载时预读 SQLite 首页快照，打开时先展示缓存并后台静默刷新；会话按当前 `deviceId` 查询并按设备保留内存快照，切换设备只拉取目标设备，未加载、加载失败与真实空列表不再统一显示为 0，部分快照不会回写首页缓存。至少两个工作区时可进入“排序”模式，通过专用手柄拖动或无障碍上移/下移调整展示顺序；顺序仅保存本机，按 Server、登录账号和桌面设备隔离，并同步应用于新建会话与设备页。撤权、新增和更名始终以最新授权为准，排序不改变当前选择、默认新建目标、会话顺序或权限。“会话”入口恢复最近选中的聊天，聊天页保留底部导航。
- 点击「会话」直接返回当前聊天或新会话草稿。切换 Tab 保留会话组件，暂停隐藏聊天的同步。冷启动按服务器、账号和手机登录设备读取本地选择，仅在对应桌面和工作区重新查询到同一可读会话时恢复。没有选择或无法确认时展示「新会话」，不会自动选中第一条。选择记录只保存隔离标识和会话定位 ID，不含标题、消息或权限。
- 「设备 → 查看会话」保留按桌面查找会话的入口，可清除设备筛选。列表使用 `FlatList` 窗口化渲染与每页 50 条的分页加载，滚动到底部继续补页；搜索和运行状态筛选需要全局结果时才逐页补全，分页标题区分“已加载”与完整总数。聚焦刷新有 30 秒节流并保留旧内容，筛选结果不会覆盖完整首页缓存。
- P2 设备会话查找列表支持服务端 `status=running|idle` 与 `query` 文本筛选，使用 `total/running` 显示筛选后的全局计数，旧 Server 未返回计数时保留逐页补全兜底。目录级 `session.summary` 事件流 `/v1/mobile/session-catalog/ws` 在列表可见时订阅，收到匹配工作区的会话事件后 300ms 防抖刷新当前第一页，离屏即关闭连接，不执行 Host session.follow/unfollow，也不影响既有单会话流。目录事件只来自已有会话事件流，未 follow 的会话不保证推送，30 秒聚焦刷新和手动刷新仍是必要兜底；可恢复断线有界重连，撤权停止重连并刷新授权状态。
- 聊天页右上角、抽屉“新建会话”和工作区旁 `+` 进入新会话。左上角菜单和“继续已有会话”打开原有抽屉。顶部选择会话模式，输入框上方可切换桌面和工作区。默认沿用显式目标，否则优先在线可用工作区。已选目标失效后需重新选择。仅点击发送才会创建会话，要求桌面在线且工作区具备 `read + prompt` 授权。首条指令支持文字、图片/文件草稿、系统/火山 ASR 转写和本机专家选择，转写只回填不自动提交。会话模式可独立选择「跟随桌面默认」（创建请求省略 `agentPreset`，不等同标准模式）、「智能体模式」（`ptc`）或「传统模式」（`standard`）；显式模式若创建结果未确认匹配，则阻止首条指令。新建页通过 `/v1/mobile/workspaces/{workspaceId}/model` 读取目录，可在「＋ → 选择模型」中保存仅属于本次新建的模型与推理强度草稿；提交后按创建会话、应用模型、上传附件、发送首条 prompt 的顺序执行，任一附件未就绪都会阻止首条 prompt。创建、可选模型切换与首条 prompt 分别使用稳定 requestId，失败重试复用同一次模式和请求标识、已创建会话、已确认模型及已上传附件，不重复创建、切换或发送，成功后进入聊天并立即接续等待状态与流式响应。模型只作用于新 Session，不修改桌面默认。
- 会话详情优先通过 `/v1/mobile/sessions/{id}/sync` 获取 snapshot/delta，旧 Server 或旧 Connector 自动回退到 `/messages`；前台 WSS 健康时每 30 秒做一次安全读，断流时等待响应每 1.8 秒、空闲每 5 秒轮询，页面失焦或 App 进入后台后停止；标题下保留设备名、在线标识和工作区。输入框「＋ → 更多输入选项」底部只读展示会话模式，只读用户可在模型区域查看。仅进入会话和手动刷新时读取 `/v1/mobile/sessions/{id}/preset`，旧版 `cordis` 显示为传统模式，无法确认时显示「模式未获取」。界面按 DSH turn 聚合为一张卡片：头部仅显示「深度求索中 / 已完成」与用时，不提供整轮折叠；相邻工具步骤组成可独立折叠的过程组，可见中间回复会切分过程组并始终显示，最终回复也始终在折叠区外，朗读与时间每轮只出现一次。工具参数、命令输出、推理内容和注入的 runtime/time/skill context 不下发到手机。已完成且实际超过 320pt 预览高度的最终回复默认按可见高度收起并可展开，流式输出不折叠；会话运行期间通过 `/v1/mobile/events/ws` 接收 assistant 文本增量并实时追加，WSS 断开时自动回退到轮询；最新 30 条事件窗口前移时保留本屏已见消息，避免长 Turn 的早期叙述和步骤在刷新后消失；授权设备、会话列表和每个会话最近 500 条消息以 SQLite 缓存，启动时先展示缓存再后台校验，缓存按 Server + 账号隔离且不含 Token；支持加载更早消息、手动刷新、发送/排队/执行等待状态和慢响应提示。新指令使用独立的等待回复气泡或新 Turn 卡片，不会把上一轮已完成回复重新标记为运行中；用户气泡与后续回复卡片之间保留固定间距。桌面本机专家指令通过可选 `MobileMessage.expert` 投影显示为「专家 · 显示名」，旧修订附加「已更新」；原始 `text` 不改写，字段缺失、非法或专家不可读取时回退原文（不可读取另给弱提示），App 不从指令名猜测专家名称。通过输入区「＋ → 选择专家」打开共享选择弹层，输入区上方不再显示独立专家按钮；已选专家仍显示可更换或移除的标识，选择仅对下条消息生效，执行或发送中不可更换。发送只提交 `name`/`revision`，由 Connector 复核修订并生成指令，失败保留草稿与附件且不降级为普通助手。Connector 可在 transcript 返回临时 `expertRejected`，显示模型边界拒绝原因。
- assistant 回复按 Markdown 渲染：标题、列表、粗体/斜体/删除线、行内代码、代码块、引用、表格、任务列表、链接和交付图片；流式增量也按 Markdown 实时呈现。表格按内容保留可读列宽并增加表头留白，短表自动铺满可用宽度，超宽时在表格内部横向滑动，不再通过逐字换行强行压缩所有列。普通链接只允许 http(s)/mailto 并由系统浏览器打开，交付图片使用内部不透明附件引用并在正文中等比显示。长消息收起时仍渲染完整 Markdown，仅裁剪可见高度并显示续读提示；可见链接与正文图片保持原有交互，展开后显示完整内容。
- 在 `prompt` 授权下发送排队提示词，在 `cancel` 授权下停止当前 Turn；按住说话支持火山 Agent Plan Seed ASR 2.0、系统 ASR 和可选 DSH 原生识别，回复朗读和自动播报支持 Agent Plan Seed TTS 2.0、系统 TTS 和可选 DSH 原生合成。DSH 原生模式需要桌面与账号策略同时授予 `speech`，使用桌面 Host 凭据计费；Agent Plan 密钥只通过 Keychain / Keystore 加密保存，云端错误会明确提示，不用格式检查或其他 Provider 冒充所选服务调用成功。
- 新建会话和聊天输入框聚焦时，模型入口与模型列表使用跟随主题的单色图标。支持 DeepSeek、Kimi、Claude、OpenAI、Gemini、Qwen，未识别时显示立方体。图标离线可用，模型顺序和当前选择仍由桌面目录决定。
- 最终回复正文、附件与长文展开控件之后提供复制、点赞、点踩和朗读。点击扬声器开始朗读，准备中可点击取消。播放时显示五条动态声波，轻点暂停，再点三角形继续，播放或暂停时长按停止。Android 系统 TTS 不支持暂停，轻点即停止。输入区上方不再显示播放控制条。复制通过 `expo-clipboard` 写入最终回复原文；反馈只面向具有真实 `idPersistent` 的闭合回复，要求 `prompt` 授权，经 DSH `messageFeedback` 持久化到 Session Log，Server 不保存反馈结果。
- 云端回复朗读支持准备中取消、暂停/恢复、后台连续播放和锁屏/控制中心媒体按钮；开始录音时会暂停当前朗读并隔离录音与播放音频模式。系统 TTS 在 iOS 支持暂停/恢复，Android 因 `expo-speech` 平台限制提供停止后重新朗读。后台播放涉及原生配置，修改后必须重新构建 Development Build 并在真机验收。
- 会话输入区使用单胶囊容器：空闲时显示语音入口与更多选项，聚焦或有草稿时显示圆形发送按钮；录音时收起输入框和底部导航，仅保留光晕、波形与手势提示。向上滑动可取消本次识别；正常松开后仍按既有链路等待最终转写并回填输入框，由用户确认后发送。
- 会话模型通过 `/v1/mobile/sessions/{id}/model` 读取目录与当前选择；只读授权可直接查看，`prompt` 授权可从「＋ → 选择模型」切换模型和推理强度。切换只修改当前 Session，不改桌面默认；每个意图使用稳定 requestId，结果不确定时只允许同参数重试，切换待确认期间禁止发送。目录在进入会话和打开面板时主动刷新，活跃 WSS 的 `model/selection` 作为补充；迁移未完成时只读并提示先在桌面完成迁移。
- 在 `approve` 授权下接收桌面转发的一次性审批与提问：首页横幅与“待处理”页展示，会话内也会固定显示待答卡片；审批只能 `allow-once` 或 `reject`，提问支持选项与自定义文本。
- 会话中由 `present` 或 `dsh_im_return_file` 明确交付的图片随 transcript 展示：正文 Markdown 图片使用真实宽高比和 `contain` 完整显示，点击可进入全屏分页与应用内缩放；消息下方的附件区默认只展示文件卡，不渲染图片也不请求字节，点击卡片后才加载。MD/TXT/JSON/LOG 直接在应用内阅读，HTML/HTM 下载到 App 私有缓存后通过本地 WebView 预览（限制 2 MiB），允许原型脚本运行、拦截外部导航且不注入凭据，PDF 使用本地阅读器，Office 文档通过 Server 的可选 preview-worker 转 PDF；`202 fetching/converting` 有界重试，关闭预览会取消，失败可手动重试。附件字节使用带 Bearer Token 的独立 HTTPS 端点，不向手机暴露桌面路径；文档缓存按 Server 与不可变附件 ID 隔离；每次重开都携带 Bearer + `If-None-Match` 重新鉴权，只有 304 才复用缓存，401/403、退出或替换登录时清理，断网时不直接展示旧缓存。
- 支持撤销本机授权、断开本机并尽力吊销 Server 端手机凭据。
- “我的 → 外观”支持跟随系统、浅色和深色三种模式，选择会持久保存；页面、Markdown、底部导航、状态栏与原生弹窗同步切换，深色启动页使用独立背景色。

在会话输入框点击「＋」可拍照、选择照片或添加文件。所选附件进入待发送区，上传完成后可随指令发送。

附件查看器的“保存”在 Android 通过系统目录选择器和 SAF 创建、写入并校验真实本地文件，重名使用数字后缀且不覆盖；iOS 打开系统导出面板，由用户选择“存储到文件”，不宣称静默保存。ZIP 等不支持应用内预览的格式仍可保存原文件。

尚未实现：离线草稿、推送（APNs/FCM）、生物识别和 Web 端火山 ASR 中继。待处理列表由 2 秒轮询维持，App 回到前台会立即刷新，进入后台后停止轮询。

App 在前台轮询待处理项时，桌面会优先把审批交给手机（默认 6 秒窗口）；窗口内未作答则撤回手机卡片并改由桌面原生审批，因此两端不会同时出现两张卡。

远程审批要求用户策略与桌面当前设备授权都包含 `approve`（DSH Connect 面板“启用远程审批”）。账号缺少该权限时，页面会提示联系管理员，不再提供逐手机申请或撤销入口。Server 的 bootstrap 会话 API 仍然不向移动 Token 开放；App 只使用受用户策略约束的 `/v1/mobile/*` API。

## 技术基线

- Expo Router 文件路由与 typed routes。
- Continuous Native Generation（CNG），原生目录由 `app.json` 和配置插件生成。
- `expo-dev-client`：使用自己的 Development Build，不以 Expo Go 作为目标运行环境。
- `expo-secure-store`：保存手机 Access/Refresh Token，以及语音和外观偏好，使用 Keychain / Keystore。
- `expo-system-ui`：支持 Android 明暗外观，并在主题切换时同步原生根视图背景色。
- `expo-local-authentication`：后续用于应用解锁和敏感操作确认。
- `expo-camera`：目前保留既有原生依赖与配置，扫码配对 UI 已移除；依赖清理由独立原生改动处理。
- `expo-audio`：采集 16 kHz、单声道、Int16 PCM 麦克风音频流，并播放云端或系统音频。
- `expo-clipboard`：把最终回复原文写入系统剪贴板；新增原生模块后需重新构建对应 Development Build。
- `expo-file-system`：在缓存目录写入 TTS MP3 / PCM 和按需下载的预览文档，在 App 私有文档目录保存仅含工作区 ID 的排序偏好，并通过 Android SAF 将原附件保存到用户所选目录；`pako` 与 `base64-js` 处理 Agent Plan 线协议。
- `react-native-pdf` + `react-native-blob-util`：显示本地 PDF 与 Office 转换结果；`@config-plugins/react-native-pdf` 负责 CNG 原生配置。它们不属于 Expo Go，变更后必须重新构建 Development Build。
- `expo-sqlite`：保存授权设备、会话摘要、最近消息与增量同步游标；仅存放可重建的展示投影，不保存 Token，退出或替换登录时按账号清理。
- `expo-notifications`：后续接入原生 APNs/FCM token 与通知深链。远程推送尚未实现，`app.json` 中 `enableRemoteNotifications` 保持 `false`，不向 iOS 工程写入 `aps-environment`；未来启用时需同时在 Apple Developer 账号、App ID 和签名 Profile 中配置 Push Notifications 能力。
- 聊天 Markdown 由 `src/lib/markdown.ts` 本地解析、`src/components/markdown.tsx` 按主题渲染，不引入第三方 Markdown 运行时依赖。
- 主要页面使用 `src/constants/theme.ts` 中的统一 Typography 层级：聊天与输入为 16px，普通说明为 13–14px，功能性辅助信息不低于 12px，并保留系统字体缩放。

### 品牌配色

- `src/constants/theme.ts` 集中定义银白品牌主题：浅色 accent 与 textSecondary 统一为品牌炭黑 `#232529`，分别覆盖灰色按钮、次级文字与未选中图标，accentSoft 为 `#E8EDF2`，主文字保持 `#181B20`；深色 accent 为图标白 `#F4F6F8`、accentSoft 为 `#353B43`，onAccent 分别使用白色与 `#171A1F` 保持对比。
- 深色会话页对齐 WorkBuddy：背景 `#1A1A1A`、卡片 `#242424`、输入区 `#303030`、用户气泡 `#383838`（文字 `#F2F2F2`）；消息时间不再放在气泡内，而是按 5 分钟间隔居中显示在消息组上方，助理回复使用无边框正文。
- 成功、警告、危险等语义色独立于品牌色，不随本次中性配色调整。
- `app.json` 的 Android 自适应图标、浅色/深色启动图和通知色使用同一套中性色；启动图由 `assets/logo-candidates/build-icon-assets.py` 生成。修改原生图标或启动配置后需要重新 prebuild 和原生构建。

扫码配对界面已移除，登录不会请求相机权限；SecureStore 不需要额外权限，也不会在启动时注册推送。

## 环境要求

- Node.js 24（与仓库当前开发环境一致）。
- 本地 iOS 构建：macOS、Xcode 和 CocoaPods。
- 本地 Android 构建：Android Studio、Android SDK 和模拟器或真机。
- Face ID、生物识别保护凭据和远程推送需要在 Development Build 中验证；部分能力必须使用真机。

## 安装

```sh
npm install
```

如果本地 npm 镜像尚未同步最新 SDK 包，可只对本次安装使用官方源：

```sh
npm install --registry=https://registry.npmjs.org
```

新增或升级 Expo 原生模块时，始终使用 `npx expo install <package>`，让 CLI 选择与 SDK 58 匹配的版本。

## 手机用户登录流程

1. Owner/Admin 在 Web“内测邀请”创建邀请；受邀用户先在浏览器完成账号激活，固定得到 `active` 的 Member。不要在 App 输入邀请码，邀请码也不能代替邮箱和密码登录。
2. 个人桌面由该 Member 在 Web“我的设备”自助接入；跨用户共享仍由管理员在 **访问策略** 中分配桌面、工作区和动作。邀请激活本身不授予设备、空间或 scope，无权限来源时默认拒绝。
3. 在 App 首页点击“登录”，填写 Server 地址、已激活账号的邮箱和密码。密码只用于本次登录，不会写入 SecureStore、路由参数或日志。
4. App 调用 `/v1/mobile/auth/login`，成功后把 Access/Refresh Token 写入 SecureStore，密码随即从登录页状态清除。
5. 后续启动读取本机凭据并调用 `/v1/mobile/me` 验证；Access Token 临近过期时调用 `/v1/mobile/auth/refresh`，服务端同时轮换两枚 Token。启动恢复与页面请求共用单飞刷新任务，网络错误或超时会保留本机凭据供稍后重试。服务端对刚被轮换掉的 Refresh Token 保留 24 小时宽限：手机若丢失了轮换响应，可用手里的旧令牌重试，只会换发新的 Access Token，不会强制重新登录。
6. “退出登录”删除本机凭据，并尽力调用 `/v1/mobile/auth/logout` 吊销当前登录设备。管理员也可在 `/v1/admin/mobile-devices/{id}/revoke` 强制吊销。

Owner/Admin 仍可通过 `POST /v1/admin/users` 为受信运维场景直接创建账号；这类账号无需邀请激活即可登录，但不能据此推断所有 active 用户都完成了邮箱验证。

## 用户级访问授权与会话

手机登录本身不会自动获得桌面权限。有效权限为：

```text
该用户所有 enabled 访问策略的并集
∩ 桌面 Connector 当前开放的 Workspaces / Scopes
```

1. App **设备** 页合并 owned 设备清单与 `/v1/mobile/access`：owned 清单负责完整个人桌面及空间计数，access 继续提供有效可见空间与动作；access-only 设备归为共享。同一账号在同一 Server 上可看到自己拥有的桌面，不受空间隐藏影响。
2. 工作区和会话直接出现在 **工作区** 与 **会话**，不再有逐手机 `pending/active/denied/revoked` 申请流程。
3. 会话详情展示 user/assistant/tool 消息；`read`、`prompt`、`cancel` 分别控制查看、发送和停止。执行中且有 `cancel` 权限时，输入框内部右侧显示主题中性实心圆形停止按钮，保留「＋」、发送和语音入口；录音时入口保持可触达，仅有 `cancel` 权限时位于只读 composer 右侧；确认后仅取消当前会话的当前 Turn。`approve` 控制远程审批。
4. 修改后端用户策略或桌面 Connector 开放范围会立即收紧权限并关闭相关事件流；吊销单台手机只影响该设备凭据，不影响同账号其他手机。

授权校验是双重的：Server 校验用户有效策略与桌面当前范围，Connector 再校验会话真实所属工作区。App 的 SQLite 仅是可重建的本地读模型，DSH Session Log 仍是事实源；缓存授权只用于展示，发送、审批和取消仍必须在线经过 Server 与 Connector 重新授权。

### 真机连接注意

- 手机不能访问电脑的 `127.0.0.1`。Server 需要监听局域网地址或设置可达的 TLS 域名，例如：

  ```sh
  DSH_CONNECT_LISTEN_ADDR=0.0.0.0:8787
  DSH_CONNECT_SERVER_URL=http://192.168.1.100:8787
  ```

- 开发期允许 HTTP，但 App 会显示“明文连接”警告；生产环境必须使用 HTTPS。
- `.env.example` 中的 `EXPO_PUBLIC_DSH_CONNECT_SERVER_URL` 只作为开发期的默认 Server 预填值，所有 `EXPO_PUBLIC_*` 都不允许存放 Token 或密钥。
- iOS 16+ 的 `Device.deviceName` 可能只返回通用 “iPhone”；此时 App 使用机型名作为手机名称。

### 凭据边界

- 明文 Access/Refresh Token 只存在于登录/刷新响应和 App 内存、SecureStore 中，数据库只保存 hash。
- 本机清除凭据不会删除桌面 DSH 会话。
- iOS Keychain 在卸载重装后可能仍保留旧条目；遇到异常态可重新登录，管理员也可吊销旧手机。

## 语音与火山 Agent Plan

### DSH 原生语音（可选）

- 语音输入边录边按 16 KiB 分片上传 16 kHz / 单声道 / PCM16，松手后由桌面 Connector 组装一次完整 WAV 并调用 Host `speechController.transcribe`；没有中间字幕，完成调用最多等待 120 秒，不能换 requestId 盲目重试。
- 语音播报仅对 `idPersistent=true` 的已完成 assistant 回复开放，Connector 通过 `readAloud.plan/synthesize` 逐帧返回 PCM；手机默认每次最多拉取两帧，iOS/Android 以有界 WAV 队列播放，轻点暂停时保留本地播放位置和缓冲并暂停拉取，续播沿用同一播放会话。未拉取完的流长时间暂停后可能因桌面空闲超时失效。DSH 朗读不使用火山缓存、倍速或任意文本试听。停止、录音打断、退出会话或撤销授权会取消桌面合成。Rust Server 另在 playback 内串行预取到有界 PCM 缓冲，减少桌面合成等待手机逐次往返造成的断粮，不改变手机帧格式或 requestId 重放语义。
- 设置页分别选择 ASR / TTS 的“DSH 原生（桌面）”。可用性由实际桌面和工作区决定；未启用 DSH 语音 Bundle、缺少凭据或未授予 `speech` 时明确失败，不静默回退。

接入契约以[火山 Agent Plan 语音模型文档](https://ark.volcengine.com/region:cn-beijing/docs/agent-plan-personal-voice-model)为准。

“我的 → 语音与模型服务”可分别选择 ASR / TTS 的服务提供方。默认优先使用火山 Agent Plan，也可独立切回系统语音；旧版单一 `provider` 设置会在读取时迁移到两个独立选项。

- ASR Resource-Id：`volc.seedasr.sauc.duration`。双向流式使用 `wss://openspeech.bytedance.com/api/v3/plan/sauc/bigmodel_async`，完成后返回使用 `bigmodel_nostream`。麦克风音频按 16 kHz、单声道、Int16 PCM、gzip 二进制帧发送，松开时以负序号标记最后一包，收到服务器最终包后才回填文本。
- TTS Resource-Id：`seed-tts-2.0`。使用 `POST https://openspeech.bytedance.com/api/v3/plan/tts/unidirectional`，每个音频片段合并分块 MP3 并确认终端码 `20000000` 后播放。音色通过内置列表单选，不提供手填入口；默认音色为高冷御姐（`zh_female_gaolengyujie_uranus_bigtts`），试听与保存后的自动播报共用所选音色，列表外的旧配置回退到默认音色。
- 云端长回复按句子和长度分段：首段就绪即开始播放，播放当前段时最多预取下一段；段间未就绪会显示可取消的准备状态并保持后台音频会话；主动暂停切换为混音以释放独占音频，保留锁屏恢复，暂停跨越分段时不会自动出声；录音结束按实际播放/暂停状态恢复对应音频模式。音频文件以文本哈希、音色、服务地址和音频参数为缓存身份，不保存 API Key；缓存最多保留 100 个 MP3 / 32 MiB，超出后按最近写入时间清理。停止或切换消息会中止后续合成。
- 第三阶段在原生端使用 Agent Plan `wss://openspeech.bytedance.com/api/v3/plan/tts/unidirectional/stream` 一次性发送全文，以 PCM / 24 kHz 流式接收音频，再按 1 秒封装为 WAV 缓冲片段，通过 `expo-audio` 的 `AudioPlaylist` 原生连续队列增量播放，支持暂停/恢复、后台和锁屏控制。首音频等待 60 秒、后续帧空闲 30 秒会明确报错，不会在后台无限等待。完整 PCM 才会原子写入缓存供重播，取消或断流不发布部分缓存；首音频前失败会回退到第二阶段 HTTP 文件队列，Web 端仍使用 HTTP。
- 必须配置 Agent Plan 个人版专属 Key 或企业版席位 Key，不能使用按量平台普通 Key 代替。密钥只写入 SecureStore，不进入日志、SQLite、导航参数或 `EXPO_PUBLIC_*`。
- 浏览器 WebSocket 不能设置 ASR 握手鉴权头，因此 Web 端应选择系统 ASR；火山 ASR 的 Web 中继尚未实现。iOS / Android Development Build 可直接连接 Agent Plan。
- 云端合成或识别失败会显示真实错误。缺少最终包、只有部分音频或采样率不符合要求都不会被包装成成功。

## 本地 Development Build

首次构建并安装：

```sh
npm run ios
# 或
npm run android
```

这两个命令分别执行 `expo run:ios` / `expo run:android`，会生成原生目录、编译并安装应用，然后启动 Metro。

之后只修改 TypeScript/JavaScript 时，无需重新编译原生应用。新增 `expo-speech`、`expo-speech-recognition`、`expo-audio`、`expo-clipboard`、`expo-file-system`、`react-native-pdf` / `react-native-blob-util` 原生模块或修改麦克风/语音识别权限配置后，必须先重新执行一次 `npm run ios` 或 `npm run android`，再使用 Metro 进行日常开发。

```sh
npm start
```

在已经安装的 DSH Connect Development Build 中打开当前 Metro 服务。修改原生依赖或 `app.json` 中的配置插件后，需要重新执行对应平台的构建命令。

## EAS Build（可选）

[eas.json](eas.json) 已提供 `development`、`preview` 和 `production` profile。Development Build 使用 `developmentClient: true` 和内部颁发方式。

```sh
npx eas-cli@latest build --profile development --platform ios
npx eas-cli@latest build --profile development --platform android
```

EAS 构建需要登录、初始化远程项目并配置相应签名/推送凭据；当前仓库没有保存任何账号或凭据。EAS 不是本地开发的必要依赖。

## 检查与打包验证

```sh
npm run lint          # ESLint
npm run typecheck     # TypeScript strict
npm test              # ASR/TTS、Mobile API 与模型选择纯函数单元测试
npm run check         # lint + typecheck
npx expo-doctor       # SDK 依赖与配置诊断
npm run build:bundles # 生成 iOS / Android 生产 JS bundle
npx expo export --platform web # 验证 Expo Router 服务端/静态导出不会执行原生对象初始化
```

`build:bundles` 只验证 JavaScript/Hermes 打包，不等同于 Xcode/Gradle 原生构建或真机验收。原生 Release 流程还会执行 Expo Router 静态导出，因此原生模块路径、目录等对象应在实际功能调用时初始化，不要在模块顶层实例化。

## 双端共享与鸿蒙壳

- 本目录保持 SDK 58 的 iOS/Android 主线，不因鸿蒙适配降级。
- 通用协议类型、流式/消息分组等纯 TS 逻辑位于 `apps/mobile-shared/`，通过 `@shared/*` 引用；共享规则见其 `AGENTS.md`。
- 鸿蒙工程位于 `apps/mobile-harmony/`，使用独立 SDK 55 + RNOH 0.84.1 基线、lockfile 与 HAP 构建脚本，详见其 README。
- `metro.config.js` 只额外监听并映射 `../mobile-shared`。修改共享代码后除本工程检查/测试/bundle 外，还要运行鸿蒙壳的 `npm run check`。

## 配置与安全

- iOS bundle identifier：`app.lxy.dsh-connect`；Android package：`app.lxy.dshconnect`（Android 包名只允许字母、数字、`.` 和 `_`，不能带连字符）。
- URL scheme：`dshconnect`。
- `.env.example` 仅展示公开的默认 Server URL 配置。
- 所有 `EXPO_PUBLIC_*` 值都会进入应用包，严禁放入 bootstrap token、Access Token、Refresh Token 或设备密钥。
- 凭据只在运行时写入 SecureStore，不进入 AsyncStorage、SQLite、日志或导航参数。
- 本地 `.env`、原生签名和推送凭据已加入 `.gitignore`。
- 不手工编辑 `ios/` / `android/`；它们由 CNG 生成且已被忽略。

## 目录

```text
apps/mobile/
├── src/
│   ├── app/               # Expo Router 页面与用户登录路由
│   ├── components/        # 按钮、品牌标识等非路由 UI
│   ├── constants/         # 明暗主题
│   ├── features/pairing/  # 用户登录页
│   ├── hooks/             # 跨平台 hooks
│   ├── lib/               # Mobile API、SecureStore 会话
│   ├── providers/         # 登录状态、启动校验与 Token 刷新
│   └── types/             # 本壳私有类型；公共移动协议在 apps/mobile-shared/types/
├── assets/                # 应用图标和启动资源
├── app.json               # Expo 与原生能力配置
├── metro.config.js        # @shared/* 与 mobile-shared 监听配置
├── eas.json               # 可选 EAS 构建 profile
└── eslint.config.js       # Expo flat ESLint 配置
```

## iOS HTML 预览

HTML 使用文档下载器完成鉴权、长度校验和缓存复验后，通过 WebView 的 `source.html` 渲染；不直接导航到附件下载接口（该接口返回 `Content-Disposition: attachment`），也不向 WebView 传递服务器地址或登录凭据。支持页面脚本，拒绝外部导航、新窗口与本地文件访问；加载失败、超时或 Web 内容进程退出时回到文档重试入口。预览不会显示内部鉴权说明。

原生文档阅读器与 Web 降级组件分别使用 `.native.tsx` / `.web.tsx`，默认入口仅供类型与静态工具解析。新增 WebView 依赖后必须重新构建原生 App；JS 导出与单测不能替代 iOS 真机验收。

2026-11-22：基于已合并 PR #54 的 main 修复下载地址直连预览；主线 ESLint/TypeScript、147 项测试、iOS/Android JS bundle 导出通过。新增组件边界测试覆盖只传 HTML 文本、导航拒绝、加载超时与重试错误回调；本次未执行 iOS 原生构建或真机验收。

## 下一步

1. 继续完善移动 WSS 的重连、错误状态和后台恢复体验。
2. 增加离线草稿、消息级重试，以及 M2 非图片文件下载/保存/分享。
3. 注册 APNs/FCM、实现通知深链并验证后台恢复。
4. 为远程审批补充生物识别/二次确认与推送深链。

运行中的会话默认将补充指令送入桌面 DSH 队列。输入框上方的悬浮卡显示两行预览，较长的内容可以展开并滚动阅读。点条数可切换排队消息，点垃圾桶删除，点「↑ 插话」将该条交给当前轮。队列在桌面继续处理，返回会话后重新同步。此交互由两个移动壳共享，需要配套版本的 Server 与 Connector。

## 许可证与品牌

DSH Connect 自有代码以仓库根目录的 `AGPL-3.0-only` 许可证发布，官方 Logo 与应用图标适用根目录 `TRADEMARK.md`，不随代码授予品牌使用权。本目录的 `LICENSE` 保留 Expo / 650 Industries 的 MIT 权利声明，适用于其对应上游材料，不改变 DSH Connect 自有代码的许可证。

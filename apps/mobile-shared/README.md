# DSH Connect Shared Mobile Source

`apps/mobile/` 与 `apps/mobile-harmony/` 共用的 TS/TSX 源码目录。不是独立 npm 工程，不生成 lockfile 或构建产物。

当前已接入：

- `types/mobile.ts`：移动协议与业务类型。
- `lib/turn-grouping.ts`：会话消息按 turn 分组。
- `lib/session-model.ts`：模型选择、目录与错误处理。
- `components/attachment-picker-grid.tsx`：会话和新建会话的“更多输入选项”共用拍照、选择照片、添加文件三个入口。图标随主题着色，`assets/attachment-icons/` 保留 24 × 24、线宽 1.8 的 SVG 原稿，运行时加载同名的 4 倍透明 PNG。
- `lib/model-brand.ts`、`components/model-icon.tsx`：按模型 ID、显示名、提供方依次识别品牌，用主题文字色显示本地单色图标。品牌图形来自 [Lobe Icons](https://github.com/lobehub/lobe-icons)，见 [许可说明](assets/model-icons/LICENSE)。两端 Metro 为共享 PNG 映射各自的资源注册模块。
- `lib/generated-expert.ts`：本机生成专家的目录/拒绝元数据解析、搜索、选择键、发送前正文检查与确定失败判定。
- `hooks/use-generated-experts.ts`：按设备/工作区目标懒加载本机专家目录，隔离跨目标迟到结果。
- `components/generated-expert-picker.tsx`：按消息选择本机专家的共享入口、已选 chip 与弹层；仅依赖 React / React Native，主题与安全区由壳注入。
- 旧 Expert 选择器、专用 prompt 发送及旧会话状态投影已从双端移除；发送前不再核对或回退旧专家状态，旧数据与历史会话不做物理删除。
- `lib/format.ts`：时间、权限等展示格式化。
- `lib/mobile-home.ts`：合并 owned/access 桌面、区分我的/共享、按设备与工作区筛选会话，以及解析在线 `read + prompt` 新建会话目标。
- `lib/mobile-overview-and-sessions.ts`：以 `Promise.allSettled` 独立发布 owned、access 和会话结果，单个请求失败不丢弃其他成功数据。
- `lib/pcm-stream.ts`：PCM 流式分片与 WAV 包装。
- `lib/dsh-asr-upload.ts`：DSH 原生 ASR 的 16 KiB 顺序分片、有界待上传内存、取消与稳定 finish requestId；不包含平台或凭据实现。
- `lib/speech-segments.ts`：播报文本分段。
- `lib/tts-cache-policy.ts`：TTS 缓存键与淘汰策略。
- `lib/pending-reply.ts`：提示词发送后的持久进度对齐。
- `lib/keyed-publish-queue.ts`：同 key 发布任务去重。
- `lib/responsive-layout.ts`：按应用窗口宽高计算 compact / expanded、导航 rail、会话主栏和阅读宽度。
- `useResponsiveLayout(false)` / `resolveResponsiveLayout({ width, height, hasMaster: false })` 用于无主栏页面，不扣除会话主栏宽度；默认保留会话布局兼容性。容器不改变详情树的位置，旋转时避免重建详情状态。
- `components/app-navigation.tsx`：底部 Tab 与 Pad 导航 rail 的展示组件，图标和主题由壳注入。
- `components/session-header.tsx`：会话页用圆形菜单展开侧栏，胶囊内分别新建会话和刷新，保留会话运行中/等待中/空闲状态。设备图标在副标题和抽屉中复用，绿点表示设备在线，副标题依次显示设备名和工作区名，窄屏点击可打开侧栏。
- 侧栏和鸿蒙常驻主栏复用 `WorkspaceDisclosureButton`。当前工作区显示实心圆角文件夹，其他工作区显示空心文件夹。右侧箭头单独表示展开状态，收起列表仍保留当前选择。
- `components/device-picker-sheet.tsx`：点击抽屉顶部设备行打开设备选择面板。手机使用底部面板，鸿蒙常驻主栏使用居中面板；点选设备后返回工作区列表。
- `components/session-master-detail.tsx`：会话主栏与详情的通用容器，不持有路由或会话状态。
- `components/reply-action-bar.tsx`：最终回复的复制、反馈与朗读纯图标操作条；图标、Clipboard、主题与提示由壳注入。
- `components/reply-voice-button.tsx`：回复内的朗读按钮，播放时显示五条动态声波，响应系统减少动态效果设置。轻点执行当前动作，长按停止。
- `components/message-feedback-form.tsx`：七类单选反馈、可选详情与对话日志披露；Modal 壳由平台提供。
- `lib/message-feedback.ts`、`hooks/use-message-feedback.ts`：按 Session 懒加载、权威版本恢复与稳定请求身份。
- `lib/voice-playback.ts`：播放按钮状态、系统 TTS 平台暂停能力与音频状态归一化。
- `hooks/use-responsive-layout.ts`：监听旋转、分屏和窗口尺寸变化。

调用方通过 `@shared/*` 引用；共享目录内部使用相对导入。平台能力和原生 Expo 模块由对应 App 注入，不在这里写平台分叉。共享 TSX 的 React 类型声明由两端 `tsconfig.json` 分别映射到各自锁定版本。

验证命令见本目录 `AGENTS.md`。

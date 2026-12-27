# 当前桌面会话列表超时：已确认帧上限与独立 Host 性能风险

## 2026-12-05 根因复核

当前桌面已加载仅 Owner 可见的诊断 UI。同一 `requestHash=e7e0e30dee62f4a0`，Host 在 220 ms 内完成，构造出的 `session.list` 结果帧为 **72,799 字节**；Connector WebSocket 发送上限是 **65,536 字节**。`transport.send` 抛 `payload_too_large`，原 CommandHandler 只抛出异常、没有向 Server 回错误帧；Server 对同一请求在 15,001 ms 返回 `command_timeout`，移动端将其误报为连接超时。这次超时是**已授权会话摘要的总字节数超过帧上限，而非 Host 计算会话摘要耗时 15 秒**。会话数和标题长度都会影响总字节数，不存在统一的“会话数阈值”。

短期修正将发送超限转成小型错误帧，防止假超时；恢复完整列表仍需要受控分页或同等有界协议，不得静默截断、丢失会话或伪造最近活动/运行状态。另有一次两台桌面同时 `device_offline` 的情况，Server 当时 0–1 ms 返回离线 warning，且两条 WebSocket 早于本次插件热重载已断开；它与此处在线但响应超限的故障应分别处理。

## 2026-12-03 线上证据

生产 Server 镜像 `0.2.2-dev.1`。22:44–22:49（Asia/Shanghai）仅保留匿名诊断字段时，两个设备的 `session.list` 分别为 96–355 ms 成功，以及 15,000 ms `command_timeout`；受影响设备另一次在手机请求取消后结束。前者说明公网入口与 Server 并非整体不可用，后者说明连接在线不等于命令已完成。现有 Server 日志只能证明命令没有按期返回；无法断言它进入了桌面端的 `Host list`，因为当前桌面日志尚未采集。

## 已核实的 DSH `0.2.2-rc.5` 路径

- 线上旧版 Connector `src/lib/host-session-adapter.ts` 的 `list` 先调用 `sessionController.list`，之后才按真实 session→workspace 归属与 Connector grant 过滤；Server 即使只授权一个工作区，仍发送不带有效工作区筛选的 `session.list`。隔离改造为 Server 下传该用户 read 子集、Connector 与桌面 grants 求交并在 Host 请求中透传 `workspaceIds`，且始终保留 Connector/Server 二次过滤。
- 已安装 DSH 的 `@deepseek-ai/dsh-api-session-controller/src/index.ts` 中 `list(_request, signal)` 忽略请求参数，先执行全域 `listState.list`，结果出来后才做 Host remoteAccess 过滤。在与安装版一致的上游 `dsh-v0.2.2-rc.5` 隔离源码中，已实现可选 `workspaceIds`：以 Host workspaceRegistry 生成候选集，在每条 summary 前检验会话 remoteAccess，之后再二次检查异步撤权；无筛选的调用仍保持旧行为。此代码未进入正在运行的 DSH。
- 同包 `src/list.ts` 中的 `listState.list` 会调用 `sessionQuery.listSessions`，然后逐条计算 live/cold summary 与排序。单条 live summary 可能首次同步投影整个内存事件日志，工作切片只能在**两条会话之间**让出执行权；冷摘要通常读投影缓存，不应笼统称作“全部冷会话重放全文”。
- `sessionQuery.listSessions` 跳过摘要投影，却只返回 header、live/persisted、formatStatus，缺标题、lastPromptAt、running、blank 等。直接改 Connector 用它作为完整列表会伪造/丢失标题、排序和状态，且它本身仍枚举全库。因此不能在保持完整列表语义的前提下偷偷替换。
- `sessionStats` 统计投影不包含在会话列表的 summaryKeys 中，**不能**把本次超时直接归咎于消息数统计。

## 本次可独立消除的重复全库查询

`session.transcript` 为获取**一个**会话的运行状态提示，原先额外调用一次全库 `sessionController.list`。改用 Host `sessionController.state({sessionId}, signal)` 定点被动读取，且不使用这个提示确定历史水位；状态缺失或非取消异常时，既有的消息事件推导仍能提供 transcript，不要求重新拉全库。它降低打开消息页触发的重复负载，**不保证首次会话列表请求变快**。

## 独立的 Host 性能风险（不是本次已确认根因）

完整列表语义的第一步已在隔离源码实现：DSH Host 按 Workspace 真实 Session 身份缩小摘要候选集，并在读取标题/投影前逐会话鉴权；会话标题、更新时间、运行状态、冷会话和排序继续由原 `list()` 产生。第二步尚未解决：**已授权且自身历史很长的 live 会话**，首次摘要仍可能在一条会话内同步遍历并拷贝事件日志，受现有工作切片无法抢占的限制。后续需要可取消的行内分片或可信增量投影，且须验证并发 append、撤权和投影水位；不能简单把 header.createdAt 当最新活动时间，或以 `sessionQuery.listSessions` 裸 header 代替完整摘要。现有 `sessionQuery.filterSessions(cwd/id)` 同样先全域 `listSessions` 再过滤，不能单独解决性能问题。客户端与 Connector 不得绕过 Host 读原始 DSH 文件。

当前 Connector 已加载 Owner-only 最近八条列表阶段摘要，桌面面板显示最近五条的 `requestHash`、阶段、时间、Host 耗时和响应字节数；只在内存保留固定字段，不记录正文或路径。此次实际对照已锁定 `payload_too_large`。

## 完整列表分页（隔离版，未部署）

已实现按完整 WebSocket result 信封最多 56 KiB 的短期分页快照；只有新 Server 显式请求 `pageBytes` 时 Connector 才分页，旧 Server 继续收到完整单帧或超限小错误，不会把第一页误当完整列表。Server Mobile/Admin 有界取齐后再统一排序/返回，逐页和最终复查访问权限；快照超限、游标失效、撤权或单行过大均显式失败且不返回部分会话。受控 Host E2E 使用额外 560 条会话验证超过 64 KiB 的逻辑列表完整返回（标题、身份、顺序及 Host 只调用一次），当时 Connector 228 项单测通过。该隔离分支未包含主工作树同期未提交的专家模块改动，尚未合入运行中插件，也未更新生产 Server，不能宣称手机真机已恢复；现行 Rust Server + PostgreSQL 18 的复验需另行执行，不回填历史通过结论。

上线前需在受控 Host 仿真及真实 DSH 安装上覆盖：大量冷会话、含长历史的 live 会话、授权一个工作区与多个工作区、归档/迁移/撤权、列表超时与取消、消息页不触发全域列表，以及保留会话标题/排序/运行状态的契约对照。生产升级与重启需另行确认；本地静态测试不能代替当前故障设备真机验收。

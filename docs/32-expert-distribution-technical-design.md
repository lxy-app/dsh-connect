# 专家跨端发布、安装与召唤技术设计

- 状态：技术 RFC，待架构、安全与真实 Host 评审；不是已实现能力或已冻结协议
- 日期：2026-12-28
- 上游产品方案：[专家跨端发布、共享与召唤产品方案](31-expert-distribution-and-summoning-product-design.md)
- 当前代码基线：Connector `0.4.1`、`engines.dsh = ^0.4.0-alpha.1`；本次核对的已安装 DSH 包为 `0.4.0-rc.1`
- 范围：P1 私有跨端与 P2 同实例公开共享；Skill/MCP/插件分发、跨 Server 市场与手机远程安装不在本设计内
- 2026-12-28 决策补充：**专家只是角色指令，不包含、关联或安装任何 Skill/MCP；现有 Skill Registry 只作 DSH 内部召唤载体，不是分发资产。移动端只缓存远程设备的展示/召唤投影，不安装、不运行专家。旧版专家实现、接口、数据与协议直接移除，不做兼容。**
- 2026-12-29 决策补充：**移除本地资产盘点能力，包括现有 Owner RPC `asset.local.list`、`src/lib/asset-inventory.ts`、「本机资源盘点」UI 及专用测试。专家创建、安装与召唤不得依赖通用 Skill/MCP 资产发现；桌面 UI 统一为「DSH Connect → 桌面 Connector → 专家 → 专家管理」，采用插件市场式全宽响应式内容区。**

> 🧠 **From Hindsight memory (Component map, Core concepts, Key decisions and rationale, Conventions and patterns)** — 当前系统以 Rust Server + PostgreSQL 18、TypeScript Connector、protocol v1 为边界；Generated Expert 是精确修订、单条消息 Skill，Server 不保存会话正文，协议文档和跨组件 E2E 必须同步变化。本设计保留这些约束，不把旧发布接口或历史 RFC 当成现成能力。

## 1. 架构决策摘要

采用以下一组相互配套的决策：

1. **新 `expert_hub_*` 命名空间**：不复用旧 `experts` / `expert_releases`、旧 DTO、旧审核路由或旧设备归属。
2. **role-only 单 JSON 包**：不使用 zip/tar，不传输路径或脚本；单包最终明文默认上限 **512 KiB**。Server 定稿后保存并返回固定字节，`releaseDigest` 直接对定稿字节计算，避免跨语言 JSON canonicalization。
3. **密文存 PostgreSQL BYTEA**：包密文、release、发布幂等响应在同一 PG 事务提交。首版不引入上传会话、文件 blob、共享卷、对象存储或文件 GC。
4. **AES-256-GCM 信封加密**：每个 release 随机 DEK/nonce，DEK 由外置 KEK 包裹；私有展示元数据也加密，公开目录只复制白名单卡片字段。
5. **私有与公开使用不同 expertId 谱系**：`visibility` 创建后不可变；私有转公开必须新建公开谱系和不可变 release，数据库层面禁止把私有行审批成公开。
6. **复用 `devices.owner_user_id`，但收紧其生命周期**：device token + active device + active owner user 是私有发布/下载必要条件；owner 由 Server 派生，客户端不能提交。 revoked/waiting 设备即使残留 `owner_user_id` 也无效。
7. **远程 actor 只留在 Server**：不扩 WSS actor。Server 对 Mobile 列表和 prompt 执行 owner/public 白名单；Connector 复核本机安装、修订、撤回与 Host 事实。
8. **安装副本使用独立 `expert-hub/` 根目录**：不可变版本目录 + 单文件原子指针 + 持久操作日志，不覆盖本机原创，不使用会静默清空损坏状态的 `FileStateStore`。
9. **Mobile 使用 `installationId + localRevision` 召唤**：localRevision 即 localContentRevision。旧版零兼容使协议无需继续背负 `{name,revision}`。Mobile 不接触 localName 或 slash；Connector 将 installationId 解析为 localName/localContentRevision 后构造内部指令。
10. **召唤证据完全派生自现有 Session Log**：使用 `agent/inbox/spliced`、`user/message(source=skill-invocation)` 与 `turn/end`，不新增 Session 事件类型，不写 DSH 上游。
11. **P0 同时封住裸 token 绕过**：Server 与 Connector 的普通 `session.prompt`（queue 和 steer）都拒绝 `/dshc-expert-`，不能仅过滤选择器。
12. **旧版专家硬移除**：删除旧运行时、旧 Mobile/Admin/Connector 方法、旧 DTO 和旧 `experts` / `expert_releases` 表；不做旧请求回放、数据迁移或协议回退。DSH Session Log 原始事件不改写。
13. **P1/P2 维持单全功能 Server 部署**：专家写 API 使用 PG 事务、唯一约束、配额和限流，具备未来多副本基础；但当前整体 Server 的 durable prompt、Hub、启动恢复钩子不支持直接多开。
14. **本地资产盘点直接移除**：不保留 `asset.local.list` 只读兼容接口或隐藏 UI 后的后台调用；内部 `skills.get` 仅用于精确专家召唤校验，不扩展为通用资产目录。

## 2. 目标、约束与关键矛盾

### 2.1 技术目标

- 同一用户能把本机专家发布到 Server，并在另一台已归属 DSH 安装、更新、卸载和召唤。
- 平台能发布官方专家；社区公开版本经自动检查和人工审核后供同实例其他 active 用户安装。
- 私有正文和私有展示元数据在数据库导出或无密钥备份中不可读。
- 发布、下载、安装、召唤的事实源清晰，断网、重试、并发、崩溃和撤回不会产生“假成功”。
- 不改变现有 Session 身份、Preset、模型、工作区 grant 和工具审批；Mobile 改用更清晰的 installationId 召唤引用，不保留旧引用形状。

### 2.2 当前必须修补的缺口

| 当前事实 | 风险 | 本设计要求 |
|---|---|---|
| Mobile generated-experts 只校验 workspace read，Connector 返回全部本机专家 | 共享用户可看到私有名称、描述和不可用数量 | Server 在 RPC 前后 read 校验之外，再按安装投影过滤；非 Owner 的 `unavailableCount` 不得泄露私有数量 |
| generated-expert prompt 只校验 workspace prompt、revision/provider | 知道 name/revision 即可绕过私有归属 | Server 在准入与 submission fence 各做一次专家 ACL；Connector 再查本地状态 |
| 普通 `session.prompt` 不检查专家 token | 可用普通 prompt 绕过列表并触发 Skill | Server 与 Connector 对普通 queue/steer prompt 均拒绝裸 token，不能删除 token 后继续发送 |
| Connector 没有远程 actor，也没有可靠的 ownerUserId 本地绑定 | 不能把“Server 已认证用户”直接当下沉身份 | Server 负责远程 ACL；Connector 通过独立 Owner 查询获取本机绑定用于安装记录，不为兼容而新增 actor 通道 |
| `FileStateStore` 遇到损坏 JSON 返回 `{}` | 撤回和 owner 映射可能被洗白 | 安装、绑定、撤回使用校验和 + 损坏失败关闭的独立存储 |
| `ExpertCreationFiles.update` 双 rename，锁中条目会从 Provider 隐藏 | 更新期间旧版本不可召唤 | 安装副本使用不可变版本目录和原子指针，不复用该 update 流程 |
| 当前头像只验证 PNG framing/IHDR，不解码像素或清理元数据 | 公开分发可能携带恶意/隐私内容 | Server 发布定稿时完整解码、限制像素并重编码；失败拒绝发布 |
| 当前 DSH 完整真实安装与 Agent 闭环尚未验收 | 不能把 Host 仿真当成上线证据 | P0 增加真实 DSH 双 Profile spike 和最终双 DSH 验收门 |

## 3. 候选方案与取舍

| 决策点 | 选择 | 收益 | 代价 / 替代方案 |
|---|---|---|---|
| 包存储 | **PG BYTEA 密文** | release、密文和幂等响应一个事务；无文件/PG 原子性、孤儿文件和共享卷问题 | 增加 PG TOAST、备份和读取压力；达到实测容量/恢复 SLO 问题后再迁对象存储，不提前抽象 S3 |
| 发布方式 | **单个有界 HTTPS 请求提交完整候选包** | 无上传会话和多阶段恢复；客户端重试模型简单 | 512 KiB 内重传成本可接受；不支持大文件分片，未来大包另立协议 |
| 加密 | **随机 DEK/nonce + 外置 KEK** | 不同 release 不泄露相等关系；轮换只需重包 DEK | 崩溃重试可能产生不同密文，由操作租约和 release 唯一约束保证只有一个胜者；不做确定性加密 |
| 远程身份 | **Server 侧 actor ACL + installationId 引用** | 不需要 actor 下沉，也不需要私有 localName 进入 Server 查询；Mobile 只处理不透明安装 ID | Connector 不独立识别远程用户，必须信任认证 Server 的授权；旧引用和旧方法直接删除 |
| Owner 绑定 | **复用个人配对产生的 owner_user_id** | 复用现有用户与设备体系，无需第二套绑定 | 仅允许不可变归属；未来原地换主必须新增 bindingRevision 和清理协议 |
| 本地安装 | **独立 expert-hub 根 + 原子指针** | 不覆盖原创；更新中旧版持续可用；恢复清晰 | 需要统一聚合本机与安装副本的 catalog |
| 召唤证据 | **现有 Session Log 派生** | 不污染日志格式；重启、fork、分页可核对 | 必须精确处理 turn 边界、排队和缺页；证据不足只能 unknown |

不采用的方案：

- **复用附件文件存储**：专家包远小于普通附件，却需要 release 级事务、私有元数据加密和治理审计；直接复用会引入不必要的跨系统一致性。
- **多段上传 + 文件确定性密文恢复**：能解决大文件和文件崩溃恢复，但首版包很小，复杂度明显超过收益。
- **WSS 新增 actor 和安装命令**：扩大协议和幂等指纹面，并把远程安装误引入 prompt grant；首版不需要。
- **新增 `expert/invoked` Session 事件**：下游未知非 ignorable 事件可能破坏 Session 读取，违反现有 Host 事实边界。

## 4. 总体架构与事实源

```text
Desktop Owner UI
   │ 本机 Owner-only RPC（只传 name/revision/操作参数）
   ▼
Connector ─────────────── HTTPS + device token ───────────────┐
   │  发布候选包 / 下载定稿包 / 安装投影 / 撤回同步              │
   │                                                            ▼
   │                                            Rust Server（单全功能实例）
   │                                            ├─ expert_hub publish/catalog
   │                                            ├─ review/governance
   │                                            ├─ installation ACL
   │                                            └─ crypto/scanner/rate/quota
   │                                                            │
   │                                                            ▼
   │                                                   PostgreSQL 18
   │                                                   元数据 + 密文 BYTEA
   │
   ├─ Generated Expert Skill Provider（本机原创 + 安装副本）
   ├─ agent/pre-step 守卫
   └─ DSH Session Log（唯一召唤事实源）

Mobile ── HTTPS + mobile token ──► 公开目录 / 远程安装投影缓存与召唤
Admin  ── HTTPS + admin session ─► 公开审核 / 官方发布 / 治理
```

| 事实 | 权威来源 | 非权威投影 |
|---|---|---|
| 本机原创 | 当前 DSH 的 `generated-experts` | Connector 管理列表 |
| 发布谱系、不可变版本、审核和撤回 | Server `expert_hub_*` | Desktop/Mobile/Admin 缓存 |
| 本地安装、双 revision、当前指针 | 目标 DSH `expert-hub/` | Server `expert_hub_installations` |
| 远程可见性 | Server 实时用户、device owner、安装投影和 release 治理状态 | Mobile 选择器 |
| Mobile 专家缓存 | 仅展示与召唤所需的安全投影，按 server/user/device 隔离 | 不是安装事实，不能离线证明可召唤，不保存安装包或私有角色正文 |
| 实际 Skill 可调用性 | Host Provider/Registry + Connector 精确读取 | Server `ready` 投影只作参考 |
| 召唤准入、注入和执行结果 | DSH Session Log | Connector 内存提示、埋点、Server 聚合计数 |

**Server 不直接读取 DSH 文件，不保存会话正文；安装投影永远不能替代 Host ready 或 Skill 注入证据。**

## 5. 模块划分

### 5.1 Rust Server

| Crate | 新增模块 | 责任 |
|---|---|---|
| `protocol` | `expert_hub.rs` | 新版本化 wire DTO；请求及嵌套输入全部 `deny_unknown_fields`，旧专家 DTO 删除 |
| `domain` | `expert_hub.rs` | ID、SemVer、包/状态规则、可见性、错误和纯状态迁移；无 HTTP/SQL/Tokio |
| `app` | `expert_hub/publish.rs` | 定稿、扫描编排、操作租约、发布事务 |
| `app` | `expert_hub/catalog.rs` | 私有库、公开目录、详情和下载授权 |
| `app` | `expert_hub/governance.rs` | 审核、下架、撤回和强审计 |
| `app` | `expert_hub/installation.rs` | precheck、安装投影、撤回同步、配额 |
| `app` | `expert_hub/prompt_guard.rs` | Mobile 列表和专家 prompt 白名单，接入现有 `PromptService` 与同一个 revocation gate |
| `adapter` | `expert_hub_{connector,mobile,admin}.rs` | 三类独立认证入口、body limit、HTTP/错误映射、no-store |
| `infrastructure` | `expert_hub_store.rs` | SQLx PG 事务、唯一约束、行锁、配额、限流 |
| `infrastructure` | `expert_hub_crypto.rs` | DEK/KEK、AAD、密文完整性、密钥轮换 |
| `infrastructure` | `expert_hub_package.rs` | 严格 JSON 解析、定稿字节、role/avatar 校验 |
| `infrastructure` | `expert_hub_scan.rs` | Unicode、秘密、路径、外链与公开内容规则 |
| `server` | composition root | 组装同一 PG、prompt gate、配置、后台任务与关停 |

仅为真实用例定义窄 port，例如 `ExpertHubPublishStore`、`ExpertHubInstallationStore`、`ExpertHubCrypto`；不创建通用 `Repository<T>`、事件总线或逐实体同构 DTO。

### 5.2 Connector

| 模块 | 责任 |
|---|---|
| `expert-hub-client.ts` | 同源 HTTPS、device token、超时、有界包下载、操作查询；禁止向任意 URL 携带 token |
| `expert-package.ts` | 定稿包 hash/严格解析、双 revision、能力和内容检查 |
| `expert-install-store.ts` | `expert-hub/`、原子 JSON/指针、checksum、恢复和引用 GC |
| `expert-install-service.ts` | 安装计划、操作幂等、precheck、更新/卸载、撤回同步 |
| `expert-namespace.ts` | 本机原创与安装副本联合 localName 分配和预留 |
| `expert-summon-catalog.ts` | 统一本机/安装副本的可召唤读模型 |
| `expert-invocation-evidence.ts` | 从 Session Log 派生注入与执行证据 |
| `generated-expert-skill-provider.ts` | 改为读取统一 catalog，保留 provider 名和 token 格式 |
| `generated-expert-prompt-guard.ts` | 增加撤回、精确正文和当前指针检查 |
| `host-session-adapter.ts` | 普通 prompt 裸 token 拒绝、精确 scope/cwd 校验、证据旁路投影 |
| `client.ts` | DSH 原生侧栏内的「桌面 Connector → 专家 → 专家管理」、AI 创建与本机列表、全宽发现/发布页面、统一 summonable list、安装副本 avatar/detail 兼容；无本地资产盘点入口 |

### 5.3 本地资产盘点移除（生产清理范围）

当前代码中的只读盘点不属于新专家架构，实施时直接删除，而不是仅隐藏 tab。现行证据位置为 `index.ts:20,649`（import 与 RPC）、`client.ts:713,1640`（文案与调用）、`client-bundle.test.ts:146,165` 及 `asset-inventory.test.ts`。删除范围如下：

| 当前位置 | 删除/修改要求 |
|---|---|
| `connector/dsh-plugin/src/index.ts` | 删除 `listLocalAssets` import 与 Owner RPC `case 'asset.local.list'`；不得再接受该调用或静默返回空清单 |
| `connector/dsh-plugin/src/lib/asset-inventory.ts` | 整文件删除；不为专家发布/安装保留 Skill/MCP 通用枚举依赖 |
| `connector/dsh-plugin/src/client.ts` | 删除「AI 资产 / 本机资源盘点」tab、inventory 状态、视图和 RPC 调用；专家页只保留专家管理 |
| `connector/dsh-plugin/src/client.ts` locale | 删除 `assetInventory`、`assetInventoryTab`、`assetInventoryIntro` 等专用文案；保留 `creationPanelTab='专家管理'` |
| `connector/dsh-plugin/test/asset-inventory.test.ts` | 随功能删除；新增回归断言旧 RPC 不存在、UI 不再注册盘点入口 |
| `connector/dsh-plugin/test/client-bundle.test.ts` | 删除对盘点文案与只读说明的正向断言，改为断言本机资源盘点和 `asset.local.list` 均不存在 |

边界：

- 该 RPC 是 Connector 本机 Owner RPC，不是线上 v1 OpenAPI/AsyncAPI 合约；删除不需要 Server migration。
- 删除通用盘点不影响 `skills.registerProvider/get` 的精确专家召唤、角色正文校验或 `agent/pre-step` 守卫。
- 不新增替代性的资产缓存、MCP 清单或后台盘点任务；专家本地事实只来自 `generated-experts` 与新 `expert-hub/` 安装存储。

## 6. 包格式与双 revision

### 6.1 Canonical Package V1

使用单个 UTF-8 JSON 文档。`releaseDigest` 不嵌入自身；Server 保存并返回同一份最终字节：

```json
{
  "manifestVersion": 1,
  "expertId": "exp_<32hex>",
  "releaseId": "exr_<32hex>",
  "version": "1.0.0",
  "visibility": "private",
  "publisherKind": "user",
  "publisherHandle": "user-handle",
  "source": {
    "name": "product-manager",
    "pluginJson": "{\n  \"name\": \"product-manager\", ...\n}",
    "agentMd": "...",
    "upstreamContentRevision": "<64hex>",
    "roleSha256": "<64hex>"
  },
  "display": {
    "displayName": "产品经理",
    "description": "...",
    "profession": "产品",
    "category": "product",
    "tags": ["requirements"],
    "scenarios": ["需求评审"],
    "examplePrompts": ["请评审以下需求……"],
    "license": "CC-BY-4.0",
    "versionNotes": "首个版本"
  },
  "compatibility": {
    "minDshVersion": "0.4.0-alpha.1",
    "minConnectorVersion": "0.4.1",
    "requiredCapabilities": ["skill-provider-v1", "pre-step-waterfall"]
  },
  "avatar": null
}
```

约束：

- 所有对象只接受白名单字段；`requiredSkills/requiredMcp/allowedMcp/allowedTools/installScript/url/plugin` 等未知能力字段一律拒绝。
- `pluginJson` 是包含原始 name 的五键规范 JSON 字符串；`agentMd` 保持已 trim 的原始字节，Server 不静默换行或改写角色正文。
- 非规范输入优先拒绝并让用户在预览中修正，避免“预览文本”和“发布文本”不同。
- `avatar` 为 `{metadataJson,imageBase64}`；定稿时 Server 完整解码 PNG、限制 `w,h ≤ 4096`、`w*h ≤ 16,777,216`，剥离 ancillary chunk 并重编码。发布输入非法返回 `avatar_invalid`，不悄悄换图；安装后本地头像损坏才回退默认头像。
- 定稿 JSON 上限 `524,288` 字节；agent Markdown 继续最多 64 KiB、metadata 最多 16 KiB、PNG 编码前最多 256 KiB。route body 另计小 envelope 余量。
- avatar 使用固定 `STANDARD` base64（带 padding）；完整发布 HTTPS body 上限设为 **1 MiB**，防止 base64 膨胀误伤合法包，字段与定稿包仍分别执行上述更小限额。
- `releaseDigest = SHA256("dshc-expert-release-v1\\0" || exactFinalJsonBytes)`。
- expertId/releaseId 在 operation 占位时预分配并持久复用，重试不会重新随机，因此 releaseDigest 与 ETag 不随 DEK/nonce 或重试变化。
- `roleSha256 = SHA256(agentMdUtf8)`，供召唤证据核对。

### 6.2 修订计算

```text
upstreamContentRevision = SHA256(canonicalPluginJsonWithSourceName || NUL || agentMd)
localContentRevision    = SHA256(canonicalPluginJsonWithLocalName  || NUL || agentMd)
localSkillName          = dshc-expert-<localName>-<localContentRevision 前 12 hex>
```

- `pluginJson` 使用现有固定键序、两空格缩进和 trim 规则，Rust/TS 共用 golden fixtures。
- localName 变化必须重算 localContentRevision；upstreamContentRevision 只用于溯源。
- avatarRevision 独立于 localContentRevision；纯头像变化不改变召唤 token。
- 市场字段位于安装侧车记录，不进入本机五键 `plugin.json`。
- releaseDigest 证明定稿包字节一致，不证明作者善意或内容安全。

## 7. PostgreSQL 数据模型

不改 baseline SQL 文件；所有 `expert_hub_*` 由新 sidecar migration 添加，并在同一 migration 中显式 `DROP TABLE IF EXISTS expert_releases; DROP TABLE IF EXISTS experts;`。两表在现行 baseline 中没有其他表外键依赖，不使用 CASCADE；若实施时发现新增依赖则停止并逐项评审，不能级联误删。当前 users/devices 没有统一外键风格，且现有设备删除可能直接删行，因此新表不对 users/devices 加物理 FK；只在新模块内部保留必要 FK。

### 7.1 `expert_hub_experts`：发布谱系

| 字段 | 说明 |
|---|---|
| `id` | `exp_<32hex>`，随机 ID，不从名称推导 |
| `owner_key` | `user:<userId>` 或 `official:platform` |
| `owner_user_id` | 个人必填，官方为 NULL |
| `publisher_kind` | `user | official` |
| `visibility` | `private | public`，创建后不可变 |
| `public_slug` | 仅公开谱系用于目录；私有名称只存在密文包/摘要中 |
| `catalog_status` | `listed | delisted` |
| `latest_release_id` | 私有为最新已发布；公开为最新已批准且未下架版本，由事务维护 |
| `security_revoked_at/by/reason_code` | 整谱系安全撤回，覆盖当前及未来 release；私有备注只可另存密文 |
| `revision` | 元数据与治理 CAS |
| `created_at / updated_at` | 时间 |

约束：个人 public/private 可属于同一用户但必须是不同 expertId；官方只能 public。`security_revoked_at` 一旦写入不可清除，整谱系撤回同时 delist。

### 7.2 `expert_hub_releases`：不可变版本与密文

| 字段组 | 内容 |
|---|---|
| 身份 | `id=exr_<32hex>`、`expert_id`、`owner_key`、`version`、`version_rank` |
| 状态 | `publication_status`、`revision`、`published_at`、`delisted_at/by/reason_code` |
| 摘要 | `release_digest`、`upstream_content_revision`、`role_sha256`、`ciphertext_sha256`、`plaintext_bytes` |
| 密文 | `package_ciphertext BYTEA`、`key_id`、`wrapped_dek`、`wrap_nonce`、`package_nonce` |
| 私有摘要 | `private_summary_ciphertext`、`summary_nonce`，包含名称/描述/职业等 |
| 公开摘要 | `public_display_json JSONB`，仅白名单卡片与搜索字段 |
| 发布幂等 | `publish_actor_key`、`publish_request_id`、`publish_request_hash`、`source_device_id` |
| 扫描 | `scan_report_json`，只含 ruleId/field/severity/count/位置，不含命中原文 |
| 审核 | `submitted_by_user_id`、`reviewed_by/at/reason`、`official_test_summary_json` |
| 撤回 | `revoked_at/by/reason_code`，独立于 publicationStatus，不可清除；公开备注可明文，私有备注只可另存密文 |
| 时间 | `created_at / updated_at` |

关键约束：

- `UNIQUE(expert_id, version)`；同版本不同 digest 为 `version_conflict`。
- `UNIQUE(publish_actor_key, publish_request_id)`，永久保留发布幂等锚点。
- private 只允许 `private_published | delisted`，且 `public_display_json IS NULL`；public 只允许 `in_review | public_published | rejected | delisted`，且私有摘要字段为 NULL。
- `delisted` 只能从 `private_published` 或 `public_published` 进入，不允许从 in_review/rejected 进入；因此已安装召唤白名单中的 delisted 只表示“曾经发布、后来下架”，不代表未审核候选可用。
- `package_ciphertext` 为 AES-GCM 密文 + tag，大小受包上限约束；私有名称不得出现在任何明文列。
- ready release 的 digest、包字节、上游修订、公开/私有归属和提交 hash 不可更新。
- `version_rank` 在父谱系锁内按 SemVer 递增分配，latest 指针只能前进，审核较旧版本不能覆盖较新版本。

### 7.3 `expert_hub_write_requests`：Server 写操作幂等

| 字段 | 说明 |
|---|---|
| `actor_key + operation + request_id` | 主键；actor 由认证上下文派生 |
| `request_hash` | 方法、目标、候选包字节、可见性、expectedRevision 和确认项的 SHA-256 |
| `state` | `processing | completed` |
| `lease_owner + lease_epoch + lease_expires_at` | 扫描/加密期间的接管与 fencing |
| `expert_id + release_id` | 占位时预分配的两个随机 ID，重试复用，保证 releaseDigest 稳定 |
| `response_status + response_body BYTEA` | 首次最终 HTTP 结果原始 JSON；只允许 ID/version/digest/status 等安全字段，不含私有名称、描述或角色正文 |
| `created_at / updated_at` | 时间与诊断 |

同 requestId 同 hash 返回首次结果；异 hash 为 `idempotency_conflict`。扫描前登记，定稿事务锁操作行并校验 lease 后，同时写 release 和 completed response。崩溃在提交前者由过期租约接管，提交后者直接回放。

### 7.4 `expert_hub_installations`：远程 ACL 所需的最小安装投影

覆盖所有允许远程可见的条目，包括本机原创确认记录；不是完整安装历史。

| 字段 | 说明 |
|---|---|
| `device_id + installation_id` | 本地稳定不透明安装 ID，主键，也是 Mobile 唯一召唤引用 |
| `expert_id + release_id` | release 安装必填；本机原创为 NULL |
| `origin` | `local | private | public | official` |
| `ownership_status` | 本机原创 `unconfirmed | confirmed`，release 安装固定 confirmed |
| `release_digest` | release 安装必填 |
| `local_content_revision` | 精确本地修订 |
| `reported_state` | `ready | unavailable | revoked | uninstalled`；中间安装态可上报但不允许召唤 |
| `update_available` | 独立布尔，不与 ready 互斥 |
| `report_revision` | Connector 单调序号，防迟到覆盖 |
| `failure_code` | 白名单错误码，无路径/正文 |
| `last_verified_at / last_governance_sync_at` | 新鲜度 |
| `created_at / updated_at` | 时间 |

索引：`(device_id, installation_id, local_content_revision)`、`(device_id, expert_id)`、`(release_id)`。Server 不需要私有 localName 即可授权；本机原创未上报或为 unconfirmed 时，远程一律隐藏，桌面本机使用不受影响。

约束与归属派生：

- `origin='local'` 时 expertId/releaseId 必须为 NULL；非 local 时二者和 releaseDigest 必填，ownershipStatus 固定 confirmed。
- **Connector body 不提交可信 origin**。Server 在 PUT 时 JOIN release/expert，按 `visibility=private|public` 和 `publisher_kind=user|official` 派生 origin，拒绝伪造官方/公开来源。
- PUT 必须核对 release 存在、`i.release_digest = r.release_digest`；private 要求 release.ownerUserId 与 device.ownerUserId 相等。digest、归属或谱系不符返回 400/409，不写投影。
- 新 ready 上报若 release 已下架/撤回则拒绝；已 ready 的安装在下架后仍可继续上报当前状态，由 Server 叠加 delisted，而不是把历史安装抹成未安装。

### 7.5 其他表

- `expert_hub_review_decisions`：release 唯一审核决定、reviewer、reason、requestId、selfReview、时间。
- `expert_hub_revocation_events`：单调只增的 release/expert 撤回墓碑，供同步与审计；同步结果按 ID 去重 union，不只信 sequence 高水位。
- `expert_hub_quota_usage`：release 数、公开谱系数、密文字节和阶段预占，事务内原子扣减/结算。
- `expert_hub_rate_buckets`：subjectHash + windowStart，原子 UPSERT 计数，支撑多进程一致的写/下载限流。
- `expert_hub_invocation_outcomes`：可选的脱敏结果聚合；只存 opaque invocationKey、device、installation、localRevision、证据状态、outcome、turnEndSeq 和时间，不存正文。
- P2 再添加 `expert_hub_staff_grants` 与 `expert_hub_reports`，不在 P1 预建空表。

## 8. 核心流程

### 8.1 发布私有版本 / 提交公开候选

```text
Owner 选择本机 name+revision
  → Connector 读取精确本地文件并构造候选 envelope
  → POST /v1/connector/expert-hub/releases（device token）
  → Server 认证并派生 owner，登记 operation(requestId, requestHash, lease)
  → 严格解析、兼容/内容/秘密/Unicode/头像检查
  → 生成最终 JSON 与 releaseDigest
  → 随机 DEK/nonce，加密包和私有摘要，KEK 包裹 DEK
  → PG 事务：校验 lease → 锁谱系 → 校验归属/版本/配额
       → 写 release BYTEA → 更新 latest → 结算配额 → 写 operation response
       → 私有直接 private_published；公开进入 in_review
  → 返回 releaseId/version/releaseDigest/status
```

规则：

- `ownerUserId`、`deviceId`、publisherKind 都从认证上下文派生，禁止 body 注入。
- 私有与公开使用不同 expertId；公开 candidate 与私有 release 不做 diff。
- 私有扫描 warnings 必须按 ruleId 精确确认；公开高置信秘密硬拒绝。
- 加密/PNG 解码在事务外、有限并发和 deadline 内执行；PG 事务不做 CPU 扫描或网络 await。
- operation 租约过期可接管；提交时只有当前 lease owner/epoch 可推进。相同 releaseId/发布请求唯一约束兜底。
- 业务校验失败不写永久 completed 错误墓碑，按 lease token 删除自己的 processing 占位后允许重试；崩溃遗留才由过期租约接管。回放 completed 前仍重新检查认证、user active、device 和 owner。
- 发布事务提交后 HTTP 响应丢失，客户端用相同 requestId 查询或重发，得到首次结果。

### 8.2 审核公开版本

1. Reviewer 读取候选元数据、自动检查、质量清单和与上一公开版本的 diff。
2. 读取角色正文使用独立 `/content` 端点，要求 public + 已提交审核，并在同一事务写 `audit_entries`；审计失败不返回正文。
3. approve/reject 使用父谱系锁 → release 锁和 `revision` CAS，且检查无撤回、父谱系 listed。
4. 默认禁止发布者自审；单 Owner 例外需显式 TOML 开启并写 `selfReview=true`。
5. 并发 approve/reject 只有一个成功；重复 requestId 回放首次响应。
6. approve 更新 latest 时只前进；reject 必须给可操作原因，修改后创建新 release 和更高版本。
7. 审核决定和强制撤回的审计与业务同事务；普通目录/下载沿用 best-effort 审计。

### 8.3 下载、安装与投影

```text
目标 DSH 浏览受限目录
  → 查看 release 详情并选择 install/update
  → Connector 下载定稿包（每次实时 ACL）
  → 校验 releaseDigest、schema、兼容性、role/avatar
  → 分配/复用 localName，计算 localContentRevision
  → 写 downloaded_not_installed 操作记录
  → 在线 precheck 再查 delisted/revoked/digest
  → staging 组装不可变版本目录并自检
  → 原子切换 pointers/<localName>.json
  → Provider.invalidate + skills.get 精确验证
  → 持久化 ready + reportRevision
  → 上报 Server 安装投影
  → Server ACK 后远程列表可见
```

- `downloaded_not_installed` 在治理无法重查时不得安装，返回 `expert_governance_unverified`。
- 更新期间当前指针仍指旧版本；新版核验失败原子回滚指针，旧版继续 ready。
- 切换后旧 localContentRevision 不再保证可召唤，历史消息只更新展示状态。
- `ready` 只表示文件、映射、Provider 和守卫通过，**不创建 Session、不调用模型**。
- 远程列表在投影 ACK 前失败关闭；桌面本机可显示 localReady/syncPending。

### 8.4 远程列表和召唤

#### Mobile 列表与缓存

旧 `GET /v1/mobile/devices/{deviceId}/generated-experts` 删除，改为 `GET /v1/mobile/devices/{deviceId}/expert-installations`：

1. Server 调用新的 `expert.installation.list`，在 Connector RPC 前后继续 `allow_read`。
2. Server 按 `(deviceId, installationId, localRevision)` 查安装投影并 JOIN release/expert/device，执行统一白名单：Owner 的 local 必须 confirmed，private 必须本人且 `private_published|delisted`，public/official 必须 `public_published|delisted`；非 Owner 仅允许后者。`in_review/rejected` 永远不在可召唤集合。
3. 任一条目命中 release/expert 撤回即过滤；下架但未撤回仍可显示。
4. 响应直接包含 `installationId, localRevision, displayName, profession, descriptionPreview(≤200 字符), origin, avatarRevision?` 等展示安全字段，不包含 localName、角色正文、安装路径、安装包、PNG dataUrl 或 imageBase64。头像如需显示，走单独同源、有鉴权、有大小上限的 HTTPS 缩略图端点。
5. `expert.installation.list` 使用 cursor + limit（最大 50）分页，Connector 在序列化前保证单页响应 **≤48 KiB**；超出则减少本页条数并返回 nextCursor，绝不截断 JSON。单条仍超限或构造失败必须返回 `payload_too_large` 错误帧。
6. Mobile 可按 `serverUrl + userId + deviceId + workspaceId + installationId + localRevision` 缓存该投影，用于列表、搜索和当前草稿 chip；缓存不是安装或 ready 证明，发送必须在线重验。
7. logout、账号/Server 切换、设备撤权、workspace 隐藏或本地修订变化时清理/替换对应缓存；私有角色正文不进入 Mobile SQLite/内存缓存。
8. 非 Owner 不返回私有不可用计数；旧全量本机列表和旧响应 DTO 直接删除。

#### Mobile prompt

旧 `expert:{name,revision}` 与 `session.generated-expert.prompt` 删除，改为 `expert:{installationId,revision}` 和 `session.expert-installation.prompt`：

新增 `CommandMethod::ExpertInstallationList` 与 `DurableMethod::SessionExpertInstallationPrompt`，删除旧 generated/legacy expert method 和旧 golden；为新 params、requestHash、持久幂等和错误回放建立全新 fixtures，不复用旧 hash。

`prompt_request_ids` 的 method 集合同步改为 `('session.prompt','session.expert-installation.prompt')`，保证 queue.list 能还原原始 requestId。Connector `command-handler.ts` 为 `expert.installation.list` 注册独立分发分支，为 `session.expert-installation.prompt` 补齐 SessionMethod/host/switch case，并将新 list 纳入 `payload_too_large` 错误帧白名单；不得落入通用 `slice('session.')` 或隐式 undefined。

1. Server 原有 `allow_prompt`。
2. 新增 `ExpertInvocationAuthorizer`，执行与列表相同的实时白名单和撤回复核。
3. `PromptRequest` 传入结构化 `{installationId,localRevision}`；`PromptService` 将同一 `ExpertInvocationAuthorizer` 和该引用传入 `PromptSubmissionFence`。fence 增加对应字段，在拿到 gate 读锁后依次执行 `allow_prompt` 与 `allow_invoke(actor,deviceId,installationId,localRevision)`，两者通过才返回 permit，并持有到 socket 写完成。不得只在 HTTP handler 预检。
4. Connector 在 Session 串行域内再验 workspace/session、安装映射、精确 revision、当前指针、撤回和 provider。
5. Connector 将 installationId 解析为当前 localName/localContentRevision，在真实 session scope/cwd 下调 `skills.get`，要求 provider、userInvocable 和 roleSha256 全部匹配。
6. Connector 在本地构造内部 slash，进入原附件和 durable prompt 链路；Mobile 与 Server 均不知道 localName，也不拼接 slash。
7. 校验失败绝不回退普通 `session.prompt`。

普通 `session.prompt` 在 Server 和 Connector 两侧都拒绝任何 text part 中的 `/dshc-expert-`，queue/steer 均适用；退役 `/expert` 沿用现有守卫。

### 8.5 撤回同步

- 撤回事务写 release/expert 墓碑和强审计，立即影响所有后续 HTTP 下载、precheck 和 Server prompt fence。release/expert revoke 以及改变私有召唤归属的绑定/owner 吊销，必须与现有 `PgPromptRevoker` 一样在 `prompts.revocation_gate().lock_revocation()` 写锁内完成 PG commit 后释放，不能与 fence 各用一把锁。
- Connector 在线定期并通过手动 `governance.sync` 拉取与本地安装相关的撤回全集/重叠分页，按 `(serverInstanceId, releaseId|expertId)` 去重 union。
- 不只依赖 BIGSERIAL 高水位，避免序列分配与事务提交顺序不一致造成漏事件。
- 本地先持久化撤回并 fsync，再更新内存、Provider.invalidate 和安装状态。持久化失败时本进程先保守拒绝，重启发现日志损坏则相关召唤失败关闭。
- 已同步撤回后，即使之后离线也不能复活；尚未同步的离线设备只按最后已知状态运行，不承诺即时撤回。

## 9. API 草案

以下为新接口命名建议，实施时同步 OpenAPI/AsyncAPI/JSON Schema；不是现行路由。

### 9.1 Connector HTTPS（device token）

| 方法与路径 | 用途 |
|---|---|
| `GET /v1/connector/expert-hub/capabilities` | distributionVersion、public 开关、包限制、instanceId |
| `GET /v1/connector/expert-hub/owner` | Server 派生的 deviceId、ownerUserId、bindingProof；用于本机安装绑定 |
| `POST /v1/connector/expert-hub/releases` | 单请求发布私有或提交公开候选 |
| `GET /v1/connector/expert-hub/operations/{requestId}` | 查询发布结果/进行中状态 |
| `GET /v1/connector/expert-hub/library` | 本人私有与公开发布记录，私有摘要解密后返回 |
| `GET /v1/connector/expert-hub/catalog` | 当前实例公开目录，元数据分页 |
| `GET /v1/connector/expert-hub/releases/{releaseId}` | 私有本人或公开详情；公开正文与私有正文权限分离 |
| `GET /v1/connector/expert-hub/releases/{releaseId}/package` | 下载定稿包，实时 ACL + digest ETag + no-store |
| `POST /v1/connector/expert-hub/installations/precheck` | 安装/更新前复核 digest、下架和撤回 |
| `PUT /v1/connector/expert-hub/installations/{installationId}` | 单调 reportRevision 上报脱敏投影 |
| `POST /v1/connector/expert-hub/governance/sync` | 拉取撤回全集/重叠分页和 serverTime |
| `POST /v1/connector/expert-hub/experts/{expertId}/delist` | 本人整谱系下架 |
| `POST /v1/connector/expert-hub/releases/{releaseId}/delist` | 本人单版本下架 |

认证使用按 `device_token_hash` 索引的**只读查询**，不得复用会全表扫描并把设备 UPDATE 为 online 的 `PgDeviceStore::authenticate`。每次请求检查 device status、owner user active；私有资源不可见与不存在统一 404。

包下载要求 private release 当前为 `private_published`，public release 当前为 `public_published`；`in_review/rejected` 即使对提交者本人也不可下载，delisted/revoked 一律拒绝新下载。已安装副本的后续召唤使用另一套允许 delisted 的白名单，二者不得混用。

### 9.2 Mobile HTTPS（mobile access token）

| 方法与路径 | 用途 |
|---|---|
| `GET /v1/mobile/expert-hub/catalog` | 公开目录，仅 active 用户 |
| `GET /v1/mobile/expert-hub/experts/{expertId}` | 公开详情与版本列表 |
| `GET /v1/mobile/expert-hub/releases/{releaseId}/content` | 已公开且未撤回的角色正文；no-store |
| `GET /v1/mobile/devices/{deviceId}/expert-installations` | 返回远程 DSH 上当前用户可见的展示/召唤投影，供缓存和选择 |

P2 不提供安装端点或行动型安装协议字段。Mobile prompt 改为 `expert:{installationId,revision}`；旧 generated-experts DTO、路由和 prompt 方法直接删除。

### 9.3 Admin HTTPS（真实 admin session）

| 方法与路径 | 用途 |
|---|---|
| `POST /v1/admin/expert-hub/official/releases` | 官方候选上传，仍需审核 |
| `GET /v1/admin/expert-hub/reviews` | 审核队列 |
| `GET /v1/admin/expert-hub/reviews/{releaseId}` | 元数据、扫描、公开 diff |
| `GET /v1/admin/expert-hub/reviews/{releaseId}/content` | 候选正文，事务内强访问审计 |
| `POST /v1/admin/expert-hub/reviews/{releaseId}/approve` | CAS 批准 |
| `POST /v1/admin/expert-hub/reviews/{releaseId}/reject` | CAS 驳回 |
| `POST /v1/admin/expert-hub/experts/{expertId}/delist` | 整谱系下架 |
| `POST /v1/admin/expert-hub/releases/{releaseId}/delist` | 单版本下架 |
| `POST /v1/admin/expert-hub/experts/{expertId}/revoke` | 整谱系安全撤回 |
| `POST /v1/admin/expert-hub/releases/{releaseId}/revoke` | 单版本安全撤回 |

普通 Admin/Auditor 不自动获得审核正文权限。P2 使用独立 capabilities：`can_review_public`、`can_publish_official`、`can_security_revoke`；Owner 可兜底，bootstrap 不得署名或审核。

### 9.4 本机 Owner-only RPC

新增 `expert.hub.*` 方法只接受 `peer.principal.kind === 'owner'`，不加入 WSS `CommandHandler.METHODS`：

- `publish.preview / publish / operation.get`
- `catalog.list / release.get`
- `install.plan / install / update / uninstall`
- `installation.list / summonable.list`
- `governance.sync / localOwnership.confirm`

发布 RPC 只接收本地 name/revision 和展示参数；Connector 自行读取正文并走 HTTPS，避免 96 KiB RPC 限制。

### 9.5 错误码

保留现有通用码和 `expert_changed/expert_unavailable`。建议新增并同步 errors schema：

| 错误码 | HTTP | 用途 |
|---|---:|---|
| `expert_content_rejected` | 400 | 高置信秘密、禁用 Unicode 或公开硬规则 |
| `avatar_invalid` | 400 | PNG 解码、像素或重编码失败 |
| `owner_binding_required` | 403 | owner 为空或非 active |
| `self_review_forbidden` | 403 | 默认禁止自审 |
| `expert_delisted` | 409 | 新下载/安装/更新命中下架 |
| `expert_revoked` | 409 | 新下载/安装/召唤命中撤回 |
| `expert_governance_unverified` | 503 | 已下载包安装前无法重查治理 |
| `expert_name_conflict` | 409 | 本地同名不同来源 |
| `expert_incompatible` | 409 | Host/Connector/manifest 不兼容 |
| `package_digest_mismatch` | 409 | 包或声明摘要不符 |
| `version_conflict` | 409 | 同谱系同版本不同内容 |
| `review_already_decided` | 409 | 并发审核已完成 |
| `quota_exceeded` | 409 | 数量或存储配额超限 |
| `expert_package_unavailable` | 503 | 密文读取/解密/完整性异常 |

`expert_changed/unavailable` 继续用于本地召唤修订和可调用性；私有不可见与不存在统一 `not_found`，避免用不同错误探测名称。

## 10. 加密、密钥与扫描

### 10.1 信封格式

- 每 release 随机 32 字节 DEK、12 字节 package nonce；AES-256-GCM tag 16 字节。
- 包 AAD：`dshc-expert-package-v1\0 + expertId + \0 + releaseId + \0 + releaseDigest`。
- 私有摘要使用同一 DEK、独立 nonce 和 `summary-v1` AAD。
- DEK 由 32 字节 KEK 包裹，wrap AAD：`dshc-kek-wrap-v1\0 + releaseId + \0 + keyId`。
- 保存 `keyId/wrappedDek/wrapNonce/packageNonce/ciphertextSha256`；解密后重算 releaseDigest 和密文 hash，异常返回 `expert_package_unavailable`，不修改 release 状态。
- 使用纯 Rust、无 OpenSSL 依赖的 AEAD 实现；秘密使用 `secrecy`/`zeroize`，但不夸大全进程内存擦除保证。

### 10.2 Keyring

严格 TOML 只配置 keyring 文件路径；keyring JSON 文件包含 active keyId 和多个 base64 32 字节密钥：

```toml
expert_hub_mode = "private" # off | private | public
expert_hub_instance_id = "srv_<stable-random>"
expert_hub_keyring_file = "/run/secrets/expert-hub-keyring.json"
expert_hub_max_package_bytes = 524288
expert_hub_operation_lease_seconds = 120
expert_hub_review_allow_owner_self_review = false
```

要求：

- keyring 文件非 symlink、Unix 0600、权限和格式启动校验；启用 expert_hub 而文件无效时 fail-fast。
- keyring 不进 PG、镜像、普通日志或与数据库同一份备份。
- 轮换时新 release 使用 active key，旧 key 保留解密；后台可分批重包 DEK，无需解密正文。
- 所有副本必须共享相同 keyring；丢失 key 只报不可用，不能用新 key 假装恢复原文。
- 数据库导出和无 keyring 备份不得包含私有明文。基础设施/密钥管理者属于独立信任边界。

### 10.3 内容扫描

发布预览与 Server 入站均执行 `expert-scan-v1`，用共享 fixtures 对齐规则 ID：

- schema、大小、C0/C1、零宽、bidi、孤立代理项。
- 私钥、Bearer/JWT、常见 Token、Cookie、密码字段和高置信密钥。
- 本机绝对路径、内网连接串、个人敏感信息和外链域名列表。
- 伪装系统指令、绕过审批、诱导泄密等公开审核提示；启发式命中不等于事实判定。

私有 warnings 需要精确 ruleId acknowledgement；公开高置信秘密硬拒绝，其余进入人工审核。报告只存 ruleId/field/count/位置，不存命中片段。默认不出 Server 信任边界，第三方扫描需另行同意。

## 11. Connector 本地设计

### 11.1 目录布局

```text
$DSH_HOME/dsh-connect/expert-hub/
  cas/releases/<releaseDigest>.json
  versions/<versionKey>/
    .codebuddy-plugin/plugin.json
    agents/agent.md
    avatar/{avatar.json,image.png}?
    .complete
  pointers/<localName>.json
  installations/<installationId>.json
  operations/<sha256(requestId)>.json
  staging/<operationId>/
  governance/revocations.log
  governance/watermarks.json
  bindings/device-owner.json
  invocation-index/<opaqueKey>.json
  quarantine/
```

`versionKey = SHA256(localContentRevision || NUL || (avatarRevision || "none"))`，避免同正文不同头像相互覆盖。

### 11.2 原子与恢复

- 包先写 `.part`、计算 hash、fsync，再 rename 进 CAS。
- 版本目录在 staging 完整写入、校验后 rename 到 versions。
- 当前版本只通过单文件指针切换；读者始终看到完整旧版或完整新版。
- 每个操作先持久化 `{requestId,method,requestHash,state}`；同 ID 异参冲突，重启后仍可回放。
- 启动按 operations 恢复：未入 CAS 清理、已下载未安装不自动套用、指针已切但未 finalize 重跑只读核验，失败回滚旧指针。
- Provider 在恢复和索引校验完成前返回 `complete:false`，不覆盖 Host last-good catalog。
- governance/ownership 文件带 checksum，损坏不得返回空集合；受影响召唤失败关闭。
- GC 只清理无引用 staging/CAS/versions；撤回、owner 绑定和发送时证据索引不按普通 TTL 删除。

### 11.3 localName 分配

`installationId` 由目标 Connector 在首次安装或 Owner 首次确认本机原创归属时以安全随机 UUID 生成，立即写入本地安装记录后再上报 Server。它不从 expertId/releaseId/localName 推导，不由 Mobile 或 Server 指定；重试、更新和同谱系重装均复用原 ID。Server 只接受 device token 对应设备上报的 ID，并在每次列表/prompt 时检查 `(deviceId, installationId, localRevision)`。

| 场景 | 行为 |
|---|---|
| 同 serverInstanceId + expertId | 复用 installationId 和 localName，进入已安装/更新 |
| 新来源且名字未占用 | 使用上游安全名 |
| 同名不同来源 | 不覆盖；Owner 选 cancel 或 keep_both |
| keep_both | `<base>-<sourceHash8>`，超长截断，冲突时有界追加序号 |
| 并发占名 | 统一 `ExpertNamespace` 串行检查并持久预留，重启仍用原名 |

本机 `expert.creation.save` 也必须接入同一 namespace，防止本机新建与安装副本跨根撞名。localName 在本机原创、活动安装和预留记录中唯一。

### 11.4 ready 的三轴模型

- **Operation**：downloading / verifying / downloaded_not_installed / installing / validating / succeeded / failed。
- **Installation**：ready / unavailable / revoked / uninstalled。
- **治理与更新**：delistedScope、updateAvailable、ownershipStatus、bindingStatus、lastGovernanceSyncAt。

`updateAvailable=true` 不与 ready 互斥。更新期间 Operation 在途，当前 Installation 仍 ready 指向旧版。

ready 必要条件：

1. releaseDigest、版本目录、`.complete`、roleSha256 和映射一致。
2. localName 无冲突，provider 注册仍 active，pre-step 守卫可用。
3. Provider.invalidate 后，`skills.get` 返回精确 skillName、provider、`modelInvocable=false/userInvocable=true` 和匹配 roleSha256。
4. 无已知撤回，绑定有效。
5. 对具体 Session 召唤时，再用真实 agent scope/cwd/host 检查，防止 preset 层同名遮蔽；全局 ready 不代表所有 scope 必然可调用。

### 11.5 Provider 与守卫

- Provider 名继续为 `dsh-connect-generated-experts`，候选不带 resourceBase，避免泄露本机路径。
- `list/get` 使用统一 catalog，只暴露当前 active 指针；恢复失败返回 incomplete。
- `get` 额外检查当前指针、精确 revision、绑定和撤回，不满足返回 undefined。
- `agent/pre-step` 保持 prepend + 先 next，核验真实 scope/cwd、provider、当前指针和注入存在。
- 注入消息除 `source.kind/name` 外，还要校验 `<skill_instructions>` 内 roleSha256，防止伪造空壳注入。
- 预检不再只做全局 `registry.get`，而是传入目标 Session 的 scope/cwd。
- 插件完全缺席时 Host 仍可能把 slash 当普通文本，本方案不宣称消除该上游残余风险。

## 12. 召唤证据派生

### 12.1 已核对的 Host 事实

本次已只读检查 DSH `0.4.0-rc.1`：

- `skills.registerProvider/list/snapshot/get` 存在，get/list 支持 scope/cwd。
- `agent/pre-step` 是 waterfall，可 enter/reject。
- `sessionController.prompt` 把 requestId 写入 `source.rpcId`；Host 的 `hasPromptRequest` 也从 `agent/inbox/spliced` 和 `user/message` 恢复请求。
- turn 开始时先写 `turn/start`；pre-step reject 会写 `turn/end{kind:'blocked'}`，不进入 step。
- enter 后先写 `step/start`，再把 decision.messages 逐项写为 `user/message`，其中包含 `source.kind='skill-invocation'` 的注入消息。
- 无 resourceBase 时，注入文本包含 `Resources for this skill are managed by provider "dsh-connect-generated-experts".`。

### 12.2 证据算法

1. **准入锚点**：优先用 requestId 匹配 `agent/inbox/spliced.inserted[].source.rpcId`；缺失时回退精确 token 的 user/message。多个排队请求不能共用最新 turnEndSeq。
2. **Turn 归属**：按持久 seq 匹配 `turn/start(T)` 与 `turn/end(T)`；页首/页尾缺括号时有界补页，无法补齐为 unknown。
3. **注入证明**：同一 turn/step 内存在 source.kind=`skill-invocation`、source.name=精确 localSkillName、form=instructions 的 user/message；当前布局再核对 provider 行。
4. **正文证明**：提取 `<skill_instructions>` 正文，与发送时保存的 roleSha256 比较。发送时索引只保存 hash/ID/坐标，不保存会话正文。
5. **执行结果**：匹配同一 turn 的 `turn/end`。只有 reason.kind=`completed` 才计执行完成；blocked=拒绝，error/aborted/max-tokens=未成功，interrupted/forked=unknown。
6. **有效召唤**：精确准入 + provider/role 注入 verified + 对应 completed。缺注入、缺页或只有 slash + completed 均不得计成功。

| 持久证据 | 结果 |
|---|---|
| accepted，只有准入 splice | accepted/pending，不算成功 |
| 精确注入 + completed | effectiveSummon=true |
| 精确注入 + error/aborted/max-tokens | 注入发生但执行未成功 |
| blocked，无 step/start/注入 | rejected；具体插件原因只有内存观测可补充 |
| slash + completed，但无正确注入 | unknown/失败，绝不算有效召唤 |
| interrupted/forked 或缺页 | unknown |

`MobileMessage.expert.status` 继续只表示历史展示修订状态，不能复用来表达执行成败。召唤证据可在现有 transcript 扫描中旁路聚合，或提供独立只读查询，不回写 Session Log。

## 13. 安全、配额与可用性

### 13.1 鉴权顺序

1. 认证（401）。
2. 来源 IP 粗限流（429）。
3. 路径/body 严格校验（400/413）。
4. 用户/设备级限流与配额（429/409）。
5. 资源 ACL；私有不可见与不存在统一 404。
6. 撤回、下架和兼容性检查（409）。
7. 执行并返回 `no-store` / `nosniff`。

条件 GET/ETag 也必须在完整授权后执行，不能用 304 绕过撤权。

### 13.2 Owner 不变量

P1 接受 `owner_user_id` 的前提是：

- 只能由个人配对码流程写入，Connector 不得自报。
- deviceId 生命周期内归属不可原地改变；换主必须新配对新 deviceId，或先引入 bindingRevision 和清理协议。
- 每次发布、下载、安装上报和私有 prompt 都重新检查 device 非 revoked/waiting 和 user active。
- owner 为空时仅允许本机使用；私有发布、下载和远程 owner-only 召唤全部关闭。
- 本地 `bindings/device-owner.json` 只来自 Server Owner 查询，损坏或 Server 变更时先冻结私有副本再清理。

### 13.3 配额和限流

- 发布/审核写操作、包下载、公开内容读取使用 PG 原子桶，不能仅依赖进程内 Map。
- 配额至少覆盖每用户谱系/版本数、公开待审数、密文总字节和操作并发；父谱系锁和 quota 行锁防止并发超卖。
- PNG 解码和扫描有独立并发上限与 deadline；包 body 限制在读取阶段执行。
- PNG 解码、重编码和重 CPU 扫描放入有界 `spawn_blocking` 工作区，不阻塞 Tokio worker，也不在 PG 事务内执行。
- 私有 ID、不存在和撤回对外采用一致的防枚举语义；公开目录不返回安装者名单。
- 发布的密文 release 不做自动删除；GC 只处理过期操作、限流桶和本地无引用暂存，永久删除另立流程。

### 13.4 部署边界

P1/P2 维持当前单全功能 Server：

- 新专家 API 不经 `DurableCommandService`，避免封闭 method、单写者恢复和 WSS transport 耦合。
- 但专家 prompt 仍复用现有 durable prompt 和单写者 gate。
- 当前 Server 启动会 reset presence、恢复 durable 非终态和附件抓取，直接多开会互相破坏状态。

未来需要水平扩展时，必须拆成：

- `gateway`：仅专家 HTTPS、PG、密文和无状态限流，可多副本；不运行现有启动恢复钩子。
- `writer`：唯一 Connector WSS/prompt/durable 写者，保留同一 prompt gate。
- 需要与 socket 写线性化的撤回由 writer 通过 PG 持久任务队列执行；不能用进程内 RwLock 跨进程保证。

这不是首版交付项，不能宣称当前二进制可直接多实例部署。

## 14. 配置、观测与备份

### 14.1 其他 TOML 项

```toml
expert_hub_gc_interval_seconds = 3600
expert_hub_operation_lease_seconds = 120
expert_hub_public_search_limit = 50
expert_hub_review_allow_owner_self_review = false
```

所有新键严格类型、未知字段拒绝；secret 只通过 keyring 文件读取。`expert_hub_mode=off` 默认关闭，public 必须显式开启。

### 14.2 观测

只记录状态、ID、错误码、耗时和计数：

- publish success/failure、扫描命中、审核时长与决定。
- package download auth deny/digest error/decrypt error。
- install ready/failed、projection stale、撤回同步时间和失败。
- invocation accepted/injected/completed/unknown。
- PG 密文表大小、操作租约积压、rate bucket 和配额拒绝。
- 列表、目录、precheck 和 prompt fence 查询显式选择少量元数据列，禁止 `SELECT *` / `r.*` 触发 BYTEA TOAST 读放大。

日志使用 MatchedPath 模板，不记录 query/header/body、私有名称、角色正文、密钥、下载 URL 全文或原始错误链。`http_request_id` 与业务 requestId 继续分离。

### 14.3 备份与恢复

- PG 备份同时包含 release、密文、操作结果和审核/撤回事实。
- keyring 独立备份、独立权限；恢复演练分别验证“完整恢复可用”和“无 keyring 不可读”。
- 密文 release 不做普通自动 GC；停止分享不等于物理删除。
- 合规删除需另立 crypto-shredding 与备份到期流程，在备份确认到期前不得宣称彻底抹除。

## 15. 旧版移除、迁移与回滚

### 15.1 硬切换范围

按用户最新决策，旧版专家不考虑兼容，实施时直接移除：

- 旧 `experts` / `expert_releases` 表及历史 Admin 只读 submissions 接口。
- 旧 `expert.schema.json`、旧 `ExpertRelease/ExpertManifest/ExpertRef` DTO、旧发布/审核/专用发送和旧幂等回放分支。
- 当前将被替换的 `expert.generated.list`、`session.generated-expert.prompt`、旧 Mobile generated-experts DTO 和 `{name,revision}` 引用。
- 旧 OpenAPI/AsyncAPI/schema、测试 golden、Admin/Mobile/Connector 相关调用方一并删除，新增 `ExpertHub*` 契约，不做双协议并存。

**只保留 DSH Session Log 原始事件作为历史事实，不改写或删除会话内容；旧专家业务表和旧业务逻辑不保留。**

### 15.2 数据 migration

- 新 migration 新增 `expert_hub_*`，并显式 `DROP TABLE IF EXISTS expert_releases` 与 `DROP TABLE IF EXISTS experts`；更新 `verify_ready`、schema fingerprint、参考 fixture 和相关测试。
- 同一 migration 先删除 `durable_command_states` 中 method 为 `session.generated-expert.prompt` / `session.expert.prompt` 的行，再删除 `idempotency_records` 中对应旧专家行；不做旧请求回放。这样不会让旧非终态或终态 method 在新枚举解析时阻断启动，也符合“旧版业务数据直接移除”。顺序为 sidecar 状态 → 幂等记录 → 旧专家表。
- `postgres.rs` 新增 `EXPERT_HUB_VERSION` 并注册到显式 `Migrator` vec；`verify_ready` 校验三个 ledger version，要求 `to_regclass('public.experts') IS NULL`、`to_regclass('public.expert_releases') IS NULL`，且全部 `expert_hub_*` 核心表存在。`run_migrations=false` 的既有库未完成升级时必须拒绝启动。
- `durable_state.rs::list_non_terminal` 额外只查询当前支持的 method 集合，作为未知历史/未来行不阻断启动的防御；不得因此跳过本 migration 应删除的旧专家行。
- `postgres_migration.rs` 同步更新 `assert_current_schema` 表清单、`assert_migration_ledger`、`schema_fingerprint` 排除列表；baseline 保留表与 `expert_hub_*` 分别计算 fingerprint，不能再把旧 fixture 中的 experts/expert_releases 当作应有表。
- 这是有意的旧业务数据删除设计，实施前仍需按发布流程备份并核对目标表，但不提供旧应用回读或兼容视图。
- 当前本机可用角色要进入新体系时，由 Owner 逐项确认并按新包格式重新发布，不把旧表 ID/版本映射过来。
- 不修改历史 Session Log，不将旧表审计记录迁移到新专家库。

### 15.3 回滚

- `expert_hub_mode=off` 停止 Server 发布、下载、审核及 Mobile 新召唤；桌面本机已安装副本按本地治理状态继续使用，旧版专家不因此恢复。
- 不支持恢复旧版专家实现或旧接口；旧表删除后也不提供应用层回滚兼容。
- 新 `expert_hub_*` 表可保留关闭，不随功能开关删除；回滚只针对新功能，不复活旧专家。

## 16. 测试与发布门

### 16.1 单元与契约

- 包 golden：原始 name 与改名后的 revision、roleSha256、releaseDigest、跨语言 trim/JSON fixtures。
- 扫描：秘密、路径、零宽/bidi、误报与公开/私有不同决策。
- 加密：AEAD 测试向量、AAD 防换位、key rotation、错误 tag/nonce/key。
- 状态机：发布、审核、下架/撤回、安装三轴和 latest 只前进。
- 证据：多轮排队、缺注入、错误 provider、错误正文、blocked、interrupted、跨页和 fork。

### 16.2 PostgreSQL 18 集成

- fresh 与既有 baseline 升级，新表正确创建、旧专家表按新决策删除，重复迁移和 readiness 正确。
- 预置旧 generated/legacy method 的 started/submitted durable 行和终态 idempotency 行，执行 migration + verify_ready + 启动恢复后可正常启动；新 `session.expert-installation.prompt` 正常执行，queue.list 正确还原 requestId。
- 同 requestId 并发、同版本不同 digest、租约过期接管、提交后响应丢失。
- approve/reject、approve/revoke、delist/commit 的并发矩阵。
- 私有 ACL、防枚举、quota/rate 原子性、安装投影 stale 和撤回 union。
- 数据库导出和备份样本不含私有测试标记。
- 在独立 PG18 上运行 `make check-server-rs`，必须时设置 `DSH_CONNECT_REQUIRE_PG=1`。

### 16.3 Connector 与跨组件

- localName 冲突、更新全程旧版可用、各阶段崩溃恢复、损坏 governance 失败关闭。
- 普通 queue/steer prompt 裸 token 均在 Host 调用前失败。
- `asset.local.list` 本机 RPC 返回未知端点，客户端 bundle 不含本机资源盘点入口/文案，专家创建、精确召唤校验和普通会话不受影响。
- Server 列表过滤不泄露名称和私有不可用计数；无安装投影的旧调用直接 `method_not_supported`，不进入新 prompt。
- 私有/公开/Owner/共享用户 prompt 白名单、fence 内撤回和 revision 竞态。
- `in_review` 公开候选对 Owner 与非 Owner 的列表/prompt 均拒绝；伪造 `origin=official/public`、错误 releaseDigest 或错误 private owner 不得写入安装投影。
- Mobile 列表覆盖多头像、长描述和超 48 KiB 场景：必须分页或返回可重试错误帧，不得挂起 RPC；头像 dataUrl 不得进入列表。
- 并发撤回与 fence：revoke 已提交后的新 prompt 在准入即拒；fence 先取得读锁时 revoke 必须等待 socket 写完成，revoke 先取得写锁并提交时 fence 必须拒绝且 Connector 收不到 WSS command。
- 两设备发布→下载→安装→召唤→更新→卸载，以及审核、下架和撤回 E2E；执行 `make test-e2e`。

### 16.4 真实 Host / 真机门

P0 先在隔离 DSH `0.4.0-rc.1` 与最低支持版本验证：

1. 安装后 Provider 热刷新、精确 scope/cwd 解析和 roleSha256。
2. `agent/inbox/spliced` 的 rpcId、`skill-invocation` 持久注入和对应 turn/end 的实际形状。
3. 指针切换前后 SIGKILL、重启恢复、更新/卸载和撤回不复活。
4. 插件半加载与完全缺席的实际残余行为，不作绝对失败关闭声明。

P1/P2 上线前完成双真实 DSH 的私有与公开闭环、Mobile 双端相应真机验收，以及官方示例的隔离试跑。Host 仿真、静态检查和文档审查不能替代这些门槛。

## 17. 实施切片

| 切片 | 内容 | 出口 |
|---|---|---|
| **T0 契约与 spike** | 包 golden、PG BYTEA 决策、keyring、owner 不变量、真实 Host 注入/证据 spike | 冻结 manifest v1、错误码、证据算法和兼容矩阵 |
| **T1 安全前置与旧版移除** | 普通 prompt 裸 token 双端封堵、安装投影模型、旧接口/表/DTO/回放删除、`asset.local.list` 与本机资源盘点 UI/模块/测试删除、`installationId+localRevision` 新召唤契约 | 共享用户无法绕过列表调用私有专家，旧专家与本地资产盘点路径均不存在，且无双协议兼容分支 |
| **T2 私有垂直切片** | migration、发布 operation、加密包、私有库/下载、安装存储、双 revision、更新/卸载、投影和撤回 | 同用户双 DSH 完成私有发布→安装→真实召唤，故障矩阵通过 |
| **T3 公开共享** | 公开谱系、审核、官方发布、Admin、Mobile 目录、强审计、配额/举报 | 另一用户完成公开发现→安装→真实召唤，审核/撤回矩阵通过 |
| **T4 演进** | 对象存储容量迁移、跨 Server 签名、gateway/writer、远程安装请求 | 由实测容量和新需求单独评审，不阻塞首版 |

每个切片按实际影响同步 protocol、OpenAPI/AsyncAPI/schema、Server、Connector、双端客户端、Admin、E2E 和 README，不把单端类型变更当成契约完成。

## 18. 评审前必须确认的事项

1. **owner_user_id 是否满足私有资产信任根**：本设计接受“个人配对 + 桌面 Owner 确认 + 不可变 device 归属”作为 P1 前提；若安全评审要求双向资产认领，需先增加 bindingRevision，不能静默替换。
2. **PG BYTEA 容量基线**：上线前测量包量、备份恢复时长和下载延迟；超出既定 SLO 时再迁对象存储，不预设无限容量。
3. **keyring 运维**：密钥如何签发、备份、轮换、恢复和分权需在部署评审冻结，不能只写算法。
4. **Mobile 缓存边界**：缓存只含展示/召唤投影，不是安装事实，不保存安装包或私有角色正文；发送前仍需 Server、Connector 和 Host 在线复核。
5. **真实 Host 证据**：本设计已从当前安装包源码核对事件结构，但仍需最低支持版本和当前版本的真实运行确认。
6. **公开审核运营**：staff capability、官方试跑证据、举报处置和自审例外需在 P2 前冻结。

若以上任一基础项被更改，必须同步修订本 RFC 的数据模型、协议与故障矩阵，不能只改实现代码。

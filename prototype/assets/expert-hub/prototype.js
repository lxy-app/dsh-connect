"use strict";

const AVATAR_ROOT = "./assets/expert-hub/";
const image = (name) => `${AVATAR_ROOT}${name}`;
const clone = (value) => JSON.parse(JSON.stringify(value));
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[char]));
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const semver = (version) => version.split(".").map((part) => Number(part));
const compareVersions = (a, b) => {
  const left = semver(a), right = semver(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
  }
  return 0;
};
const nextVersion = (version, part = "minor") => {
  const values = semver(version);
  if (part === "major") return `${values[0] + 1}.0.0`;
  if (part === "patch") return `${values[0]}.${values[1]}.${values[2] + 1}`;
  return `${values[0]}.${values[1] + 1}.0`;
};
const uid = (prefix) => `${prefix}_${Date.now().toString(36)}`;

const baseReleases = {
  "rel-product-210": {
    releaseId: "rel-product-210", expertId: "product", name: "产品经理", role: "需求分析 · 产品评审", avatar: "product-female.png",
    version: "2.1.0", visibility: "public", publisherKind: "official", publisher: "DSH 官方", status: "public_published",
    desc: "把模糊诉求转化为清晰方案、流程与可验证的验收标准。", category: "产品", scenarios: ["需求澄清", "产品方案", "验收口径"], license: "CC-BY-4.0",
    roleText: "先确认目标、用户、场景和约束；给出结论、选项与取舍；不虚构用户数据，不替业务方做最终决策。",
    example: "请评审这项专家分发需求，输出核心用户旅程和验收标准。", revision: "a91f42c8d7e2"
  },
  "rel-architecture-140": {
    releaseId: "rel-architecture-140", expertId: "architecture", name: "软件架构师", role: "架构设计 · 技术取舍", avatar: "architecture-male.png",
    version: "1.4.0", visibility: "public", publisherKind: "community", publisher: "chen.dev", status: "public_published",
    desc: "将业务目标转化为模块、数据、接口与可验证的技术架构。", category: "工程", scenarios: ["架构评审", "数据一致性", "故障恢复"], license: "CC-BY-4.0",
    roleText: "区分事实、假设与建议；优先满足要求的最简单方案；明确一致性、安全、故障恢复和验证方式。",
    example: "请评审专家跨端安装的数据一致性与崩溃恢复设计。", revision: "b82e19f60c4a"
  },
  "rel-architecture-130": {
    releaseId: "rel-architecture-130", expertId: "architecture", name: "软件架构师", role: "架构设计 · 技术取舍", avatar: "architecture-male.png",
    version: "1.3.0", visibility: "public", publisherKind: "community", publisher: "chen.dev", status: "public_published",
    desc: "将业务目标转化为模块、数据、接口与可验证的技术架构。", category: "工程", scenarios: ["架构评审", "数据一致性"], license: "CC-BY-4.0",
    roleText: "区分事实、假设与建议；优先简单可靠的模块边界；明确数据、接口和验证方式。",
    example: "请评审专家跨端安装的数据一致性。", revision: "a71c28b40d3e"
  },
  "rel-data-120": {
    releaseId: "rel-data-120", expertId: "data", name: "数据分析师", role: "指标口径 · 数据分析", avatar: "data-female.png",
    version: "1.2.0", visibility: "public", publisherKind: "official", publisher: "DSH 官方", status: "public_published",
    desc: "核对指标定义、分析路径与结论边界，避免把相关性当因果。", category: "数据", scenarios: ["指标拆解", "趋势分析", "数据质量"], license: "CC-BY-4.0",
    roleText: "先确认指标口径、时间范围和数据来源；区分观察、推断与建议；缺少数据时明确说明。",
    example: "请设计专家安装与召唤漏斗，指出每个指标的证据要求。", revision: "c31d80a64f9b"
  },
  "rel-quality-100": {
    releaseId: "rel-quality-100", expertId: "quality", name: "质量评审官", role: "测试设计 · 风险审查", avatar: "quality-male.png",
    version: "1.0.0", visibility: "public", publisherKind: "community", publisher: "quality.lab", status: "public_published",
    desc: "从主路径、异常、并发和权限边界构建可判定的测试矩阵。", category: "质量", scenarios: ["验收测试", "故障注入", "权限测试"], license: "MIT",
    roleText: "优先识别高风险路径；为每个场景给出前置条件、操作、预期结果和证据，不用测试数量替代质量。",
    example: "请为公开专家审核与撤回设计并发测试矩阵。", revision: "d55a03e91c2f"
  },
  "rel-research-090": {
    releaseId: "rel-research-090", expertId: "research", name: "用户研究助手", role: "场景研究 · 需求洞察", avatar: "research-female.png",
    version: "0.9.0", visibility: "public", publisherKind: "community", publisher: "researcher", status: "delisted",
    desc: "从真实场景中提炼用户问题，区分事实、假设与验证任务。", category: "研究", scenarios: ["用户场景", "问题定义", "研究计划"], license: "CC-BY-4.0",
    roleText: "不虚构用户反馈或市场数据；明确研究假设、证据缺口和下一步验证方法。",
    example: "请分析首次跨端安装专家的用户阻碍与验证计划。", revision: "e64b20c17a8d"
  },
  "rel-security-100": {
    releaseId: "rel-security-100", expertId: "security", name: "安全审查专家", role: "安全审查 · 撤回治理", avatar: "security-male.png",
    version: "1.0.0", visibility: "public", publisherKind: "official", publisher: "DSH 官方", status: "public_published",
    desc: "审查资产归属、权限边界、秘密泄露与公开内容治理。", category: "安全", scenarios: ["安全审查", "权限矩阵", "内容治理"], license: "CC-BY-4.0",
    roleText: "默认拒绝；先验证身份与权限，再处理内容；完整性不等于可信；所有失败给出明确原因。",
    example: "请审查公开专家包的权限与秘密扫描规则。", revision: "f90a31d52b7c"
  },
  "rel-private-pm-100": {
    releaseId: "rel-private-pm-100", expertId: "private-pm", localSourceId: "local-pm", name: "需求分析助手", role: "本机创建 · 产品分析", avatar: "product-female.png",
    version: "1.0.0", visibility: "private", publisherKind: "user", publisher: "owner.demo", status: "private_published",
    desc: "用于需求澄清、方案设计和验收标准梳理，不包含任何外部能力。", category: "产品", scenarios: ["需求分析", "验收设计"], license: "私有保留",
    roleText: "先确认目标用户和业务目标，输出核心场景、方案选项与可判定验收标准。",
    example: "请把这项需求整理成核心场景与验收标准。", revision: "local_a91f42"
  }
};

const baseGovernance = {
  product: { status: "listed", installations: 128 },
  architecture: { status: "listed", installations: 86 },
  data: { status: "listed", installations: 64 },
  quality: { status: "listed", installations: 21 },
  research: { status: "delisted", installations: 9 },
  security: { status: "listed", installations: 42 },
  "private-pm": { status: "listed", installations: 1 }
};
const baseInstallations = {
  "ins_arch_mac": { installationId: "ins_arch_mac", expertId: "architecture", releaseId: "rel-architecture-130", deviceId: "macbook", localName: "software-architect", localRevision: "local_b82e19", origin: "public", state: "ready" },
  "ins_data_mac": { installationId: "ins_data_mac", expertId: "data", releaseId: "rel-data-120", deviceId: "macbook", localName: "data-analyst", localRevision: "local_c31d80", origin: "official", state: "ready" }
};
const baseReviews = [
  { id: "review-pm", releaseId: "cand-community-pm-220", expertId: "community-product", name: "产品经理", version: "2.2.0", publisher: "lin.pm", kind: "community", status: "in_review", scan: "2 项提示", summary: "补充不适用场景与输出边界", roleText: "先确认用户目标与业务边界，输出结论和验收标准；不得虚构研究数据。", officialTrial: "", avatar: "product-female.png", desc: "把模糊诉求转化为清晰方案、流程与可验证的验收标准。", category: "产品", scenarios: ["需求澄清", "产品方案"], license: "CC-BY-4.0", example: "请评审这项需求并给出验收标准。", revision: "c22f91a", rules: ["role.example.external_link", "role.guardrail.clarify"] },
  { id: "review-security", releaseId: "cand-security-110", expertId: "security", name: "安全审查专家", version: "1.1.0", publisher: "publisher.owner", kind: "official", status: "in_review", scan: "全部通过", summary: "官方安全审查模板", roleText: "默认拒绝；先验证身份与权限；完整性不等于可信；失败必须说明原因。", officialTrial: "隔离 DSH 0.4：3/3 示例通过人工评审", avatar: "security-male.png", desc: "审查资产归属、权限边界与内容安全。", category: "安全", scenarios: ["安全审查", "撤回治理"], license: "CC-BY-4.0", example: "请审查此公开专家包。", revision: "s11a52b", rules: [] },
  { id: "review-data", releaseId: "cand-community-data-130", expertId: "community-data", name: "数据分析师", version: "1.3.0", publisher: "data.liu", kind: "community", status: "in_review", scan: "1 项路径提示", summary: "新增数据质量检查清单", roleText: "先确认指标口径、时间范围和数据来源；区分观察与推断；不编造数据来源。", officialTrial: "", avatar: "data-female.png", desc: "核对指标定义、分析路径与结论边界。", category: "数据", scenarios: ["指标拆解", "数据质量"], license: "CC-BY-4.0", example: "请分析这份指标口径。", revision: "d13c48a", rules: ["role.path.absolute"] }
];
const baseAudit = [
  { time: "17:12:08", actor: "reviewer.chen", action: "expert.review.content.read", target: "cand-security-110", requestId: "req_a81f", reason: "公开候选审核" },
  { time: "17:08:42", actor: "reviewer.chen", action: "expert.review.approve", target: "rel-product-210", requestId: "req_90c2", reason: "质量清单通过" },
  { time: "16:55:19", actor: "lin.pm", action: "expert.review.submit", target: "cand-community-pm-220", requestId: "req_72be", reason: "提交公开审核" }
];
const localExperts = {
  "local-pm": { id: "local-pm", name: "需求分析助手", role: "本机创建 · 产品分析", avatar: "product-female.png", desc: "用于需求澄清、方案设计和验收标准梳理，不包含任何外部能力。", category: "产品", scenarios: ["需求分析", "验收设计"], license: "私有保留", roleText: "先确认目标用户和业务目标，输出核心场景、方案选项与可判定验收标准。", example: "请把这项需求整理成核心场景与验收标准。", revision: "local_a91f42", ownership: "confirmed" },
  "local-interview": { id: "local-interview", name: "访谈提纲助手", role: "本机创建 · 用户访谈", avatar: "research-female.png", desc: "整理访谈目标、问题顺序和追问方式，归属待确认。", category: "研究", scenarios: ["用户访谈", "问题提纲"], license: "私有保留", roleText: "先确认访谈目标和对象，再生成开放问题与追问，不虚构用户结论。", example: "请为首次使用专家中心的用户设计访谈提纲。", revision: "local_e64b20", ownership: "unconfirmed" }
};

function freshState() {
  return {
    view: "desktop", theme: "dark", viewThemes: { desktop: "dark", mobile: "dark", admin: "light" }, scenario: "normal", currentDevice: "macbook",
    serverReachable: true, remoteDeviceOnline: true, revisionChanged: false, conflict: false, scanError: false, demoRevokedReleaseId: null,
    desktopPage: "discover", mobilePage: "chat", adminPage: "reviews",
    releases: clone(baseReleases), governance: clone(baseGovernance), installations: clone(baseInstallations), reviews: clone(baseReviews),
    publications: ["rel-private-pm-100"],
    desktopSelected: null, mobileSelected: null, desktopSelectedRevision: null, mobileSelectedRevision: null, desktopDraft: "", mobileDraft: "",
    desktopMessages: [{ who: "assistant", text: "可以从专家中心选择一位专家，或先告诉我你的需求。" }],
    mobileMessages: [{ who: "assistant", text: "当前会话运行在远程 DSH。你可以直接提问，也可以选择一位远程专家。" }],
    localExperts: clone(localExperts),
    publish: null, install: null, officialDraft: null,
    reports: [
      { id: "report-1", expertId: "research", releaseId: "rel-research-090", reason: "示例中包含误导性外链", level: "待复核" },
      { id: "report-2", expertId: "quality", releaseId: "rel-quality-100", reason: "希望下架版本 1.0.0", level: "版本治理" }
    ],
    audit: clone(baseAudit), reportCounter: 2,
    catalogFilter: { q: "", source: "all", status: "all" }, mobileExpertQuery: "", pickerQuery: "",
    mobileCacheTime: "17:20", mobileRevisionChanged: false,
    lastFocus: null, auditCounter: 100
  };
}
let state = freshState();
let toastTimer;

const avatar = (meta, size = "") => `<img class="expert-avatar ${size}" src="${image(meta.avatar)}" alt="" aria-hidden="true">`;
const tag = (text, kind = "") => `<span class="tag ${kind}">${esc(text)}</span>`;
const statusTag = (status) => ({
  ready: '<span class="tag good"><span class="dot"></span>可召唤</span>',
  update_available: '<span class="tag violet">有新版 · 当前可召唤</span>',
  not_installed: '<span class="tag">未安装</span>',
  private_published: '<span class="tag good">私有已发布</span>',
  public_published: '<span class="tag good">公开中</span>',
  in_review: '<span class="tag warn">审核中</span>',
  rejected: '<span class="tag bad">已驳回</span>',
  delisted: '<span class="tag warn">已下架</span>',
  revoked: '<span class="tag bad">已安全撤回</span>',
  dismissed: '<span class="tag">已忽略</span>',
  cached: '<span class="tag">缓存投影</span>'
}[status] || tag(status));
const sourceTag = (release) => release.publisherKind === "official" ? '<span class="tag violet">✓ 平台官方</span>' : release.visibility === "private" ? '<span class="tag">私有</span>' : '<span class="tag blue">社区公开</span>';
const release = (releaseId) => state.releases[releaseId];
const governance = (expertId) => state.governance[expertId] || { status: "listed", installations: 0 };
const installations = (deviceId = state.currentDevice) => Object.values(state.installations).filter((item) => item.deviceId === deviceId);
const installationFor = (expertId, deviceId = state.currentDevice) => installations(deviceId).find((item) => item.expertId === expertId);
const releaseFor = (expertOrReleaseId) => release(expertOrReleaseId) || Object.values(state.releases).find((item) => item.expertId === expertOrReleaseId && item.status !== "in_review" && item.status !== "rejected");
const metaFor = (expertId) => {
  const latest = Object.values(state.releases).filter((item) => item.expertId === expertId && item.status !== "in_review" && item.status !== "rejected").sort((a, b) => compareVersions(b.version, a.version))[0];
  if (latest) return latest;
  const review = state.reviews.find((item) => item.expertId === expertId);
  if (review) return review;
  return Object.values(state.localExperts).find((item) => item.id === expertId) || Object.values(state.releases).find((item) => item.expertId === expertId);
};
const isRevoked = (releaseId) => {
  const item = release(releaseId);
  if (!item) return false;
  return item.revoked === true || governance(item.expertId).status === "revoked" || state.demoRevokedReleaseId === releaseId;
};
const isDelisted = (releaseId) => {
  const item = release(releaseId);
  if (!item) return false;
  return item.status === "delisted" || governance(item.expertId).status === "delisted";
};
const latestPublicRelease = (expertId) => Object.values(state.releases).filter((item) => item.expertId === expertId && item.visibility === "public" && item.status === "public_published" && !isRevoked(item.releaseId)).sort((a, b) => compareVersions(b.version, a.version))[0];
const publicCatalogReleases = () => {
  const latest = new Map();
  for (const item of Object.values(state.releases)) {
    if (item.visibility !== "public" || item.status !== "public_published" || isRevoked(item.releaseId) || isDelisted(item.releaseId)) continue;
    const current = latest.get(item.expertId);
    if (!current || compareVersions(item.version, current.version) > 0) latest.set(item.expertId, item);
  }
  return [...latest.values()];
};
const canInstall = (releaseId) => {
  const item = release(releaseId);
  if (!item) return { ok: false, reason: "发布版本不存在" };
  if (!state.serverReachable) return { ok: false, reason: "Server 离线，无法完成下载或治理复核" };
  if (isRevoked(releaseId)) return { ok: false, reason: "该版本已安全撤回" };
  if (isDelisted(releaseId)) return { ok: false, reason: "该专家或版本已下架，停止新安装与更新" };
  const valid = item.visibility === "private" ? item.status === "private_published" : item.status === "public_published";
  if (!valid) return { ok: false, reason: item.status === "in_review" ? "公开候选仍在审核，不能安装" : "当前发布状态不可安装" };
  return { ok: true };
};
const canSummon = (installationId, mobile = false) => {
  const item = state.installations[installationId];
  if (!item || item.state !== "ready") return { ok: false, reason: "专家未安装或当前不可用" };
  if (isRevoked(item.releaseId)) return { ok: false, reason: "该版本已安全撤回，不能发起新召唤" };
  if (mobile && !state.remoteDeviceOnline) return { ok: false, reason: "远程 DSH 离线，缓存不能用于发送" };
  return { ok: true };
};
const latestUpdate = (installation) => Object.values(state.releases).filter((item) => item.expertId === installation.expertId && (item.status === "public_published" || item.status === "private_published") && !isRevoked(item.releaseId) && !isDelisted(item.releaseId)).sort((a, b) => compareVersions(b.version, a.version))[0];
const currentInstallationRevision = (installation) => installation.remoteRevision || installation.localRevision;
const displayStatus = (expertId) => {
  const installed = installationFor(expertId);
  if (installed && isRevoked(installed.releaseId)) return "revoked";
  if (installed) {
    const update = latestUpdate(installed);
    return update && compareVersions(update.version, release(installed.releaseId).version) > 0 ? "update_available" : "ready";
  }
  return "not_installed";
};
const navButton = (page, target, icon, label, active, count = "") => `<button type="button" class="nav-item ${active === target ? "active" : ""}" data-nav="${page}" data-target="${target}" ${active === target ? 'aria-current="page"' : ""}><span class="nav-icon" aria-hidden="true">${icon}</span><span class="label">${esc(label)}</span>${count ? `<span class="count">${esc(count)}</span>` : ""}</button>`;
const pageHead = (title, subtitle, actions = "") => `<div class="page-head"><div><h1>${esc(title)}</h1><p class="page-subtitle">${esc(subtitle)}</p></div><div class="row wrap">${actions}</div></div>`;
const emptyState = (icon, title, copy, action = "") => `<div class="empty"><div class="empty-icon">${icon}</div><h3>${esc(title)}</h3><p>${esc(copy)}</p>${action}</div>`;
const scenarioNotice = () => {
  if (state.view === "mobile" && !state.remoteDeviceOnline) return '<div class="notice warn"><span class="notice-icon">!</span><div>远程 DSH 当前离线。可以查看已缓存目录，但不能刷新、安装或发送召唤；缓存不代表当前可用。</div></div>';
  if (!state.serverReachable) return '<div class="notice warn"><span class="notice-icon">!</span><div>Server 当前不可达：不能发布、下载、安装或完成在线治理复核；本机已安装且未撤回的专家仍可本机使用，撤回同步可能滞后。</div></div>';
  if (state.revisionChanged) return '<div class="notice warn"><span class="notice-icon">!</span><div>远程专家已有新修订。旧缓存仍可用于展示，发送前必须刷新并重新选择。<button class="btn secondary small" data-action="refresh-revisions">刷新修订</button></div></div>';
  if (state.demoRevokedReleaseId) return `<div class="notice bad"><span class="notice-icon">!</span><div>${esc(release(state.demoRevokedReleaseId).name)} 当前版本已被平台安全撤回。仅该版本禁止新安装与新召唤，其他专家和普通消息不受影响。</div></div>`;
  return "";
};
const expertCard = (item) => {
  const status = displayStatus(item.expertId);
  const installed = installationFor(item.expertId);
  const installCheck = canInstall(item.releaseId);
  const update = installed ? latestUpdate(installed) : null;
  const delisted = isDelisted(item.releaseId);
  return `<article class="card expert-card">
    <div class="expert-top">${avatar(item)}<div class="list-main"><div class="expert-name">${esc(item.name)}</div><div class="expert-role">${esc(item.role)}</div></div>${statusTag(status)}</div>
    <p class="expert-desc">${esc(item.desc)}</p>
    <div class="badges">${sourceTag(item)}${tag(`v${item.version}`)}${tag(item.category)}${delisted && installed ? '<span class="tag warn">已下架 · 已装可用</span>' : ""}</div>
    <div class="row tiny muted"><span>${esc(item.publisher)}</span><span>·</span><span>角色指令包</span></div>
    <div class="expert-actions"><button class="btn secondary small" data-action="expert-detail" data-id="${item.releaseId}">查看详情</button>
      ${installed ? `<button class="btn secondary small" data-action="summon" data-id="${installed.installationId}">召唤</button>` : ""}
      ${!installed && installCheck.ok ? `<button class="btn small" data-action="install" data-id="${item.releaseId}">下载安装</button>` : ""}
      ${!installed && !installCheck.ok && !isRevoked(item.releaseId) ? `<button class="btn secondary small" disabled>${esc(installCheck.reason)}</button>` : ""}
      ${update && compareVersions(update.version, release(installed.releaseId).version) > 0 ? `<button class="btn small" data-action="update" data-id="${installed.installationId}">查看更新</button>` : ""}
      ${isRevoked(item.releaseId) ? '<button class="btn danger-ghost small" disabled>已撤回</button>' : ""}
    </div></article>`;
};

function render() {
  document.documentElement.dataset.theme = state.theme;
  document.documentElement.style.colorScheme = state.theme;
  $$('[data-view]').forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
    button.setAttribute("aria-pressed", String(button.dataset.view === state.view));
  });
  $("#scenario").value = state.scenario;
  const app = $("#app");
  if (state.view === "desktop") app.innerHTML = renderDesktop();
  if (state.view === "mobile") app.innerHTML = renderMobile();
  if (state.view === "admin") app.innerHTML = renderAdmin();
  const log = $(".messages");
  if (log) log.scrollTop = log.scrollHeight;
}
function deviceName(deviceId = state.currentDevice) { return deviceId === "macbook" ? "Liwei MacBook" : "Office Mac Studio"; }
function desktopSidebar() {
  return `<aside class="dsh-native-sidebar"><div class="dsh-native-brand"><span class="dsh-native-logo">◕</span><strong>deepseek <small>HARNESS</small></strong><span class="right">◧</span></div><button class="dsh-new-session">＋　新会话</button>
    <nav class="dsh-native-nav"><button>♧　插件</button><button>▦　插件市场</button><button class="active">▣　DSH Connect</button><button>◷　自动化任务</button><button>⑂　代码评审</button><button>⋯　更多</button></nav>
    <div class="dsh-workspaces"><div class="dsh-workspace-heading"><span>工作区</span><span>⌕　＋</span></div><div class="dsh-workspace-root">⌄　▣　产品设计</div><button class="dsh-session ${state.desktopPage === "chat" ? "active" : ""}" data-nav="desktop" data-target="chat">专家发布与召唤</button><button class="dsh-session">移动端缓存同步</button><div class="dsh-workspace-root">›　▣　dsh-connect</div><div class="dsh-workspace-root">›　▣　mobile-app</div></div>
    <div class="dsh-native-user"><span class="dsh-user-avatar">O</span><span>Owner</span></div></aside>`;
}
function renderDesktop() {
  return `<div class="desktop-shell">${desktopSidebar()}<section class="workspace dsh-connect-workspace"><header class="dsh-connect-titlebar"><span class="dsh-page-icon">▣</span><div><h2>桌面 Connector</h2><p>将此 DSH 桌面安全接入远程控制</p></div><div class="header-meta"><span class="tag ${state.serverReachable ? "good" : "warn"}"><span class="dot"></span>${state.serverReachable ? "Server 已连接" : "Server 离线"}</span><select class="select" id="current-device" aria-label="选择当前 DSH 设备"><option value="macbook" ${state.currentDevice === "macbook" ? "selected" : ""}>Liwei MacBook</option><option value="studio" ${state.currentDevice === "studio" ? "selected" : ""}>Office Mac Studio</option></select><span class="tag">DSH 0.4</span></div></header>
    <nav class="dsh-primary-tabs"><button data-action="connection-tab">连接与授权</button><button class="active">专家</button></nav>
    <div class="dsh-expert-toolbar"><div class="dsh-segmented"><button class="active">专家管理</button></div><div class="dsh-expert-subnav">${navButton("desktop", "discover", "", "发现专家", state.desktopPage)}${navButton("desktop", "installed", "", "已安装", state.desktopPage, String(installations().length))}${navButton("desktop", "local", "", "本机专家", state.desktopPage)}${navButton("desktop", "publications", "", "我的发布", state.desktopPage, String(state.publications.length))}${navButton("desktop", "chat", "", "召唤演示", state.desktopPage)}</div></div>
    <div class="content desktop-content">${desktopContent()}</div></section></div>`;
}
function desktopContent() {
  if (state.desktopPage === "installed") return desktopInstalled();
  if (state.desktopPage === "local") return desktopLocal();
  if (state.desktopPage === "publications") return desktopPublications();
  if (state.desktopPage === "chat") return desktopChat();
  return desktopDiscover();
}
function desktopDiscover() {
  const filter = state.catalogFilter;
  const query = filter.q.trim().toLowerCase();
  const items = publicCatalogReleases()
    .filter((item) => !query || `${item.name} ${item.role} ${item.desc} ${item.expertId} ${item.scenarios.join(" ")}`.toLowerCase().includes(query))
    .filter((item) => filter.source === "all" || (filter.source === "official" ? item.publisherKind === "official" : item.publisherKind === "community"))
    .filter((item) => filter.status === "all" || (filter.status === "not_installed" ? !installationFor(item.expertId) : filter.status === "ready" ? displayStatus(item.expertId) === "ready" : displayStatus(item.expertId) === "update_available"));
  return `${pageHead("发现专家", "浏览已公开的角色指令。安装只发生在当前 DSH，不新增任何工具或数据权限。", '<button class="btn secondary" data-action="refresh-catalog">↻ 刷新目录</button>')}${scenarioNotice()}
    <div class="toolbar"><input id="catalog-query" class="search" aria-label="搜索公开专家" placeholder="搜索名称、职业、expertId 或场景" value="${esc(filter.q)}"><select id="catalog-source" class="select" aria-label="来源筛选"><option value="all">全部来源</option><option value="official" ${filter.source === "official" ? "selected" : ""}>平台官方</option><option value="community" ${filter.source === "community" ? "selected" : ""}>社区公开</option></select><select id="catalog-status" class="select" aria-label="安装状态"><option value="all">全部状态</option><option value="not_installed" ${filter.status === "not_installed" ? "selected" : ""}>未安装</option><option value="ready" ${filter.status === "ready" ? "selected" : ""}>可召唤</option><option value="update_available" ${filter.status === "update_available" ? "selected" : ""}>有新版</option></select><span class="tiny muted">${items.length} 个结果</span>${filter.q || filter.source !== "all" || filter.status !== "all" ? '<button class="btn ghost small" data-action="clear-catalog-filter">清除筛选</button>' : ""}</div>
    ${items.length ? `<div class="card-grid">${items.map(expertCard).join("")}</div>` : emptyState("⌕", "没有匹配的专家", "调整关键词或清除筛选后再试。", '<button class="btn secondary" data-action="clear-catalog-filter">清除筛选</button>')}`;
}
function desktopInstalled() {
  const items = installations();
  const rows = items.map((installation) => {
    const item = release(installation.releaseId);
    const update = latestUpdate(installation);
    const hasUpdate = update && compareVersions(update.version, item.version) > 0;
    return `<div class="list-row">${avatar(item, "small")}<div class="list-main"><div class="list-title">${esc(item.name)}</div><div class="list-meta">当前 v${esc(item.version)} · ${esc(installation.localName)} · ${esc(installation.installationId)}<br>localRevision: ${esc(installation.localRevision)}${hasUpdate ? ` · 可更新至 v${esc(update.version)}` : " · 已是最新"}</div></div>${statusTag(displayStatus(item.expertId))}<div class="list-actions"><button class="btn secondary small" data-action="summon" data-id="${installation.installationId}">召唤</button>${hasUpdate ? `<button class="btn small" data-action="update" data-id="${installation.installationId}">更新</button>` : ""}<button class="btn danger-ghost small" data-action="uninstall" data-id="${installation.installationId}">卸载</button></div></div>`;
  }).join("");
  return `${pageHead("已安装", `安装事实属于 ${deviceName()}。更新可用与可召唤并存，卸载只影响当前设备。`, '<button class="btn secondary" data-nav="desktop" data-target="discover">＋ 安装其他专家</button>')}${scenarioNotice()}
    <div class="split"><div class="card list">${rows || emptyState("▣", "还没有安装专家", "从发现页或我的发布选择角色指令，下载并验证后会出现在这里。", '<button class="btn" data-nav="desktop" data-target="discover">去发现专家</button>')}</div><div class="stack"><div class="card card-pad"><h3 class="card-title">安装状态如何判定</h3><div class="stack small tiny muted"><p>✓ 包摘要与兼容性通过</p><p>✓ 本地映射与版本目录完整</p><p>✓ Provider 与精确正文可解析</p><p>✓ 无已知安全撤回</p></div><div class="divider"></div><p class="tiny muted">下载完成不等于可召唤；ready 也不代表一次模型执行已经成功。</p></div><div class="notice info"><span class="notice-icon">i</span><div>更新采用手动确认。指针切换前，旧版本继续 ready；切换后旧修订不再保证可召唤，历史消息仍保留。</div></div></div></div>`;
}
function desktopLocal() {
  const rows = Object.values(state.localExperts).map((item) => `<div class="list-row">${avatar(item)}<div class="list-main"><div class="list-title">${esc(item.name)}</div><div class="list-meta">${esc(item.role)} · ${esc(item.desc)}<br><span class="mono">revision ${esc(item.revision)}</span></div><div class="badges mt-1">${item.ownership === "confirmed" ? '<span class="tag good">本机可用</span>' : '<span class="tag warn">归属未确认 · 远程隐藏</span>'}<span class="tag">无 Skill/MCP</span></div></div><div class="list-actions"><button class="btn secondary small" data-action="edit-local" data-id="${item.id}">查看 / 编辑</button>${item.ownership === "confirmed" ? `<button class="btn small" data-action="publish" data-id="${item.id}">发布</button>` : `<button class="btn secondary small" data-action="confirm-ownership" data-id="${item.id}">确认归属</button>`}</div></div>`).join("");
  return `${pageHead("专家管理", "AI 创建与本机编辑始终可用，只有明确选择并确认的版本才会上传 Server。", '<button class="btn" data-action="create-local">＋ 创建专家</button>')}<section class="card card-pad dsh-create-panel"><h3 class="card-title">AI 创建单人专家</h3><p class="page-subtitle mb-2">输入专家需求，由所选 DSH 模型生成本机草稿。生成可能消耗 Token；不要输入密钥或敏感信息，未经确认不会保存、授权或发布。</p><div class="field mb-2"><label for="local-create-model">生成模型</label><select id="local-create-model"><option>kimi-coding / Kimi K3.1 Pro</option><option>当前默认模型</option></select></div><div class="field"><label for="local-create-description">专家需求描述</label><textarea id="local-create-description" placeholder="例如：创建一位重视问题定义、方案取舍与验收标准的产品经理"></textarea></div><div class="row mt-2"><span class="tiny muted">只生成未保存候选，不调用工具</span><button class="btn right" data-action="create-local">生成草稿</button></div></section><div class="row mt-3 mb-2"><h3>本机专家</h3><span class="tiny muted right">${Object.keys(state.localExperts).length} 位 · 角色 Markdown</span></div><div class="card list">${rows}</div><div class="notice info mt-3"><span class="notice-icon">i</span><div>发布是逐版本动作：本机后续编辑不会自动同步，也不会覆盖已经发布的不可变版本。</div></div>`;
}
function desktopPublications() {
  const rows = state.publications.map((releaseId) => {
    const item = release(releaseId);
    const installed = installationFor(item.expertId);
    const installCheck = canInstall(releaseId);
    return `<div class="list-row">${avatar(item, "small")}<div class="list-main"><div class="list-title">${esc(item.name)} ${tag(`v${item.version}`)}</div><div class="list-meta">${item.visibility === "private" ? "仅自己可见" : "当前实例公开"} · ${esc(item.releaseId)}${item.rejectionReason ? `<br><span class="tag bad">驳回原因：${esc(item.rejectionReason)}</span>` : ""}</div></div>${statusTag(item.status)}<div class="list-actions">${!installed && installCheck.ok ? `<button class="btn small" data-action="install" data-id="${releaseId}">安装到 ${deviceName()}</button>` : ""}${installed ? `<button class="btn secondary small" data-action="summon" data-id="${installed.installationId}">召唤</button>` : ""}${item.status === "rejected" && item.localSourceId && state.localExperts[item.localSourceId] ? `<button class="btn secondary small" data-action="publish" data-id="${item.localSourceId}" data-version="${nextVersion(item.version, "patch")}" data-visibility="${item.visibility}">基于此创建新版本</button>` : ""}${["private_published", "public_published"].includes(item.status) && item.publisher === "owner.demo" ? `<button class="btn danger-ghost small" data-action="delist-publication" data-id="${releaseId}">${item.visibility === "private" ? "停止分享" : "下架"}</button>` : ""}</div></div>`;
  }).join("");
  return `${pageHead("我的发布", "私有跨端与公开共享分别管理；选择目标 DSH 后可下载安装私有版本。", `<div class="row"><span class="tiny muted">安装目标：${deviceName()}</span><button class="btn" data-action="publish" data-id="local-pm">＋ 发布新版本</button></div>`)}${rows ? `<div class="card list">${rows}</div>` : emptyState("↥", "还没有发布版本", "从本机专家明确选择一个版本发布。")}
    <div class="split mt-3"><div class="notice info"><span class="notice-icon">i</span><div>停止分享或下架只停止新下载与新安装。已经安装到本人其他 DSH 的副本不会被远程抹除。</div></div><div class="notice warn"><span class="notice-icon">!</span><div>公开后其他用户可以复制、保存或再分发；取消公开无法收回已传播副本。</div></div></div>`;
}
function desktopChat() {
  const selected = state.desktopSelected ? state.installations[state.desktopSelected] : null;
  const selectedMeta = selected ? release(selected.releaseId) : null;
  const messages = state.desktopMessages.map(messageTemplate).join("");
  return `${pageHead("召唤演示", "专家只对当前消息生效；选择、接受、注入与完成是不同状态。", '<button class="btn secondary" data-action="summon-picker">＋ 选择专家</button>')}${scenarioNotice()}
    <div class="chat-layout"><div class="messages" role="log" aria-live="polite">${messages}</div>
      <div class="composer">${selected ? `<div class="mb-1"><span class="chip ${chipIsStale(selected, state.desktopSelectedRevision) ? "stale" : ""}">✦ 专家 · ${esc(selectedMeta.name)}<button data-action="remove-desktop-expert" aria-label="移除专家">×</button></span></div>` : ""}<textarea id="desktop-draft" aria-label="桌面消息输入" placeholder="${selectedMeta ? `向${esc(selectedMeta.name)}提问…` : "输入消息，或先选择专家…"}">${esc(state.desktopDraft)}</textarea><div class="composer-footer"><button class="btn secondary small" data-action="summon-picker">＋ 专家</button><span class="tiny muted">仅当前消息</span><span class="spacer"></span><button class="btn small" data-action="desktop-send">发送 ↗</button></div></div>
    </div>`;
}
function messageTemplate(message) {
  const evidence = message.evidence ? `<div class="evidence mt-1">${message.evidence === "accepted" ? "✓ 已接受" : message.evidence === "injected" ? "✓ 已接受　→　✓ 已注入" : "✓ 已接受　→　✓ 已注入　→　✓ 已完成"}</div>` : "";
  return `<div class="message ${message.who}" ${message.messageKey ? `data-message-key="${esc(message.messageKey)}"` : ""}>${message.expert ? `<div class="message-meta">专家 · ${esc(message.expert)}</div>` : ""}${esc(message.text)}${evidence}</div>`;
}
function updateReply(reply) {
  const node = document.querySelector(`[data-message-key="${reply.messageKey}"]`);
  if (!node) return;
  const log = node.closest(".messages");
  const nearBottom = log ? log.scrollHeight - log.scrollTop - log.clientHeight < 80 : false;
  node.outerHTML = messageTemplate(reply);
  if (nearBottom) log.scrollTop = log.scrollHeight;
}

function mobileHead(title, subtitle = "") {
  return `<div class="phone-status"><span>17:24</span><span>●●●　▰</span></div><header class="phone-head"><div class="phone-title"><strong>${esc(title)}</strong><div class="phone-subtitle">${esc(subtitle)}</div></div><span class="tag ${state.remoteDeviceOnline ? "good" : "warn"}">${state.remoteDeviceOnline ? "在线" : "缓存"}</span></header>`;
}
function mobileNav() {
  return `<nav class="phone-nav">${navButton("mobile", "chat", "◌", "会话", state.mobilePage)}${navButton("mobile", "experts", "✦", "专家", state.mobilePage)}${navButton("mobile", "discover", "▤", "发现", state.mobilePage)}${navButton("mobile", "device", "▣", "设备", state.mobilePage)}</nav>`;
}
function renderMobile() {
  const titles = { chat: ["需求评审会话", "Liwei MacBook · 产品设计"], experts: ["远程专家", "缓存仅用于展示与选择"], discover: ["发现公开专家", "安装请回到桌面专家中心"], device: ["受控设备", "远程 DSH 与缓存状态"] };
  const [title, subtitle] = titles[state.mobilePage];
  return `<div class="phone-stage"><div class="phone">${mobileHead(title, subtitle)}<div class="phone-content">${mobileContent()}</div>${mobileNav()}</div></div>`;
}
function mobileContent() {
  if (state.mobilePage === "experts") return mobileExperts();
  if (state.mobilePage === "discover") return mobileDiscover();
  if (state.mobilePage === "device") return mobileDevice();
  return mobileChat();
}
function mobileChat() {
  const selected = state.mobileSelected ? state.installations[state.mobileSelected] : null;
  const selectedMeta = selected ? release(selected.releaseId) : null;
  return `<div class="chat-layout"><div class="messages" role="log" aria-live="polite"><div class="tiny muted mb-1">缓更新于 ${esc(state.mobileCacheTime)} · 发送前在线复核</div>${scenarioNotice()}${state.mobileMessages.map(messageTemplate).join("")}</div>
    <div class="composer">${selected ? `<div class="mb-1"><span class="chip ${chipIsStale(selected, state.mobileSelectedRevision) ? "stale" : ""}">✦ ${esc(selectedMeta.name)} · 远程 DSH<button data-action="remove-mobile-expert" aria-label="移除专家">×</button></span></div>` : ""}<textarea id="mobile-draft" aria-label="手机消息输入" placeholder="${selectedMeta ? `向远程${esc(selectedMeta.name)}提问…` : "发消息，或从＋选择远程专家…"}">${esc(state.mobileDraft)}</textarea><div class="composer-footer"><button class="btn secondary small" data-action="mobile-picker" aria-label="选择远程专家">＋</button><span class="tiny muted">仅当前消息 · 手机不安装</span><span class="spacer"></span><button class="btn small" data-action="mobile-send" ${!state.remoteDeviceOnline ? "disabled" : ""}>发送 ↑</button></div></div></div>`;
}
function mobileExperts() {
  const query = state.mobileExpertQuery.trim().toLowerCase();
  const items = installations("macbook").filter((item) => {
    const meta = release(item.releaseId);
    return !query || `${meta.name} ${meta.role} ${meta.desc}`.toLowerCase().includes(query);
  });
  const cards = items.map((installation) => {
    const item = release(installation.releaseId);
    const check = state.revisionChanged ? { ok: false, reason: "需刷新修订" } : canSummon(installation.installationId, true);
    return `<article class="card expert-card mb-1"><div class="expert-top">${avatar(item)}<div class="list-main"><div class="expert-name">${esc(item.name)}</div><div class="expert-role">${esc(item.role)}</div></div>${check.ok ? statusTag("ready") : statusTag("cached")}</div><p class="expert-desc">${esc(item.desc)}</p><div class="badges"><span class="tag good">已缓存</span>${tag(`v${item.version}`)}${tag("远程安装")}</div><div class="expert-actions"><button class="btn small full" data-action="mobile-use" data-id="${installation.installationId}" ${check.ok ? "" : "disabled"}>${check.ok ? "用于下一条消息" : esc(check.reason)}</button></div></article>`;
  }).join("");
  return `<div class="mobile-section-title">远程 DSH 上可召唤</div><input id="mobile-expert-query" class="search mb-2" style="width:100%" aria-label="搜索远程专家" placeholder="搜索名称或职业" value="${esc(state.mobileExpertQuery)}"><div class="notice info mb-2"><span class="notice-icon">i</span><div>这里展示的是缓存投影，不是安装在手机上的专家。发送时会重新核验远程 installationId 与 revision。</div></div>${cards || emptyState("✦", "没有匹配的远程专家", "调整搜索或刷新缓存。", '<button class="btn secondary" data-action="refresh-cache">刷新缓存</button>')}`;
}
function mobileDiscover() {
  const items = publicCatalogReleases();
  const cards = items.map((item) => {
    const installed = installationFor(item.expertId, "macbook");
    return `<article class="card expert-card mb-1"><div class="expert-top">${avatar(item)}<div class="list-main"><div class="expert-name">${esc(item.name)}</div><div class="expert-role">${esc(item.role)}</div></div>${sourceTag(item)}</div><p class="expert-desc">${esc(item.desc)}</p><div class="badges">${tag(`v${item.version}`)}${installed ? '<span class="tag good">远程已安装</span>' : '<span class="tag warn">远程设备未安装</span>'}</div><div class="expert-actions"><button class="btn secondary small full" data-action="mobile-public-detail" data-id="${item.releaseId}">查看公开详情</button></div></article>`;
  }).join("");
  return `<div class="notice warn mb-2"><span class="notice-icon">!</span><div>手机端不能安装专家。请在已绑定桌面打开「专家中心」，搜索同一 expertId 完成安装。</div></div>${cards}`;
}
function mobileDevice() {
  return `${scenarioNotice()}<div class="card card-pad stack"><div class="row"><div class="empty-icon" style="width:40px;height:40px">▣</div><div class="list-main"><h3>Liwei MacBook</h3><p class="tiny muted mt-1">DSH 0.4 · ${state.remoteDeviceOnline ? "Connector 已连接" : "Connector 当前离线"}</p></div>${state.remoteDeviceOnline ? '<span class="tag good">在线</span>' : '<span class="tag warn">离线</span>'}</div><div class="divider"></div><div class="row tiny muted"><span>远程可召唤专家</span><span class="right">${installations("macbook").length} 位</span></div><div class="row tiny muted"><span>上次缓存同步</span><span class="right">${esc(state.mobileCacheTime)}</span></div><div class="row tiny muted"><span>缓存范围</span><span class="right">展示与召唤投影</span></div><button class="btn secondary full" data-action="refresh-cache" ${!state.remoteDeviceOnline ? "disabled" : ""}>↻ 刷新专家缓存</button></div><div class="card card-pad mt-2"><h3 class="card-title">缓存失效规则</h3><div class="stack small tiny muted"><p>• 登出或切换账号 / Server：清空</p><p>• 设备或工作区撤权：立即移除</p><p>• revision 变化：保留展示，禁止发送</p><p>• 安全撤回：隐藏并禁止召唤</p></div></div>`;
}

function adminSidebar() {
  const pending = state.reviews.filter((review) => review.status === "in_review").length;
  return `<aside class="side-nav"><div class="side-brand"><span class="brand-mark">✦</span><span>DSH Connect</span><small>ADMIN</small></div><div class="nav-section">专家治理</div>
    ${navButton("admin", "reviews", "✓", "公开审核", state.adminPage, String(pending))}${navButton("admin", "official", "★", "官方专家", state.adminPage)}${navButton("admin", "catalog", "▤", "公开目录", state.adminPage)}${navButton("admin", "reports", "⚑", "举报与撤回", state.adminPage, String(state.reports.filter((report) => !report.resolution).length))}${navButton("admin", "audit", "≡", "审计", state.adminPage)}
    <div class="nav-section">系统</div><button class="nav-item" disabled title="原型未包含"><span class="nav-icon">⚙</span><span class="label">系统设置（未包含）</span></button><div class="side-foot">Reviewer：reviewer.chen<br>Official Publisher：publisher.owner<br>私有正文不可见</div></aside>`;
}
function renderAdmin() {
  return `<div class="admin-shell">${adminSidebar()}<section class="workspace"><header class="workspace-header"><strong>专家治理</strong><div class="header-meta"><span class="tag violet">公开内容专用权限</span><span class="hide-small">Reviewer</span></div></header><div class="content">${adminContent()}</div></section></div>`;
}
function adminContent() {
  if (state.adminPage === "official") return adminOfficial();
  if (state.adminPage === "catalog") return adminCatalog();
  if (state.adminPage === "reports") return adminReports();
  if (state.adminPage === "audit") return adminAudit();
  return adminReviews();
}
function adminReviews() {
  const pending = state.reviews.filter((review) => review.status === "in_review").length;
  const rows = state.reviews.map((review) => `<div class="list-row">${avatar(review, "small")}<div class="list-main"><div class="list-title">${esc(review.name)} ${tag(`v${review.version}`)}</div><div class="list-meta">${esc(review.summary)} · ${esc(review.publisher)}</div></div>${tag(review.kind === "official" ? "官方" : "社区", review.kind === "official" ? "violet" : "blue")}${statusTag(review.status)}<div class="list-actions"><button class="btn secondary small" data-action="review-detail" data-id="${review.id}">${review.status === "in_review" ? "审核" : "查看"}</button></div></div>`).join("");
  return `${pageHead("公开审核", "只读取明确提交公开审核的不可变候选；审核权限不包含私有正文或任何 Session 正文。", '<button class="btn secondary" data-action="refresh-reviews">↻ 刷新队列</button>')}
    <div class="kpi-grid"><div class="card kpi"><div class="kpi-label">待审核</div><div class="kpi-value">${pending}</div></div><div class="card kpi"><div class="kpi-label">官方候选</div><div class="kpi-value">${state.reviews.filter((r) => r.kind === "official" && r.status === "in_review").length}</div></div><div class="card kpi"><div class="kpi-label">今日已公开</div><div class="kpi-value">${state.reviews.filter((r) => r.status === "public_published").length}</div></div><div class="card kpi"><div class="kpi-label">扫描提示</div><div class="kpi-value">${state.reviews.filter((r) => r.scan !== "全部通过").length}</div></div></div><div class="card list">${rows || emptyState("✓", "审核队列已清空", "新的公开候选提交后会出现在这里。")}</div>`;
}
function adminOfficial() {
  const officialReleases = Object.values(state.releases).filter((item) => item.publisherKind === "official" && item.visibility === "public" && item.status !== "in_review" && item.status !== "rejected");
  const cards = officialReleases.map((item) => `<article class="card expert-card"><div class="expert-top">${avatar(item)}<div><div class="expert-name">${esc(item.name)}</div><div class="expert-role">官方角色模板 · v${esc(item.version)}</div></div>${statusTag(item.status)}</div><p class="expert-desc">${esc(item.desc)}</p><div class="badges"><span class="tag violet">官方</span>${tag(`v${item.version}`)}</div><div class="expert-actions"><button class="btn secondary small" data-action="official-new-version" data-id="${item.expertId}">发布新版本</button></div></article>`).join("");
  return `${pageHead("官方专家", "官方内容也需要自动检查与独立审核；试跑摘要必须来自真实隔离验收。", '<button class="btn" data-action="official-create">＋ 新建官方专家</button>')}<div class="card-grid">${cards}</div>`;
}
function adminCatalog() {
  const items = Object.values(state.releases).filter((item) => item.visibility === "public" && item.status !== "in_review" && item.status !== "rejected");
  const rows = items.map((item) => {
    const governanceState = governance(item.expertId).status;
    const effectiveStatus = isRevoked(item.releaseId) ? "revoked" : governanceState === "delisted" || item.status === "delisted" ? "delisted" : "public_published";
    return `<div class="list-row">${avatar(item, "small")}<div class="list-main"><div class="list-title">${esc(item.name)} ${tag(`v${item.version}`)}</div><div class="list-meta">${esc(item.publisher)} · ${governance(item.expertId).installations} 个安装投影 · ${esc(item.releaseId)}</div></div>${statusTag(effectiveStatus)}<div class="list-actions">${effectiveStatus !== "revoked" && governanceState === "listed" ? `<button class="btn danger-ghost small" data-action="admin-delisting" data-id="${item.expertId}">下架谱系</button>` : ""}${effectiveStatus !== "revoked" && item.status === "public_published" ? `<button class="btn danger-ghost small" data-action="delist-release" data-id="${item.releaseId}">下架版本</button>` : ""}${effectiveStatus !== "revoked" ? `<button class="btn danger small" data-action="admin-revoke" data-id="${item.releaseId}">安全撤回</button>` : ""}</div></div>`;
  }).join("");
  return `${pageHead("公开目录", "谱系下架与单版本下架分开；下架后仍可安全撤回。撤回是不可复活的安全墓碑。", '<button class="btn secondary" data-action="refresh-catalog">↻ 刷新状态</button>')}<div class="notice info mb-2"><span class="notice-icon">i</span><div>安装投影只用于影响面评估，不代表这些设备当前仍可调用；实际召唤以 Connector 与 Host 为准。</div></div><div class="card list">${rows}</div>`;
}
function adminReports() {
  const rows = state.reports.map((report) => {
    const item = release(report.releaseId) || metaFor(report.expertId);
    return `<div class="list-row">${avatar(item, "small")}<div class="list-main"><div class="list-title">${esc(report.reason)}</div><div class="list-meta">${esc(item.name)} · ${esc(report.releaseId)} · 不显示举报人</div></div>${report.resolution ? statusTag(report.resolution) : `<div class="list-actions"><button class="btn secondary small" data-action="report-dismiss" data-id="${report.id}">忽略</button>${item.status === "public_published" ? `<button class="btn danger-ghost small" data-action="delist-release" data-id="${report.releaseId}">下架该版本</button>` : ""}${!isRevoked(report.releaseId) ? `<button class="btn danger small" data-action="admin-revoke" data-id="${report.releaseId}">安全撤回</button>` : ""}</div>`}</div>`;
  }).join("");
  return `${pageHead("举报与撤回", "先核对举报目标，再选择下架该版本或安全撤回；不会用整谱系动作替代单版本处置。", "")}${rows ? `<div class="card list">${rows}</div>` : emptyState("⚑", "暂无待处理举报", "新的公开内容举报会进入此队列。")}`;
}
function adminAudit() {
  const rows = state.audit.map((entry) => `<div class="audit-row"><span class="time">${esc(entry.time)}</span><span>${esc(entry.actor)}</span><span><span class="mono">${esc(entry.action)}</span><br><span class="tiny muted">${esc(entry.reason)}</span></span><span class="mono truncate" title="${esc(entry.target)} · ${esc(entry.requestId)}">${esc(entry.target)}<br>${esc(entry.requestId)}</span></div>`).join("");
  return `${pageHead("审计", "记录公开审核、官方发布、下架与撤回操作；不记录角色正文、秘密或 Session 内容。", '<button class="btn secondary" data-action="export-audit">导出脱敏记录</button>')}<div class="card"><div class="audit-list"><div class="audit-row"><strong>时间</strong><strong>操作者</strong><strong>动作 / 原因</strong><strong>目标 / requestId</strong></div>${rows}</div></div>`;
}

function openModal(content, options = {}) {
  const root = $("#modal-root");
  const previousModal = $(".modal", root);
  const previousScroll = previousModal ? previousModal.scrollTop : 0;
  const active = document.activeElement;
  const focusId = previousModal && active && active !== previousModal ? active.id : "";
  const focusAction = previousModal && active && active !== previousModal ? active.dataset?.action : "";
  const focusValue = previousModal && active && active !== previousModal ? active.dataset?.value : "";
  const focusRecordId = previousModal && active && active !== previousModal ? active.dataset?.id : "";
  if (root.hidden) state.lastFocus = document.activeElement;
  root.innerHTML = `<button class="modal-backdrop" data-action="close-modal" aria-label="关闭弹窗"></button><section class="modal ${options.large ? "large" : ""}" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1">${content}</section>`;
  root.hidden = false;
  $(".topbar").inert = true;
  $("#app").inert = true;
  $(".prototype-note").inert = true;
  const modal = $(".modal", root);
  modal.scrollTop = previousScroll;
  if (focusId) {
    const target = document.getElementById(focusId);
    if (target) target.focus(); else modal.focus();
  } else if (focusAction) {
    const valueSelector = focusValue ? `[data-value="${focusValue}"]` : focusRecordId ? `[data-id="${focusRecordId}"]` : "";
    const target = $(`[data-action="${focusAction}"]${valueSelector}`, modal);
    if (target) target.focus(); else modal.focus();
  } else modal.focus();
}
function closeModal() {
  const root = $("#modal-root");
  root.hidden = true;
  root.innerHTML = "";
  $(".topbar").inert = false;
  $("#app").inert = false;
  $(".prototype-note").inert = false;
  if (state.lastFocus && document.contains(state.lastFocus)) state.lastFocus.focus();
}
function modalHeader(title, subtitle = "") {
  return `<div class="modal-header"><div class="list-main"><h2 id="modal-title" class="modal-title">${esc(title)}</h2>${subtitle ? `<p class="modal-subtitle">${esc(subtitle)}</p>` : ""}</div><button class="modal-close" data-action="close-modal" aria-label="关闭">×</button></div>`;
}
function toast(message) {
  const node = $("#toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 3000);
}
function addAudit(actor, action, target, reason) {
  state.auditCounter += 1;
  state.audit.unshift({ time: new Date().toLocaleTimeString("zh-CN", { hour12: false }), actor, action, target, requestId: `req_${state.auditCounter.toString(16)}`, reason });
}
function resolveReports(releaseId, resolution) {
  for (const report of state.reports) {
    if (report.releaseId === releaseId && !report.resolution) {
      report.resolution = resolution;
      report.resolvedAt = new Date().toISOString();
    }
  }
}
function expertDetail(releaseId) {
  const item = release(releaseId);
  const installed = installationFor(item.expertId);
  const check = canInstall(releaseId);
  openModal(`${modalHeader(item.name, `${item.role} · v${item.version}`)}<div class="row mb-2">${avatar(item, "large")}<div class="stack small"><div class="badges">${sourceTag(item)}${installed ? statusTag(displayStatus(item.expertId)) : statusTag("not_installed")}</div><p class="tiny muted">${esc(item.publisher)} · ${esc(item.license)}</p><p class="tiny muted mono">expertId: ${esc(item.expertId)}</p></div></div>
    <div class="review-meta mb-2"><div class="meta-cell"><div class="meta-label">适用场景</div><div class="meta-value">${esc(item.scenarios.join(" / "))}</div></div><div class="meta-cell"><div class="meta-label">权限与数据</div><div class="meta-value">不新增权限，遵循目标 DSH 策略</div></div><div class="meta-cell"><div class="meta-label">包内容</div><div class="meta-value">角色 Markdown + 展示信息 + 头像</div></div></div>
    <div class="stack"><section><h3>角色指令</h3><div class="code-block mt-1">${esc(item.roleText)}</div></section><section><h3>示例提示词</h3><div class="notice info mt-1"><span class="notice-icon">“</span><div>${esc(item.example)}</div></div><button class="btn ghost small" data-action="use-example" data-id="${releaseId}">回填到召唤草稿</button></section><section><h3>版本与兼容</h3><p class="tiny muted mt-1">当前 v${esc(item.version)} · 需要 DSH 0.4 / Connector 0.4+ · 不包含 Skill/MCP 依赖。</p></section></div>
    <div class="modal-footer"><button class="btn ghost" data-action="report-expert" data-id="${releaseId}">举报</button><button class="btn secondary" data-action="close-modal">关闭</button>${installed ? `<button class="btn" data-action="summon" data-id="${installed.installationId}">立即召唤</button>` : check.ok ? `<button class="btn" data-action="install" data-id="${releaseId}">下载安装</button>` : `<button class="btn secondary" disabled>${esc(check.reason)}</button>`}</div>`, { large: true });
}
function mobilePublicDetail(releaseId) {
  const item = release(releaseId);
  const installed = installationFor(item.expertId, "macbook");
  openModal(`${modalHeader(item.name, `${item.role} · 公开版本 v${item.version}`)}<div class="row mb-2">${avatar(item, "large")}<div class="stack small"><div class="badges">${sourceTag(item)}${installed ? '<span class="tag good">远程已安装</span>' : '<span class="tag warn">远程设备未安装</span>'}</div><p class="tiny muted">${esc(item.publisher)} · ${esc(item.license)}</p><p class="tiny muted mono">expertId: ${esc(item.expertId)}</p></div></div>
    <div class="notice warn mb-2"><span class="notice-icon">!</span><div><strong>手机端不能安装专家。</strong><br>请在已绑定桌面打开「专家中心」，搜索此 expertId 并完成安装。安装后可回到 Mobile 刷新缓存并召唤。</div></div><div class="stack"><section><h3>公开角色指令</h3><div class="code-block mt-1">${esc(item.roleText)}</div><p class="tiny muted mt-1">公开正文仅在线查看，不写入 Mobile 私有安装缓存。</p></section><section><h3>适用场景</h3><p class="tiny muted mt-1">${esc(item.scenarios.join(" / "))}</p></section><section><h3>权限与数据</h3><p class="tiny muted mt-1">安装不新增权限，实际工具与数据访问遵循目标 DSH 当前策略。</p></section></div><div class="modal-footer"><button class="btn secondary" data-action="copy-expert-id" data-id="${item.expertId}">复制 expertId</button><button class="btn" data-action="close-modal">知道了</button></div>`, { large: true });
}
function installPlan(releaseId) {
  state.install = { releaseId, step: 0, keepBoth: state.conflict ? null : true };
  renderInstallModal();
}
function renderInstallModal() {
  const install = state.install;
  const item = release(install.releaseId);
  const labels = ["安装计划", "下载校验", "治理复核", "写入刷新", "验证可召唤", "完成"];
  const steps = labels.map((label, index) => `<span class="step ${index === install.step ? "active" : index < install.step ? "done" : ""}"><span class="step-num">${index < install.step ? "✓" : index + 1}</span>${label}</span>`).join("");
  let body;
  if (install.step === 0) {
    body = `<div class="stack"><div class="review-meta"><div class="meta-cell"><div class="meta-label">目标设备</div><div class="meta-value">${deviceName()}</div></div><div class="meta-cell"><div class="meta-label">版本</div><div class="meta-value">v${esc(item.version)}</div></div><div class="meta-cell"><div class="meta-label">发布版本</div><div class="meta-value">${esc(item.releaseId)}</div></div></div><div class="notice info"><span class="notice-icon">i</span><div>安装只写入当前 DSH 的受控目录，不新增工作区、工具或数据权限。下载后会再次校验摘要和可调用性。</div></div>${state.conflict ? `<div class="notice warn"><span class="notice-icon">!</span><div>本机已有同名“${esc(item.name)}”，但来源不同。不会覆盖本机原创；选择“保留两者”时将生成新的 localName 和 localRevision。</div></div><div class="choice-grid"><button class="choice ${install.keepBoth === true ? "selected" : ""}" data-action="install-conflict-choice" data-value="keep"><strong>保留两者</strong><p>保留本机原创，同时安装公开版本。</p></button><button class="choice ${install.keepBoth === false ? "selected" : ""}" data-action="install-conflict-choice" data-value="cancel"><strong>取消安装</strong><p>不做任何修改，返回专家详情。</p></button></div>` : ""}</div>`;
  } else if (install.step < 5) {
    const copy = ["", "正在下载定稿包并校验 releaseDigest；浏览目录不会自动安装。", "已下载未安装：正在重新检查下架、撤回与摘要。Server 不可达时不会套用暂存包。", "正在写入不可变版本目录并刷新 Provider；旧版本保持可召唤。", "正在核对 localName/localRevision、Provider、userInvocable 与角色正文摘要。"][install.step];
    body = `<div class="stack"><div class="notice info"><span class="notice-icon">↻</span><div>${copy}</div></div><div class="progress"><span style="width:${install.step * 18}%"></span></div><p class="tiny muted">阶段 ${install.step}/4 · 不上传会话、不调用模型、不执行脚本。</p></div>`;
  } else {
    const installation = Object.values(state.installations).find((entry) => entry.releaseId === install.releaseId && entry.deviceId === state.currentDevice);
    body = `<div class="empty"><div class="empty-icon">✓</div><h2>已安装，可在下一条消息中召唤</h2><p>${esc(item.name)} v${esc(item.version)} 已通过完整性、兼容性和本机可调用性验证。不会自动发送示例提示词。</p><div class="badges"><span class="tag good">ready</span><span class="tag">installationId: ${esc(installation.installationId)}</span><span class="tag">localName: ${esc(installation.localName)}</span><span class="tag">localRevision: ${esc(installation.localRevision)}</span></div></div>`;
  }
  const check = canInstall(install.releaseId);
  const label = install.step === 0 ? (install.keepBoth === false ? "取消" : install.keepBoth === null ? "请选择冲突处理方式" : "开始安装") : install.step < 5 ? "继续" : "立即召唤";
  openModal(`${modalHeader(install.step === 5 ? "安装完成" : `安装 ${item.name}`, `v${item.version} · 目标：${deviceName()}`)}<div class="steps mb-3">${steps}</div>${body}<div class="modal-footer"><button class="btn secondary" data-action="close-modal">${install.step === 5 ? "完成" : "取消"}</button>${install.keepBoth === false && install.step === 0 ? "" : `<button class="btn" data-action="${install.step === 5 ? "install-summon" : "install-next"}" data-id="${install.releaseId}" ${install.keepBoth === null || (!check.ok && install.step < 5) ? "disabled" : ""}>${label}</button>`}</div>`, { large: install.step === 0 });
}
function publishWizard(localId, requestedVersion, requestedVisibility = "private", retry = false) {
  const local = state.localExperts[localId];
  state.publish = { localId, step: 1, visibility: requestedVisibility, version: requestedVersion || "1.1.0", category: local.category, scenarios: local.scenarios.join("、"), example: local.example, license: local.license === "私有保留" ? "CC-BY-4.0" : local.license, notes: retry ? "修订驳回项重新提交" : "首个跨端发布版本", roleText: local.roleText, confirmed: false, scanStatus: state.scanError ? "blocked" : "passed" };
  renderPublishWizard();
}
function renderPublishWizard() {
  const publish = state.publish;
  const local = state.localExperts[publish.localId];
  const labels = ["分享范围", "上传预览", "发布结果"];
  const steps = labels.map((label, index) => `<span class="step ${index + 1 === publish.step ? "active" : index + 1 < publish.step ? "done" : ""}"><span class="step-num">${index + 1 < publish.step ? "✓" : index + 1}</span>${label}</span>`).join("");
  let body;
  if (publish.step === 1) {
    body = `<div class="stack"><div class="choice-grid"><button class="choice ${publish.visibility === "private" ? "selected" : ""}" data-action="publish-visibility" data-value="private"><strong>仅自己可见</strong><p>发布到本人的 Server 专家库，在自己的其他 DSH 下载安装，无需公开审核。</p></button><button class="choice ${publish.visibility === "public" ? "selected" : ""}" data-action="publish-visibility" data-value="public"><strong>公开共享</strong><p>生成新的公开候选，通过自动检查与人工审核后共享给同实例用户。</p></button></div><div class="form-grid"><div class="field"><label for="publish-version">版本</label><input id="publish-version" value="${esc(publish.version)}"></div><div class="field"><label for="publish-category">分类</label><input id="publish-category" value="${esc(publish.category)}"></div><div class="field"><label for="publish-scenarios">适用场景</label><input id="publish-scenarios" value="${esc(publish.scenarios)}"></div><div class="field"><label for="publish-license">许可声明</label><input id="publish-license" value="${esc(publish.license)}"></div></div><div class="field"><label for="publish-example">示例提示词</label><textarea id="publish-example">${esc(publish.example)}</textarea></div><div class="field"><label for="publish-notes">版本说明</label><input id="publish-notes" value="${esc(publish.notes)}"></div>${publish.visibility === "public" ? '<div class="notice warn"><span class="notice-icon">!</span><div>公开后其他用户可以复制、保存或再分发；取消公开无法收回已传播副本。私有 release 不会直接翻转公开，将创建新的公开谱系。</div></div>' : '<div class="notice info"><span class="notice-icon">i</span><div>仅上传当前选择的不可变版本。其他本机专家不会被上传，本机后续编辑也不会自动同步。</div></div>'}</div>`;
  } else if (publish.step === 2) {
    body = `<div class="stack"><div class="card card-pad"><h3 class="card-title">实际上传清单</h3><div class="list"><div class="list-row"><span>名称</span><span class="list-main">${esc(local.name)}</span><span class="tag">v${esc(publish.version)}</span></div><div class="list-row"><span>分类 / 场景</span><span class="list-main">${esc(publish.category)} · ${esc(publish.scenarios)}</span></div><div class="list-row"><span>示例 / 许可</span><span class="list-main">${esc(publish.example)}<br>${esc(publish.license)}</span></div><div class="list-row"><span>版本说明</span><span class="list-main">${esc(publish.notes)}</span></div><div class="list-row"><span>角色 Markdown</span><span class="tag good">4.8 KiB</span></div><div class="list-row">${avatar(local, "small")}<span>头像</span><span class="tag good">已重编码</span></div></div></div><div class="field"><label for="publish-role">角色正文（发布前可继续修正）</label><textarea id="publish-role">${esc(publish.roleText)}</textarea></div><div class="review-meta"><div class="meta-cell"><div class="meta-label">权限声明</div><div class="meta-value">不新增任何权限</div></div><div class="meta-cell"><div class="meta-label">不包含</div><div class="meta-value">Skill/MCP、会话、密钥、路径</div></div><div class="meta-cell"><div class="meta-label">版本</div><div class="meta-value">v${esc(publish.version)} · 不可变</div></div></div>${publish.scanStatus !== "passed" && publish.visibility === "public" ? '<div class="notice bad"><span class="notice-icon">!</span><div><strong>公开扫描未通过</strong><br>检测到高置信凭据模式（仅演示 ruleId，不显示原文）。请修正角色正文后重新扫描，不会生成公开候选。</div></div><button class="btn secondary" data-action="publish-rescan">按提示修正示例文本并重新扫描</button>' : '<div class="notice good"><span class="notice-icon">✓</span><div>自动检查通过：结构、Unicode、秘密、路径与头像均符合发布要求。</div></div>'}<label class="checkbox-row"><input id="publish-confirm" type="checkbox" ${publish.confirmed ? "checked" : ""}><span>我已检查上传内容，确认不包含秘密、个人信息或无权分享的专有内容，并理解发布版本的可见范围。</span></label></div>`;
  } else {
    const isPublic = publish.visibility === "public";
    body = `<div class="empty"><div class="empty-icon">${isPublic ? "↥" : "✓"}</div><h2>${isPublic ? "已提交公开审核" : "已发布到我的专家库"}</h2><p>${isPublic ? "候选版本处于 in_review，不会出现在公开目录，也不能被其他用户安装或召唤。审核结果可在“我的发布”查看。" : `私有版本已生成不可变 release。现在可以切换到另一台已归属 DSH，在“我的发布”中安装到目标设备。`}</p><div class="badges"><span class="tag">v${esc(publish.version)}</span>${statusTag(isPublic ? "in_review" : "private_published")}</div></div>`;
  }
  const disabled = publish.step === 2 && ((publish.visibility === "public" && publish.scanStatus !== "passed") || !publish.confirmed);
  openModal(`${modalHeader("发布专家", `${local.name} · 只发布明确选择的版本`)}<div class="steps mb-3">${steps}</div>${body}<div class="modal-footer">${publish.step > 1 && publish.step < 3 ? '<button class="btn secondary" data-action="publish-back">上一步</button>' : '<button class="btn secondary" data-action="close-modal">取消</button>'}${publish.step < 3 ? `<button class="btn" data-action="publish-next" ${disabled ? "disabled" : ""}>${publish.step === 1 ? "继续预览" : publish.visibility === "public" ? "提交公开审核" : "发布到我的专家库"}</button>` : `<button class="btn" data-action="publish-done">${publish.visibility === "public" ? "查看我的发布" : "完成"}</button>`}</div>`, { large: publish.step === 2 });
}
function publishDone() {
  const publish = state.publish;
  const local = state.localExperts[publish.localId];
  const releaseId = uid(publish.visibility === "public" ? "cand" : "rel");
  const lineage = Object.values(state.releases).find((item) => item.localSourceId === publish.localId && item.visibility === publish.visibility);
  const expertId = lineage?.expertId || uid(publish.visibility === "public" ? "public" : "private");
  const item = { releaseId, expertId, localSourceId: publish.localId, name: local.name, role: local.role, avatar: local.avatar, version: publish.version, visibility: publish.visibility, publisherKind: publish.visibility === "public" ? "community" : "user", publisher: "owner.demo", status: publish.visibility === "public" ? "in_review" : "private_published", desc: local.desc, category: publish.category, scenarios: publish.scenarios.split(/[、,，]/).filter(Boolean), license: publish.license, roleText: publish.roleText, example: publish.example, revision: `${local.revision}_${publish.version}`, notes: publish.notes };
  state.releases[releaseId] = item;
  state.publications.unshift(releaseId);
  if (!state.governance[expertId]) state.governance[expertId] = { status: "listed", installations: 0 };
  if (publish.visibility === "public") {
    state.reviews.unshift({ id: uid("review"), releaseId, expertId, name: item.name, version: item.version, publisher: "owner.demo", kind: "community", status: "in_review", scan: "全部通过", summary: publish.notes, roleText: item.roleText, officialTrial: "", avatar: item.avatar, desc: item.desc, category: item.category, scenarios: item.scenarios, license: item.license, example: item.example, revision: item.revision, rules: [] });
    addAudit("owner.demo", "expert.review.submit", releaseId, "桌面公开提交");
  } else addAudit("owner.demo", "expert.publish.private", releaseId, "桌面私有发布");
  state.publish = null;
  closeModal();
  state.desktopPage = "publications";
  render();
}
function summonPicker(forMobile = false) {
  const query = state.pickerQuery.trim().toLowerCase();
  const items = installations(forMobile ? "macbook" : state.currentDevice).filter((item) => {
    const meta = release(item.releaseId);
    return canSummon(item.installationId, forMobile).ok && (!query || `${meta.name} ${meta.role}`.toLowerCase().includes(query));
  });
  const groups = ["official", "public", "private", "local"].map((origin) => {
    const matches = items.filter((item) => item.origin === origin);
    if (!matches.length) return "";
    return `<h3 class="mobile-section-title">${({ official: "平台官方", public: "社区公开", private: "私有安装", local: "本机创建" })[origin]}</h3>${matches.map((installation) => {
      const item = release(installation.releaseId);
      return `<button class="choice mb-1" data-action="${forMobile ? "mobile-use" : "summon"}" data-id="${installation.installationId}"><div class="expert-top">${avatar(item, "small")}<div class="list-main"><strong>${esc(item.name)}</strong><p>${esc(item.role)} · v${esc(item.version)}</p></div>${statusTag("ready")}</div></button>`;
    }).join("")}`;
  }).join("");
  openModal(`${modalHeader("选择专家", "仅显示目标 DSH 当前 ready 且对当前操作者可见的条目；仅对当前消息生效。")}<input id="picker-query" class="search mb-2" style="width:100%" aria-label="搜索可召唤专家" placeholder="搜索名称或职业" value="${esc(state.pickerQuery)}">${groups || emptyState("✦", "没有可召唤专家", "请先在目标 DSH 安装专家，或去发现公开专家。", `<div class="row"><button class="btn secondary" data-action="picker-create">创建专家</button><button class="btn" data-action="picker-discover">去发现专家</button></div>`)}<div class="notice info"><span class="notice-icon">i</span><div>${forMobile ? "这些只是远程 DSH 的缓存投影，不是手机安装。发送时会重新校验 installationId 与 revision。" : "选择只设置专家 chip，不修改当前草稿；发送前会再次核验精确修订。"}</div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button></div>`);
}
function updateWizard(installationId) {
  const installation = state.installations[installationId];
  const current = release(installation.releaseId);
  const target = latestUpdate(installation);
  openModal(`${modalHeader(`更新 ${current.name}`, `v${current.version} → v${target.version} · 手动更新`)}<div class="stack"><div class="notice info"><span class="notice-icon">i</span><div>更新下载与校验期间，当前 v${esc(current.version)} 继续可召唤。只有全部验证通过后才切换指针。</div></div><div class="diff"><div class="diff-before"><strong>当前版本</strong><p>${esc(current.desc)}</p></div><div class="diff-after"><strong>新版本</strong><p>${esc(target.desc)}</p></div></div><section><h3>版本说明</h3><p class="tiny muted mt-1">新增：故障矩阵、撤回线性化、真实 Host 注入证据。包格式与权限声明未扩大。</p></section><div class="notice warn"><span class="notice-icon">!</span><div>切换后旧 localContentRevision 不再保证可召唤；历史消息按 updated 展示，不会自动改写。</div></div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">稍后</button><button class="btn" data-action="update-confirm" data-id="${installationId}">确认更新</button></div>`, { large: true });
}
function reviewDetail(id) {
  const review = state.reviews.find((item) => item.id === id);
  addAudit("reviewer.chen", "expert.review.content.read", review.releaseId, "读取公开候选正文");
  const separated = review.publisher !== "reviewer.chen";
  openModal(`${modalHeader(`审核 ${review.name}`, `v${review.version} · ${review.publisher} · ${review.status}`)}<div class="split wide"><div class="stack"><div class="review-meta"><div class="meta-cell"><div class="meta-label">自动检查</div><div class="meta-value">${esc(review.scan)}</div></div><div class="meta-cell"><div class="meta-label">发布者</div><div class="meta-value">${esc(review.publisher)}</div></div><div class="meta-cell"><div class="meta-label">许可</div><div class="meta-value">${esc(review.license)}</div></div></div><section><h3>候选角色正文</h3><div class="code-block mt-1">${esc(review.roleText)}</div><p class="tiny muted mt-1">读取此正文已写入强访问审计；此处没有 Session transcript 入口。</p></section><div class="diff"><div class="diff-before"><strong>上一公开版</strong><p>仅包含基本角色目标与输出要求。</p></div><div class="diff-after"><strong>候选版本</strong><p>${esc(review.summary)}</p></div></div>${review.rejectionReason ? `<div class="notice bad"><span class="notice-icon">!</span><div><strong>驳回原因</strong><br>${esc(review.rejectionReason)}</div></div>` : ""}</div>
    <div class="stack"><div class="card card-pad"><h3 class="card-title">扫描与质量清单</h3><div class="stack small tiny muted">${review.rules.length ? review.rules.map((rule) => `<p>⚠ ${esc(rule)} · 请核对具体位置与修改建议</p>`).join("") : "<p>✓ 未发现硬阻断项</p>"}<p>✓ 角色目标与边界清晰</p><p>✓ 适用 / 不适用场景完整</p><p>✓ 示例输入与预期要点</p><p>✓ 已知失败模式与工具声明</p></div></div>${review.kind === "official" ? `<div class="notice good"><span class="notice-icon">✓</span><div><strong>官方试跑摘要</strong><br>${esc(review.officialTrial)}</div></div>` : '<div class="notice info"><span class="notice-icon">i</span><div>社区版本按同一简化质量清单审核，不伪造官方试跑证据。</div></div>'}<div class="notice ${separated ? "info" : "warn"}"><span class="notice-icon">${separated ? "i" : "!"}</span><div>${separated ? `发布者 ${esc(review.publisher)} 与审核者 reviewer.chen 已分离。` : "发布者与审核者为同一人，默认禁止自审。"}</div></div></div></div>
    <div class="modal-footer"><button class="btn secondary" data-action="close-modal">关闭</button>${review.status === "in_review" ? `<button class="btn danger-ghost" data-action="review-reject" data-id="${id}">驳回</button><button class="btn" data-action="review-approve" data-id="${id}" ${separated ? "" : "disabled"}>批准公开</button>` : ""}</div>`, { large: true });
}
function officialCreate(expertId = "quality") {
  const latest = latestPublicRelease(expertId);
  const base = latest || metaFor(expertId);
  state.officialDraft = { expertId, name: base.name, version: latest ? nextVersion(latest.version) : "1.0.0", roleText: base.roleText, trial: "隔离 DSH 0.4：3 个示例均完成；人工检查角色目标、边界和输出格式均通过（演示数据）。" };
  openModal(`${modalHeader(latest ? `发布 ${base.name} 新版本` : "新建官方专家", "平台官方候选也需要审核；试跑摘要来自表单声明的隔离验收。")}<div class="stack"><div class="expert-top">${avatar(base)}<div><div class="expert-name">${esc(base.name)}</div><div class="expert-role">官方 role-only 模板</div></div></div><div class="form-grid"><div class="field"><label for="official-name">显示名称</label><input id="official-name" value="${esc(state.officialDraft.name)}"></div><div class="field"><label for="official-version">版本${latest ? `（需高于 v${latest.version}）` : ""}</label><input id="official-version" value="${esc(state.officialDraft.version)}"></div></div><div class="field"><label for="official-role">角色指令</label><textarea id="official-role">${esc(state.officialDraft.roleText)}</textarea></div><div class="card card-pad"><h3 class="card-title">质量检查</h3><div class="choice-grid"><span class="tag good">✓ 目标与边界</span><span class="tag good">✓ 适用场景</span><span class="tag good">✓ 示例与预期</span><span class="tag good">✓ 已知失败模式</span></div></div><div class="field"><label for="official-trial">隔离试跑摘要</label><textarea id="official-trial">${esc(state.officialDraft.trial)}</textarea></div><div class="notice info"><span class="notice-icon">i</span><div>提交后状态为 in_review，需要另一位具备公开审核权限的 Reviewer 批准。Turn 完成不等于回答质量通过。</div></div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn" data-action="official-submit">提交公开审核</button></div>`, { large: true });
}
function revokeModal(releaseId) {
  const item = release(releaseId);
  openModal(`${modalHeader(`安全撤回 ${item.name}`, `单版本 ${item.releaseId} · 与下架不同`)}<div class="stack"><div class="notice bad"><span class="notice-icon">!</span><div><strong>撤回后：</strong><br>• 立即停止该版本新下载、安装和更新<br>• 已同步设备的新召唤失败关闭<br>• 已下载未安装的暂存包也不能继续应用<br>• 历史消息与审计保留，离线未同步设备不能承诺即时生效</div></div><div class="review-meta"><div class="meta-cell"><div class="meta-label">影响版本</div><div class="meta-value">v${esc(item.version)}</div></div><div class="meta-cell"><div class="meta-label">安装投影</div><div class="meta-value">${governance(item.expertId).installations} 个</div></div><div class="meta-cell"><div class="meta-label">审计</div><div class="meta-value">操作者、原因与 requestId</div></div></div><div class="field"><label for="revoke-reason">撤回原因（必填）</label><textarea id="revoke-reason">检测到需要立即停止使用的内容安全问题（演示）。</textarea></div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="revoke-confirm" data-id="${releaseId}">确认安全撤回</button></div>`);
}
function rejectModal(id) {
  openModal(`${modalHeader("驳回公开候选", "给出可修改、可重新提交的具体原因")}<div class="field"><label for="reject-reason">驳回原因（必填）</label><textarea id="reject-reason" placeholder="例如：缺少不适用场景与失败处理说明，请补充后提交新版本。"></textarea></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="reject-confirm" data-id="${id}">确认驳回</button></div>`);
}
function delistReleaseModal(releaseId) {
  const item = release(releaseId);
  if (!["public_published", "private_published"].includes(item.status)) { toast("只有已发布版本可以下架"); return; }
  openModal(`${modalHeader(`下架版本 v${item.version}`, `${item.releaseId} · 只影响此版本的新安装与更新`)}<div class="notice warn"><span class="notice-icon">!</span><div>下架后此版本停止新安装和更新；其他仍公开版本不受影响。已安装且未撤回的副本仍可召唤。若需立即停止使用，请改用“安全撤回”。</div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="delist-release-confirm" data-id="${releaseId}">确认下架此版本</button></div>`);
}
function reportExpert(releaseId) {
  const item = release(releaseId);
  openModal(`${modalHeader(`举报 ${item.name}`, "提交后将进入 Admin「举报与撤回」队列")}<div class="field"><label for="report-reason">举报原因（必填）</label><textarea id="report-reason" placeholder="请说明误导、秘密、侵权或其他公开内容问题。"></textarea></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="report-submit" data-id="${releaseId}">提交举报</button></div>`);
}
function copyExpertId(expertId) {
  const fallback = () => {
    openModal(`${modalHeader("请手动复制 expertId", "当前环境不允许直接写剪贴板，已为你选中下方文本。")}<div class="field"><label for="expert-id-copy">expertId</label><input id="expert-id-copy" value="${esc(expertId)}" readonly></div><div class="modal-footer"><button class="btn" data-action="close-modal">完成</button></div>`);
    const input = $("#expert-id-copy");
    if (input) { input.focus(); input.select(); }
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(expertId).then(() => toast("expertId 已复制，可到桌面专家中心搜索安装"), fallback).catch(fallback);
  } else fallback();
}
function selectChip(channel, installationId) {
  const selectedRevision = currentInstallationRevision(state.installations[installationId]);
  if (channel === "mobile") {
    state.mobileSelected = installationId;
    state.mobileSelectedRevision = selectedRevision;
  } else {
    state.desktopSelected = installationId;
    state.desktopSelectedRevision = selectedRevision;
  }
}
function chipIsStale(installation, selectedRevision) {
  return state.revisionChanged || Boolean(selectedRevision && selectedRevision !== currentInstallationRevision(installation));
}
function summon(installationId) {
  closeModal();
  const check = canSummon(installationId, false);
  if (!check.ok) { toast(check.reason); return; }
  selectChip("desktop", installationId);
  state.desktopPage = "chat";
  render();
  $("#desktop-draft")?.focus();
}
function mobileUse(installationId) {
  closeModal();
  const check = canSummon(installationId, true);
  if (!check.ok) { toast(check.reason); return; }
  selectChip("mobile", installationId);
  state.mobilePage = "chat";
  render();
  $("#mobile-draft")?.focus();
}
function refreshRevisions() {
  if (state.view === "mobile" && !state.remoteDeviceOnline) { toast("远程设备离线，无法刷新；继续展示上次同步的缓存"); return; }
  if (state.view === "desktop" && !state.serverReachable) { toast("Server 离线，无法刷新远程修订"); return; }
  const hadSelectedChip = Boolean(state.desktopSelected || state.mobileSelected);
  for (const installation of Object.values(state.installations)) {
    if (installation.remoteRevision) {
      installation.localRevision = installation.remoteRevision;
      delete installation.remoteRevision;
    }
  }
  state.revisionChanged = false;
  state.mobileRevisionChanged = false;
  state.desktopSelected = null;
  state.mobileSelected = null;
  state.desktopSelectedRevision = null;
  state.mobileSelectedRevision = null;
  state.mobileCacheTime = "17:28";
  if (state.scenario === "revision") state.scenario = "normal";
  render();
  toast(hadSelectedChip ? "已刷新修订；原 chip 已清除，请重新选择后发送" : "已刷新远程修订");
}
function refreshCache() {
  refreshRevisions();
}
function sendMessage(channel) {
  const mobile = channel === "mobile";
  const selectedId = mobile ? state.mobileSelected : state.desktopSelected;
  const draftKey = mobile ? "mobileDraft" : "desktopDraft";
  const selectedKey = mobile ? "mobileSelected" : "desktopSelected";
  const messagesKey = mobile ? "mobileMessages" : "desktopMessages";
  const text = state[draftKey].trim();
  if (!text) { toast("请输入消息内容"); return; }
  if (mobile && !state.remoteDeviceOnline) { toast("远程 DSH 离线，不能发送"); return; }
  let expert = null;
  let installation = null;
  if (selectedId) {
    const selectedRevision = mobile ? state.mobileSelectedRevision : state.desktopSelectedRevision;
    if (selectedRevision && selectedRevision !== currentInstallationRevision(state.installations[selectedId])) { toast("远程 revision 已变化，草稿与 chip 已保留；请刷新后重选"); render(); return; }
    const check = canSummon(selectedId, mobile);
    if (!check.ok) { toast(check.reason); return; }
    if (state.revisionChanged) { toast("远程 revision 已变化，草稿与 chip 已保留；请刷新后重选"); render(); return; }
    installation = state.installations[selectedId];
    expert = release(installation.releaseId);
  }
  const messages = state[messagesKey];
  messages.push({ who: "user", text, expert: expert?.name });
  state[draftKey] = "";
  state[selectedKey] = null;
  if (mobile) state.mobileSelectedRevision = null;
  else state.desktopSelectedRevision = null;
  const reply = { messageKey: uid("msg"), who: "assistant", text: expert ? "DSH 已接受本次专家消息，正在核验内部角色注入。" : "远程 DSH 已接受普通消息并返回结果。", evidence: expert ? "accepted" : null };
  messages.push(reply);
  render();
  if (!expert) return;
  setTimeout(() => {
    reply.evidence = "injected";
    reply.text = `已核验“${expert.name}”的 provider 与角色正文注入，正在执行。`;
    updateReply(reply);
  }, 250);
  setTimeout(() => {
    reply.evidence = "completed";
    reply.text = mobile ? `远程 DSH 已使用“${expert.name}”完成本次角色指令。手机只负责发起与展示结果。` : `已使用“${expert.name}”完成本次角色指令。`;
    updateReply(reply);
  }, 650);
}
function navigate(page, target) {
  if (page === "desktop") state.desktopPage = target;
  if (page === "mobile") state.mobilePage = target;
  if (page === "admin") state.adminPage = target;
  render();
}
function applyScenario(value) {
  closeModal();
  state.scenario = value;
  state.serverReachable = value !== "offline";
  state.remoteDeviceOnline = value !== "offline";
  state.revisionChanged = value === "revision";
  for (const installation of Object.values(state.installations)) {
    if (value === "revision") installation.remoteRevision = `${installation.localRevision}_next`;
    else delete installation.remoteRevision;
  }
  state.conflict = value === "conflict";
  state.scanError = value === "scan-error";
  state.demoRevokedReleaseId = value === "revoked" ? "rel-product-210" : null;
  render();
}

// Global controls and keyboard behavior.
$$('[data-view]').forEach((button) => button.addEventListener("click", () => { closeModal(); state.view = button.dataset.view; state.theme = state.viewThemes[state.view]; render(); }));
$("#scenario").addEventListener("change", (event) => applyScenario(event.target.value));
$("#theme-toggle").addEventListener("click", () => { state.theme = state.theme === "light" ? "dark" : "light"; state.viewThemes[state.view] = state.theme; render(); });
$("#reset-demo").addEventListener("click", () => { closeModal(); state = freshState(); render(); toast("已重置全部演示状态"); });
document.addEventListener("change", (event) => {
  if (event.target.id === "current-device") { state.currentDevice = event.target.value; state.desktopSelected = null; state.desktopSelectedRevision = null; render(); }
  if (event.target.id === "catalog-source") { state.catalogFilter.source = event.target.value; render(); }
  if (event.target.id === "catalog-status") { state.catalogFilter.status = event.target.value; render(); }
});
const composingInputs = new Set();
function restoreInputSelection(id, start, end) {
  const node = document.getElementById(id);
  if (!node) return;
  node.focus();
  if (typeof start === "number" && typeof end === "number") node.setSelectionRange(start, end);
}
function renderSearchWithSelection(id, start, end) {
  if (id === "picker-query") summonPicker(state.view === "mobile");
  else render();
  restoreInputSelection(id, start, end);
}
document.addEventListener("compositionstart", (event) => { composingInputs.add(event.target.id); });
document.addEventListener("compositionend", (event) => {
  composingInputs.delete(event.target.id);
  renderSearchWithSelection(event.target.id, event.target.selectionStart, event.target.selectionEnd);
});
document.addEventListener("input", (event) => {
  const id = event.target.id;
  const selectionStart = event.target.selectionStart;
  const selectionEnd = event.target.selectionEnd;
  if (id === "desktop-draft") state.desktopDraft = event.target.value;
  if (id === "mobile-draft") state.mobileDraft = event.target.value;
  if (id === "catalog-query") state.catalogFilter.q = event.target.value;
  if (id === "mobile-expert-query") state.mobileExpertQuery = event.target.value;
  if (id === "picker-query") state.pickerQuery = event.target.value;
  if (state.publish) {
    if (id === "publish-version") state.publish.version = event.target.value;
    if (id === "publish-category") state.publish.category = event.target.value;
    if (id === "publish-scenarios") state.publish.scenarios = event.target.value;
    if (id === "publish-license") state.publish.license = event.target.value;
    if (id === "publish-example") state.publish.example = event.target.value;
    if (id === "publish-notes") state.publish.notes = event.target.value;
    if (id === "publish-role") { state.publish.roleText = event.target.value; state.publish.scanStatus = "pending"; }
    if (id === "publish-confirm") { state.publish.confirmed = event.target.checked; renderPublishWizard(); }
  }
  if (state.officialDraft) {
    if (id === "official-name") state.officialDraft.name = event.target.value;
    if (id === "official-version") state.officialDraft.version = event.target.value;
    if (id === "official-role") state.officialDraft.roleText = event.target.value;
    if (id === "official-trial") state.officialDraft.trial = event.target.value;
  }
  if (!composingInputs.has(id) && ["catalog-query", "mobile-expert-query", "picker-query"].includes(id)) renderSearchWithSelection(id, selectionStart, selectionEnd);
});
document.addEventListener("keydown", (event) => {
  const root = $("#modal-root");
  if (event.key === "Escape" && !root.hidden) { closeModal(); return; }
  if (event.key === "Tab" && !root.hidden) {
    const focusable = $$('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex="0"]', root).filter((node) => node.offsetParent !== null);
    if (!focusable.length) { event.preventDefault(); return; }
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  }
});
$("#modal-root").addEventListener("click", (event) => { if (event.target.id === "modal-root") closeModal(); });

// Prototype actions only; no network, filesystem, DSH or Server calls.
document.addEventListener("click", (event) => {
  const nav = event.target.closest("[data-nav]");
  if (nav) { closeModal(); navigate(nav.dataset.nav, nav.dataset.target); return; }
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  const id = button.dataset.id;
  switch (action) {
    case "close-modal": closeModal(); break;
    case "expert-detail": expertDetail(id); break;
    case "mobile-public-detail": mobilePublicDetail(id); break;
    case "install": installPlan(id); break;
    case "install-conflict-choice": state.install.keepBoth = button.dataset.value === "keep"; renderInstallModal(); break;
    case "install-next": {
      const check = canInstall(state.install.releaseId);
      if (state.install.step < 5 && !check.ok) { toast(check.reason); renderInstallModal(); break; }
      if (state.install.step === 0 && state.install.keepBoth === false) { closeModal(); break; }
      state.install.step += 1;
      if (state.install.step === 5) {
        const item = release(state.install.releaseId);
        const installationId = uid(`ins_${state.currentDevice}`);
        const localName = state.conflict ? `${item.name === "产品经理" ? "product-manager" : item.expertId}-src8` : item.expertId;
        state.installations[installationId] = { installationId, expertId: item.expertId, releaseId: item.releaseId, deviceId: state.currentDevice, localName, localRevision: `${item.revision}_${localName}`, origin: item.visibility === "private" ? "private" : item.publisherKind === "official" ? "official" : "public", state: "ready" };
        governance(item.expertId).installations += 1;
        addAudit("owner.demo", "expert.install.ready", item.releaseId, `安装到 ${deviceName()}`);
      }
      renderInstallModal();
      break;
    }
    case "install-summon": {
      const installation = Object.values(state.installations).find((item) => item.releaseId === id && item.deviceId === state.currentDevice);
      summon(installation.installationId);
      break;
    }
    case "summon": summon(id); break;
    case "summon-picker": summonPicker(false); break;
    case "mobile-picker": summonPicker(true); break;
    case "mobile-use": mobileUse(id); break;
    case "remove-desktop-expert": state.desktopSelected = null; state.desktopSelectedRevision = null; render(); break;
    case "remove-mobile-expert": state.mobileSelected = null; state.mobileSelectedRevision = null; render(); break;
    case "desktop-send": sendMessage("desktop"); break;
    case "mobile-send": sendMessage("mobile"); break;
    case "publish": publishWizard(id, button.dataset.version, button.dataset.visibility || "private", Boolean(button.dataset.visibility)); break;
    case "publish-visibility": state.publish.visibility = button.dataset.value; renderPublishWizard(); break;
    case "publish-next": {
      if (state.publish.step === 1 && !/^\d+\.\d+\.\d+$/.test(state.publish.version)) { toast("版本需使用 x.y.z 形式"); break; }
      if (state.publish.step === 1 && Object.values(state.releases).some((item) => item.localSourceId === state.publish.localId && item.visibility === state.publish.visibility && item.version === state.publish.version)) { toast("该版本已存在，请递增版本号后再发布"); break; }
      state.publish.step += 1;
      renderPublishWizard();
      break;
    }
    case "publish-back": state.publish.step -= 1; renderPublishWizard(); break;
    case "publish-rescan": state.publish.scanStatus = "passed"; state.publish.roleText = state.publish.roleText.replace(/token|secret|密钥/ig, "已移除敏感内容"); renderPublishWizard(); toast("已修正示例文本并重新扫描"); break;
    case "publish-done": publishDone(); break;
    case "update": updateWizard(id); break;
    case "update-confirm": {
      const installation = state.installations[id];
      const target = latestUpdate(installation);
      const check = canInstall(target.releaseId);
      if (!check.ok) { toast(`更新已停止：${check.reason}`); closeModal(); break; }
      const previous = installation.releaseId;
      installation.releaseId = target.releaseId;
      installation.localRevision = `${target.revision}_${installation.localName}`;
      if (state.desktopSelected === id) state.desktopSelectedRevision = installation.localRevision;
      if (state.mobileSelected === id) state.mobileSelectedRevision = installation.localRevision;
      addAudit("owner.demo", "expert.install.update", target.releaseId, `从 ${previous} 更新`);
      closeModal(); render(); toast(`已更新至 v${target.version}；旧版本在切换前保持可用`);
      break;
    }
    case "uninstall": {
      const installation = state.installations[id];
      const item = release(installation.releaseId);
      openModal(`${modalHeader(`卸载 ${item.name}`, "只影响当前 DSH，不删除 Server 发布版本或历史消息")}<p class="tiny muted">卸载后该专家将从当前设备的可召唤列表移除，已选 chip 同步失效。你可以稍后重新安装同一发布版本。</p><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="uninstall-confirm" data-id="${id}">确认卸载</button></div>`);
      break;
    }
    case "uninstall-confirm": {
      const installation = state.installations[id];
      const expertId = installation.expertId;
      delete state.installations[id];
      governance(expertId).installations = Math.max(0, governance(expertId).installations - 1);
      if (state.desktopSelected === id) { state.desktopSelected = null; state.desktopSelectedRevision = null; }
      if (state.mobileSelected === id) { state.mobileSelected = null; state.mobileSelectedRevision = null; }
      closeModal(); render(); toast("已从当前 DSH 卸载；历史消息未删除，已选 chip 已清除");
      break;
    }
    case "delist-publication": {
      const item = release(id);
      if (!['private_published', 'public_published'].includes(item.status) || item.publisher !== "owner.demo") { toast("只有本人已发布版本可以下架"); break; }
      openModal(`${modalHeader(item.visibility === "private" ? "停止分享" : "下架公开版本", "只停止新下载与新安装，不远程删除已安装副本")}<p class="tiny muted">已安装且未安全撤回的副本仍可继续召唤，界面会明确显示“已下架”。</p><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="delist-publication-confirm" data-id="${id}">确认</button></div>`);
      break;
    }
    case "delist-publication-confirm": {
      const item = release(id);
      if (!['private_published', 'public_published'].includes(item.status) || item.publisher !== "owner.demo") { toast("只有本人已发布版本可以下架"); closeModal(); break; }
      item.status = "delisted";
      resolveReports(id, "delisted");
      addAudit("owner.demo", "expert.release.delist", id, "发布者停止分享");
      closeModal(); render(); toast("已停止新下载与安装；公开目录同步生效");
      break;
    }
    case "use-example": {
      const installed = installationFor(release(id).expertId, state.view === "mobile" ? "macbook" : state.currentDevice);
      if (!installed || !canSummon(installed.installationId, state.view === "mobile").ok) { closeModal(); toast("请先在目标 DSH 安装并验证后，再回填召唤草稿"); break; }
      if (state.view === "mobile") { selectChip("mobile", installed.installationId); state.mobilePage = "chat"; state.mobileDraft = release(id).example; }
      else { selectChip("desktop", installed.installationId); state.desktopPage = "chat"; state.desktopDraft = release(id).example; }
      closeModal(); render();
      if (state.view === "mobile") $("#mobile-draft")?.focus(); else $("#desktop-draft")?.focus();
      break;
    }
    case "refresh-cache": refreshCache(); break;
    case "review-detail": reviewDetail(id); break;
    case "review-approve": {
      const review = state.reviews.find((item) => item.id === id);
      const target = release(review.releaseId) || (state.releases[review.releaseId] = { ...clone(review), visibility: "public", publisherKind: review.kind });
      if (review.status !== "in_review") { toast("该候选已完成审核，不能重复决定"); closeModal(); break; }
      if (review.publisher === "reviewer.chen") { toast("默认禁止发布者自审"); closeModal(); break; }
      if (isRevoked(review.releaseId) || governance(review.expertId).status !== "listed") { toast("谱系已下架或撤回，不能批准公开"); closeModal(); break; }
      target.status = "public_published";
      review.status = "public_published";
      state.releases[review.releaseId].publicDisplay = true;
      addAudit("reviewer.chen", "expert.review.approve", review.releaseId, "质量与扫描审核通过");
      closeModal(); render(); toast(`v${review.version} 已进入公开目录；原候选字节未修改`);
      break;
    }
    case "review-reject": rejectModal(id); break;
    case "reject-confirm": {
      const reason = $("#reject-reason").value.trim();
      if (!reason) { toast("请填写可操作的驳回原因"); break; }
      const review = state.reviews.find((item) => item.id === id);
      if (review.status !== "in_review") { toast("该候选已完成审核"); closeModal(); break; }
      review.status = "rejected";
      review.rejectionReason = reason;
      const target = release(review.releaseId) || (state.releases[review.releaseId] = { ...clone(review), visibility: "public", publisherKind: review.kind });
      target.status = "rejected";
      target.rejectionReason = reason;
      addAudit("reviewer.chen", "expert.review.reject", review.releaseId, reason);
      closeModal(); render(); toast("已驳回；作者需创建新版本重新提交");
      break;
    }
    case "official-create": officialCreate("quality"); break;
    case "official-new-version": officialCreate(id); break;
    case "official-submit": {
      const draft = state.officialDraft;
      const latest = latestPublicRelease(draft.expertId);
      if (!draft.name.trim() || !draft.roleText.trim() || !draft.trial.trim()) { toast("名称、角色指令和试跑摘要均不能为空"); break; }
      if (!/^\d+\.\d+\.\d+$/.test(draft.version) || (latest && compareVersions(draft.version, latest.version) <= 0)) { toast("新版本号必须高于当前公开版本"); break; }
      const releaseId = uid("cand-official");
      const review = { id: uid("review"), releaseId, expertId: draft.expertId, name: draft.name, version: draft.version, publisher: "publisher.owner", kind: "official", status: "in_review", scan: "全部通过", summary: "官方候选与隔离试跑摘要", roleText: draft.roleText, officialTrial: draft.trial, avatar: latest?.avatar || metaFor(draft.expertId).avatar, desc: latest?.desc || metaFor(draft.expertId).desc, category: latest?.category || metaFor(draft.expertId).category, scenarios: latest?.scenarios || metaFor(draft.expertId).scenarios, license: "CC-BY-4.0", example: latest?.example || metaFor(draft.expertId).example, revision: `${draft.version}_official`, rules: [] };
      state.releases[releaseId] = { ...clone(review), visibility: "public", publisherKind: "official" };
      state.reviews.unshift(review);
      addAudit("publisher.owner", "expert.official.submit", releaseId, "提交官方候选");
      state.officialDraft = null;
      closeModal(); state.adminPage = "reviews"; render(); toast("官方候选已提交，等待另一位 Reviewer 审核");
      break;
    }
    case "admin-delisting": {
      const item = metaFor(id);
      openModal(`${modalHeader(`下架整个 ${item.name} 谱系`, "停止该谱系所有版本的新安装和更新，但不是安全撤回")}<div class="notice warn"><span class="notice-icon">!</span><div>下架后该谱系所有版本停止新装与更新；已经安装且未撤回的副本仍可召唤。下架后仍可执行安全撤回。</div></div><div class="modal-footer"><button class="btn secondary" data-action="close-modal">取消</button><button class="btn danger" data-action="admin-delisting-confirm" data-id="${id}">确认下架谱系</button></div>`);
      break;
    }
    case "admin-delisting-confirm": {
      if (governance(id).status !== "listed") { closeModal(); toast("该谱系已下架，无需重复操作"); break; }
      governance(id).status = "delisted";
      for (const item of Object.values(state.releases).filter((entry) => entry.expertId === id)) resolveReports(item.releaseId, "delisted");
      addAudit("reviewer.chen", "expert.catalog.delist", id, "整谱系下架");
      closeModal(); render(); toast("已下架谱系：停止所有版本新装与更新");
      break;
    }
    case "delist-release": delistReleaseModal(id); break;
    case "delist-release-confirm": {
      const item = release(id);
      if (!['public_published', 'private_published'].includes(item.status)) { toast("只有已发布版本可以下架"); closeModal(); break; }
      item.status = "delisted";
      resolveReports(id, "delisted");
      addAudit("reviewer.chen", "expert.release.delist", id, `下架 v${item.version}`);
      closeModal(); render(); toast(`v${item.version} 已下架；其他版本不受影响`);
      break;
    }
    case "admin-revoke": revokeModal(id); break;
    case "revoke-confirm": {
      const reason = $("#revoke-reason").value.trim();
      if (!reason) { toast("请填写撤回原因"); break; }
      const item = release(id);
      if (item.revoked || isRevoked(id)) { closeModal(); toast("该版本已安全撤回，撤回记录不可修改"); break; }
      item.revoked = true;
      item.revokeReason = reason;
      resolveReports(id, "revoked");
      addAudit("reviewer.chen", "expert.release.revoke", id, reason);
      closeModal(); render(); toast("已安全撤回：该版本不可安装、更新或发起新召唤");
      break;
    }
    case "report-expert": reportExpert(id); break;
    case "report-submit": {
      const reason = $("#report-reason").value.trim();
      if (!reason) { toast("请填写举报原因"); break; }
      const item = release(id);
      state.reportCounter += 1;
      state.reports.unshift({ id: `report-${state.reportCounter}`, expertId: item.expertId, releaseId: item.releaseId, reason, level: "待复核" });
      addAudit("owner.demo", "expert.report.submit", id, reason);
      closeModal(); toast("举报已提交，可在 Admin「举报与撤回」中处理");
      break;
    }
    case "report-dismiss": {
      const report = state.reports.find((item) => item.id === id);
      report.resolution = "dismissed";
      report.resolvedAt = new Date().toISOString();
      addAudit("reviewer.chen", "expert.report.dismiss", report.releaseId, "复核后忽略举报");
      render(); toast("举报已忽略并记录处理结果");
      break;
    }
    case "copy-expert-id": copyExpertId(id); break;
    case "clear-catalog-filter": state.catalogFilter = { q: "", source: "all", status: "all" }; render(); break;
    case "picker-create": closeModal(); state.view = "desktop"; state.desktopPage = "local"; render(); break;
    case "picker-discover": closeModal(); state.view = state.view === "mobile" ? "mobile" : "desktop"; state.mobilePage = "discover"; state.desktopPage = "discover"; render(); break;
    case "confirm-ownership": {
      const local = state.localExperts[id];
      local.ownership = "confirmed";
      const installationId = uid("ins_local");
      const privateReleaseId = uid("rel_local");
      state.releases[privateReleaseId] = { releaseId: privateReleaseId, expertId: id, name: local.name, role: local.role, avatar: local.avatar, version: "1.0.0", visibility: "private", publisherKind: "user", publisher: "owner.demo", status: "private_published", desc: local.desc, category: local.category, scenarios: local.scenarios, license: local.license, roleText: local.roleText, example: local.example, revision: local.revision };
      state.installations[installationId] = { installationId, expertId: id, releaseId: privateReleaseId, deviceId: "macbook", localName: id, localRevision: local.revision, origin: "local", state: "ready" };
      state.governance[id] = { status: "listed", installations: 1 };
      render(); toast("已确认归属并生成本地投影，未上传 Server");
      break;
    }
    case "refresh-catalog": render(); toast("目录已刷新；当前聊天 chip 保持不变"); break;
    case "refresh-revisions": refreshRevisions(); break;
    case "refresh-reviews": render(); toast("审核队列已刷新（演示）"); break;
    case "export-audit": toast("已生成脱敏审计导出（演示，未下载文件）"); break;
    case "create-local": toast("创建本机专家流程沿用现有 AI 创建能力（演示）"); break;
    case "connection-tab": toast("连接与授权沿用当前 DSH Connect 页面（本原型聚焦专家）"); break;
    case "edit-local": toast("编辑只改变本机草稿，不会自动同步已发布版本"); break;
    default: toast("该演示动作已记录");
  }
});

render();

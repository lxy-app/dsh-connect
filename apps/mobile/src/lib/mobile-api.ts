import type {
  MobileAccessOverview,
  MobileAgentPreset,
  MobileDesktopAccess,
  MobileAttachment,
  MobileDevice,
  MobileInteraction,
  MobileInteractionAnswer,
  MobileInteractionQuestion,
  MobileMeResponse,
  MobileMessage,
  MobileMessageContent,
  MobileTurnInfo,
  MobileMessageFeedback,
  MobileMessageFeedbackCategory,
  MobileMessageFeedbackRating,
  MobileGeneratedExpertList,
  MobileGeneratedExpertSelection,
  MobileModelBadge,
  MobileModelCatalogFailure,
  MobileModelCatalogModel,
  MobileModelProviderGroup,
  MobileModelReasoning,
  MobileModelReasoningEffort,
  MobileModelSelection,
  MobileModelSelectInput,
  MobileModelSelectResult,
  MobileOwnedDeviceList,
  MobilePlatform,
  MobileSession,
  MobileSessionCreateResult,
  MobileSessionList,
  MobileSessionModelCatalog,
  MobileSessionPreset,
  MobileSessionResponse,
  MobileSessionSyncResult,
  MobileTranscript,
  MobileSpeechAsrStart,
  MobileSpeechCatalog,
  MobileSpeechPlaybackNext,
  MobileSpeechPlaybackStart,
  MobileSpeechScope,
  MobileSpeechTarget,
  MobileSpeechTranscript,
  MobileUser,
  MobileWorkspaceList,
  MobileWorkspaceSummary,
} from '@shared/types/mobile';
import { fromByteArray } from 'base64-js';

import { readSessionQueue, type QueueAction } from '@shared/lib/session-queue';
import { readMobileExpertDisplay } from '@shared/lib/expert-message';
import { readGeneratedExpertList, readMobileExpertRejection } from '@shared/lib/generated-expert';
import { isApprovalDetail, isFixedApprovalQuestion, readInteractionApproval } from '@shared/lib/interaction-approval';
import {
  normalizeMessageFeedbackNote,
  readMobileMessageFeedback,
  readMobileMessageFeedbackList,
} from '@shared/lib/message-feedback';

export function getSessionQueue(serverUrl: string, accessToken: string, sessionId: string, scope: { deviceId: string; workspaceId: string }) {
  return readSessionQueue((cursor) => {
    const query = new URLSearchParams(scope);
    if (cursor) {
      query.set('itemId', cursor.itemId);
      query.set('revision', cursor.revision);
      query.set('offset', String(cursor.offset));
    }
    return requestJSON(serverUrl, `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/queue?${query.toString()}`, { method: 'GET', accessToken });
  });
}

export async function updateSessionQueue(serverUrl: string, accessToken: string, sessionId: string, input: {
  deviceId: string; workspaceId: string; requestId: string; itemId: string; action: QueueAction;
}) {
  const result = await requestJSON(serverUrl, `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/queue`, {
    method: 'POST', accessToken, body: input,
  });
  if (!isRecord(result) || result.accepted !== true) throw invalidResponse();
}

const API_TIMEOUT_MS = 15_000;
// Session aggregation may wait for a desktop command up to 15 seconds before
// returning partial results. Leave room for Server processing and mobile RTT.
const SESSION_LIST_TIMEOUT_MS = 25_000;
const ATTACHMENT_UPLOAD_TIMEOUT_MS = 120_000;

export class MobileApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(code: string, message: string, status = 0, retryable = false) {
    super(message);
    this.name = 'MobileApiError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

type LoginDeviceInput = {
  serverUrl: string;
  email: string;
  password: string;
  deviceName: string;
  platform: MobilePlatform;
  appVersion: string;
};

/** Absolute URL for one attachment's bytes; the phone never sends a path. */
export function buildAttachmentUrl(serverUrl: string, attachmentId: string): string {
  const base = normalizeServerUrl(serverUrl).replace(/\/+$/, '');
  return `${base}/v1/mobile/attachments/${encodeURIComponent(attachmentId)}`;
}

/** Absolute URL for the Server-owned PDF derivative of an Office attachment. */
export function buildAttachmentPreviewUrl(serverUrl: string, attachmentId: string): string {
  return `${buildAttachmentUrl(serverUrl, attachmentId)}/preview`;
}

export function normalizeServerUrl(raw: string): string {
  const value = raw.trim();
  if (!value) {
    throw new MobileApiError('invalid_server_url', '请输入 Server 地址。');
  }
  if (value.length > 512) {
    throw new MobileApiError('invalid_server_url', 'Server 地址过长。');
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new MobileApiError('invalid_server_url', 'Server 地址格式不正确，请包含 http:// 或 https://。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MobileApiError('invalid_server_url', 'Server 地址只支持 http:// 或 https://。');
  }
  if (!parsed.hostname) {
    throw new MobileApiError('invalid_server_url', 'Server 地址缺少主机名。');
  }
  if (parsed.username || parsed.password) {
    throw new MobileApiError('invalid_server_url', 'Server 地址不能包含账号或密码。');
  }
  if (parsed.search || parsed.hash) {
    throw new MobileApiError('invalid_server_url', 'Server 地址不能包含查询参数或片段。');
  }

  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path === '/' ? '' : path}`;
}

export function isUnauthorizedError(error: unknown): boolean {
  return error instanceof MobileApiError && error.code === 'unauthorized';
}

export function describeMobileApiError(error: unknown): string {
  if (!(error instanceof MobileApiError)) {
    return '操作失败，请稍后重试。';
  }
  switch (error.code) {
    case 'invalid_server_url':
      return error.message;
    case 'network_error':
      return '无法连接 Server，请检查地址、网络和 TLS 配置。';
    case 'timeout':
      return '连接 Server 超时，请检查网络后重试。';
    case 'rate_limited':
      return '登录尝试过多，请稍后重试。';
    case 'unauthorized':
      return '登录凭据无效或已过期，请重新登录。';
    case 'forbidden':
      return '没有执行此操作的权限，或账号访问策略未允许该桌面或工作区。';
    case 'not_found':
      if (error.message === 'attachment upload is disabled') {
        return '服务端已关闭附件上传，请管理员将附件模式设为 readwrite。';
      }
      return 'Server 上找不到该用户、设备或访问授权。';
    case 'device_offline':
      return '桌面离线，暂时无法执行此操作。请确认 DSH 和 Connector 在线。';
    case 'command_timeout':
      return '桌面响应超时，请稍后重试。';
    case 'model_unavailable':
      return '所选模型或推理强度当前不可用，请刷新目录后重新选择。';
    case 'session_migration_required':
      return '这个会话需要先在桌面 DSH 中打开并完成迁移，之后才能切换模型。';
    case 'conflict':
      return '状态已变化，请刷新后重试。';
    case 'idempotency_conflict':
      return '相同请求标识已用于其他内容，请返回后重新进入本页。';
    case 'method_not_found':
    case 'method_not_supported':
    case 'unsupported_method':
      return '桌面 Connector 版本较旧，未提供这项能力。请重启 DSH 桌面以加载最新 Connector，或更新 DSH Connect 插件。';
    case 'workspace_forbidden':
    case 'workspace_mismatch':
      return '这个会话不在当前账号被授权的工作区内。请检查账号访问策略。';
    case 'permission_denied':
      return '桌面 Connector 当前未开放这项动作。请联系管理员检查账号访问策略。';
    case 'expert_not_installed':
      return '目标桌面未安装这个专家版本，请安装后重新选择，不会降级为普通指令。';
    case 'expert_version_conflict':
      return '专家版本或摘要已变化，请刷新列表并重新选择。';
    case 'expert_revoked_known':
      return '这个专家版本已撤回，请选择其他版本或明确切回普通助手。';
    case 'expert_dependency_missing':
      return '专家所需能力尚未在桌面就绪，请桌面所有者处理后重试。';
    case 'expert_dependency_unsupported':
      return '第一阶段仅支持无 Skill/MCP 依赖的纯角色专家。';
    case 'expert_mcp_unavailable':
      return '这个专家需要当前不可用的 MCP 能力，手机端不能绕过该限制。';
    case 'expert_switch_busy':
      return '当前 Turn 或队列尚不允许切换专家，请等待空闲后重试。';
    case 'expert_selection_unknown':
    case 'outcome_unknown':
      return '专家指令结果尚不确定，请保持原选择和内容按原请求重试，或到桌面核对。';
    case 'expert_unsupported_host':
      return '目标 DSH 或 Connector 不支持专家运行，请更新桌面组件。';
    case 'expert_changed':
      return '专家版本已变化或被删除，未发送；请重新选择专家。';
    case 'expert_unavailable':
      return '当前无法确认专家可用，未发送；请稍后重试或重新选择专家。';
    case 'unsupported_content':
      return '专家指令当前仅支持文本。请移除附件，或取消专家切换后使用普通指令。';
    case 'invalid_request':
      return '请求信息不完整或格式不正确。';
    case 'invalid_response':
      return 'Server 返回了无法识别的响应。';
    case 'payload_too_large':
      return '请求内容过大。';
    case 'speech_unavailable':
      return '桌面 DSH 语音能力未启用或当前 Provider 尚未就绪。';
    case 'speech_sign_in_required':
      return '桌面 DSH 尚未登录或未配置 API Key，请由桌面所有者处理。';
    case 'speech_api_key_invalid':
      return '桌面 DSH 的语音凭据不可用，请由桌面所有者检查配置。';
    case 'speech_quota_exceeded':
      return '桌面 DSH 语音额度不足，请改用其他语音服务或稍后重试。';
    case 'speech_audio_too_large':
      return '录音或音频响应超过桌面语音上限，请缩短录音后重试。';
    case 'speech_upload_not_found':
    case 'speech_playback_not_found':
      return '语音操作已结束或桌面连接已重置，请重新开始。';
    case 'speech_message_not_found':
      return '这条回复已不能通过桌面 DSH 朗读。';
    case 'speech_empty':
      return '这条回复没有可朗读的内容。';
    case 'speech_transcription_failed':
      return '桌面 DSH 语音识别失败，请稍后重试。';
    case 'speech_synthesis_failed':
      return '桌面 DSH 语音播报失败，请稍后重试。';
    case 'internal_error':
      return 'Server 内部错误，请稍后重试。';
    default:
      return error.message || '操作失败，请稍后重试。';
  }
}

export async function loginMobileDevice(input: LoginDeviceInput): Promise<MobileSessionResponse> {
  const serverUrl = normalizeServerUrl(input.serverUrl);
  const payload = await requestJSON(serverUrl, '/v1/mobile/auth/login', {
    method: 'POST',
    body: {
      email: input.email.trim(),
      password: input.password,
      deviceName: input.deviceName,
      platform: input.platform,
      appVersion: input.appVersion,
    },
  });
  return parseSessionResponse(payload);
}

export async function refreshMobileSession(
  serverUrl: string,
  refreshToken: string,
): Promise<MobileSessionResponse> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/auth/refresh', {
    method: 'POST',
    body: { refreshToken },
  });
  return parseSessionResponse(payload);
}

export async function getMobileIdentity(
  serverUrl: string,
  accessToken: string,
): Promise<MobileMeResponse> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/me', {
    method: 'GET',
    accessToken,
  });
  return parseMeResponse(payload);
}

export async function logoutMobileDevice(serverUrl: string, accessToken: string): Promise<void> {
  await request(serverUrl, '/v1/mobile/auth/logout', {
    method: 'POST',
    accessToken,
  });
}

export async function getMobileAccessOverview(
  serverUrl: string,
  accessToken: string,
): Promise<MobileAccessOverview> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/access', {
    method: 'GET',
    accessToken,
  });
  return parseAccessOverview(payload);
}

export async function getMobileOwnedDevices(
  serverUrl: string,
  accessToken: string,
): Promise<MobileOwnedDeviceList> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/devices', {
    method: 'GET',
    accessToken,
  });
  return parseOwnedDevices(payload);
}

export async function getMobileInteractions(
  serverUrl: string,
  accessToken: string,
  filter: { deviceId?: string; sessionId?: string } = {},
): Promise<MobileInteraction[]> {
  const query = new URLSearchParams();
  if (filter.deviceId) query.set('deviceId', filter.deviceId);
  if (filter.sessionId) query.set('sessionId', filter.sessionId);
  const encoded = query.toString();
  const payload = await requestJSON(serverUrl, `/v1/mobile/interactions${encoded ? `?${encoded}` : ''}`, {
    method: 'GET',
    accessToken,
  });
  if (!isRecord(payload) || !Array.isArray(payload.interactions)) throw invalidResponse();
  return payload.interactions.map(parseInteraction);
}

export async function decideMobileInteraction(
  serverUrl: string,
  accessToken: string,
  interactionId: string,
  input: { requestId: string; decision?: 'allow-once' | 'reject'; answers?: MobileInteractionAnswer[] },
): Promise<void> {
  await request(serverUrl, `/v1/mobile/interactions/${encodeURIComponent(interactionId)}/decision`, {
    method: 'POST',
    accessToken,
    body: input,
  });
}

export async function getMobileWorkspaces(
  serverUrl: string,
  accessToken: string,
): Promise<MobileWorkspaceList> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/workspaces', {
    method: 'GET',
    accessToken,
  });
  return parseWorkspaceList(payload);
}

export async function getMobileSessions(
  serverUrl: string,
  accessToken: string,
  filter: { deviceId?: string; workspaceId?: string; limit?: number; cursor?: string; status?: 'running' | 'idle'; query?: string } = {},
): Promise<MobileSessionList> {
  const query = new URLSearchParams();
  if (filter.deviceId) query.set('deviceId', filter.deviceId);
  if (filter.workspaceId) query.set('workspaceId', filter.workspaceId);
  // Paging is opt-in: without `limit` the Server returns the full aggregate.
  if (filter.limit !== undefined) query.set('limit', String(filter.limit));
  if (filter.cursor) query.set('cursor', filter.cursor);
  if (filter.status) query.set('status', filter.status);
  if (filter.query) query.set('query', filter.query);
  const encoded = query.toString();
  const suffix = encoded ? `?${encoded}` : '';
  const payload = await requestJSON(serverUrl, `/v1/mobile/sessions${suffix}`, {
    method: 'GET',
    accessToken,
    timeoutMs: SESSION_LIST_TIMEOUT_MS,
  });
  return parseSessionList(payload);
}

export async function createMobileSession(
  serverUrl: string,
  accessToken: string,
  input: { requestId: string; deviceId: string; workspaceId: string; agentPreset?: MobileAgentPreset },
): Promise<MobileSessionCreateResult> {
  const payload = await requestJSON(serverUrl, '/v1/mobile/sessions', {
    method: 'POST',
    accessToken,
    body: input,
  });
  return parseSessionCreate(payload);
}

export async function getMobileTranscript(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { deviceId: string; workspaceId: string; cursor?: string; limit?: number },
): Promise<MobileTranscript> {
  const query = new URLSearchParams({
    deviceId: input.deviceId,
    workspaceId: input.workspaceId,
  });
  if (input.cursor) query.set('cursor', input.cursor);
  if (input.limit) query.set('limit', String(input.limit));
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/messages?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  return parseTranscript(payload);
}

export async function getMobileSessionSync(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { deviceId: string; workspaceId: string; afterSeq?: number; limit?: number },
): Promise<MobileSessionSyncResult> {
  const query = new URLSearchParams({ deviceId: input.deviceId, workspaceId: input.workspaceId });
  if (input.afterSeq !== undefined) query.set('afterSeq', String(input.afterSeq));
  if (input.limit !== undefined) query.set('limit', String(input.limit));
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/sync?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  return parseSessionSync(payload);
}

export async function getSessionPreset(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { deviceId: string; workspaceId: string },
): Promise<MobileSessionPreset> {
  const query = new URLSearchParams({
    deviceId: input.deviceId,
    workspaceId: input.workspaceId,
  });
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/preset?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  return parseSessionPreset(payload, sessionId, input.workspaceId);
}

export async function getMobileGeneratedExperts(
  serverUrl: string,
  accessToken: string,
  input: { deviceId: string; workspaceId: string },
): Promise<MobileGeneratedExpertList> {
  const query = new URLSearchParams({ workspaceId: input.workspaceId });
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/devices/${encodeURIComponent(input.deviceId)}/generated-experts?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  const result = readGeneratedExpertList(payload);
  if (!result) throw invalidResponse();
  return result;
}

export async function getMobileWorkspaceModel(
  serverUrl: string,
  accessToken: string,
  input: { deviceId: string; workspaceId: string },
): Promise<MobileSessionModelCatalog> {
  const query = new URLSearchParams({ deviceId: input.deviceId });
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/workspaces/${encodeURIComponent(input.workspaceId)}/model?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  return parseMobileSessionModelCatalog(payload, true);
}

export async function getMobileSessionModel(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { deviceId: string; workspaceId: string },
): Promise<MobileSessionModelCatalog> {
  const query = new URLSearchParams({ deviceId: input.deviceId, workspaceId: input.workspaceId });
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/model?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  return parseMobileSessionModelCatalog(payload);
}

export async function selectMobileSessionModel(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: MobileModelSelectInput,
): Promise<MobileModelSelectResult> {
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/model`,
    {
      method: 'POST',
      accessToken,
      body: {
        requestId: input.requestId,
        deviceId: input.deviceId,
        workspaceId: input.workspaceId,
        provider: input.provider,
        model: input.model,
        ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      },
    },
  );
  return parseMobileModelSelectResult(payload);
}

export async function promptMobileSession(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: {
    requestId: string;
    deviceId: string;
    workspaceId: string;
    text: string;
    mode?: 'queue' | 'steer';
    /** Ids staged by uploadMobileAttachment for this same Session. */
    attachmentIds?: readonly string[];
    /** Optional local expert for this one message; the Connector builds the command. */
    expert?: MobileGeneratedExpertSelection;
  },
): Promise<void> {
  await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/prompt`,
    {
      method: 'POST',
      accessToken,
      body: {
        requestId: input.requestId,
        deviceId: input.deviceId,
        workspaceId: input.workspaceId,
        mode: input.mode ?? 'queue',
        text: input.text,
        ...(input.attachmentIds === undefined || input.attachmentIds.length === 0
          ? {}
          : { attachments: input.attachmentIds.map((attachmentId) => ({ attachmentId })) }),
        ...(input.expert === undefined
          ? {}
          : { expert: { name: input.expert.name, revision: input.expert.revision } }),
      },
    },
  );
}

/**
 * Stages one picked file for the current Session and returns its Server id.
 *
 * The id is only meaningful to this phone, Session and workspace, and it is
 * what the prompt references. Bytes never travel through the prompt body.
 */
export async function uploadMobileAttachment(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: {
    deviceId: string;
    workspaceId: string;
    name: string;
    mime: string;
    bytes: Uint8Array;
  },
): Promise<{ attachmentId: string; kind: 'image' | 'file'; name: string; mime: string; bytes: number }> {
  const query = `deviceId=${encodeURIComponent(input.deviceId)}&workspaceId=${encodeURIComponent(input.workspaceId)}`;
  const response = await requestRaw(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/attachments?${query}`,
    {
      method: 'POST',
      accessToken,
      binary: input.bytes,
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-DSH-Attachment-Name': encodeURIComponent(input.name),
        'X-DSH-Attachment-Name-Encoding': 'url',
      },
    },
  );
  const text = await response.text();
  let payload: unknown;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new MobileApiError('invalid_response', 'Server 返回了非 JSON 响应。', response.status);
  }
  if (payload === null || typeof payload !== 'object') {
    throw new MobileApiError('invalid_response', 'Server 未返回附件信息。', response.status);
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.attachmentId !== 'string' || record.attachmentId.length === 0) {
    throw new MobileApiError('invalid_response', 'Server 未返回附件标识。', response.status);
  }
  return {
    attachmentId: record.attachmentId,
    kind: record.kind === 'image' ? 'image' : 'file',
    name: typeof record.name === 'string' ? record.name : input.name,
    mime: typeof record.mime === 'string' ? record.mime : input.mime,
    bytes: typeof record.bytes === 'number' ? record.bytes : input.bytes.byteLength,
  };
}

export async function getMobileMessageFeedback(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  scope: { deviceId: string; workspaceId: string },
): Promise<MobileMessageFeedback[]> {
  const query = new URLSearchParams(scope);
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/feedback?${query.toString()}`,
    { method: 'GET', accessToken },
  );
  const items = readMobileMessageFeedbackList(payload);
  if (!items) throw invalidResponse();
  return items;
}

export async function putMobileMessageFeedback(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  messageId: string,
  input: {
    deviceId: string;
    workspaceId: string;
    requestId: string;
    rating: MobileMessageFeedbackRating;
    category?: MobileMessageFeedbackCategory;
    note?: string;
    ifVersion: string | null;
  },
): Promise<MobileMessageFeedback> {
  const query = new URLSearchParams({ deviceId: input.deviceId, workspaceId: input.workspaceId });
  const note = normalizeMessageFeedbackNote(input.note);
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/feedback?${query.toString()}`,
    {
      method: 'PUT',
      accessToken,
      body: {
        requestId: input.requestId,
        rating: input.rating,
        ...(input.category ? { category: input.category } : {}),
        ...(note ? { note } : {}),
        ifVersion: input.ifVersion,
      },
    },
  );
  const item = readMobileMessageFeedback(payload);
  if (!item || item.messageId !== messageId) throw invalidResponse();
  return item;
}

export async function deleteMobileMessageFeedback(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  messageId: string,
  input: { deviceId: string; workspaceId: string; requestId: string; ifVersion: string },
): Promise<void> {
  const query = new URLSearchParams({ deviceId: input.deviceId, workspaceId: input.workspaceId });
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageId)}/feedback?${query.toString()}`,
    {
      method: 'DELETE',
      accessToken,
      body: { requestId: input.requestId, ifVersion: input.ifVersion },
    },
  );
  if (!isRecord(payload) || payload.absent !== true) throw invalidResponse();
}

export async function cancelMobileSession(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { requestId: string; deviceId: string; workspaceId: string },
): Promise<void> {
  await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/cancel`,
    {
      method: 'POST',
      accessToken,
      body: input,
    },
  );
}

export async function getMobileSpeechCatalog(serverUrl: string, accessToken: string, scope: MobileSpeechScope): Promise<MobileSpeechCatalog> {
  const query = new URLSearchParams({ workspaceId: scope.workspaceId });
  const result = await requestJSON(serverUrl, `/v1/mobile/devices/${encodeURIComponent(scope.deviceId)}/speech/catalog?${query}`, { method: 'GET', accessToken });
  if (!isRecord(result) || !isRecord(result.asr) || !isRecord(result.tts)) throw invalidResponse();
  const state = (value: unknown) => {
    if (value !== 'ready' && value !== 'preparing' && value !== 'sign-in-required' && value !== 'unavailable') throw invalidResponse();
    return value;
  };
  return {
    asr: {
      state: state(result.asr.state),
      maxPcmBytes: requiredNonnegativeNumber(result.asr.maxPcmBytes),
      maxDurationSeconds: requiredNonnegativeNumber(result.asr.maxDurationSeconds),
      ...(optionalString(result.asr.providerId) ? { providerId: optionalString(result.asr.providerId) } : {}),
      ...(optionalString(result.asr.providerName) ? { providerName: optionalString(result.asr.providerName) } : {}),
      ...(result.asr.providerLocation === 'host-local' || result.asr.providerLocation === 'cloud' ? { providerLocation: result.asr.providerLocation } : {}),
      ...(optionalString(result.asr.language) ? { language: optionalString(result.asr.language) } : {}),
    },
    tts: {
      state: state(result.tts.state),
      ...(Array.isArray(result.tts.voices) ? { voices: parseStringArray(result.tts.voices) } : {}),
      ...(optionalString(result.tts.voice) ? { voice: optionalString(result.tts.voice) } : {}),
      ...(typeof result.tts.sampleRate === 'number' ? { sampleRate: requiredNonnegativeNumber(result.tts.sampleRate) } : {}),
    },
  } as MobileSpeechCatalog;
}

export async function startMobileSpeechAsr(serverUrl: string, accessToken: string, scope: MobileSpeechScope, input: { requestId: string; language?: string; signal?: AbortSignal }): Promise<MobileSpeechAsrStart> {
  const result = await requestJSON(serverUrl, '/v1/mobile/speech/asr/start', {
    method: 'POST', accessToken, body: { ...scope, requestId: input.requestId, ...(input.language ? { language: input.language } : {}) }, signal: input.signal,
  });
  if (!isRecord(result) || requiredNonnegativeNumber(result.maxChunkBytes) < 1) throw invalidResponse();
  return {
    uploadId: requiredString(result.uploadId),
    maxChunkBytes: requiredNonnegativeNumber(result.maxChunkBytes),
    maxPcmBytes: requiredNonnegativeNumber(result.maxPcmBytes),
    maxDurationSeconds: requiredNonnegativeNumber(result.maxDurationSeconds),
  };
}

export async function uploadMobileSpeechAsrChunk(serverUrl: string, accessToken: string, scope: MobileSpeechScope & { uploadId: string; seq: number }, pcm: Uint8Array, signal?: AbortSignal): Promise<void> {
  const result = await requestJSON(serverUrl, '/v1/mobile/speech/asr/chunk', {
    method: 'POST', accessToken, body: { ...scope, audioBase64: fromByteArray(pcm) }, signal,
  });
  if (!isRecord(result) || result.accepted !== true || result.nextSeq !== scope.seq + 1) throw invalidResponse();
}

export async function finishMobileSpeechAsr(serverUrl: string, accessToken: string, scope: MobileSpeechScope & { uploadId: string; requestId: string }, signal?: AbortSignal): Promise<MobileSpeechTranscript> {
  const result = await requestJSON(serverUrl, '/v1/mobile/speech/asr/finish', { method: 'POST', accessToken, body: scope, timeoutMs: 125_000, signal });
  if (!isRecord(result)) throw invalidResponse();
  return {
    uploadId: requiredString(result.uploadId),
    text: typeof result.text === 'string' ? result.text : '',
    audioSeconds: requiredNonnegativeNumber(result.audioSeconds),
    inferenceSeconds: requiredNonnegativeNumber(result.inferenceSeconds),
  };
}

export async function cancelMobileSpeechAsr(serverUrl: string, accessToken: string, scope: MobileSpeechScope & { uploadId: string }, signal?: AbortSignal): Promise<void> {
  await requestJSON(serverUrl, '/v1/mobile/speech/asr/cancel', { method: 'POST', accessToken, body: scope, signal });
}

export async function startMobileSpeechPlayback(serverUrl: string, accessToken: string, target: MobileSpeechTarget & { requestId: string }, signal?: AbortSignal): Promise<MobileSpeechPlaybackStart> {
  const result = await requestJSON(serverUrl, '/v1/mobile/speech/tts/start', { method: 'POST', accessToken, body: target, timeoutMs: 125_000, signal });
  if (!isRecord(result)) throw invalidResponse();
  return {
    playbackId: requiredString(result.playbackId),
    sampleRate: requiredNonnegativeNumber(result.sampleRate),
    segmentCount: requiredNonnegativeNumber(result.segmentCount),
    dispatchBelowMs: requiredNonnegativeNumber(result.dispatchBelowMs),
    voice: requiredString(result.voice),
  };
}

export async function nextMobileSpeechPlayback(serverUrl: string, accessToken: string, scope: MobileSpeechScope & { playbackId: string; requestId: string }, signal?: AbortSignal): Promise<MobileSpeechPlaybackNext> {
  const result = await requestJSON(serverUrl, '/v1/mobile/speech/tts/next', { method: 'POST', accessToken, body: { ...scope, maxFrames: 2 }, timeoutMs: 125_000, signal });
  if (!isRecord(result) || !Array.isArray(result.frames) || result.frames.length > 2) throw invalidResponse();
  return {
    frames: result.frames.map((frame) => requiredString(frame)),
    done: result.done === true,
    segmentIndex: requiredNonnegativeNumber(result.segmentIndex),
  };
}

export async function stopMobileSpeechPlayback(serverUrl: string, accessToken: string, scope: MobileSpeechScope & { playbackId: string }, signal?: AbortSignal): Promise<void> {
  await requestJSON(serverUrl, '/v1/mobile/speech/tts/stop', { method: 'POST', accessToken, body: scope, signal });
}

export function createRequestId(prefix = 'mreq'): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

async function requestJSON(baseUrl: string, path: string, options: RequestOptions): Promise<unknown> {
  return request(baseUrl, path, options, async (response) => {
    const text = await response.text();
    if (!text) {
      throw new MobileApiError('invalid_response', 'Server 返回了空响应。', response.status);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new MobileApiError('invalid_response', 'Server 返回了非 JSON 响应。', response.status);
    }
  });
}

type RequestOptions = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  accessToken?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

type RawRequestOptions = {
  method: 'POST';
  accessToken: string;
  binary: Uint8Array;
  headers: Record<string, string>;
};

/**
 * Posts raw bytes with a longer timeout than JSON calls, because an attachment
 * can be several megabytes on a slow mobile network.
 */
async function requestRaw(baseUrl: string, path: string, options: RawRequestOptions): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ATTACHMENT_UPLOAD_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${normalizeServerUrl(baseUrl)}${path}`, {
      method: options.method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${options.accessToken}`,
        ...options.headers,
      },
      // React Native's fetch accepts a typed array as a body; DOM typing does not.
      body: options.binary as unknown as BodyInit,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new MobileApiError('timeout', '上传附件超时，请重试。', 0, true);
    }
    throw new MobileApiError(
      'network_error',
      error instanceof Error ? error.message : '无法连接 Server。',
      0,
      true,
    );
  }
  try {
    if (!response.ok) {
      throw await responseError(response);
    }
    return response;
  } finally {
    clearTimeout(timer);
  }
}

async function request<T>(
  baseUrl: string,
  path: string,
  options: RequestOptions,
  read: (response: Response) => Promise<T> = (response) => Promise.resolve(response as T),
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? API_TIMEOUT_MS);
  const abort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(`${normalizeServerUrl(baseUrl)}${path}`, {
      method: options.method,
      headers: {
        Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      signal: controller.signal,
    });
    // Non-OK responses never reach the success reader: map them to a
    // MobileApiError while still inside the timeout/cancellation scope so a
    // stalled error body cannot outlive the request timer.
    if (!response.ok) {
      throw await responseError(response);
    }
    return await read(response);
  } catch (error) {
    if (options.signal?.aborted) {
      throw new MobileApiError('cancelled', '请求已取消。', 0, false);
    }
    if (timedOut) {
      throw new MobileApiError('timeout', '请求 Server 超时。', 0, true);
    }
    if (error instanceof MobileApiError) throw error;
    throw new MobileApiError(
      'network_error',
      error instanceof Error ? error.message : '无法连接 Server。',
      0,
      true,
    );
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

function requiredNonnegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw invalidResponse();
  return value;
}

/** Maps one non-OK response onto the App's error type. */
async function responseError(response: Response): Promise<MobileApiError> {
  let code = response.status === 401 ? 'unauthorized' : 'http_error';
  let message = response.statusText || `HTTP ${response.status}`;
  let retryable = response.status >= 500;
  try {
    const value = (await response.json()) as unknown;
    if (isRecord(value) && isRecord(value.error)) {
      if (typeof value.error.code === 'string') code = value.error.code;
      if (typeof value.error.message === 'string') message = value.error.message;
      if (typeof value.error.retryable === 'boolean') retryable = value.error.retryable;
    }
  } catch {
    // Non-JSON error responses still map to a useful status-based error.
  }
  return new MobileApiError(code, message, response.status, retryable);
}

function parseSessionResponse(value: unknown): MobileSessionResponse {
  if (!isRecord(value)) {
    throw invalidResponse();
  }
  const response: MobileSessionResponse = {
    mobileDeviceId: requiredString(value.mobileDeviceId),
    user: parseUser(value.user),
    accessToken: requiredString(value.accessToken),
    accessTokenExpiresAt: requiredDate(value.accessTokenExpiresAt),
    refreshToken: requiredString(value.refreshToken),
    refreshTokenExpiresAt: requiredDate(value.refreshTokenExpiresAt),
  };
  return response;
}

function parseMeResponse(value: unknown): MobileMeResponse {
  if (!isRecord(value)) {
    throw invalidResponse();
  }
  return {
    mobileDevice: parseDevice(value.mobileDevice),
    user: parseUser(value.user),
  };
}

function parseDevice(value: unknown): MobileDevice {
  if (!isRecord(value)) {
    throw invalidResponse();
  }
  const platform = value.platform;
  if (platform !== 'ios' && platform !== 'android') {
    throw invalidResponse();
  }
  const status = value.status;
  if (status !== 'active' && status !== 'revoked') {
    throw invalidResponse();
  }
  return {
    mobileDeviceId: requiredString(value.mobileDeviceId),
    userId: requiredString(value.userId),
    deviceName: requiredString(value.deviceName),
    platform,
    appVersion: requiredString(value.appVersion),
    status,
    createdAt: requiredDate(value.createdAt),
    updatedAt: requiredDate(value.updatedAt),
    ...(typeof value.lastSeenAt === 'string' ? { lastSeenAt: requiredDate(value.lastSeenAt) } : {}),
    ...(typeof value.revokedAt === 'string' ? { revokedAt: requiredDate(value.revokedAt) } : {}),
  };
}

function parseUser(value: unknown): MobileUser {
  if (!isRecord(value)) {
    throw invalidResponse();
  }
  return {
    id: requiredString(value.id),
    email: requiredString(value.email),
    displayName: requiredString(value.displayName),
    role: requiredString(value.role),
  };
}


function parseAccessOverview(value: unknown): MobileAccessOverview {
  if (!isRecord(value) || !Array.isArray(value.desktops)) throw invalidResponse();
  return { desktops: value.desktops.map(parseDesktopAccess) };
}

function parseOwnedDevices(value: unknown): MobileOwnedDeviceList {
  if (!isRecord(value) || !Array.isArray(value.devices)) throw invalidResponse();
  return {
    devices: value.devices.map((entry) => {
      if (!isRecord(entry)
        || !Number.isInteger(entry.visibleWorkspaceCount)
        || !Number.isInteger(entry.totalWorkspaceCount)
        || requiredNonnegativeNumber(entry.visibleWorkspaceCount) > requiredNonnegativeNumber(entry.totalWorkspaceCount)) {
        throw invalidResponse();
      }
      return {
        deviceId: requiredString(entry.deviceId),
        deviceName: requiredString(entry.deviceName),
        connectorVersion: requiredString(entry.connectorVersion),
        status: requiredString(entry.status),
        online: entry.online === true,
        ...(typeof entry.lastSeenAt === 'string' ? { lastSeenAt: requiredDate(entry.lastSeenAt) } : {}),
        visibleWorkspaceCount: requiredNonnegativeNumber(entry.visibleWorkspaceCount),
        totalWorkspaceCount: requiredNonnegativeNumber(entry.totalWorkspaceCount),
      };
    }),
  };
}

function parseDesktopAccess(value: unknown): MobileDesktopAccess {
  if (!isRecord(value)) throw invalidResponse();
  const deviceId = requiredString(value.deviceId);
  const availableWorkspaces = parseWorkspaceSummaries(value.availableWorkspaces);
  const availableScopes = parseStringArray(value.availableScopes);
  return {
    deviceId,
    deviceName: requiredString(value.deviceName),
    connectorVersion: requiredString(value.connectorVersion),
    online: value.online === true,
    availableWorkspaces,
    availableScopes,
    // The Server authorizes the signed-in user. Keep a read-only active view
    // for existing screens without recreating per-device grant semantics.
    grant: {
      deviceId,
      workspaces: availableWorkspaces,
      scopes: availableScopes,
      status: 'active',
    },
  };
}

function parseWorkspaceList(value: unknown): MobileWorkspaceList {
  if (!isRecord(value) || !Array.isArray(value.workspaces)) throw invalidResponse();
  return {
    workspaces: value.workspaces.map((entry) => {
      if (!isRecord(entry)) throw invalidResponse();
      return {
        deviceId: requiredString(entry.deviceId),
        deviceName: requiredString(entry.deviceName),
        workspace: parseWorkspaceSummary(entry.workspace),
        scopes: parseStringArray(entry.scopes),
        online: entry.online === true,
      };
    }),
  };
}

function parseInteraction(value: unknown): MobileInteraction {
  if (!isRecord(value)) throw invalidResponse();
  const questions = Array.isArray(value.questions) ? value.questions.map(parseInteractionQuestion) : [];
  if (questions.some((question) => question.approval !== undefined) && questions.length !== 1) {
    throw invalidResponse();
  }
  return {
    interactionId: requiredString(value.interactionId),
    kind: requiredString(value.kind),
    deviceId: requiredString(value.deviceId),
    deviceName: typeof value.deviceName === 'string' ? value.deviceName : '',
    workspaceId: requiredString(value.workspaceId),
    workspaceName: typeof value.workspaceName === 'string' ? value.workspaceName : '',
    sessionId: requiredString(value.sessionId),
    title: requiredString(value.title),
    toolName: optionalString(value.toolName),
    reason: optionalString(value.reason),
    callId: optionalString(value.callId),
    ...(questions.length > 0 ? { questions } : {}),
    createdAt: requiredDate(value.createdAt),
    expiresAt: requiredDate(value.expiresAt),
  };
}

function parseInteractionQuestion(value: unknown): MobileInteractionQuestion {
  if (!isRecord(value)) throw invalidResponse();
  if (value.approval !== undefined) {
    return parseFixedApprovalQuestion(value);
  }
  const options = Array.isArray(value.options)
    ? value.options.flatMap((option): { label: string; description?: string }[] => {
      if (!isRecord(option) || typeof option.label !== 'string' || option.label.length === 0) return [];
      return [{
        label: option.label,
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      }];
    })
    : [];
  return {
    id: requiredString(value.id),
    question: requiredString(value.question),
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    ...(typeof value.header === 'string' ? { header: value.header } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(value.multiSelect === true ? { multiSelect: true } : {}),
  };
}

/** Fixed approvals fail closed rather than dropping bad options or metadata into free text. */
function parseFixedApprovalQuestion(value: Record<string, unknown>): MobileInteractionQuestion {
  const approval = readInteractionApproval(value.approval);
  const detail = value.detail;
  if (!approval || !Array.isArray(value.options) || !isApprovalDetail(detail)) throw invalidResponse();
  if (value.multiSelect !== undefined && value.multiSelect !== false) throw invalidResponse();
  const options = value.options.map((option): { label: string; description?: string } => {
    if (!isRecord(option) || typeof option.label !== 'string' || option.label.length === 0) {
      throw invalidResponse();
    }
    if (option.description !== undefined && typeof option.description !== 'string') {
      throw invalidResponse();
    }
    return {
      label: option.label,
      ...(typeof option.description === 'string' ? { description: option.description } : {}),
    };
  });
  const question: MobileInteractionQuestion = {
    id: requiredString(value.id),
    question: requiredString(value.question),
    detail,
    ...(typeof value.header === 'string' ? { header: value.header } : {}),
    options,
    approval,
  };
  if (!isFixedApprovalQuestion(question)) throw invalidResponse();
  return question;
}

function parseSessionList(value: unknown): MobileSessionList {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw invalidResponse();
  return {
    sessions: value.sessions.map(parseSession),
    warnings: Array.isArray(value.warnings) ? value.warnings.map(parseWarning) : [],
    ...(typeof value.nextCursor === 'string' && value.nextCursor ? { nextCursor: value.nextCursor } : {}),
    ...(value.total !== undefined ? { total: optionalCount(value.total) } : {}),
    ...(value.running !== undefined ? { running: optionalCount(value.running) } : {}),
  };
}

function optionalCount(value: unknown): number {
  if (!isNonNegativeSafeInteger(value)) throw invalidResponse();
  return value;
}

function parseSession(value: unknown): MobileSession {
  if (!isRecord(value)) throw invalidResponse();
  return {
    sessionId: requiredString(value.sessionId),
    title: requiredString(value.title),
    workspaceId: requiredString(value.workspaceId),
    workspaceName: requiredString(value.workspaceName),
    deviceId: requiredString(value.deviceId),
    deviceName: requiredString(value.deviceName),
    status: requiredString(value.status),
    scopes: parseStringArray(value.scopes),
    updatedAt: requiredDate(value.updatedAt),
  };
}

function parseSessionCreate(value: unknown): MobileSessionCreateResult {
  if (!isRecord(value)) throw invalidResponse();
  return {
    sessionId: requiredString(value.sessionId),
    workspaceId: requiredString(value.workspaceId),
    ...(typeof value.agentPreset === 'string' && value.agentPreset ? { agentPreset: value.agentPreset } : {}),
  };
}

function parseSessionPreset(value: unknown, expectedSessionId: string, expectedWorkspaceId: string): MobileSessionPreset {
  if (!isRecord(value)) throw invalidResponse();
  const sessionId = requiredString(value.sessionId);
  const workspaceId = requiredString(value.workspaceId);
  // Guard against stale or cross-session responses.
  if (sessionId !== expectedSessionId || workspaceId !== expectedWorkspaceId) {
    throw new MobileApiError('invalid_response', 'Server 返回的会话预设与请求不匹配。', 200);
  }
  const status = value.status;
  if (status !== 'ready' && status !== 'unknown') throw invalidResponse();
  const agentPreset = value.agentPreset;
  // cordis stays readable for pre-DSH-0.4.1 Sessions; only standard/ptc are creatable.
  if (agentPreset !== undefined && agentPreset !== 'standard' && agentPreset !== 'cordis' && agentPreset !== 'ptc') {
    throw invalidResponse();
  }
  if ((status === 'ready') !== (agentPreset !== undefined)) throw invalidResponse();
  return {
    sessionId,
    workspaceId,
    ...(agentPreset !== undefined ? { agentPreset } : {}),
    status,
  };
}

function parseMobileSessionModelCatalog(value: unknown, workspaceDraft = false): MobileSessionModelCatalog {
  if (!isRecord(value) || !Array.isArray(value.groups) || !Array.isArray(value.failures)) {
    throw invalidResponse();
  }
  const validProjection = workspaceDraft
    ? value.projectionKind === 'new-session'
    : value.projectionKind === 'sequenced' || value.projectionKind === 'migration-required';
  if (!validProjection || (workspaceDraft && value.sessionId !== undefined)) throw invalidResponse();
  return {
    sessionId: workspaceDraft ? '' : requiredString(value.sessionId),
    deviceId: requiredString(value.deviceId),
    workspaceId: requiredString(value.workspaceId),
    default: parseModelSelection(value.default),
    lastUsed: parseNullableModelSelection(value.lastUsed),
    next: parseNullableModelSelection(value.next),
    effective: parseModelSelection(value.effective),
    routableProviders: parseStringArray(value.routableProviders),
    groups: value.groups.map(parseMobileModelProviderGroup),
    failures: value.failures.map(parseMobileModelCatalogFailure),
    projectionKind: workspaceDraft ? 'new-session' : value.projectionKind === 'sequenced' ? 'sequenced' : 'migration-required',
  };
}

function parseModelSelection(value: unknown): MobileModelSelection {
  if (!isRecord(value)) throw invalidResponse();
  return {
    provider: requiredString(value.provider),
    model: requiredString(value.model),
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: requiredString(value.reasoningEffort) }),
  };
}

function parseNullableModelSelection(value: unknown): MobileModelSelection | null {
  return value === null ? null : parseModelSelection(value);
}

function parseMobileModelProviderGroup(value: unknown): MobileModelProviderGroup {
  if (!isRecord(value) || !Array.isArray(value.models)) throw invalidResponse();
  return {
    id: requiredString(value.id),
    name: requiredString(value.name),
    models: value.models.map(parseMobileModel),
  };
}

function parseMobileModel(value: unknown): MobileModelCatalogModel {
  if (!isRecord(value)) throw invalidResponse();
  return {
    id: requiredString(value.id),
    name: requiredString(value.name),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
    ...(value.reasoning === undefined ? {} : { reasoning: parseMobileModelReasoning(value.reasoning) }),
    ...(value.badge === undefined ? {} : { badge: parseMobileModelBadge(value.badge) }),
  };
}

function parseMobileModelReasoning(value: unknown): MobileModelReasoning {
  if (!isRecord(value) || !Array.isArray(value.efforts)) throw invalidResponse();
  return {
    efforts: value.efforts.map((entry): MobileModelReasoningEffort => {
      if (!isRecord(entry)) throw invalidResponse();
      return {
        id: requiredString(entry.id),
        name: requiredString(entry.name),
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      };
    }),
    ...(value.defaultEffort === undefined ? {} : { defaultEffort: requiredString(value.defaultEffort) }),
  };
}

function parseMobileModelBadge(value: unknown): MobileModelBadge {
  if (!isRecord(value)) throw invalidResponse();
  const localized = isRecord(value.text) && Object.values(value.text).every((entry) => typeof entry === 'string');
  if (typeof value.text !== 'string' && !localized) throw invalidResponse();
  return {
    text: value.text as string | Record<string, string>,
    ...(value.tone === undefined ? {} : { tone: requiredString(value.tone) }),
  };
}

function parseMobileModelCatalogFailure(value: unknown): MobileModelCatalogFailure {
  if (!isRecord(value)) throw invalidResponse();
  return {
    id: requiredString(value.id),
    name: requiredString(value.name),
    message: requiredString(value.message),
  };
}

function parseMobileModelSelectResult(value: unknown): MobileModelSelectResult {
  if (!isRecord(value)) throw invalidResponse();
  return {
    sessionId: requiredString(value.sessionId),
    requestId: requiredString(value.requestId),
    selected: parseModelSelection(value.selected),
  };
}

function parseWarning(value: unknown) {
  if (!isRecord(value)) throw invalidResponse();
  return {
    deviceId: requiredString(value.deviceId),
    deviceName: requiredString(value.deviceName),
    code: requiredString(value.code),
    message: requiredString(value.message),
  };
}

function parseTranscript(value: unknown): MobileTranscript {
  if (!isRecord(value) || !Array.isArray(value.messages)) throw invalidResponse();
  const expertRejected = readMobileExpertRejection(value.expertRejected);
  return {
    sessionId: requiredString(value.sessionId),
    deviceId: requiredString(value.deviceId),
    workspaceId: requiredString(value.workspaceId),
    messages: value.messages.map(parseMessage),
    hasMore: value.hasMore === true,
    ...(typeof value.nextCursor === 'string' ? { nextCursor: value.nextCursor } : {}),
    active: value.active === true,
    ...(typeof value.turnEndSeq === 'number' && Number.isSafeInteger(value.turnEndSeq) && value.turnEndSeq > 0 ? { turnEndSeq: value.turnEndSeq } : {}),
    ...(value.truncated === true ? { truncated: true } : {}),
    ...(expertRejected ? { expertRejected } : {}),
    ...parseOptionalTurns(value.turns),
  };
}

function parseSessionSync(value: unknown): MobileSessionSyncResult {
  if (!isRecord(value) || !Array.isArray(value.messages)) throw invalidResponse();
  if (value.mode !== 'snapshot' && value.mode !== 'delta') throw invalidResponse();
  if (typeof value.hasMore !== 'boolean' || typeof value.active !== 'boolean') throw invalidResponse();
  if (!isNonNegativeSafeInteger(value.throughSeq)) throw invalidResponse();
  if (!isNonNegativeSafeInteger(value.projectionVersion) || value.projectionVersion < 1) throw invalidResponse();
  if (value.turnEndSeq !== undefined && !isNonNegativeSafeInteger(value.turnEndSeq)) throw invalidResponse();
  if (value.historyCursor !== undefined && (typeof value.historyCursor !== 'string' || value.historyCursor.length === 0 || value.historyCursor.length > 4096)) {
    throw invalidResponse();
  }
  if (value.historyHasMore !== undefined && typeof value.historyHasMore !== 'boolean') throw invalidResponse();
  const expertRejected = readMobileExpertRejection(value.expertRejected);
  return {
    sessionId: requiredString(value.sessionId),
    deviceId: requiredString(value.deviceId),
    workspaceId: requiredString(value.workspaceId),
    mode: value.mode,
    messages: value.messages.map(parseMessage),
    throughSeq: value.throughSeq,
    hasMore: value.hasMore,
    projectionVersion: value.projectionVersion,
    active: value.active,
    ...(typeof value.turnEndSeq === 'number' && value.turnEndSeq > 0 ? { turnEndSeq: value.turnEndSeq } : {}),
    ...(value.truncated === true ? { truncated: true } : {}),
    ...(expertRejected ? { expertRejected } : {}),
    ...(typeof value.historyCursor === 'string' ? { historyCursor: value.historyCursor } : {}),
    ...(typeof value.historyHasMore === 'boolean' ? { historyHasMore: value.historyHasMore } : {}),
    ...parseOptionalTurns(value.turns),
  };
}

function parseOptionalTurns(value: unknown): { turns?: MobileTurnInfo[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) throw invalidResponse();
  return {
    turns: value.map((item) => {
      if (!isRecord(item) || !isNonNegativeSafeInteger(item.turn) || item.turn < 1) throw invalidResponse();
      if (item.startSeq !== undefined && !isNonNegativeSafeInteger(item.startSeq)) throw invalidResponse();
      if (item.endSeq !== undefined && !isNonNegativeSafeInteger(item.endSeq)) throw invalidResponse();
      if (item.startTime !== undefined) requiredDate(item.startTime);
      if (item.endTime !== undefined) requiredDate(item.endTime);
      if (item.reason !== undefined && (typeof item.reason !== 'string' || item.reason.length === 0 || item.reason.length > 64)) throw invalidResponse();
      if (item.durationMs !== undefined && !isNonNegativeSafeInteger(item.durationMs)) throw invalidResponse();
      if (item.errorMessage !== undefined && (typeof item.errorMessage !== 'string' || item.errorMessage.length > 200)) throw invalidResponse();
      return {
        turn: item.turn,
        ...(typeof item.startSeq === 'number' ? { startSeq: item.startSeq } : {}),
        ...(typeof item.startTime === 'string' ? { startTime: item.startTime } : {}),
        ...(typeof item.endSeq === 'number' ? { endSeq: item.endSeq } : {}),
        ...(typeof item.endTime === 'string' ? { endTime: item.endTime } : {}),
        ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...(typeof item.errorMessage === 'string' ? { errorMessage: item.errorMessage } : {}),
      };
    }),
  };
}

export async function getMobileMessageContent(
  serverUrl: string,
  accessToken: string,
  sessionId: string,
  input: { deviceId: string; workspaceId: string; seq: number; offsetBytes?: number; limitBytes?: number },
  signal?: AbortSignal,
): Promise<MobileMessageContent> {
  const query = new URLSearchParams({ deviceId: input.deviceId, workspaceId: input.workspaceId, seq: String(input.seq) });
  if (input.offsetBytes !== undefined) query.set('offsetBytes', String(input.offsetBytes));
  if (input.limitBytes !== undefined) query.set('limitBytes', String(input.limitBytes));
  const payload = await requestJSON(
    serverUrl,
    `/v1/mobile/sessions/${encodeURIComponent(sessionId)}/message-content?${query.toString()}`,
    { method: 'GET', accessToken, ...(signal ? { signal } : {}) },
  );
  if (!isRecord(payload) || typeof payload.done !== 'boolean' || typeof payload.text !== 'string') throw invalidResponse();
  if (!isNonNegativeSafeInteger(payload.seq) || !isNonNegativeSafeInteger(payload.offsetBytes)
    || !isNonNegativeSafeInteger(payload.nextOffsetBytes) || !isNonNegativeSafeInteger(payload.fullBytes)) throw invalidResponse();
  if (payload.nextOffsetBytes < payload.offsetBytes || payload.fullBytes > 8 * 1024 * 1024) throw invalidResponse();
  return {
    sessionId: requiredString(payload.sessionId),
    seq: payload.seq,
    offsetBytes: payload.offsetBytes,
    nextOffsetBytes: payload.nextOffsetBytes,
    fullBytes: payload.fullBytes,
    done: payload.done,
    text: payload.text,
  };
}

function parseMessage(value: unknown): MobileMessage {
  if (!isRecord(value)) throw invalidResponse();
  const role = requiredString(value.role);
  const expert = readMobileExpertDisplay(value.expert);
  return {
    id: requiredString(value.id),
    ...(value.idPersistent === true ? { idPersistent: true as const } : {}),
    seq: typeof value.seq === 'number' && Number.isFinite(value.seq) ? value.seq : 0,
    role,
    text: typeof value.text === 'string' ? value.text : '',
    ...(typeof value.toolName === 'string' ? { toolName: value.toolName } : {}),
    ...(typeof value.toolCallId === 'string' ? { toolCallId: value.toolCallId } : {}),
    ...(value.isError === true ? { isError: true } : {}),
    ...(typeof value.summary === 'string' ? { summary: value.summary } : {}),
    ...(typeof value.status === 'string' ? { status: value.status } : {}),
    ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) ? { durationMs: value.durationMs } : {}),
    ...(typeof value.turn === 'number' && Number.isSafeInteger(value.turn) ? { turn: value.turn } : {}),
    ...(typeof value.step === 'number' && Number.isSafeInteger(value.step) && value.step > 0 ? { step: value.step } : {}),
    ...(value.partialText === true ? { partialText: true as const } : {}),
    ...(typeof value.fullTextBytes === 'number' && Number.isSafeInteger(value.fullTextBytes) && value.fullTextBytes > 0 ? { fullTextBytes: value.fullTextBytes } : {}),
    ...(value.attachments !== undefined ? { attachments: parseAttachments(value.attachments) } : {}),
    ...(expert ? { expert } : {}),
    ...(value.delivery === true ? { delivery: true } : {}),
    occurredAt: requiredDate(value.occurredAt),
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseAttachments(value: unknown): MobileAttachment[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map((entry): MobileAttachment => {
    if (!isRecord(entry)) throw invalidResponse();
    if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      throw invalidResponse();
    }
    return {
      attachmentId: requiredString(entry.attachmentId),
      kind: requiredString(entry.kind),
      name: requiredString(entry.name),
      mime: requiredString(entry.mime),
      bytes: entry.bytes,
      ...(typeof entry.width === 'number' && Number.isFinite(entry.width) ? { width: entry.width } : {}),
      ...(typeof entry.height === 'number' && Number.isFinite(entry.height) ? { height: entry.height } : {}),
      source: requiredString(entry.source),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      state: requiredString(entry.state),
      ...(typeof entry.errorCode === 'string' ? { errorCode: entry.errorCode } : {}),
      ...(typeof entry.sha256 === 'string' ? { sha256: entry.sha256 } : {}),
      ...(typeof entry.preview === 'string' ? { preview: entry.preview } : {}),
    };
  });
}

function parseWorkspaceSummaries(value: unknown): MobileWorkspaceSummary[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map(parseWorkspaceSummary);
}

function parseWorkspaceSummary(value: unknown): MobileWorkspaceSummary {
  if (!isRecord(value)) throw invalidResponse();
  return {
    id: requiredString(value.id),
    name: requiredString(value.name),
    ...(Array.isArray(value.scopes) ? { scopes: parseStringArray(value.scopes) } : {}),
  };
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidResponse();
  return value.map((entry) => {
    if (typeof entry !== 'string') throw invalidResponse();
    return entry;
  });
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    throw invalidResponse();
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requiredDate(value: unknown): string {
  const date = requiredString(value);
  if (Number.isNaN(Date.parse(date))) {
    throw invalidResponse();
  }
  return date;
}

function invalidResponse(): MobileApiError {
  return new MobileApiError('invalid_response', 'Server 返回的移动会话响应无效。', 200);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

import { randomUUID } from 'node:crypto';
import type {
  HostFileUploads,
  HostModelController,
  HostMessageFeedbackFailure,
  HostMessageFeedbackItem,
  HostMessageFeedbackService,
  HostPromptContentPart,
  LlmRuntime,
  ModelCatalog,
  ModelSelection,
  SessionEventEntry,
  SessionController,
  SessionFollowFrame,
  SessionPage,
  SessionSummary,
  SessionWireEvent,
  SessionWireHeader,
  TurnWindow,
  WorkspaceRegistry,
} from '../host-api.js';
import type {
  ConnectorScope,
  Logger,
  MessageFeedbackCategory,
  MessageFeedbackDeleteResult,
  MessageFeedbackItem,
  MessageFeedbackListResult,
  SessionModelCatalogResult,
  SessionModelSelectResult,
  SessionModelSelection,
  SessionPresetGetResult,
  TransportEnvelope,
  UnknownRecord,
} from '../types.js';
import { errorCode, errorMessage, isRecord } from '../types.js';
import { AttachmentIndex } from './attachment-index.js';
import {
  isLocalMarkdownImagePath,
  markdownImageDestinations,
  resolveAttachmentLinkPath,
  rewriteAttachmentLinks,
} from './attachment-markdown.js';
import { attachmentID, extractAttachmentCandidates, extractMessageAttachmentCandidates } from './attachment-extract.js';
import type { AttachmentCandidate, MessageAttachmentCandidate } from './attachment-extract.js';
import { AttachmentFetcher, guessKind, guessMime } from './attachment-fetch.js';
import type { AttachmentByteReader, AttachmentUploader, MessageAttachmentByteReader } from './attachment-fetch.js';
import type { AttachmentDiagnosticSink } from './attachment-diagnostics.js';
import { displayName, evaluateAttachmentPath, ATTACHMENT_ERROR_TOO_LARGE, ATTACHMENT_ERROR_UNAVAILABLE, ATTACHMENT_ERROR_UNKNOWN } from './attachment-policy.js';
import { CursorJournal } from './cursor-journal.js';
import {
  feedbackDeleteInput,
  feedbackListInput,
  feedbackPutInput,
  modelCatalogInput,
  modelSelectInput,
  pageInput,
  presetGetInput,
  promptInput,
  sessionSyncInput,
  sessionMessageFetchInput,
  generatedExpertListInput,
  generatedExpertRefInput,
  sessionAddress,
} from './input-validation.js';
import type {
  PageInputParams,
  PromptInputParams,
  PromptPartInput,
  SessionFeedbackDeleteInputParams,
  SessionFeedbackListInputParams,
  SessionFeedbackPutInputParams,
  SessionModelCatalogInputParams,
  SessionModelSelectInputParams,
  SessionSyncInputParams,
  SessionMessageFetchInput,
} from './input-validation.js';
import { PromptAttachmentAdmitter } from './prompt-attachments.js';
import type { AttachmentByteDownloader } from './prompt-attachments.js';
import { protocolError } from './request-cache.js';
import { queuePage } from './session-queue.js';
import { fitTranscriptBudget } from './transcript-budget.js';
import type { TranscriptExpertDisplay } from './generated-expert-presentation.js';
import type { GeneratedExpertBodyProblem, GeneratedExpertRejection } from './generated-expert-prompt-guard.js';
import { generatedExpertBodyProblem } from './generated-expert-prompt-guard.js';
import { generatedExpertSkillName } from './generated-expert-skill-provider.js';
import { SessionListPager } from './session-list-pager.js';
import type { SessionListPage } from './session-list-pager.js';
import type { WorkspacePolicy } from './workspace-policy.js';
import { workspaceMainDirectory } from './workspace-directory.js';

export interface SessionListParams {
  readonly cursor?: string;
  readonly workspaceId?: string;
  readonly workspaceIds?: readonly string[];
  readonly pageCursor?: string;
  readonly pageBytes?: number;
}

export interface SessionCreateParams {
  readonly workspaceId: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly agentPreset?: string;
}

export interface SessionPageParams extends PageInputParams {
  readonly workspaceId?: string;
}

export interface SessionTranscriptParams extends PageInputParams {
  readonly workspaceId?: string;
}

export interface TranscriptMessage {
  readonly id: string;
  /** True only for a real non-empty Host payload.id, never a display fallback. */
  readonly idPersistent?: true;
  readonly seq: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly text: string;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly isError?: boolean;
  /** Display-safe one-line description of a tool step; never a raw path. */
  readonly summary?: string;
  readonly status?: 'ok' | 'error';
  readonly durationMs?: number;
  /** DSH turn ordinal so the App can fold one turn into one card. */
  readonly turn?: number;
  /** DSH step ordinal from event.data.step when present. */
  readonly step?: number;
  readonly attachments?: readonly TranscriptAttachment[];
  /** Optional display-only expert projection; text always retains the raw command. */
  readonly expert?: TranscriptExpertDisplay;
  readonly delivery?: boolean;
  /** True when `text` is an inline preview; full text is read via `message.fetch`. */
  readonly partialText?: boolean;
  /** Total UTF-8 byte length of full text when `partialText` is true. */
  readonly fullTextBytes?: number;
  readonly occurredAt: string;
}

/** Lifecycle facts of one DSH turn derived from persistent turn/start and turn/end events. */
export interface TranscriptTurnInfo {
  readonly turn: number;
  readonly startSeq?: number;
  readonly startTime?: string;
  readonly endSeq?: number;
  readonly endTime?: string;
  readonly reason?: string;
  readonly durationMs?: number;
  readonly errorMessage?: string;
}

export interface MessageContentResult {
  readonly sessionId: string;
  readonly seq: number;
  readonly offsetBytes: number;
  readonly nextOffsetBytes: number;
  readonly fullBytes: number;
  readonly done: boolean;
  readonly text: string;
}

/** Display-safe projection; the desktop path never appears here. */
export interface TranscriptAttachment {
  readonly attachmentId: string;
  readonly kind: 'image' | 'file';
  readonly name: string;
  readonly mime: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
  readonly source: 'deliverable' | 'message' | 'tool';
  readonly description?: string;
  readonly state: 'known' | 'failed' | 'unavailable';
  readonly errorCode?: string;
}

export interface TranscriptResult {
  readonly messages: TranscriptMessage[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
  readonly active: boolean;
  readonly turnEndSeq?: number;
  readonly truncated?: boolean;
  readonly expertRejected?: { readonly reason: GeneratedExpertRejection; readonly at: number };
  readonly turns?: readonly TranscriptTurnInfo[];
}

export type SessionSyncParams = SessionSyncInputParams;

export const SESSION_SYNC_PROJECTION_VERSION = 3;

export interface SessionSyncResult {
  readonly mode: 'snapshot' | 'delta';
  readonly messages: TranscriptMessage[];
  readonly throughSeq: number;
  readonly hasMore: boolean;
  readonly projectionVersion: typeof SESSION_SYNC_PROJECTION_VERSION;
  readonly active: boolean;
  readonly turnEndSeq?: number;
  readonly truncated?: boolean;
  readonly expertRejected?: { readonly reason: GeneratedExpertRejection; readonly at: number };
  readonly historyCursor?: string;
  readonly historyHasMore?: boolean;
  readonly turns?: readonly TranscriptTurnInfo[];
}

export interface SessionPromptParams extends PromptInputParams {
  readonly workspaceId?: string;
}

export interface SessionGeneratedExpertPromptParams extends SessionPromptParams {
  readonly expert?: unknown;
}

export interface GeneratedExpertListParams {
  readonly workspaceId?: unknown;
}

export interface GeneratedExpertSummary {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly profession: string;
  readonly revision: string;
  readonly command: string;
}

export interface GeneratedExpertListResult {
  readonly experts: readonly GeneratedExpertSummary[];
  readonly unavailableCount: number;
}

/** Desktop-local generated experts. The Connector never exposes role text. */
export interface GeneratedExpertService {
  list(workspaceId: string, signal: AbortSignal): Promise<GeneratedExpertListResult>;
  check(name: string, revision: string, signal: AbortSignal): Promise<{ readonly revision: string }>;
  rejection(sessionId: string): { readonly reason: GeneratedExpertRejection; readonly at: number } | null;
}

export type SessionModelCatalogParams = SessionModelCatalogInputParams;
export type SessionPresetGetParams = SessionModelCatalogInputParams;
export type SessionModelSelectParams = SessionModelSelectInputParams;
export type SessionFeedbackListParams = SessionFeedbackListInputParams;
export type SessionFeedbackPutParams = SessionFeedbackPutInputParams;
export type SessionFeedbackDeleteParams = SessionFeedbackDeleteInputParams;

/** Wiring for phone-uploaded prompt attachments. */
export interface PromptAttachmentAdmitterWiring {
  /** The Host file-upload service; absent Hosts refuse attachment prompts. */
  readonly uploads: HostFileUploads | undefined;
  readonly downloads: AttachmentByteDownloader;
}

export interface SessionAttachmentFetchParams {
  readonly sessionId: unknown;
  readonly workspaceId?: string;
  readonly attachmentId: unknown;
}

export interface SessionQueueListParams {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly itemId?: string;
  readonly offset?: number;
  readonly revision?: string;
}

export interface SessionQueueUpdateParams {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly itemId: string;
  readonly action: 'remove' | 'steer';
}

export interface SessionCancelParams {
  readonly sessionId: unknown;
  readonly workspaceId?: string;
  readonly reason?: unknown;
}

export interface SessionFollowParams {
  readonly sessionId: unknown;
  readonly workspaceId?: string;
  readonly cursor?: unknown;
  readonly followId?: string;
  readonly maxMessages?: number;
  readonly turnWindow?: TurnWindow;
  readonly compact?: boolean;
}

export interface SessionUnfollowParams {
  readonly sessionId: unknown;
  readonly followId?: string;
}

export interface SessionSummaryView {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly status: 'running' | 'idle';
  readonly updatedAt: string;
  readonly agentAvailable: boolean;
  readonly blank: boolean;
  readonly formatStatus: string;
}

export interface HostSessionAdapterOptions {
  readonly controller: SessionController;
  readonly modelController: HostModelController;
  readonly llm: LlmRuntime;
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly policy: WorkspacePolicy;
  readonly deviceId: string;
  readonly emit: (event: TransportEnvelope) => void;
  readonly journal?: CursorJournal;
  readonly logger?: Logger;
  /** Optional Host service; old Hosts fail with method_not_supported. */
  readonly messageFeedback?: HostMessageFeedbackService;
  readonly attachments?: AttachmentWiring;
  /** Turns Server-verified phone attachment ids into DSH prompt receipts. */
  readonly promptAttachments?: PromptAttachmentAdmitterWiring;
  /** Read-only generated-expert labels; display failures never block a transcript. */
  readonly expertDisplay?: {
    project(text: string): Promise<TranscriptExpertDisplay | undefined>;
  };
  /** Local AI-created expert directory and exact-revision verification. */
  readonly generatedExperts?: GeneratedExpertService;
}

/** Byte plumbing the Connector runtime supplies; the adapter owns the policy. */
export interface AttachmentWiring {
  readonly index?: AttachmentIndex;
  readonly readBytes: AttachmentByteReader;
  readonly readMessage?: MessageAttachmentByteReader;
  readonly upload: AttachmentUploader;
  readonly diagnostic?: AttachmentDiagnosticSink;
  readonly maxBytes?: number;
  readonly allowOutsideWorkspace?: boolean;
  readonly toolAllowlist?: readonly string[];
}

interface FollowSubscription {
  readonly controller: AbortController;
  readonly id: string;
}

interface ExternalSessionEvent {
  readonly eventId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly occurredAt: string;
  readonly data: TransportEnvelope;
}

/** DSH 0.4 Host adapter. All version-specific Session calls stay in this file. */
export class HostSessionAdapter {
  readonly #controller: SessionController;
  readonly #modelController: HostModelController;
  readonly #llm: LlmRuntime;
  readonly #workspaceRegistry: WorkspaceRegistry;
  readonly #policy: WorkspacePolicy;
  readonly #deviceId: string;
  readonly #emit: (event: TransportEnvelope) => void;
  readonly #logger: Logger;
  readonly #messageFeedback: HostMessageFeedbackService | undefined;
  readonly #journal: CursorJournal;
  readonly #attachments: AttachmentWiring | undefined;
  readonly #attachmentIndex: AttachmentIndex | undefined;
  readonly #attachmentFetcher: AttachmentFetcher | undefined;
  readonly #promptAttachments: PromptAttachmentAdmitter | undefined;
  readonly #expertDisplay: HostSessionAdapterOptions['expertDisplay'];
  readonly #generatedExperts: HostSessionAdapterOptions['generatedExperts'];
  #sessions = new Map<string, string>();
  readonly #follows = new Map<string, FollowSubscription>();
  readonly #sessionOperations = new Map<string, Promise<void>>();
  readonly #listPager = new SessionListPager<SessionSummaryView>();

  constructor({
    controller,
    modelController,
    llm,
    workspaceRegistry,
    policy,
    deviceId,
    emit,
    journal = new CursorJournal(),
    logger = console,
    messageFeedback,
    attachments,
    promptAttachments,
    expertDisplay,
    generatedExperts,
  }: HostSessionAdapterOptions) {
    this.#controller = controller;
    this.#modelController = modelController;
    this.#llm = llm;
    this.#workspaceRegistry = workspaceRegistry;
    this.#policy = policy;
    this.#deviceId = deviceId;
    this.#emit = emit;
    this.#journal = journal;
    this.#logger = logger;
    this.#messageFeedback = messageFeedback;
    this.#attachments = attachments;
    this.#promptAttachments = promptAttachments === undefined
      ? undefined
      : new PromptAttachmentAdmitter({ uploads: promptAttachments.uploads, download: promptAttachments.downloads });
    this.#expertDisplay = expertDisplay;
    this.#generatedExperts = generatedExperts;
    if (attachments) {
      this.#attachmentIndex = attachments.index ?? new AttachmentIndex();
      this.#attachmentFetcher = new AttachmentFetcher({
        index: this.#attachmentIndex,
        readBytes: attachments.readBytes,
        ...(attachments.readMessage ? { readMessage: attachments.readMessage } : {}),
        upload: attachments.upload,
        ...(attachments.diagnostic ? { diagnostic: attachments.diagnostic } : {}),
        maxBytes: attachments.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
        resolveWorkspaceRoot: (_sessionId, workspaceId) => this.#workspaceRoot(workspaceId),
      });
    }
  }

  async list(
    params: SessionListParams, { signal, requestId = 'local' }: { readonly signal: AbortSignal; readonly requestId?: string },
  ): Promise<SessionListPage<SessionSummaryView>> {
    this.#requireScope('read');
    if (params.workspaceIds !== undefined && (!Array.isArray(params.workspaceIds)
      || params.workspaceIds.some((id) => typeof id !== 'string' || id.length === 0))) {
      throw protocolError('invalid_request', 'workspaceIds must contain workspace IDs');
    }
    if (params.pageCursor !== undefined && (typeof params.pageCursor !== 'string' || !params.pageCursor)) {
      throw protocolError('invalid_request', 'Invalid Session list page cursor');
    }
    if (params.pageBytes !== undefined && (!Number.isSafeInteger(params.pageBytes) || params.pageBytes < 1024)) {
      throw protocolError('invalid_request', 'Invalid Session list frame budget');
    }
    if (params.pageCursor !== undefined && params.pageBytes === undefined) {
      throw protocolError('invalid_request', 'Session list page cursor requires a frame budget');
    }
    this.#refreshWorkspaces();
    const allowed = new Set(this.#policy.list()
      .map((workspace) => workspace.id)
      .filter((id) => (!params.workspaceId || id === params.workspaceId)
        && (params.workspaceIds === undefined || params.workspaceIds.includes(id))));
    if (params.pageCursor !== undefined) {
      signal.throwIfAborted();
      return this.#listPager.next(params.pageCursor, requestId, [...allowed],
        (summary) => allowed.has(summary.workspaceId)
          && this.#policy.allowsWorkspace(summary.workspaceId)
          && this.#sessions.get(summary.sessionId) === summary.workspaceId, params.pageBytes);
    }
    if (allowed.size === 0) return { sessions: [] };
    // DSH 0.4's SessionListRequest only accepts cursor. Filter the complete
    // Host result here so an unsupported hint never broadens the query.
    const page = await this.#controller.list({ cursor: params.cursor }, signal);
    signal.throwIfAborted();
    const items = page.items.map((summary) => this.#remember(summary))
      .filter((summary): summary is SessionSummaryView => summary !== null
        && allowed.has(summary.workspaceId)
        && this.#policy.allowsWorkspace(summary.workspaceId));
    // Old Servers do not request paging. Never send them an incomplete list.
    return params.pageBytes === undefined ? { sessions: items }
      : this.#listPager.first(items, requestId, [...allowed], params.pageBytes);
  }

  async create(params: SessionCreateParams): Promise<TransportEnvelope> {
    // DSH 0.4.1 removed the built-in cordis preset and resolves it to standard, so the
    // Host would echo a different id than requested. Refuse before touching the Host:
    // no orphan Session, no silent mode downgrade.
    if (params.agentPreset !== undefined && params.agentPreset !== 'standard' && params.agentPreset !== 'ptc') {
      throw protocolError('unsupported_parameter', 'Only the standard and ptc Session presets are available remotely; cordis was retired by DSH 0.4.1');
    }
    if (params.title !== undefined) {
      throw protocolError('unsupported_parameter', 'DSH session.create does not accept a title');
    }
    const workspace = this.#policy.authorize(params.workspaceId, 'prompt');
    if (params.cwd !== undefined) {
      throw protocolError('unsupported_parameter', 'Use an authorized workspaceId; arbitrary cwd is not supported');
    }
    const created = await this.#controller.create({
      workspaceId: workspace.id,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      ...(params.agentPreset ? { agentPreset: params.agentPreset } : {}),
    });
    this.#sessions.set(created.sessionId, workspace.id);
    return { ...created, workspaceId: workspace.id };
  }

  async page(params: SessionPageParams, { signal }: { readonly signal: AbortSignal }): Promise<TransportEnvelope> {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    await this.#authorizeSession(sessionId, 'read', params.workspaceId);
    const result = await this.#controller.events(pageInput(params), signal);
    const items = result.records.map((record) => ({
      type: record.type,
      event: this.#externalEvent(record.event, sessionId),
    }));
    const firstSeq = items[0]?.event.seq;
    return {
      items,
      hasMore: result.hasMore,
      ...(result.hasMore && firstSeq !== undefined && firstSeq > 0 ? { nextCursor: String(firstSeq) } : {}),
    };
  }

  /**
   * Mobile-facing stable transcript. DSH event payloads stay inside this
   * adapter; callers receive role/text/tool metadata only.
   */
  async transcript(
    params: SessionTranscriptParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<TranscriptResult> {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    const workspaceId = await this.#authorizeSession(sessionId, 'read', params.workspaceId);
    const running = await this.#sessionRunning(sessionId, signal);
    const pageRequest = pageInput(params);
    const result = await this.#controller.events({
      ...pageRequest,
      turnWindow: pageRequest.turnWindow ?? defaultTurnWindow(pageRequest.maxMessages ?? 50),
    }, signal);
    return this.#projectTranscriptWindow({
      sessionId,
      workspaceId,
      records: result.records,
      hostHasMore: result.hasMore,
      running,
      signal,
    });
  }

  /**
   * Serves read-only `session.message.fetch`: one UTF-8-boundary-aligned byte slice
   * of an append-origin user/assistant message's full text (same link rewriting
   * rules as inline messages, capped at 8 MiB total).
   */
  async 'message.fetch'(
    params: SessionMessageFetchInput,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<MessageContentResult> {
    const input = sessionMessageFetchInput(params);
    const workspaceId = await this.#authorizeSession(input.sessionId, 'read', input.workspaceId);
    // Host events() has no exact-seq lookup; exclusive beforeSeq=seq+1 with
    // maxMessages=1 bounds the page to records ending at seq (seq itself included).
    const page = await this.#controller.events({
      address: sessionAddress(input.sessionId),
      beforeSeq: input.seq + 1,
      maxMessages: 1,
    }, signal);
    const event = page.records.find((item) => item.event.seq === input.seq)?.event;
    if (!event || (event.type !== 'user/message' && event.type !== 'assistant/message') || !isAppendTranscriptEvent(event)) {
      throw protocolError('not_found', 'Message not found in session transcript');
    }
    const data = isRecord(event.data) ? event.data : {};
    if (event.type === 'user/message') {
      const source = isRecord(data.source) ? data.source : undefined;
      const kind = typeof source?.kind === 'string' ? source.kind : undefined;
      if (kind !== undefined && kind !== 'user') {
        throw protocolError('not_found', 'Message is not user-authored');
      }
    }
    const payload = isRecord(data.message) ? data.message : data;
    let fullText = messageText(payload.content);
    if (this.#attachments && fullText.includes('](')) {
      const candidates = extractAttachmentCandidates(page.records, {
        sessionId: input.sessionId,
        ...(this.#attachments.toolAllowlist ? { toolAllowlist: this.#attachments.toolAllowlist } : {}),
      }).filter((candidate) => candidate.turn <= 0 || candidate.seq <= event.seq);
      fullText = rewriteAttachmentLinks(fullText, candidates, this.#workspaceRoot(workspaceId));
    }
    const bytes = Buffer.from(fullText, 'utf8');
    const total = bytes.length;
    if (total > MAX_MESSAGE_FETCH_FULL_BYTES) {
      throw protocolError('payload_too_large', 'Message text exceeds the 8 MiB fetch limit');
    }
    if (input.offsetBytes > total) {
      throw protocolError('invalid_request', 'offsetBytes exceeds message text length');
    }
    if (input.offsetBytes > 0 && input.offsetBytes < total && isUtf8Continuation(bytes.at(input.offsetBytes))) {
      // Keep Connector and Server validation aligned: callers may only resume
      // from an offset returned by a previous UTF-8-aligned slice.
      throw protocolError('invalid_request', 'offsetBytes must be a UTF-8 code point boundary');
    }
    let start = input.offsetBytes;
    while (start < total && isUtf8Continuation(bytes.at(start))) start += 1;
    let end = Math.min(total, start + input.limitBytes);
    while (end > start && end < total && isUtf8Continuation(bytes.at(end))) end -= 1;
    return {
      sessionId: input.sessionId,
      seq: input.seq,
      offsetBytes: start,
      nextOffsetBytes: end,
      fullBytes: total,
      done: end >= total,
      text: bytes.subarray(start, end).toString('utf8'),
    };
  }

  /**
   * Read-only `session.sync`. Snapshot reuses the exact transcript projection on
   * one observed Host page; delta pages backward through `controller.events` under
   * a pinned cut and is returned only when every persistent seq in
   * `(afterSeq, throughSeq]` is provably present with complete context.
   */
  async sync(
    params: SessionSyncParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<SessionSyncResult> {
    const input = sessionSyncInput(params);
    const sessionId = sessionAddress(input.sessionId).sessionId;
    const workspaceId = await this.#authorizeSession(sessionId, 'read', input.workspaceId);
    const running = await this.#sessionRunning(sessionId, signal);
    if (input.afterSeq !== undefined) {
      const delta = await this.#syncDelta(sessionId, workspaceId, input.afterSeq, input.limit, running, signal);
      if (delta !== null) return delta;
    }
    return this.#syncSnapshot(sessionId, workspaceId, input.limit, running, signal);
  }

  async #syncSnapshot(
    sessionId: string,
    workspaceId: string,
    limit: number,
    running: boolean | undefined,
    signal: AbortSignal,
  ): Promise<SessionSyncResult> {
    const result = await this.#controller.events({
      address: sessionAddress(sessionId),
      maxMessages: limit,
      turnWindow: defaultTurnWindow(limit),
    }, signal);
    const projected = await this.#projectTranscriptWindow({
      sessionId,
      workspaceId,
      records: result.records,
      hostHasMore: result.hasMore,
      running,
      signal,
    });
    return {
      mode: 'snapshot',
      messages: projected.messages,
      throughSeq: nonNegativeCursor(result.cursor),
      hasMore: false,
      projectionVersion: SESSION_SYNC_PROJECTION_VERSION,
      active: projected.active,
      ...(projected.turnEndSeq === undefined ? {} : { turnEndSeq: projected.turnEndSeq }),
      ...(projected.truncated === undefined ? {} : { truncated: projected.truncated }),
      ...(projected.expertRejected === undefined ? {} : { expertRejected: projected.expertRejected }),
      ...(projected.nextCursor === undefined ? {} : { historyCursor: projected.nextCursor }),
      historyHasMore: projected.hasMore,
      ...(projected.turns && projected.turns.length > 0 ? { turns: projected.turns } : {}),
    };
  }

  /**
   * Returns null whenever continuous persistent-log coverage cannot be proven
   * within the bounded delta page budget; the caller then serves a snapshot.
   * Reads at most MAX_SYNC_DELTA_PAGES Host event pages so a following snapshot
   * fallback keeps the whole command within MAX_SYNC_HOST_PAGES event reads.
   */
  async #syncDelta(
    sessionId: string,
    workspaceId: string,
    afterSeq: number,
    limit: number,
    running: boolean | undefined,
    signal: AbortSignal,
  ): Promise<SessionSyncResult | null> {
    const address = sessionAddress(sessionId);
    const first = await this.#controller.events({ address, maxMessages: limit }, signal);
    signal.throwIfAborted();
    if (!isSessionEventPage(first)) return null;
    const upperCut = first.cursor;
    if (upperCut <= afterSeq) {
      // The observed log cut is at or below afterSeq, proving no newer persistent
      // events exist. Never advance throughSeq past the observed Host cursor.
      const projected = await this.#projectTranscriptWindow({
        sessionId,
        workspaceId,
        records: first.records,
        hostHasMore: false,
        running,
        signal,
      });
      return syncDeltaResult(projected, [], nonNegativeCursor(upperCut), false);
    }

    const targetStartSeq = afterSeq + 1;
    const targetEndSeq = Math.min(upperCut, afterSeq + limit);
    const collected = new Map<number, SessionEventEntry>();
    let minCollectedSeq: number | null = null;
    const triedBeforeSeqs = new Set<number>();
    let pagesRead = 0;
    let currentRecords: readonly SessionEventEntry[] = first.records;

    while (true) {
      signal.throwIfAborted();
      const ingested = ingestPageRecords(collected, currentRecords);
      if (!ingested.valid) return null;
      if (ingested.minSeq !== null) {
        minCollectedSeq = minCollectedSeq === null ? ingested.minSeq : Math.min(minCollectedSeq, ingested.minSeq);
      }
      pagesRead += 1;

      const floor = contiguousRunFloor(collected, targetEndSeq);
      const targetCovered = floor !== null && floor <= targetStartSeq;
      if (targetCovered && floor !== null) {
        const windowRecords: SessionEventEntry[] = [];
        for (let seq = floor; seq <= targetEndSeq; seq += 1) {
          const record = collected.get(seq);
          if (record === undefined) return null;
          windowRecords.push(record);
        }
        const attempt = await this.#tryProjectDelta(
          sessionId, workspaceId, afterSeq, targetEndSeq, upperCut, windowRecords, running, signal,
        );
        if (attempt !== 'need-context') return attempt;
      }

      if (pagesRead >= MAX_SYNC_DELTA_PAGES) return null;
      // Host has no afterSeq. Extend the contiguous run ending at targetEndSeq via
      // exclusive beforeSeq=floor, or fetch the window ending right at targetEndSeq.
      const candidates = floor !== null
        ? [floor]
        : [targetEndSeq + 1, ...(minCollectedSeq !== null ? [minCollectedSeq] : [])];
      const nextBeforeSeq = candidates.find((seq) => seq > 0 && !triedBeforeSeqs.has(seq));
      if (nextBeforeSeq === undefined) return null;
      triedBeforeSeqs.add(nextBeforeSeq);

      let nextPage: SessionPage;
      try {
        nextPage = await this.#controller.events({
          address,
          throughSeq: upperCut,
          beforeSeq: nextBeforeSeq,
          maxMessages: limit,
        }, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
      signal.throwIfAborted();
      if (!isSessionEventPage(nextPage)) return null;
      currentRecords = nextPage.records;
    }
  }

  /**
   * Projects one contiguous record run through the exact transcript projection,
   * then keeps only seq > afterSeq items. Context before afterSeq only needs the
   * turn markers (exact turn ordinal fold) and still-open tool calls (exact tool
   * correlation): neither produces a message, so transcript budget trimming is
   * spent only on delta messages. Returns 'need-context' when a newer tool result
   * lacks its tool call in the run (more backward context may help), or null when
   * budget/attachment trimming would make the delta incomplete.
   */
  async #tryProjectDelta(
    sessionId: string,
    workspaceId: string,
    afterSeq: number,
    throughSeq: number,
    upperCut: number,
    runRecords: readonly SessionEventEntry[],
    running: boolean | undefined,
    signal: AbortSignal,
  ): Promise<SessionSyncResult | 'need-context' | null> {
    const turnContext: SessionEventEntry[] = [];
    const pendingContextCalls = new Map<string, SessionEventEntry>();
    const deltaRecords: SessionEventEntry[] = [];
    for (const record of runRecords) {
      const event = record.event;
      if (event.seq > afterSeq) {
        deltaRecords.push(record);
        continue;
      }
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        turnContext.push(record);
        continue;
      }
      if (event.type === 'tool/call') {
        const data = isRecord(event.data) ? event.data : {};
        if (typeof data.callId === 'string' && data.callId) pendingContextCalls.set(data.callId, record);
        continue;
      }
      if (event.type === 'tool/result') {
        if (!isAppendTranscriptEvent(event)) continue;
        const data = isRecord(event.data) ? event.data : {};
        const payload = isRecord(data.message) ? data.message : data;
        if (typeof payload.toolCallId === 'string' && payload.toolCallId) pendingContextCalls.delete(payload.toolCallId);
      }
    }
    const contextPrefix = [...turnContext, ...pendingContextCalls.values()]
      .sort((left, right) => left.event.seq - right.event.seq);
    const compactRecords = [...contextPrefix, ...deltaRecords];

    const openToolCalls = new Set<string>();
    for (const record of compactRecords) {
      const event = record.event;
      if (event.type === 'tool/call') {
        const data = isRecord(event.data) ? event.data : {};
        if (typeof data.callId === 'string' && data.callId) openToolCalls.add(data.callId);
        continue;
      }
      if (event.type === 'tool/result') {
        if (!isAppendTranscriptEvent(event)) continue;
        const data = isRecord(event.data) ? event.data : {};
        const payload = isRecord(data.message) ? data.message : data;
        const callId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
        if (!callId) continue;
        if (openToolCalls.has(callId)) openToolCalls.delete(callId);
        else return 'need-context';
      }
    }

    const projected = await this.#projectTranscriptWindow({
      sessionId,
      workspaceId,
      records: compactRecords,
      hostHasMore: false,
      running,
      signal,
    });
    if (projected.truncated || projected.hasMore) return null;

    const messages = projected.messages.filter((message) => message.seq > afterSeq);
    messages.sort((left, right) => left.seq - right.seq);

    if (this.#attachments) {
      const deliveredIds = new Set<string>();
      for (const message of messages) {
        for (const attachment of message.attachments ?? []) deliveredIds.add(attachment.attachmentId);
      }
      const wiring = this.#attachments;
      const candidates = extractAttachmentCandidates(compactRecords, {
        sessionId,
        ...(wiring.toolAllowlist ? { toolAllowlist: wiring.toolAllowlist } : {}),
      });
      for (const candidate of candidates) {
        if (candidate.seq <= afterSeq) continue;
        const id = attachmentID(sessionId, candidate.source, candidate.seq, candidate.index);
        if (!deliveredIds.has(id)) return null;
      }
    }

    return syncDeltaResult(projected, messages, throughSeq, throughSeq < upperCut);
  }

  /**
   * Shared transcript projection over one Host event window. `hostHasMore` is the
   * backward-history flag of that window (never forward sync progress).
   */
  async #projectTranscriptWindow({
    sessionId,
    workspaceId,
    records,
    hostHasMore,
    running,
    signal,
  }: {
    readonly sessionId: string;
    readonly workspaceId: string;
    readonly records: readonly SessionEventEntry[];
    readonly hostHasMore: boolean;
    readonly running: boolean | undefined;
    readonly signal: AbortSignal;
  }): Promise<TranscriptResult> {
    const messages: TranscriptMessage[] = [];
    const messageTurns = new WeakMap<TranscriptMessage, number>();
    const workspaceRoot = this.#workspaceRoot(workspaceId);
    const calls = new Map<string, { readonly name: string; readonly summary: string; readonly turn: number; readonly startedAt: number; readonly step?: number }>();
    const turnFacts = new Map<number, MutableTurnFact>();
    let active = false;
    let turnEndSeq = 0;
    let truncated = false;
    let currentTurn = 0;
    let nextTurn = 1;

    for (const record of records) {
      const event = record.event;
      const seq = Number(event.seq);
      if (event.type === 'turn/start') {
        const data = isRecord(event.data) ? event.data : {};
        const declaredTurn = typeof data.turn === 'number' ? data.turn : 0;
        currentTurn = Number.isSafeInteger(declaredTurn) && declaredTurn > 0 ? declaredTurn : nextTurn;
        nextTurn = Math.max(nextTurn, currentTurn + 1);
        active = true;
        if (!turnFacts.has(currentTurn)) {
          turnFacts.set(currentTurn, {
            turn: currentTurn,
            startSeq: Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined,
            startTimeMs: Number.isFinite(event.time) ? event.time : undefined,
            startTime: Number.isFinite(event.time) ? new Date(event.time).toISOString() : undefined,
            endSeq: undefined,
            endTime: undefined,
            reason: undefined,
            durationMs: undefined,
            errorMessage: undefined,
          });
        }
        continue;
      }
      if (event.type === 'turn/end') {
        active = false;
        if (Number.isSafeInteger(seq) && seq > turnEndSeq) turnEndSeq = seq;
        const data = isRecord(event.data) ? event.data : {};
        const declaredTurn = positiveInt(data.turn);
        const endedTurn = declaredTurn ?? (currentTurn > 0 ? currentTurn : undefined);
        if (endedTurn !== undefined) {
          const reason = isRecord(data.reason) ? data.reason : undefined;
          const rawKind = typeof reason?.kind === 'string' ? reason.kind.trim() : '';
          const kind = rawKind ? rawKind.slice(0, 64) : 'completed';
          const fact = turnFacts.get(endedTurn) ?? {
            turn: endedTurn,
            startSeq: undefined,
            startTimeMs: undefined,
            startTime: undefined,
            endSeq: undefined,
            endTime: undefined,
            reason: undefined,
            durationMs: undefined,
            errorMessage: undefined,
          };
          if (Number.isSafeInteger(seq) && seq >= 0) fact.endSeq = seq;
          if (Number.isFinite(event.time)) fact.endTime = new Date(event.time).toISOString();
          fact.reason = kind;
          if (fact.startTimeMs !== undefined && Number.isFinite(event.time)) {
            fact.durationMs = Math.min(MAX_TURN_DURATION_MS, Math.max(1_000, event.time - fact.startTimeMs));
          }
          if (kind === 'error' && isRecord(reason?.error) && typeof reason.error.message === 'string') {
            const summary = singleLine(reason.error.message, workspaceRoot);
            if (summary) fact.errorMessage = summary;
          }
          turnFacts.set(endedTurn, fact);
        }
        continue;
      }
      // Tool calls collapse into one-line steps: the phone shows what ran and
      // whether it succeeded, while arguments and outputs stay on the desktop.
      if (event.type === 'tool/call') {
        const data = isRecord(event.data) ? event.data : {};
        const callId = typeof data.callId === 'string' ? data.callId : '';
        if (!callId) continue;
        const callTurn = positiveInt(data.turn) ?? currentTurn;
        const callStep = positiveInt(data.step);
        calls.set(callId, {
          name: typeof data.name === 'string' && data.name ? data.name : 'tool',
          summary: summarizeToolArguments(data.arguments, workspaceRoot),
          turn: callTurn,
          startedAt: event.time,
          ...(callStep !== undefined ? { step: callStep } : {}),
        });
        continue;
      }
      if (event.type === 'tool/result') {
        if (!isAppendTranscriptEvent(event)) continue;
        const data = isRecord(event.data) ? event.data : {};
        const payload = isRecord(data.message) ? data.message : data;
        const callId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
        if (!callId) continue;
        const call = calls.get(callId);
        calls.delete(callId);
        if (!call) continue;
        const elapsed = Number.isFinite(call.startedAt) ? event.time - call.startedAt : 0;
        const message: TranscriptMessage = {
          id: `tool-${callId}`,
          seq,
          role: 'tool',
          text: '',
          toolName: call.name,
          toolCallId: callId,
          summary: call.summary,
          status: payload.isError === true ? 'error' : 'ok',
          ...(Number.isFinite(elapsed) && elapsed > 0 ? { durationMs: Math.min(elapsed, MAX_TOOL_DURATION_MS) } : {}),
          ...(call.turn > 0 ? { turn: call.turn } : {}),
          ...(call.step !== undefined ? { step: call.step } : {}),
          occurredAt: new Date(event.time).toISOString(),
        };
        messages.push(message);
        messageTurns.set(message, call.turn);
        continue;
      }
      // Reasoning blocks stay on the desktop: only user-authored text and the
      // assistant's visible reply belong in the mobile transcript. Replacement
      // surface copies (compaction/rewrites) are model-only and must not appear
      // as extra chat bubbles on the phone.
      if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
      if (!isAppendTranscriptEvent(event)) continue;
      const data = isRecord(event.data) ? event.data : {};
      if (event.type === 'user/message') {
        // DSH also records injected runtime/time/skill context as user/message.
        // Only actual user-authored turns belong in a chat transcript.
        const source = isRecord(data.source) ? data.source : undefined;
        const kind = typeof source?.kind === 'string' ? source.kind : undefined;
        if (kind !== undefined && kind !== 'user') continue;
      }
      const payload = isRecord(data.message) ? data.message : data;
      const text = messageText(payload.content);
      const messageAttachments = event.type === 'user/message'
        ? this.#projectMessageAttachments(
            sessionId,
            workspaceId,
            extractMessageAttachmentCandidates(payload, { sessionId, seq }),
          )
        : [];
      if (!text && messageAttachments.length === 0) continue;
      const persistentId = typeof payload.id === 'string' && payload.id ? payload.id : undefined;
      const expert = event.type === 'user/message' && this.#expertDisplay
        ? await this.#expertDisplay.project(text).catch(() => undefined)
        : undefined;
      // Oversized replies are previewed inline (still well under page budgets)
      // with partialText metadata so the App fetches the complete text via
      // session.message.fetch and replaces `text` wholesale by seq.
      const fullBytes = Buffer.byteLength(text, 'utf8');
      const partial = fullBytes > MAX_INLINE_MESSAGE_BYTES;
      const displayText = partial ? utf8Prefix(text, PREVIEW_MESSAGE_BYTES) : text;
      const assistantTurn = event.type === 'assistant/message' ? (positiveInt(data.turn) ?? currentTurn) : currentTurn;
      const step = event.type === 'assistant/message' ? positiveInt(data.step) : undefined;
      const message: TranscriptMessage = {
        // Keep the historical display fallback; only a real Host id gains the marker.
        id: persistentId ?? `message-${seq}`,
        ...(persistentId === undefined ? {} : { idPersistent: true }),
        seq,
        role: event.type === 'user/message' ? 'user' : 'assistant',
        text: displayText,
        ...(messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
        ...(expert === undefined ? {} : { expert }),
        // A user message is recorded before its own turn/start; explicit
        // event.data.turn is authoritative for assistant messages across pages.
        ...(event.type === 'assistant/message' && assistantTurn > 0 ? { turn: assistantTurn } : {}),
        ...(step !== undefined ? { step } : {}),
        ...(partial ? { partialText: true, fullTextBytes: fullBytes } : {}),
        occurredAt: new Date(event.time).toISOString(),
      };
      messages.push(message);
      messageTurns.set(message, assistantTurn);
    }

    // Keep the newest conversation and let older content load through the
    // normal cursor path. Whole older messages moved past the window edge are
    // normal cursor paging (hasMore/nextCursor), never text truncation.
    let total = messages.reduce((sum, message) => sum + message.text.length, 0);
    let firstVisible = 0;
    while (firstVisible < messages.length - 1 && total > MAX_TRANSCRIPT_CHARS) {
      total -= messages[firstVisible]?.text.length ?? 0;
      firstVisible += 1;
    }
    let visible = messages.slice(firstVisible);
    if (this.#attachments) {
      await this.#attachDeclarations(sessionId, workspaceId, records, visible, messageTurns, signal);
    }
    const budget = fitTranscriptBudget(visible);
    visible = budget.messages;
    truncated = truncated || budget.truncated;
    const droppedOlder = firstVisible > 0 || budget.droppedMessages;
    const firstRecordSeq = records[0]?.event.seq;
    const cursorSeq = visible[0]?.seq ?? firstRecordSeq;
    const hasMore = hostHasMore || droppedOlder;
    const expertRejected = this.#generatedExperts?.rejection(sessionId) ?? null;
    return {
      messages: visible,
      hasMore,
      ...(hasMore && cursorSeq !== undefined && cursorSeq > 0 ? { nextCursor: String(cursorSeq) } : {}),
      active: running ?? active,
      ...(turnEndSeq > 0 ? { turnEndSeq } : {}),
      ...(truncated ? { truncated: true } : {}),
      ...(expertRejected === null ? {} : { expertRejected }),
      ...(turnFacts.size > 0 ? { turns: [...turnFacts.values()].sort((a, b) => a.turn - b.turn).map(toTurnInfo) } : {}),
    };
  }

  async 'expert.generated.list'(
    params: GeneratedExpertListParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<GeneratedExpertListResult> {
    const input = generatedExpertListInput(params);
    this.#policy.authorize(input.workspaceId, 'read');
    if (!this.#generatedExperts) {
      throw protocolError('method_not_supported', 'Generated experts are unavailable in this Connector');
    }
    const result = await this.#generatedExperts.list(input.workspaceId, signal);
    if (!isRecord(result) || !Array.isArray(result.experts)
      || !Number.isSafeInteger(result.unavailableCount) || result.unavailableCount < 0) {
      throw protocolError('internal_error', 'Generated expert list is invalid');
    }
    return result;
  }

  async 'generated-expert.prompt'(
    params: SessionGeneratedExpertPromptParams,
    { signal, requestId }: { readonly signal: AbortSignal; readonly requestId: string },
  ): Promise<TransportEnvelope> {
    const expert = generatedExpertRefInput(params.expert);
    const sessionId = sessionAddress(params.sessionId).sessionId;
    if (!this.#generatedExperts) {
      throw protocolError('method_not_supported', 'Generated experts are unavailable in this Connector');
    }
    await this.#authorizeSession(sessionId, 'prompt', params.workspaceId);
    return this.#serializeSession(sessionId, async () => {
      await this.#authorizeSession(sessionId, 'prompt', params.workspaceId);
      signal.throwIfAborted();
      const prompt = promptInput(params, requestId);
      if (prompt.mode !== 'queue') {
        throw protocolError('invalid_request', 'Generated expert prompts require queue mode');
      }
      const bodyTexts: string[] = [];
      for (const part of prompt.content) {
        if (part.type === 'text') bodyTexts.push(part.text);
      }
      const bodyProblem = generatedExpertBodyProblem(bodyTexts);
      if (bodyProblem) throw protocolError('invalid_request', generatedExpertBodyProblemMessage(bodyProblem));
      await this.#generatedExperts!.check(expert.name, expert.revision, signal);
      signal.throwIfAborted();
      const command = `/${generatedExpertSkillName(expert.name, expert.revision)}`;
      const content = withGeneratedExpertCommand(prompt.content, command);
      if (content.reduce((total, part) => total + (part.type === 'text' ? Buffer.byteLength(part.text) : 0), 0) > 64 * 1024) {
        throw protocolError('payload_too_large', 'Text prompts are limited to 64 KiB');
      }
      const withCommand = { ...prompt, content };
      const admitted = this.#promptAttachments === undefined
        ? promptRequestWithoutAttachments(withCommand)
        : (await this.#promptAttachments.admit(withCommand, signal)).content;
      const result = await this.#controller.prompt({ ...withCommand, content: admitted }, signal);
      return { ...result, sessionId, requestId, status: 'accepted' };
    });
  }

  async prompt(
    params: SessionPromptParams,
    { signal, requestId }: { readonly signal: AbortSignal; readonly requestId: string },
  ): Promise<TransportEnvelope> {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    await this.#authorizeSession(sessionId, 'prompt', params.workspaceId);
    return this.#serializeSession(sessionId, async () => {
      await this.#authorizeSession(sessionId, 'prompt', params.workspaceId);
      signal.throwIfAborted();
      const prompt = promptInput(params, requestId);
      const admitted = this.#promptAttachments === undefined
        ? promptRequestWithoutAttachments(prompt)
        : (await this.#promptAttachments.admit(prompt, signal)).content;
      const result = await this.#controller.prompt({ ...prompt, content: admitted }, signal);
      return { ...result, sessionId, requestId, status: 'accepted' };
    });
  }

  async 'model.catalog'(
    params: SessionModelCatalogParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<SessionModelCatalogResult> {
    const input = modelCatalogInput(params);
    let catalog: ModelCatalog;
    let workspaceId: string;
    let lastUsed: ModelSelection | null = null;
    let next: ModelSelection | null = null;
    let projectionKind: SessionModelCatalogResult['projectionKind'];
    if (input.sessionId === undefined) {
      this.#policy.authorize(input.workspaceId, 'read');
      workspaceId = input.workspaceId;
      catalog = await this.#modelController.catalog();
      projectionKind = 'new-session';
    } else {
      workspaceId = await this.#authorizeSession(input.sessionId, 'read', input.workspaceId);
      const [sessionCatalog, projections] = await Promise.all([
        this.#modelController.catalog(),
        this.#controller.projections({ sessionId: input.sessionId }, signal),
      ]);
      if (projections === null) throw protocolError('not_found', `Session "${input.sessionId}" was not found`);
      catalog = sessionCatalog;
      lastUsed = projections.values.modelSelection?.lastUsed ?? null;
      next = projections.values.modelSelection?.next ?? null;
      projectionKind = projections.kind;
    }
    return {
      sessionId: input.sessionId ?? '',
      deviceId: this.#deviceId,
      workspaceId,
      default: projectModelSelection(catalog.default),
      lastUsed: lastUsed === null ? null : projectModelSelection(lastUsed),
      next: next === null ? null : projectModelSelection(next),
      effective: projectModelSelection(next ?? catalog.default),
      routableProviders: [...catalog.routableProviders],
      groups: catalog.groups.map((group) => ({
        id: group.id,
        name: group.name,
        models: group.models.map((model) => ({
          id: model.id,
          name: model.name,
          ...model.description === undefined ? {} : { description: model.description },
          ...model.reasoning === undefined ? {} : {
            reasoning: {
              efforts: model.reasoning.efforts.map((effort) => ({ ...effort })),
              ...model.reasoning.defaultEffort === undefined
                ? {}
                : { defaultEffort: model.reasoning.defaultEffort },
            },
          },
          ...model.badge === undefined ? {} : {
            badge: {
              text: typeof model.badge.text === 'string' ? model.badge.text : { ...model.badge.text },
              ...model.badge.tone === undefined ? {} : { tone: model.badge.tone },
            },
          },
        })),
      })),
      failures: catalog.failures.map((failure) => ({
        id: failure.id,
        name: failure.name,
        message: truncate(failure.message || 'Provider models unavailable', 500),
      })),
      projectionKind,
    };
  }

  async 'preset.get'(
    params: SessionPresetGetParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<SessionPresetGetResult> {
    const input = presetGetInput(params);
    const workspaceId = await this.#authorizeSession(input.sessionId, 'read', input.workspaceId);
    const projections = await this.#controller.projections({ sessionId: input.sessionId }, signal);
    if (projections === null) throw protocolError('not_found', `Session "${input.sessionId}" was not found`);
    const agentPreset = projections.values.agentPreset;
    // cordis is read-only here: pre-0.4.1 Sessions keep their logged preset id.
    if (projections.kind !== 'sequenced' || (agentPreset !== 'standard' && agentPreset !== 'cordis' && agentPreset !== 'ptc')) {
      return { sessionId: input.sessionId, workspaceId, status: 'unknown' };
    }
    return { sessionId: input.sessionId, workspaceId, agentPreset, status: 'ready' };
  }

  async 'model.select'(
    params: SessionModelSelectParams,
    { signal, requestId }: { readonly signal: AbortSignal; readonly requestId: string },
  ): Promise<SessionModelSelectResult> {
    const input = modelSelectInput(params);
    const selection: ModelSelection = {
      provider: input.provider,
      model: input.model,
      ...input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort },
    };
    await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
    return this.#serializeSession(input.sessionId, async () => {
      await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
      signal.throwIfAborted();
      const projections = await this.#controller.projections({ sessionId: input.sessionId }, signal);
      if (projections === null) throw protocolError('not_found', `Session "${input.sessionId}" was not found`);
      if (projections.kind === 'migration-required') {
        throw protocolError('session_migration_required', 'Open this Session on the desktop to complete migration before selecting a model');
      }
      const resolved = await this.#controller.resolveAgent(input.sessionId);
      if ('error' in resolved) throwSessionAgentError(resolved.error);
      await this.#requireModel(selection, signal);
      signal.throwIfAborted();
      resolved.agent.model.select(selection);
      return {
        sessionId: input.sessionId,
        requestId,
        selected: projectModelSelection(selection),
      };
    });
  }

  async 'queue.list'(params: SessionQueueListParams, { signal }: { signal: AbortSignal }) {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    if (!params.workspaceId || (params.offset !== undefined && (!Number.isSafeInteger(params.offset) || params.offset < 0 || !params.itemId))) {
      throw protocolError('invalid_request', 'Invalid workspace or queue cursor');
    }
    await this.#authorizeSession(sessionId, 'read', params.workspaceId);
    if (!this.#controller.state) throw protocolError('method_not_supported', 'Host queue state is unavailable');
    const state = await this.#controller.state({ sessionId }, signal);
    if (state.queue === null) throw protocolError('conflict', 'Queue state is unavailable until the Session is active');
    return queuePage(state.queue, params.itemId, params.offset, params.revision);
  }

  async 'queue.update'(params: SessionQueueUpdateParams, { signal }: { signal: AbortSignal }) {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    if (!params.workspaceId || !params.itemId || (params.action !== 'remove' && params.action !== 'steer')) {
      throw protocolError('invalid_request', 'Invalid queue action or target');
    }
    return this.#serializeSession(sessionId, async () => {
      await this.#authorizeSession(sessionId, 'prompt', params.workspaceId);
      if (!this.#controller.state || !this.#controller.updateQueue) throw protocolError('method_not_supported', 'Host queue actions are unavailable');
      const state = await this.#controller.state({ sessionId }, signal);
      if (state.queue === null) throw protocolError('conflict', 'Queue state is unavailable until the Session is active');
      if (!state.queue.some((item) => item.id === params.itemId && item.placement === 'queued')) {
        throw protocolError('conflict', 'Queue item is no longer pending');
      }
      signal.throwIfAborted();
      try {
        return await this.#controller.updateQueue({ sessionId, itemId: params.itemId, action: { kind: params.action } });
      } catch (error) {
        if (['session/queue-item-not-found', 'session/steer-unavailable'].includes(errorCode(error))) {
          throw protocolError('conflict', 'Queue item or current turn is no longer available');
        }
        throw error;
      }
    });
  }

  async 'feedback.list'(
    params: SessionFeedbackListParams,
    { signal }: { readonly signal: AbortSignal; readonly requestId?: string },
  ): Promise<MessageFeedbackListResult> {
    const input = feedbackListInput(params);
    await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
    const service = this.#requireMessageFeedback('list');
    signal.throwIfAborted();
    const result = await invokeMessageFeedback(() => service.list({ sessionId: input.sessionId }));
    signal.throwIfAborted();
    if (!isRecord(result) || result.ok !== true) throwMessageFeedbackResult(result);
    if (!isRecord(result.value) || !Array.isArray(result.value.items)) invalidMessageFeedbackResponse();
    return { items: result.value.items.map(projectMessageFeedbackItem) };
  }

  async 'feedback.put'(
    params: SessionFeedbackPutParams,
    { signal }: { readonly signal: AbortSignal; readonly requestId?: string },
  ): Promise<MessageFeedbackItem> {
    const input = feedbackPutInput(params);
    await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
    return this.#serializeSession(input.sessionId, async () => {
      await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
      const service = this.#requireMessageFeedback('put');
      signal.throwIfAborted();
      const result = await invokeMessageFeedback(() => service.put({
        sessionId: input.sessionId,
        messageId: input.messageId,
        rating: input.rating,
        ...input.category === undefined ? {} : { category: input.category },
        ...input.note === undefined ? {} : { note: input.note },
        ifVersion: input.ifVersion,
      }));
      signal.throwIfAborted();
      if (!isRecord(result) || result.ok !== true) throwMessageFeedbackResult(result);
      return projectMessageFeedbackItem(result.value);
    });
  }

  async 'feedback.delete'(
    params: SessionFeedbackDeleteParams,
    { signal }: { readonly signal: AbortSignal; readonly requestId?: string },
  ): Promise<MessageFeedbackDeleteResult> {
    const input = feedbackDeleteInput(params);
    await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
    return this.#serializeSession(input.sessionId, async () => {
      await this.#authorizeSession(input.sessionId, 'prompt', input.workspaceId);
      const service = this.#requireMessageFeedback('delete');
      signal.throwIfAborted();
      const result = await invokeMessageFeedback(() => service.delete({
        sessionId: input.sessionId,
        messageId: input.messageId,
        ifVersion: input.ifVersion,
      }));
      signal.throwIfAborted();
      if (!isRecord(result) || result.ok !== true) throwMessageFeedbackResult(result);
      if (!isRecord(result.value) || result.value.absent !== true || Object.keys(result.value).length !== 1) {
        invalidMessageFeedbackResponse();
      }
      return { absent: true };
    });
  }

  #requireMessageFeedback(method: 'list' | 'put' | 'delete'): HostMessageFeedbackService {
    const service = this.#messageFeedback;
    if (!service || typeof service[method] !== 'function') {
      throw protocolError('method_not_supported', `Host message feedback ${method} is unavailable`);
    }
    return service;
  }

  async cancel(params: SessionCancelParams, _context?: { readonly signal?: AbortSignal }): Promise<TransportEnvelope> {
    if (params.reason !== undefined) {
      throw protocolError('unsupported_parameter', 'DSH session.cancel does not accept a reason');
    }
    const sessionId = sessionAddress(params.sessionId).sessionId;
    await this.#authorizeSession(sessionId, 'cancel', params.workspaceId);
    // Host cancel is intentionally synchronous in DSH 0.4 and has no signal.
    return this.#controller.cancel({ sessionId });
  }

  async follow(
    params: SessionFollowParams,
    { requestId }: { readonly requestId?: string } = {},
  ): Promise<TransportEnvelope> {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    await this.#authorizeSession(sessionId, 'read', params.workspaceId);
    const requestedCursor = Number(params.cursor ?? 0);
    if (!Number.isSafeInteger(requestedCursor) || requestedCursor < 0) {
      throw protocolError('invalid_request', 'follow cursor must be a non-negative safe integer');
    }
    const maxMessages = Math.min(200, Math.max(1, Number(params.maxMessages ?? 50)));
    if (!Number.isSafeInteger(maxMessages)) {
      throw protocolError('invalid_request', 'maxMessages must be an integer');
    }
    const followId = params.followId ?? requestId ?? randomUUID();
    this.#follows.get(sessionId)?.controller.abort(protocolError(
      'follow_superseded', 'A newer follow subscription replaced this one', true,
    ));
    const controller = new AbortController();
    const subscription: FollowSubscription = { controller, id: followId };
    this.#follows.set(sessionId, subscription);
    const iterable = this.#controller.follow({
      address: { kind: 'session', sessionId },
      assistantStream: true,
      maxMessages,
      ...(params.turnWindow ? { turnWindow: params.turnWindow } : {}),
    }, controller.signal);
    void this.#consume(sessionId, subscription, iterable, params.compact === true);
    return { accepted: true, sessionId, requestedCursor, followId, recovery: 'latest_snapshot' };
  }

  async unfollow(params: SessionUnfollowParams): Promise<TransportEnvelope> {
    // Tearing down a local subscription is safe even after grant revocation.
    const sessionId = sessionAddress(params.sessionId).sessionId;
    const current = this.#follows.get(sessionId);
    if (current && current.id === params.followId) {
      current.controller.abort(protocolError('follow_cancelled', 'The last event client disconnected', true));
      this.#follows.delete(sessionId);
    }
    return { accepted: true, sessionId, followId: params.followId, active: false };
  }

  dispose(): void {
    this.#listPager.dispose();
    for (const { controller } of this.#follows.values()) {
      controller.abort(protocolError('connector_stopped', 'Connector is stopping'));
    }
    this.#follows.clear();
  }

  async #consume(
    sessionId: string,
    subscription: FollowSubscription,
    iterable: AsyncIterable<SessionFollowFrame>,
    compact: boolean,
  ): Promise<void> {
    const { controller } = subscription;
    try {
      for await (const frame of iterable) {
        if (controller.signal.aborted) break;
        // Registry ownership is mutable; every frame reauthorizes the follow.
        const workspaceId = await this.#authorizeSession(sessionId, 'read');
        if (frame.type === 'snapshot') {
          if (frame.header.id !== sessionId) {
            throw protocolError('snapshot_identity_mismatch', 'DSH snapshot does not match the followed session');
          }
          const cursor = Number(frame.cursor ?? 0);
          this.#journal.reset(sessionId, cursor);
          this.#emit(this.#snapshotEvent(sessionId, frame.header, cursor, frame, compact));
        } else if (frame.type === 'event') {
          const event = this.#externalEvent(frame.event, sessionId);
          const previousCursor = this.#journal.cursor(sessionId);
          if (!this.#journal.accept(sessionId, event.seq)) continue;
          try {
            this.#emit({
              v: 1,
              type: 'event',
              eventId: event.eventId,
              deviceId: this.#deviceId,
              sessionId,
              workspaceId,
              seq: event.seq,
              kind: 'session.event',
              occurredAt: event.occurredAt,
              data: event.data,
            });
          } catch (error) {
            this.#journal.reset(sessionId, previousCursor);
            throw error;
          }
        } else {
          const data = this.#assistantStreamData(frame.frame);
          if (data === null) continue;
          this.#emit({
            v: 1,
            type: 'event',
            eventId: randomUUID(),
            deviceId: this.#deviceId,
            sessionId,
            kind: 'assistant.stream',
            occurredAt: new Date().toISOString(),
            data,
          });
        }
      }
    } catch (error) {
      if (controller.signal.aborted && ['follow_superseded', 'follow_cancelled', 'connector_stopped'].includes(errorCode(controller.signal.reason, ''))) {
        return;
      }
      this.#logger.warn?.('DSH Connect follow failed', error);
      try {
        this.#emit({
          v: 1,
          type: 'event',
          eventId: randomUUID(),
          deviceId: this.#deviceId,
          sessionId,
          kind: errorCode(error) === 'event_sequence_gap' ? 'session.resync_required' : 'connector.error',
          occurredAt: new Date().toISOString(),
          data: { code: errorCode(error, 'follow_failed'), message: errorMessage(error, String(error)) },
        });
      } catch (emitError) {
        this.#logger.warn?.('DSH Connect could not publish follow failure', errorMessage(emitError, String(emitError)));
      }
    } finally {
      if (this.#follows.get(sessionId) === subscription) this.#follows.delete(sessionId);
    }
  }

  #snapshotEvent(
    sessionId: string,
    header: SessionWireHeader,
    cursor: number,
    frame: Extract<SessionFollowFrame, { readonly type: 'snapshot' }>,
    compact: boolean,
  ): TransportEnvelope {
    return {
      v: 1,
      type: 'event',
      eventId: randomUUID(),
      deviceId: this.#deviceId,
      sessionId,
      seq: cursor,
      kind: 'session.snapshot',
      occurredAt: new Date().toISOString(),
      data: compact
        ? { header, cursor, hasMore: frame.hasMore, compact: true }
        : {
          header,
          cursor,
          records: frame.records.map((record) => ({
            type: record.type,
            event: this.#externalEvent(record.event, sessionId),
          })),
          hasMore: frame.hasMore,
          projections: frame.projections,
          ...(frame.assistantStream !== undefined ? { assistantStream: frame.assistantStream } : {}),
        },
    };
  }

  /**
   * Reduce DSH's versioned assistant stream frames to display deltas. Reasoning,
   * tool-call arguments and usage frames stay on the desktop.
   */
  #assistantStreamData(raw: unknown): UnknownRecord | null {
    if (!isRecord(raw)) return null;
    const type = raw.type;
    if (type === 'start') {
      return {
        phase: 'start',
        attemptId: raw.attemptId,
        revision: raw.revision,
        turn: raw.turn,
        step: raw.step,
      };
    }
    if (type === 'end') {
      return {
        phase: 'end',
        attemptId: raw.attemptId,
        revision: raw.revision,
        outcome: raw.outcome,
      };
    }
    if (type !== 'chunk') return null;
    const chunk = isRecord(raw.chunk) ? raw.chunk : undefined;
    if (chunk?.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text.length === 0) return null;
    return {
      phase: 'delta',
      attemptId: raw.attemptId,
      revision: raw.revision,
      index: raw.index,
      text: chunk.text,
    };
  }

  #externalEvent(event: SessionWireEvent, fallbackSessionId: string): ExternalSessionEvent {
    const seq = Number(event.seq);
    return {
      eventId: `${this.#deviceId}:${fallbackSessionId}:${seq}`,
      sessionId: fallbackSessionId,
      seq,
      occurredAt: new Date(event.time).toISOString(),
      data: {
        type: event.type,
        // Live user messages are only a transcript refresh signal on Mobile.
        // Strip durable attachment blocks; the safe transcript projects them as
        // opaque att_ ids after the same session/workspace authorization.
        payload: externalEventPayload(event),
        ...(event.ignorable ? { ignorable: true } : {}),
        ...(event.sourceEventSeqs !== undefined ? { sourceEventSeqs: event.sourceEventSeqs } : {}),
        ...(event.surfaceOp !== undefined ? { surfaceOp: event.surfaceOp } : {}),
      },
    };
  }

  /**
   * A transcript needs only this Session's passive running hint, not a global
   * Session summary. DSH's list folds every live Session before Connector can
   * filter workspaces, which can stall a transcript of an otherwise readable
   * Session. The history cut still comes exclusively from `events()`.
   */
  async #sessionRunning(sessionId: string, signal: AbortSignal): Promise<boolean | undefined> {
    if (!this.#controller.state) return undefined;
    try {
      const state = await this.#controller.state({ sessionId }, signal);
      return typeof state.running === 'boolean' ? state.running : undefined;
    } catch (error) {
      // A failed passive hint must not break an otherwise readable transcript.
      if (signal.aborted) throw error;
      return undefined;
    }
  }

  /** Serves `session.attachment.fetch`; the index decides what may be read. */
  async 'attachment.fetch'(
    params: SessionAttachmentFetchParams,
    { signal }: { readonly signal: AbortSignal },
  ): Promise<TransportEnvelope> {
    const sessionId = sessionAddress(params.sessionId).sessionId;
    await this.#authorizeSession(sessionId, 'read', params.workspaceId);
    if (!this.#attachmentFetcher) {
      throw protocolError('method_not_found', 'Attachments are disabled on this Connector');
    }
    const attachmentId = typeof params.attachmentId === 'string' ? params.attachmentId : '';
    if (!/^att_[A-Za-z0-9_-]{8,64}$/.test(attachmentId)) {
      throw protocolError('invalid_request', 'attachmentId is required');
    }
    const fetch = () => this.#attachmentFetcher!.fetch({ sessionId, attachmentId }, { signal });
    let result;
    try {
      result = await fetch();
    } catch (error) {
      if (errorCode(error) !== ATTACHMENT_ERROR_UNKNOWN || signal.aborted) throw error;
      // Connector reloads clear the in-memory declaration index. Rebuild this
      // Session once instead of making a phone refresh a mandatory recovery step.
      await this.transcript({ sessionId, ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}) }, { signal });
      result = await fetch();
    }
    const envelope: TransportEnvelope = {
      status: result.status,
      bytes: result.bytes,
      sha256: result.sha256,
      mime: result.mime,
    };
    return envelope;
  }

  /** Projects immutable user-message blocks and remembers their private refs. */
  #projectMessageAttachments(
    sessionId: string,
    workspaceId: string,
    candidates: readonly MessageAttachmentCandidate[],
  ): TranscriptAttachment[] {
    const wiring = this.#attachments;
    const index = this.#attachmentIndex;
    if (!wiring || !index) return [];
    const maxBytes = wiring.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    return candidates.map((candidate) => {
      const errorCode = candidate.bytes > maxBytes
        ? ATTACHMENT_ERROR_TOO_LARGE
        : wiring.readMessage === undefined ? ATTACHMENT_ERROR_UNAVAILABLE : undefined;
      if (errorCode === undefined) {
        index.remember({
          attachmentId: candidate.attachmentId,
          sessionId,
          workspaceId,
          source: 'message',
          seq: candidate.seq,
          reference: candidate.reference,
          name: candidate.name,
          kind: candidate.kind,
          mime: candidate.mime,
          bytes: candidate.bytes,
        });
      }
      return {
        attachmentId: candidate.attachmentId,
        kind: candidate.kind,
        name: candidate.name,
        mime: candidate.mime,
        bytes: candidate.bytes,
        ...(candidate.width === undefined ? {} : { width: candidate.width }),
        ...(candidate.height === undefined ? {} : { height: candidate.height }),
        source: 'message',
        ...(errorCode === undefined
          ? { state: 'known' as const }
          : { state: errorCode === ATTACHMENT_ERROR_TOO_LARGE ? 'failed' as const : 'unavailable' as const, errorCode }),
      };
    });
  }

  /**
   * Resolves declared paths into display-safe attachments.
   *
   * Paths are evaluated once per transcript: a rejection still produces a
   * declaration, so the phone can explain why a file is unavailable instead of
   * showing an empty message.
   */
  async #attachDeclarations(
    sessionId: string,
    workspaceId: string,
    records: readonly { readonly event: { readonly type: string; readonly seq: unknown; readonly time: unknown; readonly data: unknown } }[],
    messages: TranscriptMessage[],
    messageTurns: WeakMap<TranscriptMessage, number>,
    signal: AbortSignal,
  ): Promise<void> {
    const wiring = this.#attachments;
    const index = this.#attachmentIndex;
    if (!wiring || !index) return;
    const allowOutside = wiring.allowOutsideWorkspace === true;
    const workspaceRoot = this.#workspaceRoot(workspaceId);
    const candidates = extractAttachmentCandidates(records, {
      sessionId,
      ...(wiring.toolAllowlist ? { toolAllowlist: wiring.toolAllowlist } : {}),
    });
    // DSH also lets an assistant embed a workspace image without calling
    // present. Treat that Markdown image itself as delivery intent, while the
    // normal path policy below still enforces workspace containment, sensitive
    // names, symlink rejection and size limits. External URLs never qualify.
    const declaredPaths = new Set(
      candidates.map((candidate) => resolveAttachmentLinkPath(candidate.path, workspaceRoot)),
    );
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const turn = messageTurns.get(message) ?? 0;
      markdownImageDestinations(message.text).forEach((destination, index) => {
        if (!isLocalMarkdownImagePath(destination)) return;
        const resolved = resolveAttachmentLinkPath(destination, workspaceRoot);
        if (declaredPaths.has(resolved)) return;
        declaredPaths.add(resolved);
        candidates.push({
          attachmentId: attachmentID(sessionId, 'deliverable', message.seq, index),
          seq: message.seq,
          turn,
          index,
          source: 'deliverable',
          path: resolved,
          name: displayName(resolved),
          occurredAt: message.occurredAt,
        });
      });
    }
    const seen = new Set<string>();
    for (const candidate of candidates.slice(0, MAX_ATTACHMENTS_PER_TRANSCRIPT)) {
      if (seen.has(candidate.attachmentId)) continue;
      seen.add(candidate.attachmentId);
      signal.throwIfAborted();
      const verdict = await evaluateAttachmentPath(candidate.path, {
        workspaceRoot,
        allowOutsideWorkspace: allowOutside,
        maxBytes: wiring.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
      });
      const mime = guessMime(candidate.name);
      const attachment: TranscriptAttachment = verdict.ok
        ? {
            attachmentId: candidate.attachmentId,
            kind: guessKind(mime),
            name: candidate.name,
            mime,
            bytes: verdict.bytes,
            source: candidate.source,
            ...(candidate.description ? { description: candidate.description } : {}),
            state: 'known',
          }
        : {
            attachmentId: candidate.attachmentId,
            kind: guessKind(mime),
            name: candidate.name,
            mime,
            bytes: 0,
            source: candidate.source,
            ...(candidate.description ? { description: candidate.description } : {}),
            state: verdict.errorCode === ATTACHMENT_ERROR_TOO_LARGE ? 'failed' : 'unavailable',
            errorCode: verdict.errorCode,
          };
      if (verdict.ok) {
        index.remember({
          attachmentId: candidate.attachmentId,
          sessionId,
          workspaceId,
          source: candidate.source,
          seq: candidate.seq,
          path: verdict.path,
          name: candidate.name,
          ...(candidate.description ? { description: candidate.description } : {}),
          kind: guessKind(mime),
          mime,
          bytes: verdict.bytes,
          baseline: verdict.baseline,
        });
      }
      this.#mountAttachment(messages, messageTurns, candidate, attachment);
    }

    // DSH writes delivered files as Markdown links to desktop paths. Resolve
    // only exact declarations from the same turn into opaque mobile references;
    // never use a filename-only match or mutate the session log.
    for (const message of messages) {
      if (message.role !== 'assistant' || !message.text.includes('](')) continue;
      const turn = messageTurns.get(message) ?? 0;
      // A page can start in the middle of a turn, so its assistant message has
      // no turn/start marker and is reported as turn 0. Fall back to the
      // declarations already emitted at or before that message; never borrow a
      // later turn's file to rewrite an older link.
      const turnCandidates = turn > 0
        ? candidates.filter((candidate) => candidate.turn === turn)
        : candidates.filter((candidate) => candidate.turn <= 0 || candidate.seq <= message.seq);
      const rewritten = rewriteAttachmentLinks(
        message.text,
        turnCandidates,
        workspaceRoot,
      );
      if (rewritten !== message.text) Object.assign(message, { text: rewritten });
    }
  }

  /** Mounts one attachment on the same turn's last assistant message, or synthesizes one. */
  #mountAttachment(
    messages: TranscriptMessage[],
    messageTurns: WeakMap<TranscriptMessage, number>,
    candidate: AttachmentCandidate,
    attachment: TranscriptAttachment,
  ): void {
    let target: TranscriptMessage | undefined;
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      if (candidate.turn > 0) {
        // A present event normally precedes the final assistant text. Use the
        // declared turn rather than event order, and never borrow the previous
        // turn's reply when this turn has no text of its own.
        if (messageTurns.get(message) === candidate.turn) target = message;
        continue;
      }
      // Compatibility for sources without turn metadata: retain the old
      // sequence-based behaviour only for that legacy case.
      if (message.seq > candidate.seq) break;
      target = message;
    }
    if (target) {
      const merged = [...(target.attachments ?? []), attachment];
      Object.assign(target, { attachments: merged });
      return;
    }
    const delivery: TranscriptMessage = {
      id: `delivery-${candidate.seq}-${candidate.index}`,
      seq: candidate.seq,
      role: 'assistant',
      text: '',
      delivery: true,
      attachments: [attachment],
      occurredAt: candidate.occurredAt,
    };
    messageTurns.set(delivery, candidate.turn);
    const insertAt = messages.findIndex((message) => message.seq > candidate.seq);
    if (insertAt < 0) messages.push(delivery);
    else messages.splice(insertAt, 0, delivery);
  }

  #workspaceRoot(workspaceId: string): string {
    const workspace = this.#workspaceRegistry.list().find((entry) => entry.id === workspaceId);
    if (!workspace) throw protocolError('workspace_forbidden', 'Session has no current workspace');
    let root: string;
    try {
      root = workspaceMainDirectory(this.#workspaceRegistry, workspace);
    } catch {
      throw protocolError('workspace_forbidden', 'Workspace default environment is unavailable');
    }
    // Never let an absent root resolve through process.cwd() in attachment/path helpers.
    if (!root) throw protocolError('workspace_forbidden', 'Workspace default environment is unavailable');
    return root;
  }

  #refreshWorkspaces(): void {
    const current = new Map<string, string>();
    for (const workspace of this.#workspaceRegistry.list()) {
      for (const sessionId of workspace.sessionIds) {
        current.set(sessionId, workspace.id);
      }
    }
    // Replace rather than merge so moved/detached Sessions lose old grants.
    this.#sessions = current;
  }

  #remember(summary: SessionSummary): SessionSummaryView | null {
    const sessionId = summary.sessionId;
    const workspaceId = this.#sessions.get(sessionId);
    if (!sessionId || !workspaceId) return null;
    const projectedTitle = summary.projections?.values?.title;
    return {
      id: sessionId,
      sessionId,
      workspaceId,
      title: typeof projectedTitle === 'string' ? projectedTitle : sessionId,
      status: summary.running ? 'running' : 'idle',
      updatedAt: new Date(summary.updatedAt).toISOString(),
      agentAvailable: summary.agentAvailable,
      blank: summary.blank,
      formatStatus: summary.formatStatus ?? 'current',
    };
  }

  async #requireModel(selection: ModelSelection, signal: AbortSignal): Promise<void> {
    try {
      if (!this.#llm.listProviders().some((provider) => provider.id === selection.provider)) {
        throw protocolError('model_unavailable', `Provider "${selection.provider}" is not registered`);
      }
      const models = await this.#llm.listModels(selection.provider);
      if (!models.some((model) => model.id === selection.model)) {
        throw protocolError('model_unavailable', `Model "${selection.provider}/${selection.model}" is not in the available catalog`);
      }
      await this.#llm.resolveCallConfig(selection, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (errorCode(error) === 'model_unavailable') throw error;
      throw protocolError(
        'model_unavailable',
        truncate(`Selected model is unavailable: ${errorMessage(error)}`, 500),
      );
    }
  }

  async #serializeSession<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#sessionOperations.get(sessionId) ?? Promise.resolve();
    const run = previous.then(operation);
    const settled = run.then(() => undefined, () => undefined);
    this.#sessionOperations.set(sessionId, settled);
    try {
      return await run;
    } finally {
      if (this.#sessionOperations.get(sessionId) === settled) this.#sessionOperations.delete(sessionId);
    }
  }

  #requireScope(scope: ConnectorScope): void {
    if (!this.#policy.hasScope(scope)) {
      throw protocolError('permission_denied', `Connector scope ${scope} is not granted`);
    }
  }

  /** Revalidates session ownership for memory-only native speech operations. */
  async authorizeSpeechSession(sessionId: string, workspaceId: string): Promise<string> {
    return this.#authorizeSession(sessionId, 'speech', workspaceId);
  }

  async #authorizeSession(sessionId: string, scope: ConnectorScope, claimedWorkspaceId?: string): Promise<string> {
    this.#requireScope(scope);
    sessionAddress(sessionId);
    this.#refreshWorkspaces();
    const workspaceId = this.#sessions.get(sessionId);
    if (!workspaceId || !this.#policy.allowsWorkspace(workspaceId)) {
      throw protocolError('workspace_forbidden', 'The target session is not in an authorized workspace');
    }
    if (claimedWorkspaceId && claimedWorkspaceId !== workspaceId) {
      throw protocolError('workspace_mismatch', 'The target session belongs to a different workspace');
    }
    return workspaceId;
  }
}

const MESSAGE_FEEDBACK_CATEGORIES: ReadonlySet<string> = new Set([
  'task-result',
  'instruction-following',
  'product-interaction',
  'service-stability',
  'resource-cost',
  'security-privacy-permission',
  'other',
]);
const MESSAGE_FEEDBACK_ITEM_KEYS: ReadonlySet<string> = new Set([
  'messageId', 'rating', 'note', 'category', 'version', 'createdAt', 'updatedAt',
]);

function projectMessageFeedbackItem(value: unknown): MessageFeedbackItem {
  if (!isRecord(value) || Object.keys(value).some((key) => !MESSAGE_FEEDBACK_ITEM_KEYS.has(key))) {
    invalidMessageFeedbackResponse();
  }
  const item = value as Partial<HostMessageFeedbackItem>;
  if (typeof item.messageId !== 'string' || !item.messageId || item.messageId.length > 128
    || (item.rating !== 'positive' && item.rating !== 'negative')
    || (item.note !== undefined && (typeof item.note !== 'string' || item.note.trim().length === 0))
    || (item.category !== undefined && (typeof item.category !== 'string' || !MESSAGE_FEEDBACK_CATEGORIES.has(item.category)))
    || typeof item.version !== 'string' || !item.version || item.version.length > 512
    || !Number.isSafeInteger(item.createdAt) || Number(item.createdAt) < 0
    || !Number.isSafeInteger(item.updatedAt) || Number(item.updatedAt) < Number(item.createdAt)) {
    invalidMessageFeedbackResponse();
  }
  return {
    messageId: item.messageId,
    rating: item.rating,
    ...item.note === undefined ? {} : { note: item.note },
    ...item.category === undefined ? {} : { category: item.category as MessageFeedbackCategory },
    version: item.version,
    createdAt: Number(item.createdAt),
    updatedAt: Number(item.updatedAt),
  };
}

function throwMessageFeedbackResult(result: unknown): never {
  if (isRecord(result) && result.ok === false && isRecord(result.error) && typeof result.error.code === 'string') {
    const failure = result.error as unknown as HostMessageFeedbackFailure;
    switch (failure.code) {
      case 'version-conflict':
        throw protocolError('conflict', 'Message feedback changed; reload the current version');
      case 'session-not-found':
      case 'target-not-found':
        throw protocolError('not_found', 'The Session or assistant message was not found');
      case 'note-blank':
        throw protocolError('invalid_request', 'Feedback note must not be blank');
      case 'note-too-large':
        throw protocolError('payload_too_large', 'Feedback note exceeds the Host size limit');
      default:
        throw protocolError('internal_error', 'Host rejected the message feedback operation');
    }
  }
  invalidMessageFeedbackResponse();
}

/** DSH 0.4 rejects Session-resolution failures instead of returning a feedback business result. */
async function invokeMessageFeedback(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    return await operation();
  } catch (error) {
    switch (errorCode(error, '')) {
      case 'session/not-found':
        throw protocolError('not_found', 'The Session was not found');
      case 'session/agent-busy':
      case 'session/writer-held':
        throw protocolError('conflict', 'The Session is busy or being written by another Host');
      case 'gateway/internal':
      default:
        throw protocolError('internal_error', 'Host message feedback operation failed');
    }
  }
}

function invalidMessageFeedbackResponse(): never {
  throw protocolError('internal_error', 'Host returned an invalid message feedback response');
}

function projectModelSelection(selection: ModelSelection): SessionModelSelection {
  return {
    provider: selection.provider,
    model: selection.model,
    ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
  };
}

function throwSessionAgentError(error: { readonly code: string; readonly message: string }): never {
  if (error.code === 'session/not-found') throw protocolError('not_found', error.message);
  if (error.code === 'session/writer-held' || error.code === 'session/agent-busy') {
    throw protocolError('conflict', error.message);
  }
  throw error;
}

// Mobile transcript payloads must stay well under the 64 KiB transport limit.
const MAX_TRANSCRIPT_CHARS = 45_000;
const MAX_ATTACHMENTS_PER_TRANSCRIPT = 12;
const DEFAULT_MAX_ATTACHMENT_BYTES = 20 << 20;
const MAX_TOOL_SUMMARY_CHARS = 120;
const MAX_TOOL_DURATION_MS = 24 * 60 * 60 * 1_000;
const MAX_TURN_DURATION_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_INLINE_MESSAGE_BYTES = 32 * 1024;
const PREVIEW_MESSAGE_BYTES = 12 * 1024;
const MAX_MESSAGE_FETCH_FULL_BYTES = 8 * 1024 * 1024;

// Reserve one of the four bounded Host event reads for a snapshot fallback, so
// session.sync never exceeds four controller.events() calls in any outcome.
const MAX_SYNC_HOST_PAGES = 4;
const MAX_SYNC_DELTA_PAGES = MAX_SYNC_HOST_PAGES - 1;

function nonNegativeCursor(value: number): number {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function isSessionEventPage(page: unknown): page is SessionPage {
  return isRecord(page)
    && Array.isArray(page.records)
    && typeof page.cursor === 'number'
    && Number.isSafeInteger(page.cursor)
    && page.cursor >= -1;
}

function ingestPageRecords(
  collected: Map<number, SessionEventEntry>,
  records: readonly SessionEventEntry[],
): { readonly valid: boolean; readonly minSeq: number | null } {
  let minSeq: number | null = null;
  for (const record of records) {
    if (!isRecord(record) || record.type !== 'event' || !isRecord(record.event)) {
      return { valid: false, minSeq: null };
    }
    const seq = record.event.seq;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      return { valid: false, minSeq: null };
    }
    collected.set(seq, record);
    if (minSeq === null || seq < minSeq) minSeq = seq;
  }
  return { valid: true, minSeq };
}

/** Lowest seq of the unbroken integer run present in `collected` ending at `anchorSeq`. */
function contiguousRunFloor(collected: ReadonlyMap<number, SessionEventEntry>, anchorSeq: number): number | null {
  if (!collected.has(anchorSeq)) return null;
  let floor = anchorSeq;
  while (floor > 0 && collected.has(floor - 1)) floor -= 1;
  return floor;
}

function syncDeltaResult(
  projected: TranscriptResult,
  messages: TranscriptMessage[],
  throughSeq: number,
  hasMore: boolean,
): SessionSyncResult {
  return {
    mode: 'delta',
    messages,
    throughSeq,
    hasMore,
    projectionVersion: SESSION_SYNC_PROJECTION_VERSION,
    active: projected.active,
    ...(projected.turnEndSeq === undefined ? {} : { turnEndSeq: projected.turnEndSeq }),
    ...(projected.truncated === undefined ? {} : { truncated: projected.truncated }),
    ...(projected.expertRejected === undefined ? {} : { expertRejected: projected.expertRejected }),
    ...(projected.turns && projected.turns.length > 0 ? { turns: projected.turns } : {}),
  };
}

function truncate(value: string, limit: number): string {
  if (limit <= 0) return '';
  return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Reduces tool arguments to one display-safe line.
 *
 * Commands collapse to their first line, file arguments to their base name and
 * everything else to a short scalar. Absolute directories and raw payloads never
 * reach the phone.
 */
function summarizeToolArguments(value: unknown, workspaceRoot = ''): string {
  let args: unknown = value;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return '';
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        args = JSON.parse(text);
      } catch {
        return singleLine(text, workspaceRoot);
      }
    } else {
      return singleLine(text, workspaceRoot);
    }
  }
  if (!isRecord(args)) return '';
  const read = (key: string): string | undefined => {
    const candidate = args[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    return undefined;
  };
  const command = read('command') ?? read('cmd');
  if (command) return singleLine(command, workspaceRoot);
  for (const key of ['path', 'file_path', 'filePath', 'target']) {
    const path = read(key);
    if (path) return singleLine(baseName(path), workspaceRoot);
  }
  for (const key of ['pattern', 'query', 'url', 'description', 'prompt']) {
    const scalar = read(key);
    if (scalar) return singleLine(scalar, workspaceRoot);
  }
  for (const candidate of Object.values(args)) {
    if (typeof candidate === 'string' && candidate.trim()) return singleLine(candidate, workspaceRoot);
  }
  return '';
}

function singleLine(value: string, workspaceRoot = ''): string {
  let text = value.replace(/\s+/g, ' ').trim();
  // Keep the workspace path off the phone and mask the usual credential shapes
  // a command line can carry.
  if (workspaceRoot) text = text.split(workspaceRoot).join('<workspace>');
  text = text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '***')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/\b(api[_-]?key|access[_-]?token|secret|password)\s*[=:]\s*[^\s]+/gi, '$1=***');
  return truncate(text, MAX_TOOL_SUMMARY_CHARS);
}

function baseName(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? value;
}

function externalEventPayload(event: SessionWireEvent): unknown {
  if (event.type !== 'user/message' || !isRecord(event.data) || !Array.isArray(event.data.content)) return event.data;
  let changed = false;
  const content = event.data.content.filter((block) => {
    const attachment = isRecord(block) && (block.type === 'image' || block.type === 'file');
    if (attachment) changed = true;
    return !attachment;
  });
  return changed ? { ...event.data, content } : event.data;
}

/**
 * Append-origin human transcript events have `surfaceOp: 'append'`. Logs
 * written before surface markers omit the field and remain readable.
 * Replacement copies (`{ op: 'replace' }`) are model-only compaction/rewrite
 * nodes and never belong in the phone's human transcript.
 */
function defaultTurnWindow(maxMessages: number): TurnWindow {
  return { minMessages: Math.max(1, Math.min(20, maxMessages)), minTurns: 1 };
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

interface MutableTurnFact {
  turn: number;
  startSeq: number | undefined;
  startTimeMs: number | undefined;
  startTime: string | undefined;
  endSeq: number | undefined;
  endTime: string | undefined;
  reason: string | undefined;
  durationMs: number | undefined;
  errorMessage: string | undefined;
}

function toTurnInfo(fact: MutableTurnFact): TranscriptTurnInfo {
  return {
    turn: fact.turn,
    ...(fact.startSeq !== undefined ? { startSeq: fact.startSeq } : {}),
    ...(fact.startTime !== undefined ? { startTime: fact.startTime } : {}),
    ...(fact.endSeq !== undefined ? { endSeq: fact.endSeq } : {}),
    ...(fact.endTime !== undefined ? { endTime: fact.endTime } : {}),
    ...(fact.reason !== undefined ? { reason: fact.reason } : {}),
    ...(fact.durationMs !== undefined ? { durationMs: fact.durationMs } : {}),
    ...(fact.errorMessage !== undefined ? { errorMessage: fact.errorMessage } : {}),
  };
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

/** Exact string prefix with UTF-8 size <= maxBytes; never splits a code point. */
function utf8Prefix(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && isUtf8Continuation(bytes.at(end))) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

function isAppendTranscriptEvent(event: SessionWireEvent): boolean {
  return event.surfaceOp === undefined || event.surfaceOp === 'append';
}

function messageText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text);
    }
  }
  // Never silently cut individual replies (previously 4,000 chars). Pages are
  // bounded by the UTF-8 byte budget in fitTranscriptBudget, which flags any
  // genuine single-message text cut explicitly via `truncated`.
  return parts.join('\n');
}

/** Reject attachment parts when no admitter is configured, keeping text prompts working. */
function promptRequestWithoutAttachments(prompt: ReturnType<typeof promptInput>): HostPromptContentPart[] {
  return prompt.content.map((part) => {
    if (part.type !== 'text') {
      throw protocolError('unsupported_method', 'This Connector cannot forward attachment prompts.');
    }
    return part;
  });
}

function withGeneratedExpertCommand(
  content: readonly PromptPartInput[],
  command: string,
): readonly PromptPartInput[] {
  let prefixed = false;
  const next = content.map((part): PromptPartInput => {
    if (!prefixed && part.type === 'text') {
      prefixed = true;
      return { ...part, text: `${command} ${part.text}` };
    }
    return part;
  });
  return prefixed ? next : [{ type: 'text', text: command }, ...content];
}

function generatedExpertBodyProblemMessage(problem: GeneratedExpertBodyProblem): string {
  switch (problem) {
    case 'command': return 'Prompt text starting with / cannot be combined with a generated expert';
    case 'expert-token': return 'A generated expert message cannot include another expert command';
    case 'retired-expert': return 'The retired expert command is not allowed';
  }
}

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger, UnknownRecord } from './types.js';

/** The DSH 0.4.0-alpha.1 Host surface consumed by this connector. */
export interface SessionAddress {
  readonly kind: 'session';
  readonly sessionId: string;
}

export interface TurnWindow {
  readonly minMessages: number;
  readonly minTurns: number;
}

export interface SessionWireEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: unknown;
  readonly ignorable?: true;
  readonly sourceEventSeqs?: unknown;
  readonly surfaceOp?: unknown;
}

export interface SessionEventEntry {
  readonly type: 'event';
  readonly event: SessionWireEvent;
}

export interface SessionWireHeader {
  readonly id: string;
  readonly createdAt: number;
  readonly version: number;
  readonly isSeeded: boolean;
}

export interface SessionProjectionBaseline {
  readonly asOfSeq: number;
  readonly values: SessionProjectionValues;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly blank: boolean;
  readonly agentAvailable: boolean;
  readonly formatStatus?: 'current' | 'migration-required';
  readonly projections?: {
    readonly kind?: string;
    readonly asOfSeq?: number;
    readonly values?: Readonly<Record<string, unknown>>;
  };
}

export type SessionFollowFrame =
  | {
      readonly type: 'snapshot';
      readonly header: SessionWireHeader;
      readonly cursor: number;
      readonly records: readonly SessionEventEntry[];
      readonly hasMore: boolean;
      readonly projections: SessionProjectionBaseline;
      readonly assistantStream?: unknown;
    }
  | SessionEventEntry
  | {
      readonly type: 'assistant-stream';
      readonly frame: unknown;
    };

export interface SessionListRequest {
  readonly cursor?: string;
}

export interface SessionCreateRequest {
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly agentPreset?: string;
}

export interface SessionCreateValue {
  readonly sessionId: string;
  readonly agentPreset?: string;
}

export interface SessionPageRequest {
  readonly address: SessionAddress;
  /** Inclusive log cut; omission selects the observed log end. */
  readonly throughSeq?: number;
  readonly beforeSeq?: number;
  readonly maxMessages?: number;
  readonly turnWindow?: TurnWindow;
}

export interface SessionPage {
  /** Exact inclusive cut used by the Host for this page. */
  readonly cursor: number;
  readonly records: readonly SessionEventEntry[];
  readonly hasMore: boolean;
}

/** One prompt content part the Host accepts. */
export type HostPromptContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'file'; readonly receiptId: string };

export interface SessionPromptRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode: 'queue' | 'steer';
  readonly content: readonly HostPromptContentPart[];
  readonly clientTimeZone?: string;
}

export type HostMessageFeedbackRating = 'positive' | 'negative';
export type HostMessageFeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other';

export interface HostMessageFeedbackItem {
  readonly messageId: string;
  readonly rating: HostMessageFeedbackRating;
  readonly note?: string;
  readonly category?: HostMessageFeedbackCategory;
  readonly version: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface HostMessageFeedbackFailure {
  readonly code: 'session-not-found' | 'target-not-found' | 'version-conflict' | 'note-blank' | 'note-too-large';
  readonly current?: HostMessageFeedbackItem | null;
}

export type HostMessageFeedbackResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: HostMessageFeedbackFailure };

/** Optional DSH Cordis service resolved with ctx.get(). */
export interface HostMessageFeedbackService {
  list(request: { readonly sessionId: string }): Promise<HostMessageFeedbackResult<{ readonly items: readonly HostMessageFeedbackItem[] }>>;
  put(request: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly rating: HostMessageFeedbackRating;
    readonly note?: string;
    readonly category?: HostMessageFeedbackCategory;
    readonly ifVersion: string | null;
  }): Promise<HostMessageFeedbackResult<HostMessageFeedbackItem>>;
  delete(request: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly ifVersion: string;
  }): Promise<HostMessageFeedbackResult<{ readonly absent: true }>>;
}

export interface ModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface ModelReasoningEffort {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[];
  readonly defaultEffort?: string;
}

export interface ModelBadge {
  readonly text: string | Readonly<Record<string, string>>;
  readonly tone?: string;
}

export interface ModelCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoning?: ModelReasoning;
  readonly badge?: ModelBadge;
}

export interface ModelProviderGroup {
  readonly id: string;
  readonly name: string;
  readonly models: readonly ModelCatalogModel[];
}

export interface ModelCatalogFailure {
  readonly id: string;
  readonly name: string;
  readonly message: string;
}

export interface ModelCatalog {
  readonly default: ModelSelection;
  readonly routableProviders: readonly string[];
  readonly groups: readonly ModelProviderGroup[];
  readonly failures: readonly ModelCatalogFailure[];
}

export interface ModelSelectionProjection {
  readonly lastUsed: ModelSelection | null;
  readonly next: ModelSelection | null;
}

export type SessionProjectionValues = Readonly<Record<string, unknown>> & {
  readonly modelSelection?: ModelSelectionProjection;
};

export type SessionProjectionsValue =
  | (SessionProjectionBaseline & { readonly kind: 'sequenced' })
  | { readonly kind: 'migration-required'; readonly values: SessionProjectionValues }
  | null;

export interface HostAgentModel {
  select(selection: ModelSelection): void;
}

export interface HostAgent {
  readonly id: string;
  readonly model: HostAgentModel;
}

export type SessionAgentResult =
  | { readonly agent: HostAgent }
  | { readonly error: { readonly code: string; readonly message: string } };

export interface LlmProviderInfo {
  readonly id: string;
}

export interface LlmModelInfo {
  readonly provider: string;
  readonly id: string;
}

export interface LlmRuntime {
  listProviders(): readonly LlmProviderInfo[];
  listModels(provider: string): Promise<readonly LlmModelInfo[]>;
  resolveCallConfig(selection: ModelSelection, signal?: AbortSignal): Promise<unknown>;
}

export interface SessionFollowRequest {
  readonly address: SessionAddress;
  readonly assistantStream?: true;
  readonly maxMessages?: number;
  readonly turnWindow?: TurnWindow;
}

export interface HostQueueItem {
  readonly id: string;
  readonly placement: 'queued' | 'steering' | 'context';
  readonly rpcId?: string;
  readonly content: readonly unknown[];
}

export interface SessionController {
  // DSH 0.2.2-rc.5 includes `running`; optional here for older Host/test doubles.
  state?(request: { sessionId: string }, signal: AbortSignal): Promise<{ queue: readonly HostQueueItem[] | null; running?: boolean }>;
  updateQueue?(request: { sessionId: string; itemId: string; action: { kind: 'steer' | 'remove' } }): Promise<{ accepted: boolean }>;
  list(request: SessionListRequest, signal: AbortSignal): Promise<{ readonly items: readonly SessionSummary[] }>;
  create(request: SessionCreateRequest): Promise<SessionCreateValue>;
  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionPage>;
  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<{ readonly accepted: boolean }>;
  projections(request: { readonly sessionId: string }, signal: AbortSignal): Promise<SessionProjectionsValue>;
  resolveAgent(sessionId: string): Promise<SessionAgentResult>;
  cancel(request: { readonly sessionId: string }): { readonly accepted: boolean };
  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame>;
  registerPromptGuard?(id: string, guard: (agent: ExpertHostAgent, message: unknown) => void): () => void;
  setRequiredPromptGuards?(agent: ExpertHostAgent, requiredGuardIds: readonly string[]): void;
}

/** Global model catalog moved here from SessionController in DSH 0.2.3-alpha.3. */
export interface HostModelController {
  catalog(): Promise<ModelCatalog>;
}

export interface HostWorkspace {
  readonly id: string;
  readonly defaultEnvironmentId: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkspaceRegistry {
  readonly environments: {
    mainDirectory(environmentId: string): string;
  };
  list(): HostWorkspace[];
}

export interface HostSessionQuery {
  traceSession(sessionId: string, signal?: AbortSignal): Promise<{
    readonly ancestors: readonly { readonly header: { readonly id: string } }[];
  }>;
}

export interface Peer {
  readonly principal: { readonly kind: string };
}

export type PeerAdmission = { readonly peer: Peer } | { readonly rejection: 401 | 403 | 503 };

export interface WebRoute {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
  /**
   * `peer` is the identity the Host's own route admission produced. DSH 0.2.3
   * passes it to the handler; earlier 0.2.x releases call the handler with two
   * arguments, so callers must keep their own admission fallback.
   */
  handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): void | Promise<void>;
}

export interface HostConnection {
  admit(request: Pick<IncomingMessage, 'headers'>): PeerAdmission;
}

export interface HostWebServer {
  register(route: WebRoute): () => void;
  /** Legacy 0.2.x diagnostic hook; not part of the stable public Service. */
  match?(path: string): unknown;
}

/**
 * The DSH workspace-files service (Cordis name `workspaceFiles`). Byte reads go
 * through it so the Host's sandbox policy applies; the Connector never falls
 * back to raw `fs` when it refuses.
 */
export interface WorkspaceFileScope {
  readonly sessionId: string;
  readonly workspaceRoot: string;
}

export interface WorkspaceFileBytes {
  readonly data: Uint8Array;
  readonly offset: number;
  readonly eof: boolean;
  readonly bytes?: number;
}

export interface WorkspaceFilesService {
  readBytes(
    scope: WorkspaceFileScope,
    path: string,
    options: { readonly range?: { readonly offset?: number; readonly length?: number } },
    signal: AbortSignal,
  ): Promise<WorkspaceFileBytes>;
  stat(
    scope: WorkspaceFileScope,
    path: string,
    signal: AbortSignal,
  ): Promise<{ readonly absolutePath: string; readonly version: string; readonly bytes?: number }>;
}

export interface HostImageAttachmentReference {
  readonly attachmentId: string;
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly name?: string;
}

export interface HostFileAttachmentReference {
  readonly attachmentId: string;
  readonly name: string;
  readonly bytes: number;
}

/** Reads only immutable references learned from an authorized Session log. */
export interface HostAttachmentsService {
  readImage(ref: HostImageAttachmentReference, signal: AbortSignal): Promise<{ readonly data: Uint8Array }>;
  readFileStream(ref: HostFileAttachmentReference, signal: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface HostFileUploadValue {
  /** Host-minted authority accepted only inside the receiving Session's scope. */
  readonly receiptId: string;
}

/**
 * The subset of DSH `fileUploads` the Connector uses. `uploadStream` stores the
 * bytes verbatim and stages a receipt for the exact Session, which is what a
 * file prompt part cites.
 */
export interface HostFileUploads {
  uploadStream(request: {
    readonly sessionId: string;
    readonly data: AsyncIterable<Uint8Array>;
    readonly signal?: AbortSignal;
    readonly name?: string;
  }): Promise<HostFileUploadValue>;
  /** Images use the same file receipt at prompt time, but retain image modality. */
  uploadImageStream?(request: {
    readonly sessionId: string;
    readonly data: AsyncIterable<Uint8Array>;
    readonly signal?: AbortSignal;
    readonly name?: string;
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  }): Promise<HostFileUploadValue>;
}

export interface ExpertHostSession {
  readonly id: string;
  readonly inheritedEventCount: number;
  append?(type: 'command/done', data: { readonly commandId: string; readonly kind: 'error'; readonly text: string }): unknown;
  snapshotEvents(): readonly SessionWireEvent[];
}

export interface ExpertHostMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly source: { readonly kind: 'user'; readonly rpcId: string };
}

export interface ExpertHostAgent {
  readonly id: string;
  readonly session: ExpertHostSession;
  readonly status: 'idle' | 'running';
  readonly inbox: {
    readonly nextTurn: readonly ExpertHostMessage[];
    readonly nextStep: readonly ExpertHostMessage[];
    remove(messageId: string): boolean;
    prepend(target: 'next-turn', message: ExpertHostMessage): void;
  };
  steer(message: ExpertHostMessage): void;
  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

export interface ExpertHostCommandResult {
  readonly kind: 'success' | 'error';
  readonly text?: string;
}

export interface HostExpertAgentLoop {
  registerClaimGuard(id: string, guard: (agent: ExpertHostAgent, messages: readonly unknown[]) => void): () => void;
  wakePending(agent: ExpertHostAgent): void;
}

export interface HostExpertCommands {
  register(definition: {
    readonly name: 'expert' | 'expert-preselect';
    readonly description: string;
    readonly input: { readonly hint: string; readonly attachments: false };
    readonly handler: (input: {
      readonly agent: ExpertHostAgent;
      readonly rawInput: string;
      readonly signal: AbortSignal;
    }) => Promise<ExpertHostCommandResult>;
  }): () => void;
  execute(agent: ExpertHostAgent, line: string, attachments: readonly [], signal: AbortSignal): Promise<{
    readonly result: ExpertHostCommandResult;
  } | undefined>;
}

export interface HostExpertProjectionRegistry {
  register(definition: unknown): Promise<{
    stateOf(session: ExpertHostSession): unknown;
    dispose(): Promise<void>;
  }>;
}

export interface ExpertDomainTable<T> {
  get(key: string): T | undefined;
  entries(): IterableIterator<[string, T]>;
  put(key: string, value: T): Promise<void>;
}

export interface ExpertDomain {
  table<T>(name: string): ExpertDomainTable<T>;
  close(): Promise<void>;
}

export interface HostExpertStorageDomains {
  open(spec: unknown): Promise<ExpertDomain>;
}

export interface HostExpertSessions {
  flush(session: ExpertHostSession): Promise<boolean>;
}

export interface HostExpertAgents {
  turnBoundaryOf(session: ExpertHostSession): { readonly openTurnStartSeq: number | null };
}

export interface HostExpertPrompt {
  section(definition: {
    readonly name: string;
    readonly order: number;
    readonly interpolate: false;
    readonly text: (context: {
      readonly agent?: ExpertHostAgent;
      readonly session?: ExpertHostSession;
      readonly scope?: object;
      readonly signal?: AbortSignal;
    }) => string;
  }): () => void;
}

export interface HostContext {
  readonly sessionController: SessionController;
  readonly modelController: HostModelController;
  readonly llm: LlmRuntime;
  readonly workspaceRegistry: WorkspaceRegistry;
  readonly sessionQuery?: HostSessionQuery;
  readonly connection: HostConnection;
  readonly webServer: HostWebServer;
  readonly workspaceFiles?: WorkspaceFilesService;
  readonly attachments?: HostAttachmentsService;
  /**
   * The DSH file-upload service (Cordis name `fileUploads`). A phone prompt that
   * carries files reaches DSH through a staged receipt minted here, so the bytes
   * are stored by the Host and referenced by an opaque receipt, never by path.
   */
  readonly fileUploads?: HostFileUploads;
  readonly commands?: HostExpertCommands;
  readonly sessionProjections?: HostExpertProjectionRegistry;
  readonly storageDomain?: HostExpertStorageDomains;
  readonly sessions?: HostExpertSessions;
  readonly agents?: HostExpertAgents;
  readonly agentLoop?: HostExpertAgentLoop;
  readonly systemPrompt?: HostExpertPrompt;
  readonly logger?: Logger;
  /** Optional Cordis service lookup; absence keeps older Hosts loadable. */
  get?(name: string): unknown;
  provide(name: string, service: unknown): void;
  effect(register: () => void | (() => void), description?: string): void;
  /**
   * Cordis event subscription used by the approval and user-questions
   * waterfalls. Optional so hosts without the interaction seams keep loading;
   * the Connector then simply leaves interaction routing to the desktop.
   */
  on?(name: string, listener: (...args: never[]) => unknown, options?: { readonly prepend?: boolean }): () => void;
}

export type RuntimeHostContext = Pick<HostContext, 'sessionController' | 'modelController' | 'llm' | 'workspaceRegistry' | 'sessionQuery' | 'on' | 'get' | 'workspaceFiles' | 'attachments' | 'fileUploads'>;

/** DSH 0.3.0-rc.4 experimental speech surfaces; resolved optionally at runtime. */
export interface HostSpeechProviderView {
  readonly id: string;
  readonly name: string;
  readonly location: 'host-local' | 'cloud';
  readonly languages: readonly string[];
  readonly preparation: { readonly phase: string; readonly reason?: string };
}

export interface HostSpeechCatalog {
  readonly providers: readonly HostSpeechProviderView[];
  readonly selection: { readonly providerId: string; readonly language: string };
  readonly maxAudioBytes: number;
  readonly maxDurationSeconds: number;
}

export interface HostSpeechController {
  catalog(): HostSpeechCatalog;
  transcribe(request: {
    readonly audioBase64: string;
    readonly providerId?: string;
    readonly language?: string;
  }, signal: AbortSignal): Promise<{ readonly text: string; readonly audioSeconds: number; readonly inferenceSeconds: number }>;
}

export interface HostReadAloudStatus {
  readonly state: 'ready' | 'sign-in-required' | 'unavailable';
  readonly synthesis?: { readonly voices: readonly string[]; readonly voice: string; readonly sampleRate: number };
}

export interface HostReadingPlan {
  readonly seq: number;
  readonly segments: readonly { readonly start: number; readonly end: number }[];
  readonly dispatchBelowMs: number;
  readonly sampleRate: number;
  readonly voice: string;
}

export interface HostReadAloud {
  follow(signal: AbortSignal): AsyncIterable<HostReadAloudStatus>;
  plan(target: { readonly sessionId: string; readonly messageId: string }, signal: AbortSignal): Promise<HostReadingPlan>;
  synthesize(request: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly seq: number;
    readonly voice: string;
    readonly start: number;
    readonly end: number;
  }, signal: AbortSignal): AsyncIterable<{ readonly pcm: string }>;
}

/** Minimal agent identity carried by DSH interaction requests. */
export interface InteractionAgent {
  readonly id: string;
}

/** DSH `approval/request` outcome vocabulary. Only `allowed-once` grants. */
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface LocalizedText {
  readonly en: string;
  readonly [locale: string]: string;
}

/** The approval request fields the Connector may read (no Host objects escape). */
export interface ApprovalRequest {
  readonly agent?: InteractionAgent;
  readonly toolName: string;
  readonly callId?: string;
  readonly reason?: string;
  readonly displayReason?: LocalizedText;
  readonly signal?: AbortSignal;
}

export interface AskUserQuestionOption {
  readonly label: string;
  readonly description?: string;
}

/** DSH 0.4 presentation intent; changes presentation only, never the answer protocol. */
export type AskUserQuestionIntent =
  | {
      readonly kind: 'plan-review';
      readonly approve: string;
      readonly callId?: string;
    }
  | {
      readonly kind: 'approval';
      readonly approve: string;
      readonly reject: string;
      readonly remember?: {
        readonly approve: string;
        readonly reject: string;
      };
      readonly subject?: {
        readonly name: string;
        readonly icon?: string;
      };
      readonly display?: {
        readonly question: LocalizedText;
        readonly detail?: LocalizedText;
        readonly approve?: LocalizedText;
      };
    };

export interface AskUserQuestionItem {
  readonly id: string;
  readonly question: string;
  readonly detail?: string;
  readonly header?: string;
  readonly options?: readonly AskUserQuestionOption[];
  readonly multiSelect?: boolean;
  readonly intent?: AskUserQuestionIntent;
}

export interface AskUserQuestionRequest {
  readonly questions: readonly AskUserQuestionItem[];
  readonly agent?: InteractionAgent;
  readonly signal?: AbortSignal;
  readonly wait?: { readonly callId: string; readonly timed?: boolean };
}

export interface AskUserQuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export interface AskUserQuestionAnswer {
  readonly answers: readonly AskUserQuestionAnswerItem[];
}

export interface ClientRequestMessage {
  readonly type: 'client-request';
  readonly rpcId: string;
  readonly method: string;
  readonly payload?: unknown;
}

export type RpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: object } };

export type ConnectorRpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: Peer,
) => Promise<RpcResult>;

export type RpcRequest = IncomingMessage & { readonly admission?: PeerAdmission };
export type RpcResponse = ServerResponse;
export type RpcPayload = UnknownRecord;

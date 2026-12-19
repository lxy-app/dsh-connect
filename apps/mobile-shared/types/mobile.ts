export type MobilePlatform = 'ios' | 'android';

export type MobileUser = {
  id: string;
  email: string;
  displayName: string;
  role: 'owner' | 'admin' | 'member' | 'auditor' | string;
};

export type MobileDevice = {
  mobileDeviceId: string;
  userId: string;
  deviceName: string;
  platform: MobilePlatform;
  appVersion: string;
  status: 'active' | 'revoked';
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
};

export type MobileSessionResponse = {
  mobileDeviceId: string;
  user: MobileUser;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
};

export type MobileMeResponse = {
  mobileDevice: MobileDevice;
  user: MobileUser;
};

export type StoredMobileSession = {
  version: 1;
  serverUrl: string;
  mobileDeviceId: string;
  deviceName: string;
  user: MobileUser;
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
};

export type MobileWorkspaceSummary = {
  id: string;
  name: string;
  /** Effective per-workspace scopes in the user access overview. */
  scopes?: string[];
};

/** Read-only projection of the signed-in user's effective desktop permissions. */
export type MobileAccessGrant = {
  deviceId: string;
  workspaces: MobileWorkspaceSummary[];
  scopes: string[];
  status: 'active';
};

export type MobileDesktopAccess = {
  deviceId: string;
  deviceName: string;
  connectorVersion: string;
  online: boolean;
  availableWorkspaces: MobileWorkspaceSummary[];
  availableScopes: string[];
  grant?: MobileAccessGrant;
};

export type MobileAccessOverview = {
  desktops: MobileDesktopAccess[];
};

export type MobileWorkspaceView = {
  deviceId: string;
  deviceName: string;
  workspace: MobileWorkspaceSummary;
  scopes: string[];
  online: boolean;
};

export type MobileWorkspaceList = {
  workspaces: MobileWorkspaceView[];
};

export type MobileSession = {
  sessionId: string;
  title: string;
  workspaceId: string;
  workspaceName: string;
  deviceId: string;
  deviceName: string;
  status: 'running' | 'idle' | string;
  scopes: string[];
  updatedAt: string;
};

export type MobileAccessWarning = {
  deviceId: string;
  deviceName: string;
  code: string;
  message: string;
};

export type MobileSessionList = {
  sessions: MobileSession[];
  warnings: MobileAccessWarning[];
};

/** Omitted means follow the selected desktop's default; never normalize it to standard. */
export type MobileAgentPreset = 'standard' | 'cordis';

export type MobileSessionCreateResult = {
  sessionId: string;
  workspaceId: string;
  agentPreset?: string;
};

/** Response from GET /v1/mobile/sessions/{id}/preset */
export type MobileSessionPreset = {
  sessionId: string;
  workspaceId: string;
  agentPreset?: 'standard' | 'cordis';
  status: 'ready' | 'unknown';
};

export type ExpertRef = {
  expertId: string;
  version: string;
  sha256: string;
};

export type SessionExpertRef = ExpertRef & {
  effectiveFromTurn: number;
  selectionSeq: number;
};

/** Host Session Log projection; clear flags explicitly mean ordinary assistant. */
export type SessionExpert = {
  sessionId: string;
  workspaceId: string;
  status: 'ready' | 'unknown';
  current?: SessionExpertRef;
  pending?: SessionExpertRef;
  currentClear?: true;
  pendingClear?: true;
  error?: string;
};

/** Display-safe projection of one file a session declared for delivery. */
export type MobileAttachment = {
  attachmentId: string;
  kind: 'image' | 'file' | string;
  name: string;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  source: 'deliverable' | 'message' | 'tool' | string;
  description?: string;
  state: 'known' | 'fetching' | 'ready' | 'failed' | 'unavailable' | string;
  errorCode?: string;
  sha256?: string;
  preview?: string;
};

/** Optional Connector-owned display metadata; never inferred on the phone. */
export type MobileExpertDisplay = {
  /** Exact original leading token, retained in MobileMessage.text. */
  command: string;
  displayName?: string;
  status: 'ready' | 'updated' | 'unavailable';
};

/** One desktop-local AI-created expert shown in the mobile picker. */
export type MobileGeneratedExpert = {
  name: string;
  displayName: string;
  description: string;
  profession: string;
  revision: string;
  /** Read-only display token; never send this as free-form prompt text. */
  command: string;
};

export type MobileGeneratedExpertList = {
  experts: MobileGeneratedExpert[];
  unavailableCount: number;
};

/** Exact name and revision sent with one prompt; the Connector builds the command. */
export type MobileGeneratedExpertSelection = {
  name: string;
  revision: string;
};

/** Ephemeral latest model-boundary rejection; not a Session Log fact. */
export type MobileExpertRejection = {
  reason: 'legacy' | 'malformed' | 'ambiguous' | 'unavailable' | 'not-injected';
  at: number;
};

export type MobileMessage = {
  id: string;
  /** True only for a real persistent Host message.id, never a message-{seq} fallback. */
  idPersistent?: true;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  /** Display-safe one-line description of a tool step. */
  summary?: string;
  status?: 'ok' | 'error' | string;
  durationMs?: number;
  /** DSH turn ordinal; folds one turn into one card. */
  turn?: number;
  attachments?: MobileAttachment[];
  /** Display-only metadata; missing or invalid values fall back to raw text. */
  expert?: MobileExpertDisplay;
  /** Synthesized message that only carries a turn's delivered files. */
  delivery?: boolean;
  occurredAt: string;
};

export type MobileMessageFeedbackRating = 'positive' | 'negative';

export type MobileSpeechState = 'ready' | 'preparing' | 'sign-in-required' | 'unavailable';

export type MobileSpeechCatalog = {
  asr: {
    state: MobileSpeechState;
    maxPcmBytes: number;
    maxDurationSeconds: number;
    providerId?: string;
    providerName?: string;
    providerLocation?: 'host-local' | 'cloud';
    language?: string;
  };
  tts: {
    state: MobileSpeechState;
    voices?: string[];
    voice?: string;
    sampleRate?: number;
  };
};

export type MobileSpeechScope = {
  deviceId: string;
  workspaceId: string;
};

export type MobileSpeechTarget = MobileSpeechScope & {
  sessionId: string;
  messageId: string;
};

export type MobileSpeechAsrStart = {
  uploadId: string;
  maxChunkBytes: number;
  maxPcmBytes: number;
  maxDurationSeconds: number;
};

export type MobileSpeechTranscript = {
  uploadId: string;
  text: string;
  audioSeconds: number;
  inferenceSeconds: number;
};

export type MobileSpeechPlaybackStart = {
  playbackId: string;
  sampleRate: number;
  segmentCount: number;
  dispatchBelowMs: number;
  voice: string;
};

export type MobileSpeechPlaybackNext = {
  frames: string[];
  done: boolean;
  segmentIndex: number;
};

export type MobileMessageFeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other';

/** Authoritative DSH Session Log feedback for one persistent assistant message. */
export type MobileMessageFeedback = {
  messageId: string;
  rating: MobileMessageFeedbackRating;
  note?: string;
  category?: MobileMessageFeedbackCategory;
  version: string;
  createdAt: number;
  updatedAt: number;
};

export type MobileTranscript = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  messages: MobileMessage[];
  hasMore: boolean;
  nextCursor?: string;
  active: boolean;
  turnEndSeq?: number;
  truncated?: boolean;
  expertRejected?: MobileExpertRejection;
};

export type MobileModelSelection = {
  provider: string;
  model: string;
  reasoningEffort?: string;
};

export type MobileModelReasoningEffort = {
  id: string;
  name: string;
  description?: string;
};

export type MobileModelReasoning = {
  efforts: MobileModelReasoningEffort[];
  defaultEffort?: string;
};

export type MobileModelBadge = {
  text: string | Record<string, string>;
  tone?: string;
};

export type MobileModelCatalogModel = {
  id: string;
  name: string;
  description?: string;
  reasoning?: MobileModelReasoning;
  badge?: MobileModelBadge;
};

export type MobileModelProviderGroup = {
  id: string;
  name: string;
  models: MobileModelCatalogModel[];
};

export type MobileModelCatalogFailure = {
  id: string;
  name: string;
  message: string;
};

export type MobileSessionModelCatalog = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
  default: MobileModelSelection;
  lastUsed: MobileModelSelection | null;
  next: MobileModelSelection | null;
  effective: MobileModelSelection;
  routableProviders: string[];
  groups: MobileModelProviderGroup[];
  failures: MobileModelCatalogFailure[];
  projectionKind: 'sequenced' | 'migration-required' | 'new-session';
};

export type MobileModelSelectInput = {
  requestId: string;
  deviceId: string;
  workspaceId: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
};

export type MobileModelSelectResult = {
  sessionId: string;
  requestId: string;
  selected: MobileModelSelection;
};

export type MobileSessionPromptInput = {
  requestId: string;
  deviceId: string;
  workspaceId: string;
  mode: 'queue' | 'steer';
  text: string;
};

export type MobileInteractionOption = {
  label: string;
  description?: string;
};

export type MobileInteractionQuestion = {
  id: string;
  question: string;
  detail?: string;
  header?: string;
  options?: MobileInteractionOption[];
  multiSelect?: boolean;
};

/** A pending DSH approval or user question forwarded by the desktop Connector. */
export type MobileInteraction = {
  interactionId: string;
  kind: 'approval' | 'question' | string;
  deviceId: string;
  deviceName: string;
  workspaceId: string;
  workspaceName: string;
  sessionId: string;
  title: string;
  toolName?: string;
  reason?: string;
  callId?: string;
  questions?: MobileInteractionQuestion[];
  createdAt: string;
  expiresAt: string;
};

export type MobileInteractionAnswer = {
  id: string;
  selected: string[];
  custom?: string;
};

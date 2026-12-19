import type { SessionListDiagnostic } from './lib/session-list-diagnostics.js';

export type UnknownRecord = Record<string, unknown>;
export type TransportEnvelope = Record<string, unknown>;

export const CONNECTOR_SCOPES = ['read', 'prompt', 'approve', 'cancel', 'speech'] as const;
export type ConnectorScope = (typeof CONNECTOR_SCOPES)[number];

export interface WorkspaceGrant {
  readonly id: string;
  readonly name?: string;
  readonly path?: string;
}

export interface WorkspaceGrants {
  readonly workspaces: readonly WorkspaceGrant[];
  readonly scopes: readonly ConnectorScope[];
}

export interface WorkspaceInfo {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PublicChallenge {
  readonly deviceId: string;
  readonly fingerprint: string;
  readonly expiresAt?: string;
}

export type ConnectorConfigSource = 'ui' | 'environment' | 'default';

export interface ConnectorStatus {
  readonly connectorVersion: string;
  readonly serverUrl: string | null;
  readonly configSource: ConnectorConfigSource;
  readonly deviceId: string | null;
  readonly deviceName: string | null;
  readonly fingerprint: string | null;
  readonly workspaces: readonly WorkspaceGrant[];
  readonly scopes: readonly ConnectorScope[];
  readonly pairingState: string;
  readonly connected: boolean;
  readonly challenge: PublicChallenge | null;
  readonly sessionListDiagnostics?: readonly SessionListDiagnostic[];
}

export interface PairingChallenge extends PublicChallenge {
  readonly pairingToken: string;
}

export interface PairingCompletion {
  readonly deviceId: string;
  readonly fingerprint: string;
}

export interface CommandMessage {
  readonly v: 1;
  readonly type: 'command';
  readonly requestId: string;
  readonly method: string;
  readonly params?: UnknownRecord;
  readonly timeoutMs?: number;
}

export interface Logger {
  /**
   * Routine, non-failing diagnostics. Used when the Connector deliberately
   * leaves a decision on the desktop, so an operator can tell "no phone was
   * watching" apart from "the relay is broken".
   */
  info?(message: string, ...args: unknown[]): void;
  warn?(message: string, ...args: unknown[]): void;
}

export interface MessageTransport {
  readonly connected: boolean;
  send(envelope: TransportEnvelope): void;
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null;
}

export function errorCode(error: unknown, fallback = 'internal_error'): string {
  return isRecord(error) && typeof error.code === 'string' ? error.code : fallback;
}

export function errorMessage(error: unknown, fallback = 'Unknown connector error'): string {
  if (error instanceof Error) return error.message;
  return isRecord(error) && typeof error.message === 'string' ? error.message : fallback;
}

export function errorRetryable(error: unknown): boolean {
  return isRecord(error) && error.retryable === true;
}

/** Stable v1 model-selection DTOs. Host objects never cross this boundary. */
export interface SessionModelSelection {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export interface SessionModelReasoningEffort {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface SessionModelReasoning {
  readonly efforts: readonly SessionModelReasoningEffort[];
  readonly defaultEffort?: string;
}

export interface SessionModelBadge {
  readonly text: string | Readonly<Record<string, string>>;
  readonly tone?: string;
}

export interface SessionModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoning?: SessionModelReasoning;
  readonly badge?: SessionModelBadge;
}

export interface SessionModelProviderGroup {
  readonly id: string;
  readonly name: string;
  readonly models: readonly SessionModel[];
}

export interface SessionModelCatalogFailure {
  readonly id: string;
  readonly name: string;
  readonly message: string;
}

export interface SessionModelCatalogResult {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly default: SessionModelSelection;
  readonly lastUsed: SessionModelSelection | null;
  readonly next: SessionModelSelection | null;
  readonly effective: SessionModelSelection;
  readonly routableProviders: readonly string[];
  readonly groups: readonly SessionModelProviderGroup[];
  readonly failures: readonly SessionModelCatalogFailure[];
  readonly projectionKind: 'sequenced' | 'migration-required' | 'new-session';
}

export interface SessionModelSelectResult {
  readonly sessionId: string;
  readonly requestId: string;
  readonly selected: SessionModelSelection;
}

export type MessageFeedbackRating = 'positive' | 'negative';
export type MessageFeedbackCategory =
  | 'task-result'
  | 'instruction-following'
  | 'product-interaction'
  | 'service-stability'
  | 'resource-cost'
  | 'security-privacy-permission'
  | 'other';

/** Stable v1 feedback DTO. Host objects and branded ids never cross this boundary. */
export interface MessageFeedbackItem {
  readonly messageId: string;
  readonly rating: MessageFeedbackRating;
  readonly note?: string;
  readonly category?: MessageFeedbackCategory;
  readonly version: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MessageFeedbackListResult {
  readonly items: readonly MessageFeedbackItem[];
}

export interface MessageFeedbackDeleteResult {
  readonly absent: true;
}

export type SessionAgentPreset = 'standard' | 'cordis';

export type SessionPresetGetResult =
  | {
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly agentPreset: SessionAgentPreset;
      readonly status: 'ready';
    }
  | {
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly status: 'unknown';
    };

export interface ExpertRefV1 {
  readonly expertId: string;
  readonly version: string;
  readonly sha256: string;
}

export interface ExpertBehaviorV1 {
  readonly identity: string;
  readonly objectives: string;
  readonly workflow: string;
  readonly outputFormat: string;
  readonly guardrails: string;
  readonly clarification: string;
}

interface ExpertManifestBase {
  readonly manifestVersion: 1;
  readonly expertId: string;
  readonly version: string;
  readonly title: string;
  readonly roleLabel: string;
  readonly summary: string;
  readonly scenarios: readonly string[];
  readonly roleText: string;
  readonly requiredSkills: readonly [];
  readonly requiredMcp: readonly [];
  readonly allowedMcp: readonly [];
  readonly minDshVersion?: '0.2.2-rc.5';
}

export interface ExpertManifestRoleV1 extends ExpertManifestBase {
  readonly compilerVersion: 'dsh-connect-role-v1';
  readonly behavior: ExpertBehaviorV1;
  readonly instructions?: never;
}

export interface ExpertManifestRoleV2 extends ExpertManifestBase {
  readonly compilerVersion: 'dsh-connect-role-v2';
  readonly instructions: string;
  readonly behavior?: never;
}

/** The digest is deliberately outside these bytes and carried only by ExpertRefV1. */
export type ExpertManifestV1 = ExpertManifestRoleV1 | ExpertManifestRoleV2;

export interface ExpertLocalSummary extends ExpertRefV1 {
  readonly title: string;
  readonly roleLabel: string;
  readonly summary: string;
  readonly origin: 'personal' | 'catalog';
  readonly status: 'ready' | 'unavailable';
  readonly selectable: boolean;
  readonly blockers: readonly string[];
}

export interface SessionExpertRef extends ExpertRefV1 {
  readonly effectiveFromTurn: number;
  readonly selectionSeq: number;
}

export type SessionExpertGetResult =
  | {
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly status: 'ready';
      readonly native?: { readonly available: boolean; readonly selected: ExpertRefV1 | null;
        readonly selectionSeq: number | null; readonly required: boolean; readonly unknown: boolean; readonly requestId?: string };
      readonly current?: SessionExpertRef;
      readonly pending?: SessionExpertRef;
      readonly currentClear?: true;
      readonly pendingClear?: true;
    }
  | {
      readonly sessionId: string;
      readonly workspaceId: string;
      readonly status: 'unknown';
      readonly error?: string;
    };

export interface SessionExpertPromptResult {
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: 'accepted';
}

export interface ExpertRelease {
  readonly releaseId: string;
  readonly expertId: string;
  readonly version: string;
  readonly sha256: string;
  readonly status: 'published' | 'withdrawn';
  readonly manifestJson: string;
}

export interface ExpertCatalogSummary extends ExpertRefV1 {
  readonly releaseId: string;
  readonly title: string;
  readonly roleLabel: string;
  readonly summary: string;
}

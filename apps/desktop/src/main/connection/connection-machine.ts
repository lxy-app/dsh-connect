/**
 * Pure serial connection state machine (docs/34 §4.2, §5.1.1, §5.5–§5.6, §6, §7.4, §9.1).
 *
 * Invariants:
 * - Pure reducer: no clock, randomness, Node or Electron access. Callers supply `attemptId`,
 *   timestamps (`at` / `startedAt`) and jitter seed (`random`) on events.
 * - Generation guard compares ONLY (connectionId, generation, profileRevision). `attemptId` is a
 *   resource/log label only and never participates in the state guard equation (§6.2).
 * - Every time an attempt is invalidated or a new attempt opens, `generation` increments in the
 *   same reducer transition. Phases that KEEP the current Master alive (ready, degraded, page-crash
 *   rebuild) keep `generation` unchanged so Master callbacks stay valid.
 * - Effects carry the exact generation / attemptId of the resources they act on. Teardown effects
 *   always target the previous attempt handles captured from `prev` — never a reverse lookup by id.
 */

import {
  classifySshFailure,
  classifyWebProbeOutcome,
  createSafeConnectionError,
  isAutoRetryableError,
  type ConnectionPhase,
  type DesiredState,
  type RuntimeConnection,
  type SafeConnectionError,
  type SafeErrorCode,
  type WebProbeOutcome,
} from '../../shared/connection.js'
import {
  deriveLocalOrigin,
  derivePartitionKey,
  isCanonicalLocalOrigin,
  isCanonicalUuid,
  isValidIsoDateTime,
  localOriginPort,
  type ConnectionProfileV1,
} from '../../shared/profile.js'

export type {
  ConnectionErrorCode,
  ConnectionPhase,
  DesiredState,
  RuntimeConnection,
  SafeConnectionError,
  SafeErrorCode,
  ViewState,
  WebProbeOutcome,
} from '../../shared/connection.js'
export {
  classifyChannelFailure,
  classifySshFailure,
  classifyWebProbeOutcome,
  createSafeConnectionError,
  isAutoRetryableError,
  isConnectionPhase,
  isViewState,
  VIEW_STATES,
  isSafeErrorCode,
  SAFE_ERROR_CODES,
  SAFE_ERROR_MESSAGES,
  CONNECTION_PHASES,
  DESIRED_STATES,
  checkSshOptionSupport,
  isBenignCleanupCode,
  mapSupervisorErrorCode,
  safeErrorFromSupervisor,
  parseRuntimeConnection,
  safeParseRuntimeConnection,
  validateRuntimeConnection,
  isRuntimeConnection,
  parseSafeConnectionError,
  isSafeConnectionError,
} from '../../shared/connection.js'
export { deriveLocalOrigin, derivePartitionKey } from '../../shared/profile.js'

export type ConnectionMachineState = RuntimeConnection

/* -------------------------------------------------------------------------- */
/* Options & reconnect backoff                                                */
/* -------------------------------------------------------------------------- */

export interface ReconnectPolicyConfig {
  enabled: boolean
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  jitterRatio: number
}

export interface ConnectionMachineOptions {
  reconnect?: Partial<ReconnectPolicyConfig>
}

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicyConfig = {
  enabled: true,
  maxAttempts: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  jitterRatio: 0.2,
}

function positiveFinite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function resolveReconnectPolicy(options?: ConnectionMachineOptions): ReconnectPolicyConfig {
  const r = options?.reconnect
  const maxAttempts =
    r?.maxAttempts !== undefined && Number.isSafeInteger(r.maxAttempts) && r.maxAttempts >= 0
      ? r.maxAttempts
      : DEFAULT_RECONNECT_POLICY.maxAttempts
  const jitterRatio =
    r?.jitterRatio !== undefined && Number.isFinite(r.jitterRatio) && r.jitterRatio >= 0 && r.jitterRatio <= 1
      ? r.jitterRatio
      : DEFAULT_RECONNECT_POLICY.jitterRatio
  return {
    enabled: r?.enabled ?? DEFAULT_RECONNECT_POLICY.enabled,
    maxAttempts,
    baseDelayMs: positiveFinite(r?.baseDelayMs, DEFAULT_RECONNECT_POLICY.baseDelayMs),
    maxDelayMs: positiveFinite(r?.maxDelayMs, DEFAULT_RECONNECT_POLICY.maxDelayMs),
    jitterRatio,
  }
}

/**
 * Exponential backoff from 1s up to 30s with jitter (defaults, docs/34 §6.6).
 * `retryCount` is 1-based (first retry = 1). `random01` in [0,1] defaults to 0.5 (no offset).
 */
export function computeReconnectDelayMs(
  retryCount: number,
  config?: Partial<Pick<ReconnectPolicyConfig, 'baseDelayMs' | 'maxDelayMs' | 'jitterRatio'>>,
  random01?: number,
): number {
  const baseDelayMs = positiveFinite(config?.baseDelayMs, DEFAULT_RECONNECT_POLICY.baseDelayMs)
  const maxDelayMs = positiveFinite(config?.maxDelayMs, DEFAULT_RECONNECT_POLICY.maxDelayMs)
  const jitterRatio =
    config?.jitterRatio !== undefined && Number.isFinite(config.jitterRatio) && config.jitterRatio >= 0
      ? config.jitterRatio
      : DEFAULT_RECONNECT_POLICY.jitterRatio
  const n = Number.isSafeInteger(retryCount) && retryCount >= 1 ? retryCount : 1
  const exponential = baseDelayMs * 2 ** Math.min(n - 1, 30)
  const capped = Math.min(maxDelayMs, exponential)
  const r = random01 !== undefined && Number.isFinite(random01) ? Math.min(1, Math.max(0, random01)) : 0.5
  const factor = 1 + jitterRatio * (2 * r - 1)
  return Math.max(1, Math.round(capped * factor))
}

/* -------------------------------------------------------------------------- */
/* Events                                                                     */
/* -------------------------------------------------------------------------- */

interface GuardedBase {
  connectionId: string
  generation: number
  profileRevision: number
  /** Optional resource/log correlation label carried by events; NEVER part of the state guard. */
  attemptId?: string
}

export type ConnectEvent = {
  type: 'connect'
  connectionId: string
  attemptId: string
  profileRevision?: number
  localOrigin?: string
  at?: string
}

export type DisconnectEvent = {
  type: 'disconnect' | 'cancel'
  connectionId: string
  at?: string
}

export type HibernateViewEvent = {
  type: 'hibernate_view'
  connectionId: string
  at?: string
}

export type WakeViewEvent = {
  type: 'wake_view'
  connectionId: string
  at?: string
}

export type RetryNowEvent = {
  type: 'retry_now' | 'reconnect_now'
  connectionId: string
  attemptId: string
  at?: string
}

export type ProfileUpdatedEvent = {
  type: 'profile_updated'
  connectionId: string
  profileRevision: number
  localOrigin?: string
  desiredState?: DesiredState
  attemptId?: string
  at?: string
}

export type GuardedConnectionEvent =
  | (GuardedBase & { type: 'validation_succeeded'; at?: string })
  | (GuardedBase & { type: 'validation_failed'; error?: SafeConnectionError; at?: string })
  | (GuardedBase & { type: 'listener_bound'; localOrigin?: string; owner?: 'electron-main'; at?: string })
  | (GuardedBase & { type: 'listener_bind_failed'; error?: SafeConnectionError; at?: string })
  | (GuardedBase & { type: 'listener_lost'; error?: SafeConnectionError; at?: string })
  | (GuardedBase & {
      type: 'master_ready' | 'ssh_ready'
      masterPid: number
      controlPath: string
      startedAt?: string
      at?: string
    })
  | (GuardedBase & {
      type: 'ssh_connect_failed' | 'attempt_failed'
      error?: SafeConnectionError
      stderr?: string
      exitCode?: number | null
      signal?: string | null
      timedOut?: boolean
      at?: string
      random?: number
    })
  | (GuardedBase & {
      type: 'host_key_required'
      host?: string
      port?: number
      keyType?: string
      fingerprint?: string
      discoveryId?: string
      at?: string
    })
  | (GuardedBase & { type: 'host_key_response'; decision: 'trust' | 'cancel'; attemptId?: string; at?: string })
  | (GuardedBase & { type: 'auth_prompt_required'; promptId: string; kind?: 'password' | 'passphrase'; at?: string })
  | (GuardedBase & {
      type: 'auth_prompt_response'
      promptId: string
      outcome: 'secret_provided' | 'cancelled' | 'unavailable'
      at?: string
    })
  | (GuardedBase & { type: 'web_check_succeeded' | 'probe_succeeded'; webContentsId?: number; at?: string })
  | (GuardedBase & {
      type: 'web_check_failed' | 'probe_failed'
      error?: SafeConnectionError
      outcome?: WebProbeOutcome
      at?: string
      random?: number
    })
  | (GuardedBase & { type: 'web_view_attached' | 'web_view_created'; webContentsId: number; at?: string })
  | (GuardedBase & { type: 'web_view_crashed' | 'web_contents_crashed'; webContentsId?: number; at?: string })
  | (GuardedBase & {
      type: 'master_exited' | 'ssh_exit'
      exitCode?: number | null
      signal?: string | null
      stderr?: string
      timedOut?: boolean
      error?: SafeConnectionError
      at?: string
      random?: number
    })
  | (GuardedBase & { type: 'reconnect_timer_fired' | 'reconnect_timer' | 'retry_timer'; attemptId?: string; at?: string })
  | (GuardedBase & { type: 'power_resume'; attemptId?: string; at?: string })
  | (GuardedBase & { type: 'network_online' | 'network_changed'; attemptId?: string; at?: string })
  | (GuardedBase & { type: 'cleanup_completed' | 'disconnect_completed' | 'listener_closed'; at?: string })

export type ConnectionMachineEvent =
  | ConnectEvent
  | DisconnectEvent
  | HibernateViewEvent
  | WakeViewEvent
  | RetryNowEvent
  | ProfileUpdatedEvent
  | GuardedConnectionEvent

export type ConnectionEvent = ConnectionMachineEvent

/* -------------------------------------------------------------------------- */
/* Effects                                                                    */
/* -------------------------------------------------------------------------- */

export type ConnectionEffect =
  | { type: 'validate_profile'; connectionId: string; generation: number; profileRevision: number }
  | {
      type: 'bind_listener'
      connectionId: string
      generation: number
      profileRevision: number
      host: '127.0.0.1'
      port: number
      localOrigin: string
    }
  | {
      type: 'close_listener'
      connectionId: string
      generation: number
      previousGeneration?: number
      localOrigin: string
    }
  | {
      type: 'start_master'
      connectionId: string
      generation: number
      profileRevision: number
      attemptId: string
      localOrigin: string
    }
  | { type: 'stop_master'; connectionId: string; generation: number; attemptId: string }
  | { type: 'close_channels'; connectionId: string; generation: number; attemptId: string }
  | {
      type: 'probe_web'
      connectionId: string
      generation: number
      profileRevision: number
      attemptId: string
      localOrigin: string
      url: string
    }
  | {
      type: 'create_web_view'
      connectionId: string
      generation: number
      profileRevision: number
      partitionKey: string
      localOrigin: string
      url: string
    }
  | { type: 'destroy_web_view'; connectionId: string; generation: number; webContentsId?: number }
  | { type: 'hibernate_web_view'; connectionId: string; generation: number; profileRevision: number; webContentsId?: number }
  | { type: 'open_network_gate'; connectionId: string; generation: number }
  | { type: 'close_network_gate'; connectionId: string; generation: number }
  | { type: 'cancel_pending'; connectionId: string; generation: number }
  | {
      type: 'schedule_reconnect'
      connectionId: string
      generation: number
      profileRevision: number
      retryCount: number
      delayMs: number
      nextRetryAt: string
    }
  | {
      type: 'host_key_prompt'
      connectionId: string
      generation: number
      profileRevision: number
      attemptId: string
      host?: string
      port?: number
      keyType?: string
      fingerprint?: string
      discoveryId?: string
    }
  | {
      type: 'present_auth_prompt'
      connectionId: string
      generation: number
      profileRevision: number
      attemptId: string
      promptId: string
      kind?: 'password' | 'passphrase'
    }
  | {
      type: 'reject_auth_prompt'
      connectionId: string
      generation: number
      profileRevision: number
      promptId: string
      reason: 'stale_generation' | 'inactive_phase' | 'invalid_prompt'
    }
  | {
      type: 'log'
      level: 'debug' | 'info' | 'warn'
      event: 'stale_event_ignored' | 'connection_phase_changed' | 'host_key_prompt_ignored'
      connectionId: string
      generation: number
      profileRevision: number
      fromPhase?: ConnectionPhase
      toPhase?: ConnectionPhase
      errorCode?: SafeErrorCode
    }

export interface ConnectionTransition {
  state: RuntimeConnection
  effects: ConnectionEffect[]
}

/* -------------------------------------------------------------------------- */
/* Pure selectors                                                             */
/* -------------------------------------------------------------------------- */

const CHANNEL_ALLOWED_PHASES: ReadonlySet<ConnectionPhase> = new Set<ConnectionPhase>([
  'web_checking',
  'ready',
  'degraded',
])

export function isChannelAllowedPhase(phase: ConnectionPhase): boolean {
  return CHANNEL_ALLOWED_PHASES.has(phase)
}

/**
 * docs/34 §5.1.1 channel creation gate: only desiredState=connected, current generation valid
 * (phase in web_checking/ready/degraded), listener owned by electron-main, current Master present,
 * and recent `-O check` ownership verified (`masterOwnershipVerified`).
 */
export function canOpenChannel(state: RuntimeConnection, masterOwnershipVerified = true): boolean {
  return (
    state.desiredState === 'connected' &&
    masterOwnershipVerified &&
    CHANNEL_ALLOWED_PHASES.has(state.phase) &&
    state.listener !== undefined &&
    state.listener.owner === 'electron-main' &&
    state.tunnel !== undefined
  )
}

/** Adapter snapshot compatible with LoopbackListener's ListenerGenerationGate. */
export function channelGateSnapshot(
  state: RuntimeConnection,
  masterOwnershipVerified = true,
): { generation: number; allowed: boolean } {
  return { generation: state.generation, allowed: canOpenChannel(state, masterOwnershipVerified) }
}

/* -------------------------------------------------------------------------- */
/* Initial state factory                                                      */
/* -------------------------------------------------------------------------- */

export function createInitialConnectionState(profile: ConnectionProfileV1): RuntimeConnection
export function createInitialConnectionState(input: {
  connectionId: string
  profileRevision: number
  localOrigin: string
}): RuntimeConnection
export function createInitialConnectionState(
  input: ConnectionProfileV1 | { connectionId: string; profileRevision: number; localOrigin: string },
): RuntimeConnection {
  const fromProfile = 'local' in input
  const connectionId = input.connectionId
  const profileRevision = input.profileRevision
  const localOrigin = fromProfile
    ? deriveLocalOrigin((input as ConnectionProfileV1).local)
    : (input as { localOrigin: string }).localOrigin

  if (!isCanonicalUuid(connectionId)) throw new Error('initial_connection_id_invalid')
  if (typeof profileRevision !== 'number' || !Number.isSafeInteger(profileRevision) || profileRevision < 1) {
    throw new Error('initial_profile_revision_invalid')
  }
  if (!isCanonicalLocalOrigin(localOrigin)) throw new Error('initial_local_origin_invalid')

  return {
    connectionId,
    profileRevision,
    generation: 0,
    attemptId: '',
    desiredState: 'disconnected',
    phase: 'disconnected',
    localOrigin,
    viewState: 'none',
    retryCount: 0,
  }
}

export const createInitialRuntimeConnection = createInitialConnectionState

/* -------------------------------------------------------------------------- */
/* Internal pure helpers                                                      */
/* -------------------------------------------------------------------------- */

const EPOCH_ISO = '1970-01-01T00:00:00.000Z'

function validIsoOrEpoch(value: string | undefined): string {
  return value !== undefined && isValidIsoDateTime(value) ? value : EPOCH_ISO
}

function isNonNegativeControlFree(value: string, maxLen: number): boolean {
  return value.length <= maxLen && !/[\p{Cc}\u2028\u2029]/u.test(value)
}

function staleLogEffect(state: RuntimeConnection, errorCode: SafeErrorCode = 'stale_event_ignored'): ConnectionEffect {
  return {
    type: 'log',
    level: 'debug',
    event: 'stale_event_ignored',
    connectionId: state.connectionId,
    generation: state.generation,
    profileRevision: state.profileRevision,
    errorCode,
  }
}

function withTransition(prev: RuntimeConnection, next: RuntimeConnection, effects: ConnectionEffect[]): ConnectionTransition {
  if (prev.phase !== next.phase) {
    const logEffect: ConnectionEffect = {
      type: 'log',
      level: 'info',
      event: 'connection_phase_changed',
      connectionId: next.connectionId,
      generation: next.generation,
      profileRevision: next.profileRevision,
      fromPhase: prev.phase,
      toPhase: next.phase,
      ...(next.lastError !== undefined ? { errorCode: next.lastError.code } : {}),
    }
    return { state: next, effects: [...effects, logEffect] }
  }
  return { state: next, effects }
}

/**
 * Canonical teardown order (docs/34 §5.1.1 line 449, §6.4):
 * 1. partition network gate -> all deny
 * 2. reject new channels & destroy active sockets / -W (old attempt label)
 * 3. destroy remote WebContents (removeChildView + destroy)
 * 4. stop Master (old attempt label)
 * 5. cancel probe / Askpass / timers (old generation)
 * 6. optionally close fixed listener LAST (never on auto-reconnect)
 */
function buildTeardownEffects(prev: RuntimeConnection, closeListener: boolean, requestingGeneration?: number): ConnectionEffect[] {
  const effects: ConnectionEffect[] = [
    { type: 'close_network_gate', connectionId: prev.connectionId, generation: prev.generation },
    { type: 'close_channels', connectionId: prev.connectionId, generation: prev.generation, attemptId: prev.attemptId },
  ]
  const destroyEffect: ConnectionEffect =
    prev.webContentsId !== undefined
      ? {
          type: 'destroy_web_view',
          connectionId: prev.connectionId,
          generation: prev.generation,
          webContentsId: prev.webContentsId,
        }
      : { type: 'destroy_web_view', connectionId: prev.connectionId, generation: prev.generation }
  effects.push(destroyEffect)
  effects.push({
    type: 'stop_master',
    connectionId: prev.connectionId,
    generation: prev.generation,
    attemptId: prev.attemptId,
  })
  effects.push({ type: 'cancel_pending', connectionId: prev.connectionId, generation: prev.generation })
  if (closeListener) {
    effects.push({
      type: 'close_listener',
      connectionId: prev.connectionId,
      // Generation of the runtime operation requesting close: service reports it back on
      // completion (`listener_closed` / `cleanup_completed`) so disconnect -> disconnected settles.
      generation: requestingGeneration ?? prev.generation + 1,
      previousGeneration: prev.generation,
      localOrigin: prev.localOrigin,
    })
  }
  return effects
}

function bindListenerEffect(
  connectionId: string,
  generation: number,
  profileRevision: number,
  localOrigin: string,
): ConnectionEffect {
  return {
    type: 'bind_listener',
    connectionId,
    generation,
    profileRevision,
    host: '127.0.0.1',
    port: localOriginPort(localOrigin),
    localOrigin,
  }
}

function startMasterEffect(
  connectionId: string,
  generation: number,
  profileRevision: number,
  attemptId: string,
  localOrigin: string,
): ConnectionEffect {
  return { type: 'start_master', connectionId, generation, profileRevision, attemptId, localOrigin }
}

function probeWebEffect(
  connectionId: string,
  generation: number,
  profileRevision: number,
  attemptId: string,
  localOrigin: string,
): ConnectionEffect {
  return {
    type: 'probe_web',
    connectionId,
    generation,
    profileRevision,
    attemptId,
    localOrigin,
    url: `${localOrigin}/`,
  }
}

function createWebViewEffect(
  connectionId: string,
  generation: number,
  profileRevision: number,
  localOrigin: string,
): ConnectionEffect {
  return {
    type: 'create_web_view',
    connectionId,
    generation,
    profileRevision,
    partitionKey: derivePartitionKey(connectionId),
    localOrigin,
    url: `${localOrigin}/`,
  }
}

function enterDisconnecting(prev: RuntimeConnection): ConnectionTransition {
  if (prev.phase === 'disconnected' || prev.phase === 'disconnecting') {
    return { state: prev, effects: [] }
  }
  const next: RuntimeConnection = {
    ...prev,
    phase: 'disconnecting',
    desiredState: 'disconnected',
    generation: prev.generation + 1,
    viewState: 'none',
  }
  delete next.tunnel
  delete next.webContentsId
  delete next.hibernatedAt
  delete next.nextRetryAt
  delete next.lastError
  // `listener` stays in state until close actually completes (`cleanup_completed`).
  return withTransition(prev, next, buildTeardownEffects(prev, true, next.generation))
}

function enterTerminalError(prev: RuntimeConnection, error: SafeConnectionError): ConnectionTransition {
  const next: RuntimeConnection = {
    ...prev,
    phase: 'error',
    generation: prev.generation + 1,
    desiredState: 'disconnected',
    lastError: error,
    viewState: 'none',
  }
  delete next.listener
  delete next.tunnel
  delete next.webContentsId
  delete next.hibernatedAt
  delete next.nextRetryAt
  return withTransition(prev, next, buildTeardownEffects(prev, true, next.generation))
}

function enterListenerLost(prev: RuntimeConnection): ConnectionTransition {
  return enterTerminalError(prev, createSafeConnectionError('listener_lost'))
}

function startAttemptPipelineAfterCleanup(
  prev: RuntimeConnection,
  nextGeneration: number,
  attemptId: string,
  localOrigin: string,
  resetRetryCount: boolean,
  profileRevision = prev.profileRevision,
): ConnectionTransition {
  const keepListener = prev.listener !== undefined && prev.localOrigin === localOrigin
  const next: RuntimeConnection = {
    connectionId: prev.connectionId,
    profileRevision,
    generation: nextGeneration,
    attemptId,
    desiredState: 'connected',
    phase: keepListener ? 'ssh_connecting' : 'listener_starting',
    localOrigin,
    viewState: prev.viewState === 'hibernated' ? 'hibernated' : 'none',
    retryCount: resetRetryCount ? 0 : prev.retryCount,
  }
  if (next.viewState === 'hibernated' && prev.hibernatedAt !== undefined) next.hibernatedAt = prev.hibernatedAt
  if (keepListener && prev.listener) next.listener = { ...prev.listener }
  if (!resetRetryCount && prev.lastError !== undefined) next.lastError = { ...prev.lastError }

  const effects: ConnectionEffect[] = []
  if (prev.phase !== 'disconnected' || prev.listener !== undefined) {
    effects.push(...buildTeardownEffects(prev, !keepListener && prev.listener !== undefined))
  }
  if (keepListener) {
    effects.push(startMasterEffect(prev.connectionId, nextGeneration, profileRevision, attemptId, localOrigin))
  } else {
    effects.push(bindListenerEffect(prev.connectionId, nextGeneration, profileRevision, localOrigin))
  }
  return withTransition(prev, next, effects)
}

function planMasterFailure(
  prev: RuntimeConnection,
  error: SafeConnectionError,
  policy: ReconnectPolicyConfig,
  at: string | undefined,
  random: number | undefined,
): ConnectionTransition {
  const canAutoRetry =
    prev.desiredState === 'connected' &&
    policy.enabled &&
    error.retryable !== false &&
    isAutoRetryableError(error.code) &&
    prev.retryCount < policy.maxAttempts

  if (!canAutoRetry) {
    return enterTerminalError(prev, error)
  }

  const nextRetryCount = prev.retryCount + 1
  const delayMs = computeReconnectDelayMs(
    nextRetryCount,
    { baseDelayMs: policy.baseDelayMs, maxDelayMs: policy.maxDelayMs, jitterRatio: policy.jitterRatio },
    random,
  )
  const baseMs = at !== undefined && isValidIsoDateTime(at) ? Date.parse(at) : 0
  const nextRetryAt = new Date(baseMs + delayMs).toISOString()

  const next: RuntimeConnection = {
    ...prev,
    phase: 'reconnecting',
    generation: prev.generation + 1,
    desiredState: 'connected',
    retryCount: nextRetryCount,
    nextRetryAt,
    lastError: error,
    viewState: prev.viewState === 'hibernated' ? 'hibernated' : 'none',
  }
  delete next.tunnel
  delete next.webContentsId
  if (next.viewState !== 'hibernated') delete next.hibernatedAt

  const effects = buildTeardownEffects(prev, false)
  effects.push({
    type: 'schedule_reconnect',
    connectionId: prev.connectionId,
    generation: next.generation,
    profileRevision: next.profileRevision,
    retryCount: nextRetryCount,
    delayMs,
    nextRetryAt,
  })
  return withTransition(prev, next, effects)
}

function enterHostKeyConfirmation(
  prev: RuntimeConnection,
  meta: { host?: string; port?: number; keyType?: string; fingerprint?: string; discoveryId?: string },
): ConnectionTransition {
  const nextGeneration = prev.generation + 1
  const next: RuntimeConnection = {
    ...prev,
    phase: 'host_key_confirmation',
    generation: nextGeneration,
    desiredState: 'connected',
    viewState: prev.viewState === 'hibernated' ? 'hibernated' : 'none',
  }
  delete next.tunnel
  delete next.webContentsId
  if (next.viewState !== 'hibernated') delete next.hibernatedAt
  delete next.nextRetryAt
  delete next.lastError

  const prompt: ConnectionEffect = {
    type: 'host_key_prompt',
    connectionId: prev.connectionId,
    generation: nextGeneration,
    profileRevision: prev.profileRevision,
    attemptId: next.attemptId,
    ...(meta.host !== undefined && meta.host.length <= 255 && isNonNegativeControlFree(meta.host, 255)
      ? { host: meta.host }
      : {}),
    ...(meta.port !== undefined && Number.isInteger(meta.port) && meta.port >= 1 && meta.port <= 65535
      ? { port: meta.port }
      : {}),
    ...(meta.keyType !== undefined && isNonNegativeControlFree(meta.keyType, 64) ? { keyType: meta.keyType } : {}),
    ...(meta.fingerprint !== undefined && isNonNegativeControlFree(meta.fingerprint, 128)
      ? { fingerprint: meta.fingerprint }
      : {}),
    ...(meta.discoveryId !== undefined && isNonNegativeControlFree(meta.discoveryId, 128)
      ? { discoveryId: meta.discoveryId }
      : {}),
  }

  return withTransition(prev, next, [...buildTeardownEffects(prev, false), prompt])
}

function safePromptId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && isNonNegativeControlFree(value, 128) ? value : null
}

function isGuardedEvent(event: ConnectionMachineEvent): event is GuardedConnectionEvent {
  return typeof (event as { generation?: unknown }).generation === 'number'
}

const ACTIVE_CONNECT_PHASES: ReadonlySet<ConnectionPhase> = new Set<ConnectionPhase>([
  'validating',
  'listener_starting',
  'ssh_connecting',
  'host_key_confirmation',
  'web_checking',
  'ready',
  'degraded',
  'reconnecting',
])

/* -------------------------------------------------------------------------- */
/* Reducer                                                                    */
/* -------------------------------------------------------------------------- */

export function reduceConnection(
  state: RuntimeConnection,
  event: ConnectionMachineEvent,
  options?: ConnectionMachineOptions,
): ConnectionTransition {
  if (!state || !event || typeof event.type !== 'string') return { state, effects: [] }
  if (event.connectionId !== state.connectionId) return { state, effects: [] }

  const policy = resolveReconnectPolicy(options)

  // 1. External user / store intents (not guarded by old generation).
  switch (event.type) {
    case 'connect': {
      const targetRevision = event.profileRevision ?? state.profileRevision
      if (targetRevision < state.profileRevision) {
        return { state, effects: [staleLogEffect(state)] }
      }
      const sameRevision = targetRevision === state.profileRevision
      if (
        sameRevision &&
        (ACTIVE_CONNECT_PHASES.has(state.phase) || state.phase === 'disconnecting')
      ) {
        // §7.4 idempotent connect: already connecting/connected with same profileRevision -> no-op.
        return { state, effects: [] }
      }

      const targetOrigin = event.localOrigin ?? state.localOrigin
      if (!isCanonicalLocalOrigin(targetOrigin) || !isValidRevisionNumber(targetRevision)) {
        const next: RuntimeConnection = {
          ...state,
          phase: 'error',
          profileRevision: isValidRevisionNumber(targetRevision) ? Math.max(state.profileRevision, targetRevision) : state.profileRevision,
          generation: state.generation + 1,
          desiredState: 'disconnected',
          lastError: createSafeConnectionError('profile_invalid'),
          viewState: 'none',
        }
        delete next.listener
        delete next.tunnel
        delete next.webContentsId
        delete next.hibernatedAt
        delete next.nextRetryAt
        return withTransition(state, next, buildTeardownEffects(state, true, next.generation))
      }

      const keepListener = state.listener !== undefined && state.localOrigin === targetOrigin
      const nextGeneration = state.generation + 1
      const next: RuntimeConnection = {
        connectionId: state.connectionId,
        profileRevision: targetRevision,
        generation: nextGeneration,
        attemptId: event.attemptId.length > 0 ? event.attemptId : state.attemptId,
        desiredState: 'connected',
        phase: 'validating',
        localOrigin: targetOrigin,
        viewState: 'none',
        retryCount: 0,
      }
      if (keepListener && state.listener) next.listener = { ...state.listener }

      const effects: ConnectionEffect[] = []
      if (state.phase !== 'disconnected' || state.listener !== undefined) {
        effects.push(...buildTeardownEffects(state, !keepListener && state.listener !== undefined))
      }
      effects.push({
        type: 'validate_profile',
        connectionId: state.connectionId,
        generation: nextGeneration,
        profileRevision: targetRevision,
      })
      return withTransition(state, next, effects)
    }

    case 'disconnect':
    case 'cancel':
      return enterDisconnecting(state)

    case 'hibernate_view': {
      if (state.phase !== 'ready' && state.phase !== 'degraded') return { state, effects: [] }
      if (state.viewState === 'hibernated') return { state, effects: [] }
      const next: RuntimeConnection = {
        ...state,
        viewState: 'hibernated',
      }
      delete next.webContentsId
      if (event.at !== undefined && isValidIsoDateTime(event.at)) next.hibernatedAt = event.at
      else delete next.hibernatedAt
      // Pure view teardown: never close the network gate, channels, listener, or Master.
      if (state.webContentsId === undefined && state.viewState !== 'creating') {
        return withTransition(state, next, [])
      }
      const effects: ConnectionEffect[] = [
        {
          type: 'hibernate_web_view',
          connectionId: state.connectionId,
          generation: state.generation,
          profileRevision: state.profileRevision,
          ...(state.webContentsId !== undefined ? { webContentsId: state.webContentsId } : {}),
        },
      ]
      return withTransition(state, next, effects)
    }

    case 'wake_view': {
      if (state.viewState !== 'hibernated' && state.viewState !== 'none') return { state, effects: [] }
      if (state.phase !== 'ready' && state.phase !== 'degraded') return { state, effects: [] }
      if (!canOpenChannel(state)) return { state, effects: [] }
      // Re-verify the DSH entry on the same listener/generation before creating the replacement view.
      // Keeps generation unchanged so current Master callbacks remain valid.
      const next: RuntimeConnection = {
        ...state,
        phase: 'web_checking',
        viewState: 'creating',
      }
      delete next.webContentsId
      delete next.hibernatedAt
      return withTransition(state, next, [
        { type: 'open_network_gate', connectionId: state.connectionId, generation: state.generation },
        probeWebEffect(state.connectionId, state.generation, state.profileRevision, state.attemptId, state.localOrigin),
      ])
    }

    case 'retry_now':
    case 'reconnect_now': {
      if (state.phase === 'disconnecting') return { state, effects: [] }
      if (!isCanonicalLocalOrigin(state.localOrigin)) {
        return enterTerminalError(state, createSafeConnectionError('profile_invalid'))
      }
      const attemptId = typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId
      if (state.phase === 'disconnected' && state.listener === undefined) {
        const nextGeneration = state.generation + 1
        const next: RuntimeConnection = {
          ...state,
          generation: nextGeneration,
          attemptId,
          desiredState: 'connected',
          phase: 'validating',
          viewState: 'none',
          retryCount: 0,
        }
        delete next.tunnel
        delete next.webContentsId
        delete next.hibernatedAt
        delete next.nextRetryAt
        delete next.lastError
        return withTransition(state, next, [
          {
            type: 'validate_profile',
            connectionId: state.connectionId,
            generation: nextGeneration,
            profileRevision: state.profileRevision,
          },
        ])
      }
      return startAttemptPipelineAfterCleanup(state, state.generation + 1, attemptId, state.localOrigin, true)
    }

    case 'profile_updated': {
      if (!Number.isSafeInteger(event.profileRevision) || event.profileRevision < 1) {
        return { state, effects: [] }
      }
      if (event.profileRevision < state.profileRevision) {
        return { state, effects: [staleLogEffect(state)] }
      }
      if (event.profileRevision === state.profileRevision) {
        return { state, effects: [] }
      }
      const targetOrigin = event.localOrigin ?? state.localOrigin
      if (!isCanonicalLocalOrigin(targetOrigin)) {
        return enterTerminalError(state, createSafeConnectionError('profile_invalid'))
      }
      const nextDesired: DesiredState =
        event.desiredState ?? (state.desiredState === 'connected' && state.phase !== 'error' ? 'connected' : 'disconnected')
      const attemptId =
        typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId

      if (nextDesired === 'disconnected') {
        const disconnectedNext: RuntimeConnection = {
          ...state,
          phase: 'disconnecting',
          desiredState: 'disconnected',
          profileRevision: event.profileRevision,
          localOrigin: targetOrigin,
          generation: state.generation + 1,
        }
        delete disconnectedNext.tunnel
        delete disconnectedNext.webContentsId
        disconnectedNext.viewState = 'none'
        delete disconnectedNext.hibernatedAt
        delete disconnectedNext.nextRetryAt
        delete disconnectedNext.lastError
        // If localOrigin changed, close old listener via prev.localOrigin in teardown (uses prev.localOrigin).
        return withTransition(state, disconnectedNext, buildTeardownEffects(state, true, disconnectedNext.generation))
      }

      return startAttemptPipelineAfterCleanup(
        state,
        state.generation + 1,
        attemptId,
        targetOrigin,
        true,
        event.profileRevision,
      )
    }

    default:
      break
  }

  // 2. Async resource events MUST pass the three-part guard; attemptId is NOT part of it (§6.2).
  if (!isGuardedEvent(event)) {
    return { state, effects: [] }
  }
  if (event.generation !== state.generation || event.profileRevision !== state.profileRevision) {
    const extra: ConnectionEffect[] = []
    if ((event.type === 'web_view_attached' || event.type === 'web_view_created') && Number.isInteger(event.webContentsId) && event.webContentsId >= 1) {
      // Late create result from an old generation: destroy only that exact WebContents handle.
      extra.push({
        type: 'destroy_web_view',
        connectionId: event.connectionId,
        generation: event.generation,
        webContentsId: event.webContentsId,
      })
    } else if (event.type === 'auth_prompt_required' || event.type === 'auth_prompt_response') {
      extra.push({
        type: 'reject_auth_prompt',
        connectionId: state.connectionId,
        generation: event.generation,
        profileRevision: event.profileRevision,
        promptId: safePromptId(event.promptId) ?? '',
        reason: 'stale_generation',
      })
    }
    return { state, effects: [...extra, staleLogEffect(state)] }
  }

  switch (event.type) {
    case 'validation_succeeded': {
      if (state.phase !== 'validating') return { state, effects: [] }
      if (state.listener !== undefined) {
        const next: RuntimeConnection = { ...state, phase: 'ssh_connecting' }
        return withTransition(state, next, [
          startMasterEffect(state.connectionId, state.generation, state.profileRevision, state.attemptId, state.localOrigin),
        ])
      }
      const next: RuntimeConnection = { ...state, phase: 'listener_starting' }
      return withTransition(state, next, [
        bindListenerEffect(state.connectionId, state.generation, state.profileRevision, state.localOrigin),
      ])
    }

    case 'validation_failed': {
      if (state.phase !== 'validating') return { state, effects: [] }
      const error = event.error ?? createSafeConnectionError('profile_invalid')
      return enterTerminalError(state, error)
    }

    case 'listener_bound': {
      if (state.phase !== 'listener_starting') return { state, effects: [] }
      const proofMismatch =
        (event.owner !== undefined && event.owner !== 'electron-main') ||
        (event.localOrigin !== undefined && event.localOrigin !== state.localOrigin) ||
        !isCanonicalLocalOrigin(state.localOrigin)
      if (proofMismatch) {
        // Wrong port/owner proof: never continue to SSH; close foreign/partial listener safely.
        return enterTerminalError(state, createSafeConnectionError('listener_lost'))
      }
      const next: RuntimeConnection = {
        ...state,
        phase: 'ssh_connecting',
        listener: { owner: 'electron-main', activeChannels: 0 },
        viewState: state.viewState === 'hibernated' ? 'hibernated' : 'none',
      }
      delete next.tunnel
      delete next.webContentsId
      if (next.viewState !== 'hibernated') delete next.hibernatedAt
      return withTransition(state, next, [
        startMasterEffect(state.connectionId, state.generation, state.profileRevision, state.attemptId, state.localOrigin),
      ])
    }

    case 'listener_bind_failed': {
      if (state.phase !== 'listener_starting') return { state, effects: [] }
      const code = event.error?.code === 'listener_lost' ? 'listener_lost' : 'local_port_unavailable'
      const base = event.error?.code === code ? event.error : createSafeConnectionError(code)
      return enterTerminalError(state, { ...base, code, retryable: false })
    }

    case 'listener_lost': {
      if (state.phase === 'disconnected' || state.phase === 'disconnecting' || state.phase === 'error') {
        return { state, effects: [] }
      }
      return enterListenerLost(state)
    }

    case 'master_ready':
    case 'ssh_ready': {
      if (state.phase !== 'ssh_connecting') return { state, effects: [] }
      const pidOk = Number.isInteger(event.masterPid) && event.masterPid >= 1
      const pathOk =
        typeof event.controlPath === 'string' &&
        event.controlPath.startsWith('/') &&
        isNonNegativeControlFree(event.controlPath, 1024)
      if (!pidOk || !pathOk) {
        return planMasterFailure(state, createSafeConnectionError('tunnel_start_failed'), policy, event.at, undefined)
      }
      if (state.listener === undefined) {
        return enterListenerLost(state)
      }
      const startedAt =
        event.startedAt !== undefined && isValidIsoDateTime(event.startedAt)
          ? event.startedAt
          : validIsoOrEpoch(event.at)
      const next: RuntimeConnection = {
        ...state,
        phase: 'web_checking',
        tunnel: { masterPid: event.masterPid, controlPath: event.controlPath, startedAt },
        viewState: state.viewState === 'hibernated' ? 'hibernated' : 'none',
      }
      delete next.nextRetryAt
      if (next.viewState !== 'hibernated') delete next.hibernatedAt
      // Open partition gate for current generation BEFORE probe so probe -W channels are allowed.
      return withTransition(state, next, [
        { type: 'open_network_gate', connectionId: state.connectionId, generation: state.generation },
        probeWebEffect(
          state.connectionId,
          state.generation,
          state.profileRevision,
          state.attemptId,
          state.localOrigin,
        ),
      ])
    }

    case 'ssh_connect_failed':
    case 'attempt_failed': {
      if (state.phase !== 'ssh_connecting') return { state, effects: [] }
      const error =
        event.error ??
        classifySshFailure({
          ...(event.stderr !== undefined ? { stderr: event.stderr } : {}),
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
          ...(event.timedOut !== undefined ? { timedOut: event.timedOut } : {}),
          masterEstablished: false,
        })
      if (error.code === 'host_key_unknown' && state.listener !== undefined) {
        return enterHostKeyConfirmation(state, {})
      }
      return planMasterFailure(state, error, policy, event.at, event.random)
    }

    case 'host_key_required': {
      if (state.phase !== 'ssh_connecting' || state.listener === undefined) return { state, effects: [] }
      return enterHostKeyConfirmation(state, {
        ...(event.host !== undefined ? { host: event.host } : {}),
        ...(event.port !== undefined ? { port: event.port } : {}),
        ...(event.keyType !== undefined ? { keyType: event.keyType } : {}),
        ...(event.fingerprint !== undefined ? { fingerprint: event.fingerprint } : {}),
        ...(event.discoveryId !== undefined ? { discoveryId: event.discoveryId } : {}),
      })
    }

    case 'host_key_response': {
      if (state.phase !== 'host_key_confirmation') {
        return {
          state,
          effects: [
            {
              type: 'log',
              level: 'warn',
              event: 'host_key_prompt_ignored',
              connectionId: state.connectionId,
              generation: state.generation,
              profileRevision: state.profileRevision,
            },
          ],
        }
      }
      if (event.decision === 'cancel') {
        return enterDisconnecting(state)
      }
      const attemptId =
        typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId
      return startAttemptPipelineAfterCleanup(
        state,
        state.generation + 1,
        attemptId,
        state.localOrigin,
        true,
      )
    }

    case 'auth_prompt_required': {
      const promptId = safePromptId(event.promptId)
      if (state.phase !== 'ssh_connecting' || promptId === null) {
        return {
          state,
          effects: [
            {
              type: 'reject_auth_prompt',
              connectionId: state.connectionId,
              generation: state.generation,
              profileRevision: state.profileRevision,
              promptId: promptId ?? '',
              reason: promptId === null ? 'invalid_prompt' : 'inactive_phase',
            },
          ],
        }
      }
      return {
        state,
        effects: [
          {
            type: 'present_auth_prompt',
            connectionId: state.connectionId,
            generation: state.generation,
            profileRevision: state.profileRevision,
            attemptId: state.attemptId,
            promptId,
            ...(event.kind !== undefined ? { kind: event.kind } : {}),
          },
        ],
      }
    }

    case 'auth_prompt_response': {
      const promptId = safePromptId(event.promptId)
      if (state.phase !== 'ssh_connecting' || promptId === null) {
        return {
          state,
          effects: [
            {
              type: 'reject_auth_prompt',
              connectionId: state.connectionId,
              generation: state.generation,
              profileRevision: state.profileRevision,
              promptId: promptId ?? '',
              reason: promptId === null ? 'invalid_prompt' : 'inactive_phase',
            },
          ],
        }
      }
      if (event.outcome === 'secret_provided') {
        // Secret stays solely in Main's bridge handling; never stored in machine state.
        return { state, effects: [] }
      }
      if (event.outcome === 'cancelled') {
        return planMasterFailure(state, createSafeConnectionError('ssh_auth_cancelled'), policy, event.at, undefined)
      }
      return planMasterFailure(state, createSafeConnectionError('credential_unavailable'), policy, event.at, undefined)
    }

    case 'web_check_succeeded':
    case 'probe_succeeded': {
      if (state.phase !== 'web_checking') return { state, effects: [] }
      if (state.listener === undefined) return enterListenerLost(state)
      if (state.tunnel === undefined) {
        return planMasterFailure(state, createSafeConnectionError('tunnel_lost'), policy, event.at, undefined)
      }
      const hibernated = state.viewState === 'hibernated'
      const hasProvidedView = !hibernated && event.webContentsId !== undefined && Number.isInteger(event.webContentsId) && event.webContentsId >= 1
      const next: RuntimeConnection = {
        ...state,
        phase: 'ready',
        viewState: hibernated ? 'hibernated' : hasProvidedView ? 'active' : 'creating',
        retryCount: 0,
      }
      delete next.lastError
      delete next.nextRetryAt
      if (hasProvidedView && event.webContentsId !== undefined) next.webContentsId = event.webContentsId
      else delete next.webContentsId
      if (hibernated) {
        if (next.hibernatedAt === undefined) delete next.hibernatedAt
      } else {
        delete next.hibernatedAt
      }

      const effects: ConnectionEffect[] = [
        { type: 'open_network_gate', connectionId: state.connectionId, generation: state.generation },
      ]
      if (hibernated) {
        // Link recovered while page remains intentionally hibernated: never auto-recreate the view.
        if (event.webContentsId !== undefined && Number.isInteger(event.webContentsId) && event.webContentsId >= 1) {
          effects.push({
            type: 'destroy_web_view',
            connectionId: state.connectionId,
            generation: state.generation,
            webContentsId: event.webContentsId,
          })
        }
      } else if (!hasProvidedView) {
        effects.push(
          createWebViewEffect(state.connectionId, state.generation, state.profileRevision, state.localOrigin),
        )
      }
      return withTransition(state, next, effects)
    }

    case 'web_check_failed':
    case 'probe_failed': {
      if (state.phase !== 'web_checking' && state.phase !== 'ready') return { state, effects: [] }
      const classified =
        event.error ??
        (event.outcome !== undefined
          ? (classifyWebProbeOutcome(event.outcome) ?? createSafeConnectionError('web_unreachable'))
          : createSafeConnectionError('web_unreachable'))

      if (classified.code === 'listener_lost') return enterListenerLost(state)
      if (classified.code === 'tunnel_lost') {
        return planMasterFailure(state, classified, policy, event.at, event.random)
      }

      // Content identity/version mismatch must never enter ready or loop probes (§6.5, §6.6).
      if (
        classified.code === 'web_identity_mismatch' ||
        classified.code === 'web_incompatible' ||
        classified.code === 'profile_invalid' ||
        classified.code === 'ssh_option_unsupported'
      ) {
        return enterTerminalError(state, { ...classified, retryable: false })
      }

      // Listener + Master still valid: enter degraded, keep page & Master, open gate for degraded
      // so page self-reconnect works; never auto-refresh or restart Master (§5.1.1, §6.5, §11.4).
      const next: RuntimeConnection = {
        ...state,
        phase: 'degraded',
        desiredState: 'connected',
        lastError: { ...classified, retryable: false },
      }
      delete next.nextRetryAt
      if (next.viewState !== 'hibernated') {
        next.viewState = next.webContentsId === undefined ? 'none' : 'active'
        delete next.hibernatedAt
      }
      return withTransition(state, next, [
        { type: 'open_network_gate', connectionId: state.connectionId, generation: state.generation },
      ])
    }

    case 'web_view_attached':
    case 'web_view_created': {
      if (!Number.isInteger(event.webContentsId) || event.webContentsId < 1) return { state, effects: [] }
      if (state.webContentsId === event.webContentsId) return { state, effects: [] }
      if (
        (state.phase !== 'ready' && state.phase !== 'degraded' && state.phase !== 'web_checking') ||
        state.viewState !== 'creating'
      ) {
        // Unsolicited or late attachment while no creation is expected: destroy only this handle.
        return {
          state,
          effects: [
            {
              type: 'destroy_web_view',
              connectionId: state.connectionId,
              generation: state.generation,
              webContentsId: event.webContentsId,
            },
            staleLogEffect(state),
          ],
        }
      }
      return withTransition(state, { ...state, viewState: 'active', webContentsId: event.webContentsId }, [])
    }

    case 'web_view_crashed':
    case 'web_contents_crashed': {
      if (state.phase !== 'ready' && state.phase !== 'degraded' && state.phase !== 'web_checking') {
        return { state, effects: [] }
      }
      if (state.viewState === 'hibernated') {
        return { state, effects: [staleLogEffect(state)] }
      }
      if (
        event.webContentsId !== undefined &&
        (state.webContentsId === undefined || event.webContentsId !== state.webContentsId)
      ) {
        // Crash belongs to an old/in-flight/replaced view: never touch current page, tunnel or Master.
        return { state, effects: [staleLogEffect(state)] }
      }
      if (state.listener === undefined) return enterListenerLost(state)
      if (state.tunnel === undefined) {
        return planMasterFailure(state, createSafeConnectionError('tunnel_lost'), policy, event.at, undefined)
      }
      // §6.5: only rebuild page; keep listener, Master AND generation (Master callbacks stay bound).
      // Re-verify via web_checking before creating a new view.
      const next: RuntimeConnection = {
        ...state,
        phase: 'web_checking',
        viewState: 'none',
        lastError: createSafeConnectionError('web_contents_crashed'),
      }
      delete next.webContentsId
      delete next.hibernatedAt
      const effects: ConnectionEffect[] = [
        state.webContentsId !== undefined
          ? {
              type: 'destroy_web_view',
              connectionId: state.connectionId,
              generation: state.generation,
              webContentsId: state.webContentsId,
            }
          : { type: 'destroy_web_view', connectionId: state.connectionId, generation: state.generation },
        { type: 'open_network_gate', connectionId: state.connectionId, generation: state.generation },
        probeWebEffect(
          state.connectionId,
          state.generation,
          state.profileRevision,
          state.attemptId,
          state.localOrigin,
        ),
      ]
      return withTransition(state, next, effects)
    }

    case 'master_exited':
    case 'ssh_exit': {
      if (
        state.phase !== 'ssh_connecting' &&
        state.phase !== 'web_checking' &&
        state.phase !== 'ready' &&
        state.phase !== 'degraded'
      ) {
        return { state, effects: [] }
      }
      if (state.desiredState !== 'connected') return { state, effects: [] }

      const error =
        event.error ??
        classifySshFailure({
          ...(event.stderr !== undefined ? { stderr: event.stderr } : {}),
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.signal !== undefined ? { signal: event.signal } : {}),
          ...(event.timedOut !== undefined ? { timedOut: event.timedOut } : {}),
          masterEstablished: state.phase !== 'ssh_connecting',
        })
      if (state.phase === 'ssh_connecting' && error.code === 'host_key_unknown' && state.listener !== undefined) {
        return enterHostKeyConfirmation(state, {})
      }
      return planMasterFailure(state, error, policy, event.at, event.random)
    }

    case 'reconnect_timer_fired':
    case 'reconnect_timer':
    case 'retry_timer': {
      if (state.phase !== 'reconnecting' || state.desiredState !== 'connected') return { state, effects: [] }
      if (!isCanonicalLocalOrigin(state.localOrigin)) {
        return enterTerminalError(state, createSafeConnectionError('profile_invalid'))
      }
      const attemptId =
        typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId
      const nextGeneration = state.generation + 1
      const keepListener = state.listener !== undefined
      const next: RuntimeConnection = {
        ...state,
        generation: nextGeneration,
        attemptId,
        phase: keepListener ? 'ssh_connecting' : 'listener_starting',
        desiredState: 'connected',
        viewState: state.viewState === 'hibernated' ? 'hibernated' : 'none',
      }
      delete next.nextRetryAt
      delete next.tunnel
      delete next.webContentsId
      if (next.viewState === 'hibernated') {
        if (state.hibernatedAt !== undefined) next.hibernatedAt = state.hibernatedAt
      } else {
        delete next.hibernatedAt
      }

      const effects: ConnectionEffect[] = [
        { type: 'close_network_gate', connectionId: state.connectionId, generation: nextGeneration },
      ]
      if (keepListener) {
        effects.push(
          startMasterEffect(state.connectionId, nextGeneration, state.profileRevision, attemptId, state.localOrigin),
        )
      } else {
        effects.push(bindListenerEffect(state.connectionId, nextGeneration, state.profileRevision, state.localOrigin))
      }
      return withTransition(state, next, effects)
    }

    case 'power_resume': {
      // §6.6: never keep old `ready` after resume; invalidate and re-check on the same listener.
      if (state.desiredState !== 'connected') return { state, effects: [] }
      if (state.phase === 'disconnected' || state.phase === 'disconnecting' || state.phase === 'error') {
        return { state, effects: [] }
      }
      if (!isCanonicalLocalOrigin(state.localOrigin)) {
        return enterTerminalError(state, createSafeConnectionError('profile_invalid'))
      }
      const attemptId =
        typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId
      return startAttemptPipelineAfterCleanup(
        state,
        state.generation + 1,
        attemptId,
        state.localOrigin,
        true,
      )
    }

    case 'network_online':
    case 'network_changed': {
      // §6.6: network recovery is only a hint, never health proof. Never fabricates `ready`.
      if (state.phase !== 'reconnecting' || state.desiredState !== 'connected') return { state, effects: [] }
      if (!isCanonicalLocalOrigin(state.localOrigin)) return { state, effects: [] }
      const attemptId =
        typeof event.attemptId === 'string' && event.attemptId.length > 0 ? event.attemptId : state.attemptId
      const nextGeneration = state.generation + 1
      const next: RuntimeConnection = {
        ...state,
        generation: nextGeneration,
        attemptId,
        phase: state.listener !== undefined ? 'ssh_connecting' : 'listener_starting',
      }
      delete next.nextRetryAt
      const effects: ConnectionEffect[] = [
        { type: 'close_network_gate', connectionId: state.connectionId, generation: nextGeneration },
      ]
      if (state.listener !== undefined) {
        effects.push(
          startMasterEffect(state.connectionId, nextGeneration, state.profileRevision, attemptId, state.localOrigin),
        )
      } else {
        effects.push(bindListenerEffect(state.connectionId, nextGeneration, state.profileRevision, state.localOrigin))
      }
      return withTransition(state, next, effects)
    }

    case 'cleanup_completed':
    case 'disconnect_completed':
    case 'listener_closed': {
      if (state.phase !== 'disconnecting') return { state, effects: [] }
      const next: RuntimeConnection = {
        connectionId: state.connectionId,
        profileRevision: state.profileRevision,
        generation: state.generation,
        attemptId: state.attemptId,
        desiredState: 'disconnected',
        phase: 'disconnected',
        localOrigin: state.localOrigin,
        viewState: 'none',
        retryCount: 0,
      }
      return withTransition(state, next, [])
    }

    default:
      return { state, effects: [] }
  }
}

function isValidRevisionNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

/** State-only reducer form for callers that manage effects separately. */
export function connectionReducer(
  state: RuntimeConnection,
  event: ConnectionMachineEvent,
  options?: ConnectionMachineOptions,
): RuntimeConnection {
  return reduceConnection(state, event, options).state
}

/** Curried pure transition factory for services with fixed reconnect settings. */
export function createConnectionReducer(options?: ConnectionMachineOptions) {
  return (state: RuntimeConnection, event: ConnectionMachineEvent): ConnectionTransition =>
    reduceConnection(state, event, options)
}

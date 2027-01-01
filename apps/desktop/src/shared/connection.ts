/**
 * Runtime connection DTOs, stable error codes, runtime DTO validation and pure error classification.
 *
 * Pure ECMAScript only (no Node / Electron imports). OpenSSH stderr is only pattern-matched in a
 * bounded tail and is never copied into SafeConnectionError or logs (docs/34 §5.1, §9.1–9.2).
 */

import {
  isCanonicalLocalOrigin,
  isCanonicalUuid,
  isPlainRecord,
  isValidIsoDateTime,
  isValidPort,
  isValidProfileRevision,
  isValidSshTarget,
  isValidSshUser,
  type ValidationIssue,
} from './profile.js'

export const CONNECTION_PHASES = [
  'disconnected',
  'validating',
  'listener_starting',
  'ssh_connecting',
  'host_key_confirmation',
  'web_checking',
  'ready',
  'degraded',
  'reconnecting',
  'error',
  'disconnecting',
] as const

export type ConnectionPhase = (typeof CONNECTION_PHASES)[number]

export const DESIRED_STATES = ['connected', 'disconnected'] as const
export type DesiredState = (typeof DESIRED_STATES)[number]

/** Orthogonal local WebView lifecycle state; link health stays on ConnectionPhase (ready/degraded). */
export const VIEW_STATES = ['none', 'creating', 'active', 'hibernated'] as const
export type ViewState = (typeof VIEW_STATES)[number]

/** All stable error codes from docs/34 §9.1 plus ssh_unknown_failure from §9.1 text. */
export const SAFE_ERROR_CODES = [
  'profile_invalid',
  'ssh_option_unsupported',
  'host_key_unknown',
  'host_key_changed',
  'proxy_host_key_unverified',
  'dns_failed',
  'network_unreachable',
  'ssh_auth_failed',
  'ssh_auth_cancelled',
  'credential_unavailable',
  'local_port_unavailable',
  'listener_lost',
  'tunnel_start_failed',
  'tunnel_lost',
  'ssh_channel_failed',
  'ssh_channel_limit_exceeded',
  'ssh_timeout',
  'stale_event_ignored',
  'web_unreachable',
  'web_identity_mismatch',
  'web_incompatible',
  'web_contents_crashed',
  'profile_store_corrupt',
  'web_data_clear_failed',
  'ssh_unknown_failure',
] as const

export type SafeErrorCode = (typeof SAFE_ERROR_CODES)[number]
export type ConnectionErrorCode = SafeErrorCode

export interface SafeConnectionError {
  code: SafeErrorCode
  message?: string
  at?: string
  retryable?: boolean
  sshExitCode?: number
  sshSignal?: string
}

export interface ListenerRuntime {
  owner: 'electron-main'
  activeChannels: number
}

export interface TunnelRuntime {
  masterPid: number
  controlPath: string
  startedAt: string
}

export interface RuntimeConnection {
  connectionId: string
  profileRevision: number
  generation: number
  /** Resource/log label only; never participates in the state guard equation (docs/34 §6.2). */
  attemptId: string
  desiredState: DesiredState
  phase: ConnectionPhase
  localOrigin: string
  listener?: ListenerRuntime
  tunnel?: TunnelRuntime
  webContentsId?: number
  viewState: ViewState
  hibernatedAt?: string
  retryCount: number
  nextRetryAt?: string
  lastError?: SafeConnectionError
}

/** Whether this profile represents a user-opened workspace rather than a clean, closed entry. */
export function isConnectionOpen(runtime: Pick<RuntimeConnection, 'desiredState' | 'phase'>): boolean {
  return runtime.desiredState === 'connected' || runtime.phase === 'error'
}

const SAFE_ERROR_CODE_SET: ReadonlySet<string> = new Set(SAFE_ERROR_CODES)
const CONNECTION_PHASE_SET: ReadonlySet<string> = new Set(CONNECTION_PHASES)
const VIEW_STATE_SET: ReadonlySet<string> = new Set(VIEW_STATES)
const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029]/u
const SIGNAL_RE = /^[A-Za-z0-9]{1,32}$/
const MAX_STDERR_SCAN = 8192

export function isSafeErrorCode(value: unknown): value is SafeErrorCode {
  return typeof value === 'string' && SAFE_ERROR_CODE_SET.has(value)
}

export function isConnectionPhase(value: unknown): value is ConnectionPhase {
  return typeof value === 'string' && CONNECTION_PHASE_SET.has(value)
}

export function isViewState(value: unknown): value is ViewState {
  return typeof value === 'string' && VIEW_STATE_SET.has(value)
}

/** Fixed, non-secret descriptions. Never derived from stderr or profile input. */
export const SAFE_ERROR_MESSAGES: Readonly<Record<SafeErrorCode, string>> = {
  profile_invalid: '连接配置无效，请修改配置后重试',
  ssh_option_unsupported: 'SSH 配置包含当前不支持的选项（如跳板或代理命令）',
  host_key_unknown: '首次连接主机，需要核对并确认主机密钥指纹',
  host_key_changed: '主机密钥与已信任记录不一致，已阻止连接',
  proxy_host_key_unverified: '跳板或目标主机密钥未预先信任，已阻止连接',
  dns_failed: '无法解析 SSH 目标主机名',
  network_unreachable: '网络不可达或无法连接 SSH 端口',
  ssh_auth_failed: 'SSH 认证失败，请检查凭据或认证方式',
  ssh_auth_cancelled: '已取消 SSH 认证输入',
  credential_unavailable: '所需凭据、私钥或 SSH Agent 当前不可用',
  local_port_unavailable: '固定本地端口已被占用，请释放该端口或显式修改配置',
  listener_lost: '固定本地监听已失效，连接已安全停止',
  tunnel_start_failed: 'SSH 加密通道启动失败',
  tunnel_lost: 'SSH 隧道连接已断开',
  ssh_channel_failed: 'SSH 转发通道创建失败',
  ssh_channel_limit_exceeded: '并发 SSH 转发通道数已达上限',
  ssh_timeout: 'SSH 连接超时',
  stale_event_ignored: '已忽略过期代次的事件',
  web_unreachable: '无法连接远端 DSH Web，请确认远端 DSH 已启动',
  web_identity_mismatch: '远端端口返回的内容不是已识别的 DSH Web 入口',
  web_incompatible: '远端 DSH Web 版本不在当前已验证兼容范围内',
  web_contents_crashed: '实例页面已崩溃，正在重新检查并恢复页面',
  profile_store_corrupt: '本地配置存储损坏或版本不受支持，已停止连接操作',
  web_data_clear_failed: '清除实例 Web 数据未完成，请重试',
  ssh_unknown_failure: 'SSH 连接失败（未分类错误），请查看脱敏诊断信息',
}

/**
 * Whether the error is eligible for automatic SSH Master reconnect with backoff.
 * Errors handled by other mechanisms (web_unreachable -> degraded, host_key_unknown -> prompt,
 * web_contents_crashed -> rebuild page only) deliberately return false so we never restart a
 * healthy Master or loop probes.
 */
const AUTO_RETRYABLE_ERROR_SET: ReadonlySet<SafeErrorCode> = new Set<SafeErrorCode>([
  'dns_failed',
  'network_unreachable',
  'ssh_timeout',
  'tunnel_start_failed',
  'tunnel_lost',
])

export function isAutoRetryableError(code: SafeErrorCode | string): boolean {
  return SAFE_ERROR_CODE_SET.has(code) && AUTO_RETRYABLE_ERROR_SET.has(code as SafeErrorCode)
}

export interface SafeErrorExtras {
  message?: string
  at?: string
  retryable?: boolean
  sshExitCode?: number
  sshSignal?: string
}

function cleanMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 200 || CONTROL_CHARS_RE.test(trimmed)) return undefined
  return trimmed
}

export function createSafeConnectionError(code: SafeErrorCode, extras?: SafeErrorExtras): SafeConnectionError {
  const customMessage = extras?.message !== undefined ? cleanMessage(extras.message) : undefined
  const error: SafeConnectionError = {
    code,
    message: customMessage ?? SAFE_ERROR_MESSAGES[code],
    retryable: extras?.retryable ?? isAutoRetryableError(code),
  }
  if (extras?.at !== undefined && isValidIsoDateTime(extras.at)) error.at = extras.at
  if (extras?.sshExitCode !== undefined && Number.isInteger(extras.sshExitCode)) {
    error.sshExitCode = extras.sshExitCode
  }
  if (extras?.sshSignal !== undefined && typeof extras.sshSignal === 'string' && SIGNAL_RE.test(extras.sshSignal)) {
    error.sshSignal = extras.sshSignal
  }
  return error
}

export interface ClassifySshFailureInput {
  stderr?: string
  exitCode?: number | null
  signal?: string | null
  timedOut?: boolean
  authCancelled?: boolean
  /** True when the Master had already passed -O check / was serving traffic. */
  masterEstablished?: boolean
}

function metaExtras(input: ClassifySshFailureInput): SafeErrorExtras {
  const extras: SafeErrorExtras = {}
  if (typeof input.exitCode === 'number' && Number.isInteger(input.exitCode)) extras.sshExitCode = input.exitCode
  if (typeof input.signal === 'string' && SIGNAL_RE.test(input.signal)) extras.sshSignal = input.signal
  return extras
}

/**
 * Bounded pattern classification of OpenSSH Master stderr.
 * Unclassifiable output fails closed to `ssh_unknown_failure` (or `tunnel_lost` when an established
 * Master exited), never guessed into auth/network errors and never embedded in the message.
 */
export function classifySshFailure(input: ClassifySshFailureInput): SafeConnectionError {
  const extras = metaExtras(input)
  const tail = typeof input.stderr === 'string' ? input.stderr.slice(-MAX_STDERR_SCAN) : ''

  if (input.authCancelled === true) {
    return createSafeConnectionError('ssh_auth_cancelled', extras)
  }
  // Security-critical host key patterns take precedence over auth/generic failures.
  if (/remote host identification has changed|host key for .+ has changed|possible dns spoofing detected/iu.test(tail)) {
    return createSafeConnectionError('host_key_changed', extras)
  }
  if (/no \S+ host key is known|host key is not known|unknown host key/iu.test(tail)) {
    return createSafeConnectionError('host_key_unknown', extras)
  }
  // Changed-key banners matched above always win; remaining bare "Host key verification failed"
  // is OpenSSH's standard non-interactive unknown-host exit and enters explicit user confirmation
  // (never auto-trusts: prompt + Store known_hosts write still require user decision).
  if (/host key verification failed/iu.test(tail)) {
    return createSafeConnectionError('host_key_unknown', extras)
  }
  if (
    /identity file .+ (?:not accessible|does not exist)|load key .+ (?:invalid format|error in libcrypto)|could not open a connection to your authentication agent|error fetching identity/iu.test(
      tail,
    )
  ) {
    return createSafeConnectionError('credential_unavailable', extras)
  }
  if (
    /permission denied|too many authentication failures|authentication failed|no supported authentication methods available|incorrect passphrase/iu.test(
      tail,
    )
  ) {
    return createSafeConnectionError('ssh_auth_failed', extras)
  }
  if (/could not resolve hostname|name or service not known|nodename nor servname provided|temporary failure in name resolution/iu.test(tail)) {
    return createSafeConnectionError('dns_failed', extras)
  }
  if (input.timedOut === true || /connection timed out|operation timed out|timed out during banner exchange/iu.test(tail)) {
    return createSafeConnectionError('ssh_timeout', extras)
  }
  if (/network is unreachable|no route to host|host is unreachable|connection refused/iu.test(tail)) {
    return createSafeConnectionError('network_unreachable', extras)
  }
  if (/bad configuration option|unsupported option|unknown configuration option/iu.test(tail)) {
    return createSafeConnectionError('ssh_option_unsupported', extras)
  }
  if (/connection reset by peer|connection closed by|broken pipe|kex_exchange_identification/iu.test(tail)) {
    return createSafeConnectionError(input.masterEstablished ? 'tunnel_lost' : 'network_unreachable', extras)
  }

  if (input.masterEstablished === true) {
    return createSafeConnectionError('tunnel_lost', extras)
  }
  return createSafeConnectionError('ssh_unknown_failure', extras)
}

export interface ClassifyChannelFailureInput {
  stderr?: string
  supervisorErrorCode?: string
}

/**
 * Classifies a single `ssh -W` channel failure without blaming the Master (docs/34 §5.1.1).
 * Remote port refusal -> web_unreachable; policy/other channel failures -> ssh_channel_failed.
 */
export function classifyChannelFailure(input: ClassifyChannelFailureInput): SafeConnectionError {
  if (input.supervisorErrorCode !== undefined && input.supervisorErrorCode !== '') {
    // Supervisor already classified OpenSSH stderr / lifecycle reason using its canonical rules.
    const mapped = safeErrorFromSupervisor(input.supervisorErrorCode)
    if (mapped) return mapped
    // Idempotent / already-gone supervisor code: treat as benign channel close via ssh_channel_failed label only if needed.
  }
  const tail = typeof input.stderr === 'string' ? input.stderr.slice(-MAX_STDERR_SCAN) : ''
  // Aligned byte-for-byte with native ssh-supervisor channel classification (README §errorCode).
  if (/connection refused|open failed|connect failed|administratively prohibited/iu.test(tail)) {
    return createSafeConnectionError('web_unreachable')
  }
  return createSafeConnectionError('ssh_channel_failed')
}

export type WebProbeFailureKind =
  | 'connection_refused'
  | 'connection_reset'
  | 'timeout'
  | 'network_error'
  | 'channel_failed'
  | 'unexpected_status'
  | 'non_dsh_content'
  | 'fingerprint_mismatch'
  | 'unsupported_version'

export type WebProbeOutcome =
  | { ok: true }
  | { ok: false; kind: WebProbeFailureKind; status?: number }

/**
 * Classifies an unauthenticated DshWebProbe outcome (docs/34 §8.1, §9.1).
 * Returns null when outcome.ok is true.
 */
export function classifyWebProbeOutcome(outcome: WebProbeOutcome): SafeConnectionError | null {
  if (outcome.ok) return null
  switch (outcome.kind) {
    case 'connection_refused':
    case 'connection_reset':
    case 'timeout':
    case 'network_error':
      return createSafeConnectionError('web_unreachable')
    case 'channel_failed':
      return createSafeConnectionError('ssh_channel_failed')
    case 'non_dsh_content':
    case 'fingerprint_mismatch':
      return createSafeConnectionError('web_identity_mismatch')
    case 'unsupported_version':
      return createSafeConnectionError('web_incompatible')
    case 'unexpected_status': {
      const status = outcome.status
      if (status === 502 || status === 503 || status === 504 || status === undefined) {
        return createSafeConnectionError('web_unreachable')
      }
      return createSafeConnectionError('web_identity_mismatch')
    }
    default:
      return createSafeConnectionError('web_unreachable')
  }
}

export interface ProxyJumpSpec {
  user?: string
  host: string
  port?: number
}

const PROXY_JUMP_FORBIDDEN_CHARS_RE = /[\s\p{Cc}\p{Cf},\[\]\/\\]/u

/**
 * Parses an approved single-hop ProxyJump `[user@]host[:port]` for Agent-based pre-trusted chaining.
 * Returns null for `none`, empty values, comma multi-hop, URIs, bracketed/complex IPv6, wildcards,
 * or unsafe user/host/port characters. Pure string logic — never executes or resolves anything.
 */
export function parseProxyJump(value: string): ProxyJumpSpec | null {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return null
  if (value.toLowerCase() === 'none') return null
  if (value.includes('://') || PROXY_JUMP_FORBIDDEN_CHARS_RE.test(value)) return null

  let rest = value
  let user: string | undefined
  const at = value.indexOf('@')
  if (at >= 0) {
    if (value.lastIndexOf('@') !== at) return null
    const userPart = value.slice(0, at)
    if (!isValidSshUser(userPart)) return null
    user = userPart
    rest = value.slice(at + 1)
  }
  if (rest.length === 0) return null

  let host = rest
  let port: number | undefined
  const colon = rest.indexOf(':')
  if (colon >= 0) {
    if (rest.lastIndexOf(':') !== colon) return null
    host = rest.slice(0, colon)
    const portText = rest.slice(colon + 1)
    if (!/^[0-9]+$/u.test(portText)) return null
    const parsedPort = Number(portText)
    if (!isValidPort(parsedPort)) return null
    port = parsedPort
  }

  if (host.includes(':') || host.includes('*') || host.includes('?') || !isValidSshTarget(host)) return null
  return {
    ...(user !== undefined ? { user } : {}),
    host,
    ...(port !== undefined ? { port } : {}),
  }
}

export interface SshOptionSupportOptions {
  /**
   * Opt-in single-hop ProxyJump allowance. Even when true, multi-hop / URI / malformed
   * ProxyJump values are rejected; the caller must separately enforce authMethod === 'agent'.
   * Defaults to false so existing MVP callers remain closed by default.
   */
  allowProxyJump?: boolean
}

/**
 * Checks `ssh -G` resolved config for unsupported options.
 * ProxyCommand / RemoteCommand / KnownHostsCommand are ALWAYS rejected when active.
 * ProxyJump is rejected unless explicitly opted in via allowProxyJump AND it parses as a
 * single-hop `[user@]host[:port]` target (multi-hop/URI jumps still return ssh_option_unsupported).
 */
export function checkSshOptionSupport(
  effectiveConfig: Readonly<Record<string, string | undefined>>,
  options?: SshOptionSupportOptions,
): SafeConnectionError | null {
  const normalized: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [key, value] of Object.entries(effectiveConfig)) {
    if (typeof value === 'string') normalized[key.toLowerCase()] = value.trim()
  }
  for (const key of ['proxycommand', 'remotecommand', 'knownhostscommand'] as const) {
    const value = normalized[key]
    if (value !== undefined && value !== '' && value.toLowerCase() !== 'none') {
      return createSafeConnectionError('ssh_option_unsupported')
    }
  }
  const proxyJump = normalized['proxyjump']
  if (proxyJump !== undefined && proxyJump !== '' && proxyJump.toLowerCase() !== 'none') {
    if (options?.allowProxyJump !== true || parseProxyJump(proxyJump) === null) {
      return createSafeConnectionError('ssh_option_unsupported')
    }
  }
  return null
}

const SUPERVISOR_ERROR_MAP: Readonly<Record<string, SafeErrorCode>> = {
  protocol_error: 'tunnel_lost',
  attempt_not_found: 'tunnel_lost',
  master_not_running: 'tunnel_lost',
  master_not_ready: 'tunnel_start_failed',
  master_already_exists: 'tunnel_start_failed',
  channel_already_exists: 'ssh_channel_failed',
  channel_bridge_unavailable: 'tunnel_start_failed',
  shutdown_in_progress: 'stale_event_ignored',
}

/** Maps supervisor protocol/resource error codes (agreed with native supervisor) to stable codes. */
export function mapSupervisorErrorCode(code: string): SafeErrorCode | null {
  if (code === 'channel_not_found') return null // idempotent: resource already gone
  if (isSafeErrorCode(code)) return code
  const mapped = SUPERVISOR_ERROR_MAP[code]
  return mapped ?? 'ssh_unknown_failure'
}

/** Benign "already gone" codes during idempotent cleanup; callers should swallow these. */
export function isBenignCleanupCode(code: string): boolean {
  return code === 'channel_not_found' || code === 'attempt_not_found' || code === 'master_not_running'
}

/**
 * Converts supervisor failure `{ code, message? }` into a SafeConnectionError using fixed safe
 * messages (never echoing supervisor message/stderr), or null for idempotent channel_not_found.
 */
export function safeErrorFromSupervisor(code: string, extras?: SafeErrorExtras): SafeConnectionError | null {
  const mapped = mapSupervisorErrorCode(code)
  if (mapped === null) return null
  return createSafeConnectionError(mapped, extras)
}

/* -------------------------------------------------------------------------- */
/* Strict runtime DTO validation                                              */
/* -------------------------------------------------------------------------- */

export type RuntimeValidationIssue = ValidationIssue

export class RuntimeValidationError extends Error {
  readonly code = 'runtime_dto_invalid'
  readonly issues: RuntimeValidationIssue[]

  constructor(issues: RuntimeValidationIssue[]) {
    const summary = issues
      .slice(0, 5)
      .map((issue) => `${issue.path}:${issue.code}`)
      .join(', ')
    super(issues.length === 0 ? 'runtime_dto_invalid' : `runtime_dto_invalid (${summary})`)
    this.name = 'RuntimeValidationError'
    this.issues = issues.map((issue) => ({ ...issue }))
  }
}

export type RuntimeSafeParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RuntimeValidationError }

const RUNTIME_KEYS = [
  'connectionId',
  'profileRevision',
  'generation',
  'attemptId',
  'desiredState',
  'phase',
  'localOrigin',
  'listener',
  'tunnel',
  'webContentsId',
  'viewState',
  'hibernatedAt',
  'retryCount',
  'nextRetryAt',
  'lastError',
] as const
const SAFE_ERROR_KEYS = ['code', 'message', 'at', 'retryable', 'sshExitCode', 'sshSignal'] as const

function pushIssue(issues: RuntimeValidationIssue[], path: string, code: string, message: string): void {
  issues.push({ path, code, message })
}

function rejectUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: RuntimeValidationIssue[],
): void {
  const allowedSet = new Set<string>(allowed)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      pushIssue(issues, path ? `${path}.${key}` : key, 'unknown_field', 'unknown field is not allowed')
    }
  }
}

function validateErrorShape(value: unknown, path: string, issues: RuntimeValidationIssue[]): SafeConnectionError | null {
  if (!isPlainRecord(value)) {
    pushIssue(issues, path, 'invalid_type', 'expected object')
    return null
  }
  rejectUnknownKeys(value, SAFE_ERROR_KEYS, path, issues)
  let code: SafeErrorCode | undefined
  if (isSafeErrorCode(value.code)) code = value.code
  else pushIssue(issues, `${path}.code`, 'invalid_error_code', 'code must be a known stable SafeErrorCode')

  let ok = code !== undefined
  let message: string | undefined
  if (value.message !== undefined) {
    const cleaned = cleanMessage(value.message)
    if (cleaned !== undefined) message = cleaned
    else {
      pushIssue(issues, `${path}.message`, 'invalid_message', 'message must be short single-line text')
      ok = false
    }
  }
  let at: string | undefined
  if (value.at !== undefined) {
    if (isValidIsoDateTime(value.at)) at = value.at
    else {
      pushIssue(issues, `${path}.at`, 'invalid_timestamp', 'at must be ISO 8601')
      ok = false
    }
  }
  let retryable: boolean | undefined
  if (value.retryable !== undefined) {
    if (typeof value.retryable === 'boolean') retryable = value.retryable
    else {
      pushIssue(issues, `${path}.retryable`, 'invalid_type', 'retryable must be boolean')
      ok = false
    }
  }
  let sshExitCode: number | undefined
  if (value.sshExitCode !== undefined) {
    if (typeof value.sshExitCode === 'number' && Number.isInteger(value.sshExitCode)) sshExitCode = value.sshExitCode
    else {
      pushIssue(issues, `${path}.sshExitCode`, 'invalid_exit_code', 'sshExitCode must be an integer')
      ok = false
    }
  }
  let sshSignal: string | undefined
  if (value.sshSignal !== undefined) {
    if (typeof value.sshSignal === 'string' && SIGNAL_RE.test(value.sshSignal)) sshSignal = value.sshSignal
    else {
      pushIssue(issues, `${path}.sshSignal`, 'invalid_signal', 'sshSignal must be a signal name')
      ok = false
    }
  }
  if (!ok || !code) return null
  const result: SafeConnectionError = { code }
  if (message !== undefined) result.message = message
  if (at !== undefined) result.at = at
  if (retryable !== undefined) result.retryable = retryable
  if (sshExitCode !== undefined) result.sshExitCode = sshExitCode
  if (sshSignal !== undefined) result.sshSignal = sshSignal
  return result
}

export function validateSafeConnectionError(value: unknown): RuntimeValidationIssue[] {
  const issues: RuntimeValidationIssue[] = []
  validateErrorShape(value, 'error', issues)
  return issues
}

export function parseSafeConnectionError(value: unknown): SafeConnectionError {
  const issues: RuntimeValidationIssue[] = []
  const parsed = validateErrorShape(value, 'error', issues)
  if (!parsed || issues.length > 0) throw new RuntimeValidationError(issues)
  return parsed
}

export function isSafeConnectionError(value: unknown): value is SafeConnectionError {
  return parseSafeConnectionErrorOrNull(value) !== null
}

function parseSafeConnectionErrorOrNull(value: unknown): SafeConnectionError | null {
  const issues: RuntimeValidationIssue[] = []
  return validateErrorShape(value, 'error', issues)
}

function collectRuntimeIssues(
  value: unknown,
): { issues: RuntimeValidationIssue[]; parsed: RuntimeConnection | null } {
  const issues: RuntimeValidationIssue[] = []
  if (!isPlainRecord(value)) {
    pushIssue(issues, '', 'invalid_type', 'runtime connection must be a plain object')
    return { issues, parsed: null }
  }
  rejectUnknownKeys(value, RUNTIME_KEYS, '', issues)

  const connectionIdOk = isCanonicalUuid(value.connectionId)
  if (value.connectionId !== undefined && !connectionIdOk) {
    pushIssue(issues, 'connectionId', 'invalid_uuid', 'connectionId must be canonical UUID')
  } else if (!connectionIdOk) {
    pushIssue(issues, 'connectionId', 'missing_field', 'connectionId is required')
  }

  const revisionOk = isValidProfileRevision(value.profileRevision)
  if (!revisionOk) pushIssue(issues, 'profileRevision', 'invalid_profile_revision', 'profileRevision must be >= 1 safe integer')

  const generationOk = typeof value.generation === 'number' && Number.isSafeInteger(value.generation) && value.generation >= 0
  if (!generationOk) pushIssue(issues, 'generation', 'invalid_generation', 'generation must be >= 0 safe integer')

  const attemptIdOk = typeof value.attemptId === 'string' && value.attemptId.length <= 128 && !CONTROL_CHARS_RE.test(value.attemptId)
  if (!attemptIdOk) pushIssue(issues, 'attemptId', 'invalid_attempt_id', 'attemptId must be a bounded label string')

  let desiredState: DesiredState | undefined
  if (value.desiredState === 'connected' || value.desiredState === 'disconnected') desiredState = value.desiredState
  else pushIssue(issues, 'desiredState', 'invalid_desired_state', 'desiredState must be connected or disconnected')

  let phase: ConnectionPhase | undefined
  if (isConnectionPhase(value.phase)) phase = value.phase
  else pushIssue(issues, 'phase', 'invalid_phase', 'phase must be a known ConnectionPhase')

  let viewState: ViewState | undefined
  if (isViewState(value.viewState)) viewState = value.viewState
  else pushIssue(issues, 'viewState', 'invalid_view_state', 'viewState must be a known ViewState')

  const localOriginOk = isCanonicalLocalOrigin(value.localOrigin)
  if (!localOriginOk) pushIssue(issues, 'localOrigin', 'invalid_local_origin', 'localOrigin must be canonical http://127.0.0.1:<port>')

  let listener: ListenerRuntime | undefined
  if (value.listener !== undefined) {
    if (!isPlainRecord(value.listener)) {
      pushIssue(issues, 'listener', 'invalid_type', 'listener must be an object')
    } else {
      rejectUnknownKeys(value.listener, ['owner', 'activeChannels'], 'listener', issues)
      if (value.listener.owner !== 'electron-main') {
        pushIssue(issues, 'listener.owner', 'invalid_listener_owner', 'listener.owner must be electron-main')
      }
      if (
        typeof value.listener.activeChannels !== 'number' ||
        !Number.isSafeInteger(value.listener.activeChannels) ||
        value.listener.activeChannels < 0
      ) {
        pushIssue(issues, 'listener.activeChannels', 'invalid_count', 'activeChannels must be a non-negative integer')
      } else if (value.listener.owner === 'electron-main') {
        listener = { owner: 'electron-main', activeChannels: value.listener.activeChannels }
      }
    }
  }

  let tunnel: TunnelRuntime | undefined
  if (value.tunnel !== undefined) {
    if (!isPlainRecord(value.tunnel)) {
      pushIssue(issues, 'tunnel', 'invalid_type', 'tunnel must be an object')
    } else {
      rejectUnknownKeys(value.tunnel, ['masterPid', 'controlPath', 'startedAt'], 'tunnel', issues)
      const pidOk = typeof value.tunnel.masterPid === 'number' && Number.isInteger(value.tunnel.masterPid) && value.tunnel.masterPid >= 1
      const pathOk =
        typeof value.tunnel.controlPath === 'string' &&
        value.tunnel.controlPath.startsWith('/') &&
        value.tunnel.controlPath.length <= 1024 &&
        !CONTROL_CHARS_RE.test(value.tunnel.controlPath)
      const startedOk = isValidIsoDateTime(value.tunnel.startedAt)
      if (!pidOk) pushIssue(issues, 'tunnel.masterPid', 'invalid_pid', 'masterPid must be a positive integer')
      if (!pathOk) pushIssue(issues, 'tunnel.controlPath', 'invalid_control_path', 'controlPath must be a clean absolute path')
      if (!startedOk) pushIssue(issues, 'tunnel.startedAt', 'invalid_timestamp', 'startedAt must be ISO 8601')
      if (pidOk && pathOk && startedOk) {
        tunnel = {
          masterPid: value.tunnel.masterPid as number,
          controlPath: value.tunnel.controlPath as string,
          startedAt: value.tunnel.startedAt as string,
        }
      }
    }
  }

  let webContentsId: number | undefined
  if (value.webContentsId !== undefined) {
    if (typeof value.webContentsId === 'number' && Number.isInteger(value.webContentsId) && value.webContentsId >= 1) {
      webContentsId = value.webContentsId
    } else {
      pushIssue(issues, 'webContentsId', 'invalid_web_contents_id', 'webContentsId must be a positive integer')
    }
  }

  let hibernatedAt: string | undefined
  if (value.hibernatedAt !== undefined) {
    if (typeof value.hibernatedAt === 'string' && isValidIsoDateTime(value.hibernatedAt)) hibernatedAt = value.hibernatedAt
    else pushIssue(issues, 'hibernatedAt', 'invalid_timestamp', 'hibernatedAt must be an ISO 8601 timestamp')
  }

  const retryCountOk = typeof value.retryCount === 'number' && Number.isSafeInteger(value.retryCount) && value.retryCount >= 0
  if (!retryCountOk) pushIssue(issues, 'retryCount', 'invalid_retry_count', 'retryCount must be a non-negative safe integer')

  let nextRetryAt: string | undefined
  if (value.nextRetryAt !== undefined) {
    if (isValidIsoDateTime(value.nextRetryAt)) nextRetryAt = value.nextRetryAt
    else pushIssue(issues, 'nextRetryAt', 'invalid_timestamp', 'nextRetryAt must be ISO 8601')
  }

  let lastError: SafeConnectionError | undefined
  if (value.lastError !== undefined) {
    const parsedError = validateErrorShape(value.lastError, 'lastError', issues)
    if (parsedError) lastError = parsedError
  }

  // Cross-field runtime invariants (docs/34 §6.1, §5.1).
  if (phase === 'ready' && (desiredState !== 'connected' || !listener || !tunnel)) {
    pushIssue(issues, 'phase', 'ready_requires_owner', 'ready requires desiredState=connected, listener and tunnel')
  }
  if (phase === 'disconnected') {
    if (desiredState !== 'disconnected') pushIssue(issues, 'desiredState', 'inconsistent_desired_state', 'disconnected phase requires disconnected desiredState')
    if (listener || tunnel || webContentsId !== undefined || nextRetryAt !== undefined) {
      pushIssue(issues, 'phase', 'inconsistent_disconnected_resources', 'disconnected phase must not hold listener/tunnel/view/retry')
    }
    if (viewState !== undefined && viewState !== 'none') {
      pushIssue(issues, 'viewState', 'inconsistent_disconnected_view_state', 'disconnected phase requires viewState none')
    }
  }
  if (viewState === 'active' && webContentsId === undefined) {
    pushIssue(issues, 'viewState', 'active_requires_web_contents_id', 'active viewState requires webContentsId')
  }
  if (viewState !== undefined && viewState !== 'active' && webContentsId !== undefined) {
    pushIssue(issues, 'webContentsId', 'non_active_view_web_contents_id', 'webContentsId is only allowed when viewState is active')
  }
  if (viewState === 'hibernated' && (phase === 'disconnecting' || phase === 'disconnected')) {
    pushIssue(issues, 'viewState', 'disconnecting_cannot_be_hibernated', 'disconnecting/disconnected cannot be hibernated')
  }
  if (hibernatedAt !== undefined && viewState !== 'hibernated') {
    pushIssue(issues, 'hibernatedAt', 'hibernated_at_requires_hibernated', 'hibernatedAt is only allowed when viewState is hibernated')
  }
  if (phase === 'disconnecting' && desiredState !== 'disconnected') {
    pushIssue(issues, 'desiredState', 'inconsistent_desired_state', 'disconnecting requires disconnected desiredState')
  }
  if ((phase === 'degraded' || phase === 'reconnecting') && desiredState !== 'connected') {
    pushIssue(issues, 'desiredState', 'inconsistent_desired_state', 'degraded/reconnecting require connected desiredState')
  }

  if (issues.length > 0 || !connectionIdOk || !revisionOk || !generationOk || !attemptIdOk || !desiredState || !phase || !viewState || !localOriginOk || !retryCountOk) {
    return { issues, parsed: null }
  }

  const base: RuntimeConnection = {
    connectionId: value.connectionId as string,
    profileRevision: value.profileRevision as number,
    generation: value.generation as number,
    attemptId: value.attemptId as string,
    desiredState,
    phase,
    localOrigin: value.localOrigin as string,
    viewState,
    retryCount: value.retryCount as number,
  }
  if (listener !== undefined) base.listener = listener
  if (tunnel !== undefined) base.tunnel = tunnel
  if (webContentsId !== undefined) base.webContentsId = webContentsId
  if (hibernatedAt !== undefined) base.hibernatedAt = hibernatedAt
  if (nextRetryAt !== undefined) base.nextRetryAt = nextRetryAt
  if (lastError !== undefined) base.lastError = lastError

  return { issues, parsed: base }
}

export function validateRuntimeConnection(value: unknown): RuntimeValidationIssue[] {
  return collectRuntimeIssues(value).issues
}

export function parseRuntimeConnection(value: unknown): RuntimeConnection {
  const { issues, parsed } = collectRuntimeIssues(value)
  if (!parsed || issues.length > 0) throw new RuntimeValidationError(issues)
  return parsed as RuntimeConnection
}

export function safeParseRuntimeConnection(value: unknown): RuntimeSafeParseResult<RuntimeConnection> {
  const { issues, parsed } = collectRuntimeIssues(value)
  if (!parsed || issues.length > 0) return { ok: false, error: new RuntimeValidationError(issues) }
  return { ok: true, value: parsed as RuntimeConnection }
}

export function isRuntimeConnection(value: unknown): value is RuntimeConnection {
  return safeParseRuntimeConnection(value).ok
}

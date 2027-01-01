/**
 * ConnectionProfileV1 / ProfileStoreV1 domain DTOs and strict, platform-independent validation.
 *
 * Boundary rules (docs/34 §4.1, §7.4):
 * - Pure ECMAScript only: no Node or Electron imports so Shell Renderer can share this module.
 * - `partitionKey` and `local.host` are Store-derived, never trusted from user/import input.
 * - Error messages never echo raw user input (targets, usernames, paths) so logs stay redacted.
 */

export const PROFILE_STORE_SCHEMA_VERSION = 1 as const
export const DEFAULT_SSH_PORT = 22
export const DEFAULT_REMOTE_PORT = 3080
export const DEFAULT_LOCAL_PORT_FALLBACK = 3080
export const LOCAL_LISTEN_HOST = '127.0.0.1' as const
export const REMOTE_LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const
export const PARTITION_KEY_PREFIX = 'persist:dshc-instance-'
export const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5
/** DSH's own accent blue (deepseek-500), so instance markers sit inside the DSH palette. */
export const DEFAULT_PROFILE_COLOR = '#4176e6'
/**
 * Retired shell default (2026-12). Profiles created from the shell UI still carry it on disk;
 * the shell no longer paints it, so it is mapped at display time instead of rewriting stored data.
 */
export const LEGACY_DEFAULT_PROFILE_COLORS = ['#928bff'] as const
export const MAX_CONFIG_PATH_BYTES = 1024

/**
 * Colour the shell paints for a stored profile colour: the retired purple default resolves to the
 * current default, every other colour is passed through untouched.
 */
export function resolveProfileColor(color: string): string {
  return (LEGACY_DEFAULT_PROFILE_COLORS as readonly string[]).includes(color.trim().toLowerCase()) ? DEFAULT_PROFILE_COLOR : color
}

export const AUTH_METHODS = ['agent', 'private_key', 'password'] as const
export type AuthMethod = (typeof AUTH_METHODS)[number]

export type RemoteHost = (typeof REMOTE_LOOPBACK_HOSTS)[number]

export interface SshProfileConfig {
  target: string
  user?: string
  port: number
  authMethod: AuthMethod
  privateKeyPath?: string
  configPath?: string
  credentialId?: string
}

export interface RemoteEndpointConfig {
  host: RemoteHost
  port: number
}

export interface LocalEndpointConfig {
  host: typeof LOCAL_LISTEN_HOST
  port: number
}

export interface ReconnectSettings {
  enabled: boolean
  maxAttempts: number
}

export interface LastSafeError {
  code: string
  at: string
}

export interface ConnectionProfileV1 {
  connectionId: string
  profileRevision: number
  displayName: string
  color: string
  group?: string
  favorite: boolean
  note?: string
  ssh: SshProfileConfig
  remote: RemoteEndpointConfig
  local: LocalEndpointConfig
  partitionKey: string
  reconnect: ReconnectSettings
  createdAt: string
  updatedAt: string
  lastSafeError?: LastSafeError
}

export interface ProfileStoreV1 {
  schemaVersion: typeof PROFILE_STORE_SCHEMA_VERSION
  profiles: ConnectionProfileV1[]
}

function sameDomainValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => sameDomainValue(value, right[index]))
  }
  if (isPlainRecord(left) || isPlainRecord(right)) {
    if (!isPlainRecord(left) || !isPlainRecord(right)) return false
    const leftKeys = Object.keys(left).sort()
    const rightKeys = Object.keys(right).sort()
    return sameDomainValue(leftKeys, rightKeys) && leftKeys.every((key) =>
      Object.prototype.hasOwnProperty.call(right, key) && sameDomainValue(left[key], right[key]))
  }
  return false
}

/** Only transport-affecting changes advance the reducer guard revision. */
export function hasConnectionConfigurationChanged(
  previous: Pick<ConnectionProfileV1, 'ssh' | 'remote' | 'local' | 'reconnect'>,
  next: Pick<ConnectionProfileV1, 'ssh' | 'remote' | 'local' | 'reconnect'>,
): boolean {
  return !sameDomainValue(previous.ssh, next.ssh) ||
    !sameDomainValue(previous.remote, next.remote) ||
    !sameDomainValue(previous.local, next.local) ||
    !sameDomainValue(previous.reconnect, next.reconnect)
}

/** Draft accepted from IPC / import before Store derives fixed fields. */
export interface SaveProfileInput {
  connectionId?: string
  profileRevision?: number
  displayName: string
  color?: string
  group?: string
  favorite?: boolean
  note?: string
  ssh: {
    target: string
    user?: string
    port?: number
    authMethod?: AuthMethod
    privateKeyPath?: string
    configPath?: string
    credentialId?: string
  }
  remote?: {
    host?: RemoteHost
    port?: number
  }
  local?: {
    host?: typeof LOCAL_LISTEN_HOST
    port?: number
  }
  partitionKey?: string
  reconnect?: {
    enabled?: boolean
    maxAttempts?: number
  }
}

/**
 * Update patch accepted from UI/Service metadata toggles. Every field is optional on update so
 * callers can send minimal patches (e.g. only `favorite` or `group`) with `profileRevision`;
 * create (`connectionId` omitted) still validates `displayName` and `ssh` strictly at runtime.
 */
export interface SaveProfilePatchInput {
  connectionId?: string
  profileRevision?: number
  displayName?: string
  color?: string
  group?: string
  favorite?: boolean
  note?: string
  ssh?: Partial<SshProfileConfig>
  remote?: {
    host?: RemoteHost
    port?: number
  }
  local?: {
    host?: typeof LOCAL_LISTEN_HOST
    port?: number
  }
  partitionKey?: string
  reconnect?: {
    enabled?: boolean
    maxAttempts?: number
  }
}

export interface CreateProfileContext {
  /** Explicit canonical UUID chosen by Store (or test). */
  connectionId?: string
  /** Platform UUID factory injected by caller (e.g. () => crypto.randomUUID() in Main). */
  createConnectionId?: () => string
  /** ISO timestamp override for deterministic callers/tests. */
  now?: string
  /** Injected free loopback port allocator when input.local.port is omitted. */
  allocateLocalPort?: () => number
}

export interface ImportProfilesContext {
  createConnectionId: () => string
  now?: string
  /** Optional OS-free loopback port allocator used when remapping a conflicting identity's port. */
  allocateLocalPort?: () => number
}

export interface ValidationIssue {
  path: string
  code: string
  message: string
}

export type ProfileValidationIssue = ValidationIssue

export type SafeParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ProfileValidationError }

export class ProfileValidationError extends Error {
  readonly code = 'profile_invalid'
  readonly issues: ProfileValidationIssue[]

  constructor(issues: ProfileValidationIssue[]) {
    const summary = issues
      .slice(0, 5)
      .map((issue) => `${issue.path}:${issue.code}`)
      .join(', ')
    super(issues.length === 0 ? 'profile_invalid' : `profile_invalid (${summary})`)
    this.name = 'ProfileValidationError'
    this.issues = issues.map((issue) => ({ ...issue }))
  }
}

const UUID_CANONICAL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
const CONTROL_CHARS_RE = /[\p{Cc}\u2028\u2029]/u
const TARGET_USER_FORBIDDEN_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u
const TARGET_METACHAR_FORBIDDEN_RE = /["'`$;&|<>]/u
const USER_CHARSET_RE = /^[A-Za-z0-9_.-]+$/
const WHITESPACE_RE = /\s/u
const COLOR_RE = /^(?:#[0-9a-fA-F]{3}|#[0-9a-fA-F]{4}|#[0-9a-fA-F]{6}|#[0-9a-fA-F]{8}|[a-zA-Z][a-zA-Z0-9-]{0,31})$/
const CREDENTIAL_ID_RE = /^[A-Za-z0-9._:-]+$/
const SAFE_ERROR_CODE_SHAPE_RE = /^[a-z][a-z0-9_]{0,63}$/
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/

const MAX_PROFILES = 1000
const MAX_ISSUES = 100

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_CANONICAL_RE.test(value) && value !== NIL_UUID
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month: number): number {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return days[month - 1] ?? 0
}

export function isValidIsoDateTime(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = ISO_DATE_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const zone = match[7]
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return false
  if (hour > 23 || minute > 59 || second > 59) return false
  if (zone !== undefined && zone !== 'Z') {
    const offsetHour = Number(zone.slice(1, 3))
    const offsetMinute = Number(zone.slice(4, 6))
    if (offsetHour > 23 || offsetMinute > 59) return false
  }
  return !Number.isNaN(Date.parse(value))
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
}

export function isValidProfileRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

export function derivePartitionKey(connectionId: string): string {
  if (!isCanonicalUuid(connectionId)) {
    throw new ProfileValidationError([
      { path: 'connectionId', code: 'invalid_uuid', message: 'connectionId must be a canonical lowercase UUID' },
    ])
  }
  return `${PARTITION_KEY_PREFIX}${connectionId}`
}

export function isCanonicalLocalOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value)
  if (!match) return false
  return isValidPort(Number(match[1]))
}

export function localOriginPort(localOrigin: string): number {
  if (!isCanonicalLocalOrigin(localOrigin)) {
    throw new ProfileValidationError([
      { path: 'localOrigin', code: 'invalid_origin', message: 'localOrigin must be canonical http://127.0.0.1:<port>' },
    ])
  }
  return Number(localOrigin.slice('http://127.0.0.1:'.length))
}

export function deriveLocalOrigin(local: { host: string; port: number }): string
export function deriveLocalOrigin(host: string, port: number): string
export function deriveLocalOrigin(hostOrLocal: string | { host: string; port: number }, port?: number): string {
  const host = typeof hostOrLocal === 'string' ? hostOrLocal : hostOrLocal.host
  const resolvedPort = typeof hostOrLocal === 'string' ? port : hostOrLocal.port
  if (host !== LOCAL_LISTEN_HOST || !isValidPort(resolvedPort)) {
    throw new ProfileValidationError([
      { path: 'local', code: 'invalid_local_endpoint', message: 'local endpoint must be 127.0.0.1 with a valid port' },
    ])
  }
  return `http://${LOCAL_LISTEN_HOST}:${resolvedPort}`
}

function nowIso(override?: string): string {
  return override !== undefined && isValidIsoDateTime(override) ? override : new Date().toISOString()
}

class IssueCollector {
  private readonly items: ValidationIssue[] = []
  private count = 0

  get total(): number {
    return this.count
  }

  add(path: string, code: string, message: string): void {
    this.count += 1
    if (this.items.length < MAX_ISSUES) this.items.push({ path, code, message })
  }

  toArray(): ValidationIssue[] {
    return this.items.map((item) => ({ ...item }))
  }
}

function checkExactKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: IssueCollector,
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      issues.add(path ? `${path}.${key}` : key, 'unknown_field', 'unknown field is not allowed')
    }
  }
}

function requireObject(
  value: unknown,
  path: string,
  issues: IssueCollector,
): Record<string, unknown> | null {
  if (!isPlainRecord(value)) {
    issues.add(path || 'root', 'invalid_type', 'expected a plain object')
    return null
  }
  return value
}

function checkRequiredKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  path: string,
  issues: IssueCollector,
): void {
  for (const key of required) {
    if (obj[key] === undefined) {
      issues.add(path ? `${path}.${key}` : key, 'missing_field', 'required field is missing')
    }
  }
}

const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).length

/** Pure boolean predicate matching validateTarget acceptance (a strict subset of Rust validate_target). */
export function isValidSshTarget(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= 255 &&
    utf8ByteLength(value) <= 255 &&
    !value.startsWith('-') &&
    !TARGET_USER_FORBIDDEN_RE.test(value) &&
    !WHITESPACE_RE.test(value) &&
    !value.includes('@') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !TARGET_METACHAR_FORBIDDEN_RE.test(value)
  )
}

/** Pure boolean predicate matching validateUser acceptance (matches Rust validate_user charset). */
export function isValidSshUser(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    value.length <= 64 &&
    !value.startsWith('-') &&
    USER_CHARSET_RE.test(value)
  )
}

/** Pure boolean predicate for absolute custom SSH config paths (stricter subset of Rust validate_abs_path). */
export function isValidConfigPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    value.startsWith('/') &&
    !value.startsWith('-') &&
    utf8ByteLength(value) <= MAX_CONFIG_PATH_BYTES &&
    !CONTROL_CHARS_RE.test(value)
  )
}

function validateTarget(value: unknown, path: string, issues: IssueCollector): value is string {
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', 'ssh target must be a string')
    return false
  }
  if (value.length === 0 || value.trim() !== value || value.length > 255 || utf8ByteLength(value) > 255) {
    issues.add(path, 'invalid_target', 'ssh target must be non-empty without leading/trailing whitespace')
    return false
  }
  if (value.startsWith('-')) {
    issues.add(path, 'option_injection', 'ssh target must not start with -')
    return false
  }
  if (TARGET_USER_FORBIDDEN_RE.test(value) || WHITESPACE_RE.test(value)) {
    issues.add(path, 'control_character', 'ssh target must not contain whitespace or control characters')
    return false
  }
  // Prevent user@host from overriding `-l user`, and URL/path smuggling.
  if (
    value.includes('@') ||
    value.includes('/') ||
    value.includes('\\') ||
    TARGET_METACHAR_FORBIDDEN_RE.test(value)
  ) {
    issues.add(path, 'invalid_target', 'ssh target must be a hostname, IP, or alias without @ or path separators')
    return false
  }
  return isValidSshTarget(value)
}

function validateUser(value: unknown, path: string, issues: IssueCollector): value is string {
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', 'ssh user must be a string')
    return false
  }
  if (value.length === 0 || value.trim() !== value || value.length > 64) {
    issues.add(path, 'invalid_user', 'ssh user must be non-empty and bounded')
    return false
  }
  if (value.startsWith('-')) {
    issues.add(path, 'option_injection', 'ssh user must not start with -')
    return false
  }
  if (!USER_CHARSET_RE.test(value)) {
    issues.add(path, 'invalid_user', 'ssh user must contain only ASCII letters, digits, underscore, dash, or dot')
    return false
  }
  return isValidSshUser(value)
}

function validateConfigPath(value: unknown, path: string, issues: IssueCollector): value is string {
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', 'configPath must be a string')
    return false
  }
  if (value.length === 0 || value.trim() !== value) {
    issues.add(path, 'invalid_config_path', 'configPath must be non-empty without leading/trailing whitespace')
    return false
  }
  if (value.startsWith('-')) {
    issues.add(path, 'option_injection', 'configPath must not start with -')
    return false
  }
  if (!value.startsWith('/') || utf8ByteLength(value) > MAX_CONFIG_PATH_BYTES) {
    issues.add(path, 'invalid_config_path', 'configPath must be an absolute path within the byte limit')
    return false
  }
  if (CONTROL_CHARS_RE.test(value)) {
    issues.add(path, 'control_character', 'configPath must not contain control characters')
    return false
  }
  return isValidConfigPath(value)
}

function validatePrivateKeyPath(value: unknown, path: string, issues: IssueCollector): value is string {
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', 'privateKeyPath must be a string')
    return false
  }
  if (value.length === 0 || value.trim() !== value || utf8ByteLength(value) > 1024) {
    issues.add(path, 'invalid_private_key_path', 'privateKeyPath must be non-empty without leading/trailing spaces')
    return false
  }
  if (value.startsWith('-')) {
    issues.add(path, 'option_injection', 'privateKeyPath must not start with -')
    return false
  }
  if (!value.startsWith('/')) {
    issues.add(path, 'invalid_private_key_path', 'privateKeyPath must be an absolute path')
    return false
  }
  if (CONTROL_CHARS_RE.test(value)) {
    issues.add(path, 'control_character', 'privateKeyPath must not contain control characters')
    return false
  }
  return true
}

export function isValidProfileColor(value: unknown): value is string {
  return typeof value === 'string' && COLOR_RE.test(value)
}

function validateColor(value: unknown, path: string, issues: IssueCollector): value is string {
  if (!isValidProfileColor(value)) {
    issues.add(path, 'invalid_color', 'color must be a hex color or simple CSS color identifier')
    return false
  }
  return true
}

function validateDisplayName(value: unknown, path: string, issues: IssueCollector): value is string {
  if (typeof value !== 'string') {
    issues.add(path, 'invalid_type', 'displayName must be a string')
    return false
  }
  if (value.trim().length === 0 || value.length > 128 || value.includes('\0')) {
    issues.add(path, 'invalid_display_name', 'displayName must be non-blank and at most 128 characters')
    return false
  }
  return true
}

const SSH_KEYS = ['target', 'user', 'port', 'authMethod', 'privateKeyPath', 'configPath', 'credentialId'] as const
const REMOTE_KEYS = ['host', 'port'] as const
const LOCAL_KEYS = ['host', 'port'] as const
const RECONNECT_KEYS = ['enabled', 'maxAttempts'] as const
const LAST_ERROR_KEYS = ['code', 'at'] as const
const PROFILE_KEYS = [
  'connectionId',
  'profileRevision',
  'displayName',
  'color',
  'group',
  'favorite',
  'note',
  'ssh',
  'remote',
  'local',
  'partitionKey',
  'reconnect',
  'createdAt',
  'updatedAt',
  'lastSafeError',
] as const
const PROFILE_REQUIRED_KEYS = [
  'connectionId',
  'profileRevision',
  'displayName',
  'color',
  'favorite',
  'ssh',
  'remote',
  'local',
  'partitionKey',
  'reconnect',
  'createdAt',
  'updatedAt',
] as const

function collectSshIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): {
  target: string
  user?: string
  port: number
  authMethod: AuthMethod
  privateKeyPath?: string
  configPath?: string
  credentialId?: string
} | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  checkExactKeys(obj, SSH_KEYS, path, issues)
  checkRequiredKeys(obj, ['target', 'port', 'authMethod'], path, issues)

  const targetOk = obj.target !== undefined ? validateTarget(obj.target, `${path}.target`, issues) : false
  let user: string | undefined
  if (obj.user !== undefined && validateUser(obj.user, `${path}.user`, issues)) user = obj.user
  let port = 0
  if (obj.port !== undefined) {
    if (isValidPort(obj.port)) port = obj.port
    else issues.add(`${path}.port`, 'invalid_port', 'port must be an integer between 1 and 65535')
  }
  let authMethod: AuthMethod | undefined
  if (obj.authMethod !== undefined) {
    if (typeof obj.authMethod === 'string' && (AUTH_METHODS as readonly string[]).includes(obj.authMethod)) {
      authMethod = obj.authMethod as AuthMethod
    } else {
      issues.add(`${path}.authMethod`, 'invalid_auth_method', 'authMethod must be agent, private_key, or password')
    }
  }
  let privateKeyPath: string | undefined
  if (obj.privateKeyPath !== undefined && validatePrivateKeyPath(obj.privateKeyPath, `${path}.privateKeyPath`, issues)) {
    privateKeyPath = obj.privateKeyPath
  }
  // Cross-field invariant aligned with native supervisor protocol.rs: private_key requires an
  // absolute privateKeyPath; agent/password must never carry one. Fixed issue codes only, never echo paths.
  if (authMethod === 'private_key' && obj.privateKeyPath === undefined) {
    issues.add(`${path}.privateKeyPath`, 'private_key_path_required', 'private_key authMethod requires privateKeyPath')
  }
  if ((authMethod === 'agent' || authMethod === 'password') && obj.privateKeyPath !== undefined) {
    issues.add(`${path}.privateKeyPath`, 'private_key_path_not_allowed', 'privateKeyPath is only allowed for private_key authMethod')
  }
  let configPath: string | undefined
  if (obj.configPath !== undefined && validateConfigPath(obj.configPath, `${path}.configPath`, issues)) {
    configPath = obj.configPath
  }
  let credentialId: string | undefined
  if (obj.credentialId !== undefined) {
    if (typeof obj.credentialId === 'string' && obj.credentialId.length <= 128 && CREDENTIAL_ID_RE.test(obj.credentialId)) {
      credentialId = obj.credentialId
    } else {
      issues.add(`${path}.credentialId`, 'invalid_credential_id', 'credentialId must be a safe opaque reference string')
    }
  }

  if (!targetOk || !authMethod || port === 0) return null
  const result: {
    target: string
    user?: string
    port: number
    authMethod: AuthMethod
    privateKeyPath?: string
    configPath?: string
    credentialId?: string
  } = { target: obj.target as string, port, authMethod }
  if (user !== undefined) result.user = user
  if (privateKeyPath !== undefined) result.privateKeyPath = privateKeyPath
  if (configPath !== undefined) result.configPath = configPath
  if (credentialId !== undefined) result.credentialId = credentialId
  return result
}

function collectRemoteIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): RemoteEndpointConfig | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  checkExactKeys(obj, REMOTE_KEYS, path, issues)
  checkRequiredKeys(obj, ['host', 'port'], path, issues)
  let host: RemoteHost | undefined
  if (obj.host !== undefined) {
    if (obj.host === '127.0.0.1' || obj.host === '::1') host = obj.host
    else issues.add(`${path}.host`, 'invalid_remote_host', 'remote.host must be 127.0.0.1 or ::1 loopback only')
  }
  let port: number | undefined
  if (obj.port !== undefined) {
    if (isValidPort(obj.port)) port = obj.port
    else issues.add(`${path}.port`, 'invalid_port', 'remote.port must be an integer between 1 and 65535')
  }
  if (host === undefined || port === undefined) return null
  return { host, port }
}

function collectLocalIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): LocalEndpointConfig | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  checkExactKeys(obj, LOCAL_KEYS, path, issues)
  checkRequiredKeys(obj, ['host', 'port'], path, issues)
  let hostOk = false
  if (obj.host !== undefined) {
    if (obj.host === LOCAL_LISTEN_HOST) hostOk = true
    else issues.add(`${path}.host`, 'invalid_local_host', 'local.host must be 127.0.0.1 and cannot be modified')
  }
  let port: number | undefined
  if (obj.port !== undefined) {
    if (isValidPort(obj.port)) port = obj.port
    else issues.add(`${path}.port`, 'invalid_port', 'local.port must be an integer between 1 and 65535')
  }
  if (!hostOk || port === undefined) return null
  return { host: LOCAL_LISTEN_HOST, port }
}

function collectReconnectIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): ReconnectSettings | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  checkExactKeys(obj, RECONNECT_KEYS, path, issues)
  checkRequiredKeys(obj, ['enabled', 'maxAttempts'], path, issues)
  let enabled: boolean | undefined
  if (obj.enabled !== undefined) {
    if (typeof obj.enabled === 'boolean') enabled = obj.enabled
    else issues.add(`${path}.enabled`, 'invalid_type', 'reconnect.enabled must be a boolean')
  }
  let maxAttempts: number | undefined
  if (obj.maxAttempts !== undefined) {
    if (typeof obj.maxAttempts === 'number' && Number.isSafeInteger(obj.maxAttempts) && obj.maxAttempts >= 0 && obj.maxAttempts <= 1000) {
      maxAttempts = obj.maxAttempts
    } else {
      issues.add(`${path}.maxAttempts`, 'invalid_max_attempts', 'reconnect.maxAttempts must be an integer between 0 and 1000')
    }
  }
  if (enabled === undefined || maxAttempts === undefined) return null
  return { enabled, maxAttempts }
}

function collectLastSafeErrorIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): LastSafeError | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  checkExactKeys(obj, LAST_ERROR_KEYS, path, issues)
  checkRequiredKeys(obj, ['code', 'at'], path, issues)
  let codeOk = false
  if (obj.code !== undefined) {
    if (typeof obj.code === 'string' && SAFE_ERROR_CODE_SHAPE_RE.test(obj.code)) codeOk = true
    else issues.add(`${path}.code`, 'invalid_error_code', 'lastSafeError.code must be a snake_case code')
  }
  let atOk = false
  if (obj.at !== undefined) {
    if (isValidIsoDateTime(obj.at)) atOk = true
    else issues.add(`${path}.at`, 'invalid_timestamp', 'lastSafeError.at must be an ISO 8601 timestamp')
  }
  if (!codeOk || !atOk) return null
  return { code: obj.code as string, at: obj.at as string }
}

function collectProfileIssues(
  value: unknown,
  path: string,
  issues: IssueCollector,
): ConnectionProfileV1 | null {
  const obj = requireObject(value, path, issues)
  if (!obj) return null
  const field = (key: string): string => (path ? `${path}.${key}` : key)

  checkExactKeys(obj, PROFILE_KEYS, path, issues)
  checkRequiredKeys(obj, PROFILE_REQUIRED_KEYS, path, issues)

  const before = issues.total
  const connectionIdOk = isCanonicalUuid(obj.connectionId)
  if (obj.connectionId !== undefined && !connectionIdOk) {
    issues.add(field('connectionId'), 'invalid_uuid', 'connectionId must be a canonical lowercase UUID')
  }

  if (obj.profileRevision !== undefined && !isValidProfileRevision(obj.profileRevision)) {
    issues.add(field('profileRevision'), 'invalid_profile_revision', 'profileRevision must be a positive safe integer')
  }
  const displayNameOk = obj.displayName !== undefined && validateDisplayName(obj.displayName, field('displayName'), issues)
  const colorOk = obj.color !== undefined && validateColor(obj.color, field('color'), issues)

  let group: string | undefined
  if (obj.group !== undefined) {
    if (typeof obj.group === 'string' && obj.group.trim().length > 0 && obj.group.length <= 64 && !CONTROL_CHARS_RE.test(obj.group)) {
      group = obj.group
    } else {
      issues.add(field('group'), 'invalid_group', 'group must be non-blank and at most 64 characters')
    }
  }

  let favorite: boolean | undefined
  if (obj.favorite !== undefined) {
    if (typeof obj.favorite === 'boolean') favorite = obj.favorite
    else issues.add(field('favorite'), 'invalid_type', 'favorite must be a boolean')
  }

  let note: string | undefined
  if (obj.note !== undefined) {
    if (typeof obj.note === 'string' && obj.note.length <= 4096 && !obj.note.includes('\0')) {
      note = obj.note
    } else {
      issues.add(field('note'), 'invalid_note', 'note must be at most 4096 characters without NUL')
    }
  }

  const ssh = obj.ssh !== undefined ? collectSshIssues(obj.ssh, field('ssh'), issues) : null
  const remote = obj.remote !== undefined ? collectRemoteIssues(obj.remote, field('remote'), issues) : null
  const local = obj.local !== undefined ? collectLocalIssues(obj.local, field('local'), issues) : null
  const reconnect = obj.reconnect !== undefined ? collectReconnectIssues(obj.reconnect, field('reconnect'), issues) : null

  let partitionOk = false
  if (obj.partitionKey !== undefined) {
    if (connectionIdOk && typeof obj.partitionKey === 'string' && obj.partitionKey === derivePartitionKey(obj.connectionId as string)) {
      partitionOk = true
    } else {
      issues.add(field('partitionKey'), 'invalid_partition_key', 'partitionKey must equal the key derived from connectionId')
    }
  }

  const createdOk = isValidIsoDateTime(obj.createdAt)
  if (obj.createdAt !== undefined && !createdOk) {
    issues.add(field('createdAt'), 'invalid_timestamp', 'createdAt must be an ISO 8601 timestamp')
  }
  const updatedOk = isValidIsoDateTime(obj.updatedAt)
  if (obj.updatedAt !== undefined && !updatedOk) {
    issues.add(field('updatedAt'), 'invalid_timestamp', 'updatedAt must be an ISO 8601 timestamp')
  }

  let lastSafeError: LastSafeError | undefined
  if (obj.lastSafeError !== undefined) {
    const parsed = collectLastSafeErrorIssues(obj.lastSafeError, field('lastSafeError'), issues)
    if (parsed) lastSafeError = parsed
  }

  const requiredValid =
    connectionIdOk &&
    isValidProfileRevision(obj.profileRevision) &&
    displayNameOk &&
    colorOk &&
    favorite !== undefined &&
    ssh !== null &&
    remote !== null &&
    local !== null &&
    reconnect !== null &&
    partitionOk &&
    createdOk &&
    updatedOk &&
    issues.total === before

  if (!requiredValid || !ssh || !remote || !local || !reconnect || favorite === undefined) return null

  const profile: ConnectionProfileV1 = {
    connectionId: obj.connectionId as string,
    profileRevision: obj.profileRevision as number,
    displayName: obj.displayName as string,
    color: obj.color as string,
    favorite,
    ssh,
    remote,
    local,
    partitionKey: derivePartitionKey(obj.connectionId as string),
    reconnect,
    createdAt: obj.createdAt as string,
    updatedAt: obj.updatedAt as string,
  }
  if (group !== undefined) profile.group = group
  if (note !== undefined) profile.note = note
  if (lastSafeError !== undefined) profile.lastSafeError = lastSafeError
  return profile
}

export function validateConnectionProfileV1(value: unknown): ProfileValidationIssue[] {
  const issues = new IssueCollector()
  collectProfileIssues(value, '', issues)
  return issues.toArray()
}

export function parseConnectionProfileV1(value: unknown): ConnectionProfileV1 {
  const issues = new IssueCollector()
  const parsed = collectProfileIssues(value, '', issues)
  if (!parsed || issues.total > 0) {
    throw new ProfileValidationError(issues.toArray())
  }
  return parsed
}

export function safeParseConnectionProfileV1(value: unknown): SafeParseResult<ConnectionProfileV1> {
  try {
    return { ok: true, value: parseConnectionProfileV1(value) }
  } catch (error) {
    if (error instanceof ProfileValidationError) return { ok: false, error }
    throw error
  }
}

export function isConnectionProfileV1(value: unknown): value is ConnectionProfileV1 {
  return safeParseConnectionProfileV1(value).ok
}

function collectStoreIssues(
  value: unknown,
  issues: IssueCollector,
): ProfileStoreV1 | null {
  const obj = requireObject(value, 'store', issues)
  if (!obj) return null
  checkExactKeys(obj, ['schemaVersion', 'profiles'], '', issues)
  checkRequiredKeys(obj, ['schemaVersion', 'profiles'], '', issues)

  if (obj.schemaVersion !== PROFILE_STORE_SCHEMA_VERSION) {
    issues.add('schemaVersion', 'invalid_schema_version', 'schemaVersion must be 1')
  }
  if (!Array.isArray(obj.profiles)) {
    issues.add('profiles', 'invalid_type', 'profiles must be an array')
    return null
  }
  if (obj.profiles.length > MAX_PROFILES) {
    issues.add('profiles', 'too_many_profiles', 'profiles exceeds maximum count')
  }

  const before = issues.total
  const profiles: ConnectionProfileV1[] = []
  const seenIds = new Set<string>()
  const seenPorts = new Set<string>()
  const seenPartitions = new Set<string>()

  obj.profiles.forEach((entry: unknown, index: number) => {
    const basePath = `profiles[${index}]`
    const parsed = collectProfileIssues(entry, basePath, issues)
    if (!parsed) return
    if (seenIds.has(parsed.connectionId)) {
      issues.add(`${basePath}.connectionId`, 'duplicate_connection_id', 'connectionId must be unique across store')
    }
    const portKey = `${parsed.local.host}:${parsed.local.port}`
    if (seenPorts.has(portKey)) {
      issues.add(`${basePath}.local.port`, 'duplicate_local_port', '(local.host, local.port) must be unique across profiles')
    }
    if (seenPartitions.has(parsed.partitionKey)) {
      issues.add(`${basePath}.partitionKey`, 'duplicate_partition_key', 'partitionKey must be unique across profiles')
    }
    seenIds.add(parsed.connectionId)
    seenPorts.add(portKey)
    seenPartitions.add(parsed.partitionKey)
    profiles.push(parsed)
  })

  if (obj.schemaVersion !== PROFILE_STORE_SCHEMA_VERSION || issues.total > before || obj.profiles.length > MAX_PROFILES) {
    return null
  }
  return { schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles }
}

export function validateProfileStoreV1(value: unknown): ProfileValidationIssue[] {
  const issues = new IssueCollector()
  collectStoreIssues(value, issues)
  return issues.toArray()
}

export function parseProfileStoreV1(value: unknown): ProfileStoreV1 {
  const issues = new IssueCollector()
  const parsed = collectStoreIssues(value, issues)
  if (!parsed || issues.total > 0) {
    throw new ProfileValidationError(issues.toArray())
  }
  return parsed
}

export function safeParseProfileStoreV1(value: unknown): SafeParseResult<ProfileStoreV1> {
  try {
    return { ok: true, value: parseProfileStoreV1(value) }
  } catch (error) {
    if (error instanceof ProfileValidationError) return { ok: false, error }
    throw error
  }
}

export function isProfileStoreV1(value: unknown): value is ProfileStoreV1 {
  return safeParseProfileStoreV1(value).ok
}

export function createEmptyProfileStore(): ProfileStoreV1 {
  return { schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles: [] }
}

function resolveCreatedConnectionId(input: Record<string, unknown>, context: CreateProfileContext): string {
  const candidate = context.connectionId ?? (input.connectionId !== undefined ? input.connectionId : undefined)
  if (candidate !== undefined) {
    if (!isCanonicalUuid(candidate)) {
      throw new ProfileValidationError([
        { path: 'connectionId', code: 'invalid_uuid', message: 'connectionId must be a canonical lowercase UUID' },
      ])
    }
    return candidate
  }
  if (context.createConnectionId) {
    const generated = context.createConnectionId()
    if (!isCanonicalUuid(generated)) {
      throw new ProfileValidationError([
        { path: 'connectionId', code: 'invalid_uuid', message: 'createConnectionId must return a canonical UUID' },
      ])
    }
    return generated
  }
  throw new ProfileValidationError([
    { path: 'connectionId', code: 'missing_field', message: 'creating a profile requires connectionId or createConnectionId' },
  ])
}

/**
 * Builds and strictly validates a brand-new ConnectionProfileV1 from an untrusted draft.
 * Always derives `partitionKey` and `local.host`, ignores draft `partitionKey`/`profileRevision`,
 * and never copies Node/Electron dependencies into shared code.
 */
export function createConnectionProfile(input: unknown, context: CreateProfileContext): ConnectionProfileV1 {
  const preIssues = new IssueCollector()
  const draftObj = requireObject(input, '', preIssues)
  if (!draftObj) throw new ProfileValidationError(preIssues.toArray())

  checkExactKeys(draftObj, PROFILE_KEYS, '', preIssues)
  if (draftObj.ssh !== undefined && isPlainRecord(draftObj.ssh)) {
    checkExactKeys(draftObj.ssh, SSH_KEYS, 'ssh', preIssues)
  }
  if (draftObj.remote !== undefined && draftObj.remote !== null && isPlainRecord(draftObj.remote)) {
    checkExactKeys(draftObj.remote, REMOTE_KEYS, 'remote', preIssues)
  }
  if (draftObj.local !== undefined && draftObj.local !== null && isPlainRecord(draftObj.local)) {
    checkExactKeys(draftObj.local, LOCAL_KEYS, 'local', preIssues)
  }
  if (draftObj.reconnect !== undefined && draftObj.reconnect !== null && isPlainRecord(draftObj.reconnect)) {
    checkExactKeys(draftObj.reconnect, RECONNECT_KEYS, 'reconnect', preIssues)
  }
  if (preIssues.total > 0) throw new ProfileValidationError(preIssues.toArray())

  const connectionId = resolveCreatedConnectionId(draftObj, context)
  const timestamp = nowIso(context.now)

  const sshInput = isPlainRecord(draftObj.ssh) ? draftObj.ssh : null
  const remoteInput = draftObj.remote === undefined ? {} : draftObj.remote
  const localInput = draftObj.local === undefined ? {} : draftObj.local
  const reconnectInput = draftObj.reconnect === undefined ? {} : draftObj.reconnect

  let localPort: number | undefined
  if (isPlainRecord(localInput) && localInput.port !== undefined) {
    localPort = localInput.port as number
  } else if (context.allocateLocalPort) {
    localPort = context.allocateLocalPort()
  }

  const assembled: Record<string, unknown> = {
    connectionId,
    profileRevision: 1,
    displayName: draftObj.displayName,
    color: draftObj.color === undefined ? DEFAULT_PROFILE_COLOR : draftObj.color,
    favorite: draftObj.favorite === undefined ? false : draftObj.favorite,
    ssh: sshInput
      ? {
          target: sshInput.target,
          port: sshInput.port === undefined ? DEFAULT_SSH_PORT : sshInput.port,
          authMethod: sshInput.authMethod === undefined ? 'agent' : sshInput.authMethod,
          ...(sshInput.user !== undefined && sshInput.user !== '' ? { user: sshInput.user } : {}),
          ...(sshInput.privateKeyPath !== undefined && sshInput.privateKeyPath !== ''
            ? { privateKeyPath: sshInput.privateKeyPath }
            : {}),
          ...(sshInput.configPath !== undefined && sshInput.configPath !== ''
            ? { configPath: sshInput.configPath }
            : {}),
          ...(sshInput.credentialId !== undefined && sshInput.credentialId !== ''
            ? { credentialId: sshInput.credentialId }
            : {}),
        }
      : draftObj.ssh,
    remote: isPlainRecord(remoteInput)
      ? {
          host: remoteInput.host === undefined ? LOCAL_LISTEN_HOST : remoteInput.host,
          port: remoteInput.port === undefined ? DEFAULT_REMOTE_PORT : remoteInput.port,
        }
      : remoteInput,
    local: isPlainRecord(localInput)
      ? {
          host: localInput.host === undefined ? LOCAL_LISTEN_HOST : localInput.host,
          ...(localPort !== undefined ? { port: localPort } : {}),
        }
      : localInput,
    partitionKey: derivePartitionKey(connectionId),
    reconnect: isPlainRecord(reconnectInput)
      ? {
          enabled: reconnectInput.enabled === undefined ? true : reconnectInput.enabled,
          maxAttempts: reconnectInput.maxAttempts === undefined ? DEFAULT_RECONNECT_MAX_ATTEMPTS : reconnectInput.maxAttempts,
        }
      : reconnectInput,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  if (draftObj.group !== undefined && draftObj.group !== '') assembled.group = draftObj.group
  if (draftObj.note !== undefined && draftObj.note !== '') assembled.note = draftObj.note

  return parseConnectionProfileV1(assembled)
}

/**
 * Applies a partial patch to an existing profile, incrementing profileRevision and re-deriving
 * `partitionKey` / `local.host`. `connectionId` and `createdAt` are immutable.
 */
export function updateConnectionProfile(
  existing: unknown,
  patch: unknown,
  context?: { now?: string },
): ConnectionProfileV1 {
  const base = parseConnectionProfileV1(existing)
  const patchIssues = new IssueCollector()
  const patchObj = requireObject(patch, '', patchIssues)
  if (!patchObj) throw new ProfileValidationError(patchIssues.toArray())

  checkExactKeys(patchObj, PROFILE_KEYS, '', patchIssues)
  if (patchObj.ssh !== undefined && isPlainRecord(patchObj.ssh)) {
    checkExactKeys(patchObj.ssh, SSH_KEYS, 'ssh', patchIssues)
  }
  if (patchObj.remote !== undefined && isPlainRecord(patchObj.remote)) {
    checkExactKeys(patchObj.remote, REMOTE_KEYS, 'remote', patchIssues)
  }
  if (patchObj.local !== undefined && isPlainRecord(patchObj.local)) {
    checkExactKeys(patchObj.local, LOCAL_KEYS, 'local', patchIssues)
  }
  if (patchObj.reconnect !== undefined && isPlainRecord(patchObj.reconnect)) {
    checkExactKeys(patchObj.reconnect, RECONNECT_KEYS, 'reconnect', patchIssues)
  }
  if (patchObj.connectionId !== undefined && patchObj.connectionId !== base.connectionId) {
    patchIssues.add('connectionId', 'immutable_field', 'connectionId cannot be changed on update')
  }
  if (
    patchObj.profileRevision !== undefined &&
    patchObj.profileRevision !== base.profileRevision
  ) {
    patchIssues.add('profileRevision', 'stale_profile_revision', 'profileRevision does not match current revision')
  }
  if (patchObj.createdAt !== undefined && patchObj.createdAt !== base.createdAt) {
    patchIssues.add('createdAt', 'immutable_field', 'createdAt cannot be changed on update')
  }
  if (patchIssues.total > 0) throw new ProfileValidationError(patchIssues.toArray())

  const next: ConnectionProfileV1 = {
    ...base,
    profileRevision: base.profileRevision + 1,
    partitionKey: derivePartitionKey(base.connectionId),
    local: { host: LOCAL_LISTEN_HOST, port: base.local.port },
    ssh: { ...base.ssh },
    remote: { ...base.remote },
    reconnect: { ...base.reconnect },
    createdAt: base.createdAt,
    updatedAt: nowIso(context?.now),
  }

  if (patchObj.displayName !== undefined) next.displayName = patchObj.displayName as string
  if (patchObj.color !== undefined) next.color = patchObj.color as string
  if (patchObj.favorite !== undefined) next.favorite = patchObj.favorite as boolean
  if (patchObj.group !== undefined && patchObj.group !== '') next.group = patchObj.group as string
  else if (patchObj.group === '' || (Object.prototype.hasOwnProperty.call(patchObj, 'group') && patchObj.group === undefined)) {
    delete next.group
  }
  if (patchObj.note !== undefined && patchObj.note !== '') next.note = patchObj.note as string
  else if (patchObj.note === '' || (Object.prototype.hasOwnProperty.call(patchObj, 'note') && patchObj.note === undefined)) {
    delete next.note
  }

  if (patchObj.ssh !== undefined) {
    const patchSsh = patchObj.ssh as Record<string, unknown>
    next.ssh = {
      ...base.ssh,
      ...(patchSsh.target !== undefined ? { target: patchSsh.target as string } : {}),
      ...(patchSsh.port !== undefined ? { port: patchSsh.port as number } : {}),
      ...(patchSsh.authMethod !== undefined ? { authMethod: patchSsh.authMethod as AuthMethod } : {}),
      ...(patchSsh.user !== undefined && patchSsh.user !== '' ? { user: patchSsh.user as string } : {}),
      ...(patchSsh.privateKeyPath !== undefined && patchSsh.privateKeyPath !== ''
        ? { privateKeyPath: patchSsh.privateKeyPath as string }
        : {}),
      ...(patchSsh.configPath !== undefined && patchSsh.configPath !== ''
        ? { configPath: patchSsh.configPath as string }
        : {}),
      ...(patchSsh.credentialId !== undefined && patchSsh.credentialId !== ''
        ? { credentialId: patchSsh.credentialId as string }
        : {}),
    }
    if (patchSsh.user === '' || (patchSsh.user === undefined && Object.prototype.hasOwnProperty.call(patchSsh, 'user'))) {
      delete next.ssh.user
    }
    if (patchSsh.privateKeyPath === '' || (patchSsh.privateKeyPath === undefined && Object.prototype.hasOwnProperty.call(patchSsh, 'privateKeyPath'))) {
      delete next.ssh.privateKeyPath
    }
    if (patchSsh.configPath === '' || (patchSsh.configPath === undefined && Object.prototype.hasOwnProperty.call(patchSsh, 'configPath'))) {
      delete next.ssh.configPath
    }
    if (patchSsh.credentialId === '' || (patchSsh.credentialId === undefined && Object.prototype.hasOwnProperty.call(patchSsh, 'credentialId'))) {
      delete next.ssh.credentialId
    }
  }
  if (patchObj.remote !== undefined) {
    const patchRemote = patchObj.remote as Record<string, unknown>
    next.remote = {
      host: (patchRemote.host !== undefined ? patchRemote.host : base.remote.host) as RemoteHost,
      port: (patchRemote.port !== undefined ? patchRemote.port : base.remote.port) as number,
    }
  }
  if (patchObj.local !== undefined) {
    const patchLocal = patchObj.local as Record<string, unknown>
    if (patchLocal.host !== undefined && patchLocal.host !== LOCAL_LISTEN_HOST) {
      throw new ProfileValidationError([
        { path: 'local.host', code: 'invalid_local_host', message: 'local.host must be 127.0.0.1 and cannot be modified' },
      ])
    }
    next.local = {
      host: LOCAL_LISTEN_HOST,
      port: (patchLocal.port !== undefined ? patchLocal.port : base.local.port) as number,
    }
  }
  if (patchObj.reconnect !== undefined) {
    const patchReconnect = patchObj.reconnect as Record<string, unknown>
    next.reconnect = {
      enabled: (patchReconnect.enabled !== undefined ? patchReconnect.enabled : base.reconnect.enabled) as boolean,
      maxAttempts: (patchReconnect.maxAttempts !== undefined
        ? patchReconnect.maxAttempts
        : base.reconnect.maxAttempts) as number,
    }
  }
  if (patchObj.lastSafeError !== undefined) {
    next.lastSafeError = patchObj.lastSafeError as LastSafeError
  } else if (Object.prototype.hasOwnProperty.call(patchObj, 'lastSafeError')) {
    delete next.lastSafeError
  }

  next.profileRevision = hasConnectionConfigurationChanged(base, next) ? base.profileRevision + 1 : base.profileRevision
  return parseConnectionProfileV1(next)
}

/**
 * Pure Store append helper enforcing connectionId, partitionKey and fixed local port uniqueness.
 */
export function appendProfileToStore(store: unknown, profile: unknown): ProfileStoreV1 {
  const baseStore = parseProfileStoreV1(store)
  const parsedProfile = parseConnectionProfileV1(profile)
  const issues: ValidationIssue[] = []
  if (baseStore.profiles.some((p) => p.connectionId === parsedProfile.connectionId)) {
    issues.push({ path: 'connectionId', code: 'duplicate_connection_id', message: 'connectionId already exists in store' })
  }
  if (baseStore.profiles.some((p) => p.local.host === parsedProfile.local.host && p.local.port === parsedProfile.local.port)) {
    issues.push({ path: 'local.port', code: 'duplicate_local_port', message: '(local.host, local.port) already exists in store' })
  }
  if (issues.length > 0) throw new ProfileValidationError(issues)
  return { schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles: [...baseStore.profiles, parsedProfile] }
}

/**
 * Pure Store replace helper; only replaces matching connectionId and preserves uniqueness invariants.
 */
export function replaceProfileInStore(store: unknown, profile: unknown): ProfileStoreV1 {
  const baseStore = parseProfileStoreV1(store)
  const parsedProfile = parseConnectionProfileV1(profile)
  const index = baseStore.profiles.findIndex((p) => p.connectionId === parsedProfile.connectionId)
  if (index < 0) {
    throw new ProfileValidationError([
      { path: 'connectionId', code: 'profile_not_found', message: 'connectionId is not present in store' },
    ])
  }
  const conflict = baseStore.profiles.some(
    (p, idx) => idx !== index && p.local.host === parsedProfile.local.host && p.local.port === parsedProfile.local.port,
  )
  if (conflict) {
    throw new ProfileValidationError([
      { path: 'local.port', code: 'duplicate_local_port', message: '(local.host, local.port) already exists in store' },
    ])
  }
  const profiles = baseStore.profiles.map((p, idx) => (idx === index ? parsedProfile : p))
  return { schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles }
}

/**
 * Imports untrusted profiles (array, single profile, or { schemaVersion: 1, profiles } envelope).
 * - Unknown fields are rejected.
 * - `partitionKey` is always derived by Store from the final `connectionId`.
 * - On `connectionId` conflict with existing profiles (or earlier items in the batch), mints a
 *   fresh UUID and new partition; remapped profiles start at `profileRevision: 1`.
 * - Fixed `(local.host, local.port)` collisions on a non-conflicting identity fail closed.
 *   When `connectionId` itself conflicts, the imported profile becomes a brand-new local identity:
 *   it gets a fresh UUID, fresh partition, and a creation-time allocated fixed `local.port` (via
 *   `allocateLocalPort` or deterministic next free store port), which is then persisted fixed.
 */
export function importConnectionProfiles(
  existingStore: unknown,
  imported: unknown,
  context: ImportProfilesContext,
): ProfileStoreV1 {
  let base = parseProfileStoreV1(existingStore)
  let entries: unknown[]

  if (Array.isArray(imported)) {
    entries = imported
  } else if (isPlainRecord(imported) && Object.prototype.hasOwnProperty.call(imported, 'profiles')) {
    if (imported.schemaVersion !== PROFILE_STORE_SCHEMA_VERSION || !Array.isArray(imported.profiles)) {
      throw new ProfileValidationError([
        { path: 'schemaVersion', code: 'invalid_schema_version', message: 'imported store envelope must have schemaVersion 1 and profiles array' },
      ])
    }
    checkImportEnvelopeKeys(imported)
    entries = imported.profiles
  } else {
    entries = [imported]
  }

  if (entries.length > MAX_PROFILES) {
    throw new ProfileValidationError([
      { path: 'profiles', code: 'too_many_profiles', message: 'too many profiles in import' },
    ])
  }

  const usedIds = new Set(base.profiles.map((p) => p.connectionId))
  const usedPorts = new Set(base.profiles.map((p) => `${p.local.host}:${p.local.port}`))
  const timestamp = nowIso(context.now)

  entries.forEach((raw, index) => {
    const entryIssues = new IssueCollector()
    const obj = requireObject(raw, `import[${index}]`, entryIssues)
    if (!obj) throw new ProfileValidationError(entryIssues.toArray())
    checkExactKeys(obj, PROFILE_KEYS, `import[${index}]`, entryIssues)
    checkRequiredKeys(
      obj,
      PROFILE_REQUIRED_KEYS.filter((key) => key !== 'partitionKey'),
      `import[${index}]`,
      entryIssues,
    )
    if (entryIssues.total > 0) throw new ProfileValidationError(entryIssues.toArray())

    if (!isCanonicalUuid(obj.connectionId)) {
      throw new ProfileValidationError([
        { path: `import[${index}].connectionId`, code: 'invalid_uuid', message: 'imported connectionId must be a canonical UUID' },
      ])
    }
    const localPort = isPlainRecord(obj.local) ? obj.local.port : undefined
    const originalId = obj.connectionId
    const conflicted = usedIds.has(originalId)
    let candidatePort: number | undefined = isValidPort(localPort) ? localPort : undefined
    const localConflict = candidatePort !== undefined && usedPorts.has(`127.0.0.1:${candidatePort}`)

    // Non-conflicting imported identity with a colliding fixed port: fail closed, user edits explicitly.
    if (localConflict && !conflicted) {
      throw new ProfileValidationError([
        {
          path: `import[${index}].local.port`,
          code: 'duplicate_local_port',
          message: 'imported fixed local port conflicts with an existing profile; choose a port explicitly',
        },
      ])
    }

    let effectiveId = originalId
    if (conflicted) {
      effectiveId = mintUniqueId(context.createConnectionId, usedIds)
      if (localConflict) {
        candidatePort = allocateImportPort(candidatePort as number, context.allocateLocalPort, usedPorts)
      }
    }

    // Derive partitionKey from effective connectionId and validate every other field strictly.
    const candidate: Record<string, unknown> = { ...obj }
    candidate.connectionId = effectiveId
    candidate.partitionKey = derivePartitionKey(effectiveId)
    if (isPlainRecord(obj.local) && candidatePort !== undefined) {
      // Keep host untouched so invalid non-loopback hosts still fail strict validation below.
      candidate.local = { host: obj.local.host, port: candidatePort }
    }
    if (conflicted) {
      candidate.profileRevision = 1
      candidate.createdAt = timestamp
      candidate.updatedAt = timestamp
      delete candidate.lastSafeError
    }

    const profile = parseConnectionProfileV1(candidate)
    usedIds.add(profile.connectionId)
    usedPorts.add(`${profile.local.host}:${profile.local.port}`)
    base = appendProfileToStore(base, profile)
  })

  return base
}

function checkImportEnvelopeKeys(envelope: Record<string, unknown>): void {
  const extra = Object.keys(envelope).filter((key) => key !== 'schemaVersion' && key !== 'profiles')
  if (extra.length > 0) {
    throw new ProfileValidationError(
      extra.map((key) => ({ path: key, code: 'unknown_field', message: 'unknown field is not allowed' })),
    )
  }
}

function allocateImportPort(
  conflictingPort: number,
  allocator: (() => number) | undefined,
  usedPorts: ReadonlySet<string>,
): number {
  if (allocator) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = allocator()
      if (isValidPort(candidate) && !usedPorts.has(`127.0.0.1:${candidate}`)) return candidate
    }
    throw new ProfileValidationError([
      { path: 'allocateLocalPort', code: 'port_allocation_failed', message: 'could not allocate a non-conflicting port' },
    ])
  }
  // Pure deterministic fallback scanning store-local free ports; then persisted fixed forever.
  for (let offset = 1; offset < 65535; offset += 1) {
    const span = 65535 - 1024 + 1
    const candidate = 1024 + ((conflictingPort - 1024 + offset + 65535) % span)
    if (isValidPort(candidate) && !usedPorts.has(`127.0.0.1:${candidate}`)) return candidate
  }
  throw new ProfileValidationError([
    { path: 'local.port', code: 'duplicate_local_port', message: 'no free local port available for import' },
  ])
}

function mintUniqueId(factory: () => string, usedIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const candidate = factory()
    if (!isCanonicalUuid(candidate)) {
      throw new ProfileValidationError([
        { path: 'createConnectionId', code: 'invalid_uuid', message: 'createConnectionId must return canonical UUIDs' },
      ])
    }
    if (!usedIds.has(candidate)) return candidate
  }
  throw new ProfileValidationError([
    { path: 'createConnectionId', code: 'uuid_collision_exhausted', message: 'could not mint a unique UUID after 100 attempts' },
  ])
}

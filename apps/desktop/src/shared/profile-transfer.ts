/**
 * Safe, bounded SSH profile transfer envelope, import preview and conflict resolution.
 *
 * Pure ECMAScript only: no Node/Electron imports. Envelope entries never carry local Store/runtime
 * fields or `credentialId`; `configPath` (when supported by `profile.ts`) rides along naturally via
 * object rest/spread on `ssh` without hardcoding its presence.
 *
 * Boundary notes:
 * - Both `MAX_TRANSFER_BYTES` (5 MiB) and `MAX_TRANSFER_PROFILES` (1000) are enforced together so
 *   1000 maximum-length notes cannot bypass the serialized byte cap.
 * - `ProfileTransferError.message` and `.code` are always stable snake_case codes; raw user values
 *   are never echoed in messages or issue messages.
 */

import {
  LOCAL_LISTEN_HOST,
  PROFILE_STORE_SCHEMA_VERSION,
  ProfileValidationError,
  derivePartitionKey,
  isCanonicalUuid,
  isPlainRecord,
  isValidIsoDateTime,
  isValidPort,
  parseConnectionProfileV1,
  parseProfileStoreV1,
  safeParseConnectionProfileV1,
  updateConnectionProfile,
  type ConnectionProfileV1,
  type LocalEndpointConfig,
  type ProfileStoreV1,
  type ProfileValidationIssue,
  type ReconnectSettings,
  type RemoteEndpointConfig,
  type SshProfileConfig,
} from './profile.js'

export const PROFILE_TRANSFER_FORMAT = 'dsh-desktop-profiles' as const
export const PROFILE_TRANSFER_SCHEMA_VERSION = 1 as const
export const MAX_TRANSFER_BYTES = 5 * 1024 * 1024
export const MAX_TRANSFER_PROFILES = 1000
export const PROFILE_TRANSFER_CATEGORIES = ['new', 'sameId', 'sameAddress', 'portConflict'] as const

export type ProfileTransferCategory = (typeof PROFILE_TRANSFER_CATEGORIES)[number]
export type ProfileTransferSshConfig = Omit<SshProfileConfig, 'credentialId'>

export interface ProfileTransferProfile {
  connectionId: string
  displayName: string
  color: string
  group?: string
  favorite: boolean
  note?: string
  ssh: ProfileTransferSshConfig
  remote: RemoteEndpointConfig
  local: LocalEndpointConfig
  reconnect: ReconnectSettings
}

export interface ProfileTransferEnvelopeV1 {
  format: typeof PROFILE_TRANSFER_FORMAT
  schemaVersion: typeof PROFILE_TRANSFER_SCHEMA_VERSION
  exportedAt: string
  profiles: ProfileTransferProfile[]
}

export const PROFILE_TRANSFER_DECISIONS = ['add', 'reassign', 'skip', 'update', 'keep_both'] as const
export type ProfileTransferDecision = (typeof PROFILE_TRANSFER_DECISIONS)[number]
export type ProfileTransferDecisionMap = Readonly<Record<string, ProfileTransferDecision>>

export const PROFILE_TRANSFER_ERROR_CODES = [
  'profile_invalid',
  'transfer_too_large',
  'transfer_too_many_profiles',
  'transfer_invalid_decision',
  'transfer_decision_required',
  'transfer_port_conflict',
  'transfer_stale_preview',
  'transfer_uuid_exhausted',
  'local_port_allocation_failed',
] as const
export type ProfileTransferErrorCode = (typeof PROFILE_TRANSFER_ERROR_CODES)[number]

export class ProfileTransferError extends Error {
  readonly code: ProfileTransferErrorCode
  readonly issues: ProfileValidationIssue[]

  constructor(code: ProfileTransferErrorCode, issues: readonly ProfileValidationIssue[] = []) {
    super(code)
    this.name = 'ProfileTransferError'
    this.code = code
    this.issues = issues.slice(0, MAX_ISSUES).map((issue) => ({
      path: issue.path,
      code: issue.code,
      message: issue.message,
    }))
  }
}

export interface ProfileTransferBaselineEntry {
  connectionId: string
  profileRevision: number
  updatedAt: string
  localPort: number
}

export interface ProfileTransferPreviewItem {
  index: number
  connectionId: string
  /** Coexisting labels in canonical order; always contains exactly one of 'new' or 'sameId'. */
  categories: ProfileTransferCategory[]
  isNew: boolean
  isSameId: boolean
  sameAddress: boolean
  portConflict: boolean
  /** Other local profiles with a different connectionId sharing ssh target/port + remote host/port. */
  sameAddressMatches: string[]
  /** Existing local profiles (excluding self) currently holding entry.local.port. */
  portConflictConnectionIds: string[]
  allowedDecisions: ProfileTransferDecision[]
  /** Undefined when the item requires an explicit user decision (`requiresDecision === true`). */
  defaultDecision: ProfileTransferDecision | undefined
  requiresDecision: boolean
}

export interface ProfileTransferPreview {
  format: typeof PROFILE_TRANSFER_FORMAT
  schemaVersion: typeof PROFILE_TRANSFER_SCHEMA_VERSION
  exportedAt: string
  profileCount: number
  sourceFingerprint: string
  baseline: ProfileTransferBaselineEntry[]
  items: ProfileTransferPreviewItem[]
}

export interface ProfileTransferImportOptions {
  createConnectionId: () => string
  allocateLocalPort: () => number | Promise<number>
  now?: string
  decisions?: ProfileTransferDecisionMap
  preview?: ProfileTransferPreview
}

export type ProfileTransferOutcomeStatus = 'added' | 'updated' | 'skipped' | 'copied'

export interface ProfileTransferImportOutcome {
  index: number
  sourceConnectionId: string
  /** Final local connectionId (`connectionId` of `profile` when present; minted id for `copied`). */
  connectionId: string
  decision: ProfileTransferDecision
  status: ProfileTransferOutcomeStatus
  /** Fresh preview classification labels recomputed against the store being mutated. */
  categories: ProfileTransferCategory[]
  /** Final local profile; omitted only when a brand-new (`new`) entry is skipped. */
  profile?: ConnectionProfileV1
}

export interface ProfileTransferImportResult {
  added: ConnectionProfileV1[]
  updated: ConnectionProfileV1[]
  /** Untouched local profiles for skipped `sameId` items (see `skippedConnectionIds` for all skips). */
  skipped: ConnectionProfileV1[]
  copied: ConnectionProfileV1[]
  skippedConnectionIds: string[]
  outcomes: ProfileTransferImportOutcome[]
  /** Full final profile list in store order. */
  profiles: ConnectionProfileV1[]
  changed: boolean
}

export interface ProfileTransferResolution extends ProfileTransferImportResult {
  store: ProfileStoreV1
}

const MAX_ISSUES = 100
const MAX_FACTORY_ATTEMPTS = 100
const VALIDATION_TIMESTAMP = '1970-01-01T00:00:00.000Z'
const VALIDATION_FALLBACK_UUID = '11111111-2222-4333-8444-555555555555'

const ENVELOPE_KEYS = ['format', 'schemaVersion', 'exportedAt', 'profiles'] as const
const TRANSFER_PROFILE_KEYS = [
  'connectionId',
  'displayName',
  'color',
  'group',
  'favorite',
  'note',
  'ssh',
  'remote',
  'local',
  'reconnect',
] as const
const TRANSFER_PROFILE_REQUIRED = [
  'connectionId',
  'displayName',
  'color',
  'favorite',
  'ssh',
  'remote',
  'local',
  'reconnect',
] as const

const textEncoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

function addIssue(
  issues: ProfileValidationIssue[],
  path: string,
  code: string,
  message: string,
): void {
  if (issues.length < MAX_ISSUES) issues.push({ path, code, message })
}

function wrapProfileError(error: unknown): never {
  if (error instanceof ProfileValidationError) {
    throw new ProfileTransferError('profile_invalid', error.issues)
  }
  if (error instanceof ProfileTransferError) throw error
  throw new ProfileTransferError('profile_invalid')
}

function withoutCredentialId(ssh: SshProfileConfig): ProfileTransferSshConfig {
  const { credentialId: _credentialId, ...rest } = ssh
  return rest
}

function entryFromValidatedProfile(profile: ConnectionProfileV1): ProfileTransferProfile {
  const entry: ProfileTransferProfile = {
    connectionId: profile.connectionId,
    displayName: profile.displayName,
    color: profile.color,
    favorite: profile.favorite,
    ssh: withoutCredentialId(profile.ssh),
    remote: { host: profile.remote.host, port: profile.remote.port },
    local: { host: LOCAL_LISTEN_HOST, port: profile.local.port },
    reconnect: { enabled: profile.reconnect.enabled, maxAttempts: profile.reconnect.maxAttempts },
  }
  if (profile.group !== undefined) entry.group = profile.group
  if (profile.note !== undefined) entry.note = profile.note
  return entry
}

function checkExactKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: ProfileValidationIssue[],
): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      addIssue(issues, path ? `${path}.${key}` : key, 'unknown_field', 'unknown field is not allowed')
    }
  }
}

function checkRequiredKeys(
  obj: Record<string, unknown>,
  required: readonly string[],
  path: string,
  issues: ProfileValidationIssue[],
): void {
  for (const key of required) {
    if (obj[key] === undefined) {
      addIssue(
        issues,
        path ? `${path}.${key}` : key,
        'missing_field',
        'required field is missing',
      )
    }
  }
}

function parseTransferEntry(
  value: unknown,
  index: number,
  issues: ProfileValidationIssue[],
): ProfileTransferProfile | null {
  const basePath = `profiles[${index}]`
  const before = issues.length
  if (!isPlainRecord(value)) {
    addIssue(issues, basePath, 'invalid_type', 'expected a plain object')
    return null
  }

  checkExactKeys(value, TRANSFER_PROFILE_KEYS, basePath, issues)
  checkRequiredKeys(value, TRANSFER_PROFILE_REQUIRED, basePath, issues)

  const connectionIdOk = isCanonicalUuid(value.connectionId)
  if (value.connectionId !== undefined && !connectionIdOk) {
    addIssue(
      issues,
      `${basePath}.connectionId`,
      'invalid_uuid',
      'connectionId must be a canonical lowercase UUID',
    )
  }

  let sshForValidation: unknown = value.ssh
  if (isPlainRecord(value.ssh) && Object.prototype.hasOwnProperty.call(value.ssh, 'credentialId')) {
    addIssue(
      issues,
      `${basePath}.ssh.credentialId`,
      'unknown_field',
      'unknown field is not allowed',
    )
    const { credentialId: _credentialId, ...sshRest } = value.ssh
    sshForValidation = sshRest
  }

  const validationId = connectionIdOk ? (value.connectionId as string) : VALIDATION_FALLBACK_UUID
  const candidate: Record<string, unknown> = {
    connectionId: validationId,
    profileRevision: 1,
    displayName: value.displayName,
    color: value.color,
    favorite: value.favorite,
    ssh: sshForValidation,
    remote: value.remote,
    local: value.local,
    reconnect: value.reconnect,
    partitionKey: derivePartitionKey(validationId),
    createdAt: VALIDATION_TIMESTAMP,
    updatedAt: VALIDATION_TIMESTAMP,
  }
  if (value.group !== undefined) candidate.group = value.group
  if (value.note !== undefined) candidate.note = value.note

  const parsed = safeParseConnectionProfileV1(candidate)
  if (!parsed.ok) {
    for (const issue of parsed.error.issues) {
      addIssue(
        issues,
        issue.path ? `${basePath}.${issue.path}` : basePath,
        issue.code,
        issue.message,
      )
    }
  }

  if (!parsed.ok || issues.length !== before) return null
  return entryFromValidatedProfile(parsed.value)
}

/**
 * Strictly validates an already-decoded transfer envelope (exact keys, existing Profile field rules,
 * unique source IDs, unified profile count and byte bounds). Never echoes raw values in messages.
 */
export function parseProfileTransferEnvelope(value: unknown): ProfileTransferEnvelopeV1 {
  const issues: ProfileValidationIssue[] = []
  if (!isPlainRecord(value)) {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'root', code: 'invalid_type', message: 'expected a plain object' },
    ])
  }

  checkExactKeys(value, ENVELOPE_KEYS, '', issues)
  checkRequiredKeys(value, ENVELOPE_KEYS, '', issues)

  if (value.format !== PROFILE_TRANSFER_FORMAT) {
    addIssue(issues, 'format', 'invalid_format', 'format must be dsh-desktop-profiles')
  }
  if (value.schemaVersion !== PROFILE_TRANSFER_SCHEMA_VERSION) {
    addIssue(issues, 'schemaVersion', 'invalid_schema_version', 'schemaVersion must be 1')
  }
  if (!isValidIsoDateTime(value.exportedAt)) {
    addIssue(issues, 'exportedAt', 'invalid_timestamp', 'exportedAt must be an ISO 8601 timestamp')
  }

  if (value.profiles !== undefined) {
    if (!Array.isArray(value.profiles)) {
      addIssue(issues, 'profiles', 'invalid_type', 'profiles must be an array')
    } else if (value.profiles.length > MAX_TRANSFER_PROFILES) {
      throw new ProfileTransferError('transfer_too_many_profiles')
    }
  }

  if (issues.length > 0 || !Array.isArray(value.profiles)) {
    throw new ProfileTransferError('profile_invalid', issues)
  }

  const profiles: ProfileTransferProfile[] = []
  const seenIds = new Set<string>()
  value.profiles.forEach((raw, index) => {
    const entry = parseTransferEntry(raw, index, issues)
    if (!entry) return
    if (seenIds.has(entry.connectionId)) {
      addIssue(
        issues,
        `profiles[${index}].connectionId`,
        'duplicate_connection_id',
        'connectionId must be unique within an import file',
      )
      return
    }
    seenIds.add(entry.connectionId)
    profiles.push(entry)
  })

  if (issues.length > 0 || profiles.length !== value.profiles.length) {
    throw new ProfileTransferError('profile_invalid', issues)
  }

  const envelope: ProfileTransferEnvelopeV1 = {
    format: PROFILE_TRANSFER_FORMAT,
    schemaVersion: PROFILE_TRANSFER_SCHEMA_VERSION,
    exportedAt: value.exportedAt as string,
    profiles,
  }
  assertSerializedSizeWithinLimit(JSON.stringify(envelope))
  return envelope
}

function assertSerializedSizeWithinLimit(json: string): void {
  // UTF-8 byte length is always >= UTF-16 code unit length, giving a cheap pre-allocation guard.
  if (json.length > MAX_TRANSFER_BYTES || utf8ByteLength(json) > MAX_TRANSFER_BYTES) {
    throw new ProfileTransferError('transfer_too_large')
  }
}

/** Parses bounded JSON text or UTF-8 bytes and strictly validates the transfer envelope. */
export function parseProfileTransfer(input: string | Uint8Array): ProfileTransferEnvelopeV1 {
  let text: string
  if (typeof input === 'string') {
    if (input.length > MAX_TRANSFER_BYTES || utf8ByteLength(input) > MAX_TRANSFER_BYTES) {
      throw new ProfileTransferError('transfer_too_large')
    }
    text = input
  } else if (input instanceof Uint8Array) {
    if (input.byteLength > MAX_TRANSFER_BYTES) {
      throw new ProfileTransferError('transfer_too_large')
    }
    try {
      text = utf8Decoder.decode(input)
    } catch {
      throw new ProfileTransferError('profile_invalid', [
        { path: 'root', code: 'invalid_encoding', message: 'transfer input must be valid UTF-8' },
      ])
    }
  } else {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'root', code: 'invalid_type', message: 'transfer input must be a string or Uint8Array' },
    ])
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(text)
  } catch {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'root', code: 'invalid_json', message: 'transfer text must be valid JSON' },
    ])
  }
  return parseProfileTransferEnvelope(decoded)
}

/** Builds a validated, redacted transfer envelope from full local profiles. */
export function createProfileTransferEnvelope(
  profiles: readonly ConnectionProfileV1[],
  options: { exportedAt?: string } = {},
): ProfileTransferEnvelopeV1 {
  if (!Array.isArray(profiles)) {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'profiles', code: 'invalid_type', message: 'profiles must be an array' },
    ])
  }
  if (profiles.length > MAX_TRANSFER_PROFILES) {
    throw new ProfileTransferError('transfer_too_many_profiles')
  }
  const exportedAt = options.exportedAt ?? new Date().toISOString()
  if (!isValidIsoDateTime(exportedAt)) {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'exportedAt', code: 'invalid_timestamp', message: 'exportedAt must be an ISO 8601 timestamp' },
    ])
  }

  const entries = profiles.map((profile) => {
    try {
      return entryFromValidatedProfile(parseConnectionProfileV1(profile))
    } catch (error) {
      wrapProfileError(error)
    }
  })

  return parseProfileTransferEnvelope({
    format: PROFILE_TRANSFER_FORMAT,
    schemaVersion: PROFILE_TRANSFER_SCHEMA_VERSION,
    exportedAt,
    profiles: entries,
  })
}

/** Serializes a redacted transfer envelope to compact JSON bounded by `MAX_TRANSFER_BYTES`. */
export function serializeProfileTransfer(
  profiles: readonly ConnectionProfileV1[],
  options: { exportedAt?: string } = {},
): string {
  const envelope = createProfileTransferEnvelope(profiles, options)
  const json = JSON.stringify(envelope)
  assertSerializedSizeWithinLimit(json)
  return json
}

function parseEnvelopeInput(value: unknown): ProfileTransferEnvelopeV1 {
  return typeof value === 'string' || value instanceof Uint8Array
    ? parseProfileTransfer(value)
    : parseProfileTransferEnvelope(value)
}

function parseExistingStore(value: unknown): ProfileStoreV1 {
  try {
    return parseProfileStoreV1(value)
  } catch (error) {
    wrapProfileError(error)
  }
}

function addressKey(entry: { ssh: { target: string; port: number }; remote: { host: string; port: number } }): string {
  return `${entry.ssh.target}\u0000${entry.ssh.port}\u0000${entry.remote.host}\u0000${entry.remote.port}`
}

interface EntryClassification {
  index: number
  entry: ProfileTransferProfile
  isNew: boolean
  isSameId: boolean
  sameAddress: boolean
  portConflict: boolean
  categories: ProfileTransferCategory[]
  sameAddressMatches: string[]
  portConflictConnectionIds: string[]
  allowedDecisions: ProfileTransferDecision[]
  defaultDecision: ProfileTransferDecision | undefined
  requiresDecision: boolean
}

function classifyEntries(
  entries: readonly ProfileTransferProfile[],
  existingProfiles: readonly ConnectionProfileV1[],
): EntryClassification[] {
  const existingIds = new Set(existingProfiles.map((profile) => profile.connectionId))
  const portHolders = new Map<number, string[]>()
  const addressHolders = new Map<string, string[]>()

  for (const profile of existingProfiles) {
    const holders = portHolders.get(profile.local.port) ?? []
    holders.push(profile.connectionId)
    portHolders.set(profile.local.port, holders)

    const key = addressKey(profile)
    const addressMatches = addressHolders.get(key) ?? []
    addressMatches.push(profile.connectionId)
    addressHolders.set(key, addressMatches)
  }

  const seenNewPorts = new Set<number>()
  const result: EntryClassification[] = []

  entries.forEach((entry, index) => {
    const isSameId = existingIds.has(entry.connectionId)
    const isNew = !isSameId
    const sameAddressMatches = (addressHolders.get(addressKey(entry)) ?? [])
      .filter((id) => id !== entry.connectionId)
    const sameAddress = sameAddressMatches.length > 0
    const portOwners = (portHolders.get(entry.local.port) ?? [])
      .filter((id) => id !== entry.connectionId)
    const batchPortConflict = isNew && seenNewPorts.has(entry.local.port)
    const portConflict = portOwners.length > 0 || batchPortConflict

    const categories: ProfileTransferCategory[] = [isSameId ? 'sameId' : 'new']
    if (sameAddress) categories.push('sameAddress')
    if (portConflict) categories.push('portConflict')

    let allowedDecisions: ProfileTransferDecision[]
    let defaultDecision: ProfileTransferDecision | undefined
    let requiresDecision: boolean
    if (isSameId) {
      allowedDecisions = ['skip', 'update', 'keep_both']
      defaultDecision = 'skip'
      requiresDecision = false
    } else if (portConflict) {
      allowedDecisions = ['reassign', 'skip']
      defaultDecision = undefined
      requiresDecision = true
    } else {
      allowedDecisions = ['add', 'reassign', 'skip']
      defaultDecision = 'add'
      requiresDecision = false
    }

    result.push({
      index,
      entry,
      isNew,
      isSameId,
      sameAddress,
      portConflict,
      categories,
      sameAddressMatches,
      portConflictConnectionIds: portOwners,
      allowedDecisions,
      defaultDecision,
      requiresDecision,
    })

    if (isNew) seenNewPorts.add(entry.local.port)
  })

  return result
}

function computeBaseline(profiles: readonly ConnectionProfileV1[]): ProfileTransferBaselineEntry[] {
  return profiles
    .map((profile) => ({
      connectionId: profile.connectionId,
      profileRevision: profile.profileRevision,
      updatedAt: profile.updatedAt,
      localPort: profile.local.port,
    }))
    .sort((left, right) =>
      left.connectionId < right.connectionId ? -1 : left.connectionId > right.connectionId ? 1 : 0)
}

function fnv1aUpdate(hash: number, byte: number): number {
  return Math.imul(hash ^ byte, 0x01000193) >>> 0
}

/** Deterministic, non-cryptographic 64-bit fingerprint for detecting accidental preview drift. */
function fingerprintEnvelope(envelope: ProfileTransferEnvelopeV1): string {
  const text = JSON.stringify(envelope)
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = fnv1aUpdate(fnv1aUpdate(h1, code & 0xff), code >>> 8)
    h2 = fnv1aUpdate(fnv1aUpdate(h2, (code & 0xff) ^ 0x5a), code >>> 8)
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function baselineMatches(actual: unknown, expected: readonly ProfileTransferBaselineEntry[]): boolean {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  for (let index = 0; index < expected.length; index += 1) {
    const item: unknown = actual[index]
    const target = expected[index]
    if (!isPlainRecord(item) || target === undefined) return false
    if (
      item.connectionId !== target.connectionId ||
      item.profileRevision !== target.profileRevision ||
      item.updatedAt !== target.updatedAt ||
      item.localPort !== target.localPort
    ) {
      return false
    }
  }
  return true
}

function assertPreviewFresh(
  preview: unknown,
  envelope: ProfileTransferEnvelopeV1,
  currentProfiles: readonly ConnectionProfileV1[],
): void {
  if (!isPlainRecord(preview) || typeof preview.sourceFingerprint !== 'string') {
    throw new ProfileTransferError('transfer_stale_preview')
  }
  if (preview.sourceFingerprint !== fingerprintEnvelope(envelope)) {
    throw new ProfileTransferError('transfer_stale_preview')
  }
  if (!baselineMatches(preview.baseline, computeBaseline(currentProfiles))) {
    throw new ProfileTransferError('transfer_stale_preview')
  }
  if (!Array.isArray(preview.items) || preview.items.length !== envelope.profiles.length) {
    throw new ProfileTransferError('transfer_stale_preview')
  }
  for (let index = 0; index < envelope.profiles.length; index += 1) {
    const item: unknown = preview.items[index]
    const entry = envelope.profiles[index]
    if (!isPlainRecord(item) || entry === undefined || item.index !== index || item.connectionId !== entry.connectionId) {
      throw new ProfileTransferError('transfer_stale_preview')
    }
  }
}

function previewItemRequiresDecision(preview: ProfileTransferPreview, index: number): boolean {
  const item: unknown = (preview as { items: unknown[] }).items[index]
  return isPlainRecord(item) && item.requiresDecision === true
}

/**
 * Pure, read-only import preview. Labels (`new`, `sameId`, `sameAddress`, `portConflict`) coexist;
 * `sameAddress` is advisory only and never implies merging or overwriting an existing profile.
 */
export function previewProfileTransfer(
  envelopeInput: unknown,
  existingProfiles: readonly ConnectionProfileV1[],
): ProfileTransferPreview {
  const envelope = parseEnvelopeInput(envelopeInput)
  const store = parseExistingStore({ schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles: existingProfiles })
  const classifications = classifyEntries(envelope.profiles, store.profiles)
  return {
    format: PROFILE_TRANSFER_FORMAT,
    schemaVersion: PROFILE_TRANSFER_SCHEMA_VERSION,
    exportedAt: envelope.exportedAt,
    profileCount: envelope.profiles.length,
    sourceFingerprint: fingerprintEnvelope(envelope),
    baseline: computeBaseline(store.profiles),
    items: classifications.map((item) => ({
      index: item.index,
      connectionId: item.entry.connectionId,
      categories: [...item.categories],
      isNew: item.isNew,
      isSameId: item.isSameId,
      sameAddress: item.sameAddress,
      portConflict: item.portConflict,
      sameAddressMatches: [...item.sameAddressMatches],
      portConflictConnectionIds: [...item.portConflictConnectionIds],
      allowedDecisions: [...item.allowedDecisions],
      defaultDecision: item.defaultDecision,
      requiresDecision: item.requiresDecision,
    })),
  }
}

function isKnownDecision(value: unknown): value is ProfileTransferDecision {
  return typeof value === 'string' && (PROFILE_TRANSFER_DECISIONS as readonly string[]).includes(value)
}

function validateDecisionMap(
  decisions: ProfileTransferDecisionMap | undefined,
  envelope: ProfileTransferEnvelopeV1,
): void {
  if (decisions === undefined) return
  if (!isPlainRecord(decisions)) throw new ProfileTransferError('transfer_invalid_decision')

  const envelopeIds = new Set(envelope.profiles.map((entry) => entry.connectionId))
  for (const key of Object.keys(decisions)) {
    if (!envelopeIds.has(key)) {
      throw new ProfileTransferError('transfer_invalid_decision', [
        { path: 'decisions', code: 'unknown_decision_target', message: 'decision target is not in the import envelope' },
      ])
    }
    const value: unknown = (decisions as Record<string, unknown>)[key]
    if (value !== undefined && !isKnownDecision(value)) {
      throw new ProfileTransferError('transfer_invalid_decision', [
        { path: 'decisions', code: 'invalid_decision', message: 'decision value is not recognized' },
      ])
    }
  }
}

function mintUniqueConnectionId(factory: () => string, reservedIds: Set<string>): string {
  for (let attempt = 0; attempt < MAX_FACTORY_ATTEMPTS; attempt += 1) {
    let candidate: string
    try {
      candidate = factory()
    } catch {
      throw new ProfileTransferError('transfer_uuid_exhausted')
    }
    if (!isCanonicalUuid(candidate)) {
      throw new ProfileTransferError('profile_invalid', [
        { path: 'createConnectionId', code: 'invalid_uuid', message: 'createConnectionId must return a canonical UUID' },
      ])
    }
    if (!reservedIds.has(candidate)) {
      reservedIds.add(candidate)
      return candidate
    }
  }
  throw new ProfileTransferError('transfer_uuid_exhausted')
}

async function allocateFreshPort(
  allocator: () => number | Promise<number>,
  usedPorts: ReadonlySet<number>,
): Promise<number> {
  for (let attempt = 0; attempt < MAX_FACTORY_ATTEMPTS; attempt += 1) {
    let candidate: number
    try {
      candidate = await allocator()
    } catch {
      throw new ProfileTransferError('local_port_allocation_failed')
    }
    if (!isValidPort(candidate)) {
      throw new ProfileTransferError('local_port_allocation_failed')
    }
    if (!usedPorts.has(candidate)) return candidate
  }
  throw new ProfileTransferError('local_port_allocation_failed')
}

function getAssignedPort(assignedPorts: ReadonlyMap<number, number>, index: number): number {
  const port = assignedPorts.get(index)
  if (port === undefined || !isValidPort(port)) throw new ProfileTransferError('local_port_allocation_failed')
  return port
}

function buildImportedNewProfile(
  entry: ProfileTransferProfile,
  connectionId: string,
  localPort: number,
  timestamp: string,
): ConnectionProfileV1 {
  const candidate: Record<string, unknown> = {
    connectionId,
    profileRevision: 1,
    displayName: entry.displayName,
    color: entry.color,
    favorite: entry.favorite,
    ssh: { ...entry.ssh },
    remote: { host: entry.remote.host, port: entry.remote.port },
    local: { host: LOCAL_LISTEN_HOST, port: localPort },
    partitionKey: derivePartitionKey(connectionId),
    reconnect: { enabled: entry.reconnect.enabled, maxAttempts: entry.reconnect.maxAttempts },
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  if (entry.group !== undefined) candidate.group = entry.group
  if (entry.note !== undefined) candidate.note = entry.note

  try {
    return parseConnectionProfileV1(candidate)
  } catch (error) {
    wrapProfileError(error)
  }
}

function buildUpdatePatch(entry: ProfileTransferProfile): Record<string, unknown> {
  return {
    displayName: entry.displayName,
    color: entry.color,
    // Own keys with undefined clear optional metadata absent from the imported snapshot.
    group: entry.group,
    favorite: entry.favorite,
    note: entry.note,
    ssh: {
      ...entry.ssh,
      user: entry.ssh.user ?? '',
      privateKeyPath: entry.ssh.privateKeyPath ?? '',
      configPath: entry.ssh.configPath ?? '',
      // `credentialId` is intentionally not an own key so local credential binding is preserved.
    },
    remote: { host: entry.remote.host, port: entry.remote.port },
    reconnect: { enabled: entry.reconnect.enabled, maxAttempts: entry.reconnect.maxAttempts },
    // `local` omitted: updateConnectionProfile preserves the local fixed port and partitionKey.
  }
}

/**
 * Pure batch planner: validates every entry and decision first, checks optional preview freshness,
 * then allocates ports/UUIDs via injected factories and validates the final `ProfileStoreV1`.
 * Does not mutate `currentStore` or `envelopeInput` and performs no I/O itself.
 */
export async function resolveProfileTransferImport(
  envelopeInput: unknown,
  currentStoreInput: unknown,
  options: ProfileTransferImportOptions,
): Promise<ProfileTransferResolution> {
  const envelope = parseEnvelopeInput(envelopeInput)
  const currentStore = parseExistingStore(currentStoreInput)

  if (options.preview !== undefined) {
    assertPreviewFresh(options.preview, envelope, currentStore.profiles)
  }
  validateDecisionMap(options.decisions, envelope)

  if (
    typeof options.createConnectionId !== 'function' ||
    typeof options.allocateLocalPort !== 'function'
  ) {
    throw new ProfileTransferError('profile_invalid', [
      { path: 'options', code: 'invalid_factory', message: 'import requires createConnectionId and allocateLocalPort factories' },
    ])
  }

  const timestamp = options.now !== undefined && isValidIsoDateTime(options.now)
    ? options.now
    : new Date().toISOString()
  const classifications = classifyEntries(envelope.profiles, currentStore.profiles)
  const decisions = options.decisions
  const explicitDecision = (connectionId: string): ProfileTransferDecision | undefined => {
    if (decisions === undefined || !Object.prototype.hasOwnProperty.call(decisions, connectionId)) return undefined
    const value = (decisions as Record<string, ProfileTransferDecision | undefined>)[connectionId]
    return value
  }

  // Phase 1: resolve and validate every decision before consuming any factory or port.
  const decisionsByIndex = new Map<number, ProfileTransferDecision>()
  for (const item of classifications) {
    const explicit = explicitDecision(item.entry.connectionId)
    if (item.isSameId) {
      const decision = explicit ?? 'skip'
      if (decision !== 'skip' && decision !== 'update' && decision !== 'keep_both') {
        throw new ProfileTransferError('transfer_invalid_decision', [
          { path: `profiles[${item.index}]`, code: 'invalid_decision', message: 'sameId entries only allow skip, update, or keep_both' },
        ])
      }
      decisionsByIndex.set(item.index, decision)
    } else {
      if (
        explicit !== undefined &&
        explicit !== 'add' &&
        explicit !== 'reassign' &&
        explicit !== 'skip'
      ) {
        throw new ProfileTransferError('transfer_invalid_decision', [
          { path: `profiles[${item.index}]`, code: 'invalid_decision', message: 'new entries only allow add, reassign, or skip' },
        ])
      }
      decisionsByIndex.set(item.index, explicit ?? 'add')
    }
  }

  // Phase 2: reserve fixed original ports for 'add', checking fresh store + batch order conflicts.
  const usedPorts = new Set<number>(currentStore.profiles.map((profile) => profile.local.port))
  const assignedPorts = new Map<number, number>()
  for (const item of classifications) {
    if (item.isNew && decisionsByIndex.get(item.index) === 'add') {
      const explicit = explicitDecision(item.entry.connectionId)
      if (
        options.preview !== undefined &&
        explicit === undefined &&
        previewItemRequiresDecision(options.preview, item.index)
      ) {
        throw new ProfileTransferError('transfer_decision_required', [
          { path: `profiles[${item.index}].local.port`, code: 'port_decision_required', message: 'port conflict requires explicit reassign or skip' },
        ])
      }
      if (usedPorts.has(item.entry.local.port)) {
        throw new ProfileTransferError(explicit !== undefined ? 'transfer_port_conflict' : 'transfer_decision_required', [
          {
            path: `profiles[${item.index}].local.port`,
            code: 'duplicate_local_port',
            message: 'local port is already in use; choose reassign or skip',
          },
        ])
      }
      usedPorts.add(item.entry.local.port)
      assignedPorts.set(item.index, item.entry.local.port)
    }
  }

  // Phase 3: allocate fresh local ports for keep_both copies and explicit 'reassign' items.
  for (const item of classifications) {
    const decision = decisionsByIndex.get(item.index)
    if (decision === 'keep_both' || (item.isNew && decision === 'reassign')) {
      const port = await allocateFreshPort(options.allocateLocalPort, usedPorts)
      usedPorts.add(port)
      assignedPorts.set(item.index, port)
    }
  }

  // Phase 4: materialize final profiles in deterministic store order without mutating inputs.
  const existingById = new Map(currentStore.profiles.map((profile) => [profile.connectionId, profile]))
  const profileMap = new Map<string, ConnectionProfileV1>(existingById)
  const existingOrder = currentStore.profiles.map((profile) => profile.connectionId)
  const appendedIds: string[] = []
  const reservedIds = new Set<string>([...existingOrder, ...envelope.profiles.map((entry) => entry.connectionId)])

  const added: ConnectionProfileV1[] = []
  const updated: ConnectionProfileV1[] = []
  const skipped: ConnectionProfileV1[] = []
  const copied: ConnectionProfileV1[] = []
  const skippedConnectionIds: string[] = []
  const outcomes: ProfileTransferImportOutcome[] = []

  for (const item of classifications) {
    const decision = decisionsByIndex.get(item.index)
    const entry = item.entry
    if (decision === undefined) throw new ProfileTransferError('transfer_decision_required')

    if (decision === 'skip') {
      skippedConnectionIds.push(entry.connectionId)
      const existing = existingById.get(entry.connectionId)
      if (item.isSameId && existing !== undefined) {
        skipped.push(existing)
        outcomes.push({
          index: item.index,
          sourceConnectionId: entry.connectionId,
          connectionId: existing.connectionId,
          decision,
          status: 'skipped',
          categories: [...item.categories],
          profile: existing,
        })
      } else {
        outcomes.push({
          index: item.index,
          sourceConnectionId: entry.connectionId,
          connectionId: entry.connectionId,
          decision,
          status: 'skipped',
          categories: [...item.categories],
        })
      }
      continue
    }

    if (decision === 'update') {
      const existing = existingById.get(entry.connectionId)
      if (!item.isSameId || existing === undefined) throw new ProfileTransferError('transfer_invalid_decision')
      let updatedProfile: ConnectionProfileV1
      try {
        updatedProfile = updateConnectionProfile(existing, buildUpdatePatch(entry), { now: timestamp })
      } catch (error) {
        wrapProfileError(error)
      }
      profileMap.set(existing.connectionId, updatedProfile)
      updated.push(updatedProfile)
      outcomes.push({
        index: item.index,
        sourceConnectionId: entry.connectionId,
        connectionId: updatedProfile.connectionId,
        decision,
        status: 'updated',
        categories: [...item.categories],
        profile: updatedProfile,
      })
      continue
    }

    if (decision === 'keep_both') {
      const newId = mintUniqueConnectionId(options.createConnectionId, reservedIds)
      const port = getAssignedPort(assignedPorts, item.index)
      const profile = buildImportedNewProfile(entry, newId, port, timestamp)
      profileMap.set(newId, profile)
      appendedIds.push(newId)
      copied.push(profile)
      outcomes.push({
        index: item.index,
        sourceConnectionId: entry.connectionId,
        connectionId: newId,
        decision,
        status: 'copied',
        categories: [...item.categories],
        profile,
      })
      continue
    }

    // 'add' or 'reassign' on a new identity.
    if (item.isSameId) throw new ProfileTransferError('transfer_invalid_decision')
    const port = getAssignedPort(assignedPorts, item.index)
    const profile = buildImportedNewProfile(entry, entry.connectionId, port, timestamp)
    profileMap.set(profile.connectionId, profile)
    appendedIds.push(profile.connectionId)
    added.push(profile)
    outcomes.push({
      index: item.index,
      sourceConnectionId: entry.connectionId,
      connectionId: profile.connectionId,
      decision,
      status: 'added',
      categories: [...item.categories],
      profile,
    })
  }

  const finalProfiles: ConnectionProfileV1[] = []
  for (const id of [...existingOrder, ...appendedIds]) {
    const profile = profileMap.get(id)
    if (profile === undefined) throw new ProfileTransferError('profile_invalid')
    finalProfiles.push(profile)
  }

  let nextStore: ProfileStoreV1
  try {
    nextStore = parseProfileStoreV1({ schemaVersion: PROFILE_STORE_SCHEMA_VERSION, profiles: finalProfiles })
  } catch (error) {
    if (error instanceof ProfileValidationError) {
      if (error.issues.some((issue) => issue.code === 'too_many_profiles')) {
        throw new ProfileTransferError('transfer_too_many_profiles')
      }
      if (error.issues.some((issue) => issue.code === 'duplicate_local_port')) {
        throw new ProfileTransferError('transfer_port_conflict', error.issues)
      }
    }
    wrapProfileError(error)
  }

  const result: ProfileTransferResolution = {
    store: nextStore,
    profiles: nextStore.profiles,
    added,
    updated,
    skipped,
    copied,
    skippedConnectionIds,
    outcomes,
    changed: added.length > 0 || updated.length > 0 || copied.length > 0,
  }
  return result
}

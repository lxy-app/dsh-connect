import type {
  ProfileTransferDecisionMap,
  ProfileTransferEnvelopeV1,
  ProfileTransferImportResult,
  ProfileTransferPreview,
} from './profile-transfer.js'

export interface ProfileExportResult {
  canceled: false
  path: string
  count: number
  exportedAt: string
}

export type LocalFileReferenceKind = 'ssh_config' | 'private_key'

export interface LocalFileReferenceRequirement {
  sourceConnectionId: string
  kind: LocalFileReferenceKind
  originalPath: string
}

export interface ProfileTransferOsPortConflict {
  sourceConnectionId: string
  localPort: number
}

export interface ClearedLocalFileReference {
  sourceConnectionId: string
  kind: LocalFileReferenceKind
  localPath: string
}

export interface ProfileImportPreviewResult {
  canceled: false
  importToken: string
  envelope: ProfileTransferEnvelopeV1
  preview: ProfileTransferPreview
  requiredReferences: LocalFileReferenceRequirement[]
  /** Entries whose default `add` local.port could not bind on 127.0.0.1 during preview (OS occupancy). */
  osPortConflicts: ProfileTransferOsPortConflict[]
  /** Existing local references that `decision === 'update'` will clear because the import omits them. */
  clearedLocalReferences: ClearedLocalFileReference[]
}

export interface LocalFileReferenceSelection {
  canceled: false
  referenceToken: string
  kind: LocalFileReferenceKind
  path: string
}

export interface ApplyProfileImportInput {
  importToken: string
  decisions: ProfileTransferDecisionMap
  /** Keys are `<sourceConnectionId>:<ssh_config|private_key>`; values are Main-issued tokens. */
  references: Readonly<Record<string, string>>
}

export type ProfileImportResult = ProfileTransferImportResult

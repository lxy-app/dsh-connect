import type { ConnectionPhase, RuntimeConnection, SafeConnectionError } from './connection.js'
import type { ConnectionProfileV1, SaveProfileInput, SaveProfilePatchInput } from './profile.js'
import type {
  CancelledResult,
  SshConfigImportItem,
  SshConfigImportResult,
  SshConfigPreview,
  SshConfigSelection,
} from './ssh-config.js'
import type {
  ApplyProfileImportInput,
  LocalFileReferenceKind,
  LocalFileReferenceSelection,
  ProfileExportResult,
  ProfileImportPreviewResult,
  ProfileImportResult,
} from './profile-transfer-shell.js'

export interface BatchConnectionResult {
  connectionId: string
  ok: boolean
  errorCode?: string
}

export interface ShellRect {
  x: number
  y: number
  width: number
  height: number
}

export type ShellPresentationMode = 'normal' | 'immersive'
export type ShellImmersiveControls = 'expanded' | 'collapsed'

export interface ShellPresentationState {
  mode: ShellPresentationMode
  controls: ShellImmersiveControls
}

export type WorkspaceCommand =
  | { type: 'toggle-sidebar' | 'toggle-immersive' | 'next-tab' | 'previous-tab' | 'open-tab-picker' }
  /** Zero-based index into the ordered visible workspace tabs. */
  | { type: 'select-tab'; index: number }
  /** A Profile was deleted in another window; remove its local projection everywhere. */
  | { type: 'profile-deleted'; connectionId: string }

export interface ShellConnectionSnapshot {
  profile: ConnectionProfileV1
  runtime: RuntimeConnection
  /**
   * Saved profile transport differs from the live runtime's applied profile (e.g. imported update).
   * Link/tunnel is intentionally NOT restarted automatically; user must disconnect/reconnect.
   */
  needsReconnectForProfile?: boolean
  /** Profile snapshot the live runtime is actually using when needsReconnectForProfile is true. */
  runtimeProfile?: ConnectionProfileV1
}

export interface ShellInteractionPrompt {
  promptId: string
  connectionId: string
  kind: 'host_key' | 'auth_secret'
  title: string
  detail: string
  fingerprint?: string
  phase: ConnectionPhase
  generation: number
}

export interface DiagnosticExportResult {
  path: string
  exportedAt: string
}

export interface ShellErrorShape extends SafeConnectionError {}

export type ShellCommand =
  | { type: 'open-switcher' }
  /** Legacy one-based tab index; WorkspaceCommand.select-tab is zero-based instead. */
  | { type: 'select-tab'; index: number }
  | { type: 'previous-tab' }
  | { type: 'next-tab' }
  | { type: 'activate-instance'; connectionId: string }
  | { type: 'clear-active'; connectionId?: string }

export interface ShellWindowContextInfo {
  windowId: number
  initialConnectionId: string | null
  autoSelectOpen: boolean
}

export interface ShellActiveViewOptions {
  /** Keep the logical active identity while temporarily hiding the native view for a Shell overlay. */
  preserveIdentity?: boolean
  /** Prompt identity shown by the current overlay, used to keep the native window title synchronized. */
  modalPromptConnectionId?: string | null
}

export interface DesktopShellApi {
  listConnections(): Promise<ShellConnectionSnapshot[]>
  listInteractionPrompts(): Promise<ShellInteractionPrompt[]>
  connect(connectionId: string): Promise<void>
  disconnect(connectionId: string): Promise<void>
  disconnectMany(connectionIds: string[]): Promise<BatchConnectionResult[]>
  reconnectMany(connectionIds: string[]): Promise<BatchConnectionResult[]>
  reconnectAll(): Promise<BatchConnectionResult[]>
  setActiveView(connectionId: string | null, bounds: ShellRect, options?: ShellActiveViewOptions): Promise<void>
  focusView(connectionId: string): Promise<void>
  /** Opens a new shell window (or focuses the existing owner window when connectionId is already open elsewhere). */
  openWindow?(connectionId?: string | null): Promise<number>
  /** Returns Main-resolved context for THIS shell's window; Renderer never supplies windowId. */
  getWindowContext?(): Promise<ShellWindowContextInfo>
  closeInstanceView(connectionId: string): Promise<void>
  reloadView(connectionId: string): Promise<void>
  setPresentation(state: ShellPresentationState): Promise<ShellPresentationState>
  hibernateView(connectionId: string): Promise<void>
  wakeView(connectionId: string): Promise<void>
  getAutoHibernationTimeout(): Promise<number>
  setAutoHibernationTimeout(timeoutMs: number): Promise<number>
  saveProfile(input: SaveProfileInput | SaveProfilePatchInput): Promise<ConnectionProfileV1>
  deleteProfile(connectionId: string): Promise<void>
  clearWebData(connectionId: string): Promise<void>
  testConnection(input: SaveProfileInput): Promise<void>
  respondHostKey(connectionId: string, promptId: string, decision: 'trust' | 'cancel'): Promise<void>
  respondAuthPrompt(promptId: string, reply: { kind: 'secret'; value: string } | { kind: 'cancel' }): Promise<void>
  exportDiagnostics(): Promise<DiagnosticExportResult>
  selectSshConfigHosts(): Promise<CancelledResult | SshConfigSelection>
  previewSshConfigHosts(selectionToken: string, aliases: string[]): Promise<SshConfigPreview>
  importSshConfigHosts(previewToken: string, items: SshConfigImportItem[]): Promise<SshConfigImportResult[]>
  exportConnectionProfiles(): Promise<CancelledResult | ProfileExportResult>
  previewConnectionProfileImport(): Promise<CancelledResult | ProfileImportPreviewResult>
  selectLocalFileReference(kind: LocalFileReferenceKind): Promise<CancelledResult | LocalFileReferenceSelection>
  applyConnectionProfileImport(input: ApplyProfileImportInput): Promise<ProfileImportResult>
  onConnectionChanged(listener: (snapshot: ShellConnectionSnapshot) => void): () => void
  onInteractionRequired(listener: (prompt: ShellInteractionPrompt) => void): () => void
  onShellCommand(listener: (command: ShellCommand) => void): () => void
  onWorkspaceCommand(listener: (command: WorkspaceCommand) => void): () => void
}

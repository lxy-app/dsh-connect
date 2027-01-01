import type { ConnectionPhase, RuntimeConnection, SafeConnectionError } from './connection.js'
import type { ConnectionProfileV1, SaveProfileInput } from './profile.js'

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
  | { type: 'select-tab'; index: number }

export interface ShellConnectionSnapshot {
  profile: ConnectionProfileV1
  runtime: RuntimeConnection
}

export interface ShellInteractionPrompt {
  promptId: string
  connectionId: string
  kind: 'host_key' | 'auth_secret'
  title: string
  detail: string
  fingerprint?: string
  phase: ConnectionPhase
}

export interface DiagnosticExportResult {
  path: string
  exportedAt: string
}

export interface ShellErrorShape extends SafeConnectionError {}

export interface DesktopShellApi {
  listConnections(): Promise<ShellConnectionSnapshot[]>
  connect(connectionId: string): Promise<void>
  disconnect(connectionId: string): Promise<void>
  setActiveView(connectionId: string | null, bounds: ShellRect, options?: { preserveIdentity?: boolean }): Promise<void>
  focusView(connectionId: string): Promise<void>
  closeInstanceView(connectionId: string): Promise<void>
  setPresentation(state: ShellPresentationState): Promise<ShellPresentationState>
  saveProfile(input: SaveProfileInput): Promise<ConnectionProfileV1>
  deleteProfile(connectionId: string): Promise<void>
  clearWebData(connectionId: string): Promise<void>
  testConnection(input: SaveProfileInput): Promise<void>
  respondHostKey(connectionId: string, promptId: string, decision: 'trust' | 'cancel'): Promise<void>
  respondAuthPrompt(promptId: string, reply: { kind: 'secret'; value: string } | { kind: 'cancel' }): Promise<void>
  exportDiagnostics(): Promise<DiagnosticExportResult>
  onConnectionChanged(listener: (snapshot: ShellConnectionSnapshot) => void): () => void
  onInteractionRequired(listener: (prompt: ShellInteractionPrompt) => void): () => void
  onWorkspaceCommand(listener: (command: WorkspaceCommand) => void): () => void
}

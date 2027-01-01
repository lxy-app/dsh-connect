export interface SshConfigHostSummary {
  alias: string
  line: number
}

export interface SshConfigSelection {
  canceled: false
  selectionToken: string
  configPath: string
  hosts: SshConfigHostSummary[]
  hasIncludes: boolean
  truncated: boolean
}

export interface SshConfigHostPreview {
  alias: string
  hostname: string
  port: number
  user?: string
  /** Effective single-hop ProxyJump when supported by this preview. */
  proxyJump?: string
  supported: boolean
  reasonCode?: string
  addressDuplicate: boolean
}

export interface SshConfigPreview {
  canceled: false
  previewToken: string
  items: SshConfigHostPreview[]
}

export interface SshConfigImportItem {
  alias: string
  displayName: string
  sshPort: number
  remotePort: number
  /** Explicit user override only; omitted means the selected config/User chain remains in effect. */
  user?: string
}

export interface SshConfigImportResult {
  alias: string
  connectionId?: string
  ok: boolean
  errorCode?: string
}

export interface CancelledResult {
  canceled: true
}

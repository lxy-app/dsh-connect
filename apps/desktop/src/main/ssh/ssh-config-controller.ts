import { isPlainRecord, type ConnectionProfileV1, type SaveProfileInput } from '../../shared/profile.js'
import type {
  SshConfigHostPreview,
  SshConfigImportItem,
  SshConfigImportResult,
  SshConfigPreview,
  SshConfigSelection,
} from '../../shared/ssh-config.js'
import { SelectionTokenStore } from '../selection-token-store.js'
import { preflightSshConfig, type ResolvedSshConfig, type SshConfigPreflightOptions } from './openssh-config.js'
import { readSelectedSshConfigHosts, type SshConfigHostListing } from './ssh-config-hosts.js'

interface ProfileConnectionService {
  list(): Array<{ profile: ConnectionProfileV1 }>
  upsertProfileFromInput(input: SaveProfileInput): Promise<ConnectionProfileV1>
}

interface PreviewRecord {
  configPath: string
  items: SshConfigHostPreview[]
  /** Already-imported aliases for this preview, so retries after partial failure never duplicate them. */
  completed: Map<string, string>
}

type Preflight = (
  target: string,
  options: SshConfigPreflightOptions,
) => Promise<ResolvedSshConfig>

function safeReasonCode(error: unknown): string {
  return error instanceof Error && /^[a-z][a-z0-9_]{0,63}$/u.test(error.message) ? error.message : 'profile_invalid'
}

export class SshConfigController {
  private readonly selections = new SelectionTokenStore<{ configPath: string; listing: SshConfigHostListing }>()
  private readonly previews = new SelectionTokenStore<PreviewRecord>()

  constructor(
    private readonly service: ProfileConnectionService,
    private readonly preflight: Preflight = preflightSshConfig,
  ) {}

  async select(configPath: string): Promise<SshConfigSelection> {
    const listing = await readSelectedSshConfigHosts(configPath)
    return {
      canceled: false,
      selectionToken: this.selections.issue({ configPath, listing }),
      configPath,
      hosts: listing.hosts,
      hasIncludes: listing.hasIncludes,
      truncated: listing.truncated,
    }
  }

  async preview(selectionToken: string, aliases: unknown): Promise<SshConfigPreview> {
    const selection = this.selections.get(selectionToken)
    if (selection === undefined) throw new Error('ssh_config_selection_expired')
    if (!Array.isArray(aliases) || aliases.length === 0 || aliases.length > 32) throw new Error('profile_invalid')
    const requested = new Set<string>()
    for (const alias of aliases) {
      if (typeof alias !== 'string' || requested.has(alias) || !selection.listing.hosts.some((host) => host.alias === alias)) {
        throw new Error('profile_invalid')
      }
      requested.add(alias)
    }

    const existing = this.service.list()
    const items: SshConfigHostPreview[] = []
    for (const alias of requested) {
      let resolved: ResolvedSshConfig | undefined
      let reasonCode: string | undefined
      try {
        resolved = await this.preflight(alias, { configPath: selection.configPath })
      } catch (error) {
        reasonCode = safeReasonCode(error)
      }
      const port = resolved?.port ?? 22
      const duplicate = existing.some(({ profile }) =>
        profile.ssh.target === alias && profile.ssh.port === port && profile.remote.port === 3080)
      const item: SshConfigHostPreview = {
        alias,
        hostname: resolved?.hostname ?? alias,
        port,
        supported: resolved !== undefined,
        addressDuplicate: duplicate,
      }
      if (resolved?.user !== undefined) item.user = resolved.user
      if (resolved?.proxyJump !== undefined) item.proxyJump = resolved.proxyJump
      if (reasonCode !== undefined) item.reasonCode = reasonCode
      items.push(item)
    }
    return { canceled: false, previewToken: this.previews.issue({ configPath: selection.configPath, items: [...items], completed: new Map() }), items }
  }

  /**
   * Non-destructive on validation errors and partial failures: `previewToken` is only consumed when
   * every item in the request succeeds. Already-succeeded aliases are returned idempotently from the
   * record (never re-created) so the caller can retry just the failed items with the same token.
   */
  async import(previewToken: string, input: unknown): Promise<SshConfigImportResult[]> {
    const preview = this.previews.get(previewToken)
    if (preview === undefined) throw new Error('ssh_config_preview_expired')
    if (!Array.isArray(input) || input.length === 0 || input.length > preview.items.length) throw new Error('profile_invalid')
    const items = input as SshConfigImportItem[]
    const requested = new Set<string>()
    for (const candidate of items) {
      if (!isPlainRecord(candidate) || typeof candidate.alias !== 'string') throw new Error('profile_invalid')
      const item = candidate as SshConfigImportItem
      if (requested.has(item.alias) || !preview.items.some((candidate) => candidate.alias === item.alias && candidate.supported)) {
        throw new Error('profile_invalid')
      }
      requested.add(item.alias)
    }

    const results: SshConfigImportResult[] = []
    for (const item of items) {
      const alreadyImported = preview.completed.get(item.alias)
      if (alreadyImported !== undefined) {
        results.push({ alias: item.alias, connectionId: alreadyImported, ok: true })
        continue
      }
      try {
        const profile = await this.service.upsertProfileFromInput({
          displayName: item.displayName,
          ssh: {
            target: item.alias,
            port: item.sshPort,
            configPath: preview.configPath,
            authMethod: 'agent',
            ...(item.user !== undefined && item.user !== '' ? { user: item.user } : {}),
          },
          remote: { host: '127.0.0.1', port: item.remotePort },
        })
        preview.completed.set(item.alias, profile.connectionId)
        results.push({ alias: item.alias, connectionId: profile.connectionId, ok: true })
      } catch (error) {
        results.push({ alias: item.alias, ok: false, errorCode: safeReasonCode(error) })
      }
    }
    if (results.every((result) => result.ok)) {
      this.previews.consume(previewToken)
    }
    return results
  }

  shutdown(): void {
    this.selections.clear()
    this.previews.clear()
  }
}

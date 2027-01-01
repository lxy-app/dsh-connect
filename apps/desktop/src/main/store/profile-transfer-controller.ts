import { createServer } from 'node:net'
import type { ConnectionProfileV1 } from '../../shared/profile.js'
import {
  parseProfileTransfer,
  previewProfileTransfer,
  serializeProfileTransfer,
  type ProfileTransferDecisionMap,
  type ProfileTransferEnvelopeV1,
  type ProfileTransferImportResult,
  type ProfileTransferPreview,
} from '../../shared/profile-transfer.js'
import type {
  ApplyProfileImportInput,
  ClearedLocalFileReference,
  LocalFileReferenceKind,
  LocalFileReferenceRequirement,
  LocalFileReferenceSelection,
  ProfileExportResult,
  ProfileImportPreviewResult,
  ProfileTransferOsPortConflict,
} from '../../shared/profile-transfer-shell.js'
import { SelectionTokenStore } from '../selection-token-store.js'
import { preflightSshConfig, type SshConfigPreflightOptions } from '../ssh/openssh-config.js'
import { readProfileTransferText, writeProfileTransferText } from './transfer-file.js'

interface ProfileImportService {
  list(): Array<{ profile: ConnectionProfileV1 }>
  importProfiles(input: unknown, options?: {
    decisions?: ProfileTransferDecisionMap
    preview?: ProfileTransferPreview
  }): Promise<ProfileTransferImportResult>
}

interface ImportRecord {
  envelope: ProfileTransferEnvelopeV1
  preview: ProfileTransferPreview
}

type Preflight = (target: string, options: SshConfigPreflightOptions) => Promise<ResolvedSshConfigLike>
interface ResolvedSshConfigLike { hostname: string }

/** Returns true when 127.0.0.1:<port> can be bound right now. */
export type LoopbackPortProbe = (port: number) => Promise<boolean>

/**
 * Real loopback bind probe on 127.0.0.1:<port>: opens a TCP listener with `exclusive: true`, then closes
 * it immediately. The socket is NOT held after probing, so occupancy between this check and the eventual
 * listener bind on connect is inherently TOCTOU — connect-time bind remains the authoritative check.
 */
export function probeLoopbackPortAvailability(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const server = createServer()
    server.unref()
    let settled = false
    const finish = (available: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      server.removeAllListeners('error')
      server.on('error', () => undefined)
      try {
        server.close(() => resolve(available))
      } catch {
        resolve(available)
      }
      const fallback = setTimeout(() => resolve(available), 250)
      fallback.unref()
    }
    const timer = setTimeout(() => finish(false), 2_000)
    timer.unref()
    server.once('error', () => finish(false))
    try {
      server.listen({ port, host: '127.0.0.1', exclusive: true })
    } catch {
      finish(false)
    }
  })
}

function referenceKey(connectionId: string, kind: LocalFileReferenceKind): string {
  return `${connectionId}:${kind}`
}

export class ProfileTransferController {
  private readonly imports = new SelectionTokenStore<ImportRecord>()
  private readonly references = new SelectionTokenStore<{ kind: LocalFileReferenceKind; path: string }>()

  constructor(
    private readonly service: ProfileImportService,
    private readonly preflight: Preflight = preflightSshConfig,
    private readonly probeLoopbackPort: LoopbackPortProbe = probeLoopbackPortAvailability,
  ) {}

  async export(path: string): Promise<ProfileExportResult> {
    const profiles = this.service.list().map(({ profile }) => profile)
    const exportedAt = new Date().toISOString()
    const content = serializeProfileTransfer(profiles, { exportedAt })
    await writeProfileTransferText(path, content)
    return { canceled: false, path, count: profiles.length, exportedAt }
  }

  async preview(path: string): Promise<ProfileImportPreviewResult> {
    const envelope = parseProfileTransfer(await readProfileTransferText(path))
    const existing = this.service.list().map(({ profile }) => profile)
    const preview = previewProfileTransfer(envelope, existing)
    const requiredReferences = this.requiredReferences(envelope, existing)
    const [osPortConflicts, clearedLocalReferences] = [
      await this.detectOsPortConflicts(envelope, preview),
      this.clearedLocalReferences(envelope, existing),
    ]
    return {
      canceled: false,
      importToken: this.imports.issue({ envelope, preview }),
      envelope,
      preview,
      requiredReferences,
      osPortConflicts,
      clearedLocalReferences,
    }
  }

  selectReference(kind: LocalFileReferenceKind, path: string): LocalFileReferenceSelection {
    if (kind !== 'ssh_config' && kind !== 'private_key') throw new Error('profile_invalid')
    return { canceled: false, referenceToken: this.references.issue({ kind, path }), kind, path }
  }

  async apply(input: ApplyProfileImportInput): Promise<ProfileTransferImportResult> {
    const record = this.imports.get(input.importToken)
    if (record === undefined) throw new Error('profile_import_expired')
    const decisions = input.decisions ?? {}
    const references = input.references ?? {}
    const existing = this.service.list().map(({ profile }) => profile)
    const existingById = new Map(existing.map((profile) => [profile.connectionId, profile]))
    const previewById = new Map(record.preview.items.map((item) => [item.connectionId, item]))
    const envelope: ProfileTransferEnvelopeV1 = {
      ...record.envelope,
      profiles: record.envelope.profiles.map((profile) => ({ ...profile, ssh: { ...profile.ssh } })),
    }
    const usedReferenceTokens = new Set<string>()

    // Fail closed on 'add' items whose fixed local.port is currently occupied on loopback by an OS process.
    // Probe sockets are released immediately (TOCTOU window until real listener bind on connect remains).
    // Thrown before importProfiles and before token consumption, so the user can switch to 'reassign' and retry.
    const probedAddPorts = new Map<number, boolean>()
    for (const entry of envelope.profiles) {
      const previewItem = previewById.get(entry.connectionId)
      const defaultSkip = previewItem?.defaultDecision === 'skip'
      const decision = decisions[entry.connectionId] ?? previewItem?.defaultDecision
      if ((defaultSkip && decisions[entry.connectionId] === undefined) || decision !== 'add') continue
      let available = probedAddPorts.get(entry.local.port)
      if (available === undefined) {
        available = await this.probeLoopbackPort(entry.local.port)
        probedAddPorts.set(entry.local.port, available)
      }
      if (!available) throw new Error('local_port_unavailable')
    }

    for (const entry of envelope.profiles) {
      const previewItem = previewById.get(entry.connectionId)
      const defaultSkip = previewItem?.defaultDecision === 'skip'
      const decision = decisions[entry.connectionId] ?? previewItem?.defaultDecision
      if (defaultSkip && decisions[entry.connectionId] === undefined) continue
      if (decision === 'skip') continue
      const local = existingById.get(entry.connectionId)
      if (entry.ssh.configPath !== undefined && entry.ssh.configPath !== local?.ssh.configPath) {
        const selected = this.reference(entry.connectionId, 'ssh_config', references)
        await this.preflight(entry.ssh.target, {
          configPath: selected.path,
          ...(entry.ssh.user !== undefined ? { user: entry.ssh.user } : {}),
          port: entry.ssh.port,
        })
        entry.ssh = { ...entry.ssh, configPath: selected.path }
        usedReferenceTokens.add(selected.token)
      }
      if (entry.ssh.privateKeyPath !== undefined && entry.ssh.privateKeyPath !== local?.ssh.privateKeyPath) {
        const selected = this.reference(entry.connectionId, 'private_key', references)
        entry.ssh = { ...entry.ssh, privateKeyPath: selected.path }
        usedReferenceTokens.add(selected.token)
      }
    }

    const preview = previewProfileTransfer(envelope, existing)
    const result = await this.service.importProfiles(envelope, { decisions, preview })
    this.imports.consume(input.importToken)
    for (const token of usedReferenceTokens) this.references.consume(token)
    return result
  }

  shutdown(): void {
    this.imports.clear()
    this.references.clear()
  }

  private reference(
    connectionId: string,
    kind: LocalFileReferenceKind,
    references: Readonly<Record<string, string>>,
  ): { token: string; path: string } {
    const token = references[referenceKey(connectionId, kind)]
    if (token === undefined) throw new Error('local_file_reference_required')
    const selected = this.references.get(token)
    if (selected === undefined || selected.kind !== kind) throw new Error('local_file_reference_invalid')
    return { token, path: selected.path }
  }

  private async detectOsPortConflicts(
    envelope: ProfileTransferEnvelopeV1,
    preview: ProfileTransferPreview,
  ): Promise<ProfileTransferOsPortConflict[]> {
    const previewById = new Map(preview.items.map((item) => [item.connectionId, item]))
    const candidates = envelope.profiles
      .filter((entry) => previewById.get(entry.connectionId)?.defaultDecision === 'add')
      .map((entry) => ({ sourceConnectionId: entry.connectionId, localPort: entry.local.port }))
    const uniquePorts = [...new Set(candidates.map((item) => item.localPort))]
    const availability = new Map<number, boolean>()
    await Promise.all(uniquePorts.map(async (port) => {
      availability.set(port, await this.probeLoopbackPort(port))
    }))
    return candidates.filter((item) => availability.get(item.localPort) === false)
  }

  private clearedLocalReferences(
    envelope: ProfileTransferEnvelopeV1,
    existing: readonly ConnectionProfileV1[],
  ): ClearedLocalFileReference[] {
    const existingById = new Map(existing.map((profile) => [profile.connectionId, profile]))
    const cleared: ClearedLocalFileReference[] = []
    for (const entry of envelope.profiles) {
      const local = existingById.get(entry.connectionId)
      if (local === undefined) continue
      if (entry.ssh.configPath === undefined && local.ssh.configPath !== undefined) {
        cleared.push({ sourceConnectionId: entry.connectionId, kind: 'ssh_config', localPath: local.ssh.configPath })
      }
      if (entry.ssh.privateKeyPath === undefined && local.ssh.privateKeyPath !== undefined) {
        cleared.push({ sourceConnectionId: entry.connectionId, kind: 'private_key', localPath: local.ssh.privateKeyPath })
      }
    }
    return cleared
  }

  private requiredReferences(
    envelope: ProfileTransferEnvelopeV1,
    existing: readonly ConnectionProfileV1[],
  ): LocalFileReferenceRequirement[] {
    const existingById = new Map(existing.map((profile) => [profile.connectionId, profile]))
    const required: LocalFileReferenceRequirement[] = []
    for (const entry of envelope.profiles) {
      const local = existingById.get(entry.connectionId)
      if (entry.ssh.configPath !== undefined && entry.ssh.configPath !== local?.ssh.configPath) {
        required.push({ sourceConnectionId: entry.connectionId, kind: 'ssh_config', originalPath: entry.ssh.configPath })
      }
      if (entry.ssh.privateKeyPath !== undefined && entry.ssh.privateKeyPath !== local?.ssh.privateKeyPath) {
        required.push({ sourceConnectionId: entry.connectionId, kind: 'private_key', originalPath: entry.ssh.privateKeyPath })
      }
    }
    return required
  }
}

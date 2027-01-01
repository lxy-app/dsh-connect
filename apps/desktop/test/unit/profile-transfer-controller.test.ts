import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileTransferController } from '../../src/main/store/profile-transfer-controller.js'
import { writeProfileTransferText } from '../../src/main/store/transfer-file.js'
import { createConnectionProfile, type ConnectionProfileV1 } from '../../src/shared/profile.js'
import {
  serializeProfileTransfer,
  type ProfileTransferDecisionMap,
  type ProfileTransferEnvelopeV1,
  type ProfileTransferImportResult,
  type ProfileTransferPreview,
} from '../../src/shared/profile-transfer.js'

const directories = new Set<string>()
const openServers = new Set<Server>()
const sourceId = '11111111-1111-4111-8111-111111111111'
const secondId = '22222222-2222-4222-8222-222222222222'

afterEach(async () => {
  await Promise.allSettled([...openServers].map(async (server) => new Promise<void>((resolve) => server.close(() => resolve()))))
  openServers.clear()
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

function profile(patch: {
  displayName?: string
  connectionId?: string
  localPort?: number
  configPath?: string
  privateKeyPath?: string
  credentialId?: string
} = {}): ConnectionProfileV1 {
  const localPort = patch.localPort ?? 43000
  return createConnectionProfile({
    displayName: patch.displayName ?? '源实例',
    ssh: {
      target: 'dev',
      port: 2222,
      authMethod: patch.privateKeyPath !== undefined ? 'private_key' : 'agent',
      ...(patch.configPath !== undefined ? { configPath: patch.configPath } : {}),
      ...(patch.privateKeyPath !== undefined ? { privateKeyPath: patch.privateKeyPath } : {}),
      ...(patch.credentialId !== undefined ? { credentialId: patch.credentialId } : {}),
    },
    local: { host: '127.0.0.1', port: localPort },
  }, { connectionId: patch.connectionId ?? sourceId, now: '2026-12-31T00:00:00.000Z', allocateLocalPort: () => localPort })
}

class FakeImportService {
  input: unknown
  options: { decisions?: ProfileTransferDecisionMap; preview?: ProfileTransferPreview } | undefined
  constructor(readonly profiles: ConnectionProfileV1[] = []) {}

  list(): Array<{ profile: ConnectionProfileV1 }> {
    return this.profiles.map((profile) => ({ profile }))
  }

  async importProfiles(input: unknown, options?: {
    decisions?: ProfileTransferDecisionMap
    preview?: ProfileTransferPreview
  }): Promise<ProfileTransferImportResult> {
    this.input = input
    this.options = options
    return {
      added: [], updated: [], skipped: [], copied: [], skippedConnectionIds: [], outcomes: [],
      profiles: this.profiles, changed: false,
    }
  }
}

async function transferFile(profiles: ConnectionProfileV1[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-transfer-controller-'))
  directories.add(directory)
  const path = join(directory, 'profiles.json')
  await writeProfileTransferText(path, serializeProfileTransfer(profiles, { exportedAt: '2026-12-31T00:00:00.000Z' }))
  return path
}

async function listenOnFreeLoopbackPort(): Promise<{ server: Server; port: number }> {
  const server = createServer()
  openServers.add(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('expected tcp address')
  return { server, port: address.port }
}

describe('ProfileTransferController', () => {
  it('exports only transfer fields through the bounded private file writer', async () => {
    const service = new FakeImportService([profile({ credentialId: 'local-only-reference', configPath: '/tmp/config' })])
    const controller = new ProfileTransferController(service)
    const directory = await mkdtemp(join(tmpdir(), 'dshc-export-controller-'))
    directories.add(directory)
    const path = join(directory, 'export.json')
    const result = await controller.export(path)
    expect(result.count).toBe(1)
    const parsed = JSON.parse(await readFile(path, 'utf8')) as ProfileTransferEnvelopeV1
    expect(parsed.format).toBe('dsh-desktop-profiles')
    expect(parsed.profiles[0]?.ssh).not.toHaveProperty('credentialId')
    expect(parsed.profiles[0]).not.toHaveProperty('partitionKey')
    expect(parsed.profiles[0]).not.toHaveProperty('lastSafeError')
  })

  it('requires Main-issued replacements for new local file references and consumes tokens after success', async () => {
    const source = profile({ configPath: '/tmp/source-config', privateKeyPath: '/tmp/source-key' })
    const path = await transferFile([source])
    const service = new FakeImportService()
    const preflightCalls: Array<{ target: string; configPath?: string }> = []
    const controller = new ProfileTransferController(service, async (target, options) => {
      preflightCalls.push({ target, configPath: options.configPath })
      return { hostname: 'resolved.example.com' }
    }, async () => true)
    const preview = await controller.preview(path)
    expect(preview.requiredReferences).toEqual([
      { sourceConnectionId: sourceId, kind: 'ssh_config', originalPath: '/tmp/source-config' },
      { sourceConnectionId: sourceId, kind: 'private_key', originalPath: '/tmp/source-key' },
    ])
    await expect(controller.apply({ importToken: preview.importToken, decisions: { [sourceId]: 'add' }, references: {} }))
      .rejects.toThrow('local_file_reference_required')
    expect(service.input).toBeUndefined()

    const config = controller.selectReference('ssh_config', '/tmp/authorized-config')
    const key = controller.selectReference('private_key', '/tmp/authorized-key')
    await controller.apply({
      importToken: preview.importToken,
      decisions: { [sourceId]: 'add' },
      references: { [`${sourceId}:ssh_config`]: config.referenceToken, [`${sourceId}:private_key`]: key.referenceToken },
    })
    const imported = service.input as ProfileTransferEnvelopeV1
    expect(imported.profiles[0]?.ssh.configPath).toBe('/tmp/authorized-config')
    expect(imported.profiles[0]?.ssh.privateKeyPath).toBe('/tmp/authorized-key')
    expect(preflightCalls).toEqual([{ target: 'dev', configPath: '/tmp/authorized-config' }])
    await expect(controller.apply({ importToken: preview.importToken, decisions: {}, references: {} }))
      .rejects.toThrow('profile_import_expired')
  })

  it('allows unchanged local references and rejects a token issued for the wrong kind', async () => {
    const existing = profile({ configPath: '/tmp/config', privateKeyPath: '/tmp/key' })
    const path = await transferFile([existing])
    const service = new FakeImportService([existing])
    const controller = new ProfileTransferController(service, undefined, async () => true)
    const preview = await controller.preview(path)
    expect(preview.requiredReferences).toEqual([])
    await expect(controller.apply({ importToken: preview.importToken, decisions: { [sourceId]: 'update' }, references: {} }))
      .resolves.toMatchObject({ changed: false })

    const changedPath = await transferFile([profile({ configPath: '/tmp/other-config', privateKeyPath: '/tmp/key' })])
    const nextPreview = await controller.preview(changedPath)
    const wrongKind = controller.selectReference('private_key', '/tmp/not-config')
    await expect(controller.apply({
      importToken: nextPreview.importToken,
      decisions: { [sourceId]: 'update' },
      references: { [`${sourceId}:ssh_config`]: wrongKind.referenceToken },
    })).rejects.toThrow('local_file_reference_invalid')
  })

  it('does not access local references for default-skipped duplicate entries', async () => {
    const existing = profile({ configPath: '/tmp/local-config', privateKeyPath: '/tmp/local-key' })
    const imported = profile({ configPath: '/tmp/imported-config', privateKeyPath: '/tmp/imported-key' })
    const path = await transferFile([imported])
    const service = new FakeImportService([existing])
    let preflights = 0
    const controller = new ProfileTransferController(service, async () => {
      preflights += 1
      return { hostname: 'unused' }
    }, async () => true)
    const preview = await controller.preview(path)
    await controller.apply({ importToken: preview.importToken, decisions: {}, references: {} })
    expect(preflights).toBe(0)
    expect(service.options?.decisions).toEqual({})
  })

  it('probes real loopback bind for default-add ports and returns osPortConflicts', async () => {
    const occupied = await listenOnFreeLoopbackPort()
    const secondLocalId = secondId
    const firstEntry = profile({ localPort: occupied.port })
    // Same local.port on a second entry makes the second entry a batch portConflict (defaultDecision undefined).
    const secondEntry = profile({ connectionId: secondLocalId, localPort: occupied.port })
    const path = await transferFile([firstEntry, secondEntry])
    const controller = new ProfileTransferController(new FakeImportService()) // default real loopback probe
    const preview = await controller.preview(path)
    expect(preview.preview.items[0]?.defaultDecision).toBe('add')
    expect(preview.preview.items[1]?.defaultDecision).toBeUndefined()
    expect(preview.osPortConflicts).toEqual([{ sourceConnectionId: sourceId, localPort: occupied.port }])
  })

  it('fails closed on add when OS port is occupied without consuming token, and recovers via reassign', async () => {
    const fixedPort = 45123
    const path = await transferFile([profile({ localPort: fixedPort })])
    let probes = 0
    const probePorts: number[] = []
    const probe = async (port: number): Promise<boolean> => {
      probes += 1
      probePorts.push(port)
      return port !== fixedPort
    }
    const service = new FakeImportService()
    const controller = new ProfileTransferController(service, undefined, probe)
    const preview = await controller.preview(path)
    expect(preview.osPortConflicts).toEqual([{ sourceConnectionId: sourceId, localPort: fixedPort }])
    const probesAfterPreview = probes

    await expect(controller.apply({ importToken: preview.importToken, decisions: { [sourceId]: 'add' }, references: {} }))
      .rejects.toThrow('local_port_unavailable')
    expect(service.input).toBeUndefined()

    // Token was not consumed: user can switch decision to 'reassign' (which does not re-probe the old add port).
    await expect(controller.apply({ importToken: preview.importToken, decisions: { [sourceId]: 'reassign' }, references: {} }))
      .resolves.toMatchObject({ changed: false })
    expect(service.input).toBeDefined()
    expect(probePorts.slice(probesAfterPreview)).toEqual([fixedPort]) // single probe during failed add
  })

  it('does not fail non-add decisions on OS port conflicts and reports cleared local references', async () => {
    const occupiedLocal = profile({ localPort: 45234, configPath: '/tmp/local-config', privateKeyPath: '/tmp/local-key' })
    const imported = profile({ localPort: 45234, connectionId: sourceId, displayName: '外部无路径版本' })
    const path = await transferFile([imported])
    const service = new FakeImportService([occupiedLocal])
    const controller = new ProfileTransferController(service, undefined, async () => false) // everything looks occupied to probe
    const preview = await controller.preview(path)
    // sameId defaults to skip, so default-add probing does not run for this entry.
    expect(preview.osPortConflicts).toEqual([])
    expect(preview.clearedLocalReferences).toEqual([
      { sourceConnectionId: sourceId, kind: 'ssh_config', localPath: '/tmp/local-config' },
      { sourceConnectionId: sourceId, kind: 'private_key', localPath: '/tmp/local-key' },
    ])
    // update preserves local privateKeyPath binding? No: buildUpdatePatch clears absent ones; apply does not probe update ports.
    await expect(controller.apply({ importToken: preview.importToken, decisions: { [sourceId]: 'update' }, references: {} }))
      .resolves.toMatchObject({ changed: false })
  })
})

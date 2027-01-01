import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionService, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import { createConnectionProfile, type ConnectionProfileV1 } from '../../src/shared/profile.js'
import { createProfileTransferEnvelope, previewProfileTransfer } from '../../src/shared/profile-transfer.js'

const directories = new Set<string>()
const sourceId = '11111111-1111-4111-8111-111111111111'

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

function profile(): ConnectionProfileV1 {
  return createConnectionProfile({
    displayName: '导入实例', favorite: true,
    ssh: { target: 'dev', port: 2222, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
  }, { connectionId: sourceId, now: '2026-12-31T00:00:00.000Z', allocateLocalPort: () => 43123 })
}

const unusedMaster: MasterAdapter = {
  startMaster: async () => { throw new Error('not_expected') },
  checkMaster: async () => false,
  createChannel: async () => { throw new Error('not_expected') },
  stopMaster: async () => undefined,
}

describe('ConnectionService profile imports', () => {
  it('publishes newly imported profiles immediately without connecting them', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-import-service-'))
    directories.add(directory)
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const service = new ConnectionService({ store, master: unusedMaster })
    await service.initialize()
    const envelope = createProfileTransferEnvelope([profile()], { exportedAt: '2026-12-31T00:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, [])
    const result = await service.importProfiles(envelope, { decisions: { [sourceId]: 'add' }, preview })
    expect(result.added).toHaveLength(1)
    expect(service.list()).toHaveLength(1)
    expect(service.list()[0]?.runtime.phase).toBe('disconnected')
    expect(service.list()[0]?.profile.favorite).toBe(true)
    expect((await store.get(sourceId)).local.port).toBe(43123)
    await service.shutdown()
  })

  it('does not disconnect or rewrite a default-skipped duplicate', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-import-service-'))
    directories.add(directory)
    const existing = profile()
    const store = new ProfileStore(join(directory, 'profiles.json'), {
      createConnectionId: () => sourceId,
      allocateLocalPort: () => 43123,
    })
    await store.save({
      connectionId: undefined,
      displayName: existing.displayName,
      favorite: existing.favorite,
      ssh: { ...existing.ssh },
      remote: { ...existing.remote },
      local: { ...existing.local },
    })
    const service = new ConnectionService({ store, master: unusedMaster })
    await service.initialize()
    const disconnect = vi.spyOn(service, 'disconnect')
    const before = await store.get(sourceId)
    const envelope = createProfileTransferEnvelope([{ ...existing, displayName: '不应覆盖' }], { exportedAt: '2026-12-31T00:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, [before])
    const result = await service.importProfiles(envelope, { preview })
    expect(result.changed).toBe(false)
    expect(result.skippedConnectionIds).toEqual([sourceId])
    expect(disconnect).not.toHaveBeenCalled()
    expect(service.list()[0]?.profile.displayName).toBe(existing.displayName)
    expect(await store.get(sourceId)).toEqual(before)
    await service.shutdown()
  })
})

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProfileStore, type ProfileStoreOptions } from '../../src/main/store/profile-store.js'
import {
  createConnectionProfile,
  derivePartitionKey,
  isProfileStoreV1,
  type ConnectionProfileV1,
} from '../../src/shared/profile.js'
import {
  PROFILE_TRANSFER_FORMAT,
  ProfileTransferError,
  previewProfileTransfer,
  serializeProfileTransfer,
} from '../../src/shared/profile-transfer.js'

const directories = new Set<string>()
const NOW = '2026-12-30T10:00:00.000Z'
const NOW_LATER = '2026-12-30T12:00:00.000Z'

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

async function createStore(): Promise<ProfileStore> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-profile-store-'))
  directories.add(directory)
  return new ProfileStore(join(directory, 'profiles.json'))
}

async function createStoreFixture(options: ProfileStoreOptions = {}): Promise<{
  store: ProfileStore
  filePath: string
}> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-profile-store-import-'))
  directories.add(directory)
  const filePath = join(directory, 'profiles.json')
  return { store: new ProfileStore(filePath, options), filePath }
}

function uuidFromInt(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

function makeExternalProfile(overrides: Record<string, unknown> = {}): ConnectionProfileV1 {
  const connectionId = (overrides.connectionId as string | undefined) ?? uuidFromInt(500)
  const base = createConnectionProfile({
    displayName: '外部配置',
    ssh: { target: 'external.example.com', port: 22, authMethod: 'agent' },
    local: { host: '127.0.0.1', port: 54500 },
  }, { connectionId, now: NOW })
  const sshOverrides = (overrides.ssh as Record<string, unknown> | undefined) ?? {}
  const localOverrides = (overrides.local as Record<string, unknown> | undefined) ?? {}
  return {
    ...base,
    ...overrides,
    connectionId,
    partitionKey: derivePartitionKey(connectionId),
    ssh: { ...base.ssh, ...sshOverrides } as ConnectionProfileV1['ssh'],
    local: { host: '127.0.0.1', port: base.local.port, ...localOverrides } as ConnectionProfileV1['local'],
  }
}

function createDeterministicOptions(portStart: number, uuidStart: number): ProfileStoreOptions {
  let nextPort = portStart
  let nextUuid = uuidStart
  return {
    allocateLocalPort: () => nextPort++,
    createConnectionId: () => uuidFromInt(nextUuid++),
  }
}

async function readDisk(filePath: string): Promise<string> {
  return readFile(filePath, 'utf8')
}

describe('ProfileStore', () => {
  it('persists a created profile and reloads it with a derived partition', async () => {
    const store = await createStore()
    const profile = await store.save({ displayName: '开发环境', ssh: { target: 'dev.example.com' } })
    expect(profile.partitionKey).toBe(`persist:dshc-instance-${profile.connectionId}`)
    expect(profile.local.port).toBeGreaterThan(0)
    expect(await store.get(profile.connectionId)).toEqual(profile)
  })

  it('rejects local port conflicts on both create and edit', async () => {
    const store = await createStore()
    const first = await store.save({ displayName: 'A', ssh: { target: 'a.example.com' } })
    await expect(store.save({ displayName: 'B', ssh: { target: 'b.example.com' }, local: { port: first.local.port } })).rejects.toThrow('local_port_unavailable')
    const second = await store.save({ displayName: 'B', ssh: { target: 'b.example.com' } })
    await expect(store.save({
      connectionId: second.connectionId,
      displayName: 'B',
      ssh: { target: 'b.example.com' },
      local: { port: first.local.port },
    })).rejects.toThrow('local_port_unavailable')
    expect((await store.list()).map((profile) => profile.connectionId)).toEqual([first.connectionId, second.connectionId])
  })

  it('atomically imports update/keep_both/default-skip/new in one save and returns categorized results', async () => {
    const { store, filePath } = await createStoreFixture(createDeterministicOptions(55001, 9000))
    const a = await store.save({
      displayName: '本机 A',
      group: '旧组',
      ssh: { target: 'a.example.com', port: 22, credentialId: 'local-cred-a' },
      local: { port: 54001 },
    })
    const b = await store.save({ displayName: '本机 B', ssh: { target: 'b.example.com' }, local: { port: 54002 } })
    const c = await store.save({ displayName: '本机 C', ssh: { target: 'c.example.com' }, local: { port: 54003 } })

    const externalA = makeExternalProfile({
      connectionId: a.connectionId,
      displayName: '外部 A 更新',
      ssh: { target: 'a.example.com', port: 2222, authMethod: 'agent' },
      local: { host: '127.0.0.1', port: 54999 }, // must be ignored by update
    })
    const externalB = makeExternalProfile({
      connectionId: b.connectionId,
      displayName: '外部 B 副本',
      ssh: { target: 'b.example.com', port: 22, authMethod: 'agent' },
      local: { host: '127.0.0.1', port: 54998 },
    })
    const externalC = makeExternalProfile({
      connectionId: c.connectionId,
      displayName: '外部 C 不应覆盖',
      ssh: { target: 'c-changed.example.com', port: 22, authMethod: 'agent' },
      local: { host: '127.0.0.1', port: 54003 },
    })
    const brandNewId = uuidFromInt(777)
    const externalNew = makeExternalProfile({
      connectionId: brandNewId,
      displayName: '全新导入',
      ssh: { target: 'brand-new.example.com', port: 22, authMethod: 'agent' },
      local: { host: '127.0.0.1', port: 54010 },
    })

    const json = serializeProfileTransfer([externalA, externalB, externalC, externalNew], { exportedAt: NOW })
    const preview = previewProfileTransfer(json, await store.list())

    const publicSaveSpy = vi.spyOn(store, 'save')
    const atomicFile = (store as unknown as { file: { save: (value: unknown) => Promise<void> } }).file
    const fileSaveSpy = vi.spyOn(atomicFile, 'save')

    const result = await store.importProfiles(json, {
      preview,
      decisions: {
        [a.connectionId]: 'update',
        [b.connectionId]: 'keep_both',
      },
      now: NOW_LATER,
    })

    expect(publicSaveSpy).not.toHaveBeenCalled()
    expect(fileSaveSpy).toHaveBeenCalledTimes(1)
    expect(result.changed).toBe(true)
    expect(result.added).toHaveLength(1)
    expect(result.updated).toHaveLength(1)
    expect(result.copied).toHaveLength(1)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0]).toEqual(c)
    expect(result.skippedConnectionIds).toEqual([c.connectionId])
    expect(result.profiles).toHaveLength(5)
    expect(isProfileStoreV1({ schemaVersion: 1, profiles: result.profiles })).toBe(true)
    expect(result.outcomes.map((outcome) => outcome.status)).toEqual(['updated', 'copied', 'skipped', 'added'])
    expect(result.outcomes[1]?.categories).toContain('sameId')

    const updated = result.updated[0]
    expect(updated?.connectionId).toBe(a.connectionId)
    expect(updated?.partitionKey).toBe(a.partitionKey)
    expect(updated?.local.port).toBe(54001)
    expect(updated?.createdAt).toBe(a.createdAt)
    expect(updated?.profileRevision).toBe(a.profileRevision + 1)
    expect(updated?.ssh.port).toBe(2222)
    expect(updated?.ssh.credentialId).toBe('local-cred-a')
    expect(updated?.updatedAt).toBe(NOW_LATER)

    const copied = result.copied[0]
    expect(copied?.connectionId).not.toBe(b.connectionId)
    // a, b, c seeds consumed uuidFromInt(9000..9002); copy mints the next UUID.
    expect(copied?.connectionId).toBe(uuidFromInt(9003))
    expect(copied?.partitionKey).toBe(derivePartitionKey(copied?.connectionId ?? ''))
    expect(copied?.local.port).toBe(55001) // allocated fresh port, not imported 54998
    expect(copied?.profileRevision).toBe(1)

    const added = result.added[0]
    expect(added?.connectionId).toBe(brandNewId)
    expect(added?.local.port).toBe(54010)
    expect(added?.profileRevision).toBe(1)

    // Independent store instance reads the persisted result from disk.
    const diskReloaded = await new ProfileStore(filePath).list()
    expect(diskReloaded).toEqual(result.profiles)
  })

  it('leaves disk bytes byte-for-byte unchanged when any item is unresolved, invalid, or factory fails', async () => {
    const { store, filePath } = await createStoreFixture(createDeterministicOptions(56001, 9100))
    await store.save({
      displayName: '原配置',
      ssh: { target: 'keep.example.com' },
      local: { port: 54001 },
    })
    const beforeBytes = await readDisk(filePath)
    const beforeProfiles = await store.list()

    const validNew = makeExternalProfile({
      connectionId: uuidFromInt(700),
      displayName: '本来可以新增',
      ssh: { target: 'valid-new.example.com' },
      local: { host: '127.0.0.1', port: 54050 },
    })
    const conflictNew = makeExternalProfile({
      connectionId: uuidFromInt(701),
      displayName: '端口冲突',
      ssh: { target: 'conflict.example.com' },
      local: { host: '127.0.0.1', port: 54001 },
    })

    // 1) Second item unresolved port conflict -> whole batch fails, zero writes.
    const unresolvedJson = serializeProfileTransfer([validNew, conflictNew], { exportedAt: NOW })
    await expect(store.importProfiles(unresolvedJson, { now: NOW_LATER })).rejects.toMatchObject({
      code: 'transfer_decision_required',
      message: 'transfer_decision_required',
    })
    expect(await readDisk(filePath)).toBe(beforeBytes)
    expect(await store.list()).toEqual(beforeProfiles)

    // 2) Disallowed decision on a later item -> whole batch fails, zero writes.
    await expect(store.importProfiles(unresolvedJson, {
      now: NOW_LATER,
      decisions: {
        [conflictNew.connectionId]: 'skip',
        [validNew.connectionId]: 'update',
      },
    })).rejects.toMatchObject({ code: 'transfer_invalid_decision' })
    expect(await readDisk(filePath)).toBe(beforeBytes)

    // 3) Unknown secret field on a later item in raw JSON -> rejected, secret not echoed.
    const secretMarker = 'SECRET_SHOULD_NEVER_APPEAR_12345'
    const secretEnvelope = JSON.stringify({
      format: PROFILE_TRANSFER_FORMAT,
      schemaVersion: 1,
      exportedAt: NOW,
      profiles: [
        JSON.parse(serializeProfileTransfer([validNew], { exportedAt: NOW })).profiles[0],
        { ...JSON.parse(serializeProfileTransfer([validNew], { exportedAt: NOW })).profiles[0], connectionId: uuidFromInt(702), password: secretMarker },
      ],
    })
    try {
      await store.importProfiles(secretEnvelope)
      throw new Error('expected secret field import to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileTransferError)
      expect(error).toMatchObject({ code: 'profile_invalid', message: 'profile_invalid' })
      if (error instanceof Error) {
        expect(error.message).not.toContain(secretMarker)
        expect(JSON.stringify((error as ProfileTransferError).issues)).not.toContain(secretMarker)
      }
    }
    expect(await readDisk(filePath)).toBe(beforeBytes)

    // 4) Failure during UUID allocation after earlier items resolved -> still zero writes.
    let breakUuidFactory = false
    const { store: failingFactoryStore, filePath: failingPath } = await createStoreFixture({
      createConnectionId: () => (breakUuidFactory ? 'broken-uuid-factory' : uuidFromInt(9300)),
      allocateLocalPort: () => 56010,
    })
    const failingSeed = await failingFactoryStore.save({
      displayName: '种子',
      ssh: { target: 'seed.example.com' },
      local: { port: 54001 },
    })
    const sameIdItem = makeExternalProfile({
      connectionId: failingSeed.connectionId,
      ssh: { target: 'seed.example.com' },
    })
    breakUuidFactory = true
    const failingBefore = await readDisk(failingPath)
    await expect(failingFactoryStore.importProfiles(
      serializeProfileTransfer([validNew, sameIdItem], { exportedAt: NOW }),
      {
        decisions: { [validNew.connectionId]: 'skip', [sameIdItem.connectionId]: 'keep_both' },
        now: NOW_LATER,
      },
    )).rejects.toMatchObject({ code: 'profile_invalid' })
    expect(await readDisk(failingPath)).toBe(failingBefore)
  })

  it('does not write to disk when every item is skipped', async () => {
    const { store, filePath } = await createStoreFixture(createDeterministicOptions(57001, 9200))
    const existing = await store.save({
      displayName: '保留即可',
      ssh: { target: 'keep.example.com' },
      local: { port: 54001 },
    })
    const beforeBytes = await readDisk(filePath)

    const sameIdExternal = makeExternalProfile({
      connectionId: existing.connectionId,
      displayName: '不同名但默认跳过',
      ssh: { target: 'keep.example.com' },
    })
    const conflictExternal = makeExternalProfile({
      connectionId: uuidFromInt(710),
      displayName: '冲突显式跳过',
      ssh: { target: 'other.example.com' },
      local: { host: '127.0.0.1', port: 54001 },
    })
    const json = serializeProfileTransfer([sameIdExternal, conflictExternal], { exportedAt: NOW })

    const atomicFile = (store as unknown as { file: { save: (value: unknown) => Promise<void> } }).file
    const fileSaveSpy = vi.spyOn(atomicFile, 'save')
    const result = await store.importProfiles(new TextEncoder().encode(json), {
      decisions: { [conflictExternal.connectionId]: 'skip' },
      now: NOW_LATER,
    })

    expect(result.changed).toBe(false)
    expect(result.skippedConnectionIds).toEqual([existing.connectionId, conflictExternal.connectionId])
    expect(result.skipped).toEqual([existing])
    expect(fileSaveSpy).not.toHaveBeenCalled()
    expect(await readDisk(filePath)).toBe(beforeBytes)
  })

  it('rejects stale previews against latest disk state without writing', async () => {
    const { store, filePath } = await createStoreFixture(createDeterministicOptions(58001, 9300))
    const existing = await store.save({
      displayName: '预览前',
      ssh: { target: 'before.example.com' },
      local: { port: 54001 },
    })

    const updatedExternal = makeExternalProfile({
      connectionId: existing.connectionId,
      displayName: '导入更新',
      ssh: { target: 'updated.example.com' },
      local: { host: '127.0.0.1', port: 54001 },
    })
    const envelope = JSON.parse(serializeProfileTransfer([updatedExternal], { exportedAt: NOW })) as Record<string, unknown>
    const preview = previewProfileTransfer(envelope, await store.list())

    // Concurrent local edit after preview bumps updatedAt/revision.
    await store.save({
      connectionId: existing.connectionId,
      displayName: '并发本地编辑',
      ssh: { target: 'before.example.com' },
    })
    const concurrentBytes = await readDisk(filePath)

    try {
      await store.importProfiles(envelope, {
        preview,
        decisions: { [existing.connectionId]: 'update' },
        now: NOW_LATER,
      })
      throw new Error('expected stale preview to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileTransferError)
      expect(error).toMatchObject({ code: 'transfer_stale_preview', message: 'transfer_stale_preview' })
    }
    expect(await readDisk(filePath)).toBe(concurrentBytes)
    expect((await store.get(existing.connectionId)).displayName).toBe('并发本地编辑')

    // Unrelated profile addition also invalidates baseline preview.
    const newItemExternal = makeExternalProfile({
      connectionId: uuidFromInt(720),
      ssh: { target: 'another-new.example.com' },
      local: { host: '127.0.0.1', port: 54088 },
    })
    const newEnvelope = JSON.parse(serializeProfileTransfer([newItemExternal], { exportedAt: NOW }))
    const freshPreview = previewProfileTransfer(newEnvelope, await store.list())
    await store.save({ displayName: '无关新增', ssh: { target: 'unrelated.example.com' } })
    const afterUnrelatedBytes = await readDisk(filePath)

    await expect(store.importProfiles(newEnvelope, { preview: freshPreview, now: NOW_LATER }))
      .rejects.toMatchObject({ code: 'transfer_stale_preview' })
    expect(await readDisk(filePath)).toBe(afterUnrelatedBytes)

    // Tampered baseline (forged preview object) is also rejected.
    const tamperedPreview = {
      ...freshPreview,
      baseline: freshPreview.baseline.map((item) => ({ ...item, updatedAt: NOW_LATER })),
    }
    await expect(store.importProfiles(newEnvelope, { preview: tamperedPreview, now: NOW_LATER }))
      .rejects.toMatchObject({ code: 'transfer_stale_preview' })
    expect(await readDisk(filePath)).toBe(afterUnrelatedBytes)
  })

  it('serializes concurrent save/delete/importProfiles without deadlock, lost updates or partial batches', async () => {
    const { store } = await createStoreFixture(createDeterministicOptions(59001, 9500))
    const base = await store.save({
      displayName: '常驻',
      ssh: { target: 'base.example.com' },
      local: { port: 54001 },
    })
    const sacrificial = await store.save({
      displayName: '将被并发删除',
      ssh: { target: 'delete-me.example.com' },
      local: { port: 54002 },
    })

    const externalItems = Array.from({ length: 10 }, (_, index) =>
      makeExternalProfile({
        connectionId: uuidFromInt(100 + index),
        displayName: `批量 ${index}`,
        ssh: { target: `batch-${index}.example.com` },
        local: { host: '127.0.0.1', port: 54100 + index },
      }))
    const json = serializeProfileTransfer(externalItems, { exportedAt: NOW })

    const operations: Promise<unknown>[] = [
      store.importProfiles(json, { now: NOW_LATER }),
      store.importProfiles(json, { now: NOW_LATER }),
      store.importProfiles(json, { now: NOW_LATER }),
      ...Array.from({ length: 5 }, (_, index) =>
        store.save({
          displayName: `并发保存 ${index}`,
          ssh: { target: `save-${index}.example.com` },
        })),
      store.save({
        connectionId: base.connectionId,
        displayName: '常驻并发更新',
        ssh: { target: 'base.example.com' },
      }),
      store.delete(sacrificial.connectionId),
    ]

    let timeoutHandle: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(new Error('concurrent_import_deadlock_timeout')), 5000)
    })
    try {
      const settled = await Promise.race([Promise.all(operations), timeout])
      const importResults = settled.slice(0, 3) as Array<{ added: ConnectionProfileV1[] }>
      const totalAddedAcrossImports = importResults.reduce((sum, item) => sum + item.added.length, 0)
      expect(totalAddedAcrossImports).toBe(10) // exactly one import batch added all 10; others saw sameId and skipped
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle)
    }

    const finalList = await store.list()
    expect(isProfileStoreV1({ schemaVersion: 1, profiles: finalList })).toBe(true)
    // base + sacrificial - sacrificial + 10 imported + 5 saved = 16
    expect(finalList).toHaveLength(16)
    for (const item of externalItems) {
      expect(finalList.filter((p) => p.connectionId === item.connectionId)).toHaveLength(1)
    }
    expect(finalList.some((p) => p.connectionId === sacrificial.connectionId)).toBe(false)
    expect(finalList.find((p) => p.connectionId === base.connectionId)?.displayName).toBe('常驻并发更新')
  })
})

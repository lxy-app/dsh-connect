import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConnectionService,
  type InstanceViewManager,
  type MasterAdapter,
} from '../../src/main/connection/connection-service.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import type { RuntimeConnection } from '../../src/shared/connection.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups].map(async (cleanup) => cleanup())
  cleanups.clear()
  await Promise.allSettled(tasks)
})

function fakeMaster(): MasterAdapter {
  return {
    startMaster: async () => ({ pid: 4242, controlPath: '/tmp/dshc-test/master.sock' }),
    checkMaster: async () => true,
    createChannel: async () => { throw new Error('channel_not_expected') },
    stopMaster: async () => undefined,
  }
}

async function createHarness(options: { withViews?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-remove-profile-'))
  const store = new ProfileStore(join(directory, 'profiles.json'))
  const clearWebData = vi.fn(async (_profile: ConnectionProfileV1): Promise<void> => undefined)
  const views: InstanceViewManager = {
    create: vi.fn(async () => 101),
    reload: vi.fn(async () => undefined),
    destroy: vi.fn(async () => undefined),
    clearWebData,
    setActive: vi.fn(async () => undefined),
  }
  const service = new ConnectionService({
    store,
    master: fakeMaster(),
    ...(options.withViews === false ? {} : { views }),
  })
  cleanups.add(async () => service.shutdown())
  cleanups.add(async () => rm(directory, { recursive: true, force: true }))
  await service.initialize()

  const target = await store.save({
    displayName: '待删除实例',
    ssh: { target: 'target.invalid', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    reconnect: { enabled: false, maxAttempts: 0 },
  })
  const other = await store.save({
    displayName: '保留实例',
    ssh: { target: 'other.invalid', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    reconnect: { enabled: false, maxAttempts: 0 },
  })
  await service.upsertProfile(target)
  await service.upsertProfile(other)
  return { directory, store, views, clearWebData, service, target, other }
}

describe('ConnectionService.removeProfile', () => {
  it('runs disconnect -> clearWebData -> store.delete in order, cleans memory/disk, and leaves other instances untouched', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const order: string[] = []
    const originalDisconnect = service.disconnect.bind(service)
    const disconnectSpy = vi.spyOn(service, 'disconnect').mockImplementation(async (connectionId) => {
      order.push(`disconnect:${connectionId}`)
      await originalDisconnect(connectionId)
    })
    clearWebData.mockImplementation(async (profile) => {
      order.push(`clearWebData:${profile.connectionId}`)
    })
    const originalDelete = store.delete.bind(store)
    const deleteSpy = vi.spyOn(store, 'delete').mockImplementation(async (connectionId) => {
      order.push(`store.delete:${connectionId}`)
      return originalDelete(connectionId)
    })

    await expect(service.removeProfile(target.connectionId)).resolves.toBeUndefined()

    expect(order).toEqual([
      `disconnect:${target.connectionId}`,
      `clearWebData:${target.connectionId}`,
      `store.delete:${target.connectionId}`,
    ])
    expect(disconnectSpy.mock.calls.map((call) => call[0])).toEqual([target.connectionId])
    expect(clearWebData).toHaveBeenCalledTimes(1)
    expect(clearWebData).toHaveBeenCalledWith(expect.objectContaining({
      connectionId: target.connectionId,
      partitionKey: target.partitionKey,
    }))
    expect(deleteSpy.mock.calls.map((call) => call[0])).toEqual([target.connectionId])

    // Target removed from memory and store; other instance keeps its profile, runtime, and Web data.
    expect(service.list().map((item) => item.profile.connectionId)).toEqual([other.connectionId])
    expect((await store.list()).map((profile) => profile.connectionId)).toEqual([other.connectionId])
    expect(service.list()[0]?.profile.displayName).toBe('保留实例')
  })

  it('maps disconnect failure to profile_disconnect_failed with cause, skips later stages, and allows retry', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const cause = new Error('listener_close_boom')
    const disconnectSpy = vi.spyOn(service, 'disconnect').mockRejectedValueOnce(cause)
    const deleteSpy = vi.spyOn(store, 'delete')

    await expect(service.removeProfile(target.connectionId)).rejects.toMatchObject({
      message: 'profile_disconnect_failed',
      cause,
    })

    expect(disconnectSpy).toHaveBeenCalledTimes(1)
    expect(disconnectSpy).toHaveBeenCalledWith(target.connectionId)
    expect(clearWebData).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(service.list().map((item) => item.profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )
    expect((await store.list()).map((profile) => profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )

    // Per-connection action queue is not poisoned by a failed removal; a retry can succeed.
    await expect(service.removeProfile(target.connectionId)).resolves.toBeUndefined()
    expect(service.list().map((item) => item.profile.connectionId)).toEqual([other.connectionId])
    expect((await store.list()).map((profile) => profile.connectionId)).toEqual([other.connectionId])
  })

  it('maps clearWebData failure to profile_web_data_clear_failed with cause after disconnect, and skips store.delete and memory cleanup', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const order: string[] = []
    const originalDisconnect = service.disconnect.bind(service)
    const disconnectSpy = vi.spyOn(service, 'disconnect').mockImplementation(async (connectionId) => {
      order.push('disconnect')
      await originalDisconnect(connectionId)
    })
    const cause = new Error('partition_clear_boom')
    clearWebData.mockImplementationOnce(async () => {
      order.push('clearWebData')
      throw cause
    })
    const deleteSpy = vi.spyOn(store, 'delete')

    await expect(service.removeProfile(target.connectionId)).rejects.toMatchObject({
      message: 'profile_web_data_clear_failed',
      cause,
    })

    expect(order).toEqual(['disconnect', 'clearWebData'])
    expect(disconnectSpy).toHaveBeenCalledWith(target.connectionId)
    expect(clearWebData).toHaveBeenCalledTimes(1)
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(service.list().map((item) => item.profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )
    expect((await store.list()).map((profile) => profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )
  })

  it('maps store.delete failure to profile_store_delete_failed with cause after disconnect+clearWebData, and skips memory cleanup', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const order: string[] = []
    const originalDisconnect = service.disconnect.bind(service)
    vi.spyOn(service, 'disconnect').mockImplementation(async (connectionId) => {
      order.push('disconnect')
      await originalDisconnect(connectionId)
    })
    clearWebData.mockImplementation(async () => {
      order.push('clearWebData')
    })
    const cause = new Error('profile_file_write_boom')
    const deleteSpy = vi.spyOn(store, 'delete').mockImplementationOnce(async () => {
      order.push('store.delete')
      throw cause
    })

    await expect(service.removeProfile(target.connectionId)).rejects.toMatchObject({
      message: 'profile_store_delete_failed',
      cause,
    })

    expect(order).toEqual(['disconnect', 'clearWebData', 'store.delete'])
    expect(clearWebData).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    // In-memory profile/runtime cleanup must NOT run when store.delete fails.
    expect(service.list().map((item) => item.profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )
    expect((await store.list()).map((profile) => profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )

    // Retry succeeds cleanly once store.delete recovers.
    await expect(service.removeProfile(target.connectionId)).resolves.toBeUndefined()
    expect(service.list().map((item) => item.profile.connectionId)).toEqual([other.connectionId])
    expect((await store.list()).map((profile) => profile.connectionId)).toEqual([other.connectionId])
  })

  it('keeps profile_not_found before entering any deletion stage when the profile does not exist', async () => {
    const { store, clearWebData, service } = await createHarness()
    const missingId = '11111111-1111-4111-8111-111111111111'
    const disconnectSpy = vi.spyOn(service, 'disconnect')
    const deleteSpy = vi.spyOn(store, 'delete')

    await expect(service.removeProfile(missingId)).rejects.toMatchObject({ message: 'profile_not_found' })
    expect(disconnectSpy).not.toHaveBeenCalled()
    expect(clearWebData).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
  })

  it('treats a store profile_not_found after disconnect as an idempotent concurrent deletion', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const deleteSpy = vi.spyOn(store, 'delete').mockRejectedValue(new Error('profile_not_found'))

    await expect(service.removeProfile(target.connectionId)).resolves.toBeUndefined()

    expect(clearWebData).toHaveBeenCalledTimes(1)
    expect(deleteSpy).toHaveBeenCalledWith(target.connectionId)
    expect(service.list().map((item) => item.profile.connectionId)).toEqual([other.connectionId])
  })

  it('fails closed when disconnect resolves without reaching disconnected or releasing the listener', async () => {
    const { store, clearWebData, service, target, other } = await createHarness()
    const internals = service as unknown as { runtimes: Map<string, RuntimeConnection> }
    const current = internals.runtimes.get(target.connectionId)
    if (current === undefined) throw new Error('test_runtime_missing')
    internals.runtimes.set(target.connectionId, { ...current, phase: 'disconnecting' })
    const disconnectSpy = vi.spyOn(service, 'disconnect').mockResolvedValue(undefined)
    const deleteSpy = vi.spyOn(store, 'delete')

    await expect(service.removeProfile(target.connectionId)).rejects.toMatchObject({
      message: 'profile_disconnect_failed',
    })

    expect(disconnectSpy).toHaveBeenCalledWith(target.connectionId)
    expect(clearWebData).not.toHaveBeenCalled()
    expect(deleteSpy).not.toHaveBeenCalled()
    expect(service.list().map((item) => item.profile.connectionId).sort()).toEqual(
      [target.connectionId, other.connectionId].sort(),
    )
  })

  it('removes the profile when views (and clearWebData) are not configured', async () => {
    const { store, service, target, other } = await createHarness({ withViews: false })
    await expect(service.removeProfile(target.connectionId)).resolves.toBeUndefined()
    expect(service.list().map((item) => item.profile.connectionId)).toEqual([other.connectionId])
    expect((await store.list()).map((profile) => profile.connectionId)).toEqual([other.connectionId])
  })
})

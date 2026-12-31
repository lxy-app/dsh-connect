import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProfileStore } from '../../src/main/store/profile-store.js'

const directories = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

async function createStore(): Promise<ProfileStore> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-profile-store-'))
  directories.add(directory)
  return new ProfileStore(join(directory, 'profiles.json'))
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
})

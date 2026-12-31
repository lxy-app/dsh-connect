import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import {
  createConnectionProfile,
  parseProfileStoreV1,
  updateConnectionProfile,
  type ConnectionProfileV1,
  type ProfileStoreV1,
  type SaveProfileInput,
} from '../../shared/profile.js'
import { AtomicJsonFile } from './atomic-json-file.js'

async function allocateFreePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('local_port_allocation_failed')
  const { port } = address
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error === undefined ? resolve() : reject(error))
  })
  return port
}

export class ProfileStore {
  private readonly file: AtomicJsonFile<ProfileStoreV1>
  private mutationQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    this.file = new AtomicJsonFile(filePath, () => ({ schemaVersion: 1, profiles: [] }), parseProfileStoreV1)
  }

  async list(): Promise<ConnectionProfileV1[]> {
    const store = await this.file.load()
    return store.profiles
  }

  async get(connectionId: string): Promise<ConnectionProfileV1> {
    const profile = (await this.list()).find((candidate) => candidate.connectionId === connectionId)
    if (profile === undefined) throw new Error('profile_not_found')
    return profile
  }

  async save(input: SaveProfileInput): Promise<ConnectionProfileV1> {
    let result: ConnectionProfileV1 | undefined
    await this.mutate(async () => {
      const store = await this.file.load()
      if (input.connectionId !== undefined) {
        const index = store.profiles.findIndex((profile) => profile.connectionId === input.connectionId)
        if (index < 0) throw new Error('profile_not_found')
        const existing = store.profiles[index]
        if (existing === undefined) throw new Error('profile_not_found')
        result = updateConnectionProfile(existing, input)
        if (store.profiles.some((profile) => profile.connectionId !== result?.connectionId && profile.local.port === result?.local.port)) {
          throw new Error('local_port_unavailable')
        }
        store.profiles[index] = result
      } else {
        const localPort = input.local?.port ?? await this.allocateUniquePort(store.profiles)
        result = createConnectionProfile({ ...input, local: { host: '127.0.0.1', port: localPort } }, {
          createConnectionId: () => randomUUID(),
        })
        if (store.profiles.some((profile) => profile.local.port === result?.local.port)) {
          throw new Error('local_port_unavailable')
        }
        store.profiles.push(result)
      }
      await this.file.save(store)
    })
    if (result === undefined) throw new Error('profile_save_failed')
    return result
  }

  async delete(connectionId: string): Promise<ConnectionProfileV1> {
    let removed: ConnectionProfileV1 | undefined
    await this.mutate(async () => {
      const store = await this.file.load()
      const index = store.profiles.findIndex((profile) => profile.connectionId === connectionId)
      if (index < 0) throw new Error('profile_not_found')
      const [profile] = store.profiles.splice(index, 1)
      if (profile === undefined) throw new Error('profile_not_found')
      await this.file.save(store)
      removed = profile
    })
    if (removed === undefined) throw new Error('profile_not_found')
    return removed
  }

  private async mutate(task: () => Promise<void>): Promise<void> {
    this.mutationQueue = this.mutationQueue.catch(() => undefined).then(task)
    return this.mutationQueue
  }

  private async allocateUniquePort(profiles: ConnectionProfileV1[]): Promise<number> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const port = await allocateFreePort()
      if (!profiles.some((profile) => profile.local.port === port)) return port
    }
    throw new Error('local_port_allocation_failed')
  }
}

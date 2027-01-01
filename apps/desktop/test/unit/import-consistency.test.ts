import { once } from 'node:events'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionService, type InstanceViewManager, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import type { SupervisorChannel } from '../../src/main/ssh/loopback-listener.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import type { ConnectionProfileV1, SaveProfileInput } from '../../src/shared/profile.js'
import { createProfileTransferEnvelope, previewProfileTransfer } from '../../src/shared/profile-transfer.js'
import type { ShellConnectionSnapshot, ShellRect } from '../../src/shared/shell-contract.js'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(tasks.map(async (cleanup) => cleanup()))
})

async function startCountingDshFixture(): Promise<{ server: HttpServer; port: number; requestCount: () => number }> {
  let count = 0
  const server = createHttpServer((request, response) => {
    count += 1
    const pairing = request.url === '/pairing/client.js'
    const body = pairing
      ? '/* pairing client fixture */ function startPairing() {}'
      : '<html><body><dsh-device-pairing></dsh-device-pairing><form id="token-form"></form></body></html>'
    response.writeHead(pairing ? 200 : 401, pairing ? { 'content-type': 'text/javascript; charset=utf-8' } : {
      'content-type': 'text/html; charset=utf-8',
      'accept-ch': 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List',
      'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    })
    response.end(body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  return { server, port: address.port, requestCount: () => count }
}

function channelTo(port: number): SupervisorChannel {
  const upstream: Socket = connect(port, '127.0.0.1')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.on('data', (chunk: Buffer) => { if (!upstream.write(chunk)) stdin.pause() })
  upstream.on('drain', () => stdin.resume())
  upstream.on('data', (chunk: Buffer) => { if (!stdout.write(chunk)) upstream.pause() })
  stdout.on('drain', () => upstream.resume())
  stdin.on('end', () => upstream.end())
  upstream.on('end', () => stdout.end())
  return {
    stdin, stdout, stderr,
    kill: () => { stdin.destroy(); stdout.destroy(); stderr.destroy(); upstream.destroy() },
  }
}

class LiveViews implements InstanceViewManager {
  live = new Map<number, { connectionId: string; generation: number }>()
  nextId = 50
  createCalls = 0

  async create(_profile: ConnectionProfileV1, generation: number, _url: string): Promise<number> {
    this.createCalls += 1
    this.nextId += 1
    this.live.set(this.nextId, { connectionId: _profile.connectionId, generation })
    return this.nextId
  }

  async destroy(_connectionId: string, webContentsId?: number): Promise<void> {
    if (webContentsId !== undefined) this.live.delete(webContentsId)
  }

  async reload(_connectionId: string, _webContentsId: number, _generation: number): Promise<void> {}

  async clearWebData(_profile: ConnectionProfileV1): Promise<void> {}
  async setActive(_id: string | null, _bounds: ShellRect): Promise<void> {}
}

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-import-consistency-'))
  const store = new ProfileStore(join(directory, 'profiles.json'))
  const views = new LiveViews()
  let masterStarts = 0
  let masterStops = 0
  const master: MasterAdapter = {
    startMaster: async () => { masterStarts += 1; return { pid: 5150, controlPath: '/tmp/dshc-imp-cons/master.sock' } },
    checkMaster: async () => true,
    createChannel: async (profile) => channelTo(profile.remote.port),
    stopMaster: async () => { masterStops += 1 },
  }
  const snapshots: ShellConnectionSnapshot[] = []
  let serviceRef: ConnectionService | undefined
  const service = new ConnectionService({
    store, master, views,
    onSnapshot: (snapshot) => {
      const inList = serviceRef?.list().find((item) => item.profile.connectionId === snapshot.profile.connectionId)
      if (inList !== undefined) expect(inList.profile.profileRevision).toBe(snapshot.profile.profileRevision)
      snapshots.push(snapshot)
    },
  })
  serviceRef = service
  cleanups.add(async () => service.shutdown())
  cleanups.add(async () => { await rm(directory, { recursive: true, force: true }) })
  await service.initialize()
  return { service, store, views, snapshots, masterStats: () => ({ starts: masterStarts, stops: masterStops }) }
}

async function trackFixture(fixture: { server: HttpServer }): Promise<void> {
  cleanups.add(async () => {
    if (fixture.server.listening) await new Promise<void>((resolve) => fixture.server.close(() => resolve()))
  })
}

function makeEnvelopeTarget(profile: ConnectionProfileV1, newRemotePort: number, newSshTarget: string): ConnectionProfileV1 {
  return {
    ...profile,
    ssh: { ...profile.ssh, target: newSshTarget },
    remote: { ...profile.remote, port: newRemotePort },
  }
}

describe('ConnectionService importProfiles atomic memory alignment and no auto-connect', () => {
  it('import update on active ready connection never auto-connects/restarts, keeps runtime resources and flags runtimeProfile', async () => {
    const fixtureA = await startCountingDshFixture()
    const fixtureB = await startCountingDshFixture()
    await trackFixture(fixtureA)
    await trackFixture(fixtureB)
    const { service, store, views, masterStats } = await setup()

    const saved = await service.upsertProfileFromInput({
      displayName: '活动实例',
      ssh: { target: 'old-target.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
      reconnect: { enabled: true, maxAttempts: 2 },
    } as SaveProfileInput)
    await service.connect(saved.connectionId)
    const before = service.list()[0]
    expect(before?.runtime.phase).toBe('ready')
    expect(before?.runtime.viewState).toBe('active')
    const beforeGen = before?.runtime.generation
    const beforeWc = before?.runtime.webContentsId
    const requestsBeforeImportB = fixtureB.requestCount()
    expect(fixtureA.requestCount()).toBeGreaterThan(0)
    expect(masterStats()).toEqual({ starts: 1, stops: 0 })

    // Imported envelope carries same connectionId with NEW ssh target and NEW remote port.
    const importedCandidate = makeEnvelopeTarget(before!.profile, fixtureB.port, 'new-target.invalid')
    const envelope = createProfileTransferEnvelope([importedCandidate], { exportedAt: '2026-12-31T13:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, await store.list())
    const result = await service.importProfiles(envelope, { decisions: { [saved.connectionId]: 'update' }, preview })

    expect(result.updated.length).toBe(1)
    const after = service.list().find((s) => s.profile.connectionId === saved.connectionId)
    const onDisk = await store.get(saved.connectionId)
    expect(after?.profile).toEqual(onDisk)
    expect(after?.profile.profileRevision).toBeGreaterThan(before!.profile.profileRevision)
    // Runtime resources, generation, view handle and tunnel all preserved — no auto reconnect/disconnect.
    expect(after?.runtime.phase).toBe('ready')
    expect(after?.runtime.generation).toBe(beforeGen)
    expect(after?.runtime.webContentsId).toBe(beforeWc)
    expect(after?.runtime.tunnel).toEqual(before?.runtime.tunnel)
    expect(after?.runtime.localOrigin).toBe(before?.runtime.localOrigin)
    expect(masterStats()).toEqual({ starts: 1, stops: 0 })
    expect(views.createCalls).toBe(1)
    // Truthful snapshot: old live target in runtimeProfile, saved new target in profile, explicit flag.
    expect(after?.needsReconnectForProfile).toBe(true)
    expect(after?.runtimeProfile?.remote.port).toBe(fixtureA.port)
    expect(after?.runtimeProfile?.ssh.target).toBe('old-target.invalid')
    expect(after?.profile.remote.port).toBe(fixtureB.port)
    expect(fixtureB.requestCount()).toBe(requestsBeforeImportB) // zero network requests to new target during import!

    // User explicit disconnect + connect applies new target and clears stale flag; channels hit fixtureB.
    await service.disconnect(saved.connectionId)
    expect(service.list()[0]?.needsReconnectForProfile).toBeUndefined()
    await service.connect(saved.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('ready')
    expect(service.list()[0]?.needsReconnectForProfile).toBeUndefined()
    expect(fixtureB.requestCount()).toBeGreaterThan(requestsBeforeImportB)
    expect(masterStats().starts).toBeGreaterThanOrEqual(2)
  })

  it('import update on disconnected profile updates saved profile but never connects it', async () => {
    const fixtureA = await startCountingDshFixture()
    await trackFixture(fixtureA)
    const { service, store, masterStats } = await setup()
    const saved = await service.upsertProfileFromInput({
      displayName: '关闭实例',
      ssh: { target: 'closed-a.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
    } as SaveProfileInput)

    const candidate = makeEnvelopeTarget(saved, fixtureA.port, 'closed-b.invalid')
    const envelope = createProfileTransferEnvelope([candidate], { exportedAt: '2026-12-31T14:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, await store.list())
    await service.importProfiles(envelope, { decisions: { [saved.connectionId]: 'update' }, preview })

    const current = service.list()[0]
    expect(current?.profile.ssh.target).toBe('closed-b.invalid')
    expect(current?.profile).toEqual(await store.get(saved.connectionId))
    expect(current?.runtime.phase).toBe('disconnected')
    expect(current?.runtime.desiredState).toBe('disconnected')
    expect(current?.needsReconnectForProfile).toBeUndefined()
    expect(masterStats().starts).toBe(0)
    expect(fixtureA.requestCount()).toBe(0)
  })

  it('store rejection before commit leaves memory identical to disk and keeps previews usable afterwards', async () => {
    const fixtureA = await startCountingDshFixture()
    await trackFixture(fixtureA)
    const { service, store, snapshots } = await setup()
    const saved = await service.upsertProfileFromInput({
      displayName: '原始名称',
      ssh: { target: 'orig.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
    } as SaveProfileInput)
    const beforeMemory = service.list().map((s) => s.profile)
    const beforeSnapshots = snapshots.length

    // Disallowed decision triggers store-side failure before any file.save.
    const candidate = makeEnvelopeTarget(saved, fixtureA.port, 'rejected.invalid')
    const envelope = createProfileTransferEnvelope([candidate], { exportedAt: '2026-12-31T15:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, await store.list())
    await expect(service.importProfiles(envelope, {
      decisions: { [saved.connectionId]: 'add' as never },
      preview,
    })).rejects.toBeDefined()

    expect(service.list().map((s) => s.profile)).toEqual(beforeMemory)
    expect(await store.list()).toEqual(beforeMemory)
    expect(snapshots.length).toBe(beforeSnapshots) // no false committed snapshots pushed on failed import

    // A fresh preview still works (not "permanently stale").
    const freshPreview = previewProfileTransfer(envelope, await store.list())
    const ok = await service.importProfiles(envelope, { decisions: { [saved.connectionId]: 'update' }, preview: freshPreview })
    expect(ok.changed).toBe(true)
    expect(service.list()[0]?.profile.ssh.target).toBe('rejected.invalid')
    expect(service.list()[0]?.profile).toEqual(await store.get(saved.connectionId))
  })

  it('aligns memory from authoritative store.list() even when an external store write lands between import and sync', async () => {
    const fixtureA = await startCountingDshFixture()
    await trackFixture(fixtureA)
    const { service, store } = await setup()
    const savedA = await service.upsertProfileFromInput({
      displayName: 'A', ssh: { target: 'a.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
    } as SaveProfileInput)
    const savedB = await service.upsertProfileFromInput({
      displayName: 'B', ssh: { target: 'b.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
    } as SaveProfileInput)

    // Simulate external store write committed right AFTER store.importProfiles finishes and BEFORE service sync.
    const originalImport = store.importProfiles.bind(store)
    let injected = false
    store.importProfiles = async (input: unknown, options?: Parameters<ProfileStore['importProfiles']>[1]) => {
      const res = await originalImport(input, options)
      if (!injected) {
        injected = true
        await store.save({ connectionId: savedB.connectionId, displayName: 'B-外部并发写' })
      }
      return res
    }

    const candidate = makeEnvelopeTarget(savedA, fixtureA.port, 'a-imported.invalid')
    const envelope = createProfileTransferEnvelope([candidate], { exportedAt: '2026-12-31T16:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, await store.list())
    const result = await service.importProfiles(envelope, { decisions: { [savedA.connectionId]: 'update' }, preview })
    store.importProfiles = originalImport

    expect(result).toBeDefined() // import resolves reflecting committed state, no post-commit stale error
    const diskProfiles = (await store.list()).slice().sort((a, b) => a.connectionId.localeCompare(b.connectionId))
    const memProfiles = service.list().map((s) => s.profile).sort((a, b) => a.connectionId.localeCompare(b.connectionId))
    expect(memProfiles).toEqual(diskProfiles)
    expect(memProfiles.find((p) => p.connectionId === savedB.connectionId)?.displayName).toBe('B-外部并发写')
  })

  it('concurrent importProfiles and metadata saves all fulfill without stale-after-commit errors and stay disk-equal', async () => {
    const fixtureA = await startCountingDshFixture()
    await trackFixture(fixtureA)
    const { service, store } = await setup()
    const saved = await service.upsertProfileFromInput({
      displayName: '并发目标', ssh: { target: 'before-import.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: fixtureA.port },
    } as SaveProfileInput)

    const candidate = makeEnvelopeTarget(saved, fixtureA.port, 'after-import.invalid')
    const envelope = createProfileTransferEnvelope([candidate], { exportedAt: '2026-12-31T17:00:00.000Z' })
    const preview = previewProfileTransfer(envelope, await store.list())

    // Start importProfiles first so it acquires the profile write lock before queued metadata saves.
    const importPromise = service.importProfiles(envelope, { decisions: { [saved.connectionId]: 'update' }, preview })
    const concurrentMetadataSaves = [1, 2, 3, 4, 5].map(async (round) => {
      await service.upsertProfileFromInput({
        connectionId: saved.connectionId,
        group: `并发组${round}`,
        // Omit profileRevision optimistic lock (optional for metadata callers) to stress updatedAt/store races.
      } as SaveProfileInput)
    })

    const [importResult] = await Promise.all([importPromise, ...concurrentMetadataSaves])
    expect(importResult.updated).toHaveLength(1)

    const diskProfiles = (await store.list()).slice().sort((a, b) => a.connectionId.localeCompare(b.connectionId))
    const memoryProfiles = service.list().map((s) => s.profile).sort((a, b) => a.connectionId.localeCompare(b.connectionId))
    expect(memoryProfiles).toEqual(diskProfiles)
    expect(memoryProfiles[0]?.ssh.target).toBe('after-import.invalid')
    expect(memoryProfiles[0]?.group).toBe('并发组5')
    // Memory and disk profileRevision and updatedAt match exactly (no half-applied import or lost update).
    expect(memoryProfiles[0]?.profileRevision).toBe(diskProfiles[0]?.profileRevision)
    expect(memoryProfiles[0]?.updatedAt).toBe(diskProfiles[0]?.updatedAt)
  })
})

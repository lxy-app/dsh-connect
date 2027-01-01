import { once } from 'node:events'
import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer, connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectionService, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import { LoopbackListener, type SupervisorChannel } from '../../src/main/ssh/loopback-listener.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import { reduceConnection } from '../../src/main/connection/connection-machine.js'
import type { SaveProfileInput, SaveProfilePatchInput } from '../../src/shared/profile.js'
import type { ShellConnectionSnapshot, ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(tasks.map(async (cleanup) => cleanup()))
})

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}_timeout_after_${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function flush(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function fakeDshResponse(path: string): { status: number; headers: Record<string, string>; body: string } {
  if (path === '/pairing/client.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: '/* pairing client fixture */ function startPairing() {}' }
  }
  return {
    status: 401,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'accept-ch': 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List',
      'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    },
    body: '<html><body><dsh-device-pairing></dsh-device-pairing><form id="token-form"></form></body></html>',
  }
}

type FixtureMode = 'ok' | 'unreachable' | 'hang'

async function startControllableFixture(): Promise<{
  server: HttpServer
  port: number
  setMode: (mode: FixtureMode) => void
  waitHangRequests: () => Promise<void>
}> {
  let mode: FixtureMode = 'ok'
  let hangCount = 0
  const hangReached = deferred()
  const sockets = new Set<Socket>()
  const server = createHttpServer((request: IncomingMessage, response: ServerResponse) => {
    if (mode === 'unreachable') {
      request.socket.destroy()
      return
    }
    if (mode === 'hang') {
      hangCount += 1
      if (hangCount >= 2) hangReached.resolve()
      return
    }
    const result = fakeDshResponse(request.url ?? '/')
    response.writeHead(result.status, result.headers)
    response.end(result.body)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  cleanups.add(async () => {
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    server,
    port: address.port,
    setMode: (next) => { mode = next },
    waitHangRequests: async () => {
      if (hangCount < 2) await withTimeout(hangReached.promise, 2000, 'hang_probe_requests')
    },
  }
}

function channelTo(port: number): SupervisorChannel {
  const upstream: Socket = connect(port, '127.0.0.1')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.on('data', (chunk: Buffer) => {
    if (!upstream.write(chunk)) stdin.pause()
  })
  upstream.on('drain', () => stdin.resume())
  upstream.on('data', (chunk: Buffer) => {
    if (!stdout.write(chunk)) upstream.pause()
  })
  stdout.on('drain', () => upstream.resume())
  stdin.on('end', () => upstream.end())
  upstream.on('end', () => stdout.end())
  return {
    stdin, stdout, stderr,
    kill: () => {
      stdin.destroy()
      stdout.destroy()
      stderr.destroy()
      upstream.destroy()
    },
  }
}

interface RecordingMaster extends MasterAdapter {
  startCalls: Array<{ generation: number; attemptId: string; sshPort: number; target: string }>
  stopCalls: Array<{ generation: number; attemptId: string }>
}

function makeMaster(fixturePort: number): RecordingMaster {
  const master: RecordingMaster = {
    startCalls: [],
    stopCalls: [],
    startMaster: async (profile, generation, attemptId) => {
      master.startCalls.push({ generation, attemptId, sshPort: profile.ssh.port, target: profile.ssh.target })
      return { pid: 4242, controlPath: '/tmp/dshc-adv/master.sock' }
    },
    checkMaster: async () => true,
    createChannel: async () => channelTo(fixturePort),
    stopMaster: async (_profile, generation, attemptId) => {
      master.stopCalls.push({ generation, attemptId })
    },
  }
  return master
}

async function assertPortFree(port: number): Promise<void> {
  const probe = createNetServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => resolve())
  })
  await new Promise<void>((resolve) => probe.close(() => resolve()))
}

async function assertPortHeld(port: number): Promise<void> {
  const competing = createNetServer()
  competing.listen(port, '127.0.0.1')
  const [error] = await once(competing, 'error')
  expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
}

async function makeStore(): Promise<ProfileStore> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-batch-conc-'))
  cleanups.add(async () => {
    await rm(directory, { recursive: true, force: true })
  })
  return new ProfileStore(join(directory, 'profiles.json'))
}

function runtimeOf(service: ConnectionService, connectionId: string) {
  const found = service.list().find((item) => item.profile.connectionId === connectionId)
  if (found === undefined) throw new Error(`snapshot_missing_${connectionId}`)
  return found
}

async function seedReadyProfile(options: {
  fixturePort: number
  master?: MasterAdapter
  serviceOptions?: Partial<ConstructorParameters<typeof ConnectionService>[0]>
}) {
  const store = await makeStore()
  const master = options.master ?? makeMaster(options.fixturePort)
  const snapshots: ShellConnectionSnapshot[] = []
  const service = new ConnectionService({
    store,
    master,
    ...options.serviceOptions,
    onSnapshot: (snapshot) => {
      snapshots.push(snapshot)
      options.serviceOptions?.onSnapshot?.(snapshot)
    },
  })
  cleanups.add(async () => service.shutdown())
  await service.initialize()
  const profile = await store.save({
    displayName: '对抗实例',
    ssh: { target: 'seed.example.invalid', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: options.fixturePort },
    reconnect: { enabled: false, maxAttempts: 0 },
  })
  await service.upsertProfile(profile)
  await service.connect(profile.connectionId)
  return { store, service, master, profile, snapshots }
}

async function allocateFreeLocalPort(): Promise<number> {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no_port')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

describe('S1-1 serialized profile persistence + optimistic revision / stale guards', () => {
  it('rejects stale profileRevision without touching disk or memory and accepts fresh minimal metadata patches', async () => {
    const fixture = await startControllableFixture()
    const { service, store, profile } = await seedReadyProfile({ fixturePort: fixture.port })

    const configSaved = await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      ssh: { ...profile.ssh, port: 2299 },
    })
    expect(configSaved.profileRevision).toBe(2)

    await expect(service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      favorite: true,
      ssh: { ...profile.ssh, port: 22 },
    })).rejects.toThrow('stale_profile_revision')

    const diskAfterReject = await store.get(profile.connectionId)
    const memoryAfterReject = runtimeOf(service, profile.connectionId)
    expect(diskAfterReject.ssh.port).toBe(2299)
    expect(diskAfterReject.profileRevision).toBe(2)
    expect(diskAfterReject.favorite).toBe(false)
    expect(memoryAfterReject.profile).toEqual(diskAfterReject)
    expect(memoryAfterReject.runtime.profileRevision).toBe(2)
    expect(memoryAfterReject.runtime.phase).toBe('ready')

    const genBeforeFav = memoryAfterReject.runtime.generation
    const favored = await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 2,
      displayName: profile.displayName,
      favorite: true,
    })
    expect(favored.favorite).toBe(true)
    expect(favored.ssh.port).toBe(2299)
    expect(favored.profileRevision).toBe(2)
    const afterFav = runtimeOf(service, profile.connectionId)
    expect(afterFav.profile).toEqual(await store.get(profile.connectionId))
    expect(afterFav.runtime.phase).toBe('ready')
    expect(afterFav.runtime.generation).toBe(genBeforeFav)
    expect(afterFav.runtime.desiredState).toBe('connected')
  })

  it('serializes overlapping saves queued behind a blocked store.save and rejects stale revisions', async () => {
    const fixture = await startControllableFixture()
    const { service, store, profile } = await seedReadyProfile({ fixturePort: fixture.port })

    const gate = deferred()
    const firstEntered = deferred()
    const realSave = store.save.bind(store)
    let saveIndex = 0
    vi.spyOn(store, 'save').mockImplementation(async (input: SaveProfileInput | SaveProfilePatchInput) => {
      const index = saveIndex++
      if (index === 0) {
        firstEntered.resolve()
        await gate.promise
      }
      return realSave(input)
    })

    const a = service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      ssh: { ...profile.ssh, port: 2299 },
    })
    await withTimeout(firstEntered.promise, 1000, 'first_save_entered')
    const b = service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: '过期修订应被拒绝',
      ssh: { ...profile.ssh },
    })
    const c = service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      group: '并发组',
      ssh: { ...profile.ssh },
    })
    gate.resolve()

    const settled = await withTimeout(Promise.allSettled([a, b, c]), 3000, 'concurrent_upserts')
    expect(settled[0]?.status).toBe('fulfilled')
    expect(settled[1]?.status).toBe('rejected')
    expect(settled[2]?.status).toBe('rejected')

    // After stale rejections, a fresh minimal group patch succeeds without reverting ssh config.
    await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 2,
      displayName: profile.displayName,
      group: '并发组',
      favorite: true,
    })
    const memory = runtimeOf(service, profile.connectionId)
    expect(memory.profile).toEqual(await store.get(profile.connectionId))
    expect(memory.profile.ssh.port).toBe(2299)
    expect(memory.profile.group).toBe('并发组')
    expect(memory.profile.favorite).toBe(true)

    const genBefore = memory.runtime.generation
    await withTimeout(Promise.all(
      Array.from({ length: 24 }, (_, index) => service.upsertProfileFromInput({
        connectionId: profile.connectionId,
        displayName: `名称-${index % 3}`,
        favorite: index % 2 === 0,
        group: index % 4 === 0 ? 'A' : 'B',
      })),
    ), 5000, 'metadata_burst')
    const finalMemory = runtimeOf(service, profile.connectionId)
    expect(finalMemory.profile).toEqual(await store.get(profile.connectionId))
    expect(finalMemory.runtime.profileRevision).toBe(finalMemory.profile.profileRevision)
    expect(finalMemory.runtime.generation).toBe(genBefore)
    expect(finalMemory.runtime.phase).toBe('ready')
  })

  it('rejects stale direct upsertProfile objects by revision/updatedAt ordering', async () => {
    const fixture = await startControllableFixture()
    const { service, store, profile } = await seedReadyProfile({ fixturePort: fixture.port })
    const newer = await store.save({ connectionId: profile.connectionId, displayName: 'newer', ssh: { ...profile.ssh } })
    await service.upsertProfile(newer)
    await expect(service.upsertProfile(profile)).rejects.toThrow('stale_profile_revision')
    expect(runtimeOf(service, profile.connectionId).profile.displayName).toBe('newer')
    expect((await store.get(profile.connectionId)).displayName).toBe('newer')
  })
})

describe('S1-2 config changes use profile_updated without generation reset or listener churn', () => {
  it('recovers ready with new config, monotonic generation, preserved desiredState and untouched listener', async () => {
    const fixture = await startControllableFixture()
    let listenerStartCount = 0
    const originalStart = LoopbackListener.prototype.start
    vi.spyOn(LoopbackListener.prototype, 'start').mockImplementation(function (this: LoopbackListener) {
      listenerStartCount += 1
      return originalStart.call(this)
    })

    const master = makeMaster(fixture.port)
    const { service, store, profile, snapshots } = await seedReadyProfile({ fixturePort: fixture.port, master })
    const before = runtimeOf(service, profile.connectionId).runtime
    expect(before.phase).toBe('ready')
    expect(listenerStartCount).toBe(1)
    const beforeGeneration = before.generation
    snapshots.length = 0

    const updated = await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      ssh: { ...profile.ssh, target: 'renamed-host.example.invalid', port: 2299 },
    })
    expect(updated.profileRevision).toBe(2)

    const after = runtimeOf(service, profile.connectionId)
    expect(after.runtime.phase).toBe('ready')
    expect(after.runtime.desiredState).toBe('connected')
    expect(after.runtime.profileRevision).toBe(2)
    expect(after.runtime.generation).toBeGreaterThan(beforeGeneration)
    expect(after.runtime.localOrigin).toBe(`http://127.0.0.1:${profile.local.port}`)
    expect(after.profile.ssh.target).toBe('renamed-host.example.invalid')
    expect(after.profile.ssh.port).toBe(2299)
    expect(after.profile).toEqual(await store.get(profile.connectionId))
    expect(after.runtime.attemptId).not.toBe(before.attemptId)
    expect(master.startCalls.at(-1)?.sshPort).toBe(2299)
    expect(master.startCalls.at(-1)?.target).toBe('renamed-host.example.invalid')

    let lastGen = beforeGeneration
    for (const snap of snapshots) {
      expect(snap.runtime.generation).toBeGreaterThanOrEqual(lastGen)
      if (snap.runtime.generation > beforeGeneration) expect(snap.runtime.generation).not.toBe(0)
      lastGen = snap.runtime.generation
    }

    // Fixed listener was never closed or rebound: start called only once since initial connect, port still held.
    expect(listenerStartCount).toBe(1)
    await assertPortHeld(profile.local.port)
  })

  it('rebinds listener only when local port actually changes, keeping desiredState and generation monotonic', async () => {
    const fixture = await startControllableFixture()
    const { service, store, profile } = await seedReadyProfile({ fixturePort: fixture.port })
    const before = runtimeOf(service, profile.connectionId).runtime
    const beforeGen = before.generation

    const newPort = await allocateFreeLocalPort()
    const updated = await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: profile.displayName,
      local: { host: '127.0.0.1', port: newPort },
      ssh: { ...profile.ssh },
    })
    expect(updated.local.port).toBe(newPort)
    const after = runtimeOf(service, profile.connectionId).runtime
    expect(after.phase).toBe('ready')
    expect(after.desiredState).toBe('connected')
    expect(after.localOrigin).toBe(`http://127.0.0.1:${newPort}`)
    expect(after.generation).toBeGreaterThan(beforeGen)
    await assertPortFree(profile.local.port)
    expect(runtimeOf(service, profile.connectionId).profile).toEqual(await store.get(profile.connectionId))
  })

  it('keeps a clean disconnected profile disconnected on config edits with nonzero monotonic generation', async () => {
    const store = await makeStore()
    const service = new ConnectionService({
      store,
      master: {
        startMaster: async () => { throw new Error('should_not_start_master') },
        checkMaster: async () => true,
        createChannel: async () => { throw new Error('no_channel') },
        stopMaster: async () => undefined,
      },
    })
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const profile = await store.save({ displayName: '关闭项', ssh: { target: 'closed.example.invalid' } })
    await service.upsertProfile(profile)

    const updated = await service.upsertProfileFromInput({
      connectionId: profile.connectionId,
      profileRevision: 1,
      displayName: '改名后仍关闭',
      ssh: { target: 'edited.example.invalid' },
    })
    expect(updated.profileRevision).toBe(2)
    const snap = runtimeOf(service, profile.connectionId)
    expect(snap.runtime.phase).toBe('disconnected')
    expect(snap.runtime.desiredState).toBe('disconnected')
    expect(snap.runtime.generation).toBeGreaterThan(0)
    expect(snap.runtime.profileRevision).toBe(2)
    expect(snap.runtime.localOrigin).toBe(`http://127.0.0.1:${profile.local.port}`)
  })
})

describe('S1-3 listener loss guards capture generation and exact listener instance', () => {
  it('ignores late onListenerLost from a superseded listener while keeping current ready connection healthy', async () => {
    const fixture = await startControllableFixture()
    const boundOptions: Array<{ onListenerLost?: (error: Error) => void }> = []
    const originalStart = LoopbackListener.prototype.start
    vi.spyOn(LoopbackListener.prototype, 'start').mockImplementation(function (this: LoopbackListener) {
      boundOptions.push((this as unknown as { options: { onListenerLost?: (error: Error) => void } }).options)
      return originalStart.call(this)
    })

    const { service, profile } = await seedReadyProfile({ fixturePort: fixture.port })
    expect(boundOptions).toHaveLength(1)
    const firstOptions = boundOptions[0]
    if (firstOptions === undefined) throw new Error('missing_listener_options')

    await service.disconnect(profile.connectionId)
    await service.connect(profile.connectionId)
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('ready')
    expect(boundOptions.length).toBeGreaterThanOrEqual(2)
    const genBeforeStaleLoss = runtimeOf(service, profile.connectionId).runtime.generation

    firstOptions.onListenerLost?.(new Error('stale close of old listener'))
    await flush(50)
    const after = runtimeOf(service, profile.connectionId).runtime
    expect(after.phase).toBe('ready')
    expect(after.generation).toBe(genBeforeStaleLoss)
    expect(after.lastError).toBeUndefined()
  })

  it('positive control: genuine listener loss on the CURRENT listener instance still fails closed', async () => {
    const fixture = await startControllableFixture()
    const captured: Array<{ onListenerLost?: (error: Error) => void }> = []
    const originalStart = LoopbackListener.prototype.start
    vi.spyOn(LoopbackListener.prototype, 'start').mockImplementation(function (this: LoopbackListener) {
      captured.push((this as unknown as { options: { onListenerLost?: (error: Error) => void } }).options)
      return originalStart.call(this)
    })
    const { service, profile } = await seedReadyProfile({ fixturePort: fixture.port })
    const currentOptions = captured.at(-1)
    if (currentOptions === undefined) throw new Error('no_current_listener')
    currentOptions.onListenerLost?.(new Error('unexpected current server close'))
    await flush(50)
    const after = runtimeOf(service, profile.connectionId).runtime
    expect(after.phase).toBe('error')
    expect(after.lastError?.code).toBe('listener_lost')
  })
})

describe('S1-4 reconnect truthfulness across non-ready outcomes and no-op', () => {
  it('maps auth error and web degraded to per-item non-success codes', async () => {
    {
      const fixture = await startControllableFixture()
      const master = makeMaster(fixture.port)
      const { service, profile } = await seedReadyProfile({ fixturePort: fixture.port, master })
      master.startMaster = async (p, generation, attemptId) => {
        master.startCalls.push({ generation, attemptId, sshPort: p.ssh.port, target: p.ssh.target })
        throw new Error('ssh_auth_failed')
      }
      const results = await service.reconnectAll()
      expect(results).toEqual([{ connectionId: profile.connectionId, ok: false, errorCode: 'ssh_auth_failed' }])
      expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('error')
      expect(await service.reconnect(profile.connectionId)).toEqual({ connectionId: profile.connectionId, ok: false, errorCode: 'ssh_auth_failed' })
    }

    {
      const fixture = await startControllableFixture()
      const { service, profile } = await seedReadyProfile({ fixturePort: fixture.port })
      fixture.setMode('unreachable')
      const result = await service.reconnect(profile.connectionId)
      expect(result.ok).toBe(false)
      expect(result.errorCode).toBe('web_unreachable')
      expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('degraded')
      expect(await service.reconnectAll()).toEqual([{ connectionId: profile.connectionId, ok: false, errorCode: 'web_unreachable' }])
    }
  })

  it('maps host_key_confirmation and reconnecting to non-success and recovers prompts with generation', async () => {
    {
      const fixture = await startControllableFixture()
      const master = makeMaster(fixture.port)
      const prompts: ShellInteractionPrompt[] = []
      const { service, profile } = await seedReadyProfile({
        fixturePort: fixture.port,
        master,
        serviceOptions: { onPrompt: (prompt) => prompts.push(prompt) },
      })
      master.startMaster = async () => { throw new Error('host_key_unknown') }
      const result = await service.reconnect(profile.connectionId)
      expect(result).toEqual({ connectionId: profile.connectionId, ok: false, errorCode: 'host_key_unknown' })
      const runtime = runtimeOf(service, profile.connectionId).runtime
      expect(runtime.phase).toBe('host_key_confirmation')
      const emitted = prompts.at(-1)
      if (emitted === undefined) throw new Error('missing_host_key_prompt')
      expect(emitted.generation).toBe(runtime.generation)
      expect(emitted.phase).toBe('host_key_confirmation')

      const recovered = service.listInteractionPrompts()
      expect(recovered).toHaveLength(1)
      expect(recovered[0]).toMatchObject({
        promptId: emitted.promptId,
        connectionId: profile.connectionId,
        kind: 'host_key',
        generation: runtime.generation,
        phase: 'host_key_confirmation',
      })
      expect(recovered[0]?.title).toBe('核对 SSH 主机密钥')
    }

    {
      const fixture = await startControllableFixture()
      const master = makeMaster(fixture.port)
      const { store, service, profile } = await seedReadyProfile({ fixturePort: fixture.port, master })
      const updated = await store.save({
        connectionId: profile.connectionId, displayName: profile.displayName,
        ssh: { ...profile.ssh }, reconnect: { enabled: true, maxAttempts: 5 },
      })
      await service.upsertProfile(updated)
      master.startMaster = async () => { throw new Error('network_unreachable') }
      const results = await service.reconnectAll()
      expect(results).toEqual([{ connectionId: profile.connectionId, ok: false, errorCode: 'network_unreachable' }])
      const after = runtimeOf(service, profile.connectionId).runtime
      expect(after.phase).toBe('reconnecting')
      expect(after.lastError?.code).toBe('network_unreachable')
      await service.disconnect(profile.connectionId)
      expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')
    }
  })

  it('treats reconnect_now no-op during disconnecting phase as non-success without starting new work', async () => {
    const fixture = await startControllableFixture()
    const { service, profile } = await seedReadyProfile({ fixturePort: fixture.port })
    const current = runtimeOf(service, profile.connectionId).runtime
    const disconnecting = reduceConnection(current, { type: 'disconnect', connectionId: profile.connectionId }).state
    expect(disconnecting.phase).toBe('disconnecting')
    const internal = service as unknown as { runtimes: Map<string, typeof disconnecting> }
    internal.runtimes.set(profile.connectionId, disconnecting)

    const result = await service.reconnect(profile.connectionId)
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe('stale_event_ignored')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnecting')
  })
})

describe('S1-5 disconnect interrupts slow startMaster/probe and prevents Master leaks', () => {
  it('unblocks connect stuck in startMaster immediately, cleans listener and compensates a late Master resolution', async () => {
    const store = await makeStore()
    const startEntered = deferred()
    const lateMaster = deferred<{ pid: number; controlPath: string }>()
    const events: string[] = []
    const stopArgs: Array<{ generation: number; attemptId: string }> = []
    const master: MasterAdapter = {
      startMaster: async () => {
        startEntered.resolve()
        return lateMaster.promise
      },
      checkMaster: async () => true,
      createChannel: async () => { throw new Error('no_channel') },
      stopMaster: async (_profile, generation, attemptId) => {
        events.push(`stop:${generation}:${attemptId}`)
        stopArgs.push({ generation, attemptId })
      },
    }
    const service = new ConnectionService({ store, master })
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const profile = await store.save({ displayName: '卡住SSH', ssh: { target: 'hang.example.invalid' }, reconnect: { enabled: false, maxAttempts: 0 } })
    await service.upsertProfile(profile)

    const connectPromise = service.connect(profile.connectionId)
    await withTimeout(startEntered.promise, 1000, 'start_master_entered')
    const connectingRuntime = runtimeOf(service, profile.connectionId).runtime
    expect(connectingRuntime.phase).toBe('ssh_connecting')
    const attemptGeneration = connectingRuntime.generation
    const attemptId = connectingRuntime.attemptId

    await withTimeout(service.disconnect(profile.connectionId), 1000, 'interrupt_stuck_connect')
    await withTimeout(connectPromise, 1000, 'connect_unwind')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')
    expect(runtimeOf(service, profile.connectionId).runtime.desiredState).toBe('disconnected')
    await assertPortFree(profile.local.port)
    expect(stopArgs.some((entry) => entry.generation === attemptGeneration && entry.attemptId === attemptId)).toBe(true)

    const stopCountBeforeLateResolve = events.length
    events.push('late_master_resolving')
    lateMaster.resolve({ pid: 7777, controlPath: '/tmp/late-master.sock' })
    await flush(50)
    expect(events[stopCountBeforeLateResolve]).toBe('late_master_resolving')
    const afterEvents = events.slice(stopCountBeforeLateResolve + 1)
    expect(afterEvents.some((entry) => entry === `stop:${attemptGeneration}:${attemptId}`)).toBe(true)
    const afterLate = runtimeOf(service, profile.connectionId).runtime
    expect(afterLate.phase).toBe('disconnected')
    expect(afterLate.desiredState).toBe('disconnected')
  })

  it('prevents superseded queued connect turns from starting Master or binding listener after disconnect cutoff', async () => {
    const store = await makeStore()
    let startCalls = 0
    const master: MasterAdapter = {
      startMaster: async () => {
        startCalls += 1
        throw new Error('must_not_start')
      },
      checkMaster: async () => true,
      createChannel: async () => { throw new Error('no_channel') },
      stopMaster: async () => undefined,
    }
    const service = new ConnectionService({ store, master })
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const profile = await store.save({ displayName: '快速取消', ssh: { target: 'fast.example.invalid' }, reconnect: { enabled: false, maxAttempts: 0 } })
    await service.upsertProfile(profile)

    const realGet = store.get.bind(store)
    const slowGet = deferred()
    let delayNextGet = true
    vi.spyOn(store, 'get').mockImplementation(async (id: string) => {
      const profileValue = await realGet(id)
      if (delayNextGet) {
        delayNextGet = false
        await slowGet.promise
      }
      return profileValue
    })

    const connectP = service.connect(profile.connectionId)
    await flush(10)
    const disconnectP = service.disconnect(profile.connectionId)
    slowGet.resolve()
    await withTimeout(Promise.all([connectP, disconnectP]), 2000, 'superseded_connect')
    expect(startCalls).toBe(0)
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')
    expect(runtimeOf(service, profile.connectionId).runtime.listener).toBeUndefined()
    await assertPortFree(profile.local.port)
  })

  it('keeps Askpass non-enqueue bridge deadlock-free while cancelling prompts and invoking cancelAttempt hook', async () => {
    const store = await makeStore()
    const promptSeen = deferred<ShellInteractionPrompt>()
    const cancelAttempt = vi.fn()
    let serviceRef: ConnectionService | undefined
    let capturedAttemptId = ''
    const master: MasterAdapter = {
      startMaster: async (profile, _generation, attemptId) => {
        capturedAttemptId = attemptId
        await serviceRef?.requestAuthPrompt({ promptId: 'cap-test-1', connectionId: profile.connectionId, attemptId, prompt: 'Password for test-only:' })
        await new Promise(() => undefined)
        return { pid: 1, controlPath: '/tmp/never.sock' }
      },
      checkMaster: async () => true,
      createChannel: async () => { throw new Error('no_channel') },
      stopMaster: async () => undefined,
    }
    const service = new ConnectionService({
      store,
      master,
      cancelAttempt,
      onPrompt: (prompt) => {
        if (prompt.kind === 'auth_secret') promptSeen.resolve(prompt)
      },
    })
    serviceRef = service
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const profile = await store.save({
      displayName: '密码挂起', ssh: { target: 'auth-hang.example.invalid', authMethod: 'password' },
      reconnect: { enabled: false, maxAttempts: 0 },
    })
    await service.upsertProfile(profile)

    const connectP = service.connect(profile.connectionId)
    const prompt = await withTimeout(promptSeen.promise, 1000, 'auth_prompt_emitted')
    expect(prompt.generation).toBe(runtimeOf(service, profile.connectionId).runtime.generation)
    const restored = service.listInteractionPrompts()
    expect(restored).toHaveLength(1)
    expect(restored[0]).toMatchObject({
      promptId: prompt.promptId,
      generation: prompt.generation,
      kind: 'auth_secret',
      phase: 'ssh_connecting',
      detail: 'Password for test-only:',
    })

    await withTimeout(service.disconnect(profile.connectionId), 1000, 'disconnect_during_askpass')
    await withTimeout(connectP, 1000, 'connect_during_askpass_unwind')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')
    expect(service.listInteractionPrompts()).toEqual([])
    expect(cancelAttempt).toHaveBeenCalledWith(profile.connectionId, capturedAttemptId, prompt.generation)
    await expect(service.respondAuthPrompt(prompt.promptId, { kind: 'secret', value: 'should_never_be_used' })).rejects.toThrow('prompt_not_found')
  })

  it('aborts an in-flight hung DSH HTTP probe on disconnect instead of waiting for probe timeout', async () => {
    const fixture = await startControllableFixture()
    fixture.setMode('hang')
    const store = await makeStore()
    const master = makeMaster(fixture.port)
    const service = new ConnectionService({ store, master })
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const profile = await store.save({
      displayName: '探针挂起', ssh: { target: 'probe-hang.example.invalid' },
      remote: { host: '127.0.0.1', port: fixture.port },
      reconnect: { enabled: true, maxAttempts: 5 },
    })
    await service.upsertProfile(profile)

    const connectP = service.connect(profile.connectionId)
    await withTimeout(fixture.waitHangRequests(), 2000, 'probe_requests_started')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('web_checking')

    await withTimeout(service.disconnect(profile.connectionId), 1000, 'interrupt_hung_probe')
    await withTimeout(connectP, 1000, 'connect_after_probe_abort')
    const after = runtimeOf(service, profile.connectionId).runtime
    expect(after.phase).toBe('disconnected')
    expect(after.desiredState).toBe('disconnected')
    expect(service.isNetworkAllowed(profile.connectionId)).toBe(false)
    await flush(60)
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')
    await assertPortFree(profile.local.port)
  })
})

describe('M3 reconnect store.get ordering and prompt reload recovery', () => {
  it('keeps reconnect and disconnect in call order even when reconnect store.get is slow', async () => {
    const fixture = await startControllableFixture()
    const master = makeMaster(fixture.port)
    const { service, store, profile } = await seedReadyProfile({ fixturePort: fixture.port, master })
    await service.disconnect(profile.connectionId)
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')

    const realGet = store.get.bind(store)
    let delayGet = true
    let getDelay = deferred()
    vi.spyOn(store, 'get').mockImplementation(async (id: string) => {
      const value = await realGet(id)
      if (delayGet) {
        delayGet = false
        await getDelay.promise
      }
      return value
    })

    const reconnectP = service.reconnect(profile.connectionId)
    const disconnectP = service.disconnect(profile.connectionId)
    getDelay.resolve()
    await withTimeout(Promise.all([reconnectP, disconnectP]), 2000, 'reconnect_then_disconnect')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('disconnected')

    delayGet = true
    getDelay = deferred()
    const disconnectP2 = service.disconnect(profile.connectionId)
    const reconnectP2 = service.reconnect(profile.connectionId)
    getDelay.resolve()
    const [, reconnectResult2] = await withTimeout(Promise.all([disconnectP2, reconnectP2]), 2000, 'disconnect_then_reconnect')
    expect(reconnectResult2).toEqual({ connectionId: profile.connectionId, ok: true })
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('ready')
  })

  it('supports non-enqueued respondAuthPrompt answering a recovered prompt without deadlock', async () => {
    const fixture = await startControllableFixture()
    const master = makeMaster(fixture.port)
    let serviceRef: ConnectionService | undefined
    const promptSeen = deferred<ShellInteractionPrompt>()
    master.startMaster = async (profile, _generation, attemptId) => {
      await serviceRef?.requestAuthPrompt({
        promptId: 'cap-auth-ok', connectionId: profile.connectionId, attemptId, prompt: 'Passphrase for test key:',
      })
      return { pid: 4242, controlPath: '/tmp/dshc-auth-ok/master.sock' }
    }
    const { service, profile } = await seedReadyProfile({
      fixturePort: fixture.port,
      master,
      serviceOptions: { onPrompt: (prompt) => { if (prompt.kind === 'auth_secret') promptSeen.resolve(prompt) } },
    })
    serviceRef = service
    await service.disconnect(profile.connectionId)

    const connectP = service.connect(profile.connectionId)
    const prompt = await withTimeout(promptSeen.promise, 1000, 'auth_prompt_for_recovery')
    const recovered = service.listInteractionPrompts()
    expect(recovered.some((item) => item.promptId === prompt.promptId && item.generation === prompt.generation)).toBe(true)
    expect(recovered.find((item) => item.promptId === prompt.promptId)?.detail).toBe('Passphrase for test key:')

    await withTimeout(service.respondAuthPrompt(prompt.promptId, { kind: 'secret', value: 'dummy-test-secret' }), 1000, 'respond_auth_non_enqueue')
    await withTimeout(connectP, 1000, 'connect_after_auth_reply')
    expect(runtimeOf(service, profile.connectionId).runtime.phase).toBe('ready')
    expect(service.listInteractionPrompts()).toEqual([])
    expect(JSON.stringify(service.list())).not.toContain('dummy-test-secret')
  })
})

describe('S1-4/S1-5 batch scale: disconnectMany interrupts multiple stuck starts and reconnectAll mixed truth', () => {
  it('disconnectMany cancels 6 hung startMaster attempts concurrently with late-start stop compensation', async () => {
    const store = await makeStore()
    const gates = new Map<string, ReturnType<typeof deferred<{ pid: number; controlPath: string }>>>()
    const startedAttempts = new Set<string>()
    const stoppedLog: string[] = []
    const cancelAttempt = vi.fn()
    const master: MasterAdapter = {
      startMaster: async (_profile, _generation, attemptId) => {
        startedAttempts.add(attemptId)
        const gate = deferred<{ pid: number; controlPath: string }>()
        gates.set(attemptId, gate)
        return gate.promise
      },
      checkMaster: async () => true,
      createChannel: async () => { throw new Error('no_channel') },
      stopMaster: async (_profile, generation, attemptId) => {
        stoppedLog.push(`stop:${generation}:${attemptId}`)
      },
    }
    const service = new ConnectionService({ store, master, cancelAttempt })
    cleanups.add(async () => service.shutdown())
    await service.initialize()
    const ids: string[] = []
    const ports: number[] = []
    for (let i = 0; i < 6; i += 1) {
      const p = await store.save({
        displayName: `挂起-${i}`, ssh: { target: `hang-${i}.example.invalid` },
        reconnect: { enabled: false, maxAttempts: 0 },
      })
      await service.upsertProfile(p)
      ids.push(p.connectionId)
      ports.push(p.local.port)
    }

    const connects = ids.map((id) => service.connect(id))
    for (let i = 0; i < 50 && startedAttempts.size < 6; i += 1) await flush(10)
    expect(startedAttempts.size).toBe(6)

    const results = await withTimeout(service.disconnectMany(ids), 2000, 'disconnect_many_hung')
    expect(results).toEqual(ids.map((connectionId) => ({ connectionId, ok: true })))
    await withTimeout(Promise.all(connects), 2000, 'all_connects_unwound')
    for (const id of ids) {
      const snap = runtimeOf(service, id)
      expect(snap.runtime.phase).toBe('disconnected')
      expect(snap.runtime.desiredState).toBe('disconnected')
    }
    expect(cancelAttempt).toHaveBeenCalledTimes(6)
    for (const port of ports) await assertPortFree(port)

    // Late completions after batch disconnect must all trigger compensating stops and never resurrect.
    for (const gate of gates.values()) gate.resolve({ pid: 8888, controlPath: '/tmp/late-batch.sock' })
    await flush(60)
    expect(stoppedLog.filter((entry) => entry.startsWith('stop:')).length).toBeGreaterThanOrEqual(12) // initial + late compensation for 6
    for (const id of ids) expect(runtimeOf(service, id).runtime.phase).toBe('disconnected')
  })

  it('reconnectAll batches only opened profiles and reports truthful mixed outcomes in order', async () => {
    const fixture = await startControllableFixture()
    const master = makeMaster(fixture.port)
    const store = await makeStore()
    const service = new ConnectionService({ store, master })
    cleanups.add(async () => service.shutdown())
    await service.initialize()

    const specs = [
      { name: 'closed', mode: 'closed' },
      { name: 'good', mode: 'good' },
      { name: 'auth-fail', mode: 'auth' },
      { name: 'hk-fail', mode: 'hk' },
      { name: 'error-open', mode: 'error' },
    ] as const
    const created: Array<{ id: string; mode: string }> = []
    for (const spec of specs) {
      const p = await store.save({
        displayName: spec.name, ssh: { target: `${spec.name}.example.invalid` },
        remote: { host: '127.0.0.1', port: fixture.port },
        reconnect: { enabled: false, maxAttempts: 0 },
      })
      await service.upsertProfile(p)
      created.push({ id: p.connectionId, mode: spec.mode })
    }
    // Open good, auth-fail, hk-fail normally (auth-fail/hk-fail reach ready first with healthy master, then fail on reconnect).
    for (const item of created) {
      if (item.mode === 'closed' || item.mode === 'error') continue
      await service.connect(item.id)
      expect(runtimeOf(service, item.id).runtime.phase).toBe('ready')
    }
    // Open an initial failed item (phase=error, isConnectionOpen=true).
    const errorItem = created.find((item) => item.mode === 'error')
    if (errorItem === undefined) throw new Error('missing_error_item')
    master.startMaster = async () => { throw new Error('ssh_timeout') }
    await service.connect(errorItem.id)
    expect(runtimeOf(service, errorItem.id).runtime.phase).toBe('error')
    master.startMaster = async () => ({ pid: 4242, controlPath: '/tmp/dshc-adv/master.sock' })
    // Reconnect error item fails -> keep failing for batch
    master.startMaster = async (profile) => {
      if (profile.displayName === 'auth-fail' || profile.displayName === 'error-open') throw new Error('ssh_auth_failed')
      if (profile.displayName === 'hk-fail') throw new Error('host_key_unknown')
      return { pid: 4242, controlPath: '/tmp/dshc-adv/master.sock' }
    }

    const results = await service.reconnectAll()
    const closed = created.find((item) => item.mode === 'closed')
    if (closed === undefined) throw new Error('missing_closed')
    expect(results.map(({ connectionId }) => connectionId)).toEqual(
      created.filter((item) => item.mode !== 'closed').map((item) => item.id),
    )
    const byId = new Map(results.map((r) => [r.connectionId, r]))
    for (const item of created) {
      const r = byId.get(item.id)
      if (item.mode === 'closed') {
        expect(r).toBeUndefined()
      } else if (item.mode === 'good') {
        expect(r).toEqual({ connectionId: item.id, ok: true })
      } else if (item.mode === 'auth' || item.mode === 'error') {
        expect(r).toEqual({ connectionId: item.id, ok: false, errorCode: 'ssh_auth_failed' })
      } else {
        expect(r).toEqual({ connectionId: item.id, ok: false, errorCode: 'host_key_unknown' })
      }
    }
    expect(runtimeOf(service, closed.id).runtime.phase).toBe('disconnected')
  })
})

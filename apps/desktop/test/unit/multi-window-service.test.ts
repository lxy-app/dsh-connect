import { once } from 'node:events'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer, connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionService, type InstanceViewManager, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import type { SupervisorChannel } from '../../src/main/ssh/loopback-listener.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'
import type { ShellInteractionPrompt, ShellRect } from '../../src/shared/shell-contract.js'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(tasks.map(async (cleanup) => cleanup()))
})

function fixtureResponse(path: string): { status: number; headers: Record<string, string>; body: string } {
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

async function startDshFixture(): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((request, response) => {
    const result = fixtureResponse(request.url ?? '/')
    response.writeHead(result.status, result.headers)
    response.end(result.body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  return { server, port: address.port }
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
    kill: () => {
      stdin.destroy()
      stdout.destroy()
      stderr.destroy()
      upstream.destroy()
    },
  }
}

function baseMaster(port: number): MasterAdapter {
  return {
    startMaster: async () => ({ pid: 4242, controlPath: '/tmp/dshc-mw-test/master.sock' }),
    checkMaster: async () => true,
    createChannel: async () => channelTo(port),
    stopMaster: async () => undefined,
  }
}

class WindowAwareViews implements InstanceViewManager {
  readonly createCalls: Array<{ connectionId: string; generation: number; windowId: number | 'legacy' }> = []
  readonly liveByConnection = new Map<string, { id: number; windowId: number | 'legacy'; generation: number }>()
  readonly windowActive = new Map<number | 'legacy', string | null>()
  readonly setActiveCalls: Array<{ windowId: number | 'legacy'; connectionId: string | null }> = []
  nextId = 300
  onSetActive: ((windowId: number | 'legacy') => Promise<void>) | undefined

  private recordCreate(connectionId: string, generation: number, windowId: number | 'legacy'): number {
    this.nextId += 1
    this.createCalls.push({ connectionId, generation, windowId })
    this.liveByConnection.set(connectionId, { id: this.nextId, windowId, generation })
    return this.nextId
  }

  async create(profile: ConnectionProfileV1, generation: number, _url: string): Promise<number> {
    return this.recordCreate(profile.connectionId, generation, 'legacy')
  }

  async createForWindow(profile: ConnectionProfileV1, generation: number, _url: string, windowId: number): Promise<number> {
    return this.recordCreate(profile.connectionId, generation, windowId)
  }

  private removeMatching(connectionId: string, webContentsId?: number, generation?: number): void {
    const current = this.liveByConnection.get(connectionId)
    if (current === undefined) return
    if (webContentsId !== undefined && current.id !== webContentsId) return
    if (webContentsId === undefined && generation !== undefined && current.generation !== generation) return
    this.liveByConnection.delete(connectionId)
  }

  async destroy(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    this.removeMatching(connectionId, webContentsId, generation)
  }

  async hibernate(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    this.removeMatching(connectionId, webContentsId, generation)
  }

  async reload(_connectionId: string, _webContentsId: number, _generation: number): Promise<void> {}

  async clearWebData(_profile: ConnectionProfileV1): Promise<void> {}

  async setActive(connectionId: string | null, _bounds: ShellRect): Promise<void> {
    this.windowActive.set('legacy', connectionId)
  }

  async setActiveForWindow(windowId: number, connectionId: string | null, _bounds: ShellRect): Promise<void> {
    this.setActiveCalls.push({ windowId, connectionId })
    if (this.onSetActive !== undefined) await this.onSetActive(windowId)
    this.windowActive.set(windowId, connectionId)
  }
}

const rect = (x: number): ShellRect => ({ x, y: 70, width: 900, height: 600 })

async function setupService(options?: {
  defaultWindowId?: number
  master?: MasterAdapter
  views?: WindowAwareViews
  onPrompt?: (prompt: ShellInteractionPrompt) => void
  startMasterHook?: (profile: ConnectionProfileV1, attemptId: string) => Promise<void>
}) {
  const { server, port } = await startDshFixture()
  const directory = await mkdtemp(join(tmpdir(), 'dshc-mw-service-'))
  const store = new ProfileStore(join(directory, 'profiles.json'))
  const innerMaster = baseMaster(port)
  const master: MasterAdapter = options?.master ?? (options?.startMasterHook !== undefined
    ? {
        ...innerMaster,
        startMaster: async (profile, generation, attemptId) => {
          await options.startMasterHook?.(profile, attemptId)
          return innerMaster.startMaster(profile, generation, attemptId)
        },
      }
    : innerMaster)
  const views = options?.views ?? new WindowAwareViews()
  const service = new ConnectionService({
    store,
    master,
    views,
    ...(options?.defaultWindowId !== undefined ? { defaultWindowId: options.defaultWindowId } : {}),
    ...(options?.onPrompt !== undefined ? { onPrompt: options.onPrompt } : {}),
  })
  cleanups.add(async () => service.shutdown())
  cleanups.add(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(directory, { recursive: true, force: true })
  })
  await service.initialize()
  const saveProfile = async (name: string): Promise<ConnectionProfileV1> => {
    const profile = await store.save({
      displayName: name,
      ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port },
      reconnect: { enabled: true, maxAttempts: 2 },
    })
    await service.upsertProfile(profile)
    return profile
  }
  return { service, store, views, saveProfile }
}

async function assertPortHeld(port: number): Promise<void> {
  const server = createNetServer()
  server.listen(port, '127.0.0.1')
  const [error] = await once(server, 'error')
  expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
}

async function assertPortFree(port: number): Promise<void> {
  const server = createNetServer()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

const profileIdOf = (profile: ConnectionProfileV1): string => profile.connectionId

describe('ConnectionService Model A window ownership and activation', () => {
  it('uses recorded ownerWindowId for connect/create and keeps per-window active selection separate', async () => {
    const { service, views, saveProfile } = await setupService({ defaultWindowId: 11 })
    const profileA = await saveProfile('窗口22的实例A')
    const profileB = await saveProfile('窗口11的实例B')
    const idA = profileIdOf(profileA)
    const idB = profileIdOf(profileB)

    await expect(service.requestWindowActive(22, idA, rect(300))).resolves.toEqual({ status: 'active', ownerWindowId: 22 })
    await expect(service.requestWindowActive(11, idB, rect(10))).resolves.toEqual({ status: 'active', ownerWindowId: 11 })

    // connect without windowId uses already-recorded owner (22); connect with windowId uses 11.
    await service.connect(idA)
    await service.connect(idB, 11)
    expect(views.createCalls.map((call) => [call.connectionId, call.windowId])).toEqual([[idA, 22], [idB, 11]])
    expect(service.getConnectionOwnerWindowId(idA)).toBe(22)
    expect(service.getConnectionOwnerWindowId(idB)).toBe(11)
    expect(views.windowActive.get(22)).toBe(idA)
    expect(views.windowActive.get(11)).toBe(idB)
    expect(views.liveByConnection.get(idA)?.windowId).toBe(22)
    expect(views.liveByConnection.get(idB)?.windowId).toBe(11)
  })

  it('redirects activation of an instance owned by another window without migration or duplication (incl. hibernated)', async () => {
    const { service, views, saveProfile } = await setupService({ defaultWindowId: 11 })
    const profileA = await saveProfile('共享冲突实例')
    const idA = profileIdOf(profileA)

    await service.requestWindowActive(22, idA, rect(300))
    await service.connect(idA, 22)
    const attachedId = service.list().find((s) => s.profile.connectionId === idA)?.runtime.webContentsId
    const createCount = views.createCalls.length

    const result = await service.requestWindowActive(11, idA, rect(20))
    expect(result).toEqual({ status: 'redirected', ownerWindowId: 22 })
    expect(service.getConnectionOwnerWindowId(idA)).toBe(22)
    expect(views.windowActive.get(11)).toBeNull()
    expect(views.windowActive.get(22)).toBe(idA)
    expect(views.createCalls.length).toBe(createCount)
    expect(service.list().find((s) => s.profile.connectionId === idA)?.runtime.webContentsId).toBe(attachedId)

    // Direct connect from another window never steals existing live owner.
    await service.connect(idA, 11)
    expect(service.getConnectionOwnerWindowId(idA)).toBe(22)
    expect(views.createCalls.length).toBe(createCount)

    // Hibernated connection is still open and keeps its owner; wake builds view in owner window 22.
    await service.hibernateView(idA)
    expect(service.list().find((s) => s.profile.connectionId === idA)?.runtime.viewState).toBe('hibernated')
    await expect(service.requestWindowActive(11, idA, rect(30))).resolves.toEqual({ status: 'redirected', ownerWindowId: 22 })
    await service.wakeView(idA)
    expect(views.createCalls.at(-1)?.windowId).toBe(22)
    expect(views.createCalls.at(-1)?.connectionId).toBe(idA)
  })

  it('releases window ownership on full disconnect so another window can connect it later', async () => {
    const { service, views, saveProfile } = await setupService({ defaultWindowId: 11 })
    const profileA = await saveProfile('可换窗实例')
    const idA = profileIdOf(profileA)
    await service.connect(idA, 22)
    expect(service.getOpenOwnerWindowId(idA)).toBe(22)

    await service.disconnect(idA)
    expect(service.getOpenOwnerWindowId(idA)).toBeUndefined()

    await expect(service.requestWindowActive(33, idA, rect(50))).resolves.toEqual({ status: 'active', ownerWindowId: 33 })
    await service.connect(idA)
    expect(views.createCalls.at(-1)?.windowId).toBe(33)
    expect(service.getOpenOwnerWindowId(idA)).toBe(33)
  })

  it('defaults ownerWindowId to defaultWindowId (or 0 in unconfigured tests) for legacy callers', async () => {
    const custom = await setupService({ defaultWindowId: 77 })
    const p1 = await custom.saveProfile('默认77')
    await custom.service.connect(profileIdOf(p1))
    expect(custom.service.getConnectionOwnerWindowId(profileIdOf(p1))).toBe(77)

    const legacy = await setupService()
    const p2 = await legacy.saveProfile('默认0')
    await legacy.service.connect(profileIdOf(p2))
    expect(legacy.service.getConnectionOwnerWindowId(profileIdOf(p2))).toBe(0)
  })

  it('serializes set-active per window, allows parallel windows and rejects non-finite bounds before layout', async () => {
    const views = new WindowAwareViews()
    const { service } = await setupService({ defaultWindowId: 1, views })
    let releaseFirst!: () => void
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve })
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    let firstCall = true
    views.onSetActive = async (windowId) => {
      if (windowId === 1 && firstCall) {
        firstCall = false
        markFirstStarted()
        await firstGate
      }
    }

    const p1 = service.setActiveViewForWindow(1, null, rect(1))
    const p2 = service.setActiveViewForWindow(1, null, rect(2))
    const otherWindow = service.setActiveViewForWindow(2, null, rect(3))

    await firstStarted
    // Window 2 completes without waiting for blocked window 1 layout.
    await otherWindow
    expect(views.setActiveCalls.map((c) => c.windowId)).toEqual([1, 2])
    releaseFirst()
    await Promise.all([p1, p2])
    expect(views.setActiveCalls.map((c) => c.windowId)).toEqual([1, 2, 1])

    const badBounds: ShellRect[] = [
      { x: Number.NaN, y: 0, width: 100, height: 100 },
      { x: 0, y: Number.POSITIVE_INFINITY, width: 100, height: 100 },
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 0, y: 0, width: 100, height: -5 },
    ]
    const callsBefore = views.setActiveCalls.length
    for (const bounds of badBounds) {
      await expect(service.setActiveViewForWindow(1, null, bounds)).rejects.toThrow('shell_bounds_invalid')
      await expect(service.requestWindowActive(1, null, bounds)).rejects.toThrow('shell_bounds_invalid')
    }
    expect(views.setActiveCalls.length).toBe(callsBefore)
  })

  it('routes auth prompts to their owning window and filters interaction.list per window with zero overlap', async () => {
    let serviceForHook: ConnectionService | undefined
    const gateResolvers: Array<() => void> = []
    const pushed: Array<{ promptId: string; ownerAtPush: number }> = []
    const setup = await setupService({
      defaultWindowId: 1,
      onPrompt: (prompt) => {
        pushed.push({ promptId: prompt.promptId, ownerAtPush: serviceForHook?.getConnectionOwnerWindowId(prompt.connectionId) ?? -1 })
      },
      startMasterHook: async (profile, attemptId) => {
        if (serviceForHook === undefined) throw new Error('service_missing')
        await serviceForHook.requestAuthPrompt({
          promptId: `auth-${profile.connectionId}`,
          connectionId: profile.connectionId,
          attemptId,
          prompt: 'Password for fixture only:',
        })
        await new Promise<void>((resolve) => { gateResolvers.push(resolve) })
      },
    })
    serviceForHook = setup.service
    const profileA = await setup.saveProfile('A窗认证')
    const profileB = await setup.saveProfile('B窗认证')
    const idA = profileIdOf(profileA)
    const idB = profileIdOf(profileB)

    // Do not await yet: startMaster is gated awaiting user prompt response inside start_master.
    const connectingA = setup.service.connect(idA, 1)
    const connectingB = setup.service.connect(idB, 2)

    const deadline = Date.now() + 2_000
    while (pushed.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pushed).toHaveLength(2)
    expect(pushed.find((item) => item.promptId === `auth-${idA}`)?.ownerAtPush).toBe(1)
    expect(pushed.find((item) => item.promptId === `auth-${idB}`)?.ownerAtPush).toBe(2)

    const allPending = setup.service.listInteractionPrompts()
    const window1Pending = setup.service.listInteractionPromptsForWindow(1)
    const window2Pending = setup.service.listInteractionPromptsForWindow(2)
    const window3Pending = setup.service.listInteractionPromptsForWindow(3)
    expect(allPending.map((p) => p.promptId).sort()).toEqual([`auth-${idA}`, `auth-${idB}`].sort())
    expect(window1Pending.map((p) => p.promptId)).toEqual([`auth-${idA}`])
    expect(window2Pending.map((p) => p.promptId)).toEqual([`auth-${idB}`])
    expect(window3Pending).toEqual([])
    const overlap = window1Pending.filter((item) => window2Pending.some((other) => other.promptId === item.promptId))
    expect(overlap).toEqual([])

    // Respond from owning windows (or release gates after responding) so connections settle cleanly.
    await setup.service.respondAuthPrompt(`auth-${idA}`, { kind: 'secret', value: 'dummy-secret' })
    await setup.service.respondAuthPrompt(`auth-${idB}`, { kind: 'secret', value: 'dummy-secret' })
    for (const release of gateResolvers) release()
    await Promise.all([connectingA, connectingB])
    expect(setup.service.list().find((s) => s.profile.connectionId === idA)?.runtime.phase).toBe('ready')
    expect(setup.service.list().find((s) => s.profile.connectionId === idB)?.runtime.phase).toBe('ready')
    expect(setup.service.listInteractionPromptsForWindow(1)).toEqual([])
    expect(setup.service.listInteractionPromptsForWindow(2)).toEqual([])
  })

  it('closing a window disconnects only its owned connections and leaves other windows/ports/views untouched', async () => {
    const { service, views, saveProfile } = await setupService({ defaultWindowId: 1 })
    const profileA = await saveProfile('窗口1实例A')
    const profileB = await saveProfile('窗口2实例B')
    const idA = profileIdOf(profileA)
    const idB = profileIdOf(profileB)
    await service.connect(idA, 1)
    await service.connect(idB, 2)
    expect(service.list().find((s) => s.profile.connectionId === idA)?.runtime.phase).toBe('ready')
    expect(service.list().find((s) => s.profile.connectionId === idB)?.runtime.phase).toBe('ready')
    const aWebContentsId = service.list().find((s) => s.profile.connectionId === idA)?.runtime.webContentsId
    await assertPortHeld(profileA.local.port)
    await assertPortHeld(profileB.local.port)

    // Exact flow executed by index.ts window 'closed' handler for non-quitting window close:
    const owned = service.getConnectionIdsOwnedByWindow(2)
    expect(owned).toEqual([idB])
    await Promise.all(owned.map((connectionId) => service.disconnect(connectionId)))

    expect(service.list().find((s) => s.profile.connectionId === idB)?.runtime.phase).toBe('disconnected')
    expect(service.getOpenOwnerWindowId(idB)).toBeUndefined()
    expect(views.liveByConnection.has(idB)).toBe(false)
    await assertPortFree(profileB.local.port)

    expect(service.list().find((s) => s.profile.connectionId === idA)?.runtime.phase).toBe('ready')
    expect(service.list().find((s) => s.profile.connectionId === idA)?.runtime.webContentsId).toBe(aWebContentsId)
    expect(views.liveByConnection.has(idA)).toBe(true)
    await assertPortHeld(profileA.local.port)
  })
})

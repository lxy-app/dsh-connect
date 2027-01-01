import { describe, expect, it, vi } from 'vitest'
import type { Session } from 'electron'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'
import type { InstanceWebPolicyOwner } from '../../src/main/web/web-request-policy.js'

const h = vi.hoisted(() => {
  type Listener = (...args: never[]) => void
  type ResponseStartedDetails = { url: string; statusCode: number; webContentsId?: number }

  class MiniEmitter {
    private readonly listeners = new Map<string, Set<Listener>>()

    on(event: string, fn: Listener): this {
      let set = this.listeners.get(event)
      if (set === undefined) {
        set = new Set()
        this.listeners.set(event, set)
      }
      set.add(fn)
      return this
    }

    removeListener(event: string, fn: Listener): this {
      this.listeners.get(event)?.delete(fn)
      return this
    }

    off(event: string, fn: Listener): this {
      return this.removeListener(event, fn)
    }

    listenerCount(event: string): number {
      return this.listeners.get(event)?.size ?? 0
    }

    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event)
      if (set === undefined) return false
      for (const fn of [...set]) (fn as (...a: unknown[]) => void)(...args)
      return true
    }
  }

  const makeSession = () => {
    const s = new MiniEmitter() as MiniEmitter & {
      permissionSetCount: number
      beforeRequestHandlers: Array<(details: { url: string }, cb: (r: { cancel: boolean }) => void) => void>
      clearStorageCalls: number
      clearCacheCalls: number
      responseStartedHandlers: Array<(details: ResponseStartedDetails) => void>
      webRequest: {
        onBeforeRequest: (fn: (details: { url: string }, cb: (r: { cancel: boolean }) => void) => void) => void
        onResponseStarted: (fn: (details: ResponseStartedDetails) => void) => void
      }
      setPermissionCheckHandler: () => void
      setPermissionRequestHandler: () => void
      setDevicePermissionHandler: () => void
      clearStorageData: () => Promise<void>
      clearCache: () => Promise<void>
    }
    s.permissionSetCount = 0
    s.beforeRequestHandlers = []
    s.clearStorageCalls = 0
    s.clearCacheCalls = 0
    s.responseStartedHandlers = []
    s.setPermissionCheckHandler = () => { s.permissionSetCount += 1 }
    s.setPermissionRequestHandler = () => { s.permissionSetCount += 1 }
    s.setDevicePermissionHandler = () => { s.permissionSetCount += 1 }
    s.webRequest = {
      onBeforeRequest: (fn) => { s.beforeRequestHandlers.push(fn) },
      onResponseStarted: (fn) => { s.responseStartedHandlers.push(fn) },
    }
    s.clearStorageData = async () => { s.clearStorageCalls += 1 }
    s.clearCache = async () => { s.clearCacheCalls += 1 }
    return s
  }
  type FakeSession = ReturnType<typeof makeSession>

  class FakeWebContents extends MiniEmitter {
    readonly id: number
    private readonly sessionValue: FakeSession
    destroyed = false
    closeCalls: Array<{ waitForBeforeUnload: boolean }> = []
    reloadCalls = 0
    loadedUrls: string[] = []
    loadImpl: (() => Promise<void>) | undefined

    constructor(id: number, session: FakeSession) {
      super()
      this.id = id
      this.sessionValue = session
    }

    get session(): FakeSession {
      // Real Electron WebContents getters throw once the native object has been destroyed.
      if (this.destroyed) throw new Error('Object has been destroyed')
      return this.sessionValue
    }

    loadURL(url: string): Promise<void> {
      this.loadedUrls.push(url)
      const impl = this.loadImpl ?? h.defaultLoadImpl
      return impl !== undefined ? impl() : Promise.resolve()
    }

    isDestroyed(): boolean { return this.destroyed }
    reload(): void { this.reloadCalls += 1 }

    close(opts?: { waitForBeforeUnload: boolean }): void {
      this.closeCalls.push(opts ?? { waitForBeforeUnload: true })
      if (this.destroyed) return
      // Real Electron destroys WebContents asynchronously after close() returns.
      queueMicrotask(() => { this.destroyNow() })
    }

    destroyNow(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('destroyed')
    }

    /** Native teardown completed, but the JS 'destroyed' event has not been delivered yet. */
    markDestroyedBeforeEvent(): void {
      this.destroyed = true
    }

    setWindowOpenHandler(_fn: unknown): void {}
  }

  class FakeWebContentsView {
    readonly webContents: FakeWebContents
    readonly options: unknown
    visible = true
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    constructor(options: unknown, wc: FakeWebContents) {
      this.options = options
      this.webContents = wc
    }
    setBackgroundColor(_c: string): void {}
    setVisible(v: boolean): void { this.visible = v }
    setBounds(b: { x: number; y: number; width: number; height: number }): void { this.bounds = b }
  }

  class FakeContentView {
    children: FakeWebContentsView[] = []
    addChildView(view: FakeWebContentsView): void {
      this.children = this.children.filter((child) => child !== view)
      this.children.push(view)
    }
    removeChildView(view: FakeWebContentsView): void {
      this.children = this.children.filter((child) => child !== view)
    }
  }

  class FakeBaseWindow extends MiniEmitter {
    readonly contentView = new FakeContentView()
    private destroyed = false
    isDestroyed(): boolean { return this.destroyed }
    close(): void {
      // Match Electron: child WebContents are destroyed before the window emits 'closed'.
      for (const child of [...this.contentView.children]) child.webContents.destroyNow()
      this.contentView.children = []
      this.destroyed = true
      this.emit('closed')
    }
  }

  const state = {
    sessions: new Map<string, FakeSession>(),
    views: [] as FakeWebContentsView[],
    nextWebContentsId: 100,
    defaultLoadImpl: undefined as (() => Promise<void>) | undefined,
    fromPartition(partition: string): FakeSession {
      let s = state.sessions.get(partition)
      if (s === undefined) {
        s = makeSession()
        state.sessions.set(partition, s)
      }
      return s
    },
    reset(): void {
      state.sessions.clear()
      state.views.length = 0
      state.defaultLoadImpl = undefined
    },
    FakeBaseWindow,
    FakeWebContents,
    FakeWebContentsView,
  }
  return state
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BaseWindow: h.FakeBaseWindow,
  WebContentsView: class extends h.FakeWebContentsView {
    constructor(options: unknown) {
      const partition = (options as { webPreferences: { partition: string } }).webPreferences.partition
      const wc = new h.FakeWebContents(++h.nextWebContentsId, h.fromPartition(partition))
      super(options, wc)
      h.views.push(this)
    }
  },
  session: {
    fromPartition: (partition: string) => h.fromPartition(partition),
  },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => undefined },
}))

import { ElectronInstanceViewManager } from '../../src/main/web/instance-view-manager.js'
import { configureInstanceSession } from '../../src/main/web/web-request-policy.js'
import * as webPolicy from '../../src/main/web/web-request-policy.js'

const CONN_ID = '123e4567-e89b-42d3-a456-426614174000'
const ORIGIN = 'http://127.0.0.1:24123'

function profile(): ConnectionProfileV1 {
  return {
    connectionId: CONN_ID,
    profileRevision: 1,
    displayName: 'Hibernation Test',
    color: '#928BFF',
    favorite: false,
    ssh: { target: 'host.invalid', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: 24123 },
    partitionKey: `persist:dshc-instance-${CONN_ID}`,
    reconnect: { enabled: true, maxAttempts: 3 },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  }
}

function owner(allowed = true): InstanceWebPolicyOwner {
  return {
    isNetworkAllowed: () => allowed,
    localOrigin: () => ORIGIN,
    confirmExternalLink: async () => false,
    openExternal: async () => undefined,
  }
}

describe('configureInstanceSession listener idempotency', () => {
  it('registers Session listeners and onBeforeRequest at most once per Session while using latest owner', () => {
    const s = h.fromPartition('persist:dshc-test-unit-session')
    for (let i = 0; i < 30; i += 1) {
      configureInstanceSession(s as unknown as Session, owner(i < 29))
    }
    expect(s.listenerCount('select-usb-device')).toBe(1)
    expect(s.listenerCount('select-hid-device')).toBe(1)
    expect(s.listenerCount('select-serial-port')).toBe(1)
    expect(s.listenerCount('will-download')).toBe(1)
    expect(s.beforeRequestHandlers).toHaveLength(1)
    expect(s.responseStartedHandlers).toHaveLength(1)
    expect(s.permissionSetCount).toBe(30 * 3)

    const beforeRequest = s.beforeRequestHandlers[0]
    if (beforeRequest === undefined) throw new Error('missing_on_before_request')

    let latestResult: { cancel: boolean } | undefined
    beforeRequest({ url: `${ORIGIN}/api` }, (result) => { latestResult = result })
    expect(latestResult).toEqual({ cancel: true })

    configureInstanceSession(s as unknown as Session, owner(true))
    expect(s.listenerCount('will-download')).toBe(1)
    expect(s.beforeRequestHandlers).toHaveLength(1)
    expect(s.responseStartedHandlers).toHaveLength(1)
    beforeRequest({ url: `${ORIGIN}/api` }, (result) => { latestResult = result })
    expect(latestResult).toEqual({ cancel: false })
    beforeRequest({ url: 'http://127.0.0.1:24999/api' }, (result) => { latestResult = result })
    expect(latestResult).toEqual({ cancel: true })
  })

  it('keeps Session listener count flat across 20 view create/hibernate cycles', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    for (let i = 0; i < 20; i += 1) {
      await manager.create(profile(), 1, `${ORIGIN}/`)
      await manager.hibernate(CONN_ID)
    }
    const s = h.sessions.get(profile().partitionKey)
    if (s === undefined) throw new Error('session_not_created')
    expect(s.listenerCount('will-download')).toBe(1)
    expect(s.listenerCount('select-usb-device')).toBe(1)
    expect(s.beforeRequestHandlers).toHaveLength(1)
    expect(s.responseStartedHandlers).toHaveLength(1)
  })

  it('reloads only the exact active view without clearing its persistent session', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    const id = await manager.create(profile(), 5, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')

    await manager.reload(CONN_ID, id, 5)
    expect(view.webContents.reloadCalls).toBe(1)
    expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`])
    expect(view.webContents.session.clearStorageCalls).toBe(0)
    expect(view.webContents.session.clearCacheCalls).toBe(0)
    await expect(manager.reload(CONN_ID, id + 1, 5)).rejects.toThrow('web_view_not_active')
    await expect(manager.reload(CONN_ID, id, 6)).rejects.toThrow('web_view_not_active')
    expect(view.webContents.reloadCalls).toBe(1)
  })

  it('returns an API 401 to the clean DSH login root once, without cross-origin or reload loops', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    const id = await manager.create(profile(), 5, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')
    const responseStarted = view.webContents.session.responseStartedHandlers[0]
    if (responseStarted === undefined) throw new Error('response_handler_missing')
    // Updating only the owner must not silently unregister the active recovery hooks.
    configureInstanceSession(view.webContents.session as unknown as Session, owner(true))
    expect(view.webContents.session.responseStartedHandlers).toHaveLength(1)

    responseStarted({ url: `${ORIGIN}/`, statusCode: 401, webContentsId: id })
    responseStarted({ url: 'http://127.0.0.1:24999/api/session/list', statusCode: 401, webContentsId: id })
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id + 1 })
    expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`])

    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    await vi.waitFor(() => expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`, ORIGIN]))
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    responseStarted({ url: `${ORIGIN}/api/remote.mux`, statusCode: 401, webContentsId: id })
    expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`, ORIGIN])

    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 200, webContentsId: id })
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    await vi.waitFor(() => expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`, ORIGIN, ORIGIN]))
    expect(view.webContents.loadedUrls.every((url) => !url.includes('token='))).toBe(true)

    const nextId = await manager.create(profile(), 6, `${ORIGIN}/`)
    const nextView = h.views[1]
    if (nextView === undefined) throw new Error('next_view_missing')
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    expect(nextView.webContents.loadedUrls).toEqual([`${ORIGIN}/`])
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: nextId })
    await vi.waitFor(() => expect(nextView.webContents.loadedUrls).toEqual([`${ORIGIN}/`, ORIGIN]))
    await manager.destroy(CONN_ID, nextId, 6)
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: nextId })
    expect(nextView.webContents.loadedUrls).toEqual([`${ORIGIN}/`, ORIGIN])
  })

  it('isolates overlapping recovery loads and ignores stale list successes while navigation is pending', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    const id = await manager.create(profile(), 5, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')
    const responseStarted = view.webContents.session.responseStartedHandlers[0]
    if (responseStarted === undefined) throw new Error('response_handler_missing')

    let rejectOld!: (error: Error) => void
    const oldLoad = new Promise<void>((_resolve, reject) => { rejectOld = reject })
    view.webContents.loadImpl = () => oldLoad
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    expect(view.webContents.loadedUrls).toHaveLength(2)

    // Manual recovery supersedes the old navigation. Its late rejection must not unlock a newer attempt.
    await manager.reload(CONN_ID, id, 5)
    let resolveCurrent!: () => void
    const currentLoad = new Promise<void>((resolve) => { resolveCurrent = resolve })
    view.webContents.loadImpl = () => currentLoad
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    expect(view.webContents.loadedUrls).toHaveLength(3)
    rejectOld(new Error('old_navigation_aborted'))
    await Promise.resolve()
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    expect(view.webContents.loadedUrls).toHaveLength(3)

    // A response from the old page cannot unlock recovery before the clean-root navigation completes.
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 200, webContentsId: id })
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    expect(view.webContents.loadedUrls).toHaveLength(3)

    resolveCurrent()
    await currentLoad
    view.webContents.loadImpl = () => Promise.resolve()
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 200, webContentsId: id })
    responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
    await vi.waitFor(() => expect(view.webContents.loadedUrls).toHaveLength(4))
  })
})

describe('ElectronInstanceViewManager exact-handle lifecycle and hibernation', () => {
  it('keeps remote WebContentsView unprivileged and closes exact handles without crash callbacks', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const crashes: Array<[string, number, number, string | undefined]> = []
    const manager = new ElectronInstanceViewManager({
      window: win as never,
      ownerFor: () => owner(true),
      onCrash: (connectionId, generation, webContentsId, reason) => {
        crashes.push([connectionId, generation, webContentsId, reason])
      },
    })

    await manager.create(profile(), 5, `${ORIGIN}/`)
    const firstView = h.views[0]
    if (firstView === undefined) throw new Error('view_missing')
    const firstId = firstView.webContents.id
    expect(firstView.options).toMatchObject({
      webPreferences: {
        partition: profile().partitionKey,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    })
    expect((firstView.options as { webPreferences: { preload?: string } }).webPreferences.preload).toBeUndefined()
    expect(win.contentView.children).toContain(firstView)

    await manager.destroy(CONN_ID, firstId + 1, 5)
    await manager.destroy(CONN_ID, undefined, 99)
    expect(firstView.webContents.isDestroyed()).toBe(false)

    await manager.hibernate(CONN_ID, firstId, 5)
    expect(firstView.webContents.isDestroyed()).toBe(true)
    expect(firstView.webContents.closeCalls).toEqual([{ waitForBeforeUnload: false }])
    expect(win.contentView.children).not.toContain(firstView)
    firstView.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
    expect(crashes).toEqual([])

    await manager.create(profile(), 5, `${ORIGIN}/`)
    const secondView = h.views[1]
    if (secondView === undefined) throw new Error('second_view_missing')
    await manager.destroy(CONN_ID, firstId, 5)
    expect(secondView.webContents.isDestroyed()).toBe(false)

    secondView.webContents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 })
    expect(crashes).toEqual([])
    secondView.webContents.emit('render-process-gone', {}, { reason: 'oom', exitCode: 0 })
    expect(crashes).toEqual([[CONN_ID, 5, secondView.webContents.id, 'oom']])
  })

  it('closes and rejects a late loadURL result when hibernated mid-create', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })

    let releaseLoad!: () => void
    const pendingLoad = new Promise<void>((resolve) => { releaseLoad = resolve })
    h.defaultLoadImpl = () => pendingLoad

    const created: Promise<number | Error> = manager.create(profile(), 3, `${ORIGIN}/`).catch((error: unknown) => error as Error)
    await vi.waitFor(() => expect(win.contentView.children).toHaveLength(1))
    const firstView = h.views[0]
    if (firstView === undefined) throw new Error('view_missing')
    expect(win.contentView.children).toContain(firstView)

    await manager.hibernate(CONN_ID)
    expect(firstView.webContents.isDestroyed()).toBe(true)
    releaseLoad()
    const result = await created
    expect(result).toBeInstanceOf(Error)
    expect((result as Error).message).toBe('stale_view_creation')
    expect(win.contentView.children).toHaveLength(0)

    h.defaultLoadImpl = undefined
    const nextId = await manager.create(profile(), 4, `${ORIGIN}/`)
    expect(nextId).toBeGreaterThan(firstView.webContents.id)
    expect(win.contentView.children).toHaveLength(1)
  })

  it('closes views without crash reports when owning window closes', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const crashes: number[] = []
    const manager = new ElectronInstanceViewManager({
      window: win as never,
      ownerFor: () => owner(true),
      onCrash: (_id, _gen, wcId) => { crashes.push(wcId) },
    })
    await manager.create(profile(), 1, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')
    win.close()
    expect(view.webContents.isDestroyed()).toBe(true)
    expect(() => view.webContents.session).toThrow('Object has been destroyed')
    expect(win.contentView.children).toHaveLength(0)
    view.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
    expect(crashes).toEqual([])
    // Late teardown calls after native close remain idempotent and never touch destroyed session getters.
    await expect(manager.destroy(CONN_ID)).resolves.toBeUndefined()
    await expect(manager.shutdown()).resolves.toBeUndefined()
  })

  it('clears session recovery hooks on async destroyed using cached Session, never destroyed contents.session', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    const id = await manager.create(profile(), 7, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')
    const liveSession = view.webContents.session

    const clearSpy = vi.spyOn(webPolicy, 'clearInstanceSessionRecovery')
    try {
      await manager.destroy(CONN_ID, id, 7)
      await vi.waitFor(() => expect(view.webContents.isDestroyed()).toBe(true))
      expect(() => view.webContents.session).toThrow('Object has been destroyed')
      expect(clearSpy).toHaveBeenCalledWith(liveSession, expect.anything())
      expect(win.contentView.children).toHaveLength(0)

      // Recovery hooks for this view are gone: a late API 401 on this id must not trigger navigation.
      const responseStarted = liveSession.responseStartedHandlers[0]
      if (responseStarted === undefined) throw new Error('response_handler_missing')
      responseStarted({ url: `${ORIGIN}/api/session/list`, statusCode: 401, webContentsId: id })
      expect(view.webContents.loadedUrls).toEqual([`${ORIGIN}/`])

      await expect(manager.destroy(CONN_ID, id, 7)).resolves.toBeUndefined()
      expect(view.webContents.closeCalls).toHaveLength(1)
    } finally {
      clearSpy.mockRestore()
    }
  })

  it('closeRecord tolerates native WebContents teardown before the destroyed event is delivered', async () => {
    h.reset()
    const win = new h.FakeBaseWindow()
    const manager = new ElectronInstanceViewManager({ window: win as never, ownerFor: () => owner(true) })
    const id = await manager.create(profile(), 2, `${ORIGIN}/`)
    const view = h.views[0]
    if (view === undefined) throw new Error('view_missing')
    const wc = view.webContents

    // record.closed is still false, yet native contents.session already throws Object has been destroyed.
    wc.markDestroyedBeforeEvent()
    expect(wc.isDestroyed()).toBe(true)
    expect(() => wc.session).toThrow('Object has been destroyed')

    await expect(manager.destroy(CONN_ID, id, 2)).resolves.toBeUndefined()
    expect(win.contentView.children).toHaveLength(0)
    expect(wc.closeCalls).toHaveLength(0)

    // Late 'destroyed' delivery must also be safe and not touch contents.session.
    expect(() => wc.emit('destroyed')).not.toThrow()
  })
})

import { describe, expect, it, vi } from 'vitest'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'
import type { InstanceWebPolicyOwner } from '../../src/main/web/web-request-policy.js'

const h = vi.hoisted(() => {
  type Listener = (...args: never[]) => void
  class MiniEmitter {
    private readonly map = new Map<string, Set<Listener>>()
    on(event: string, fn: Listener): this {
      let s = this.map.get(event)
      if (s === undefined) { s = new Set(); this.map.set(event, s) }
      s.add(fn)
      return this
    }
    emit(event: string, ...args: unknown[]): boolean {
      const s = this.map.get(event)
      if (s === undefined) return false
      for (const fn of [...s]) (fn as (...a: unknown[]) => void)(...args)
      return true
    }
  }
  const makeSession = () => {
    const s = new MiniEmitter() as MiniEmitter & {
      webRequest: { onBeforeRequest: () => void; onResponseStarted: () => void }
      setPermissionCheckHandler: () => void
      setPermissionRequestHandler: () => void
      setDevicePermissionHandler: () => void
      clearStorageData: () => Promise<void>
      clearCache: () => Promise<void>
    }
    s.webRequest = { onBeforeRequest: () => undefined, onResponseStarted: () => undefined }
    s.setPermissionCheckHandler = () => undefined
    s.setPermissionRequestHandler = () => undefined
    s.setDevicePermissionHandler = () => undefined
    s.clearStorageData = async () => undefined
    s.clearCache = async () => undefined
    return s
  }
  class FakeWebContents extends MiniEmitter {
    readonly id: number
    private readonly sessionValue = makeSession()
    destroyed = false
    focusCalls = 0
    constructor(id: number) { super(); this.id = id }
    get session(): ReturnType<typeof makeSession> {
      if (this.destroyed) throw new Error('Object has been destroyed')
      return this.sessionValue
    }
    loadURL(_url: string): Promise<void> { return Promise.resolve() }
    reload(): void {}
    isDestroyed(): boolean { return this.destroyed }
    close(_opts?: { waitForBeforeUnload: boolean }): void {
      if (this.destroyed) return
      queueMicrotask(() => { this.destroyNow() })
    }
    destroyNow(): void {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('destroyed')
    }
    setWindowOpenHandler(_fn: unknown): void {}
    focus(): void { this.focusCalls += 1 }
  }
  class FakeView {
    visible = true
    bounds = { x: 0, y: 0, width: 0, height: 0 }
    constructor(readonly webContents: FakeWebContents) {}
    setBackgroundColor(_c: string): void {}
    setVisible(v: boolean): void { this.visible = v }
    setBounds(b: { x: number; y: number; width: number; height: number }): void { this.bounds = b }
  }
  class FakeContentView {
    children: FakeView[] = []
    addChildView(v: FakeView): void { this.removeChildView(v); this.children.push(v) }
    removeChildView(v: FakeView): void { this.children = this.children.filter((c) => c !== v) }
  }
  class FakeBaseWindow extends MiniEmitter {
    readonly contentView = new FakeContentView()
    readonly id: number
    destroyed = false
    constructor(id: number) { super(); this.id = id }
    isDestroyed(): boolean { return this.destroyed }
    close(): void {
      for (const child of [...this.contentView.children]) child.webContents.destroyNow()
      this.contentView.children = []
      this.destroyed = true
      this.emit('closed')
    }
  }
  const state = {
    views: [] as FakeView[],
    nextWcId: 500,
    FakeBaseWindow,
    FakeWebContents,
    FakeView,
  }
  return state
})

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BaseWindow: h.FakeBaseWindow,
  WebContentsView: class extends h.FakeView {
    constructor(_options: unknown) {
      super(new h.FakeWebContents(++h.nextWcId))
      h.views.push(this)
    }
  },
  session: { fromPartition: () => ({ clearStorageData: async () => undefined, clearCache: async () => undefined }) },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  shell: { openExternal: async () => undefined },
}))

import { ElectronInstanceViewManager } from '../../src/main/web/instance-view-manager.js'

// Build windows from the same fake class used inside the mock:
function makeWindow(id: number): InstanceType<typeof h.FakeBaseWindow> {
  return new h.FakeBaseWindow(id)
}

function profile(n: number): ConnectionProfileV1 {
  const id = `123e4567-e89b-42d3-a456-42661417${String(n).padStart(4, '0')}`
  return {
    connectionId: id,
    profileRevision: 1,
    displayName: `实例 ${n}`,
    color: '#928BFF',
    favorite: false,
    ssh: { target: 'host.invalid', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: 25000 + n },
    partitionKey: `persist:dshc-instance-${id}`,
    reconnect: { enabled: true, maxAttempts: 3 },
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  }
}

const owner = (): InstanceWebPolicyOwner => ({
  isNetworkAllowed: () => true,
  localOrigin: () => 'http://127.0.0.1:25001',
  confirmExternalLink: async () => false,
  openExternal: async () => undefined,
})

describe('ElectronInstanceViewManager multi-window Model A behavior', () => {
  it('shows different instances in different windows with independent active/bounds and new-window defaults', async () => {
    const w1 = makeWindow(11)
    const w2 = makeWindow(22)
    const manager = new ElectronInstanceViewManager({ window: w1 as never, ownerFor: owner })
    manager.registerWindow(w2 as never)

    await manager.createForWindow(profile(1), 1, 'http://127.0.0.1:25001/', w1.id)
    await manager.createForWindow(profile(2), 1, 'http://127.0.0.1:25002/', w2.id)
    expect(w1.contentView.children).toHaveLength(1)
    expect(w2.contentView.children).toHaveLength(1)
    const viewA = w1.contentView.children[0]
    const viewB = w2.contentView.children[0]
    if (viewA === undefined || viewB === undefined) throw new Error('views_missing')

    await manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 252, y: 70, width: 900, height: 700 })
    // Window 2 never inherited window 1 active/bounds: B not visible until window 2's own setActive.
    expect(viewA.visible).toBe(true)
    expect(viewB.visible).toBe(false)

    await manager.setActiveForWindow(w2.id, profile(2).connectionId, { x: 10, y: 20, width: 640, height: 480 })
    expect(viewA.visible).toBe(true)
    expect(viewB.visible).toBe(true)
    expect(viewA.bounds).toEqual({ x: 252, y: 70, width: 900, height: 700 })
    expect(viewB.bounds).toEqual({ x: 10, y: 20, width: 640, height: 480 })

    // Registering a third window later never disturbs existing windows' visibility or bounds.
    const w3 = makeWindow(33)
    manager.registerWindow(w3 as never)
    await manager.setActiveForWindow(w2.id, profile(2).connectionId, { x: 10, y: 20, width: 640, height: 480 })
    expect(viewA.visible).toBe(true)
    expect(viewA.bounds).toEqual({ x: 252, y: 70, width: 900, height: 700 })
    expect(viewB.visible).toBe(true)
  })

  it('never holds two WebContents for one connectionId and removes stale view from prior window', async () => {
    const w1 = makeWindow(101)
    const w2 = makeWindow(202)
    const manager = new ElectronInstanceViewManager({ window: w1 as never, ownerFor: owner })
    manager.registerWindow(w2 as never)

    await manager.createForWindow(profile(1), 1, 'http://127.0.0.1:25001/', w1.id)
    expect(w1.contentView.children).toHaveLength(1)
    await manager.createForWindow(profile(1), 1, 'http://127.0.0.1:25001/', w2.id)
    // Old record closed and removed from w1; at most one view total for connectionId.
    expect(w1.contentView.children).toHaveLength(0)
    expect(w2.contentView.children).toHaveLength(1)
    const current = w2.contentView.children[0]
    if (current === undefined) throw new Error('current_missing')
    await manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 0, y: 0, width: 100, height: 100 })
    // Even if w1 layout says active, record belongs to w2 and is never shown in w1.
    expect(current.visible).toBe(false)
  })

  it('rejects non-finite bounds and unregisters only one closed window without stopping others', async () => {
    const w1 = makeWindow(1001)
    const w2 = makeWindow(1002)
    const manager = new ElectronInstanceViewManager({ window: w1 as never, ownerFor: owner })
    manager.registerWindow(w2 as never)

    await manager.createForWindow(profile(1), 1, 'http://127.0.0.1:25001/', w1.id)
    await manager.createForWindow(profile(2), 1, 'http://127.0.0.1:25002/', w2.id)
    await manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 0, y: 0, width: 400, height: 300 })
    await expect(manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 0, y: 0, width: Number.NaN, height: 300 }))
      .rejects.toThrow('shell_bounds_invalid')
    await expect(manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 0, y: 0, width: 0, height: 300 }))
      .rejects.toThrow('shell_bounds_invalid')
    expect(w1.contentView.children[0]?.bounds).toEqual({ x: 0, y: 0, width: 400, height: 300 })

    // Close window 2: only B destroyed, A in window 1 still alive and can be controlled.
    w2.close()
    expect(w2.contentView.children).toHaveLength(0)
    expect(w1.contentView.children).toHaveLength(1)
    const viewA = w1.contentView.children[0]
    expect(viewA?.webContents.isDestroyed()).toBe(false)
    await manager.setActiveForWindow(w1.id, profile(1).connectionId, { x: 5, y: 5, width: 500, height: 400 })
    expect(viewA?.bounds).toEqual({ x: 5, y: 5, width: 500, height: 400 })
  })
})

import { app, BaseWindow, dialog, session, shell, WebContentsView, type Session, type WebContents } from 'electron'
import type { ConnectionProfileV1 } from '../../shared/profile.js'
import type { ShellRect } from '../../shared/shell-contract.js'
import type { InstanceViewManager } from '../connection/connection-service.js'
import {
  clearInstanceSessionRecovery,
  configureInstanceSession,
  configureRemoteWebContents,
  remoteWebPreferences,
  type InstanceWebPolicyOwner,
  type InstanceWebRecoveryHooks,
} from './web-request-policy.js'

interface InstanceViewRecord {
  view: WebContentsView
  contents: WebContents
  /** Captured while WebContents is alive; reading contents.session after 'destroyed' throws. */
  session: Session
  hostWindow: BaseWindow
  ownerWindowId: number
  connectionId: string
  generation: number
  webContentsId: number
  recoveryHooks: InstanceWebRecoveryHooks
  authenticationRecoveryPending: boolean
  authenticationRecoveryEpoch: number
  authenticationRecoveryLoadInFlight: boolean
  intentionalClose: boolean
  closed: boolean
}

interface WindowLayoutState {
  activeId: string | null
  bounds: ShellRect
  focusedId: string | null
}

const INITIAL_VIEW_BOUNDS: ShellRect = { x: 252, y: 112, width: 900, height: 600 }

export class ElectronInstanceViewManager implements InstanceViewManager {
  private readonly defaultWindowId: number
  private readonly ownerFor: (connectionId: string) => InstanceWebPolicyOwner
  private readonly onCrash?: (connectionId: string, generation: number, webContentsId: number, reason?: string) => void
  private readonly onViewAdded?: (windowId: number) => void
  private readonly views = new Map<string, InstanceViewRecord>()
  private readonly windows = new Map<number, BaseWindow>()
  private readonly layouts = new Map<number, WindowLayoutState>()
  private readonly closedHookWindows = new Set<BaseWindow>()
  private shuttingDown = false

  constructor(options: {
    window: BaseWindow
    ownerFor: (connectionId: string) => InstanceWebPolicyOwner
    onCrash?: (connectionId: string, generation: number, webContentsId: number, reason?: string) => void
    onViewAdded?: (windowId: number) => void
  }) {
    this.defaultWindowId = typeof options.window.id === 'number' ? options.window.id : 1
    this.ownerFor = options.ownerFor
    this.onCrash = options.onCrash
    this.onViewAdded = options.onViewAdded
    this.registerWindow(options.window)
  }

  registerWindow(window: BaseWindow): void {
    const windowId = typeof window.id === 'number' ? window.id : this.defaultWindowId
    this.windows.set(windowId, window)
    if (!this.layouts.has(windowId)) {
      // Fresh per-window state: never inherit another window's active instance or bounds.
      this.layouts.set(windowId, { activeId: null, bounds: { ...INITIAL_VIEW_BOUNDS }, focusedId: null })
    }
    if (!this.closedHookWindows.has(window)) {
      this.closedHookWindows.add(window)
      // Child views die with their BaseWindow; close them via intentional path so late
      // render-process-gone events never rebuild pages or trigger crash recovery.
      window.on('closed', () => {
        this.closedHookWindows.delete(window)
        this.unregisterWindow(windowId)
      })
    }
  }

  unregisterWindow(windowId: number): void {
    for (const record of [...this.views.values()]) {
      if (record.ownerWindowId === windowId) this.closeRecord(record)
    }
    this.layouts.delete(windowId)
    this.windows.delete(windowId)
  }

  async create(profile: ConnectionProfileV1, generation: number, url: string): Promise<number> {
    return this.createForWindow(profile, generation, url, this.defaultWindowId)
  }

  async createForWindow(profile: ConnectionProfileV1, generation: number, url: string, windowId: number): Promise<number> {
    const hostWindow = this.windows.get(windowId)
    if (hostWindow === undefined) throw new Error('window_not_registered')
    if (hostWindow.isDestroyed() || this.shuttingDown) throw new Error('window_not_available')

    // Model A: at most one remote WebContents per connectionId globally; replace via exact old handle.
    const previous = this.views.get(profile.connectionId)
    if (previous !== undefined) this.closeRecord(previous)

    const owner = this.ownerFor(profile.connectionId)
    const view = new WebContentsView({ webPreferences: remoteWebPreferences(profile.partitionKey, !app.isPackaged) })
    const contents = view.webContents
    const instanceSession = contents.session
    const recoveryHooks: InstanceWebRecoveryHooks = {
      authenticationRequired: (webContentsId) => {
        if (
          webContentsId !== record.webContentsId ||
          record.closed || record.intentionalClose || contents.isDestroyed() ||
          this.views.get(record.connectionId) !== record ||
          record.authenticationRecoveryPending || !owner.isNetworkAllowed()
        ) return
        // A runtime API 401 means the current page cannot recover its data by retrying alone.
        // Navigate this exact view to its clean, fixed Origin; DSH owns Token -> Cookie exchange.
        const epoch = ++record.authenticationRecoveryEpoch
        record.authenticationRecoveryPending = true
        record.authenticationRecoveryLoadInFlight = true
        void contents.loadURL(owner.localOrigin()).then(
          () => {
            if (record.authenticationRecoveryEpoch !== epoch || this.views.get(record.connectionId) !== record) return
            record.authenticationRecoveryLoadInFlight = false
          },
          () => {
            if (record.authenticationRecoveryEpoch !== epoch || this.views.get(record.connectionId) !== record) return
            record.authenticationRecoveryLoadInFlight = false
            record.authenticationRecoveryPending = false
          },
        )
      },
      authenticationRecovered: (webContentsId) => {
        if (
          webContentsId === record.webContentsId &&
          this.views.get(record.connectionId) === record &&
          !record.authenticationRecoveryLoadInFlight
        ) record.authenticationRecoveryPending = false
      },
    }
    const record: InstanceViewRecord = {
      view,
      contents,
      session: instanceSession,
      hostWindow,
      ownerWindowId: windowId,
      connectionId: profile.connectionId,
      generation,
      webContentsId: contents.id,
      recoveryHooks,
      authenticationRecoveryPending: false,
      authenticationRecoveryEpoch: 0,
      authenticationRecoveryLoadInFlight: false,
      intentionalClose: false,
      closed: false,
    }
    configureInstanceSession(instanceSession, owner, recoveryHooks)
    configureRemoteWebContents(contents, owner)
    contents.on('render-process-gone', (_event, details) => {
      if (record.intentionalClose || record.closed) return
      if (this.views.get(record.connectionId) !== record) return
      if (details?.reason === 'clean-exit') return
      this.onCrash?.(record.connectionId, generation, record.webContentsId, details?.reason)
    })
    contents.on('destroyed', () => {
      record.closed = true
      record.authenticationRecoveryEpoch += 1
      record.authenticationRecoveryLoadInFlight = false
      if (this.views.get(record.connectionId) === record) this.views.delete(record.connectionId)
      // WebContents is already destroyed here; only use the Session reference cached at creation.
      clearInstanceSessionRecovery(instanceSession, record.recoveryHooks)
    })
    view.setBackgroundColor('#151517')
    view.setVisible(false)
    this.views.set(record.connectionId, record)
    try {
      if (!this.shuttingDown && !hostWindow.isDestroyed()) {
        hostWindow.contentView.addChildView(view)
        // Notify the shell so it can restore shellView z-order (e.g. immersive chrome stays on top).
        this.onViewAdded?.(windowId)
      }
      this.applyLayoutForWindow(windowId)
      await contents.loadURL(url)
    } catch (error) {
      this.closeRecord(record)
      throw error
    }
    if (record.closed || record.intentionalClose || contents.isDestroyed() || this.views.get(record.connectionId) !== record) {
      this.closeRecord(record)
      throw new Error('stale_view_creation')
    }
    return record.webContentsId
  }

  async destroy(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    const record = this.views.get(connectionId)
    if (record === undefined || record.closed) return
    if (webContentsId !== undefined) {
      if (record.webContentsId !== webContentsId) return
    } else if (generation !== undefined && record.generation !== generation) {
      return
    }
    this.closeRecord(record)
  }

  async reload(connectionId: string, webContentsId: number, generation: number): Promise<void> {
    const record = this.views.get(connectionId)
    if (
      record === undefined || record.closed || record.contents.isDestroyed() ||
      record.webContentsId !== webContentsId || record.generation !== generation
    ) throw new Error('web_view_not_active')
    record.authenticationRecoveryEpoch += 1
    record.authenticationRecoveryPending = false
    record.authenticationRecoveryLoadInFlight = false
    record.contents.reload()
  }

  async hibernate(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    await this.destroy(connectionId, webContentsId, generation)
  }

  async clearWebData(profile: ConnectionProfileV1): Promise<void> {
    const record = this.views.get(profile.connectionId)
    if (record !== undefined) this.closeRecord(record)
    const partitionSession = session.fromPartition(profile.partitionKey)
    await partitionSession.clearStorageData()
    await partitionSession.clearCache()
  }

  async setActive(connectionId: string | null, bounds: ShellRect): Promise<void> {
    await this.setActiveForWindow(this.defaultWindowId, connectionId, bounds)
  }

  async setActiveForWindow(windowId: number, connectionId: string | null, bounds: ShellRect): Promise<void> {
    if (
      !Number.isFinite(bounds.x) ||
      !Number.isFinite(bounds.y) ||
      !Number.isFinite(bounds.width) ||
      !Number.isFinite(bounds.height) ||
      bounds.width < 1 ||
      bounds.height < 1
    ) {
      throw new Error('shell_bounds_invalid')
    }
    const layout = this.layouts.get(windowId)
    if (layout === undefined || this.shuttingDown) return
    layout.activeId = connectionId
    layout.bounds = { ...bounds }
    this.applyLayoutForWindow(windowId)
  }

  focus(connectionId: string, windowId?: number): void {
    if (this.shuttingDown) return
    const record = this.views.get(connectionId)
    if (record === undefined || record.closed || record.contents.isDestroyed()) return
    // Never focus a view owned by another window or not currently visible/active in the target window.
    if (windowId !== undefined && record.ownerWindowId !== windowId) return
    const layout = this.layouts.get(record.ownerWindowId)
    if (layout === undefined || layout.activeId !== connectionId) return
    try {
      record.contents.focus()
      layout.focusedId = connectionId
    } catch {
      // Focus is best-effort when native view/window is mid-teardown.
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    for (const record of [...this.views.values()]) this.closeRecord(record)
    this.layouts.clear()
    this.windows.clear()
  }

  /** Idempotent cleanup that only ever touches this closure's own native handles. */
  private closeRecord(record: InstanceViewRecord): void {
    if (record.closed) return
    record.closed = true
    record.intentionalClose = true
    record.authenticationRecoveryEpoch += 1
    record.authenticationRecoveryLoadInFlight = false
    clearInstanceSessionRecovery(record.session, record.recoveryHooks)
    if (this.views.get(record.connectionId) === record) this.views.delete(record.connectionId)
    const layout = this.layouts.get(record.ownerWindowId)
    if (layout !== undefined && layout.focusedId === record.connectionId) layout.focusedId = null
    try {
      record.hostWindow.contentView.removeChildView(record.view)
    } catch {
      // Parent view or window was already torn down by the platform.
    }
    try {
      if (!record.contents.isDestroyed()) record.contents.close({ waitForBeforeUnload: false })
    } catch {
      // WebContents already destroyed.
    }
  }

  private applyLayoutForWindow(windowId: number): void {
    const window = this.windows.get(windowId)
    const layout = this.layouts.get(windowId)
    if (window === undefined || layout === undefined || this.shuttingDown || window.isDestroyed()) return
    const nextBounds = {
      x: Math.max(0, Math.round(layout.bounds.x)),
      y: Math.max(0, Math.round(layout.bounds.y)),
      width: Math.max(1, Math.round(layout.bounds.width)),
      height: Math.max(1, Math.round(layout.bounds.height)),
    }
    for (const record of this.views.values()) {
      if (record.ownerWindowId !== windowId || record.closed || record.contents.isDestroyed()) continue
      const active = record.connectionId === layout.activeId
      record.view.setVisible(active)
      if (active) {
        record.view.setBounds(nextBounds)
        if (layout.focusedId !== record.connectionId) {
          try {
            record.contents.focus()
          } catch {
            // Focus is best-effort when native view/window is mid-teardown.
          }
          layout.focusedId = record.connectionId
        }
      }
    }
    if (layout.activeId === null) layout.focusedId = null
  }
}

export function createNativeExternalLinkOwner(connectionId: string, options: {
  isNetworkAllowed: (connectionId: string) => boolean
  localOrigin: (connectionId: string) => string
}): InstanceWebPolicyOwner {
  return {
    isNetworkAllowed: () => options.isNetworkAllowed(connectionId),
    localOrigin: () => options.localOrigin(connectionId),
    confirmExternalLink: async (url) => {
      const result = await dialog.showMessageBox({
        type: 'warning',
        title: '打开外部链接？',
        message: '该链接将在系统浏览器中打开，与当前 DSH 实例分离。',
        detail: url,
        buttons: ['取消', '打开链接'],
        defaultId: 0,
        cancelId: 0,
      })
      return result.response === 1
    },
    openExternal: async (url) => {
      await shell.openExternal(url)
    },
  }
}

import { app, BaseWindow, dialog, session, shell, WebContentsView } from 'electron'
import type { ConnectionProfileV1 } from '../../shared/profile.js'
import type { ShellRect } from '../../shared/shell-contract.js'
import type { InstanceViewManager } from '../connection/connection-service.js'
import {
  configureInstanceSession,
  configureRemoteWebContents,
  remoteWebPreferences,
  type InstanceWebPolicyOwner,
} from './web-request-policy.js'

interface InstanceViewRecord {
  view: WebContentsView
  generation: number
}

export class ElectronInstanceViewManager implements InstanceViewManager {
  private readonly window: BaseWindow
  private readonly ownerFor: (connectionId: string) => InstanceWebPolicyOwner
  private readonly onCrash?: (connectionId: string, generation: number, webContentsId: number) => void
  private readonly onViewAdded?: () => void
  private readonly views = new Map<string, InstanceViewRecord>()
  private activeId: string | null = null
  private bounds: ShellRect = { x: 252, y: 112, width: 900, height: 600 }

  constructor(options: {
    window: BaseWindow
    ownerFor: (connectionId: string) => InstanceWebPolicyOwner
    onCrash?: (connectionId: string, generation: number, webContentsId: number) => void
    onViewAdded?: () => void
  }) {
    this.window = options.window
    this.ownerFor = options.ownerFor
    this.onCrash = options.onCrash
    this.onViewAdded = options.onViewAdded
  }

  async create(profile: ConnectionProfileV1, generation: number, url: string): Promise<number> {
    await this.destroy(profile.connectionId)
    const owner = this.ownerFor(profile.connectionId)
    const view = new WebContentsView({ webPreferences: remoteWebPreferences(profile.partitionKey, !app.isPackaged) })
    const contents = view.webContents
    configureInstanceSession(contents.session, owner)
    configureRemoteWebContents(contents, owner)
    contents.on('render-process-gone', () => {
      this.onCrash?.(profile.connectionId, generation, contents.id)
    })
    view.setBackgroundColor('#121215')
    view.setVisible(false)
    this.window.contentView.addChildView(view)
    this.onViewAdded?.()
    this.views.set(profile.connectionId, { view, generation })
    this.applyLayout()
    await contents.loadURL(url)
    return contents.id
  }

  async destroy(connectionId: string, webContentsId?: number): Promise<void> {
    const record = this.views.get(connectionId)
    if (record === undefined) return
    if (webContentsId !== undefined && record.view.webContents.id !== webContentsId) return
    this.views.delete(connectionId)
    this.window.contentView.removeChildView(record.view)
    if (!record.view.webContents.isDestroyed()) record.view.webContents.close({ waitForBeforeUnload: false })
  }

  async clearWebData(profile: ConnectionProfileV1): Promise<void> {
    await this.destroy(profile.connectionId)
    const partitionSession = session.fromPartition(profile.partitionKey)
    await partitionSession.clearStorageData()
    await partitionSession.clearCache()
  }

  async setActive(connectionId: string | null, bounds: ShellRect): Promise<void> {
    this.activeId = connectionId
    this.bounds = bounds
    this.applyLayout()
  }

  focus(connectionId: string): void {
    if (connectionId !== this.activeId) return
    const record = this.views.get(connectionId)
    if (record === undefined || record.view.webContents.isDestroyed()) return
    record.view.webContents.focus()
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.views.keys()].map(async (connectionId) => this.destroy(connectionId)))
  }

  private applyLayout(): void {
    for (const [connectionId, record] of this.views) {
      const active = connectionId === this.activeId
      record.view.setVisible(active)
      if (active) {
        record.view.setBounds({
          x: Math.max(0, Math.round(this.bounds.x)),
          y: Math.max(0, Math.round(this.bounds.y)),
          width: Math.max(1, Math.round(this.bounds.width)),
          height: Math.max(1, Math.round(this.bounds.height)),
        })
      }
    }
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

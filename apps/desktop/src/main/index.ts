import { app, BaseWindow, ipcMain, Menu, powerMonitor, WebContentsView, dialog, protocol } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConnectionService } from './connection/connection-service.js'
import { ProfileStore } from './store/profile-store.js'
import { ProfileTransferController } from './store/profile-transfer-controller.js'
import { DesktopSettingsStore } from './store/desktop-settings-store.js'
import { AutoHibernationPolicy } from './web/hibernation-policy.js'
import { GuardedMasterAdapter, HostKeyStore } from './ssh/host-key-store.js'
import { OpenSshMasterAdapter } from './ssh/openssh-channel.js'
import { AskpassBridge } from './ssh/askpass-bridge.js'
import { SshConfigController } from './ssh/ssh-config-controller.js'
import { ElectronInstanceViewManager, createNativeExternalLinkOwner } from './web/instance-view-manager.js'
import { WindowContextRegistry, assertShellSenderContext, isValidShellRect, promptOverlayWindowSelection, windowTitleForDisplayName, type ShellWindowContext } from './window/window-registry.js'
import { DESKTOP_APP_NAME, legacyDesktopUserDataPath, resolveDesktopUserDataPath } from './app-paths.js'
import { isConnectionOpen } from '../shared/connection.js'
import type { SaveProfileInput, SaveProfilePatchInput } from '../shared/profile.js'
import type { ShellActiveViewOptions, ShellCommand, ShellPresentationState, ShellRect, WorkspaceCommand } from '../shared/shell-contract.js'
import type { ApplyProfileImportInput, LocalFileReferenceKind } from '../shared/profile-transfer-shell.js'

const moduleDirectory = dirname(fileURLToPath(import.meta.url))
const preloadPath = join(moduleDirectory, '../preload/index.cjs')
const rendererDirectory = join(moduleDirectory, '../renderer')
const rendererPath = join(rendererDirectory, 'index.html')
const shellUrl = 'dsh-shell://app/index.html'
const smokeMode = process.env.DSHC_DESKTOP_SMOKE === '1'
let quitting = false

protocol.registerSchemesAsPrivileged([{
  scheme: 'dsh-shell',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: false },
}])

const appDataPath = app.getPath('appData')
const userDataPath = resolveDesktopUserDataPath({
  appDataPath,
  envOverride: process.env.DSHC_DESKTOP_USER_DATA,
  isPackaged: app.isPackaged,
  smokeMode,
  smokeDefaultPath: join(process.cwd(), '.tmp', 'desktop-user-data'),
  legacyDirectoryExists: existsSync(legacyDesktopUserDataPath(appDataPath)),
})
if (userDataPath !== undefined) app.setPath('userData', userDataPath)

function smokeStage(stage: string): void {
  if (smokeMode) process.stdout.write(`${JSON.stringify({ type: 'desktop_smoke_stage', stage })}\n`)
}

function registerShellProtocol(): void {
  protocol.handle('dsh-shell', async (request) => {
    try {
      const url = new URL(request.url)
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/u, '') || 'index.html'
      const filePath = resolve(rendererDirectory, relative)
      if (url.host !== 'app' || !filePath.startsWith(`${rendererDirectory}${sep}`)) {
        return new Response('Not found', { status: 404 })
      }
      const extension = filePath.split('.').at(-1)
      const contentType = extension === 'html' ? 'text/html; charset=utf-8'
        : extension === 'js' ? 'text/javascript; charset=utf-8'
          : extension === 'css' ? 'text/css; charset=utf-8'
            : extension === 'svg' ? 'image/svg+xml'
              : 'application/octet-stream'
      const body = await readFile(filePath)
      return new Response(new Uint8Array(body), {
        headers: { 'content-type': contentType, 'x-content-type-options': 'nosniff' },
      })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

function focusBaseWindow(window: BaseWindow): void {
  if (window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
}

async function createDesktopApplication(): Promise<void> {
  registerShellProtocol()
  if (smokeMode && app.isPackaged) {
    for (const helper of ['ssh-supervisor', 'ssh-askpass']) {
      if (!existsSync(join(process.resourcesPath, helper))) throw new Error(`packaged_helper_missing_${helper}`)
    }
    smokeStage('native_resources_verified')
  }

  const registry = new WindowContextRegistry()
  const expectedShellUrl = (): string => process.env.ELECTRON_RENDERER_URL ?? shellUrl

  const buildNativeShellWindow = (): { window: BaseWindow; shellView: WebContentsView } => {
    const window = new BaseWindow({
      width: 1280,
      height: 820,
      minWidth: 840,
      minHeight: 600,
      show: false,
      backgroundColor: '#151517',
      title: 'DSH Connect',
    })
    const shellView = new WebContentsView({
      webPreferences: {
        preload: preloadPath,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        devTools: !app.isPackaged,
      },
    })
    return { window, shellView }
  }

  const mainNative = buildNativeShellWindow()
  let service: ConnectionService
  let autoHibernation: AutoHibernationPolicy | undefined
  let sshConfig: SshConfigController | undefined
  let profileTransfers: ProfileTransferController | undefined
  const windowStateQueues = new Map<number, Promise<void>>()

  // Serialize both native layout and ShellWindowContext reads/writes per window. ConnectionService's
  // own layout queue cannot prevent a later presentation IPC from capturing stale ctx before awaiting.
  const enqueueWindowState = <T>(windowId: number, operation: () => Promise<T>): Promise<T> => {
    const previous = windowStateQueues.get(windowId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    const settled = result.then(() => undefined, () => undefined)
    windowStateQueues.set(windowId, settled)
    void settled.then(() => {
      if (windowStateQueues.get(windowId) === settled) windowStateQueues.delete(windowId)
    })
    return result
  }

  const fullContentBounds = (ctx: ShellWindowContext): ShellRect => {
    const [width = 1280, height = 820] = ctx.window.getContentSize()
    return { x: 0, y: 0, width, height }
  }

  // Per-window shell chrome layout: full-window Shell below remote view in normal mode, or a
  // compact floating bar above the remote view in immersive mode (model from #150, scoped by window).
  const layoutShellForWindow = (ctx: ShellWindowContext): void => {
    if (quitting || ctx.window.isDestroyed() || ctx.shellView.webContents.isDestroyed()) return
    const content = fullContentBounds(ctx)
    const background = ctx.presentation.mode === 'immersive' ? '#00000000' : '#151517'
    if (ctx.shellBackground !== background) {
      ctx.shellView.setBackgroundColor(background)
      ctx.shellBackground = background
    }
    if (ctx.presentation.mode === 'normal') {
      ctx.window.contentView.addChildView(ctx.shellView, 0)
      ctx.shellView.setBounds(content)
      return
    }
    const expanded = ctx.presentation.controls === 'expanded'
    const width = Math.min(expanded ? 460 : 160, Math.max(1, content.width - 24))
    const height = expanded ? 52 : 6
    ctx.shellView.setBounds({
      x: Math.max(0, Math.round((content.width - width) / 2)),
      y: 0,
      width,
      height,
    })
    ctx.window.contentView.addChildView(ctx.shellView)
  }

  const resizeShellForWindow = (ctx: ShellWindowContext): void => {
    if (quitting || ctx.window.isDestroyed()) return
    void enqueueWindowState(ctx.windowId, async () => {
      if (quitting || ctx.window.isDestroyed()) return
      layoutShellForWindow(ctx)
      if (ctx.presentation.mode === 'immersive') {
        await service.setActiveViewForWindow(ctx.windowId, ctx.displayedConnectionId, fullContentBounds(ctx)).catch(() => undefined)
      }
    }).catch(() => undefined)
  }

  const views = new ElectronInstanceViewManager({
    window: mainNative.window,
    onViewAdded: (windowId: number) => {
      const ctx = registry.get(windowId)
      if (ctx !== undefined) layoutShellForWindow(ctx)
    },
    ownerFor: (connectionId) => createNativeExternalLinkOwner(connectionId, {
      isNetworkAllowed: (id) => service.isNetworkAllowed(id),
      localOrigin: (id) => service.localOrigin(id),
    }),
    onCrash: (connectionId, generation, webContentsId) => {
      void service.webContentsCrashed(connectionId, generation, webContentsId).catch(() => undefined)
    },
  })

  const updateAutoHibernation = (): void => {
    if (autoHibernation === undefined) return
    autoHibernation.update(service.list().map(({ profile, runtime }) => ({
      connectionId: profile.connectionId,
      phase: runtime.phase,
      viewState: runtime.viewState,
      visible: registry.isInstanceVisibleInAnyWindow(profile.connectionId),
    })))
  }

  const syncWindowTitles = (): void => {
    const displayNames = new Map(service.list().map(({ profile }) => [profile.connectionId, profile.displayName]))
    for (const ctx of registry.list()) {
      if (ctx.window.isDestroyed()) continue
      const name = ctx.activeConnectionId === null ? undefined : displayNames.get(ctx.activeConnectionId)
      ctx.window.setTitle(windowTitleForDisplayName(name))
    }
  }

  const sendShellCommand = (ctx: ShellWindowContext, command: ShellCommand): void => {
    if (!ctx.shellView.webContents.isDestroyed()) ctx.shellView.webContents.send('shell.command', command)
  }

  const sendWorkspaceCommand = (ctx: ShellWindowContext, command: WorkspaceCommand): void => {
    if (!ctx.shellView.webContents.isDestroyed()) ctx.shellView.webContents.send('workspace.command', command)
  }

  const registerShellWindowNative = (
    native: { window: BaseWindow; shellView: WebContentsView },
    options: { initialConnectionId: string | null; autoSelectOpen: boolean },
  ): ShellWindowContext => {
    const { window, shellView } = native
    shellView.webContents.on('will-navigate', (event) => event.preventDefault())
    shellView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    shellView.webContents.on('page-title-updated', (event) => event.preventDefault())
    window.contentView.addChildView(shellView)
    views.registerWindow(window)
    const ctx = registry.register({
      window,
      shellView,
      expectedUrl: expectedShellUrl(),
      initialConnectionId: options.initialConnectionId,
      autoSelectOpen: options.autoSelectOpen,
    })
    layoutShellForWindow(ctx)
    window.on('resize', () => resizeShellForWindow(ctx))
    window.on('enter-full-screen', () => resizeShellForWindow(ctx))
    window.on('leave-full-screen', () => resizeShellForWindow(ctx))
    window.on('focus', () => {
      registry.markFocused(ctx.windowId)
      updateAutoHibernation()
    })
    window.on('show', updateAutoHibernation)
    window.on('hide', updateAutoHibernation)
    window.on('minimize', updateAutoHibernation)
    window.on('restore', updateAutoHibernation)
    window.on('close', updateAutoHibernation)
    window.on('closed', () => {
      registry.unregister(ctx.windowId)
      updateAutoHibernation()
      if (quitting) return
      const owned = service.getConnectionIdsOwnedByWindow(ctx.windowId)
      for (const connectionId of owned) autoHibernation?.cancel(connectionId)
      if (owned.length > 0) {
        void Promise.allSettled(owned.map((connectionId) => service.disconnect(connectionId))).then(() => {
          syncWindowTitles()
          updateAutoHibernation()
        })
      }
    })
    return ctx
  }

  const loadShellRenderer = async (ctx: ShellWindowContext, verifyBridge: boolean): Promise<void> => {
    if (smokeMode && verifyBridge) {
      process.stdout.write(`${JSON.stringify({
        type: 'desktop_smoke_files', packaged: app.isPackaged,
        rendererExists: existsSync(rendererPath), preloadExists: existsSync(preloadPath),
      })}\n`)
    }
    const developmentUrl = process.env.ELECTRON_RENDERER_URL
    if (developmentUrl !== undefined) await ctx.shellView.webContents.loadURL(developmentUrl)
    else await ctx.shellView.webContents.loadURL(shellUrl)
    if (verifyBridge) {
      const bridge = await ctx.shellView.webContents.executeJavaScript('typeof window.dshcDesktop', true) as unknown
      if (bridge !== 'object') throw new Error('shell_bridge_unavailable')
      smokeStage('shell_bridge_verified')
    }
  }

  const store = new ProfileStore(join(app.getPath('userData'), 'profiles.json'))
  const hostKeys = new HostKeyStore(join(app.getPath('userData'), 'known_hosts'))
  const askpass = new AskpassBridge({
    onRequest: (input) => service.requestAuthPrompt(input),
    onResponse: (promptId, reply) => service.respondAuthPrompt(promptId, reply),
  })
  await askpass.start()
  const openMaster = new OpenSshMasterAdapter({
    appKnownHostsPath: hostKeys.filePath,
    resolveAskpass: (profile, attemptId) => profile.ssh.authMethod === 'agent' ? undefined : askpass.issue(profile, attemptId),
    supervisor: {
      commandPath: process.env.DSH_SSH_SUPERVISOR_PATH ?? (app.isPackaged ? join(process.resourcesPath, 'ssh-supervisor') : undefined),
      env: { ...process.env, DSH_SSH_ASKPASS_SOCKET: askpass.socketPath },
    },
  })
  const master = new GuardedMasterAdapter(openMaster, hostKeys)
  service = new ConnectionService({
    store, master, hostKeys, views,
    defaultWindowId: mainNative.window.id,
    cancelAttempt: (_connectionId, attemptId) => {
      askpass.invalidate(attemptId)
    },
    onSnapshot: (snapshot) => {
      for (const ctx of registry.list()) {
        if (!ctx.shellView.webContents.isDestroyed()) ctx.shellView.webContents.send('connection.changed', snapshot)
      }
      syncWindowTitles()
      updateAutoHibernation()
    },
    onPrompt: (prompt) => {
      const ownerWindowId = service.getConnectionOwnerWindowId(prompt.connectionId)
      const targetCtx = registry.get(ownerWindowId) ?? registry.get(mainNative.window.id) ?? registry.mostRecentlyFocused()
      if (targetCtx === undefined) return
      // Background auth prompts remain non-intrusive badges. An actually auto-opened prompt must uncover
      // and focus the Shell before delivery; its native title follows the prompt identity, not the old tab.
      void enqueueWindowState(targetCtx.windowId, async () => {
        const headPromptId = service.listInteractionPromptsForWindow(targetCtx.windowId)[0]?.promptId
        const modalCandidate = headPromptId === prompt.promptId &&
          (prompt.kind === 'host_key' || prompt.connectionId === targetCtx.activeConnectionId)
        if (modalCandidate) {
          registry.setWindowSelection(targetCtx.windowId, promptOverlayWindowSelection(prompt.connectionId))
          syncWindowTitles()
          updateAutoHibernation()
          await service.setActiveViewForWindow(targetCtx.windowId, null, targetCtx.normalBounds).catch(() => undefined)
          if (targetCtx.shellView.webContents.isDestroyed()) return
          targetCtx.shellView.webContents.focus()
          updateAutoHibernation()
        }
        if (!targetCtx.shellView.webContents.isDestroyed()) targetCtx.shellView.webContents.send('interaction.required', prompt)
      }).catch(() => undefined)
    },
  })
  await service.initialize()
  const settings = new DesktopSettingsStore(join(app.getPath('userData'), 'settings.json'))
  autoHibernation = new AutoHibernationPolicy({
    timeoutMs: await settings.getAutoHibernationTimeoutMs(),
    onHibernate: async (connectionId) => service.hibernateView(connectionId),
  })

  const mainCtx = registerShellWindowNative(mainNative, { initialConnectionId: null, autoSelectOpen: true })
  updateAutoHibernation()

  sshConfig = new SshConfigController(service)
  profileTransfers = new ProfileTransferController(service)
  openMaster.setOnMasterExit((event) => {
    askpass.invalidate(event.attemptId)
    if (event.reason !== 'stopped') void service.masterExited(event.attemptId).catch(() => undefined)
  })
  smokeStage('service_initialized')

  const redirectToOwnerWindow = async (
    requestingCtx: ShellWindowContext,
    connectionId: string,
    ownerWindowId: number,
    bounds: ShellRect,
  ): Promise<void> => {
    requestingCtx.presentation = { mode: 'normal', controls: 'collapsed' }
    layoutShellForWindow(requestingCtx)
    requestingCtx.normalBounds = { ...bounds }
    registry.setWindowSelection(requestingCtx.windowId, {
      activeConnectionId: null, displayedConnectionId: null, bounds,
    })
    sendShellCommand(requestingCtx, { type: 'clear-active', connectionId })

    const ownerCtx = registry.get(ownerWindowId)
    if (ownerCtx === undefined || ownerCtx.window.isDestroyed()) {
      syncWindowTitles()
      updateAutoHibernation()
      return
    }
    registry.setWindowSelection(ownerCtx.windowId, {
      activeConnectionId: connectionId, displayedConnectionId: connectionId,
    })
    const ownerBounds = ownerCtx.presentation.mode === 'immersive' ? fullContentBounds(ownerCtx) : ownerCtx.normalBounds
    await service.setActiveViewForWindow(ownerWindowId, connectionId, ownerBounds).catch(() => undefined)
    layoutShellForWindow(ownerCtx)
    sendShellCommand(ownerCtx, { type: 'activate-instance', connectionId })
    focusBaseWindow(ownerCtx.window)
    syncWindowTitles()
    updateAutoHibernation()
  }

  const openWindowNarrow = async (input: unknown): Promise<number> => {
    let targetConnectionId: string | null = null
    if (input !== undefined && input !== null) {
      if (typeof input !== 'string') throw new Error('profile_invalid')
      if (!service.list().some(({ profile }) => profile.connectionId === input)) throw new Error('profile_not_found')
      targetConnectionId = input
    }

    if (targetConnectionId !== null) {
      const openOwnerId = service.getOpenOwnerWindowId(targetConnectionId)
      const ownerCtx = openOwnerId === undefined ? undefined : registry.get(openOwnerId)
      if (ownerCtx !== undefined) {
        return enqueueWindowState(ownerCtx.windowId, async () => {
          registry.setWindowSelection(ownerCtx.windowId, {
            activeConnectionId: targetConnectionId, displayedConnectionId: targetConnectionId,
          })
          const ownerBounds = ownerCtx.presentation.mode === 'immersive' ? fullContentBounds(ownerCtx) : ownerCtx.normalBounds
          await service.setActiveViewForWindow(ownerCtx.windowId, targetConnectionId, ownerBounds).catch(() => undefined)
          layoutShellForWindow(ownerCtx)
          sendShellCommand(ownerCtx, { type: 'activate-instance', connectionId: targetConnectionId })
          focusBaseWindow(ownerCtx.window)
          syncWindowTitles()
          updateAutoHibernation()
          return ownerCtx.windowId
        })
      }
    }

    const native = buildNativeShellWindow()
    const ctx = registerShellWindowNative(native, { initialConnectionId: targetConnectionId, autoSelectOpen: false })
    await loadShellRenderer(ctx, false)
    ctx.window.show()
    ctx.window.focus()

    let redirectedOwnerWindowId: number | null = null
    if (targetConnectionId !== null) {
      await enqueueWindowState(ctx.windowId, async () => {
        try {
          // Renderer is already mounted and may have opened a pending prompt overlay. Respect that
          // hidden state instead of forcing the remote view visible again during owner activation.
          const preserveHidden = ctx.displayedConnectionId === null
          let activation = await service.requestWindowActive(ctx.windowId, targetConnectionId, ctx.normalBounds)
          if (activation.status === 'redirected' && activation.ownerWindowId !== null) {
            const ownerCtx = registry.get(activation.ownerWindowId)
            if (ownerCtx !== undefined && !ownerCtx.window.isDestroyed()) {
              await redirectToOwnerWindow(ctx, targetConnectionId, activation.ownerWindowId, ctx.normalBounds)
              redirectedOwnerWindowId = activation.ownerWindowId
              ctx.window.close()
              return
            }
            // A closing owner's asynchronous disconnect may not have settled yet. Clear that stale runtime
            // before retrying ownership here instead of showing a tab whose native view belongs elsewhere.
            await service.disconnect(targetConnectionId)
            activation = await service.requestWindowActive(ctx.windowId, targetConnectionId, ctx.normalBounds)
          }
          if (activation.status !== 'active') throw new Error('window_activation_failed')
          registry.setWindowSelection(ctx.windowId, { activeConnectionId: targetConnectionId })
          if (preserveHidden) await service.setActiveViewForWindow(ctx.windowId, null, ctx.normalBounds)
          const snapshot = service.list().find(({ profile }) => profile.connectionId === targetConnectionId)
          if (snapshot !== undefined && !isConnectionOpen(snapshot.runtime)) {
            await service.connect(targetConnectionId, ctx.windowId)
          }
        } catch (error) {
          if (!ctx.window.isDestroyed()) ctx.window.close()
          throw error
        }
      })
    }
    if (redirectedOwnerWindowId !== null) return redirectedOwnerWindowId
    syncWindowTitles()
    updateAutoHibernation()
    return ctx.windowId
  }

  const installShellMenu = (): void => {
    const focusedCtx = (): ShellWindowContext | undefined => {
      const ctx = registry.mostRecentlyFocused()
      if (ctx !== undefined && !ctx.shellView.webContents.isDestroyed()) return ctx
      return undefined
    }
    const sendTabCommand = (command: WorkspaceCommand): void => {
      const ctx = focusedCtx()
      if (ctx === undefined) return
      // Only a Shell modal needs native Shell focus. Other commands may be no-ops or only change
      // native layout; focusing here would strand keyboard input outside the remote DSH page.
      if (command.type === 'open-tab-picker') ctx.shellView.webContents.focus()
      sendWorkspaceCommand(ctx, command)
    }
    const commandItem = (
      id: string,
      label: string,
      accelerator: string,
      command: WorkspaceCommand,
    ): Electron.MenuItemConstructorOptions => ({
      id, label, accelerator, click: () => sendTabCommand(command),
    })
    const template: Electron.MenuItemConstructorOptions[] = [
      { role: 'appMenu' },
      { role: 'editMenu' },
      {
        label: '实例',
        submenu: [
          commandItem('instances.switcher', '实例搜索与切换', 'CmdOrCtrl+K', { type: 'open-tab-picker' }),
          commandItem('instances.previous', '上一个标签', 'CmdOrCtrl+Shift+[', { type: 'previous-tab' }),
          commandItem('instances.next', '下一个标签', 'CmdOrCtrl+Shift+]', { type: 'next-tab' }),
          ...Array.from({ length: 9 }, (_, index) => commandItem(
            `instances.tab.${index + 1}`,
            `切换到标签 ${index + 1}`,
            `CmdOrCtrl+${index + 1}`,
            { type: 'select-tab', index },
          )),
          { type: 'separator' },
          {
            id: 'instances.new-window',
            label: '新建窗口',
            accelerator: 'CmdOrCtrl+Shift+N',
            click: () => { void openWindowNarrow(null).catch(() => undefined) },
          },
          { type: 'separator' },
          {
            id: 'instances.shortcuts.enabled',
            label: '启用壳实例快捷键',
            type: 'checkbox',
            checked: true,
            click: (menuItem) => {
              const menu = Menu.getApplicationMenu()
              for (const id of [
                'instances.switcher', 'instances.previous', 'instances.next',
                ...Array.from({ length: 9 }, (_, index) => `instances.tab.${index + 1}`),
              ]) {
                const item = menu?.getMenuItemById(id)
                if (item != null) item.enabled = menuItem.checked
              }
            },
          },
        ],
      },
      {
        label: '视图',
        submenu: [
          {
            label: '收起 / 展开实例栏',
            accelerator: 'CmdOrCtrl+Shift+\\',
            click: () => sendTabCommand({ type: 'toggle-sidebar' }),
          },
          {
            label: '进入 / 退出沉浸模式',
            accelerator: 'CmdOrCtrl+Shift+Enter',
            click: () => sendTabCommand({ type: 'toggle-immersive' }),
          },
          { type: 'separator' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { role: 'resetZoom' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
          ...(!app.isPackaged ? [{ role: 'toggleDevTools' as const }] : []),
        ],
      },
      { role: 'windowMenu' },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(template))
  }
  installShellMenu()
  if (smokeMode && process.platform === 'darwin') {
    const menu = Menu.getApplicationMenu()
    const labels = menu?.items.flatMap((item) => [
      item.label,
      ...(item.submenu?.items ?? []).map((child) => child.label),
    ]) ?? []
    if (!labels.some((label) => label.includes(DESKTOP_APP_NAME)) || labels.some((label) => label.includes('@dsh-connect/desktop'))) {
      throw new Error('application_menu_name_mismatch')
    }
  }

  const assertShellSender = (event: Electron.IpcMainInvokeEvent): ShellWindowContext =>
    assertShellSenderContext(registry, event)
  const handle = (channel: string, handler: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event, ...args) => {
      assertShellSender(event)
      return handler(event, ...args)
    })
  }
  const handleWithWindow = (
    channel: string,
    handler: (ctx: ShellWindowContext, ...args: unknown[]) => unknown,
  ): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (channel === 'connection.set-active' && registry.isRetiredShellSender(event.sender)) return
      const ctx = assertShellSender(event)
      return handler(ctx, ...args)
    })
  }

  handle('connection.list', () => service.list())
  handleWithWindow('interaction.list', (ctx) => service.listInteractionPromptsForWindow(ctx.windowId))
  handleWithWindow('connection.connect', (ctx, connectionId) => {
    const id = connectionId as string
    const openOwner = service.getOpenOwnerWindowId(id)
    if (openOwner !== undefined && openOwner !== ctx.windowId) {
      return enqueueWindowState(ctx.windowId, () => redirectToOwnerWindow(ctx, id, openOwner, ctx.normalBounds))
    }
    registry.setWindowSelection(ctx.windowId, { activeConnectionId: id })
    const promise = service.connect(id, ctx.windowId)
    syncWindowTitles()
    return promise
  })
  handle('connection.disconnect', (_event, connectionId) => service.disconnect(connectionId as string))
  handle('connection.disconnect-many', (_event, connectionIds) => service.disconnectMany(connectionIds))
  handle('connection.reconnect-many', (_event, connectionIds) => service.reconnectMany(connectionIds))
  handle('connection.reconnect-all', () => service.reconnectAll())
  handleWithWindow('connection.set-active', (ctx, connectionId, bounds, options) => enqueueWindowState(ctx.windowId, async () => {
    const id = (connectionId as string | null) ?? null
    if (!isValidShellRect(bounds)) throw new Error('shell_bounds_invalid')
    const rect = bounds
    const viewOptions = options !== null && typeof options === 'object' ? options as ShellActiveViewOptions : undefined
    const preserveIdentity = viewOptions?.preserveIdentity === true
    if (ctx.presentation.mode === 'normal') ctx.normalBounds = { ...rect }
    const viewBounds = ctx.presentation.mode === 'immersive' ? fullContentBounds(ctx) : rect
    const result = await service.requestWindowActive(ctx.windowId, id, viewBounds)
    if (result.status === 'active') {
      registry.setWindowSelection(ctx.windowId, { activeConnectionId: id, displayedConnectionId: id, bounds: rect })
    } else if (result.status === 'redirected' && id !== null && result.ownerWindowId !== null) {
      await redirectToOwnerWindow(ctx, id, result.ownerWindowId, rect)
      return
    } else if (preserveIdentity) {
      const promptConnectionId = viewOptions?.modalPromptConnectionId
      const activeConnectionId = typeof promptConnectionId === 'string' &&
        service.list().some(({ profile }) => profile.connectionId === promptConnectionId)
        ? promptConnectionId
        : ctx.activeConnectionId
      registry.setWindowSelection(ctx.windowId, { activeConnectionId, displayedConnectionId: null, bounds: rect })
    } else {
      registry.setWindowSelection(ctx.windowId, { activeConnectionId: null, displayedConnectionId: null, bounds: rect })
    }
    if (id === null && !ctx.shellView.webContents.isDestroyed()) ctx.shellView.webContents.focus()
    syncWindowTitles()
    updateAutoHibernation()
  }))
  handleWithWindow('connection.focus', (ctx, connectionId) => {
    views.focus(connectionId as string, ctx.windowId)
  })
  handleWithWindow('presentation.set', (ctx, input) => enqueueWindowState(ctx.windowId, async () => {
    if (input === null || typeof input !== 'object') throw new Error('presentation_invalid')
    const value = input as ShellPresentationState
    if (!['normal', 'immersive'].includes(value.mode) || !['expanded', 'collapsed'].includes(value.controls)) {
      throw new Error('presentation_invalid')
    }
    const active = service.list().find((item) => item.profile.connectionId === ctx.activeConnectionId)
    const canEnter = active !== undefined && ctx.displayedConnectionId === ctx.activeConnectionId && ['ready', 'degraded'].includes(active.runtime.phase)
    const next: ShellPresentationState = value.mode === 'immersive' && canEnter
      ? value
      : { mode: 'normal', controls: 'collapsed' }
    const previous = ctx.presentation
    ctx.presentation = next
    layoutShellForWindow(ctx)
    const viewId = ctx.displayedConnectionId
    const viewBounds = next.mode === 'immersive' ? fullContentBounds(ctx) : ctx.normalBounds
    try {
      await service.setActiveViewForWindow(ctx.windowId, viewId, viewBounds)
      registry.setWindowSelection(ctx.windowId, { displayedConnectionId: viewId, bounds: ctx.normalBounds })
      updateAutoHibernation()
      return next
    } catch (cause) {
      ctx.presentation = previous
      layoutShellForWindow(ctx)
      await service.setActiveViewForWindow(
        ctx.windowId,
        ctx.displayedConnectionId,
        previous.mode === 'immersive' ? fullContentBounds(ctx) : ctx.normalBounds,
      ).catch(() => undefined)
      throw cause
    }
  }))
  handleWithWindow('window.get-context', (ctx) => ({
    windowId: ctx.windowId,
    initialConnectionId: ctx.initialConnectionId,
    autoSelectOpen: ctx.autoSelectOpen,
  }))
  handle('window.open', (_event, connectionId) => openWindowNarrow(connectionId))
  handle('connection.close-view', (_event, connectionId) => service.closeInstanceView(connectionId as string))
  handle('connection.reload-view', (_event, connectionId) => service.reloadView(connectionId as string))
  handle('connection.hibernate-view', (_event, connectionId) => {
    const id = connectionId as string
    autoHibernation?.cancel(id)
    return service.hibernateView(id).then(() => {
      updateAutoHibernation()
    })
  })
  handle('connection.wake-view', (_event, connectionId) => service.wakeView(connectionId as string).then(() => {
    updateAutoHibernation()
  }))
  handle('settings.get-auto-hibernation', () => settings.getAutoHibernationTimeoutMs())
  handle('settings.set-auto-hibernation', async (_event, value) => {
    const timeoutMs = await settings.setAutoHibernationTimeoutMs(value)
    autoHibernation?.setTimeoutMs(timeoutMs)
    updateAutoHibernation()
    return timeoutMs
  })
  handle('profile.save', (_event, input) => {
    const value = input as SaveProfileInput | SaveProfilePatchInput
    if (value.ssh?.configPath !== undefined) {
      const existing = service.list().find(({ profile }) => profile.connectionId === value.connectionId)
      if (existing?.profile.ssh.configPath !== value.ssh.configPath) throw new Error('local_file_reference_required')
    }
    return service.upsertProfileFromInput(value)
  })
  handle('profile.delete', async (_event, connectionId) => {
    const id = connectionId as string
    autoHibernation?.cancel(id)
    await service.removeProfile(id)
    for (const ctx of registry.list()) {
      sendWorkspaceCommand(ctx, { type: 'profile-deleted', connectionId: id })
      if (ctx.activeConnectionId === id || ctx.displayedConnectionId === id) {
        registry.setWindowSelection(ctx.windowId, { activeConnectionId: null, displayedConnectionId: null })
      }
    }
    syncWindowTitles()
    updateAutoHibernation()
  })
  handle('profile.clear-web-data', (_event, connectionId) => service.clearWebData(connectionId as string))
  handle('connection.test', () => {
    throw new Error('connection_test_not_implemented')
  })
  handle('prompt.host-key', (_event, input) => {
    const value = input as { connectionId: string; promptId: string; decision: 'trust' | 'cancel' }
    return service.respondHostKey(value.connectionId, value.promptId, value.decision)
  })
  handle('prompt.auth', (_event, input) => {
    const value = input as { promptId: string; reply: { kind: 'secret'; value: string } | { kind: 'cancel' } }
    return askpass.respond(value.promptId, value.reply)
  })
  handleWithWindow('diagnostics.export', async (ctx) => {
    const result = await dialog.showSaveDialog(ctx.window, {
      title: '导出脱敏诊断',
      defaultPath: join(app.getPath('downloads'), 'dsh-desktop-diagnostics.json'),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    })
    if (result.canceled || result.filePath === undefined) throw new Error('diagnostic_export_cancelled')
    const exportedAt = new Date().toISOString()
    const content = {
      schemaVersion: 1,
      exportedAt,
      connections: service.list().map(({ profile, runtime }) => ({
        connectionId: profile.connectionId,
        phase: runtime.phase,
        generation: runtime.generation,
        errorCode: runtime.lastError?.code,
      })),
    }
    await writeFile(result.filePath, `${JSON.stringify(content, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    return { path: result.filePath, exportedAt }
  })
  handleWithWindow('ssh-config.select', async (ctx) => {
    const result = await dialog.showOpenDialog(ctx.window, {
      title: '选择 SSH Config 文件',
      defaultPath: join(app.getPath('home'), '.ssh', 'config'),
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths[0] === undefined) return { canceled: true }
    return sshConfig?.select(result.filePaths[0]) ?? { canceled: true }
  })
  handle('ssh-config.preview', (_event, input) => {
    const value = input as { selectionToken: string; aliases: unknown }
    if (sshConfig === undefined) throw new Error('connection_service_unavailable')
    return sshConfig.preview(value.selectionToken, value.aliases)
  })
  handle('ssh-config.import', (_event, input) => {
    const value = input as { previewToken: string; items: unknown }
    if (sshConfig === undefined) throw new Error('connection_service_unavailable')
    return sshConfig.import(value.previewToken, value.items)
  })
  handleWithWindow('profile-transfer.export', async (ctx) => {
    const result = await dialog.showSaveDialog(ctx.window, {
      title: '导出连接配置（不含秘密）',
      defaultPath: join(app.getPath('downloads'), 'dsh-desktop-profiles.json'),
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    })
    if (result.canceled || result.filePath === undefined) return { canceled: true }
    if (profileTransfers === undefined) throw new Error('connection_service_unavailable')
    return profileTransfers.export(result.filePath)
  })
  handleWithWindow('profile-transfer.preview', async (ctx) => {
    const result = await dialog.showOpenDialog(ctx.window, {
      title: '导入连接配置',
      defaultPath: app.getPath('downloads'),
      filters: [{ name: 'DSH 配置 JSON', extensions: ['json'] }],
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths[0] === undefined) return { canceled: true }
    if (profileTransfers === undefined) throw new Error('connection_service_unavailable')
    return profileTransfers.preview(result.filePaths[0])
  })
  handleWithWindow('profile-transfer.select-reference', async (ctx, input) => {
    const kind = input as LocalFileReferenceKind
    if (kind !== 'ssh_config' && kind !== 'private_key') throw new Error('profile_invalid')
    const result = await dialog.showOpenDialog(ctx.window, {
      title: kind === 'ssh_config' ? '重新选择 SSH Config' : '重新选择私钥文件',
      properties: ['openFile'],
    })
    if (result.canceled || result.filePaths[0] === undefined) return { canceled: true }
    if (profileTransfers === undefined) throw new Error('connection_service_unavailable')
    return profileTransfers.selectReference(kind, result.filePaths[0])
  })
  handle('profile-transfer.apply', (_event, input) => {
    if (profileTransfers === undefined) throw new Error('connection_service_unavailable')
    return profileTransfers.apply(input as ApplyProfileImportInput)
  })

  powerMonitor.on('resume', () => {
    void service.powerResume().catch(() => undefined)
  })
  await loadShellRenderer(mainCtx, smokeMode)
  smokeStage('renderer_loaded')
  if (smokeMode) {
    const shellCheck = await mainCtx.shellView.webContents.executeJavaScript(`(async () => {
      const api = window.dshcDesktop
      const [context, connections, prompts, timeout] = await Promise.all([
        api.getWindowContext(), api.listConnections(), api.listInteractionPrompts(), api.getAutoHibernationTimeout(),
      ])
      await api.setActiveView(null, { x: 252, y: 112, width: 900, height: 600 })
      return { context, connections: connections.length, prompts: prompts.length, timeout }
    })()`, true) as { context?: { windowId?: unknown } }
    if (shellCheck.context?.windowId !== mainCtx.windowId) throw new Error('shell_ipc_smoke_failed')
    smokeStage('shell_ipc_verified')
  }
  if (!smokeMode) mainCtx.window.show()
  syncWindowTitles()
  if (smokeMode) {
    const secondWindowId = await openWindowNarrow(null)
    const secondCtx = registry.get(secondWindowId)
    if (secondCtx === undefined || secondWindowId === mainCtx.windowId) throw new Error('multi_window_create_failed')
    const preloadContext = await secondCtx.shellView.webContents.executeJavaScript(
      'window.dshcDesktop.getWindowContext()', true,
    ) as { windowId?: unknown }
    if (preloadContext?.windowId !== secondWindowId) throw new Error('multi_window_context_mismatch')
    const closed = new Promise<void>((resolve) => secondCtx.window.once('closed', () => resolve()))
    secondCtx.window.close()
    await Promise.race([
      closed,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('multi_window_close_timeout')), 5_000)),
    ])
    if (registry.get(secondWindowId) !== undefined || registry.list().length !== 1) {
      throw new Error('multi_window_registry_leak')
    }
    process.stdout.write(`${JSON.stringify({
      type: 'desktop_multi_window_smoke_ok',
      mainWindowId: mainCtx.windowId,
      secondWindowId,
      contextWindowId: preloadContext.windowId,
      remainingWindows: registry.list().length,
      sandbox: true,
    })}\n`)
    process.stdout.write(`${JSON.stringify({ type: 'desktop_smoke_ok', profiles: service.list().length, sandbox: true })}\n`)
    app.quit()
  }

  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    sshConfig?.shutdown()
    profileTransfers?.shutdown()
    autoHibernation?.dispose()
    void Promise.allSettled([service.shutdown(), views.shutdown(), askpass.shutdown()]).then(() => {
      app.exit(0)
    })
  })
}

app.whenReady().then(async () => {
  smokeStage('app_ready')
  if (smokeMode && app.getName() !== DESKTOP_APP_NAME) throw new Error('app_name_mismatch')
  await createDesktopApplication()
}).catch((error: unknown) => {
  process.stderr.write(`desktop_start_failed: ${error instanceof Error ? error.message : 'unknown'}\n`)
  app.exit(1)
})

if (smokeMode) {
  setTimeout(() => {
    process.stderr.write('desktop_smoke_timeout\n')
    app.exit(2)
  }, 15_000).unref()
}

app.on('window-all-closed', () => {
  app.quit()
})

import { app, BaseWindow, ipcMain, Menu, powerMonitor, WebContentsView, dialog, protocol } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ConnectionService } from './connection/connection-service.js'
import { ProfileStore } from './store/profile-store.js'
import { GuardedMasterAdapter, HostKeyStore } from './ssh/host-key-store.js'
import { OpenSshMasterAdapter } from './ssh/openssh-channel.js'
import { AskpassBridge } from './ssh/askpass-bridge.js'
import { ElectronInstanceViewManager, createNativeExternalLinkOwner } from './web/instance-view-manager.js'
import type { SaveProfileInput } from '../shared/profile.js'
import type { ShellPresentationState, ShellRect, WorkspaceCommand } from '../shared/shell-contract.js'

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

if (process.env.DSHC_DESKTOP_USER_DATA !== undefined && (!app.isPackaged || smokeMode)) {
  app.setPath('userData', process.env.DSHC_DESKTOP_USER_DATA)
} else if (smokeMode) {
  app.setPath('userData', join(process.cwd(), '.tmp', 'desktop-user-data'))
}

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

async function createDesktopApplication(): Promise<void> {
  registerShellProtocol()
  if (smokeMode && app.isPackaged) {
    for (const helper of ['ssh-supervisor', 'ssh-askpass']) {
      if (!existsSync(join(process.resourcesPath, helper))) throw new Error(`packaged_helper_missing_${helper}`)
    }
    smokeStage('native_resources_verified')
  }
  const window = new BaseWindow({
    width: 1280,
    height: 820,
    minWidth: 840,
    minHeight: 600,
    show: false,
    backgroundColor: '#101013',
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
  window.contentView.addChildView(shellView)
  let service: ConnectionService
  let activeConnectionId: string | null = null
  let normalBounds: ShellRect = { x: 252, y: 112, width: 900, height: 600 }
  let presentation: ShellPresentationState = { mode: 'normal', controls: 'collapsed' }
  let shellBackground = '#101013'
  const fullContentBounds = (): ShellRect => {
    const [width = 1280, height = 820] = window.getContentSize()
    return { x: 0, y: 0, width, height }
  }
  const orderShell = (top: boolean): void => {
    window.contentView.addChildView(shellView, top ? undefined : 0)
  }
  const layoutShell = (): void => {
    if (quitting || window.isDestroyed() || shellView.webContents.isDestroyed()) return
    const content = fullContentBounds()
    const background = presentation.mode === 'immersive' ? '#00000000' : '#101013'
    if (shellBackground !== background) {
      shellView.setBackgroundColor(background)
      shellBackground = background
    }
    if (presentation.mode === 'normal') {
      orderShell(false)
      shellView.setBounds(content)
      return
    }
    const expanded = presentation.controls === 'expanded'
    const width = Math.min(expanded ? 460 : 160, Math.max(1, content.width - 24))
    const height = expanded ? 52 : 6
    shellView.setBounds({
      x: Math.max(0, Math.round((content.width - width) / 2)),
      y: 0,
      width,
      height,
    })
    orderShell(true)
  }
  const resizeShell = (): void => {
    if (quitting || window.isDestroyed()) return
    layoutShell()
    if (presentation.mode === 'immersive') {
      void service.setActiveView(activeConnectionId, fullContentBounds()).catch(() => undefined)
    }
  }

  const views = new ElectronInstanceViewManager({
    window,
    onViewAdded: () => {
      if (presentation.mode !== 'immersive') return
      layoutShell()
    },
    ownerFor: (connectionId) => createNativeExternalLinkOwner(connectionId, {
      isNetworkAllowed: (id) => service.isNetworkAllowed(id),
      localOrigin: (id) => service.localOrigin(id),
    }),
    onCrash: (connectionId, generation, webContentsId) => {
      void service.webContentsCrashed(connectionId, generation, webContentsId).catch(() => undefined)
    },
  })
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
    onSnapshot: (snapshot) => {
      if (!shellView.webContents.isDestroyed()) shellView.webContents.send('connection.changed', snapshot)
    },
    onPrompt: (prompt) => {
      if (!shellView.webContents.isDestroyed()) shellView.webContents.send('interaction.required', prompt)
    },
  })
  await service.initialize()
  resizeShell()
  window.on('resize', resizeShell)
  window.on('enter-full-screen', resizeShell)
  window.on('leave-full-screen', resizeShell)
  openMaster.setOnMasterExit((event) => {
    askpass.invalidate(event.attemptId)
    if (event.reason !== 'stopped') void service.masterExited(event.attemptId).catch(() => undefined)
  })
  smokeStage('service_initialized')

  const assertShellSender = (event: Electron.IpcMainInvokeEvent): void => {
    const sender = event.senderFrame
    const expectedUrl = process.env.ELECTRON_RENDERER_URL ?? shellUrl
    if (event.sender !== shellView.webContents || sender !== event.sender.mainFrame || !sender.url.startsWith(expectedUrl)) {
      throw new Error('ipc_sender_forbidden')
    }
  }
  const handle = (channel: string, handler: (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => {
    ipcMain.handle(channel, (event, ...args) => {
      if (quitting || window.isDestroyed()) return undefined
      assertShellSender(event)
      return handler(event, ...args)
    })
  }

  handle('connection.list', () => service.list())
  handle('connection.connect', (_event, connectionId) => service.connect(connectionId as string))
  handle('connection.disconnect', (_event, connectionId) => service.disconnect(connectionId as string))
  handle('connection.set-active', (_event, connectionId, bounds, options) => {
    const requestedId = connectionId as string | null
    const preserveIdentity = (options as { preserveIdentity?: boolean } | undefined)?.preserveIdentity === true
    const rect = bounds as ShellRect
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) throw new Error('bounds_invalid')
    if (!preserveIdentity || requestedId !== null) activeConnectionId = requestedId
    if (presentation.mode === 'normal') normalBounds = rect
    const active = service.list().find((item) => item.profile.connectionId === activeConnectionId)
    window.setTitle(active === undefined ? 'DSH Connect' : `${active.profile.displayName} — DSH Connect`)
    return service.setActiveView(requestedId, presentation.mode === 'immersive' ? fullContentBounds() : rect)
  })
  handle('connection.focus', (_event, connectionId) => views.focus(connectionId as string))
  handle('connection.close-view', (_event, connectionId) => service.closeInstanceView(connectionId as string))
  handle('presentation.set', (_event, input) => {
    if (input === null || typeof input !== 'object') throw new Error('presentation_invalid')
    const value = input as ShellPresentationState
    if (!['normal', 'immersive'].includes(value.mode) || !['expanded', 'collapsed'].includes(value.controls)) {
      throw new Error('presentation_invalid')
    }
    const active = service.list().find((item) => item.profile.connectionId === activeConnectionId)
    const canEnter = active !== undefined && ['ready', 'degraded'].includes(active.runtime.phase)
    const next: ShellPresentationState = value.mode === 'immersive' && canEnter ? value : { mode: 'normal', controls: 'collapsed' }
    const previous = presentation
    presentation = next
    const apply = async (): Promise<ShellPresentationState> => {
      try {
        layoutShell()
        await service.setActiveView(activeConnectionId, next.mode === 'immersive' ? fullContentBounds() : normalBounds)
        return next
      } catch (cause) {
        presentation = previous
        if (!quitting && !window.isDestroyed()) {
          layoutShell()
          await service.setActiveView(activeConnectionId, previous.mode === 'immersive' ? fullContentBounds() : normalBounds).catch(() => undefined)
        }
        throw cause
      }
    }
    return apply()
  })
  handle('profile.save', (_event, input) => service.upsertProfileFromInput(input as SaveProfileInput))
  handle('profile.delete', (_event, connectionId) => service.removeProfile(connectionId as string))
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
  handle('diagnostics.export', async () => {
    const result = await dialog.showSaveDialog(window, {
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

  powerMonitor.on('resume', () => {
    void service.powerResume().catch(() => undefined)
  })
  const loadRenderer = async (): Promise<void> => {
    if (smokeMode) {
      process.stdout.write(`${JSON.stringify({
        type: 'desktop_smoke_files', packaged: app.isPackaged,
        rendererExists: existsSync(rendererPath), preloadExists: existsSync(preloadPath),
      })}\n`)
    }
    const developmentUrl = process.env.ELECTRON_RENDERER_URL
    if (developmentUrl !== undefined) await shellView.webContents.loadURL(developmentUrl)
    else await shellView.webContents.loadURL(shellUrl)
    if (smokeMode) {
      const bridge = await shellView.webContents.executeJavaScript('typeof window.dshcDesktop', true) as unknown
      if (bridge !== 'object') throw new Error('shell_bridge_unavailable')
      smokeStage('shell_bridge_verified')
    }
  }
  await loadRenderer()
  smokeStage('renderer_loaded')
  const sendCommand = (command: WorkspaceCommand): void => {
    if (!shellView.webContents.isDestroyed()) shellView.webContents.send('workspace.command', command)
  }
  const tabShortcuts = Array.from({ length: 9 }, (_, index) => ({
    label: `切换到连接页签 ${index + 1}`,
    accelerator: `CmdOrCtrl+${index + 1}`,
    click: () => sendCommand({ type: 'select-tab', index }),
  }))
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { role: 'editMenu' },
    {
      label: '视图',
      submenu: [
        { label: '收起 / 展开实例栏', accelerator: 'CmdOrCtrl+Shift+\\', click: () => sendCommand({ type: 'toggle-sidebar' }) },
        { label: '打开实例', click: () => sendCommand({ type: 'open-tab-picker' }) },
        { label: '进入 / 退出沉浸模式', accelerator: 'CmdOrCtrl+Shift+Enter', click: () => sendCommand({ type: 'toggle-immersive' }) },
        { type: 'separator' },
        { label: '上一个连接页签', accelerator: 'CmdOrCtrl+Shift+[', click: () => sendCommand({ type: 'previous-tab' }) },
        { label: '下一个连接页签', accelerator: 'CmdOrCtrl+Shift+]', click: () => sendCommand({ type: 'next-tab' }) },
        ...tabShortcuts,
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
  ]))
  if (!smokeMode) window.show()
  if (smokeMode) {
    process.stdout.write(`${JSON.stringify({ type: 'desktop_smoke_ok', profiles: service.list().length, sandbox: true })}\n`)
    app.quit()
  }

  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    void Promise.allSettled([service.shutdown(), views.shutdown(), askpass.shutdown()]).then(() => {
      app.exit(0)
    })
  })
}

app.whenReady().then(async () => {
  smokeStage('app_ready')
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

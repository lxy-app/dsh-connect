import type { Session, WebContents, WebPreferences } from 'electron'

export const DSH_ENTRY_PATH = '/'
export const DSH_PAIRING_SCRIPT_PATH = '/pairing/client.js'
export const DSH_REMOTE_MUX_PATH = '/api/remote.mux'

export interface InstanceWebPolicyOwner {
  isNetworkAllowed(): boolean
  localOrigin(): string
  confirmExternalLink(url: string): Promise<boolean>
  openExternal(url: string): Promise<void>
}

/** Main-owned recovery hooks; response URLs are inspected only in memory and never logged. */
export interface InstanceWebRecoveryHooks {
  authenticationRequired(webContentsId: number): void
  authenticationRecovered(webContentsId: number): void
}

function normalizedOrigin(url: URL): string {
  if (url.protocol === 'ws:') return `http://${url.host}`
  if (url.protocol === 'wss:') return `https://${url.host}`
  return url.origin
}

export function isExpectedInstanceUrl(target: string, localOrigin: string): boolean {
  try {
    const origin = new URL(localOrigin)
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
    const url = new URL(target)
    return normalizedOrigin(url) === origin.origin && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

export function isExternalLinkAllowed(target: string, localOrigin: string): boolean {
  try {
    const url = new URL(target)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.username !== '' || url.password !== '') return false
    const loopback = url.hostname.startsWith('127.') || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1'
    if (loopback && (url.searchParams.has('token') || url.origin !== new URL(localOrigin).origin)) return false
    return !isExpectedInstanceUrl(target, localOrigin)
  } catch {
    return false
  }
}

export function remoteWebPreferences(partition: string, devTools: boolean): WebPreferences {
  return {
    partition,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    experimentalFeatures: false,
    devTools,
    navigateOnDragDrop: false,
  }
}

const sessionPolicyRegistrations = new WeakMap<Session, {
  owner: InstanceWebPolicyOwner
  recovery?: InstanceWebRecoveryHooks
}>()

/**
 * Persistent partitions reuse the same Session across view rebuilds and hibernate/wake cycles.
 * EventEmitter listeners must be registered at most once per Session (reading a live owner cell),
 * otherwise every wake adds another set of listeners and eventually trips MaxListenersExceededWarning.
 */
export function configureInstanceSession(
  session: Session,
  owner: InstanceWebPolicyOwner,
  recovery?: InstanceWebRecoveryHooks,
): void {
  session.setPermissionCheckHandler(() => false)
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  session.setDevicePermissionHandler(() => false)

  const existing = sessionPolicyRegistrations.get(session)
  if (existing !== undefined) {
    existing.owner = owner
    if (recovery !== undefined) existing.recovery = recovery
    return
  }

  const entry = { owner, recovery }
  sessionPolicyRegistrations.set(session, entry)
  session.on('select-usb-device', (event) => event.preventDefault())
  session.on('select-hid-device', (event) => event.preventDefault())
  session.on('select-serial-port', (event) => event.preventDefault())
  session.webRequest.onBeforeRequest((details, callback) => {
    const allowed = entry.owner.isNetworkAllowed() && isExpectedInstanceUrl(details.url, entry.owner.localOrigin())
    callback({ cancel: !allowed })
  })
  session.webRequest.onResponseStarted((details) => {
    const webContentsId = details.webContentsId
    if (webContentsId === undefined || !isExpectedInstanceUrl(details.url, entry.owner.localOrigin())) return
    const path = new URL(details.url).pathname
    if (!path.startsWith('/api/')) return
    if (details.statusCode === 401) {
      entry.recovery?.authenticationRequired(webContentsId)
    } else if (path === '/api/session/list' && details.statusCode >= 200 && details.statusCode < 300) {
      entry.recovery?.authenticationRecovered(webContentsId)
    }
  })
  session.on('will-download', (event) => {
    event.preventDefault()
  })
}

/** Release only the closing record's hooks; a replacement view may already own this Session. */
export function clearInstanceSessionRecovery(session: Session, recovery: InstanceWebRecoveryHooks): void {
  const existing = sessionPolicyRegistrations.get(session)
  if (existing?.recovery === recovery) existing.recovery = undefined
}

export function configureRemoteWebContents(contents: WebContents, owner: InstanceWebPolicyOwner): void {
  const blockUnexpected = (event: { preventDefault(): void }, target: string): void => {
    if (owner.isNetworkAllowed() && isExpectedInstanceUrl(target, owner.localOrigin())) return
    event.preventDefault()
    if (isExternalLinkAllowed(target, owner.localOrigin())) {
      void owner.confirmExternalLink(target).then(async (confirmed) => {
        if (confirmed) await owner.openExternal(target)
      })
    }
  }
  contents.on('will-navigate', (event, url) => blockUnexpected(event, url))
  contents.on('will-frame-navigate', (details) => blockUnexpected(details, details.url))
  contents.on('will-redirect', (event, url) => blockUnexpected(event, url))
  contents.on('page-title-updated', (event) => event.preventDefault())
  contents.on('content-bounds-updated', (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalLinkAllowed(url, owner.localOrigin())) {
      void owner.confirmExternalLink(url).then(async (confirmed) => {
        if (confirmed) await owner.openExternal(url)
      })
    }
    return { action: 'deny' }
  })
}

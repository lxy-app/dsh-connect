import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopShellApi, ShellCommand, ShellConnectionSnapshot, ShellInteractionPrompt, WorkspaceCommand } from '../shared/shell-contract.js'

const api: DesktopShellApi = {
  listConnections: () => ipcRenderer.invoke('connection.list'),
  listInteractionPrompts: () => ipcRenderer.invoke('interaction.list'),
  connect: (connectionId) => ipcRenderer.invoke('connection.connect', connectionId),
  disconnect: (connectionId) => ipcRenderer.invoke('connection.disconnect', connectionId),
  disconnectMany: (connectionIds) => ipcRenderer.invoke('connection.disconnect-many', connectionIds),
  reconnectMany: (connectionIds) => ipcRenderer.invoke('connection.reconnect-many', connectionIds),
  reconnectAll: () => ipcRenderer.invoke('connection.reconnect-all'),
  setActiveView: (connectionId, bounds, options) => ipcRenderer.invoke('connection.set-active', connectionId, bounds, options),
  focusView: (connectionId) => ipcRenderer.invoke('connection.focus', connectionId),
  openWindow: (connectionId) => ipcRenderer.invoke('window.open', connectionId ?? null),
  getWindowContext: () => ipcRenderer.invoke('window.get-context'),
  closeInstanceView: (connectionId) => ipcRenderer.invoke('connection.close-view', connectionId),
  reloadView: (connectionId) => ipcRenderer.invoke('connection.reload-view', connectionId),
  setPresentation: (state) => ipcRenderer.invoke('presentation.set', state),
  hibernateView: (connectionId) => ipcRenderer.invoke('connection.hibernate-view', connectionId),
  wakeView: (connectionId) => ipcRenderer.invoke('connection.wake-view', connectionId),
  getAutoHibernationTimeout: () => ipcRenderer.invoke('settings.get-auto-hibernation'),
  setAutoHibernationTimeout: (timeoutMs) => ipcRenderer.invoke('settings.set-auto-hibernation', timeoutMs),
  saveProfile: (input) => ipcRenderer.invoke('profile.save', input),
  deleteProfile: (connectionId) => ipcRenderer.invoke('profile.delete', connectionId),
  clearWebData: (connectionId) => ipcRenderer.invoke('profile.clear-web-data', connectionId),
  testConnection: (input) => ipcRenderer.invoke('connection.test', input),
  respondHostKey: (connectionId, promptId, decision) => ipcRenderer.invoke('prompt.host-key', { connectionId, promptId, decision }),
  respondAuthPrompt: (promptId, reply) => ipcRenderer.invoke('prompt.auth', { promptId, reply }),
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics.export'),
  selectSshConfigHosts: () => ipcRenderer.invoke('ssh-config.select'),
  previewSshConfigHosts: (selectionToken, aliases) => ipcRenderer.invoke('ssh-config.preview', { selectionToken, aliases }),
  importSshConfigHosts: (previewToken, items) => ipcRenderer.invoke('ssh-config.import', { previewToken, items }),
  exportConnectionProfiles: () => ipcRenderer.invoke('profile-transfer.export'),
  previewConnectionProfileImport: () => ipcRenderer.invoke('profile-transfer.preview'),
  selectLocalFileReference: (kind) => ipcRenderer.invoke('profile-transfer.select-reference', kind),
  applyConnectionProfileImport: (input) => ipcRenderer.invoke('profile-transfer.apply', input),
  onConnectionChanged: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: ShellConnectionSnapshot): void => listener(snapshot)
    ipcRenderer.on('connection.changed', wrapped)
    return () => ipcRenderer.removeListener('connection.changed', wrapped)
  },
  onInteractionRequired: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, prompt: ShellInteractionPrompt): void => listener(prompt)
    ipcRenderer.on('interaction.required', wrapped)
    return () => ipcRenderer.removeListener('interaction.required', wrapped)
  },
  onShellCommand: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, command: ShellCommand): void => listener(command)
    ipcRenderer.on('shell.command', wrapped)
    return () => ipcRenderer.removeListener('shell.command', wrapped)
  },
  onWorkspaceCommand: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, command: WorkspaceCommand): void => listener(command)
    ipcRenderer.on('workspace.command', wrapped)
    return () => ipcRenderer.removeListener('workspace.command', wrapped)
  },
}

contextBridge.exposeInMainWorld('dshcDesktop', api)

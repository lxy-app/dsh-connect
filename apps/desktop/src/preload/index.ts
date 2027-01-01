import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopShellApi, ShellConnectionSnapshot, ShellInteractionPrompt, WorkspaceCommand } from '../shared/shell-contract.js'

const api: DesktopShellApi = {
  listConnections: () => ipcRenderer.invoke('connection.list'),
  connect: (connectionId) => ipcRenderer.invoke('connection.connect', connectionId),
  disconnect: (connectionId) => ipcRenderer.invoke('connection.disconnect', connectionId),
  setActiveView: (connectionId, bounds, options) => ipcRenderer.invoke('connection.set-active', connectionId, bounds, options),
  focusView: (connectionId) => ipcRenderer.invoke('connection.focus', connectionId),
  closeInstanceView: (connectionId) => ipcRenderer.invoke('connection.close-view', connectionId),
  setPresentation: (state) => ipcRenderer.invoke('presentation.set', state),
  saveProfile: (input) => ipcRenderer.invoke('profile.save', input),
  deleteProfile: (connectionId) => ipcRenderer.invoke('profile.delete', connectionId),
  clearWebData: (connectionId) => ipcRenderer.invoke('profile.clear-web-data', connectionId),
  testConnection: (input) => ipcRenderer.invoke('connection.test', input),
  respondHostKey: (connectionId, promptId, decision) => ipcRenderer.invoke('prompt.host-key', { connectionId, promptId, decision }),
  respondAuthPrompt: (promptId, reply) => ipcRenderer.invoke('prompt.auth', { promptId, reply }),
  exportDiagnostics: () => ipcRenderer.invoke('diagnostics.export'),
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
  onWorkspaceCommand: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, command: WorkspaceCommand): void => listener(command)
    ipcRenderer.on('workspace.command', wrapped)
    return () => ipcRenderer.removeListener('workspace.command', wrapped)
  },
}

contextBridge.exposeInMainWorld('dshcDesktop', api)

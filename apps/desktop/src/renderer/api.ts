import type { DesktopShellApi } from '../shared/shell-contract.js'

declare global {
  interface Window {
    dshcDesktop?: DesktopShellApi
  }
}

export function desktopApi(): DesktopShellApi {
  const api = window.dshcDesktop
  if (api === undefined) throw new Error('shell_bridge_unavailable')
  return api
}

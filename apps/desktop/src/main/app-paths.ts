import { join } from 'node:path'

/** Electron prefers package.json `productName` over `name`; native menu labels read app.name. */
export const DESKTOP_APP_NAME = 'DSH Connect'

/**
 * Older builds had no `productName`, so Electron derived userData from package.json `name`.
 * Keep reading that directory when it exists so renaming the app never orphans profiles,
 * known_hosts, settings or persisted Web partitions.
 */
export const LEGACY_USER_DATA_DIRECTORY_SEGMENTS = ['@dsh-connect', 'desktop'] as const

export function legacyDesktopUserDataPath(appDataPath: string): string {
  return join(appDataPath, ...LEGACY_USER_DATA_DIRECTORY_SEGMENTS)
}

export interface DesktopUserDataPathInput {
  appDataPath: string
  envOverride: string | undefined
  isPackaged: boolean
  smokeMode: boolean
  smokeDefaultPath: string
  legacyDirectoryExists: boolean
}

/**
 * Returns an explicit userData override, or undefined to keep Electron's default
 * (`appData/<app name>`, now `DSH Connect`). Override precedence mirrors previous behavior:
 * env override (unpackaged or smoke) > smoke default > legacy directory from the old app name.
 */
export function resolveDesktopUserDataPath(input: DesktopUserDataPathInput): string | undefined {
  if (input.envOverride !== undefined && (!input.isPackaged || input.smokeMode)) return input.envOverride
  if (input.smokeMode) return input.smokeDefaultPath
  if (input.legacyDirectoryExists) return legacyDesktopUserDataPath(input.appDataPath)
  return undefined
}

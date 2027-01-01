import { describe, expect, it } from 'vitest'
import {
  DESKTOP_APP_NAME,
  legacyDesktopUserDataPath,
  resolveDesktopUserDataPath,
  type DesktopUserDataPathInput,
} from '../../src/main/app-paths.js'

const base: DesktopUserDataPathInput = {
  appDataPath: '/app-data',
  envOverride: undefined,
  isPackaged: true,
  smokeMode: false,
  smokeDefaultPath: '/cwd/.tmp/desktop-user-data',
  legacyDirectoryExists: false,
}

describe('desktop app name and userData path', () => {
  it('uses DSH Connect as the display name', () => {
    expect(DESKTOP_APP_NAME).toBe('DSH Connect')
  })

  it('keeps the legacy userData directory after the app rename', () => {
    expect(legacyDesktopUserDataPath('/app-data')).toBe('/app-data/@dsh-connect/desktop')
    expect(resolveDesktopUserDataPath({ ...base, legacyDirectoryExists: true })).toBe('/app-data/@dsh-connect/desktop')
  })

  it('uses the Electron default for fresh installs without a legacy directory', () => {
    expect(resolveDesktopUserDataPath(base)).toBeUndefined()
  })

  it('honors the env override only when unpackaged or in smoke mode', () => {
    expect(resolveDesktopUserDataPath({ ...base, envOverride: '/tmp/custom', isPackaged: false })).toBe('/tmp/custom')
    expect(resolveDesktopUserDataPath({ ...base, envOverride: '/tmp/custom' })).toBeUndefined()
    expect(resolveDesktopUserDataPath({ ...base, envOverride: '/tmp/custom', smokeMode: true })).toBe('/tmp/custom')
  })

  it('isolates smoke mode from the legacy directory', () => {
    expect(resolveDesktopUserDataPath({
      ...base,
      smokeMode: true,
      legacyDirectoryExists: true,
    })).toBe('/cwd/.tmp/desktop-user-data')
  })
})

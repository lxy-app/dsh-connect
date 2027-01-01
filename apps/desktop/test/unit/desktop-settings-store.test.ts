import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DesktopSettingsStore,
  SETTINGS_INVALID_CODE,
  SETTINGS_STORE_CORRUPT_CODE,
  parseDesktopSettingsV1,
} from '../../src/main/store/desktop-settings-store.js'

const directories = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

async function settingsPath(name = 'settings.json'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dshc-desktop-settings-'))
  directories.add(directory)
  return join(directory, name)
}

describe('DesktopSettingsStore', () => {
  it('defaults auto hibernation to off and persists a bounded setting', async () => {
    const path = await settingsPath()
    const store = new DesktopSettingsStore(path)
    await expect(store.getAutoHibernationTimeoutMs()).resolves.toBe(0)
    await expect(store.setAutoHibernationTimeoutMs(5 * 60_000)).resolves.toBe(300_000)
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(300_000)
  })

  it('persists values across instances and treats finite non-positive inputs as off', async () => {
    const path = await settingsPath()
    const store = new DesktopSettingsStore(path)
    await expect(store.setAutoHibernationTimeoutMs(5 * 60_000)).resolves.toBe(300_000)
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(300_000)
    await expect(store.setAutoHibernationTimeoutMs(-1)).resolves.toBe(0)
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(0)
    await expect(store.setAutoHibernationTimeoutMs(0)).resolves.toBe(0)
  })

  it('rejects non-number, NaN and ±Infinity set inputs with settings_invalid without writing', async () => {
    const path = await settingsPath()
    const store = new DesktopSettingsStore(path)
    await store.setAutoHibernationTimeoutMs(300_000)
    for (const invalid of ['300000', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, null, undefined, true, {}]) {
      await expect(store.setAutoHibernationTimeoutMs(invalid)).rejects.toThrow(SETTINGS_INVALID_CODE)
    }
    expect(SETTINGS_INVALID_CODE).toBe('settings_invalid')
    await expect(store.getAutoHibernationTimeoutMs()).resolves.toBe(300_000)
  })

  it('falls back to default 0 on corrupt settings without rejecting or misreporting profile corruption', async () => {
    const path = await settingsPath()
    await writeFile(path, '{ not valid json')
    const store = new DesktopSettingsStore(path)
    await expect(store.getAutoHibernationTimeoutMs()).resolves.toBe(0)

    await writeFile(path, JSON.stringify({ schemaVersion: 1, autoHibernationTimeoutMs: 0, unexpected: true }))
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(0)
    await writeFile(path, JSON.stringify({ schemaVersion: 1, autoHibernationTimeoutMs: 'forever' }))
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(0)
    await writeFile(path, JSON.stringify({ schemaVersion: 99, autoHibernationTimeoutMs: 5000 }))
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(0)

    // A subsequent valid set overwrites corrupt contents cleanly and persists.
    await expect(store.setAutoHibernationTimeoutMs(900_000)).resolves.toBe(900_000)
    await expect(new DesktopSettingsStore(path).getAutoHibernationTimeoutMs()).resolves.toBe(900_000)
  })

  it('uses independent settings_store_corrupt parser semantics rather than profile_store_corrupt', () => {
    expect(SETTINGS_STORE_CORRUPT_CODE).toBe('settings_store_corrupt')
    for (const bad of [null, {}, { schemaVersion: 2, autoHibernationTimeoutMs: 0 }, { schemaVersion: 1, autoHibernationTimeoutMs: 'x' }]) {
      try {
        parseDesktopSettingsV1(bad)
        throw new Error('expected parseDesktopSettingsV1 to throw')
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe('settings_store_corrupt')
        expect((error as Error).message).not.toBe('profile_store_corrupt')
      }
    }
  })
})

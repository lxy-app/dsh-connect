import { isPlainRecord } from '../../shared/profile.js'
import { DEFAULT_AUTO_HIBERNATE_TIMEOUT_MS, normalizeAutoHibernationTimeoutMs } from '../web/hibernation-policy.js'
import { AtomicJsonFile } from './atomic-json-file.js'

export const SETTINGS_INVALID_CODE = 'settings_invalid' as const
export const SETTINGS_STORE_CORRUPT_CODE = 'settings_store_corrupt' as const

export interface DesktopSettingsV1 {
  schemaVersion: 1
  autoHibernationTimeoutMs: number
}

/** Strict persisted-settings parser; uses settings-specific codes and never aliases profile_store_corrupt. */
export function parseDesktopSettingsV1(value: unknown): DesktopSettingsV1 {
  if (!isPlainRecord(value) || value.schemaVersion !== 1 ||
    Object.keys(value).some((key) => !['schemaVersion', 'autoHibernationTimeoutMs'].includes(key)) ||
    typeof value.autoHibernationTimeoutMs !== 'number' || !Number.isFinite(value.autoHibernationTimeoutMs)) {
    throw new Error(SETTINGS_STORE_CORRUPT_CODE)
  }
  return {
    schemaVersion: 1,
    autoHibernationTimeoutMs: normalizeAutoHibernationTimeoutMs(value.autoHibernationTimeoutMs),
  }
}

export class DesktopSettingsStore {
  private readonly file: AtomicJsonFile<DesktopSettingsV1>

  constructor(path: string) {
    this.file = new AtomicJsonFile(path, () => ({ schemaVersion: 1, autoHibernationTimeoutMs: 0 }), parseDesktopSettingsV1)
  }

  /**
   * Non-critical preference read: corrupt JSON, schema mismatch or unreadable settings files fall back to
   * the safe default (auto-hibernation OFF = 0) so the main application always boots and never confuses
   * settings damage with profiles.json corruption. A later set overwrites the corrupt file cleanly.
   */
  async getAutoHibernationTimeoutMs(): Promise<number> {
    try {
      return (await this.file.load()).autoHibernationTimeoutMs
    } catch {
      return DEFAULT_AUTO_HIBERNATE_TIMEOUT_MS
    }
  }

  /**
   * Accepts finite numbers only: non-numbers and NaN/±Infinity fail explicitly with `settings_invalid`
   * (never silently interpreted as off); legal non-positive numbers (`<= 0`) mean disabled (`0`).
   */
  async setAutoHibernationTimeoutMs(value: unknown): Promise<number> {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(SETTINGS_INVALID_CODE)
    }
    const timeoutMs = normalizeAutoHibernationTimeoutMs(value)
    await this.file.save({ schemaVersion: 1, autoHibernationTimeoutMs: timeoutMs })
    return timeoutMs
  }
}

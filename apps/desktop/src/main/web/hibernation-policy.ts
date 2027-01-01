/**
 * Pure background WebView auto-hibernation policy (no Electron or Node runtime imports).
 *
 * Default is OFF (`timeoutMs = 0`). Clock and timer functions are injectable for deterministic tests.
 * Only attached (`viewState === 'active'`), non-visible pages on healthy links (`ready`/`degraded`)
 * are eligible; entering visible/reconnecting/disconnected/other view states cancels timers at once.
 */

import type { ConnectionPhase, ViewState } from '../../shared/connection.js'

export const DEFAULT_AUTO_HIBERNATE_TIMEOUT_MS = 0
export const MIN_CONFIGURED_AUTO_HIBERNATE_TIMEOUT_MS = 1_000
export const MAX_AUTO_HIBERNATE_TIMEOUT_MS = 60 * 60_000

export const AUTO_HIBERNATE_TIMEOUT_PRESETS_MS = {
  off: 0,
  fiveMinutes: 5 * 60_000,
  fifteenMinutes: 15 * 60_000,
  thirtyMinutes: 30 * 60_000,
} as const

/** Bounded timeout normalization; 0 (or non-positive/non-finite input) means disabled. */
export function normalizeAutoHibernationTimeoutMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(
    MAX_AUTO_HIBERNATE_TIMEOUT_MS,
    Math.max(MIN_CONFIGURED_AUTO_HIBERNATE_TIMEOUT_MS, Math.floor(value)),
  )
}

export interface AutoHibernationCandidate {
  connectionId: string
  phase: ConnectionPhase
  viewState: ViewState
  /** True when the page is currently displayed in a visible window (not merely attached in background). */
  visible: boolean
}

export function isAutoHibernationEligible(candidate: AutoHibernationCandidate): boolean {
  if (candidate.visible) return false
  if (candidate.viewState !== 'active') return false
  return candidate.phase === 'ready' || candidate.phase === 'degraded'
}

export interface AutoHibernationPolicyOptions {
  timeoutMs?: number
  clock?: () => number
  setTimer?: (callback: () => void, delayMs: number) => unknown
  clearTimer?: (handle: unknown) => void
  onHibernate: (connectionId: string, reason: 'auto') => void | Promise<void>
}

interface TrackedEntry {
  deadlineMs: number
  handle: unknown
}

export class AutoHibernationPolicy {
  private readonly clock: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private readonly onHibernate: (connectionId: string, reason: 'auto') => void | Promise<void>
  private readonly entries = new Map<string, TrackedEntry>()
  private timeoutMs: number
  private disposed = false

  constructor(options: AutoHibernationPolicyOptions) {
    this.timeoutMs = normalizeAutoHibernationTimeoutMs(options.timeoutMs ?? DEFAULT_AUTO_HIBERNATE_TIMEOUT_MS)
    this.clock = options.clock ?? (() => Date.now())
    this.setTimer = options.setTimer ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs)
      timer.unref()
      return timer
    })
    this.clearTimer = options.clearTimer ?? ((handle) => {
      clearTimeout(handle as NodeJS.Timeout)
    })
    this.onHibernate = options.onHibernate
  }

  get currentTimeoutMs(): number {
    return this.timeoutMs
  }

  /** Configure (or enable/disable) the timeout. `0` disables and cancels every pending timer. */
  setTimeoutMs(value: unknown): void {
    if (this.disposed) return
    const nextTimeout = normalizeAutoHibernationTimeoutMs(value)
    if (nextTimeout === this.timeoutMs) return
    this.timeoutMs = nextTimeout
    if (nextTimeout === 0) {
      this.clearAllTimers()
      return
    }
    const now = this.clock()
    for (const [connectionId, entry] of this.entries) {
      entry.deadlineMs = now + nextTimeout
      this.scheduleHandle(connectionId, entry)
    }
  }

  /**
   * Reconcile tracked timers against the latest candidate snapshot.
   * Entries that remain eligible keep their original deadline across unrelated snapshot emissions.
   */
  update(candidates: Iterable<AutoHibernationCandidate>): void {
    if (this.disposed) return
    const eligibleIds = new Set<string>()
    if (this.timeoutMs > 0) {
      for (const candidate of candidates) {
        if (!isAutoHibernationEligible(candidate)) continue
        eligibleIds.add(candidate.connectionId)
        if (!this.entries.has(candidate.connectionId)) {
          const entry: TrackedEntry = { deadlineMs: this.clock() + this.timeoutMs, handle: undefined }
          this.entries.set(candidate.connectionId, entry)
          this.scheduleHandle(candidate.connectionId, entry)
        }
      }
    }
    for (const [connectionId, entry] of this.entries) {
      if (eligibleIds.has(connectionId)) continue
      this.cancelHandle(entry)
      this.entries.delete(connectionId)
    }
  }

  /** Immediately cancel tracking for one instance (e.g. profile removal or explicit manual action). */
  cancel(connectionId: string): void {
    const entry = this.entries.get(connectionId)
    if (entry === undefined) return
    this.cancelHandle(entry)
    this.entries.delete(connectionId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clearAllTimers()
  }

  private clearAllTimers(): void {
    for (const entry of this.entries.values()) this.cancelHandle(entry)
    this.entries.clear()
  }

  private cancelHandle(entry: TrackedEntry): void {
    if (entry.handle !== undefined) {
      this.clearTimer(entry.handle)
      entry.handle = undefined
    }
  }

  private scheduleHandle(connectionId: string, entry: TrackedEntry): void {
    this.cancelHandle(entry)
    const delayMs = Math.max(0, entry.deadlineMs - this.clock())
    entry.handle = this.setTimer(() => this.fire(connectionId), delayMs)
  }

  private fire(connectionId: string): void {
    const entry = this.entries.get(connectionId)
    if (entry === undefined || this.disposed) return
    const remainingMs = entry.deadlineMs - this.clock()
    if (remainingMs > 0) {
      this.scheduleHandle(connectionId, entry)
      return
    }
    // Remove BEFORE invoking callback: at most one auto-hibernate request per continuous hidden period.
    this.entries.delete(connectionId)
    void Promise.resolve(this.onHibernate(connectionId, 'auto')).catch(() => undefined)
  }
}

import { describe, expect, it } from 'vitest'
import {
  AUTO_HIBERNATE_TIMEOUT_PRESETS_MS,
  AutoHibernationPolicy,
  MAX_AUTO_HIBERNATE_TIMEOUT_MS,
  MIN_CONFIGURED_AUTO_HIBERNATE_TIMEOUT_MS,
  isAutoHibernationEligible,
  normalizeAutoHibernationTimeoutMs,
  type AutoHibernationCandidate,
} from '../../src/main/web/hibernation-policy.js'

function createFakeTimers() {
  let now = 1_000_000
  let nextHandle = 1
  const timers = new Map<number, { at: number; cb: () => void }>()
  return {
    clock: () => now,
    setTimer: (cb: () => void, delayMs: number): unknown => {
      const id = nextHandle++
      timers.set(id, { at: now + delayMs, cb })
      return id
    },
    clearTimer: (handle: unknown): void => {
      timers.delete(handle as number)
    },
    advance(ms: number): void {
      const target = now + ms
      for (;;) {
        let nextId: number | undefined
        let nextAt = Number.POSITIVE_INFINITY
        for (const [id, timer] of timers) {
          if (timer.at <= target && timer.at < nextAt) {
            nextId = id
            nextAt = timer.at
          }
        }
        if (nextId === undefined) break
        const timer = timers.get(nextId)
        timers.delete(nextId)
        now = timer?.at ?? now
        timer?.cb()
      }
      now = target
    },
    runFirstEarly(): void {
      const first = [...timers.entries()][0]
      if (first === undefined) throw new Error('no_pending_timer')
      timers.delete(first[0])
      first[1].cb()
    },
    pendingCount: () => timers.size,
  }
}

const hiddenActive: AutoHibernationCandidate = {
  connectionId: 'conn-a',
  phase: 'ready',
  viewState: 'active',
  visible: false,
}

describe('auto hibernation timeout config and eligibility', () => {
  it('normalizes timeout values with 0 as disabled and bounded positive values', () => {
    expect(normalizeAutoHibernationTimeoutMs(undefined)).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs(0)).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs(-10)).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs(Number.NaN)).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs(Number.POSITIVE_INFINITY)).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs('60000')).toBe(0)
    expect(normalizeAutoHibernationTimeoutMs(50)).toBe(MIN_CONFIGURED_AUTO_HIBERNATE_TIMEOUT_MS)
    expect(normalizeAutoHibernationTimeoutMs(1e12)).toBe(MAX_AUTO_HIBERNATE_TIMEOUT_MS)
    expect(AUTO_HIBERNATE_TIMEOUT_PRESETS_MS.off).toBe(0)
    expect(AUTO_HIBERNATE_TIMEOUT_PRESETS_MS.fiveMinutes).toBe(300_000)
  })

  it('only marks non-visible attached pages on ready/degraded links as eligible', () => {
    expect(isAutoHibernationEligible(hiddenActive)).toBe(true)
    expect(isAutoHibernationEligible({ ...hiddenActive, phase: 'degraded' })).toBe(true)
    expect(isAutoHibernationEligible({ ...hiddenActive, visible: true })).toBe(false)
    for (const viewState of ['hibernated', 'creating', 'none'] as const) {
      expect(isAutoHibernationEligible({ ...hiddenActive, viewState })).toBe(false)
    }
    for (const phase of ['reconnecting', 'disconnected', 'ssh_connecting', 'web_checking', 'disconnecting', 'error'] as const) {
      expect(isAutoHibernationEligible({ ...hiddenActive, phase })).toBe(false)
    }
  })
})

describe('AutoHibernationPolicy with injected clock and timers', () => {
  it('is OFF by default and schedules nothing when disabled', () => {
    const fake = createFakeTimers()
    const fired: string[] = []
    const policy = new AutoHibernationPolicy({
      clock: fake.clock,
      setTimer: fake.setTimer,
      clearTimer: fake.clearTimer,
      onHibernate: (id, reason) => { fired.push(`${id}:${reason}`) },
    })
    expect(policy.currentTimeoutMs).toBe(0)
    policy.update([hiddenActive])
    fake.advance(10 * 60_000)
    expect(fake.pendingCount()).toBe(0)
    expect(fired).toEqual([])
    policy.dispose()
  })

  it('fires once after continuous hidden duration and does not reset deadline on repeated snapshots', () => {
    const fake = createFakeTimers()
    const fired: Array<{ id: string; reason: string }> = []
    const policy = new AutoHibernationPolicy({
      timeoutMs: 60_000,
      clock: fake.clock,
      setTimer: fake.setTimer,
      clearTimer: fake.clearTimer,
      onHibernate: (id, reason) => { fired.push({ id, reason }) },
    })
    policy.update([hiddenActive])
    fake.advance(30_000)
    policy.update([hiddenActive]) // repeated snapshot must not extend the deadline
    fake.advance(29_999)
    expect(fired).toEqual([])
    fake.advance(1)
    expect(fired).toEqual([{ id: 'conn-a', reason: 'auto' }])
    fake.advance(10 * 60_000)
    expect(fired).toHaveLength(1)
    policy.dispose()
  })

  it('reschedules early timer callbacks instead of firing before deadline', () => {
    const fake = createFakeTimers()
    const fired: string[] = []
    const policy = new AutoHibernationPolicy({
      timeoutMs: 60_000,
      clock: fake.clock,
      setTimer: fake.setTimer,
      clearTimer: fake.clearTimer,
      onHibernate: (id) => { fired.push(id) },
    })
    policy.update([hiddenActive])
    fake.runFirstEarly()
    expect(fired).toEqual([])
    expect(fake.pendingCount()).toBe(1)
    fake.advance(60_000)
    expect(fired).toEqual(['conn-a'])
    policy.dispose()
  })

  it('cancels timers when page becomes visible, reconnecting, disconnected, hibernated or creating', () => {
    const fake = createFakeTimers()
    const fired: string[] = []
    const variants: Array<Partial<AutoHibernationCandidate>> = [
      { visible: true },
      { phase: 'reconnecting' },
      { phase: 'disconnected' },
      { phase: 'ssh_connecting' },
      { phase: 'disconnecting' },
      { viewState: 'hibernated' },
      { viewState: 'creating' },
      { viewState: 'none' },
    ]
    for (const patch of variants) {
      const policy = new AutoHibernationPolicy({
        timeoutMs: 60_000,
        clock: fake.clock,
        setTimer: fake.setTimer,
        clearTimer: fake.clearTimer,
        onHibernate: (id) => { fired.push(id) },
      })
      policy.update([hiddenActive])
      fake.advance(10_000)
      expect(fake.pendingCount()).toBe(1)
      policy.update([{ ...hiddenActive, ...patch }])
      expect(fake.pendingCount()).toBe(0)
      fake.advance(300_000)
      expect(fired).toEqual([])
      policy.dispose()
    }
  })

  it('tracks multiple instances independently and supports cancel, timeout update, off switch and dispose', () => {
    const fake = createFakeTimers()
    const fired: string[] = []
    const b = { ...hiddenActive, connectionId: 'conn-b' }
    const policy = new AutoHibernationPolicy({
      timeoutMs: 60_000,
      clock: fake.clock,
      setTimer: fake.setTimer,
      clearTimer: fake.clearTimer,
      onHibernate: (id) => { fired.push(id) },
    })
    policy.update([hiddenActive, b])
    fake.advance(15_000)
    policy.cancel('conn-a')
    expect(fake.pendingCount()).toBe(1)

    // Changing timeout re-bases existing tracked entry and keeps it scheduled.
    policy.setTimeoutMs(120_000)
    fake.advance(119_999)
    expect(fired).toEqual([])
    fake.advance(1)
    expect(fired).toEqual(['conn-b'])

    // Switching to off clears everything immediately.
    policy.update([hiddenActive, b])
    expect(fake.pendingCount()).toBe(2)
    policy.setTimeoutMs(0)
    expect(policy.currentTimeoutMs).toBe(0)
    expect(fake.pendingCount()).toBe(0)
    fake.advance(600_000)
    expect(fired).toEqual(['conn-b'])

    policy.setTimeoutMs(5_000)
    policy.update([hiddenActive])
    policy.dispose()
    policy.update([hiddenActive])
    fake.advance(60_000)
    expect(fake.pendingCount()).toBe(0)
    expect(fired).toEqual(['conn-b'])
  })
})

import { describe, expect, it } from 'vitest'
import {
  canOpenChannel,
  channelGateSnapshot,
  computeReconnectDelayMs,
  connectionReducer,
  createConnectionReducer,
  createInitialConnectionState,
  reduceConnection,
  type ConnectionEffect,
  type ConnectionMachineEvent,
  type ConnectionMachineOptions,
  type ConnectionTransition,
  type RuntimeConnection,
} from '../../src/main/connection/connection-machine.js'
import { parseRuntimeConnection } from '../../src/shared/connection.js'
import { derivePartitionKey, parseConnectionProfileV1 } from '../../src/shared/profile.js'
import { createConnectionProfile } from '../../src/shared/profile.js'

const CONN_ID = '123e4567-e89b-42d3-a456-426614174000'
const OTHER_CONN_ID = '123e4567-e89b-42d3-a456-426614174099'
const LOCAL_ORIGIN = 'http://127.0.0.1:41234'
const T0 = '2026-12-29T12:00:00.000Z'
const CTRL = '/tmp/dshc-cm-1/sock'

function effectTypes(effects: ConnectionEffect[]): string[] {
  return effects.map((effect) => effect.type)
}

function initial(): RuntimeConnection {
  return createInitialConnectionState({ connectionId: CONN_ID, profileRevision: 1, localOrigin: LOCAL_ORIGIN })
}

function step(
  state: RuntimeConnection,
  event: ConnectionMachineEvent,
  options?: ConnectionMachineOptions,
): ConnectionTransition {
  const result = reduceConnection(state, event, options)
  // Invariant: reducer must ALWAYS emit a state passing strict runtime DTO validation.
  expect(() => parseRuntimeConnection(result.state)).not.toThrow()
  return result
}

function connectEvent(state: RuntimeConnection, attemptId = 'attempt-1'): ConnectionMachineEvent {
  return {
    type: 'connect',
    connectionId: state.connectionId,
    attemptId,
    profileRevision: state.profileRevision,
    localOrigin: state.localOrigin,
    at: T0,
  }
}

function toListenerStarting(): RuntimeConnection {
  const s0 = initial()
  const s1 = step(s0, connectEvent(s0)).state
  return step(s1, {
    type: 'validation_succeeded',
    connectionId: s1.connectionId,
    generation: s1.generation,
    profileRevision: s1.profileRevision,
  }).state
}

function toSshConnecting(): RuntimeConnection {
  const s1 = toListenerStarting()
  return step(s1, {
    type: 'listener_bound',
    connectionId: s1.connectionId,
    generation: s1.generation,
    profileRevision: s1.profileRevision,
    localOrigin: s1.localOrigin,
    owner: 'electron-main',
  }).state
}

function toWebChecking(): RuntimeConnection {
  const s = toSshConnecting()
  return step(s, {
    type: 'master_ready',
    connectionId: s.connectionId,
    generation: s.generation,
    profileRevision: s.profileRevision,
    masterPid: 4242,
    controlPath: CTRL,
    startedAt: T0,
  }).state
}

function toReady(): RuntimeConnection {
  const s = toWebChecking()
  const ready = step(s, {
    type: 'web_check_succeeded',
    connectionId: s.connectionId,
    generation: s.generation,
    profileRevision: s.profileRevision,
  }).state
  return step(ready, {
    type: 'web_view_attached',
    connectionId: ready.connectionId,
    generation: ready.generation,
    profileRevision: ready.profileRevision,
    webContentsId: 101,
  }).state
}

describe('initial state and happy-path connection pipeline', () => {
  it('creates initial disconnected RuntimeConnection from profile or explicit fields', () => {
    const profile = createConnectionProfile(
      { displayName: 'Test', ssh: { target: 'example.com' }, local: { port: 41234 } },
      { connectionId: CONN_ID, now: T0 },
    )
    const parsedProfile = parseConnectionProfileV1(profile)
    const fromProfile = createInitialConnectionState(parsedProfile)
    expect(fromProfile).toEqual(initial())
    expect(fromProfile.phase).toBe('disconnected')
    expect(fromProfile.desiredState).toBe('disconnected')
    expect(fromProfile.generation).toBe(0)
    expect(fromProfile.localOrigin).toBe(LOCAL_ORIGIN)
    expect(canOpenChannel(fromProfile)).toBe(false)
  })

  it('follows disconnected -> validating -> listener_starting -> ssh_connecting -> web_checking -> ready', () => {
    const s0 = initial()
    const t1 = step(s0, connectEvent(s0))
    expect(t1.state.phase).toBe('validating')
    expect(t1.state.desiredState).toBe('connected')
    expect(t1.state.generation).toBe(1)
    expect(t1.state.attemptId).toBe('attempt-1')
    expect(effectTypes(t1.effects)).toContain('validate_profile')

    const t2 = step(t1.state, {
      type: 'validation_succeeded',
      connectionId: CONN_ID,
      generation: t1.state.generation,
      profileRevision: t1.state.profileRevision,
    })
    expect(t2.state.phase).toBe('listener_starting')
    const bind = t2.effects.find((e) => e.type === 'bind_listener')
    expect(bind).toMatchObject({ host: '127.0.0.1', port: 41234, localOrigin: LOCAL_ORIGIN })

    const t3 = step(t2.state, {
      type: 'listener_bound',
      connectionId: CONN_ID,
      generation: t2.state.generation,
      profileRevision: t2.state.profileRevision,
      localOrigin: LOCAL_ORIGIN,
      owner: 'electron-main',
    })
    expect(t3.state.phase).toBe('ssh_connecting')
    expect(t3.state.listener).toEqual({ owner: 'electron-main', activeChannels: 0 })
    const startMaster = t3.effects.find((e) => e.type === 'start_master')
    expect(startMaster).toMatchObject({ generation: 1, attemptId: 'attempt-1', localOrigin: LOCAL_ORIGIN })
    // SSH connecting must never load a remote page or enable channels yet.
    expect(effectTypes(t3.effects)).not.toContain('create_web_view')
    expect(canOpenChannel(t3.state)).toBe(false)

    const t4 = step(t3.state, {
      type: 'master_ready',
      connectionId: CONN_ID,
      generation: t3.state.generation,
      profileRevision: t3.state.profileRevision,
      masterPid: 4242,
      controlPath: CTRL,
      startedAt: T0,
    })
    expect(t4.state.phase).toBe('web_checking')
    expect(t4.state.tunnel).toEqual({ masterPid: 4242, controlPath: CTRL, startedAt: T0 })
    const types4 = effectTypes(t4.effects)
    expect(types4.indexOf('open_network_gate')).toBeLessThan(types4.indexOf('probe_web'))
    const probe = t4.effects.find((e) => e.type === 'probe_web')
    expect(probe).toMatchObject({ url: `${LOCAL_ORIGIN}/`, localOrigin: LOCAL_ORIGIN })
    expect(canOpenChannel(t4.state)).toBe(true)

    const t5 = step(t4.state, {
      type: 'web_check_succeeded',
      connectionId: CONN_ID,
      generation: t4.state.generation,
      profileRevision: t4.state.profileRevision,
    })
    expect(t5.state.phase).toBe('ready')
    expect(t5.state.retryCount).toBe(0)
    expect(t5.state.lastError).toBeUndefined()
    const createView = t5.effects.find((e) => e.type === 'create_web_view')
    expect(createView).toMatchObject({
      partitionKey: derivePartitionKey(CONN_ID),
      localOrigin: LOCAL_ORIGIN,
      url: `${LOCAL_ORIGIN}/`,
      generation: 1,
    })
    expect(JSON.stringify(createView)).not.toContain('/ui/')
    expect(t5.state.webContentsId).toBeUndefined()

    const t6 = step(t5.state, {
      type: 'web_view_attached',
      connectionId: CONN_ID,
      generation: 1,
      profileRevision: 1,
      webContentsId: 101,
    })
    expect(t6.state.webContentsId).toBe(101)
    expect(t6.state.phase).toBe('ready')
  })

  it('channel gate allows web_checking, ready, degraded only and respects master check & listener ownership', () => {
    const ready = toReady()
    expect(canOpenChannel(ready, true)).toBe(true)
    expect(canOpenChannel(ready, false)).toBe(false)
    expect(channelGateSnapshot(ready, true)).toEqual({ generation: ready.generation, allowed: true })

    const degraded: RuntimeConnection = { ...ready, phase: 'degraded' }
    expect(canOpenChannel(degraded, true)).toBe(true)
    for (const phase of [
      'disconnected',
      'validating',
      'listener_starting',
      'ssh_connecting',
      'host_key_confirmation',
      'reconnecting',
      'error',
      'disconnecting',
    ] as const) {
      expect(isChannelPhaseAllowedHelper(phase, ready)).toBe(false)
    }
  })
})

function isChannelPhaseAllowedHelper(phase: RuntimeConnection['phase'], base: RuntimeConnection): boolean {
  return canOpenChannel({ ...base, phase }, true)
}

describe('connect idempotency and profileRevision handling (docs/34 §7.4)', () => {
  it('connect is a pure no-op in connecting, host_key_confirmation, web_checking, ready, degraded, reconnecting', () => {
    const baseStates: RuntimeConnection[] = []
    baseStates.push(toListenerStarting())
    baseStates.push(toSshConnecting())
    baseStates.push(toWebChecking())
    baseStates.push(toReady())

    const hkPrev = toSshConnecting()
    baseStates.push(
      step(hkPrev, {
        type: 'host_key_required',
        connectionId: CONN_ID,
        generation: hkPrev.generation,
        profileRevision: hkPrev.profileRevision,
      }).state,
    )
    const ready = toReady()
    baseStates.push(
      step(ready, {
        type: 'web_check_failed',
        connectionId: CONN_ID,
        generation: ready.generation,
        profileRevision: ready.profileRevision,
        error: { code: 'web_unreachable' },
      }).state,
    )
    baseStates.push(
      step(ready, {
        type: 'master_exited',
        connectionId: CONN_ID,
        generation: ready.generation,
        profileRevision: ready.profileRevision,
        at: T0,
      }).state,
    )
    baseStates.push(step(ready, { type: 'disconnect', connectionId: CONN_ID }).state)

    for (const state of baseStates) {
      const result = step(state, {
        type: 'connect',
        connectionId: CONN_ID,
        attemptId: 'new-attempt-that-must-not-be-used',
        profileRevision: state.profileRevision,
        localOrigin: state.localOrigin,
      })
      expect(result.state).toBe(state)
      expect(result.state.generation).toBe(state.generation)
      expect(result.effects).toEqual([])
    }
  })

  it('connect from error starts a fresh attempt, resets retryCount and increments generation', () => {
    const ready = toReady()
    const failed = step(ready, {
      type: 'listener_lost',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
    }).state
    expect(failed.phase).toBe('error')
    const retried = step(failed, {
      type: 'connect',
      connectionId: CONN_ID,
      attemptId: 'attempt-fresh',
      profileRevision: failed.profileRevision,
      localOrigin: failed.localOrigin,
    })
    expect(retried.state.phase).toBe('validating')
    expect(retried.state.retryCount).toBe(0)
    expect(retried.state.generation).toBe(failed.generation + 1)
    expect(retried.state.lastError).toBeUndefined()
    expect(effectTypes(retried.effects)).toContain('validate_profile')
  })

  it('stale connect with older profileRevision is ignored; newer profileRevision restarts runtime without port rebind', () => {
    const ready = toReady()
    const stale = step(ready, {
      type: 'connect',
      connectionId: CONN_ID,
      attemptId: 'stale-attempt',
      profileRevision: ready.profileRevision - 1,
      localOrigin: ready.localOrigin,
    })
    expect(stale.state).toBe(ready)
    expect(stale.effects.some((e) => e.type === 'log' && e.event === 'stale_event_ignored')).toBe(true)

    const newer = step(ready, {
      type: 'connect',
      connectionId: CONN_ID,
      attemptId: 'attempt-v2',
      profileRevision: ready.profileRevision + 1,
      localOrigin: ready.localOrigin,
    })
    expect(newer.state.profileRevision).toBe(2)
    expect(newer.state.generation).toBe(ready.generation + 1)
    expect(newer.state.attemptId).toBe('attempt-v2')
    expect(newer.state.listener).toEqual(ready.listener)
    const types = effectTypes(newer.effects)
    expect(types).not.toContain('close_listener')
    expect(types).not.toContain('bind_listener')
    expect(types).toContain('stop_master')
    expect(types).toContain('validate_profile')
  })

  it('connect to another connectionId never mutates this connection', () => {
    const s = toReady()
    const result = step(s, { type: 'disconnect', connectionId: OTHER_CONN_ID })
    expect(result.state).toBe(s)
    expect(result.effects).toEqual([])
  })
})

describe('fixed local port invariants and local_port_unavailable (docs/34 §5.1.1, §5.5, §11.3)', () => {
  it('listener_bind_failed fails closed with local_port_unavailable, never changes port or starts ssh/view/retry', () => {
    const s = toListenerStarting()
    const failed = step(s, {
      type: 'listener_bind_failed',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
    })
    expect(failed.state.phase).toBe('error')
    expect(failed.state.lastError?.code).toBe('local_port_unavailable')
    expect(failed.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(failed.state.webContentsId).toBeUndefined()
    expect(failed.state.tunnel).toBeUndefined()
    expect(failed.state.listener).toBeUndefined()
    const types = effectTypes(failed.effects)
    expect(types).not.toContain('start_master')
    expect(types).not.toContain('create_web_view')
    expect(types).not.toContain('schedule_reconnect')
  })

  it('listener_bound with mismatched localOrigin proof fails closed instead of starting ssh', () => {
    const s = toListenerStarting()
    const failed = step(s, {
      type: 'listener_bound',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      localOrigin: 'http://127.0.0.1:49999',
    })
    expect(failed.state.phase).toBe('error')
    expect(failed.state.lastError?.code).toBe('listener_lost')
    expect(effectTypes(failed.effects)).not.toContain('start_master')
  })

  it('listener_lost invalidates generation, tears down master/view and never auto-binds a new port', () => {
    const ready = toReady()
    const lost = step(ready, {
      type: 'listener_lost',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
    })
    expect(lost.state.phase).toBe('error')
    expect(lost.state.lastError?.code).toBe('listener_lost')
    expect(lost.state.generation).toBe(ready.generation + 1)
    expect(lost.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(lost.state.listener).toBeUndefined()
    expect(lost.state.tunnel).toBeUndefined()
    const types = effectTypes(lost.effects)
    expect(types).toContain('destroy_web_view')
    expect(types).toContain('stop_master')
    expect(types).toContain('close_listener')
    expect(types).not.toContain('bind_listener')
    expect(types).not.toContain('schedule_reconnect')
  })
})

describe('generation guards and attemptId semantics (docs/34 §6.2, §11.3)', () => {
  it('ignores stale generation or stale profileRevision with no UI change, no error save, no retry', () => {
    const s = toWebChecking()
    const events: ConnectionMachineEvent[] = [
      {
        type: 'web_check_succeeded',
        connectionId: CONN_ID,
        generation: s.generation - 1,
        profileRevision: s.profileRevision,
      },
      {
        type: 'web_check_succeeded',
        connectionId: CONN_ID,
        generation: s.generation,
        profileRevision: s.profileRevision - 1,
      },
      {
        type: 'master_exited',
        connectionId: CONN_ID,
        generation: s.generation - 1,
        profileRevision: s.profileRevision,
      },
      {
        type: 'web_check_failed',
        connectionId: CONN_ID,
        generation: s.generation - 1,
        profileRevision: s.profileRevision,
        error: { code: 'web_identity_mismatch' },
      },
      {
        type: 'host_key_response',
        connectionId: CONN_ID,
        generation: s.generation - 1,
        profileRevision: s.profileRevision,
        decision: 'trust',
      },
      {
        type: 'power_resume',
        connectionId: CONN_ID,
        generation: s.generation - 1,
        profileRevision: s.profileRevision,
      },
    ]
    for (const event of events) {
      const result = step(s, event)
      expect(result.state).toBe(s)
      expect(effectTypes(result.effects)).not.toContain('create_web_view')
      expect(effectTypes(result.effects)).not.toContain('schedule_reconnect')
      expect(effectTypes(result.effects)).not.toContain('stop_master')
      expect(effectTypes(result.effects)).not.toContain('start_master')
      const logs = result.effects.filter((e) => e.type === 'log')
      expect(logs.some((l) => l.event === 'stale_event_ignored')).toBe(true)
      expect(JSON.stringify(result.effects)).not.toContain('ProxyCommand')
    }
  })

  it('attemptId is only a resource label: mismatch does not block valid generation, match does not rescue stale gen', () => {
    const s = toSshConnecting()
    const mismatchedLabel = step(s, {
      type: 'master_ready',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      attemptId: 'some-other-resource-label',
      masterPid: 777,
      controlPath: CTRL,
      startedAt: T0,
    } as unknown as ConnectionMachineEvent)
    expect(mismatchedLabel.state.phase).toBe('web_checking')
    expect(mismatchedLabel.state.tunnel?.masterPid).toBe(777)

    const staleGenSameLabel = step(toSshConnecting(), {
      type: 'master_ready',
      connectionId: CONN_ID,
      generation: 999,
      profileRevision: s.profileRevision,
      masterPid: 888,
      controlPath: CTRL,
    })
    expect(staleGenSameLabel.state.phase).toBe('ssh_connecting')
  })

  it('web_check vs SSH exit race: stale probe result cannot publish ready or leave a half-open page', () => {
    const webChecking = toWebChecking()

    // Order A: exit processed first, then old probe success arrives.
    const exitedFirst = step(webChecking, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: webChecking.generation,
      profileRevision: webChecking.profileRevision,
      at: T0,
    }).state
    expect(exitedFirst.phase).toBe('reconnecting')
    const lateProbe = step(exitedFirst, {
      type: 'web_check_succeeded',
      connectionId: CONN_ID,
      generation: webChecking.generation,
      profileRevision: webChecking.profileRevision,
    })
    expect(lateProbe.state).toBe(exitedFirst)
    expect(effectTypes(lateProbe.effects)).not.toContain('create_web_view')

    // Order B: probe success processed first, then Master exit for same generation arrives.
    const probeFirst = step(webChecking, {
      type: 'web_check_succeeded',
      connectionId: CONN_ID,
      generation: webChecking.generation,
      profileRevision: webChecking.profileRevision,
    }).state
    expect(probeFirst.phase).toBe('ready')
    const exitSecond = step(probeFirst, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: probeFirst.generation,
      profileRevision: probeFirst.profileRevision,
      at: T0,
    })
    expect(exitSecond.state.phase).toBe('reconnecting')
    expect(exitSecond.state.desiredState).toBe('connected')
    expect(exitSecond.effects[0]?.type).toBe('close_network_gate')
    expect(effectTypes(exitSecond.effects)).toContain('destroy_web_view')
    // Late view attachment from old generation is rejected too.
    const lateAttach = step(exitSecond.state, {
      type: 'web_view_attached',
      connectionId: CONN_ID,
      generation: probeFirst.generation,
      profileRevision: probeFirst.profileRevision,
      webContentsId: 555,
    })
    expect(lateAttach.state).toBe(exitSecond.state)
    expect(lateAttach.state.webContentsId).toBeUndefined()
  })
})

describe('auto reconnect, bounded backoff and manual reset (docs/34 §6.4, §6.6, §11.3)', () => {
  it('Master loss in ready -> reconnecting keeps fixed listener, destroys page, schedules bounded retry in order', () => {
    const ready = toReady()
    const lost = step(ready, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      signal: 'SIGKILL',
      at: T0,
      random: 0.5,
    })
    expect(lost.state.phase).toBe('reconnecting')
    expect(lost.state.desiredState).toBe('connected')
    expect(lost.state.retryCount).toBe(1)
    expect(lost.state.lastError?.code).toBe('tunnel_lost')
    expect(lost.state.generation).toBe(ready.generation + 1)
    expect(lost.state.listener).toEqual(ready.listener)
    expect(lost.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(lost.state.tunnel).toBeUndefined()
    expect(lost.state.webContentsId).toBeUndefined()
    expect(lost.state.nextRetryAt).toBe('2026-12-29T12:00:01.000Z')

    const types = effectTypes(lost.effects)
    expect(types[0]).toBe('close_network_gate')
    expect(types.indexOf('close_channels')).toBeLessThan(types.indexOf('destroy_web_view'))
    expect(types.indexOf('destroy_web_view')).toBeLessThan(types.indexOf('stop_master'))
    expect(types).not.toContain('close_listener')

    const cleanupCloseChannels = lost.effects.find((e) => e.type === 'close_channels')
    expect(cleanupCloseChannels).toMatchObject({ generation: ready.generation, attemptId: ready.attemptId })
    const schedule = lost.effects.find((e) => e.type === 'schedule_reconnect')
    expect(schedule).toMatchObject({
      generation: lost.state.generation,
      retryCount: 1,
      delayMs: 1000,
      nextRetryAt: '2026-12-29T12:00:01.000Z',
    })
    expect(canOpenChannel(lost.state)).toBe(false)

    // External process still cannot bind fixed port because listener stays in state; timer fire uses it.
    const timerFired = step(lost.state, {
      type: 'reconnect_timer_fired',
      connectionId: CONN_ID,
      generation: lost.state.generation,
      profileRevision: lost.state.profileRevision,
      attemptId: 'attempt-retry-2',
      at: '2026-12-29T12:00:01.000Z',
    })
    expect(timerFired.state.phase).toBe('ssh_connecting')
    expect(timerFired.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(timerFired.state.listener).toEqual(ready.listener)
    expect(timerFired.state.attemptId).toBe('attempt-retry-2')
    expect(timerFired.state.nextRetryAt).toBeUndefined()
    expect(effectTypes(timerFired.effects)).toContain('start_master')
    expect(effectTypes(timerFired.effects)).not.toContain('bind_listener')
    expect(effectTypes(timerFired.effects)).not.toContain('close_listener')
  })

  it('stale reconnect timer from cancelled cycle is ignored', () => {
    const ready = toReady()
    const reconnecting = step(ready, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      at: T0,
    }).state
    const disconnected = step(reconnecting, { type: 'disconnect', connectionId: CONN_ID }).state
    const staleTimer = step(disconnected, {
      type: 'reconnect_timer_fired',
      connectionId: CONN_ID,
      generation: reconnecting.generation,
      profileRevision: reconnecting.profileRevision,
      attemptId: 'zombie-attempt',
    })
    expect(staleTimer.state).toBe(disconnected)
    expect(effectTypes(staleTimer.effects)).not.toContain('start_master')
  })

  it('exhausts maxAttempts into terminal error (closing listener) and manual retry resets retryCount', () => {
    const noJitter: ConnectionMachineOptions = { reconnect: { maxAttempts: 2, jitterRatio: 0 } }
    let s = toReady()
    // First loss -> retry 1 scheduled
    s = step(
      s,
      { type: 'master_exited', connectionId: CONN_ID, generation: s.generation, profileRevision: s.profileRevision, at: T0 },
      noJitter,
    ).state
    expect(s.phase).toBe('reconnecting')
    expect(s.retryCount).toBe(1)

    // Fire retry 1 -> ssh_connecting, fail again with network timeout -> retry 2 scheduled with 2s backoff
    s = step(
      s,
      { type: 'reconnect_timer_fired', connectionId: CONN_ID, generation: s.generation, profileRevision: s.profileRevision, attemptId: 'att-r1', at: T0 },
      noJitter,
    ).state
    s = step(
      s,
      {
        type: 'ssh_connect_failed',
        connectionId: CONN_ID,
        generation: s.generation,
        profileRevision: s.profileRevision,
        timedOut: true,
        at: T0,
      },
      noJitter,
    ).state
    expect(s.phase).toBe('reconnecting')
    expect(s.retryCount).toBe(2)
    expect(s.lastError?.code).toBe('ssh_timeout')
    const schedule2 = s.lastError && s.nextRetryAt ? Date.parse(s.nextRetryAt) - Date.parse(T0) : 0
    expect(schedule2).toBe(2000)

    // Fire retry 2 -> fail again: budget exhausted -> terminal error.
    s = step(
      s,
      { type: 'reconnect_timer_fired', connectionId: CONN_ID, generation: s.generation, profileRevision: s.profileRevision, attemptId: 'att-r2', at: T0 },
      noJitter,
    ).state
    s = step(
      s,
      {
        type: 'ssh_connect_failed',
        connectionId: CONN_ID,
        generation: s.generation,
        profileRevision: s.profileRevision,
        stderr: 'Network is unreachable',
        exitCode: 255,
        at: T0,
      },
      noJitter,
    ).state
    expect(s.phase).toBe('error')
    expect(s.desiredState).toBe('disconnected')
    expect(s.retryCount).toBe(2)
    expect(s.lastError?.code).toBe('network_unreachable')
    expect(s.listener).toBeUndefined()
    expect(s.nextRetryAt).toBeUndefined()

    const manual = step(s, { type: 'retry_now', connectionId: CONN_ID, attemptId: 'manual-1' }, noJitter).state
    expect(manual.retryCount).toBe(0)
    expect(manual.phase).toBe('listener_starting')
    expect(manual.desiredState).toBe('connected')
  })

  it('respects reconnect.enabled=false and non-retryable errors without auto retry', () => {
    const ready = toReady()
    const disabled = step(
      ready,
      { type: 'master_exited', connectionId: CONN_ID, generation: ready.generation, profileRevision: ready.profileRevision },
      { reconnect: { enabled: false } },
    )
    expect(disabled.state.phase).toBe('error')
    expect(effectTypes(disabled.effects)).not.toContain('schedule_reconnect')

    const nonRetryableCodes = [
      'host_key_changed',
      'ssh_auth_failed',
      'ssh_auth_cancelled',
      'credential_unavailable',
      'profile_invalid',
      'ssh_option_unsupported',
    ] as const
    for (const code of nonRetryableCodes) {
      const s = toSshConnecting()
      const result = step(s, {
        type: 'ssh_connect_failed',
        connectionId: CONN_ID,
        generation: s.generation,
        profileRevision: s.profileRevision,
        error: { code },
      })
      expect(result.state.phase).toBe('error')
      expect(result.state.lastError?.code).toBe(code)
      expect(effectTypes(result.effects)).not.toContain('schedule_reconnect')
    }
  })

  it('computeReconnectDelayMs grows exponentially to 30s cap and applies jitter', () => {
    expect(computeReconnectDelayMs(1, { jitterRatio: 0 })).toBe(1000)
    expect(computeReconnectDelayMs(2, { jitterRatio: 0 })).toBe(2000)
    expect(computeReconnectDelayMs(5, { jitterRatio: 0 })).toBe(16000)
    expect(computeReconnectDelayMs(6, { jitterRatio: 0 })).toBe(30000)
    expect(computeReconnectDelayMs(10, { jitterRatio: 0 })).toBe(30000)
    expect(computeReconnectDelayMs(1, { jitterRatio: 0.2 }, 0)).toBe(800)
    expect(computeReconnectDelayMs(1, { jitterRatio: 0.2 }, 1)).toBe(1200)
  })
})

describe('active disconnect and cancel ordering (docs/34 §5.5, §5.6, §11.3, §11.6)', () => {
  it('disconnect cuts network gate first, destroys view/channels/master before closing listener last', () => {
    const ready = toReady()
    const disc = step(ready, { type: 'disconnect', connectionId: CONN_ID })
    expect(disc.state.phase).toBe('disconnecting')
    expect(disc.state.desiredState).toBe('disconnected')
    expect(disc.state.generation).toBe(ready.generation + 1)
    expect(disc.state.listener).toEqual(ready.listener)

    const types = effectTypes(disc.effects)
    const order = [
      'close_network_gate',
      'close_channels',
      'destroy_web_view',
      'stop_master',
      'cancel_pending',
      'close_listener',
    ]
    let lastIdx = -1
    for (const name of order) {
      const idx = types.indexOf(name)
      expect(idx, `expected ${name} in ${types.join(',')}`).toBeGreaterThan(lastIdx)
      lastIdx = idx
    }
    expect(canOpenChannel(disc.state)).toBe(false)

    // Duplicate disconnect during disconnecting is a pure no-op (must not bump generation again).
    const discAgain = step(disc.state, { type: 'disconnect', connectionId: CONN_ID })
    expect(discAgain.state).toBe(disc.state)
    expect(discAgain.effects).toEqual([])

    // Old generation events (including master exit and cleanup from old gen) do not disturb teardown.
    const oldExit = step(disc.state, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
    })
    expect(oldExit.state).toBe(disc.state)

    const staleCleanup = step(disc.state, {
      type: 'cleanup_completed',
      connectionId: CONN_ID,
      generation: disc.state.generation - 1,
      profileRevision: disc.state.profileRevision,
    })
    expect(staleCleanup.state).toBe(disc.state)

    expect(ready.listener !== undefined).toBe(true)
    const closeListenerEffect = disc.effects.find((e) => e.type === 'close_listener')
    expect(closeListenerEffect?.generation).toBe(disc.state.generation)
    expect(closeListenerEffect?.previousGeneration).toBe(ready.generation)
    // Simulate connection-service.ts close_listener completion which dispatches listener_closed with effect.generation.
    const done = step(disc.state, {
      type: 'listener_closed',
      connectionId: CONN_ID,
      generation: closeListenerEffect?.generation ?? -1,
      profileRevision: disc.state.profileRevision,
    })
    expect(done.state.phase).toBe('disconnected')
    expect(done.state.desiredState).toBe('disconnected')
    expect(done.state.listener).toBeUndefined()
    expect(done.state.tunnel).toBeUndefined()
    expect(done.state.webContentsId).toBeUndefined()
    expect(done.state.lastError).toBeUndefined()
    expect(done.state.retryCount).toBe(0)
  })

  it('cancel works from connecting and host_key_confirmation without leaving half connection', () => {
    const s = toSshConnecting()
    const cancelled = step(s, { type: 'cancel', connectionId: CONN_ID })
    expect(cancelled.state.phase).toBe('disconnecting')
    expect(cancelled.state.desiredState).toBe('disconnected')
    expect(effectTypes(cancelled.effects)).toContain('stop_master')
    expect(effectTypes(cancelled.effects)).toContain('close_listener')

    // Redundant aliases and connectionReducer produce identical state.
    expect(connectionReducer(s, { type: 'cancel', connectionId: CONN_ID })).toEqual(cancelled.state)
    const factory = createConnectionReducer()
    expect(factory(s, { type: 'disconnect', connectionId: CONN_ID })).toEqual(
      reduceConnection(s, { type: 'disconnect', connectionId: CONN_ID }),
    )
  })
})

describe('host key confirmation flow (docs/34 §5.3, §6.1)', () => {
  it('unknown host key cleans old attempt, enters host_key_confirmation with new generation, trust opens new attempt', () => {
    const s = toSshConnecting()
    const promptState = step(s, {
      type: 'ssh_connect_failed',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      stderr: 'No ED25519 host key is known for example.com and you have requested strict checking.\nHost key verification failed.',
      exitCode: 255,
    })
    expect(promptState.state.phase).toBe('host_key_confirmation')
    expect(promptState.state.desiredState).toBe('connected')
    expect(promptState.state.generation).toBe(s.generation + 1)
    expect(promptState.state.listener).toEqual(s.listener)
    expect(promptState.state.tunnel).toBeUndefined()
    expect(effectTypes(promptState.effects)).toContain('stop_master')
    expect(effectTypes(promptState.effects)).not.toContain('close_listener')

    const promptEffect = promptState.effects.find((e) => e.type === 'host_key_prompt')
    expect(promptEffect).toMatchObject({ generation: promptState.state.generation, attemptId: promptState.state.attemptId })

    // Old generation prompt response ignored.
    const oldResponse = step(promptState.state, {
      type: 'host_key_response',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      decision: 'trust',
    })
    expect(oldResponse.state).toBe(promptState.state)

    const trusted = step(promptState.state, {
      type: 'host_key_response',
      connectionId: CONN_ID,
      generation: promptState.state.generation,
      profileRevision: promptState.state.profileRevision,
      decision: 'trust',
      attemptId: 'attempt-after-trust',
    })
    expect(trusted.state.phase).toBe('ssh_connecting')
    expect(trusted.state.generation).toBe(promptState.state.generation + 1)
    expect(trusted.state.attemptId).toBe('attempt-after-trust')
    expect(effectTypes(trusted.effects)).toContain('start_master')
    const start = trusted.effects.find((e) => e.type === 'start_master')
    expect(start).toMatchObject({ generation: trusted.state.generation, attemptId: 'attempt-after-trust' })

    // Duplicate response with old generation must not spawn another Master.
    const dup = step(trusted.state, {
      type: 'host_key_response',
      connectionId: CONN_ID,
      generation: promptState.state.generation,
      profileRevision: promptState.state.profileRevision,
      decision: 'trust',
      attemptId: 'attempt-dup',
    })
    expect(dup.state).toBe(trusted.state)
    expect(effectTypes(dup.effects)).not.toContain('start_master')
  })

  it('host key cancel disconnects cleanly and host_key_changed never enters confirmation', () => {
    const s = toSshConnecting()
    const hk = step(s, {
      type: 'host_key_required',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      fingerprint: 'SHA256:abcdef',
    }).state
    expect(hk.phase).toBe('host_key_confirmation')
    const cancel = step(hk, {
      type: 'host_key_response',
      connectionId: CONN_ID,
      generation: hk.generation,
      profileRevision: hk.profileRevision,
      decision: 'cancel',
    }).state
    expect(cancel.phase).toBe('disconnecting')
    expect(cancel.desiredState).toBe('disconnected')

    const changed = step(s, {
      type: 'ssh_connect_failed',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
      exitCode: 255,
    })
    expect(changed.state.phase).toBe('error')
    expect(changed.state.lastError?.code).toBe('host_key_changed')
    expect(effectTypes(changed.effects)).not.toContain('host_key_prompt')
  })
})

describe('Askpass prompt gating and secret non-retention (docs/34 §5.4, §7.4)', () => {
  it('accepts prompts only in ssh_connecting, keeps secret out of state, rejects stale/late/duplicate responses', () => {
    const s = toSshConnecting()
    const req = step(s, {
      type: 'auth_prompt_required',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      promptId: 'prompt-1',
      kind: 'password',
    })
    expect(req.state).toBe(s)
    expect(req.state.phase).toBe('ssh_connecting')
    expect(effectTypes(req.effects)).toContain('present_auth_prompt')

    const secretOk = step(s, {
      type: 'auth_prompt_response',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      promptId: 'prompt-1',
      outcome: 'secret_provided',
    })
    expect(secretOk.state).toBe(s)
    expect(JSON.stringify(secretOk)).not.toContain('hunter2')

    // Duplicate / late response when phase has moved on (same generation) is rejected.
    const advanced = step(s, {
      type: 'master_ready',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      masterPid: 4242,
      controlPath: CTRL,
    }).state
    const lateDup = step(advanced, {
      type: 'auth_prompt_response',
      connectionId: CONN_ID,
      generation: advanced.generation,
      profileRevision: advanced.profileRevision,
      promptId: 'prompt-1',
      outcome: 'secret_provided',
    })
    expect(lateDup.state).toBe(advanced)
    expect(effectTypes(lateDup.effects)).toContain('reject_auth_prompt')

    // Old generation response is rejected with stale_generation reason + stale_event_ignored log.
    const staleResp = step(advanced, {
      type: 'auth_prompt_response',
      connectionId: CONN_ID,
      generation: s.generation - 1,
      profileRevision: s.profileRevision,
      promptId: 'prompt-0',
      outcome: 'cancelled',
    })
    expect(staleResp.state).toBe(advanced)
    expect(effectTypes(staleResp.effects)).toContain('reject_auth_prompt')

    // User cancelling prompt produces ssh_auth_cancelled error without auto-retry.
    const cancelAuth = step(s, {
      type: 'auth_prompt_response',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      promptId: 'prompt-1',
      outcome: 'cancelled',
    })
    expect(cancelAuth.state.phase).toBe('error')
    expect(cancelAuth.state.lastError?.code).toBe('ssh_auth_cancelled')
    expect(effectTypes(cancelAuth.effects)).not.toContain('schedule_reconnect')
  })
})

describe('web degradation, identity mismatch and page crash rebuild (docs/34 §5.1.1, §6.5, §11.4)', () => {
  it('web_unreachable with healthy Master enters degraded without restarting Master or looping refresh', () => {
    const s = toWebChecking()
    const degraded = step(s, {
      type: 'web_check_failed',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      outcome: { ok: false, kind: 'connection_refused' },
    })
    expect(degraded.state.phase).toBe('degraded')
    expect(degraded.state.desiredState).toBe('connected')
    expect(degraded.state.lastError?.code).toBe('web_unreachable')
    expect(degraded.state.tunnel).toEqual(s.tunnel)
    expect(degraded.state.listener).toEqual(s.listener)
    expect(degraded.state.generation).toBe(s.generation)
    expect(degraded.state.nextRetryAt).toBeUndefined()
    expect(canOpenChannel(degraded.state, true)).toBe(true)

    const types = effectTypes(degraded.effects)
    expect(types).not.toContain('stop_master')
    expect(types).not.toContain('start_master')
    expect(types).not.toContain('close_listener')
    expect(types).not.toContain('schedule_reconnect')
    expect(types).not.toContain('destroy_web_view')
    expect(types).not.toContain('create_web_view')

    // Master exit event emitted with original generation STILL matches because generation was preserved.
    const masterDies = step(degraded.state, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: s.generation,
      profileRevision: s.profileRevision,
      at: T0,
    })
    expect(masterDies.state.phase).toBe('reconnecting')
  })

  it('ready web_unreachable degrades while keeping current page; web_identity_mismatch never enters ready or loops', () => {
    const ready = toReady()
    const degraded = step(ready, {
      type: 'web_check_failed',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      error: { code: 'web_unreachable' },
    }).state
    expect(degraded.phase).toBe('degraded')
    expect(degraded.webContentsId).toBe(101)

    const webChecking = toWebChecking()
    const mismatch = step(webChecking, {
      type: 'web_check_failed',
      connectionId: CONN_ID,
      generation: webChecking.generation,
      profileRevision: webChecking.profileRevision,
      outcome: { ok: false, kind: 'non_dsh_content', status: 200 },
    })
    expect(mismatch.state.phase).toBe('error')
    expect(mismatch.state.lastError?.code).toBe('web_identity_mismatch')
    expect(effectTypes(mismatch.effects)).not.toContain('create_web_view')
    expect(effectTypes(mismatch.effects)).not.toContain('schedule_reconnect')

    const readyMismatch = step(ready, {
      type: 'web_check_failed',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      error: { code: 'web_identity_mismatch' },
    })
    expect(readyMismatch.state.phase).toBe('error')
    expect(readyMismatch.state.lastError?.code).toBe('web_identity_mismatch')
    expect(effectTypes(readyMismatch.effects)).toContain('destroy_web_view')
  })

  it('web view crash keeps listener, Master and generation, re-probes before rebuilding page', () => {
    const ready = toReady()
    const crashed = step(ready, {
      type: 'web_view_crashed',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      webContentsId: 101,
    })
    expect(crashed.state.phase).toBe('web_checking')
    expect(crashed.state.generation).toBe(ready.generation)
    expect(crashed.state.tunnel).toEqual(ready.tunnel)
    expect(crashed.state.listener).toEqual(ready.listener)
    expect(crashed.state.webContentsId).toBeUndefined()
    expect(crashed.state.lastError?.code).toBe('web_contents_crashed')
    const types = effectTypes(crashed.effects)
    expect(types[0]).toBe('destroy_web_view')
    expect(types).toContain('probe_web')
    expect(types).not.toContain('stop_master')
    expect(types).not.toContain('start_master')
    expect(types).not.toContain('close_listener')

    const rebuilt = step(crashed.state, {
      type: 'web_check_succeeded',
      connectionId: CONN_ID,
      generation: crashed.state.generation,
      profileRevision: crashed.state.profileRevision,
    })
    expect(rebuilt.state.phase).toBe('ready')
    expect(rebuilt.state.lastError).toBeUndefined()
    expect(effectTypes(rebuilt.effects)).toContain('create_web_view')

    // Crash from an older already-replaced view id is ignored and cannot destroy the new view.
    const reattached = step(rebuilt.state, {
      type: 'web_view_attached',
      connectionId: CONN_ID,
      generation: rebuilt.state.generation,
      profileRevision: rebuilt.state.profileRevision,
      webContentsId: 202,
    }).state
    const oldCrash = step(reattached, {
      type: 'web_view_crashed',
      connectionId: CONN_ID,
      generation: reattached.generation,
      profileRevision: reattached.profileRevision,
      webContentsId: 101,
    })
    expect(oldCrash.state).toBe(reattached)
    expect(effectTypes(oldCrash.effects)).not.toContain('destroy_web_view')
  })
})

describe('power resume, network hint and profile updates (docs/34 §5.6, §6.6, §11.3)', () => {
  it('power_resume never keeps old ready and restarts verification on same held listener', () => {
    const ready = toReady()
    const resumed = step(ready, {
      type: 'power_resume',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
      attemptId: 'resume-attempt',
    })
    expect(resumed.state.phase).toBe('ssh_connecting')
    expect(resumed.state.phase).not.toBe('ready')
    expect(resumed.state.generation).toBe(ready.generation + 1)
    expect(resumed.state.attemptId).toBe('resume-attempt')
    expect(resumed.state.retryCount).toBe(0)
    expect(resumed.state.listener).toEqual(ready.listener)
    expect(resumed.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(effectTypes(resumed.effects)).toContain('stop_master')
    expect(effectTypes(resumed.effects)).toContain('start_master')
    expect(effectTypes(resumed.effects)).not.toContain('close_listener')
  })

  it('network_online is only a hint and never fabricates ready or clears errors', () => {
    const ready = toReady()
    const onReady = step(ready, {
      type: 'network_online',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
    })
    expect(onReady.state).toBe(ready)
    expect(onReady.effects).toEqual([])

    const reconnecting = step(ready, {
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: ready.generation,
      profileRevision: ready.profileRevision,
    }).state
    const hinted = step(reconnecting, {
      type: 'network_online',
      connectionId: CONN_ID,
      generation: reconnecting.generation,
      profileRevision: reconnecting.profileRevision,
      attemptId: 'network-hint-attempt',
    })
    expect(hinted.state.phase).toBe('ssh_connecting')
    expect(hinted.state.localOrigin).toBe(LOCAL_ORIGIN)
    expect(effectTypes(hinted.effects)).toContain('start_master')
  })

  it('profile_updated local port P1 -> P2 tears down old resources before releasing P1 and binding P2', () => {
    const ready = toReady()
    const newOrigin = 'http://127.0.0.1:42567'
    const updated = step(ready, {
      type: 'profile_updated',
      connectionId: CONN_ID,
      profileRevision: 2,
      localOrigin: newOrigin,
      desiredState: 'connected',
      attemptId: 'attempt-p2',
    })
    expect(updated.state.profileRevision).toBe(2)
    expect(updated.state.localOrigin).toBe(newOrigin)
    expect(updated.state.phase).toBe('listener_starting')
    expect(updated.state.listener).toBeUndefined()

    const types = effectTypes(updated.effects)
    expect(types.indexOf('stop_master')).toBeLessThan(types.indexOf('close_listener'))
    expect(types.indexOf('close_listener')).toBeLessThan(types.indexOf('bind_listener'))
    expect(types.indexOf('destroy_web_view')).toBeLessThan(types.indexOf('close_listener'))

    const closeL = updated.effects.find((e) => e.type === 'close_listener')
    expect(closeL).toMatchObject({ localOrigin: LOCAL_ORIGIN, generation: updated.state.generation, previousGeneration: ready.generation })
    const bindL = updated.effects.find((e) => e.type === 'bind_listener')
    expect(bindL).toMatchObject({ port: 42567, localOrigin: newOrigin, generation: updated.state.generation })

    // Async listener_closed completion from closing old port arrives at new generation while listener_starting:
    // must be ignored and NOT knock the new connection back to disconnected.
    const lateOldClose = step(updated.state, {
      type: 'listener_closed',
      connectionId: CONN_ID,
      generation: closeL?.generation ?? updated.state.generation,
      profileRevision: updated.state.profileRevision,
    })
    expect(lateOldClose.state).toBe(updated.state)

    // Stale profile_updated with old revision is ignored.
    const stale = step(updated.state, {
      type: 'profile_updated',
      connectionId: CONN_ID,
      profileRevision: 1,
      localOrigin: LOCAL_ORIGIN,
    })
    expect(stale.state).toBe(updated.state)
  })
})

describe('randomized serial transition invariants', () => {
  it('never violates RuntimeConnection DTO or silently changes localOrigin across 400 mixed events', () => {
    let seed = 0x5eed1234
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }

    let state = initial()
    const attemptIds = ['a1', 'a2', 'a3']
    for (let i = 0; i < 400; i += 1) {
      const pick = Math.floor(nextRand() * 22)
      const genOffset = nextRand() < 0.8 ? 0 : -1
      const generation = Math.max(0, state.generation + genOffset)
      const profileRevision = state.profileRevision
      const attemptId = attemptIds[Math.floor(nextRand() * attemptIds.length)] ?? 'a1'
      const at = T0

      let event: ConnectionMachineEvent
      switch (pick) {
        case 0:
          event = { type: 'connect', connectionId: CONN_ID, attemptId, profileRevision, localOrigin: state.localOrigin }
          break
        case 1:
          event = { type: 'disconnect', connectionId: CONN_ID }
          break
        case 2:
          event = { type: 'validation_succeeded', connectionId: CONN_ID, generation, profileRevision }
          break
        case 3:
          event = { type: 'listener_bound', connectionId: CONN_ID, generation, profileRevision, localOrigin: state.localOrigin }
          break
        case 4:
          event = { type: 'listener_bind_failed', connectionId: CONN_ID, generation, profileRevision }
          break
        case 5:
          event = { type: 'master_ready', connectionId: CONN_ID, generation, profileRevision, masterPid: 1234, controlPath: CTRL }
          break
        case 6:
          event = { type: 'ssh_connect_failed', connectionId: CONN_ID, generation, profileRevision, stderr: 'Connection timed out' }
          break
        case 7:
          event = { type: 'host_key_required', connectionId: CONN_ID, generation, profileRevision }
          break
        case 8:
          event = { type: 'host_key_response', connectionId: CONN_ID, generation, profileRevision, decision: nextRand() < 0.5 ? 'trust' : 'cancel', attemptId }
          break
        case 9:
          event = { type: 'web_check_succeeded', connectionId: CONN_ID, generation, profileRevision }
          break
        case 10:
          event = { type: 'web_check_failed', connectionId: CONN_ID, generation, profileRevision, error: { code: nextRand() < 0.7 ? 'web_unreachable' : 'web_identity_mismatch' } }
          break
        case 11:
          event = { type: 'master_exited', connectionId: CONN_ID, generation, profileRevision, signal: 'SIGKILL', at }
          break
        case 12:
          event = { type: 'reconnect_timer_fired', connectionId: CONN_ID, generation, profileRevision, attemptId, at }
          break
        case 13:
          event = { type: 'power_resume', connectionId: CONN_ID, generation, profileRevision, attemptId }
          break
        case 14:
          event = { type: 'web_view_crashed', connectionId: CONN_ID, generation, profileRevision }
          break
        case 15:
          event = { type: 'cleanup_completed', connectionId: CONN_ID, generation, profileRevision }
          break
        case 16:
          event = { type: 'retry_now', connectionId: CONN_ID, attemptId }
          break
        case 17:
          event = { type: 'listener_lost', connectionId: CONN_ID, generation, profileRevision }
          break
        case 18:
          event = { type: 'network_online', connectionId: CONN_ID, generation, profileRevision, attemptId }
          break
        case 19:
          event = { type: 'profile_updated', connectionId: CONN_ID, profileRevision: profileRevision + 1, localOrigin: nextRand() < 0.5 ? state.localOrigin : 'http://127.0.0.1:44009', attemptId }
          break
        case 20:
          event = { type: 'auth_prompt_required', connectionId: CONN_ID, generation, profileRevision, promptId: 'p1' }
          break
        default:
          event = { type: 'cancel', connectionId: CONN_ID }
          break
      }

      const prevLocalOrigin = state.localOrigin
      const next = reduceConnection(state, event)
      expect(isRuntimeConnectionSafe(next.state)).toBe(true)
      expect(next.state.connectionId).toBe(CONN_ID)
      if (event.type !== 'connect' && event.type !== 'profile_updated') {
        expect(next.state.localOrigin).toBe(prevLocalOrigin)
      }
      state = next.state
    }
  })
})

describe('connection-service effect-loop integration contract (depth-first effect execution)', () => {
  it('drives connect -> ready -> disconnect -> disconnected -> connect -> ready via service-style effect callbacks', () => {
    let current = initial()
    let masterStarts = 0
    let nextViewId = 200
    const timers: Array<() => void> = []

    const run = (event: ConnectionMachineEvent): void => {
      const t = reduceConnection(current, event)
      current = t.state
      parseRuntimeConnection(current)
      for (const effect of t.effects) exec(effect)
    }

    const exec = (effect: ConnectionEffect): void => {
      const base = {
        connectionId: effect.connectionId,
        generation: effect.generation,
        profileRevision: current.profileRevision,
      }
      switch (effect.type) {
        case 'validate_profile':
          run({ type: 'validation_succeeded', ...base })
          break
        case 'bind_listener':
          run({ type: 'listener_bound', ...base, owner: 'electron-main', localOrigin: effect.localOrigin })
          break
        case 'start_master':
          masterStarts += 1
          run({
            type: 'master_ready',
            ...base,
            attemptId: effect.attemptId,
            masterPid: 4242,
            controlPath: CTRL,
            startedAt: T0,
          })
          break
        case 'probe_web':
          run({ type: 'probe_succeeded', ...base })
          break
        case 'create_web_view': {
          nextViewId += 1
          run({ type: 'web_view_attached', ...base, webContentsId: nextViewId })
          break
        }
        case 'close_listener':
          run({ type: 'listener_closed', ...base })
          break
        case 'schedule_reconnect':
          timers.push(() => run({ type: 'reconnect_timer_fired', ...base, attemptId: 'timer-attempt' }))
          break
        default:
          break
      }
    }

    run(connectEvent(current))
    expect(current.phase).toBe('ready')
    expect(current.webContentsId).toBe(201)
    expect(masterStarts).toBe(1)

    run({ type: 'disconnect', connectionId: CONN_ID })
    expect(current.phase).toBe('disconnected')
    expect(current.desiredState).toBe('disconnected')
    expect(current.listener).toBeUndefined()

    run(connectEvent(current, 'second-cycle'))
    expect(current.phase).toBe('ready')
    expect(current.localOrigin).toBe(LOCAL_ORIGIN)
    expect(current.webContentsId).toBe(202)

    // Simulate Master loss -> auto reconnect timer -> ready again without releasing fixed listener.
    run({
      type: 'master_exited',
      connectionId: CONN_ID,
      generation: current.generation,
      profileRevision: current.profileRevision,
      signal: 'SIGKILL',
    })
    expect(current.phase).toBe('reconnecting')
    expect(current.listener).toBeDefined()
    expect(timers).toHaveLength(1)
    timers[0]?.()
    expect(current.phase).toBe('ready')
    expect(current.localOrigin).toBe(LOCAL_ORIGIN)
  })
})

function isRuntimeConnectionSafe(value: unknown): boolean {
  try {
    parseRuntimeConnection(value)
    return true
  } catch {
    return false
  }
}

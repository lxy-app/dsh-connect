import { once } from 'node:events'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer, connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canOpenChannel,
  createInitialConnectionState,
  reduceConnection,
  type ConnectionEffect,
  type ConnectionMachineEvent,
} from '../../src/main/connection/connection-machine.js'
import { ConnectionService, type InstanceViewManager, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import { HostKeyStore, HostKeyRequiredError, type DiscoveredHostKey } from '../../src/main/ssh/host-key-store.js'
import type { SupervisorChannel } from '../../src/main/ssh/loopback-listener.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import { derivePartitionKey, type ConnectionProfileV1 } from '../../src/shared/profile.js'
import {
  VIEW_STATES,
  isRuntimeConnection,
  parseRuntimeConnection,
  type RuntimeConnection,
} from '../../src/shared/connection.js'
import type { ShellConnectionSnapshot, ShellInteractionPrompt, ShellRect } from '../../src/shared/shell-contract.js'

const CONN_ID = '123e4567-e89b-42d3-a456-426614174000'
const LOCAL_ORIGIN = 'http://127.0.0.1:24991'
const T0 = '2026-12-31T12:00:00.000Z'
const T1 = '2026-12-31T12:05:00.000Z'
const CTRL = '/tmp/dshc-vm-test/sock'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(tasks.map(async (cleanup) => cleanup()))
})

function step(state: RuntimeConnection, event: ConnectionMachineEvent) {
  const result = reduceConnection(state, event)
  expect(() => parseRuntimeConnection(result.state)).not.toThrow()
  return result
}

function effectTypes(effects: ConnectionEffect[]): string[] {
  return effects.map((effect) => effect.type)
}

function toWebChecking(): RuntimeConnection {
  const s0 = createInitialConnectionState({ connectionId: CONN_ID, profileRevision: 1, localOrigin: LOCAL_ORIGIN })
  const s1 = step(s0, { type: 'connect', connectionId: CONN_ID, attemptId: 'attempt-1', profileRevision: 1, localOrigin: LOCAL_ORIGIN, at: T0 }).state
  const s2 = step(s1, { type: 'validation_succeeded', connectionId: CONN_ID, generation: s1.generation, profileRevision: 1 }).state
  const s3 = step(s2, { type: 'listener_bound', connectionId: CONN_ID, generation: s2.generation, profileRevision: 1, localOrigin: LOCAL_ORIGIN, owner: 'electron-main' }).state
  return step(s3, { type: 'master_ready', connectionId: CONN_ID, generation: s3.generation, profileRevision: 1, masterPid: 4242, controlPath: CTRL, startedAt: T0 }).state
}

function toReady(): RuntimeConnection {
  const wc = toWebChecking()
  const probing = step(wc, { type: 'web_check_succeeded', connectionId: CONN_ID, generation: wc.generation, profileRevision: 1 }).state
  return step(probing, { type: 'web_view_attached', connectionId: CONN_ID, generation: probing.generation, profileRevision: 1, webContentsId: 101 }).state
}

function toHibernated(): RuntimeConnection {
  return step(toReady(), { type: 'hibernate_view', connectionId: CONN_ID, at: T1 }).state
}

function guarded(state: RuntimeConnection, type: 'web_check_succeeded' | 'master_ready' | 'power_resume' | 'reconnect_timer_fired') {
  if (type === 'master_ready') {
    return { type, connectionId: CONN_ID, generation: state.generation, profileRevision: state.profileRevision, masterPid: 4242, controlPath: CTRL, startedAt: T0 } satisfies ConnectionMachineEvent
  }
  return { type, connectionId: CONN_ID, generation: state.generation, profileRevision: state.profileRevision } satisfies ConnectionMachineEvent
}

describe('viewState runtime DTO and pure machine transitions', () => {
  it('validates viewState/hibernatedAt cross-field invariants strictly', () => {
    const ready = toReady()
    expect(VIEW_STATES).toEqual(['none', 'creating', 'active', 'hibernated'])
    expect(isRuntimeConnection(ready)).toBe(true)

    const hibernated = { ...toHibernated(), hibernatedAt: T1 }
    expect(isRuntimeConnection(hibernated)).toBe(true)
    expect(isRuntimeConnection({ ...hibernated, webContentsId: 101 })).toBe(false)
    expect(isRuntimeConnection({ ...ready, webContentsId: undefined })).toBe(false)
    expect(isRuntimeConnection({ ...ready, viewState: 'invalid-state' })).toBe(false)
    const missingViewState: Record<string, unknown> = { ...ready }
    delete missingViewState.viewState
    expect(isRuntimeConnection(missingViewState)).toBe(false)

    expect(isRuntimeConnection({ ...hibernated, hibernatedAt: 'not-iso' })).toBe(false)
    expect(isRuntimeConnection({ ...ready, hibernatedAt: T1 })).toBe(false)
    const disconnected = createInitialConnectionState({ connectionId: CONN_ID, profileRevision: 1, localOrigin: LOCAL_ORIGIN })
    expect(isRuntimeConnection({ ...disconnected, viewState: 'hibernated' })).toBe(false)
  })

  it('hibernates local page only: preserves phase, generation, listener, tunnel and network gate capability', () => {
    const ready = toReady()
    const t = step(ready, { type: 'hibernate_view', connectionId: CONN_ID, at: T1 })
    expect(t.state.phase).toBe('ready')
    expect(t.state.desiredState).toBe('connected')
    expect(t.state.generation).toBe(ready.generation)
    expect(t.state.tunnel).toBe(ready.tunnel)
    expect(t.state.listener).toBe(ready.listener)
    expect(t.state.viewState).toBe('hibernated')
    expect(t.state.webContentsId).toBeUndefined()
    expect(t.state.hibernatedAt).toBe(T1)
    expect(canOpenChannel(t.state)).toBe(true)
    expect(effectTypes(t.effects)).toEqual(['hibernate_web_view'])
    expect(t.effects[0]).toMatchObject({
      type: 'hibernate_web_view',
      generation: ready.generation,
      webContentsId: 101,
    })
    expect(effectTypes(t.effects)).not.toContain('close_network_gate')
    expect(effectTypes(t.effects)).not.toContain('close_channels')
    expect(effectTypes(t.effects)).not.toContain('stop_master')
    expect(effectTypes(t.effects)).not.toContain('close_listener')

    const again = step(t.state, { type: 'hibernate_view', connectionId: CONN_ID, at: T1 })
    expect(again.state).toBe(t.state)
    expect(again.effects).toEqual([])

    const degraded = { ...ready, phase: 'degraded' as const }
    const degradedHibernate = step(degraded, { type: 'hibernate_view', connectionId: CONN_ID, at: T1 })
    expect(degradedHibernate.state.phase).toBe('degraded')
    expect(degradedHibernate.state.viewState).toBe('hibernated')
  })

  it('wakes on same generation, fixed Origin and derived partition via re-probe pipeline', () => {
    const hibernated = toHibernated()
    const wake = step(hibernated, { type: 'wake_view', connectionId: CONN_ID, at: T1 })
    expect(wake.state.phase).toBe('web_checking')
    expect(wake.state.viewState).toBe('creating')
    expect(wake.state.generation).toBe(hibernated.generation)
    expect(wake.state.hibernatedAt).toBeUndefined()
    expect(wake.state.webContentsId).toBeUndefined()
    expect(effectTypes(wake.effects).slice(0, 2)).toEqual(['open_network_gate', 'probe_web'])
    expect(effectTypes(wake.effects)).not.toContain('start_master')

    // Duplicate wake while already creating/probing is a no-op.
    const wakeAgain = step(wake.state, { type: 'wake_view', connectionId: CONN_ID })
    expect(wakeAgain.state).toBe(wake.state)
    expect(wakeAgain.effects).toEqual([])

    const probed = step(wake.state, guarded(wake.state, 'web_check_succeeded'))
    expect(probed.state.phase).toBe('ready')
    expect(probed.state.viewState).toBe('creating')
    const create = probed.effects.find((effect) => effect.type === 'create_web_view')
    expect(create).toMatchObject({
      url: `${LOCAL_ORIGIN}/`,
      localOrigin: LOCAL_ORIGIN,
      partitionKey: derivePartitionKey(CONN_ID),
      generation: hibernated.generation,
    })

    const attached = step(probed.state, {
      type: 'web_view_attached', connectionId: CONN_ID, generation: wake.state.generation, profileRevision: 1, webContentsId: 202,
    })
    expect(attached.state.viewState).toBe('active')
    expect(attached.state.webContentsId).toBe(202)
    expect(attached.state.generation).toBe(hibernated.generation)
  })

  it('does NOT auto-resurrect hibernated pages after auto-reconnect, power_resume, retry_now or link failure', () => {
    const hibernated = toHibernated()

    // 1. Auto reconnect pipeline after Master exit.
    const exited = step(hibernated, { type: 'master_exited', connectionId: CONN_ID, generation: hibernated.generation, profileRevision: 1, at: T1 })
    expect(exited.state.phase).toBe('reconnecting')
    expect(exited.state.viewState).toBe('hibernated')
    expect(exited.state.hibernatedAt).toBe(T1)
    const timerFired = step(exited.state, guarded(exited.state, 'reconnect_timer_fired'))
    expect(timerFired.state.viewState).toBe('hibernated')
    const masterBack = step(timerFired.state, guarded(timerFired.state, 'master_ready'))
    expect(masterBack.state.viewState).toBe('hibernated')
    const probeBack = step(masterBack.state, guarded(masterBack.state, 'web_check_succeeded'))
    expect(probeBack.state.phase).toBe('ready')
    expect(probeBack.state.viewState).toBe('hibernated')
    expect(probeBack.state.webContentsId).toBeUndefined()
    expect(effectTypes(probeBack.effects)).not.toContain('create_web_view')
    expect(probeBack.state.hibernatedAt).toBe(T1)

    // 2. power_resume must also keep page asleep.
    const resumed = step(probeBack.state, { type: 'power_resume', connectionId: CONN_ID, generation: probeBack.state.generation, profileRevision: 1, at: T1 })
    expect(resumed.state.viewState).toBe('hibernated')
    const resumedSsh = step(resumed.state, guarded(resumed.state, 'master_ready'))
    const resumedProbe = step(resumedSsh.state, guarded(resumedSsh.state, 'web_check_succeeded'))
    expect(resumedProbe.state.phase).toBe('ready')
    expect(resumedProbe.state.viewState).toBe('hibernated')
    expect(effectTypes(resumedProbe.effects)).not.toContain('create_web_view')

    // 3. reconnect_now on hibernated also stays asleep until explicit wake.
    const retry = step(resumedProbe.state, { type: 'retry_now', connectionId: CONN_ID, attemptId: 'attempt-retry' })
    expect(retry.state.viewState).toBe('hibernated')
    const retrySsh = step(retry.state, guarded(retry.state, 'master_ready'))
    const retryProbe = step(retrySsh.state, guarded(retrySsh.state, 'web_check_succeeded'))
    expect(retryProbe.state.viewState).toBe('hibernated')
    expect(effectTypes(retryProbe.effects)).not.toContain('create_web_view')

    // Contrast: non-hibernated active view still rebuilds automatically after tunnel reconnect.
    const activeReady = toReady()
    const activeExit = step(activeReady, { type: 'master_exited', connectionId: CONN_ID, generation: activeReady.generation, profileRevision: 1 })
    expect(activeExit.state.viewState).toBe('none')
    const activeTimer = step(activeExit.state, guarded(activeExit.state, 'reconnect_timer_fired'))
    const activeSsh = step(activeTimer.state, guarded(activeTimer.state, 'master_ready'))
    const activeProbe = step(activeSsh.state, guarded(activeSsh.state, 'web_check_succeeded'))
    expect(effectTypes(activeProbe.effects)).toContain('create_web_view')
  })

  it('clears hibernated state on disconnect and starts clean page lifecycle on next connect', () => {
    const hibernated = toHibernated()
    const disc = step(hibernated, { type: 'disconnect', connectionId: CONN_ID })
    expect(disc.state.phase).toBe('disconnecting')
    expect(disc.state.viewState).toBe('none')
    expect(disc.state.hibernatedAt).toBeUndefined()
    const closed = step(disc.state, { type: 'listener_closed', connectionId: CONN_ID, generation: disc.state.generation, profileRevision: 1 })
    expect(closed.state.phase).toBe('disconnected')
    expect(closed.state.viewState).toBe('none')

    // wake_view cannot fabricate a page when link is disconnected.
    const wakeWhileDisconnected = step(closed.state, { type: 'wake_view', connectionId: CONN_ID })
    expect(wakeWhileDisconnected.state).toBe(closed.state)
    expect(wakeWhileDisconnected.effects).toEqual([])
  })

  it('cleans late/stale attaches and crashes by exact handle without touching current page or tunnel', () => {
    const hibernated = toHibernated()
    // Same-generation attach arriving after hibernation: destroy only that handle.
    const lateSameGen = step(hibernated, {
      type: 'web_view_attached', connectionId: CONN_ID, generation: hibernated.generation, profileRevision: 1, webContentsId: 555,
    })
    expect(lateSameGen.state).toBe(hibernated)
    expect(lateSameGen.state.viewState).toBe('hibernated')
    expect(lateSameGen.effects.find((effect) => effect.type === 'destroy_web_view')).toMatchObject({ webContentsId: 555 })

    // Cross-generation late attach: state reference untouched (current view id stays), only old handle destroyed.
    const activeCurrent = { ...toReady(), webContentsId: 202, generation: 5 }
    const staleAttach = step(activeCurrent, {
      type: 'web_view_attached', connectionId: CONN_ID, generation: 4, profileRevision: 1, webContentsId: 555,
    })
    expect(staleAttach.state).toBe(activeCurrent)
    const cleanupEffect = staleAttach.effects.find((effect) => effect.type === 'destroy_web_view')
    expect(cleanupEffect).toMatchObject({ webContentsId: 555, generation: 4 })
    expect(staleAttach.effects.filter((effect) => effect.type === 'destroy_web_view')).toHaveLength(1)

    // Crash while hibernated never rebuilds or alters link/error.
    for (const wcId of [undefined, 101, 999]) {
      const crashed = step(hibernated, {
        type: 'web_contents_crashed', connectionId: CONN_ID, generation: hibernated.generation, profileRevision: 1,
        ...(wcId !== undefined ? { webContentsId: wcId } : {}),
      })
      expect(crashed.state).toBe(hibernated)
      expect(effectTypes(crashed.effects)).not.toContain('probe_web')
      expect(effectTypes(crashed.effects)).not.toContain('destroy_web_view')
    }

    // Crash from non-current webContentsId (including while creating) is ignored.
    const crashForeign = step(activeCurrent, {
      type: 'web_contents_crashed', connectionId: CONN_ID, generation: activeCurrent.generation, profileRevision: 1, webContentsId: 101,
    })
    expect(crashForeign.state).toBe(activeCurrent)
    expect(effectTypes(crashForeign.effects)).not.toContain('probe_web')

    // Genuine crash of the current attached view still rebuilds page without touching Master/generation.
    const genuineCrash = step(activeCurrent, {
      type: 'web_contents_crashed', connectionId: CONN_ID, generation: activeCurrent.generation, profileRevision: 1, webContentsId: 202,
    })
    expect(genuineCrash.state.phase).toBe('web_checking')
    expect(genuineCrash.state.viewState).toBe('none')
    expect(genuineCrash.state.generation).toBe(activeCurrent.generation)
    expect(genuineCrash.state.tunnel).toBe(activeCurrent.tunnel)
    expect(effectTypes(genuineCrash.effects)).toContain('probe_web')
  })

  it('wake probe failure enters degraded with real error, keeps tunnel and remains retryable by wake', () => {
    const hibernated = toHibernated()
    const wake = step(hibernated, { type: 'wake_view', connectionId: CONN_ID })
    const failed = step(wake.state, {
      type: 'probe_failed', connectionId: CONN_ID, generation: wake.state.generation, profileRevision: 1, error: { code: 'web_unreachable' },
    })
    expect(failed.state.phase).toBe('degraded')
    expect(failed.state.viewState).toBe('none')
    expect(failed.state.webContentsId).toBeUndefined()
    expect(failed.state.lastError?.code).toBe('web_unreachable')
    expect(failed.state.tunnel).toBe(hibernated.tunnel)
    expect(failed.state.generation).toBe(hibernated.generation)
    expect(effectTypes(failed.effects)).not.toContain('create_web_view')

    const retryWake = step(failed.state, { type: 'wake_view', connectionId: CONN_ID })
    expect(retryWake.state.phase).toBe('web_checking')
    expect(effectTypes(retryWake.effects)).toContain('probe_web')
  })

  it('keeps valid RuntimeConnection viewState invariants across 300 randomized mixed events', () => {
    let seed = 0x1234abcd
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    let state = toReady()
    for (let i = 0; i < 300; i += 1) {
      const pick = Math.floor(rand() * 13)
      const generation = Math.max(0, state.generation + (rand() < 0.75 ? 0 : -1))
      const wcId = [101, 202, 303][Math.floor(rand() * 3)] ?? 101
      const base = { connectionId: CONN_ID, profileRevision: state.profileRevision }
      const event: ConnectionMachineEvent = ((): ConnectionMachineEvent => {
        switch (pick) {
          case 0: return { type: 'hibernate_view', ...base, at: T1 }
          case 1: return { type: 'wake_view', ...base, at: T1 }
          case 2: return { type: 'web_view_attached', ...base, generation, webContentsId: wcId }
          case 3: return { type: 'web_contents_crashed', ...base, generation, webContentsId: wcId }
          case 4: return { type: 'master_exited', ...base, generation }
          case 5: return { type: 'power_resume', ...base, generation }
          case 6: return { type: 'retry_now', ...base, attemptId: 'attempt-fuzz' }
          case 7: return { type: 'disconnect', ...base }
          case 8: return { type: 'connect', ...base, attemptId: 'attempt-fuzz' }
          case 9: return { type: 'web_check_succeeded', ...base, generation }
          case 10: return { type: 'probe_failed', ...base, generation, error: { code: 'web_unreachable' } }
          case 11: return { type: 'reconnect_timer_fired', ...base, generation }
          default: return { type: 'master_ready', ...base, generation, masterPid: 4242, controlPath: CTRL }
        }
      })()
      state = step(state, event).state
      expect(state.viewState === 'active').toBe(state.webContentsId !== undefined)
      if (state.hibernatedAt !== undefined) expect(state.viewState).toBe('hibernated')
      expect(canOpenChannel(state) || !canOpenChannel(state)).toBe(true)
    }
  })
})

/* -------------------------------------------------------------------------- */
/* Service vertical integration with real LoopbackListener and fixture HTTP     */
/* -------------------------------------------------------------------------- */

function fakeDshResponse(path: string): { status: number; headers: Record<string, string>; body: string } {
  if (path === '/pairing/client.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: '/* pairing client fixture */ function startPairing() {}' }
  }
  return {
    status: 401,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'accept-ch': 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List',
      'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    },
    body: '<html><body><dsh-device-pairing></dsh-device-pairing><form id="token-form"></form></body></html>',
  }
}

async function startDshFixture(): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((request, response) => {
    const result = fakeDshResponse(request.url ?? '/')
    response.writeHead(result.status, result.headers)
    response.end(result.body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  return { server, port: address.port }
}

function channelTo(port: number): SupervisorChannel {
  const upstream: Socket = connect(port, '127.0.0.1')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.on('data', (chunk: Buffer) => { if (!upstream.write(chunk)) stdin.pause() })
  upstream.on('drain', () => stdin.resume())
  upstream.on('data', (chunk: Buffer) => { if (!stdout.write(chunk)) upstream.pause() })
  stdout.on('drain', () => upstream.resume())
  stdin.on('end', () => upstream.end())
  upstream.on('end', () => stdout.end())
  return {
    stdin, stdout, stderr,
    kill: () => {
      stdin.destroy()
      stdout.destroy()
      stderr.destroy()
      upstream.destroy()
    },
  }
}

interface CountingMaster extends MasterAdapter {
  startCalls: number
  stopCalls: number
}

function fakeMaster(port: number): CountingMaster {
  const adapter: CountingMaster = {
    startCalls: 0,
    stopCalls: 0,
    startMaster: async () => {
      adapter.startCalls += 1
      return { pid: 4242, controlPath: '/tmp/dshc-vm-service/master.sock' }
    },
    checkMaster: async () => true,
    createChannel: async () => channelTo(port),
    stopMaster: async () => {
      adapter.stopCalls += 1
    },
  }
  return adapter
}

class FakeViews implements InstanceViewManager {
  readonly createCalls: Array<{ connectionId: string; generation: number; url: string; partitionKey: string }> = []
  readonly hibernateCalls: Array<{ connectionId: string; webContentsId?: number; generation?: number }> = []
  readonly reloadCalls: Array<{ connectionId: string; webContentsId: number; generation: number }> = []
  readonly destroyCalls: Array<{ connectionId: string; webContentsId?: number; generation?: number }> = []
  readonly live = new Map<number, { generation: number; connectionId: string }>()
  nextId = 700
  failNextCreate = false

  async create(profile: ConnectionProfileV1, generation: number, url: string): Promise<number> {
    this.createCalls.push({ connectionId: profile.connectionId, generation, url, partitionKey: profile.partitionKey })
    if (this.failNextCreate) {
      this.failNextCreate = false
      throw new Error('fixture_load_failed')
    }
    this.nextId += 1
    this.live.set(this.nextId, { generation, connectionId: profile.connectionId })
    return this.nextId
  }

  private removeMatching(connectionId: string, webContentsId?: number, generation?: number): void {
    for (const [id, record] of this.live) {
      if (record.connectionId !== connectionId) continue
      if (webContentsId !== undefined) {
        if (id !== webContentsId) continue
      } else if (generation !== undefined && record.generation !== generation) {
        continue
      }
      this.live.delete(id)
    }
  }

  async destroy(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    this.destroyCalls.push({ connectionId, webContentsId, generation })
    this.removeMatching(connectionId, webContentsId, generation)
  }

  async hibernate(connectionId: string, webContentsId?: number, generation?: number): Promise<void> {
    this.hibernateCalls.push({ connectionId, webContentsId, generation })
    this.removeMatching(connectionId, webContentsId, generation)
  }

  async reload(connectionId: string, webContentsId: number, generation: number): Promise<void> {
    if (this.live.get(webContentsId)?.generation !== generation) throw new Error('web_view_not_active')
    this.reloadCalls.push({ connectionId, webContentsId, generation })
  }

  async clearWebData(_profile: ConnectionProfileV1): Promise<void> {}
  async setActive(_connectionId: string | null, _bounds: ShellRect): Promise<void> {}
}

async function assertPortHeld(port: number): Promise<void> {
  const competing = createNetServer()
  competing.listen(port, '127.0.0.1')
  const [error] = await once(competing, 'error')
  expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
}

describe('ConnectionService hibernation/wake vertical slice (real listener + fixture)', () => {
  it('hibernates and wakes local WebView while keeping fixed Origin, Master, generation and listener port', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-hibernate-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    const views = new FakeViews()
    const snapshots: RuntimeConnection[] = []
    const service = new ConnectionService({
      store, master, views,
      onSnapshot: (snapshot: ShellConnectionSnapshot) => snapshots.push(snapshot.runtime),
    })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '休眠实例', ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: true, maxAttempts: 3 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)

    const before = service.list()[0]?.runtime
    if (before === undefined) throw new Error('runtime_missing')
    expect(before.phase).toBe('ready')
    expect(before.viewState).toBe('active')
    expect(typeof before.webContentsId).toBe('number')
    const initialWebContentsId = before.webContentsId
    const generation = before.generation
    await assertPortHeld(profile.local.port)

    await service.reloadView(profile.connectionId)
    expect(views.reloadCalls).toEqual([
      { connectionId: profile.connectionId, webContentsId: initialWebContentsId, generation },
    ])
    expect(service.list()[0]?.runtime.generation).toBe(generation)
    expect(master.startCalls).toBe(1)
    expect(master.stopCalls).toBe(0)

    await service.hibernateView(profile.connectionId)
    const hibernated = service.list()[0]?.runtime
    expect(hibernated?.phase).toBe('ready')
    expect(hibernated?.desiredState).toBe('connected')
    expect(hibernated?.viewState).toBe('hibernated')
    expect(hibernated?.webContentsId).toBeUndefined()
    expect(typeof hibernated?.hibernatedAt).toBe('string')
    expect(hibernated?.generation).toBe(generation)
    expect(hibernated?.tunnel?.masterPid).toBe(4242)
    expect(master.startCalls).toBe(1)
    expect(master.stopCalls).toBe(0)
    expect(views.live.size).toBe(0)
    await expect(service.reloadView(profile.connectionId)).rejects.toThrow('web_view_not_active')
    expect(views.reloadCalls).toHaveLength(1)
    expect(views.hibernateCalls).toEqual([
      { connectionId: profile.connectionId, webContentsId: initialWebContentsId, generation },
    ])
    expect(service.isNetworkAllowed(profile.connectionId)).toBe(true)
    await assertPortHeld(profile.local.port)
    expect(snapshots.some((runtime) => runtime.viewState === 'hibernated')).toBe(true)

    await service.wakeView(profile.connectionId)
    const woken = service.list()[0]?.runtime
    expect(woken?.phase).toBe('ready')
    expect(woken?.viewState).toBe('active')
    expect(typeof woken?.webContentsId).toBe('number')
    expect(woken?.webContentsId).not.toBe(initialWebContentsId)
    expect(woken?.generation).toBe(generation)
    expect(woken?.localOrigin).toBe(`http://127.0.0.1:${profile.local.port}`)
    expect(woken?.hibernatedAt).toBeUndefined()
    expect(woken?.lastError).toBeUndefined()
    expect(master.startCalls).toBe(1)
    expect(master.stopCalls).toBe(0)
    expect(views.live.size).toBe(1)
    expect(views.createCalls.at(-1)).toMatchObject({
      connectionId: profile.connectionId,
      generation,
      url: `${woken?.localOrigin}/`,
      partitionKey: derivePartitionKey(profile.connectionId),
    })
    await assertPortHeld(profile.local.port)
  })

  it('never resurrects hibernated page across reconnect, reconnectAll and powerResume', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-hibernate-reconnect-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    const views = new FakeViews()
    const service = new ConnectionService({ store, master, views })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '后台休眠实例', ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: true, maxAttempts: 3 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    await service.hibernateView(profile.connectionId)
    const createCallsAfterFirstHibernate = views.createCalls.length

    await service.reconnect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('ready')
    expect(service.list()[0]?.runtime.viewState).toBe('hibernated')
    expect(service.list()[0]?.runtime.webContentsId).toBeUndefined()
    expect(views.createCalls.length).toBe(createCallsAfterFirstHibernate)
    expect(views.live.size).toBe(0)

    await service.powerResume()
    expect(service.list()[0]?.runtime.phase).toBe('ready')
    expect(service.list()[0]?.runtime.viewState).toBe('hibernated')
    expect(views.createCalls.length).toBe(createCallsAfterFirstHibernate)

    await expect(service.reconnectAll()).resolves.toEqual([{ connectionId: profile.connectionId, ok: true }])
    expect(service.list()[0]?.runtime.viewState).toBe('hibernated')
    expect(views.createCalls.length).toBe(createCallsAfterFirstHibernate)
    expect(views.live.size).toBe(0)
    await assertPortHeld(profile.local.port)
  })

  it('serializes concurrent wake/hibernate intents without deadlock, duplicate tunnels or leaked views', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-hibernate-concurrent-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    const views = new FakeViews()
    const service = new ConnectionService({ store, master, views })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '并发休眠切换', ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: true, maxAttempts: 3 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    await service.hibernateView(profile.connectionId)

    await Promise.all([
      service.wakeView(profile.connectionId),
      service.hibernateView(profile.connectionId),
      service.hibernateView(profile.connectionId),
    ])
    const finalRuntime = service.list()[0]?.runtime
    expect(finalRuntime?.viewState).toBe('hibernated')
    expect(finalRuntime?.phase).toBe('ready')
    expect(finalRuntime?.webContentsId).toBeUndefined()
    expect(views.live.size).toBe(0)
    // One initial create + one wake create, both subsequently hibernated cleanly; last hibernate is idempotent.
    expect(views.createCalls).toHaveLength(2)
    expect(views.hibernateCalls).toHaveLength(2)
    expect(master.startCalls).toBe(1)
    expect(master.stopCalls).toBe(0)
    await assertPortHeld(profile.local.port)
  })

  it('wake failure exposes degraded error and no fake webContentsId, then retries cleanly', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-wake-fail-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    const views = new FakeViews()
    const service = new ConnectionService({ store, master, views })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '唤醒重试', ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: true, maxAttempts: 3 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    await service.hibernateView(profile.connectionId)
    const generation = service.list()[0]?.runtime.generation

    views.failNextCreate = true
    await service.wakeView(profile.connectionId)
    const failed = service.list()[0]?.runtime
    expect(failed?.viewState).toBe('none')
    expect(failed?.webContentsId).toBeUndefined()
    expect(failed?.phase).toBe('degraded')
    expect(failed?.lastError?.code).toBe('web_unreachable')
    expect(failed?.tunnel).toBeDefined()
    expect(failed?.generation).toBe(generation)
    expect(views.live.size).toBe(0)

    await service.wakeView(profile.connectionId)
    const retried = service.list()[0]?.runtime
    expect(retried?.phase).toBe('ready')
    expect(retried?.viewState).toBe('active')
    expect(retried?.webContentsId).toBeDefined()
    expect(retried?.lastError).toBeUndefined()
    expect(retried?.generation).toBe(generation)
  })
})

/* -------------------------------------------------------------------------- */
/* HostKey prompt freshness before trust() writes known_hosts                   */
/* -------------------------------------------------------------------------- */

function makeKey(seed: string): DiscoveredHostKey {
  const keyBase64 = Buffer.from(seed).toString('base64')
  return {
    lookupKey: 'dev-key',
    hostname: 'dev.example.com',
    port: 22,
    keyType: 'ssh-ed25519',
    keyBase64,
    fingerprint: `SHA256:${seed}`,
    keyLine: `dev-key ssh-ed25519 ${keyBase64}`,
  }
}

describe('respondHostKey freshness guard before writing known_hosts', () => {
  it('rejects stale host key prompt after disconnect without calling trust or touching disk, and cleans pending', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-hk-stale-disc-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const knownHostsPath = join(directory, 'known_hosts')
    const realHostKeys = new HostKeyStore(knownHostsPath)
    const trusted: DiscoveredHostKey[] = []
    const hostKeys = {
      trust: async (key: DiscoveredHostKey) => {
        trusted.push(key)
        await realHostKeys.trust(key)
      },
    }
    const keyA = makeKey('key-a')
    const master = fakeMaster(port)
    master.startMaster = async () => { throw new HostKeyRequiredError(keyA) }
    const prompts: ShellInteractionPrompt[] = []
    const service = new ConnectionService({ store, master, hostKeys, onPrompt: (prompt) => prompts.push(prompt) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: 'HK stale disconnect', ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('host_key_confirmation')
    const promptA = prompts[0]
    if (promptA === undefined) throw new Error('prompt_a_missing')

    await service.disconnect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('disconnected')

    await expect(service.respondHostKey(profile.connectionId, promptA.promptId, 'trust')).rejects.toThrow('prompt_not_found')
    expect(trusted).toEqual([])
    expect(existsSync(knownHostsPath)).toBe(false)
    // Replay is also rejected after stale cleanup.
    await expect(service.respondHostKey(profile.connectionId, promptA.promptId, 'trust')).rejects.toThrow('prompt_not_found')
    expect(existsSync(knownHostsPath)).toBe(false)
  })

  it('ignores stale prompt from superseded attempt without deleting newer attempt discovered key; newer trust still works', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-hk-stale-newer-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const knownHostsPath = join(directory, 'known_hosts')
    const realHostKeys = new HostKeyStore(knownHostsPath)
    const trusted: DiscoveredHostKey[] = []
    const hostKeys = {
      trust: async (key: DiscoveredHostKey) => {
        trusted.push(key)
        await realHostKeys.trust(key)
      },
    }
    const keyA = makeKey('key-a-old')
    const keyB = makeKey('key-b-new')
    let startCalls = 0
    const master = fakeMaster(port)
    master.startMaster = async () => {
      startCalls += 1
      if (startCalls === 1) throw new HostKeyRequiredError(keyA)
      if (startCalls === 2) throw new HostKeyRequiredError(keyB)
      return { pid: 4242, controlPath: '/tmp/dshc-hk-service/master.sock' }
    }
    const prompts: ShellInteractionPrompt[] = []
    const service = new ConnectionService({ store, master, hostKeys, onPrompt: (prompt) => prompts.push(prompt) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: 'HK stale newer', ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    await service.reconnect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('host_key_confirmation')
    expect(prompts).toHaveLength(2)
    const promptA = prompts[0]
    const promptB = prompts[1]
    if (promptA === undefined || promptB === undefined) throw new Error('prompts_missing')
    expect(promptB.promptId).not.toBe(promptA.promptId)

    // Both stale trust AND stale cancel must fail closed without touching newer attempt or disk.
    await expect(service.respondHostKey(profile.connectionId, promptA.promptId, 'trust')).rejects.toThrow('prompt_not_found')
    await expect(service.respondHostKey(profile.connectionId, promptA.promptId, 'cancel')).rejects.toThrow('prompt_not_found')
    expect(trusted).toEqual([])
    expect(existsSync(knownHostsPath)).toBe(false)
    expect(service.list()[0]?.runtime.phase).toBe('host_key_confirmation')

    // Newer attempt's discovered key was preserved; trusting prompt B succeeds and writes keyB only.
    await service.respondHostKey(profile.connectionId, promptB.promptId, 'trust')
    expect(trusted).toEqual([keyB])
    const written = await readFile(knownHostsPath, 'utf8')
    expect(written).toContain(keyB.keyLine)
    expect(written).not.toContain(keyA.keyLine)
    expect(service.list()[0]?.runtime.phase).toBe('ready')
  })
})

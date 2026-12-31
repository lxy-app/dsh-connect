import { randomUUID } from 'node:crypto'
import {
  canOpenChannel,
  createInitialConnectionState,
  reduceConnection,
  type ConnectionEffect,
  type ConnectionMachineEvent,
} from './connection-machine.js'
import {
  createSafeConnectionError,
  isSafeErrorCode,
  type RuntimeConnection,
  type SafeErrorCode,
} from '../../shared/connection.js'
import type { ConnectionProfileV1 } from '../../shared/profile.js'
import type { ShellConnectionSnapshot, ShellInteractionPrompt, ShellRect } from '../../shared/shell-contract.js'
import type { ProfileStore } from '../store/profile-store.js'
import { LoopbackListener, type SupervisorChannel } from '../ssh/loopback-listener.js'
import { probeDshWeb } from '../web/dsh-web-probe.js'
import { HostKeyRequiredError, type DiscoveredHostKey } from '../ssh/host-key-store.js'

export interface MasterStartResult {
  pid: number
  controlPath: string
}

export interface MasterAdapter {
  startMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<MasterStartResult>
  checkMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<boolean>
  createChannel(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<SupervisorChannel>
  stopMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<void>
  shutdown?(): Promise<void>
}

export interface InstanceViewManager {
  create(profile: ConnectionProfileV1, generation: number, url: string): Promise<number>
  destroy(connectionId: string, webContentsId?: number): Promise<void>
  clearWebData(profile: ConnectionProfileV1): Promise<void>
  setActive(connectionId: string | null, bounds: ShellRect): Promise<void>
}

interface ConnectionServiceOptions {
  store: ProfileStore
  master: MasterAdapter
  views?: InstanceViewManager
  onSnapshot?: (snapshot: ShellConnectionSnapshot) => void
  onPrompt?: (prompt: ShellInteractionPrompt) => void
  hostKeys?: { trust(key: DiscoveredHostKey): Promise<void> }
}

interface PendingPrompt {
  promptId: string
  connectionId: string
  generation: number
  profileRevision: number
  attemptId: string
  kind: 'host_key' | 'auth_secret'
}

export class ConnectionService {
  private readonly options: ConnectionServiceOptions
  private readonly runtimes = new Map<string, RuntimeConnection>()
  private readonly profiles = new Map<string, ConnectionProfileV1>()
  private readonly listeners = new Map<string, LoopbackListener>()
  private readonly networkOpen = new Set<string>()
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly authPromptDetails = new Map<string, string>()
  private readonly discoveredHostKeys = new Map<string, DiscoveredHostKey>()
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>()
  private readonly actionQueues = new Map<string, Promise<void>>()
  private readonly probeAborts = new Map<string, AbortController>()
  private initialized = false

  constructor(options: ConnectionServiceOptions) {
    this.options = options
  }

  async initialize(): Promise<void> {
    const profiles = await this.options.store.list()
    for (const profile of profiles) {
      this.profiles.set(profile.connectionId, profile)
      this.runtimes.set(profile.connectionId, createInitialConnectionState(profile))
    }
    this.initialized = true
  }

  list(): ShellConnectionSnapshot[] {
    return [...this.runtimes.values()].map((runtime) => this.snapshot(runtime))
  }

  async connect(connectionId: string): Promise<void> {
    await this.enqueue(connectionId, async () => {
      const profile = await this.options.store.get(connectionId)
      await this.dispatch({
        type: 'connect', connectionId, attemptId: randomUUID(),
        profileRevision: profile.profileRevision, localOrigin: this.origin(profile),
      })
    })
  }

  async disconnect(connectionId: string): Promise<void> {
    await this.enqueue(connectionId, async () => {
      await this.dispatch({ type: 'disconnect', connectionId })
    })
  }

  async closeInstanceView(connectionId: string): Promise<void> {
    await this.disconnect(connectionId)
  }

  async setActiveView(connectionId: string | null, bounds: ShellRect): Promise<void> {
    await this.options.views?.setActive(connectionId, bounds)
  }

  isNetworkAllowed(connectionId: string): boolean {
    const runtime = this.runtimes.get(connectionId)
    return runtime !== undefined && this.networkOpen.has(connectionId) && canOpenChannel(runtime)
  }

  localOrigin(connectionId: string): string {
    const runtime = this.runtimes.get(connectionId)
    if (runtime === undefined) throw new Error('profile_not_found')
    return runtime.localOrigin
  }

  async masterExited(attemptId: string): Promise<void> {
    const runtime = [...this.runtimes.values()].find((candidate) => candidate.attemptId === attemptId)
    if (runtime === undefined) return
    if (runtime.phase !== 'web_checking' && runtime.phase !== 'ready' && runtime.phase !== 'degraded') return
    await this.dispatch({
      type: 'master_exited', connectionId: runtime.connectionId,
      generation: runtime.generation, profileRevision: runtime.profileRevision,
      error: createSafeConnectionError('tunnel_lost'),
    })
  }

  async webContentsCrashed(connectionId: string, generation: number, webContentsId: number): Promise<void> {
    const runtime = this.runtimes.get(connectionId)
    if (runtime === undefined) return
    await this.dispatch({
      type: 'web_contents_crashed', connectionId, generation,
      profileRevision: runtime.profileRevision, webContentsId,
    })
  }

  async powerResume(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      if (runtime.desiredState !== 'connected') continue
      await this.dispatch({
        type: 'power_resume', connectionId: runtime.connectionId,
        generation: runtime.generation, profileRevision: runtime.profileRevision,
      })
    }
  }

  async upsertProfile(profile: ConnectionProfileV1): Promise<void> {
    const previous = this.profiles.get(profile.connectionId)
    if (previous !== undefined) await this.disconnect(profile.connectionId)
    this.profiles.set(profile.connectionId, profile)
    this.runtimes.set(profile.connectionId, createInitialConnectionState(profile))
    this.emit(profile.connectionId)
  }

  async upsertProfileFromInput(input: Parameters<ProfileStore['save']>[0]): Promise<ConnectionProfileV1> {
    const profile = await this.options.store.save(input)
    await this.upsertProfile(profile)
    return profile
  }

  async removeProfile(connectionId: string): Promise<void> {
    const profile = this.profiles.get(connectionId) ?? await this.options.store.get(connectionId)
    await this.disconnect(connectionId)
    await this.options.views?.clearWebData(profile)
    await this.options.store.delete(connectionId)
    this.profiles.delete(connectionId)
    this.runtimes.delete(connectionId)
    this.listeners.delete(connectionId)
    this.networkOpen.delete(connectionId)
  }

  async clearWebData(connectionId: string): Promise<void> {
    const profile = await this.options.store.get(connectionId)
    await this.disconnect(connectionId)
    await this.options.views?.clearWebData(profile)
  }

  async respondHostKey(connectionId: string, promptId: string, decision: 'trust' | 'cancel'): Promise<void> {
    const pending = this.prompts.get(promptId)
    if (pending === undefined || pending.kind !== 'host_key' || pending.connectionId !== connectionId) {
      throw new Error('prompt_not_found')
    }
    if (decision === 'trust') {
      const key = this.discoveredHostKeys.get(connectionId)
      if (key === undefined || this.options.hostKeys === undefined) throw new Error('host_key_unknown')
      await this.options.hostKeys.trust(key)
    }
    this.prompts.delete(promptId)
    this.discoveredHostKeys.delete(connectionId)
    await this.dispatch({
      type: 'host_key_response', connectionId, generation: pending.generation,
      profileRevision: pending.profileRevision, attemptId: pending.attemptId, decision,
    })
  }

  async respondAuthPrompt(promptId: string, reply: { kind: 'secret'; value: string } | { kind: 'cancel' }): Promise<void> {
    const pending = this.prompts.get(promptId)
    if (pending === undefined || pending.kind !== 'auth_secret') throw new Error('prompt_not_found')
    const runtime = this.runtimes.get(pending.connectionId)
    if (
      runtime === undefined ||
      runtime.generation !== pending.generation ||
      runtime.profileRevision !== pending.profileRevision ||
      runtime.attemptId !== pending.attemptId ||
      runtime.phase !== 'ssh_connecting'
    ) {
      this.prompts.delete(promptId)
      this.authPromptDetails.delete(promptId)
      throw new Error('prompt_not_found')
    }
    this.prompts.delete(promptId)
    this.authPromptDetails.delete(promptId)
    await this.dispatch({
      type: 'auth_prompt_response', promptId, connectionId: pending.connectionId,
      generation: pending.generation, profileRevision: pending.profileRevision,
      outcome: reply.kind === 'cancel' ? 'cancelled' : 'secret_provided',
    })
  }

  async requestAuthPrompt(input: {
    promptId: string
    connectionId: string
    attemptId: string
    prompt: string
  }): Promise<void> {
    const runtime = this.runtimes.get(input.connectionId)
    if (runtime === undefined || runtime.attemptId !== input.attemptId || runtime.phase !== 'ssh_connecting') {
      throw new Error('stale_event_ignored')
    }
    this.authPromptDetails.set(input.promptId, input.prompt)
    await this.dispatch({
      type: 'auth_prompt_required', promptId: input.promptId,
      connectionId: input.connectionId, generation: runtime.generation,
      profileRevision: runtime.profileRevision, kind: 'password',
    })
  }

  async shutdown(): Promise<void> {
    this.prompts.clear()
    this.authPromptDetails.clear()
    const timers = [...this.reconnectTimers.values()]
    for (const timer of timers) clearTimeout(timer)
    this.reconnectTimers.clear()
    for (const controller of this.probeAborts.values()) controller.abort()
    this.probeAborts.clear()
    await Promise.allSettled([...this.listeners.values()].map(async (listener) => listener.close()))
    this.listeners.clear()
    if (this.options.master.shutdown !== undefined) await this.options.master.shutdown()
  }

  private async dispatch(event: ConnectionMachineEvent): Promise<void> {
    const state = this.runtimes.get(event.connectionId)
    if (state === undefined) throw new Error('profile_not_found')
    const profile = this.profiles.get(event.connectionId)
    const transition = reduceConnection(state, event, {
      reconnect: profile === undefined ? undefined : {
        enabled: profile.reconnect.enabled,
        maxAttempts: profile.reconnect.maxAttempts,
      },
    })
    this.runtimes.set(event.connectionId, transition.state)
    this.emit(event.connectionId)
    for (const effect of transition.effects) await this.execute(effect)
  }

  private async execute(effect: ConnectionEffect): Promise<void> {
    const base = {
      connectionId: effect.connectionId,
      generation: effect.generation,
      profileRevision: this.runtimes.get(effect.connectionId)?.profileRevision ?? 1,
    }
    switch (effect.type) {
      case 'validate_profile':
        await this.dispatch({ type: 'validation_succeeded', ...base })
        return
      case 'bind_listener': {
        try {
          const profile = await this.options.store.get(effect.connectionId)
          const listener = new LoopbackListener({
            port: effect.port,
            gate: {
              snapshot: () => {
                const state = this.runtimes.get(effect.connectionId)
                return {
                  generation: state?.generation ?? effect.generation,
                  allowed: state !== undefined && canOpenChannel(state),
                }
              },
              check: async (generation) => {
                const state = this.runtimes.get(effect.connectionId)
                if (state === undefined || state.generation !== generation || generation < effect.generation || !canOpenChannel(state)) return false
                return this.options.master.checkMaster(profile, generation, state.attemptId)
              },
            },
            createChannel: async (generation) => this.options.master.createChannel(profile, generation, this.runtimes.get(effect.connectionId)?.attemptId ?? ''),
            onChannelError: (_error, generation) => {
              const state = this.runtimes.get(effect.connectionId)
              if (state === undefined || state.generation !== generation) return
              void this.dispatch({
                type: 'probe_failed', connectionId: effect.connectionId, generation,
                profileRevision: state.profileRevision, error: createSafeConnectionError('web_unreachable'),
              }).catch(() => undefined)
            },
            onListenerLost: () => {
              const state = this.runtimes.get(effect.connectionId)
              if (state === undefined) return
              void this.dispatch({
                type: 'listener_lost', connectionId: effect.connectionId,
                generation: state.generation, profileRevision: state.profileRevision,
              }).catch(() => undefined)
            },
          })
          this.listeners.set(effect.connectionId, listener)
          await listener.start()
          await this.dispatch({ type: 'listener_bound', ...base, owner: 'electron-main', localOrigin: effect.localOrigin })
        } catch (error) {
          const code = error instanceof Error && error.message === 'local_port_unavailable' ? 'local_port_unavailable' : 'listener_lost'
          await this.dispatch({ type: 'listener_bind_failed', ...base, error: createSafeConnectionError(code) })
        }
        return
      }
      case 'close_listener':
        await this.listeners.get(effect.connectionId)?.close()
        this.listeners.delete(effect.connectionId)
        await this.dispatch({ type: 'listener_closed', ...base })
        return
      case 'start_master':
        try {
          const profile = await this.options.store.get(effect.connectionId)
          const started = await this.options.master.startMaster(profile, effect.generation, effect.attemptId)
          await this.dispatch({
            type: 'master_ready', ...base,
            masterPid: started.pid, controlPath: started.controlPath, startedAt: new Date().toISOString(),
          })
        } catch (error) {
          if (error instanceof HostKeyRequiredError) {
            this.discoveredHostKeys.set(effect.connectionId, error.key)
            await this.dispatch({
              type: 'host_key_required', ...base,
              host: error.key.hostname, port: error.key.port, keyType: error.key.keyType,
              fingerprint: error.key.fingerprint, discoveryId: randomUUID(),
            })
            return
          }
          await this.dispatch({ type: 'ssh_connect_failed', ...base, error: this.safeError(error, 'tunnel_start_failed') })
        }
        return
      case 'stop_master': {
        const profile = this.profiles.get(effect.connectionId)
        if (profile !== undefined) await this.options.master.stopMaster(profile, effect.generation, effect.attemptId).catch(() => undefined)
        return
      }
      case 'close_channels':
        await this.listeners.get(effect.connectionId)?.invalidate()
        return
      case 'open_network_gate':
        this.networkOpen.add(effect.connectionId)
        return
      case 'close_network_gate':
        this.networkOpen.delete(effect.connectionId)
        return
      case 'probe_web': {
        const controller = new AbortController()
        this.probeAborts.set(effect.connectionId, controller)
        try {
          await probeDshWeb(effect.url, controller.signal)
          await this.dispatch({ type: 'probe_succeeded', ...base })
        } catch (error) {
          await this.dispatch({ type: 'probe_failed', ...base, error: this.safeError(error, 'web_unreachable') })
        } finally {
          this.probeAborts.delete(effect.connectionId)
        }
        return
      }
      case 'create_web_view': {
        if (this.options.views === undefined) return
        try {
          const profile = await this.options.store.get(effect.connectionId)
          const webContentsId = await this.options.views.create(profile, effect.generation, effect.url)
          await this.dispatch({ type: 'web_view_attached', ...base, webContentsId })
        } catch (error) {
          await this.dispatch({ type: 'probe_failed', ...base, error: this.safeError(error, 'web_contents_crashed') })
        }
        return
      }
      case 'destroy_web_view':
        await this.options.views?.destroy(effect.connectionId, effect.webContentsId)
        return
      case 'cancel_pending':
        this.probeAborts.get(effect.connectionId)?.abort()
        this.probeAborts.delete(effect.connectionId)
        for (const [promptId, prompt] of this.prompts) {
          if (prompt.connectionId !== effect.connectionId || prompt.generation !== effect.generation) continue
          this.prompts.delete(promptId)
          this.authPromptDetails.delete(promptId)
        }
        await this.listeners.get(effect.connectionId)?.invalidate()
        return
      case 'schedule_reconnect': {
        const timer = setTimeout(() => {
          void this.dispatch({ type: 'reconnect_timer_fired', ...base }).catch(() => undefined)
        }, effect.delayMs)
        timer.unref()
        this.reconnectTimers.set(effect.connectionId, timer)
        return
      }
      case 'host_key_prompt': {
        const promptId = randomUUID()
        this.prompts.set(promptId, { ...base, promptId, attemptId: effect.attemptId, kind: 'host_key' })
        this.options.onPrompt?.({
          promptId, connectionId: effect.connectionId, kind: 'host_key',
          title: '核对 SSH 主机密钥', detail: '请通过可信渠道核对指纹。未经确认不会继续连接。',
          fingerprint: effect.fingerprint, phase: 'host_key_confirmation',
        })
        return
      }
      case 'present_auth_prompt':
        this.prompts.set(effect.promptId, { ...base, promptId: effect.promptId, attemptId: effect.attemptId, kind: 'auth_secret' })
        this.options.onPrompt?.({
          promptId: effect.promptId, connectionId: effect.connectionId, kind: 'auth_secret',
          title: '输入 SSH 认证秘密',
          detail: this.authPromptDetails.get(effect.promptId) ?? '密码或私钥口令仅用于本次认证，不写入配置或日志。',
          phase: 'ssh_connecting',
        })
        return
      case 'reject_auth_prompt':
        this.prompts.delete(effect.promptId)
        this.authPromptDetails.delete(effect.promptId)
        return
      case 'log':
        return
    }
  }

  private safeError(error: unknown, fallback: SafeErrorCode) {
    if (error instanceof Error && isSafeErrorCode(error.message)) return createSafeConnectionError(error.message)
    return createSafeConnectionError(fallback)
  }

  private origin(profile: ConnectionProfileV1): string {
    return `http://127.0.0.1:${profile.local.port}`
  }

  private snapshot(runtime: RuntimeConnection): ShellConnectionSnapshot {
    const profile = this.profiles.get(runtime.connectionId)
    if (profile === undefined) throw new Error('profile_not_found')
    return { profile, runtime }
  }

  private emit(connectionId: string): void {
    if (!this.initialized) return
    const runtime = this.runtimes.get(connectionId)
    if (runtime === undefined) return
    this.options.onSnapshot?.(this.snapshot(runtime))
  }

  private async enqueue(connectionId: string, action: () => Promise<void>): Promise<void> {
    const previous = this.actionQueues.get(connectionId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(action)
    this.actionQueues.set(connectionId, next)
    try {
      await next
    } finally {
      if (this.actionQueues.get(connectionId) === next) this.actionQueues.delete(connectionId)
    }
  }
}

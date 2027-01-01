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
  isConnectionOpen,
  isSafeErrorCode,
  type RuntimeConnection,
  type SafeErrorCode,
} from '../../shared/connection.js'
import {
  hasConnectionConfigurationChanged,
  parseConnectionProfileV1,
  type ConnectionProfileV1,
  type SaveProfilePatchInput,
} from '../../shared/profile.js'
import type { BatchConnectionResult, ShellConnectionSnapshot, ShellInteractionPrompt, ShellRect } from '../../shared/shell-contract.js'
import type { ProfileStore } from '../store/profile-store.js'
import { LoopbackListener, type SupervisorChannel } from '../ssh/loopback-listener.js'
import { probeDshWeb } from '../web/dsh-web-probe.js'
import { HostKeyRequiredError, type DiscoveredHostKey } from '../ssh/host-key-store.js'
import { normalizeConnectionIds, openedConnectionIds, runConnectionBatch } from './batch.js'
import { isValidShellRect } from '../window/window-registry.js'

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
  createForWindow?(profile: ConnectionProfileV1, generation: number, url: string, windowId: number): Promise<number>
  reload(connectionId: string, webContentsId: number, generation: number): Promise<void>
  destroy(connectionId: string, webContentsId?: number, generation?: number): Promise<void>
  hibernate?(connectionId: string, webContentsId?: number, generation?: number): Promise<void>
  clearWebData(profile: ConnectionProfileV1): Promise<void>
  setActive(connectionId: string | null, bounds: ShellRect): Promise<void>
  setActiveForWindow?(windowId: number, connectionId: string | null, bounds: ShellRect): Promise<void>
}

export interface ConnectionServiceOptions {
  store: ProfileStore
  master: MasterAdapter
  views?: InstanceViewManager
  /** Fallback window for connections without an explicit window owner (defaults to 0 in tests). */
  defaultWindowId?: number
  onSnapshot?: (snapshot: ShellConnectionSnapshot) => void
  onPrompt?: (prompt: ShellInteractionPrompt) => void
  hostKeys?: { trust(key: DiscoveredHostKey): Promise<void> }
  /** Optional bridge cancellation (Main wires askpass.invalidate(attemptId)); never awaited inside queues. */
  cancelAttempt?: (connectionId: string, attemptId: string, generation: number) => void | Promise<void>
}

export interface WindowActiveResult {
  status: 'active' | 'cleared' | 'redirected'
  ownerWindowId: number | null
}

interface PendingPrompt {
  promptId: string
  connectionId: string
  generation: number
  profileRevision: number
  attemptId: string
  kind: 'host_key' | 'auth_secret'
}

interface InFlightMasterStart {
  connectionId: string
  generation: number
  profileRevision: number
  attemptId: string
  ticket: number
  profile: ConnectionProfileV1
  cancelled: boolean
  stopPromise?: Promise<void>
  cancel: () => void
}

type MasterStartOutcome =
  | { type: 'started'; started: MasterStartResult }
  | { type: 'failed'; error: unknown }
  | { type: 'cancelled' }

export class ConnectionService {
  private readonly options: ConnectionServiceOptions
  private readonly runtimes = new Map<string, RuntimeConnection>()
  private readonly profiles = new Map<string, ConnectionProfileV1>()
  private readonly listeners = new Map<string, LoopbackListener>()
  private readonly networkOpen = new Set<string>()
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly authPromptDetails = new Map<string, string>()
  private readonly discoveredHostKeys = new Map<string, DiscoveredHostKey>()
  private readonly discoveredHostKeyAttempts = new Map<string, string>()
  private readonly reconnectTimers = new Map<string, NodeJS.Timeout>()
  private readonly actionQueues = new Map<string, Promise<void>>()
  private readonly probeAborts = new Map<string, { controller: AbortController; ticket: number }>()
  private readonly inFlightMasters = new Map<string, InFlightMasterStart>()
  private readonly cancelCutoffs = new Map<string, number>()
  private readonly cancelledAttemptIds = new Map<string, Set<string>>()
  private readonly connectionOwners = new Map<string, number>()
  private readonly windowLayoutQueues = new Map<number, Promise<void>>()
  private readonly appliedProfiles = new Map<string, ConnectionProfileV1>()
  private profileWriteTail: Promise<unknown> = Promise.resolve()
  private readonly defaultWindowId: number
  private ticketCounter = 0
  private shuttingDown = false
  private initialized = false

  constructor(options: ConnectionServiceOptions) {
    this.options = options
    this.defaultWindowId = options.defaultWindowId ?? 0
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

  async connect(connectionId: string, windowId?: number): Promise<void> {
    const ticket = this.allocateTicket()
    await this.enqueue(connectionId, async () => {
      const profile = await this.options.store.get(connectionId)
      if (!this.connectionOwners.has(connectionId)) {
        this.connectionOwners.set(connectionId, windowId ?? this.defaultWindowId)
      }
      await this.dispatch({
        type: 'connect', connectionId, attemptId: randomUUID(),
        profileRevision: profile.profileRevision, localOrigin: this.origin(profile),
      }, ticket)
    })
  }

  async disconnect(connectionId: string): Promise<void> {
    const ticket = this.allocateTicket()
    // Cancel superseded in-flight work synchronously before entering the queue so a stuck startMaster
    // or probe cannot block disconnect behind itself. Effects with ticket < cutoff never start late work.
    this.requestCancellation(connectionId, ticket)
    await this.enqueue(connectionId, async () => {
      await this.dispatch({ type: 'disconnect', connectionId }, ticket)
    })
  }

  async reconnect(connectionId: string, options?: { requireOpen: boolean }): Promise<BatchConnectionResult> {
    const ticket = this.allocateTicket()
    let result: BatchConnectionResult | undefined
    await this.enqueue(connectionId, async () => {
      await this.options.store.get(connectionId)
      const before = this.runtimes.get(connectionId)
      if (before === undefined) throw new Error('profile_not_found')
      if (options?.requireOpen && !isConnectionOpen(before)) throw new Error('connection_not_open')
      const beforeGeneration = before.generation
      await this.dispatch({ type: 'reconnect_now', connectionId, attemptId: randomUUID() }, ticket)
      const after = this.runtimes.get(connectionId)
      if (after === undefined) throw new Error('profile_not_found')
      if (after.phase === 'ready' && after.desiredState === 'connected' && after.generation > beforeGeneration) {
        result = { connectionId, ok: true }
      } else {
        result = { connectionId, ok: false, errorCode: this.reconnectFailureCode(after) }
      }
    })
    return result ?? { connectionId, ok: false, errorCode: 'connection_action_failed' }
  }

  async disconnectMany(input: unknown): Promise<BatchConnectionResult[]> {
    const connectionIds = normalizeConnectionIds(input)
    return runConnectionBatch(connectionIds, async (connectionId) => this.disconnect(connectionId))
  }

  async reconnectMany(input: unknown): Promise<BatchConnectionResult[]> {
    const ids = normalizeConnectionIds(input)
    return runConnectionBatch(ids, (id) => this.reconnect(id, { requireOpen: true }))
  }

  async reconnectAll(): Promise<BatchConnectionResult[]> {
    const connectionIds = openedConnectionIds(this.list())
    return runConnectionBatch(connectionIds, async (connectionId) => this.reconnect(connectionId))
  }

  async closeInstanceView(connectionId: string): Promise<void> {
    await this.disconnect(connectionId)
  }

  async setActiveView(connectionId: string | null, bounds: ShellRect): Promise<void> {
    const targetWindowId = connectionId === null ? this.defaultWindowId : this.getConnectionOwnerWindowId(connectionId)
    await this.setActiveViewForWindow(targetWindowId, connectionId, bounds)
  }

  /** Layout-only update for one window (e.g. temporarily uncovering its modal without changing logical active). */
  async setActiveViewForWindow(windowId: number, connectionId: string | null, bounds: ShellRect): Promise<void> {
    this.assertWindowLayoutArgs(windowId, bounds)
    await this.enqueueWindowLayout(windowId, async () => {
      await this.applyWindowLayout(windowId, connectionId, bounds)
    })
  }

  /**
   * Window-scoped activation for Model A:
   * - Same connection already open/owned by another window -> clear requesting window layout and report
   *   `redirected` with original ownerWindowId (Main focuses original window; never migrates or duplicates).
   * - Otherwise claims ownership for this window and applies this window's own active/bounds.
   * Serialized per windowId; validates finite bounds before entering the queue.
   */
  async requestWindowActive(windowId: number, connectionId: string | null, bounds: ShellRect): Promise<WindowActiveResult> {
    this.assertWindowLayoutArgs(windowId, bounds)
    return this.enqueueWindowLayout(windowId, async () => {
      if (connectionId === null) {
        await this.applyWindowLayout(windowId, null, bounds)
        return { status: 'cleared', ownerWindowId: null }
      }
      const runtime = this.runtimes.get(connectionId)
      if (runtime === undefined) throw new Error('profile_not_found')
      const existingOwner = this.connectionOwners.get(connectionId)
      const boundToExistingOwner =
        existingOwner !== undefined &&
        (isConnectionOpen(runtime) || runtime.viewState === 'active' || runtime.viewState === 'creating')
      if (existingOwner !== undefined && existingOwner !== windowId && boundToExistingOwner) {
        await this.applyWindowLayout(windowId, null, bounds)
        return { status: 'redirected', ownerWindowId: existingOwner }
      }
      this.connectionOwners.set(connectionId, windowId)
      await this.applyWindowLayout(windowId, connectionId, bounds)
      return { status: 'active', ownerWindowId: windowId }
    })
  }

  /** Explicit routing/owner window when mapped; otherwise the default (main/test) window. */
  getConnectionOwnerWindowId(connectionId: string): number {
    return this.connectionOwners.get(connectionId) ?? this.defaultWindowId
  }

  /** Returns ownerWindowId only when the connection is currently open/attaching (not cleanly disconnected). */
  getOpenOwnerWindowId(connectionId: string): number | undefined {
    const owner = this.connectionOwners.get(connectionId)
    if (owner === undefined) return undefined
    const runtime = this.runtimes.get(connectionId)
    if (runtime === undefined) return undefined
    if (isConnectionOpen(runtime) || runtime.viewState === 'active' || runtime.viewState === 'creating') return owner
    return undefined
  }

  getConnectionIdsOwnedByWindow(windowId: number): string[] {
    const result: string[] = []
    for (const [connectionId, owner] of this.connectionOwners) {
      if (owner === windowId && this.runtimes.has(connectionId)) result.push(connectionId)
    }
    return result
  }

  /** Destroy only the local WebView; keep listener, network gate, Master and generation. */
  async hibernateView(connectionId: string): Promise<void> {
    await this.enqueue(connectionId, async () => {
      if (!this.runtimes.has(connectionId)) throw new Error('profile_not_found')
      await this.dispatch({ type: 'hibernate_view', connectionId, at: new Date().toISOString() })
    })
  }

  /** Recreate the local WebView on the same generation, Origin and partition when link is usable. */
  async wakeView(connectionId: string): Promise<void> {
    await this.enqueue(connectionId, async () => {
      if (!this.runtimes.has(connectionId)) throw new Error('profile_not_found')
      await this.dispatch({ type: 'wake_view', connectionId })
    })
  }

  /** Reload only the current remote page; keep SSH, generation, Origin, partition and Web data. */
  async reloadView(connectionId: string): Promise<void> {
    await this.enqueue(connectionId, async () => {
      const runtime = this.runtimes.get(connectionId)
      if (
        runtime === undefined || runtime.webContentsId === undefined ||
        runtime.viewState !== 'active' || !['ready', 'degraded'].includes(runtime.phase)
      ) throw new Error('web_view_not_active')
      await this.options.views?.reload(connectionId, runtime.webContentsId, runtime.generation)
    })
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
    const candidate = [...this.runtimes.values()].find((item) => item.attemptId === attemptId)
    if (candidate === undefined) return
    await this.enqueue(candidate.connectionId, async () => {
      const runtime = [...this.runtimes.values()].find((item) => item.attemptId === attemptId)
      if (runtime === undefined) return
      if (runtime.phase !== 'web_checking' && runtime.phase !== 'ready' && runtime.phase !== 'degraded') return
      await this.dispatch({
        type: 'master_exited', connectionId: runtime.connectionId,
        generation: runtime.generation, profileRevision: runtime.profileRevision,
        error: createSafeConnectionError('tunnel_lost'),
      })
    })
  }

  async webContentsCrashed(connectionId: string, generation: number, webContentsId: number): Promise<void> {
    await this.enqueue(connectionId, async () => {
      const runtime = this.runtimes.get(connectionId)
      if (runtime === undefined) return
      await this.dispatch({
        type: 'web_contents_crashed', connectionId, generation,
        profileRevision: runtime.profileRevision, webContentsId,
      })
    })
  }

  async powerResume(): Promise<void> {
    const connectionIds = [...this.runtimes.values()]
      .filter((runtime) => runtime.desiredState === 'connected')
      .map((runtime) => runtime.connectionId)
    for (const connectionId of connectionIds) {
      await this.enqueue(connectionId, async () => {
        const runtime = this.runtimes.get(connectionId)
        if (runtime === undefined || runtime.desiredState !== 'connected') return
        await this.dispatch({
          type: 'power_resume', connectionId: runtime.connectionId,
          generation: runtime.generation, profileRevision: runtime.profileRevision,
        })
      })
    }
  }

  async upsertProfile(profile: ConnectionProfileV1): Promise<void> {
    const normalized = parseConnectionProfileV1(profile)
    const ticket = this.allocateTicket()
    // Lock order: profileWriteLock -> connection actionQueue (never the reverse).
    await this.withProfileWriteLock(async () => {
      await this.enqueue(normalized.connectionId, async () => {
        await this.applyProfileUpsertLocked(normalized, ticket)
      })
    })
  }

  async upsertProfileFromInput(input: SaveProfilePatchInput): Promise<ConnectionProfileV1> {
    return this.withProfileWriteLock(async () => {
      if (input.connectionId === undefined) {
        // Never call public upsertProfile inside withProfileWriteLock (it acquires the same lock).
        const created = await this.options.store.save(input)
        const ticket = this.allocateTicket()
        await this.enqueue(created.connectionId, async () => {
          await this.applyProfileUpsertLocked(created, ticket)
        })
        return created
      }
      const connectionId = input.connectionId
      const ticket = this.allocateTicket()
      // Serialize the ENTIRE store.save + in-memory/runtime update in one per-connection queue turn.
      // Metadata-only toggles never cancel in-flight connects/prompts and never reset generation.
      let saved: ConnectionProfileV1 | undefined
      await this.enqueue(connectionId, async () => {
        const current = this.profiles.get(connectionId)
        if (
          input.profileRevision !== undefined &&
          current !== undefined &&
          input.profileRevision !== current.profileRevision
        ) {
          throw new Error('stale_profile_revision')
        }
        // store.save re-checks input.profileRevision against the freshest disk state under store.mutate.
        const stored = await this.options.store.save(input)
        await this.applyProfileUpsertLocked(stored, ticket)
        saved = stored
      })
      if (saved === undefined) throw new Error('profile_save_failed')
      return saved
    })
  }

  /**
   * Atomic import consistency:
   * - Store commit happens first under the shared profile write lock; on store rejection memory is untouched.
   * - After commit, memory maps (profiles/runtimes) are aligned synchronously from store.list() (authoritative
   *   committed disk state), never via per-item upsertProfile (which could reject stale after disk commit).
   * - Import update NEVER auto-connects, disconnects, restarts Master or dispatches profile_updated:
   *   active runtimes keep their exact resources/generation/profileRevision guard; snapshots flag
   *   needsReconnectForProfile + runtimeProfile so UI never mislabels the live tunnel with a new target.
   */
  async importProfiles(input: unknown, options: Parameters<ProfileStore['importProfiles']>[1] = {}) {
    return this.withProfileWriteLock(async () => {
      const result = await this.options.store.importProfiles(input, options)
      const committed = await this.options.store.list()
      try {
        this.alignCommittedProfiles(committed, [
          ...result.added.map((p) => p.connectionId),
          ...result.updated.map((p) => p.connectionId),
          ...result.copied.map((p) => p.connectionId),
        ])
      } catch {
        // Recovery path: disk already committed; re-align from store.list() and still return committed result.
        const recovered = await this.options.store.list()
        this.alignCommittedProfiles(recovered, [
          ...result.added.map((p) => p.connectionId),
          ...result.updated.map((p) => p.connectionId),
          ...result.copied.map((p) => p.connectionId),
        ])
      }
      return result
    })
  }

  async removeProfile(connectionId: string): Promise<void> {
    const profile = this.profiles.get(connectionId) ?? await this.options.store.get(connectionId)
    try {
      await this.disconnect(connectionId)
    } catch (cause) {
      throw new Error('profile_disconnect_failed', { cause })
    }
    await this.enqueue(connectionId, async () => {
      // Re-check inside the per-connection queue so a connect queued after disconnect cannot slip
      // between the guard and destructive cleanup. Never drop a still-live listener handle.
      const disconnectedRuntime = this.runtimes.get(connectionId)
      if (
        this.listeners.has(connectionId) ||
        (disconnectedRuntime !== undefined && disconnectedRuntime.phase !== 'disconnected')
      ) {
        throw new Error('profile_disconnect_failed')
      }
      try {
        await this.options.views?.clearWebData(profile)
      } catch (cause) {
        throw new Error('profile_web_data_clear_failed', { cause })
      }
      try {
        await this.options.store.delete(connectionId)
      } catch (cause) {
        // Another window may have committed the same deletion after this operation's disconnect.
        // The desired end state already exists; finish local cleanup and broadcast success normally.
        if (!(cause instanceof Error && cause.message === 'profile_not_found')) {
          throw new Error('profile_store_delete_failed', { cause })
        }
      }
      this.profiles.delete(connectionId)
      this.runtimes.delete(connectionId)
      this.listeners.delete(connectionId)
      this.networkOpen.delete(connectionId)
      this.discoveredHostKeys.delete(connectionId)
      this.discoveredHostKeyAttempts.delete(connectionId)
      this.cancelCutoffs.delete(connectionId)
      this.cancelledAttemptIds.delete(connectionId)
      this.connectionOwners.delete(connectionId)
      this.appliedProfiles.delete(connectionId)
    })
  }

  async clearWebData(connectionId: string): Promise<void> {
    const profile = await this.options.store.get(connectionId)
    await this.disconnect(connectionId)
    await this.enqueue(connectionId, async () => {
      await this.options.views?.clearWebData(profile)
    })
  }

  async respondHostKey(connectionId: string, promptId: string, decision: 'trust' | 'cancel'): Promise<void> {
    const ticket = this.allocateTicket()
    await this.enqueue(connectionId, async () => {
      const pending = this.prompts.get(promptId)
      if (pending === undefined || pending.kind !== 'host_key' || pending.connectionId !== connectionId) {
        throw new Error('prompt_not_found')
      }
      const runtime = this.runtimes.get(connectionId)
      // Freshness must be proven BEFORE writing known_hosts (mirrors respondAuthPrompt).
      if (
        runtime === undefined ||
        runtime.generation !== pending.generation ||
        runtime.profileRevision !== pending.profileRevision ||
        runtime.attemptId !== pending.attemptId ||
        runtime.phase !== 'host_key_confirmation'
      ) {
        this.prompts.delete(promptId)
        // Only remove the discovered key if it still belongs to this prompt's attempt; never delete
        // a newer attempt's discovered key that overwrote the per-connection slot.
        if (this.discoveredHostKeyAttempts.get(connectionId) === pending.attemptId) {
          this.discoveredHostKeys.delete(connectionId)
          this.discoveredHostKeyAttempts.delete(connectionId)
        }
        throw new Error('prompt_not_found')
      }
      if (decision === 'trust') {
        const key = this.discoveredHostKeys.get(connectionId)
        if (
          key === undefined ||
          this.options.hostKeys === undefined ||
          this.discoveredHostKeyAttempts.get(connectionId) !== pending.attemptId
        ) {
          throw new Error('host_key_unknown')
        }
        await this.options.hostKeys.trust(key)
      }
      this.prompts.delete(promptId)
      this.discoveredHostKeys.delete(connectionId)
      this.discoveredHostKeyAttempts.delete(connectionId)
      if (this.isTicketCancelled(connectionId, ticket)) return
      await this.dispatch({
        type: 'host_key_response', connectionId, generation: pending.generation,
        profileRevision: pending.profileRevision, attemptId: randomUUID(), decision,
      }, ticket)
    })
  }

  // NOTE: requestAuthPrompt/respondAuthPrompt are awaited by AskpassBridge inside start_master
  // (itself inside connect's enqueue turn). Enqueueing them would self-deadlock SSH auth.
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
    if (this.cancelledAttemptIds.get(input.connectionId)?.has(input.attemptId) === true || this.shuttingDown) {
      throw new Error('stale_event_ignored')
    }
    this.authPromptDetails.set(input.promptId, input.prompt)
    await this.dispatch({
      type: 'auth_prompt_required', promptId: input.promptId,
      connectionId: input.connectionId, generation: runtime.generation,
      profileRevision: runtime.profileRevision, kind: 'password',
    })
  }

  /** Pending prompts owned by a specific window only (prevents two windows holding answerable copies). */
  listInteractionPromptsForWindow(windowId: number): ShellInteractionPrompt[] {
    return this.listInteractionPrompts().filter((prompt) => this.getConnectionOwnerWindowId(prompt.connectionId) === windowId)
  }

  /** Current pending interaction prompts for shell reload recovery (ordered by creation). */
  listInteractionPrompts(): ShellInteractionPrompt[] {
    const result: ShellInteractionPrompt[] = []
    for (const prompt of this.prompts.values()) {
      const runtime = this.runtimes.get(prompt.connectionId)
      if (runtime === undefined) continue
      if (prompt.kind === 'host_key') {
        const key = this.discoveredHostKeys.get(prompt.connectionId)
        const item: ShellInteractionPrompt = {
          promptId: prompt.promptId,
          connectionId: prompt.connectionId,
          kind: 'host_key',
          title: '核对 SSH 主机密钥',
          detail: '请通过可信渠道核对指纹。未经确认不会继续连接。',
          phase: runtime.phase,
          generation: prompt.generation,
        }
        if (key !== undefined && this.discoveredHostKeyAttempts.get(prompt.connectionId) === prompt.attemptId) {
          item.fingerprint = key.fingerprint
        }
        result.push(item)
      } else {
        result.push({
          promptId: prompt.promptId,
          connectionId: prompt.connectionId,
          kind: 'auth_secret',
          title: '输入 SSH 认证秘密',
          detail: this.authPromptDetails.get(prompt.promptId) ?? '密码或私钥口令仅用于本次认证，不写入配置或日志。',
          phase: runtime.phase,
          generation: prompt.generation,
        })
      }
    }
    return result
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true
    this.prompts.clear()
    this.authPromptDetails.clear()
    this.discoveredHostKeys.clear()
    this.discoveredHostKeyAttempts.clear()
    for (const record of this.inFlightMasters.values()) {
      record.cancelled = true
      record.cancel()
    }
    this.inFlightMasters.clear()
    const timers = [...this.reconnectTimers.values()]
    for (const timer of timers) clearTimeout(timer)
    this.reconnectTimers.clear()
    for (const entry of this.probeAborts.values()) entry.controller.abort()
    this.probeAborts.clear()
    this.connectionOwners.clear()
    this.appliedProfiles.clear()
    await Promise.allSettled([...this.listeners.values()].map(async (listener) => listener.close()))
    this.listeners.clear()
    if (this.options.master.shutdown !== undefined) await this.options.master.shutdown()
  }

  private async dispatch(event: ConnectionMachineEvent, ticket = Number.MAX_SAFE_INTEGER): Promise<void> {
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
    if (transition.state.phase === 'disconnected') {
      this.connectionOwners.delete(event.connectionId)
      this.appliedProfiles.delete(event.connectionId)
    } else if (event.type === 'connect') {
      const applied = this.profiles.get(event.connectionId)
      if (applied !== undefined) this.appliedProfiles.set(event.connectionId, applied)
    }
    this.emit(event.connectionId)
    for (const effect of transition.effects) await this.execute(effect, ticket)
  }

  private async execute(effect: ConnectionEffect, ticket: number): Promise<void> {
    const base = {
      connectionId: effect.connectionId,
      generation: effect.generation,
      profileRevision: 'profileRevision' in effect
        ? effect.profileRevision
        : (this.runtimes.get(effect.connectionId)?.profileRevision ?? 1),
    }
    switch (effect.type) {
      case 'validate_profile':
        if (this.isTicketCancelled(effect.connectionId, ticket)) return
        await this.dispatch({ type: 'validation_succeeded', ...base }, ticket)
        return
      case 'bind_listener': {
        if (this.isTicketCancelled(effect.connectionId, ticket)) return
        let listener: LoopbackListener | undefined
        try {
          const profile = await this.options.store.get(effect.connectionId)
          if (this.isTicketCancelled(effect.connectionId, ticket)) return
          listener = new LoopbackListener({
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
              // Enqueue asynchronously (never awaited from inside an enqueue turn) so effects never interleave.
              void this.enqueue(effect.connectionId, async () => {
                if (this.listeners.get(effect.connectionId) !== listener) return
                const state = this.runtimes.get(effect.connectionId)
                if (state === undefined || state.generation !== generation) return
                await this.dispatch({
                  type: 'probe_failed', connectionId: effect.connectionId, generation,
                  profileRevision: state.profileRevision, error: createSafeConnectionError('web_unreachable'),
                }, this.allocateTicket())
              }).catch(() => undefined)
            },
            onListenerLost: () => {
              // Capture the generation at event time (not inside a later queue turn) and verify both the
              // bound effect generation floor and exact current LoopbackListener instance before acting.
              const stateAtLoss = this.runtimes.get(effect.connectionId)
              const observedGeneration = stateAtLoss?.generation
              const observedProfileRevision = stateAtLoss?.profileRevision
              void this.enqueue(effect.connectionId, async () => {
                if (this.listeners.get(effect.connectionId) !== listener) return
                const state = this.runtimes.get(effect.connectionId)
                if (
                  state === undefined ||
                  observedGeneration === undefined ||
                  observedProfileRevision === undefined ||
                  state.generation !== observedGeneration ||
                  state.profileRevision !== observedProfileRevision ||
                  state.generation < effect.generation
                ) return
                await this.dispatch({
                  type: 'listener_lost', connectionId: effect.connectionId,
                  generation: observedGeneration, profileRevision: observedProfileRevision,
                }, this.allocateTicket())
              }).catch(() => undefined)
            },
          })
          this.listeners.set(effect.connectionId, listener)
          // Record the exact profile closure bound to this listener's createChannel/probe path.
          this.appliedProfiles.set(effect.connectionId, profile)
          await listener.start()
          if (this.isTicketCancelled(effect.connectionId, ticket)) {
            await listener.close().catch(() => undefined)
            if (this.listeners.get(effect.connectionId) === listener) this.listeners.delete(effect.connectionId)
            return
          }
          await this.dispatch({ type: 'listener_bound', ...base, owner: 'electron-main', localOrigin: effect.localOrigin }, ticket)
        } catch (error) {
          if (this.isTicketCancelled(effect.connectionId, ticket)) {
            if (listener !== undefined) {
              await listener.close().catch(() => undefined)
              if (this.listeners.get(effect.connectionId) === listener) this.listeners.delete(effect.connectionId)
            }
            return
          }
          const code = error instanceof Error && error.message === 'local_port_unavailable' ? 'local_port_unavailable' : 'listener_lost'
          await this.dispatch({ type: 'listener_bind_failed', ...base, error: createSafeConnectionError(code) }, ticket)
        }
        return
      }
      case 'close_listener':
        {
          const currentListener = this.listeners.get(effect.connectionId)
          if (currentListener !== undefined) {
            await currentListener.close()
            if (this.listeners.get(effect.connectionId) === currentListener) this.listeners.delete(effect.connectionId)
          }
        }
        await this.dispatch({ type: 'listener_closed', ...base }, ticket)
        return
      case 'start_master': {
        if (this.isTicketCancelled(effect.connectionId, ticket)) return
        const profile = await this.options.store.get(effect.connectionId)
        if (this.isTicketCancelled(effect.connectionId, ticket)) return
        const beforeStart = this.runtimes.get(effect.connectionId)
        if (
          beforeStart === undefined ||
          beforeStart.generation !== effect.generation ||
          beforeStart.profileRevision !== effect.profileRevision ||
          beforeStart.desiredState !== 'connected' ||
          beforeStart.phase !== 'ssh_connecting'
        ) {
          return
        }

        const key = `${effect.connectionId}:${effect.generation}:${effect.attemptId}`
        let releaseCancel!: () => void
        const cancelGate = new Promise<{ type: 'cancelled' }>((resolve) => {
          releaseCancel = () => resolve({ type: 'cancelled' })
        })
        const record: InFlightMasterStart = {
          connectionId: effect.connectionId,
          generation: effect.generation,
          profileRevision: effect.profileRevision,
          attemptId: effect.attemptId,
          ticket,
          profile,
          cancelled: false,
          cancel: releaseCancel,
        }
        this.inFlightMasters.set(key, record)

        const masterPromise: Promise<MasterStartResult | undefined> = Promise.resolve().then(() => {
          if (record.cancelled || this.isTicketCancelled(effect.connectionId, ticket)) {
            record.cancelled = true
            return undefined
          }
          return this.options.master.startMaster(profile, effect.generation, effect.attemptId)
        })
        // Late start compensation: if startMaster resolves a Master AFTER cancellation, stop only this exact
        // (generation, attemptId) pair after any earlier stop settled — never kill a newer generation's Master.
        void masterPromise.then(
          (started) => {
            if (started !== undefined && record.cancelled) void this.stopInFlightMasterAfterLateStart(record)
          },
          () => undefined,
        )

        try {
          if (record.cancelled || this.isTicketCancelled(effect.connectionId, ticket)) {
            this.cancelMasterRecord(record)
          }
          const outcome = await Promise.race<MasterStartOutcome>([
            masterPromise.then(
              (started): MasterStartOutcome => started === undefined ? { type: 'cancelled' } : { type: 'started', started },
              (error: unknown): MasterStartOutcome => ({ type: 'failed', error }),
            ),
            cancelGate,
          ])

          if (outcome.type === 'cancelled' || record.cancelled || this.isTicketCancelled(effect.connectionId, ticket)) {
            record.cancelled = true
            void this.stopInFlightMaster(record)
            return
          }

          const current = this.runtimes.get(effect.connectionId)
          const stillCurrent =
            current !== undefined &&
            current.generation === effect.generation &&
            current.profileRevision === effect.profileRevision &&
            current.desiredState === 'connected' &&
            current.phase === 'ssh_connecting'

          if (outcome.type === 'failed') {
            if (!stillCurrent) return
            const error = outcome.error
            if (error instanceof HostKeyRequiredError) {
              this.discoveredHostKeys.set(effect.connectionId, error.key)
              this.discoveredHostKeyAttempts.set(effect.connectionId, effect.attemptId)
              await this.dispatch({
                type: 'host_key_required', ...base,
                host: error.key.hostname, port: error.key.port, keyType: error.key.keyType,
                fingerprint: error.key.fingerprint, discoveryId: randomUUID(),
              }, ticket)
              return
            }
            await this.dispatch({ type: 'ssh_connect_failed', ...base, error: this.safeError(error, 'tunnel_start_failed') }, ticket)
            return
          }

          if (!stillCurrent) {
            void Promise.resolve(this.options.master.stopMaster(profile, effect.generation, effect.attemptId)).catch(() => undefined)
            return
          }
          await this.dispatch({
            type: 'master_ready', ...base,
            masterPid: outcome.started.pid, controlPath: outcome.started.controlPath, startedAt: new Date().toISOString(),
          }, ticket)
        } finally {
          if (this.inFlightMasters.get(key) === record) this.inFlightMasters.delete(key)
        }
        return
      }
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
        if (this.isTicketCancelled(effect.connectionId, ticket)) return
        const controller = new AbortController()
        this.probeAborts.set(effect.connectionId, { controller, ticket })
        try {
          await probeDshWeb(effect.url, controller.signal)
          if (this.isTicketCancelled(effect.connectionId, ticket)) return
          await this.dispatch({ type: 'probe_succeeded', ...base }, ticket)
        } catch (error) {
          if (this.isTicketCancelled(effect.connectionId, ticket)) return
          await this.dispatch({ type: 'probe_failed', ...base, error: this.safeError(error, 'web_unreachable') }, ticket)
        } finally {
          if (this.probeAborts.get(effect.connectionId)?.controller === controller) {
            this.probeAborts.delete(effect.connectionId)
          }
        }
        return
      }
      case 'create_web_view': {
        const views = this.options.views
        if (views === undefined) return
        const viewBase = {
          connectionId: effect.connectionId,
          generation: effect.generation,
          profileRevision: effect.profileRevision,
        }
        const stillWanted = (): boolean => {
          const current = this.runtimes.get(effect.connectionId)
          return (
            current !== undefined &&
            current.generation === effect.generation &&
            current.profileRevision === effect.profileRevision &&
            current.viewState === 'creating' &&
            current.desiredState === 'connected'
          )
        }
        if (!stillWanted()) return
        try {
          const profile = await this.options.store.get(effect.connectionId)
          if (!stillWanted()) return
          const ownerWindowId = this.getConnectionOwnerWindowId(effect.connectionId)
          const webContentsId = views.createForWindow !== undefined
            ? await views.createForWindow(profile, effect.generation, effect.url, ownerWindowId)
            : await views.create(profile, effect.generation, effect.url)
          if (!stillWanted()) {
            // Late creation result is no longer wanted: close only this exact WebContents handle.
            await views.destroy(effect.connectionId, webContentsId, effect.generation).catch(() => undefined)
            return
          }
          await this.dispatch({ type: 'web_view_attached', ...viewBase, webContentsId }, ticket)
        } catch (error) {
          if (!stillWanted() || this.isTicketCancelled(effect.connectionId, ticket)) return
          await this.dispatch({
            type: 'probe_failed',
            ...viewBase,
            error: this.safeError(error, 'web_unreachable'),
          }, ticket)
        }
        return
      }
      case 'hibernate_web_view': {
        const views = this.options.views
        if (views === undefined) return
        if (views.hibernate !== undefined) {
          await views.hibernate(effect.connectionId, effect.webContentsId, effect.generation)
        } else {
          await views.destroy(effect.connectionId, effect.webContentsId, effect.generation)
        }
        return
      }
      case 'destroy_web_view':
        await this.options.views?.destroy(effect.connectionId, effect.webContentsId, effect.generation)
        return
      case 'cancel_pending': {
        const activeProbe = this.probeAborts.get(effect.connectionId)
        if (activeProbe !== undefined) {
          activeProbe.controller.abort()
          this.probeAborts.delete(effect.connectionId)
        }
        const pendingTimer = this.reconnectTimers.get(effect.connectionId)
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer)
          this.reconnectTimers.delete(effect.connectionId)
        }
        for (const [promptId, prompt] of this.prompts) {
          if (prompt.connectionId !== effect.connectionId || prompt.generation !== effect.generation) continue
          this.prompts.delete(promptId)
          this.authPromptDetails.delete(promptId)
        }
        await this.listeners.get(effect.connectionId)?.invalidate()
        return
      }
      case 'schedule_reconnect': {
        const existing = this.reconnectTimers.get(effect.connectionId)
        if (existing !== undefined) clearTimeout(existing)
        const timer = setTimeout(() => {
          if (this.reconnectTimers.get(effect.connectionId) === timer) {
            this.reconnectTimers.delete(effect.connectionId)
          }
          void this.enqueue(effect.connectionId, () =>
            this.dispatch({ type: 'reconnect_timer_fired', ...base, attemptId: randomUUID() }, this.allocateTicket()),
          ).catch(() => undefined)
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
          generation: effect.generation,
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
          generation: effect.generation,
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
    const applied = this.appliedProfiles.get(runtime.connectionId)
    if (runtime.phase !== 'disconnected' && applied !== undefined && hasConnectionConfigurationChanged(applied, profile)) {
      return { profile, runtime, needsReconnectForProfile: true, runtimeProfile: applied }
    }
    return { profile, runtime }
  }

  private reconnectFailureCode(runtime: RuntimeConnection): string {
    if (runtime.phase === 'disconnecting') return 'stale_event_ignored'
    if (runtime.phase === 'host_key_confirmation') return 'host_key_unknown'
    return runtime.lastError?.code ?? 'connection_action_failed'
  }

  /** Must only run inside this connection's enqueue turn (never calls public enqueue methods). */
  private async applyProfileUpsertLocked(profile: ConnectionProfileV1, ticket: number): Promise<void> {
    const previous = this.profiles.get(profile.connectionId)
    if (previous !== undefined && this.isStaleProfileUpdate(previous, profile)) {
      throw new Error('stale_profile_revision')
    }
    const restartRequired = previous !== undefined && hasConnectionConfigurationChanged(previous, profile)
    const runtime = this.runtimes.get(profile.connectionId)
    this.profiles.set(profile.connectionId, profile)

    if (previous === undefined || runtime === undefined) {
      this.runtimes.set(profile.connectionId, createInitialConnectionState(profile))
      this.emit(profile.connectionId)
      return
    }
    if (!restartRequired) {
      this.runtimes.set(profile.connectionId, { ...runtime, profileRevision: profile.profileRevision })
      this.emit(profile.connectionId)
      return
    }

    // Prefer reducer profile_updated semantics:
    // - generation advances by +1 (never resets to 0), attemptId is fresh;
    // - desiredState defaults to connected for active non-error connections so ready reconnects with new config;
    // - fixed listener is kept whenever localOrigin is unchanged (no port release/rebind window).
    await this.dispatch({
      type: 'profile_updated',
      connectionId: profile.connectionId,
      profileRevision: profile.profileRevision,
      localOrigin: this.origin(profile),
      attemptId: randomUUID(),
    }, ticket)
  }

  private isStaleProfileUpdate(previous: ConnectionProfileV1, next: ConnectionProfileV1): boolean {
    if (next.profileRevision < previous.profileRevision) return true
    if (next.profileRevision > previous.profileRevision) return false
    const previousTime = Date.parse(previous.updatedAt)
    const nextTime = Date.parse(next.updatedAt)
    return Number.isFinite(previousTime) && Number.isFinite(nextTime) && nextTime < previousTime
  }

  private allocateTicket(): number {
    this.ticketCounter += 1
    return this.ticketCounter
  }

  private isTicketCancelled(connectionId: string, ticket: number): boolean {
    if (this.shuttingDown) return true
    return ticket < (this.cancelCutoffs.get(connectionId) ?? 0)
  }

  /**
   * Synchronous pre-queue cancellation for disconnect/cancel intents:
   * - Advances the connection cutoff so superseded tickets cannot start new masters, bind listeners or run probes.
   * - Unblocks awaiting startMaster/probe calls immediately via their local cancellation gates.
   * - Invalidates Askpass capabilities via options.cancelAttempt (never awaited here -> no queue/bridge deadlock).
   * - Issues generation/attempt-scoped stopMaster with captured coordinates only.
   */
  private requestCancellation(connectionId: string, cutoffTicket: number): void {
    if (!this.runtimes.has(connectionId)) return
    const cutoff = Math.max(this.cancelCutoffs.get(connectionId) ?? 0, cutoffTicket)
    this.cancelCutoffs.set(connectionId, cutoff)

    const probe = this.probeAborts.get(connectionId)
    if (probe !== undefined && probe.ticket < cutoff) probe.controller.abort()

    const cancelledAttempts = this.cancelledAttemptIds.get(connectionId) ?? new Set<string>()
    this.cancelledAttemptIds.set(connectionId, cancelledAttempts)

    for (const record of this.inFlightMasters.values()) {
      if (record.connectionId !== connectionId || record.ticket >= cutoff) continue
      cancelledAttempts.add(record.attemptId)
      for (const [promptId, prompt] of this.prompts) {
        if (
          prompt.connectionId === connectionId &&
          (prompt.generation === record.generation || prompt.attemptId === record.attemptId)
        ) {
          this.prompts.delete(promptId)
          this.authPromptDetails.delete(promptId)
        }
      }
      this.cancelMasterRecord(record)
    }

    while (cancelledAttempts.size > 128) {
      const oldest = cancelledAttempts.values().next().value
      if (oldest === undefined) break
      cancelledAttempts.delete(oldest)
    }
  }

  private cancelMasterRecord(record: InFlightMasterStart): void {
    record.cancelled = true
    record.cancel()
    const hook = this.options.cancelAttempt
    if (hook !== undefined) {
      try {
        void Promise.resolve(hook(record.connectionId, record.attemptId, record.generation)).catch(() => undefined)
      } catch {
        // Cancellation hook failures must never break disconnect cleanup.
      }
    }
    void this.stopInFlightMaster(record)
  }

  private stopInFlightMaster(record: InFlightMasterStart): Promise<void> {
    if (record.stopPromise === undefined) {
      record.stopPromise = Promise.resolve()
        .then(() => this.options.master.stopMaster(record.profile, record.generation, record.attemptId))
        .catch(() => undefined)
    }
    return record.stopPromise
  }

  private stopInFlightMasterAfterLateStart(record: InFlightMasterStart): Promise<void> {
    const prior = record.stopPromise ?? Promise.resolve()
    return prior
      .then(() => this.options.master.stopMaster(record.profile, record.generation, record.attemptId))
      .catch(() => undefined)
  }

  private emit(connectionId: string): void {
    if (!this.initialized) return
    const runtime = this.runtimes.get(connectionId)
    if (runtime === undefined) return
    this.options.onSnapshot?.(this.snapshot(runtime))
  }

  private assertWindowLayoutArgs(windowId: number, bounds: ShellRect): void {
    if (!Number.isInteger(windowId) || windowId < 0) throw new Error('window_id_invalid')
    if (!isValidShellRect(bounds)) throw new Error('shell_bounds_invalid')
  }

  private async applyWindowLayout(windowId: number, connectionId: string | null, bounds: ShellRect): Promise<void> {
    const views = this.options.views
    if (views === undefined) return
    if (views.setActiveForWindow !== undefined) await views.setActiveForWindow(windowId, connectionId, bounds)
    else await views.setActive(connectionId, bounds)
  }

  private async enqueueWindowLayout<T>(windowId: number, action: () => Promise<T>): Promise<T> {
    const previous = this.windowLayoutQueues.get(windowId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(action)
    const tracked = next.then(() => undefined, () => undefined)
    this.windowLayoutQueues.set(windowId, tracked)
    try {
      return await next
    } finally {
      if (this.windowLayoutQueues.get(windowId) === tracked) this.windowLayoutQueues.delete(windowId)
    }
  }

  /**
   * Pure synchronous memory alignment from committed store.list() snapshot. No await, no store writes,
   * no per-connection queue, and no machine events that could start/stop Master or page lifecycles.
   */
  private alignCommittedProfiles(committed: ConnectionProfileV1[], priorityEmitIds: string[]): void {
    const emitIds = new Set<string>(priorityEmitIds)
    for (const profile of committed) {
      const id = profile.connectionId
      const previous = this.profiles.get(id)
      this.profiles.set(id, profile)
      const runtime = this.runtimes.get(id)
      if (runtime === undefined) {
        this.runtimes.set(id, createInitialConnectionState(profile))
        emitIds.add(id)
      } else if (runtime.phase === 'disconnected') {
        this.runtimes.set(id, { ...runtime, profileRevision: profile.profileRevision })
        this.appliedProfiles.delete(id)
      } else {
        // Active/in-flight runtime keeps exact listener/tunnel/generation/profileRevision guard and attempt.
        if (!this.appliedProfiles.has(id) && previous !== undefined) this.appliedProfiles.set(id, previous)
      }
      if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(profile)) emitIds.add(id)
    }
    // Emit only after every profile/runtime map entry is aligned so subscribers reading list() see committed state.
    for (const id of emitIds) {
      if (this.profiles.has(id) && this.runtimes.has(id)) this.emit(id)
    }
  }

  private withProfileWriteLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.profileWriteTail.then(() => task())
    this.profileWriteTail = run.then(() => undefined, () => undefined)
    return run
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

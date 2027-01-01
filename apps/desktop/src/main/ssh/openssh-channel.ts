import { randomUUID } from 'node:crypto'
import { PassThrough, Readable, Writable } from 'node:stream'
import type { MasterAdapter, MasterStartResult } from '../connection/connection-service.js'
import { isValidConfigPath, type ConnectionProfileV1 } from '../../shared/profile.js'
import { isSafeErrorCode, type SafeErrorCode } from '../../shared/connection.js'
import type { SupervisorChannel } from './loopback-listener.js'
import {
  defaultSystemKnownHostsPath,
  prepareProxyJumpHome,
  proxyJumpHomeConfigPath,
  removeProxyJumpHome,
} from './proxy-jump.js'
import {
  FRAME_KIND,
  SupervisorClient,
  SupervisorClientError,
  remapSupervisorError,
  type ChannelExitEvent,
  type ChannelFrameTransport,
  type MasterExitEvent,
  type SupervisorClientOptions,
  type SupervisorExitInfo,
} from './supervisor-client.js'

export type { MasterExitEvent } from './supervisor-client.js'

const DEFAULT_STDOUT_HWM = 64 * 1024
const DEFAULT_EXIT_FALLBACK_MS = 2_000
const DEFAULT_KILL_FLUSH_TIMEOUT_MS = 500
const EMPTY_PAYLOAD = Buffer.alloc(0)
const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

type StreamCallback = (error?: Error | null) => void

class ChannelStdin extends Writable {
  private closedByPeer = false

  constructor(
    private readonly writeImpl: (chunk: Buffer, callback: StreamCallback) => void,
    private readonly finalImpl: (callback: StreamCallback) => void,
  ) {
    super({ highWaterMark: DEFAULT_STDOUT_HWM, decodeStrings: true, autoDestroy: true, emitClose: true })
  }

  markPeerClosed(): void {
    this.closedByPeer = true
  }

  get isClosedByPeer(): boolean {
    return this.closedByPeer
  }

  override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: StreamCallback): void {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
    if (this.closedByPeer) {
      callback()
      return
    }
    this.writeImpl(buffer, callback)
  }

  override _final(callback: StreamCallback): void {
    if (this.closedByPeer) {
      callback()
      return
    }
    this.finalImpl(callback)
  }
}

class ChannelStdout extends Readable {
  private pending: Buffer[] = []
  private pendingBytes = 0
  private remoteEof = false
  private eofPushed = false
  private pumping = false
  private throttled = false

  constructor(
    private readonly reportPending: (pendingBytes: number) => void,
    highWaterMark: number = DEFAULT_STDOUT_HWM,
  ) {
    super({ highWaterMark, emitClose: true, autoDestroy: true })
  }

  override _read(_size: number): void {
    this.throttled = false
    this.pump()
  }

  enqueue(payload: Buffer): void {
    if (this.eofPushed || this.destroyed || this.remoteEof || payload.byteLength === 0) return
    this.pending.push(payload)
    this.pendingBytes += payload.byteLength
    this.pump()
  }

  markRemoteEof(): void {
    this.remoteEof = true
    this.pump()
  }

  fail(error: Error): void {
    if (this.destroyed) return
    this.pending = []
    this.pendingBytes = 0
    this.remoteEof = true
    this.eofPushed = true
    if (this.readableEnded) {
      this.destroy()
    } else {
      this.destroy(error)
    }
    this.reportPending(0)
  }

  closeNow(): void {
    if (this.destroyed) return
    this.pending = []
    this.pendingBytes = 0
    this.remoteEof = true
    this.eofPushed = true
    this.destroy()
    this.reportPending(0)
  }

  private pump(): void {
    if (this.pumping) return
    this.pumping = true
    try {
      while (!this.eofPushed && !this.destroyed && !this.throttled && this.pending.length > 0) {
        const chunk = this.pending.shift()
        if (chunk === undefined) break
        this.pendingBytes = Math.max(0, this.pendingBytes - chunk.byteLength)
        const canContinue = this.push(chunk)
        if (!canContinue) this.throttled = true
      }
      if (!this.eofPushed && !this.destroyed && this.remoteEof && this.pending.length === 0) {
        this.eofPushed = true
        this.push(null)
      }
    } finally {
      this.pumping = false
      this.reportPending(this.pendingBytes)
    }
  }
}

export interface OpenSshChannelOptions {
  channelHandle: number
  attemptId: string
  channelId: string
  generation: number
  transport: ChannelFrameTransport
  stdoutHighWaterMark?: number
  /** Grace period after JSONL `channel_exit` to receive UDS CLOSE before local EOF cleanup. */
  exitFallbackMs?: number
  /** Upper bound on waiting for CLOSE write flush inside `kill()`. */
  killFlushTimeoutMs?: number
  onClosed?: (channel: OpenSshChannel) => void
}

/**
 * SupervisorChannel wrapper around a bridge channelHandle. Never creates OS pipes
 * itself; stdin/stdout map to DATA/EOF/CLOSE frames and stderr is an empty Readable
 * that ends on termination (supervisor drains & classifies stderr natively and never
 * forwards raw stderr bytes, README §4.4/§6).
 */
export class OpenSshChannel implements SupervisorChannel {
  readonly channelHandle: number
  readonly attemptId: string
  readonly channelId: string
  readonly generation: number
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable

  private readonly stdinStream: ChannelStdin
  private readonly stdoutStream: ChannelStdout
  private readonly stderrStream: PassThrough
  private readonly transport: ChannelFrameTransport
  private readonly exitFallbackMs: number
  private readonly killFlushTimeoutMs: number
  private readonly onClosedCallback?: (channel: OpenSshChannel) => void

  private stdinEofSent = false
  private closeFrameSent = false
  private peerClosed = false
  private killing = false
  private notifiedClosed = false
  private exitFallbackTimer: NodeJS.Timeout | null = null
  private killPromise: Promise<void> | null = null
  private exitEventValue: ChannelExitEvent | undefined
  childPid?: number

  constructor(options: OpenSshChannelOptions) {
    this.channelHandle = options.channelHandle
    this.attemptId = options.attemptId
    this.channelId = options.channelId
    this.generation = options.generation
    this.transport = options.transport
    this.exitFallbackMs = options.exitFallbackMs ?? DEFAULT_EXIT_FALLBACK_MS
    this.killFlushTimeoutMs = options.killFlushTimeoutMs ?? DEFAULT_KILL_FLUSH_TIMEOUT_MS
    if (options.onClosed !== undefined) this.onClosedCallback = options.onClosed

    this.stdinStream = new ChannelStdin(
      (chunk, callback) => this.handleStdinWrite(chunk, callback),
      (callback) => this.handleStdinFinal(callback),
    )
    this.stdoutStream = new ChannelStdout(
      (pendingBytes) => this.transport.reportChannelPending(this.channelHandle, pendingBytes),
      options.stdoutHighWaterMark,
    )
    this.stderrStream = new PassThrough()

    // Internal safety listeners: a late EPIPE/stream error can never crash Electron Main
    // when an external consumer omitted an error listener. External listeners still fire.
    this.stdinStream.on('error', () => undefined)
    this.stdoutStream.on('error', () => undefined)
    this.stderrStream.on('error', () => undefined)

    this.stdin = this.stdinStream
    this.stdout = this.stdoutStream
    this.stderr = this.stderrStream
  }

  get exitEvent(): ChannelExitEvent | undefined {
    return this.exitEventValue
  }

  get closed(): boolean {
    return this.notifiedClosed || this.peerClosed
  }

  markStarted(pid: number): void {
    this.childPid = pid
  }

  // --- BridgeChannelEndpoint callbacks (invoked by SupervisorClient) ---

  onDataFrame(payload: Buffer): void {
    this.stdoutStream.enqueue(payload)
  }

  onEofFrame(): void {
    // Half-close from remote: stdout ends, stdin stays writable until CLOSE/kill.
    this.stdoutStream.markRemoteEof()
  }

  onCloseFrame(): void {
    this.peerClosed = true
    this.clearExitFallbackTimer()
    this.stdoutStream.markRemoteEof()
    this.endStderr()
    this.stdinStream.markPeerClosed()
    this.transport.unregisterChannel(this.channelHandle)
    this.notifyClosedOnce()
  }

  onErrorFrame(code: string): void {
    this.peerClosed = true
    this.clearExitFallbackTimer()
    const safeCode: SafeErrorCode = isSafeErrorCode(code) ? code : 'ssh_channel_failed'
    const error = new SupervisorClientError(safeCode, code.slice(0, 128))
    this.endStderr()
    this.stdinStream.markPeerClosed()
    this.stdoutStream.fail(error)
    this.transport.unregisterChannel(this.channelHandle)
    this.notifyClosedOnce()
  }

  onChannelExit(event: ChannelExitEvent): void {
    this.exitEventValue = event
    this.endStderr()
    if (this.notifiedClosed || this.exitFallbackTimer !== null) return
    // Cross-fd note: UDS EOF/CLOSE and stdout JSONL channel_exit travel on separate
    // sockets. Never drop stdout bytes on channel_exit; only apply a bounded fallback
    // timer in case CLOSE never arrives (e.g. bridge_lost / send_close=false).
    this.exitFallbackTimer = setTimeout(() => {
      this.exitFallbackTimer = null
      if (this.notifiedClosed) return
      this.peerClosed = true
      this.stdoutStream.markRemoteEof()
      this.stdinStream.markPeerClosed()
      this.transport.unregisterChannel(this.channelHandle)
      this.notifyClosedOnce()
    }, this.exitFallbackMs)
    this.exitFallbackTimer.unref()
  }

  onBridgeLost(error: Error): void {
    this.peerClosed = true
    this.clearExitFallbackTimer()
    this.stdinStream.markPeerClosed()
    this.endStderr()
    this.stdoutStream.fail(error)
    this.transport.unregisterChannel(this.channelHandle)
    this.notifyClosedOnce()
  }

  // --- Local teardown ---

  kill(): Promise<void> {
    if (this.killPromise !== null) return this.killPromise
    this.killPromise = new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, this.killFlushTimeoutMs)
      timer.unref()

      this.killing = true
      this.clearExitFallbackTimer()
      // Unregister first so any late DATA/CLOSE arriving while CLOSE is in flight is ignored.
      this.transport.unregisterChannel(this.channelHandle, this)
      this.stdinStream.destroy()
      this.stdoutStream.closeNow()
      this.endStderr()
      this.notifyClosedOnce()

      const sent = this.sendCloseOnce((error?: Error | null) => {
        void error
        finish()
      })
      if (!sent) finish()
    })
    return this.killPromise
  }

  /** Local-only cleanup for a failed `start_channel` (sends no CLOSE frame). */
  disposeLocal(): void {
    if (this.notifiedClosed) return
    this.killing = true
    this.peerClosed = true
    this.clearExitFallbackTimer()
    this.transport.unregisterChannel(this.channelHandle, this)
    if (!this.stdinStream.destroyed) this.stdinStream.destroy()
    this.stdoutStream.closeNow()
    this.endStderr()
    this.notifyClosedOnce()
  }

  private handleStdinWrite(chunk: Buffer, callback: StreamCallback): void {
    if (this.stdinEofSent || this.peerClosed || this.killing) {
      callback()
      return
    }
    if (!this.transport.isReadyForChannelWrite()) {
      callback(new SupervisorClientError('tunnel_lost', 'channel_bridge_unavailable'))
      return
    }
    this.transport.writeChannelData(this.channelHandle, chunk, (error?: Error) => {
      callback(error ?? null)
    })
  }

  private handleStdinFinal(callback: StreamCallback): void {
    if (this.stdinEofSent) {
      callback()
      return
    }
    this.stdinEofSent = true
    if (this.peerClosed || this.killing || !this.transport.isReadyForChannelWrite()) {
      callback()
      return
    }
    this.transport.writeChannelControl(FRAME_KIND.EOF, this.channelHandle, EMPTY_PAYLOAD, (error?: Error) => {
      callback(error ?? null)
    })
  }

  private sendCloseOnce(callback?: StreamCallback): boolean {
    if (this.closeFrameSent || this.peerClosed) {
      if (callback !== undefined) queueMicrotask(() => callback())
      return false
    }
    this.closeFrameSent = true
    if (!this.transport.isReadyForChannelWrite()) {
      if (callback !== undefined) queueMicrotask(() => callback())
      return false
    }
    if (callback !== undefined) {
      this.transport.writeChannelControl(FRAME_KIND.CLOSE, this.channelHandle, EMPTY_PAYLOAD, (error?: Error) => {
        callback(error ?? null)
      })
    } else {
      this.transport.writeChannelControl(FRAME_KIND.CLOSE, this.channelHandle, EMPTY_PAYLOAD)
    }
    return true
  }

  private endStderr(): void {
    if (!this.stderrStream.writableEnded) this.stderrStream.end()
  }

  private clearExitFallbackTimer(): void {
    if (this.exitFallbackTimer !== null) {
      clearTimeout(this.exitFallbackTimer)
      this.exitFallbackTimer = null
    }
  }

  private notifyClosedOnce(): void {
    if (this.notifiedClosed) return
    this.notifiedClosed = true
    this.transport.reportChannelPending(this.channelHandle, 0)
    if (this.onClosedCallback !== undefined) {
      try {
        this.onClosedCallback(this)
      } catch {
        // Callback isolation.
      }
    }
  }
}

export interface ResolvedAskpassOptions {
  askpassPath: string
  askpassCapability?: string
}

export interface OpenSshMasterAdapterOptions {
  client?: SupervisorClient
  supervisor?: SupervisorClientOptions
  systemKnownHostsPath?: string
  appKnownHostsPath?: string
  globalKnownHostsPath?: string
  /** Static Askpass helper path (used for password auth, or private_key passphrase when present). */
  askpassPath?: string
  askpassCapability?: string | ((attemptId: string) => string | undefined)
  /** Dynamic per-attempt Askpass resolver (overrides askpassPath/askpassCapability when it returns a value). */
  resolveAskpass?: (profile: ConnectionProfileV1, attemptId: string) => ResolvedAskpassOptions | undefined
  masterReadyTimeoutMs?: number
  masterCheckIntervalMs?: number
  checkTimeoutMs?: number
  startCommandTimeoutMs?: number
  stopCommandTimeoutMs?: number
  channelCommandTimeoutMs?: number
  channelExitFallbackMs?: number
  onMasterExit?: (event: MasterExitEvent) => void
}

interface MasterSession {
  attemptId: string
  generation: number
  connectionId: string
  pid: number
  controlPath: string
  stopping: boolean
  exitEvent: MasterExitEvent | null
}

interface StartMasterResultPayload {
  pid: number
  controlPath: string
}

/**
 * MasterAdapter backed by ssh-supervisor (ControlMaster owned by supervisor,
 * `-W` channels multiplexed over the UDS frame bridge).
 */
export class OpenSshMasterAdapter implements MasterAdapter {
  readonly client: SupervisorClient

  private readonly options: OpenSshMasterAdapterOptions
  private readonly masterExitListeners = new Set<(event: MasterExitEvent) => void>()
  private primaryMasterExitListener?: (event: MasterExitEvent) => void
  private readonly sessions = new Map<string, MasterSession>()
  private readonly attemptChannels = new Map<string, Set<OpenSshChannel>>()
  private readonly attemptHomes = new Map<string, { generation: number; homePath: string }>()
  private shutdownPromise: Promise<void> | null = null

  constructor(options: OpenSshMasterAdapterOptions = {}) {
    this.options = options
    this.client = options.client ?? new SupervisorClient(options.supervisor)
    if (options.onMasterExit !== undefined) this.primaryMasterExitListener = options.onMasterExit
    this.client.on('masterExit', (event: MasterExitEvent) => {
      this.handleMasterExitEvent(event)
    })
    this.client.on('supervisorExit', (info: SupervisorExitInfo) => {
      this.handleSupervisorExit(info)
    })
  }

  /** Subscribe to master exit events; returns an unsubscribe function. */
  onMasterExit(listener: (event: MasterExitEvent) => void): () => void {
    this.masterExitListeners.add(listener)
    return () => {
      this.masterExitListeners.delete(listener)
    }
  }

  /** Sets/replaces the primary callback (also configurable via constructor onMasterExit). */
  setOnMasterExit(listener: ((event: MasterExitEvent) => void) | undefined): void {
    this.primaryMasterExitListener = listener
  }

  async startMaster(
    profile: ConnectionProfileV1,
    generation: number,
    attemptId: string,
    homePath?: string,
  ): Promise<MasterStartResult> {
    if (!isValidOpaqueId(attemptId) || !Number.isInteger(generation) || generation < 0) {
      throw new SupervisorClientError('profile_invalid', 'profile_invalid')
    }

    if (homePath !== undefined && (!isValidConfigPath(homePath) || homePath === '/')) {
      throw new SupervisorClientError('profile_invalid', 'profile_invalid')
    }

    if (homePath !== undefined) {
      await this.cleanupAttemptHome(attemptId)
      const systemKh = this.options.systemKnownHostsPath ?? defaultSystemKnownHostsPath()
      await prepareProxyJumpHome({
        homePath,
        ...(profile.ssh.configPath !== undefined ? { configPath: profile.ssh.configPath } : {}),
        systemKnownHostsPath: systemKh,
        ...(this.options.appKnownHostsPath !== undefined && this.options.appKnownHostsPath !== systemKh
          ? { appKnownHostsPath: this.options.appKnownHostsPath }
          : {}),
        ...(this.options.globalKnownHostsPath !== undefined
          ? { globalKnownHostsPath: this.options.globalKnownHostsPath }
          : {}),
      })
      this.attemptHomes.set(attemptId, { generation, homePath })
    }

    try {
      await this.ensureClientStarted()
      const params = this.buildStartMasterParams(profile, generation, attemptId, homePath)

      const previous = this.sessions.get(attemptId)
      if (previous !== undefined) {
        for (const ch of this.attemptChannels.get(attemptId) ?? []) void ch.kill()
      }

      const session: MasterSession = {
        attemptId,
        generation,
        connectionId: profile.connectionId,
        pid: 0,
        controlPath: '',
        stopping: false,
        exitEvent: null,
      }
      this.sessions.set(attemptId, session)

      let started: unknown
      try {
        started = await this.client.sendRequest(
          'start_master',
          params,
          this.options.startCommandTimeoutMs ?? 15_000,
        )
      } catch (error) {
        if (this.sessions.get(attemptId) === session) this.sessions.delete(attemptId)
        throw remapSupervisorError(error, 'start', 'tunnel_start_failed')
      }

      const parsed = parseStartMasterResult(started)
      if (parsed === null) {
        await this.bestEffortStopAttempt(attemptId, generation)
        if (this.sessions.get(attemptId) === session) this.sessions.delete(attemptId)
        throw new SupervisorClientError('tunnel_start_failed', 'protocol_error')
      }
      session.pid = parsed.pid
      session.controlPath = parsed.controlPath

      return await this.waitForMasterReady(session)
    } catch (error) {
      if (homePath !== undefined) await this.cleanupAttemptHome(attemptId, generation)
      throw error
    }
  }

  async checkMaster(_profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<boolean> {
    if (!this.client.isRunning) return false
    if (!isValidOpaqueId(attemptId) || !Number.isInteger(generation) || generation < 0) return false
    const session = this.sessions.get(attemptId)
    if (session !== undefined && (session.generation !== generation || session.stopping || session.exitEvent !== null)) {
      return false
    }
    try {
      const result: unknown = await this.client.sendRequest(
        'check',
        { attemptId, generation, runOwnershipCheck: true },
        this.options.checkTimeoutMs ?? 4_000,
      )
      if (!isRecord(result)) return false
      if (result.tracked !== true || result.running !== true || result.ownershipVerified !== true) return false
      if (session !== undefined && session.pid > 0 && result.pid !== session.pid) return false
      return true
    } catch {
      return false
    }
  }

  async createChannel(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<SupervisorChannel> {
    const remoteHost = profile.remote.host
    const remotePort = profile.remote.port
    if (
      (remoteHost !== '127.0.0.1' && remoteHost !== '::1') ||
      !Number.isInteger(remotePort) ||
      remotePort < 1 ||
      remotePort > 65_535 ||
      !isValidOpaqueId(attemptId) ||
      !Number.isInteger(generation) ||
      generation < 0
    ) {
      throw new SupervisorClientError('profile_invalid', 'profile_invalid')
    }

    if (!this.client.isReady) await this.ensureClientStarted()
    const session = this.sessions.get(attemptId)
    if (session !== undefined) {
      if (session.generation !== generation) {
        throw new SupervisorClientError('stale_event_ignored', 'stale_event_ignored')
      }
      if (session.stopping || session.exitEvent !== null) {
        throw new SupervisorClientError('tunnel_lost', 'master_not_running')
      }
    }

    const handle = this.client.allocateChannelHandle()
    const channelId = `c${randomUUID().replaceAll('-', '')}`
    const channel = new OpenSshChannel({
      channelHandle: handle,
      attemptId,
      channelId,
      generation,
      transport: this.client,
      ...(this.options.channelExitFallbackMs !== undefined
        ? { exitFallbackMs: this.options.channelExitFallbackMs }
        : {}),
      onClosed: (closed) => {
        this.removeAttemptChannel(attemptId, closed)
      },
    })

    // Register handle in Map BEFORE sending start_channel to eliminate cross-fd ordering races.
    this.client.registerChannel(handle, channel)
    let channels = this.attemptChannels.get(attemptId)
    if (channels === undefined) {
      channels = new Set<OpenSshChannel>()
      this.attemptChannels.set(attemptId, channels)
    }
    channels.add(channel)

    try {
      const started: unknown = await this.client.sendRequest(
        'start_channel',
        {
          attemptId,
          channelId,
          channelHandle: handle,
          generation,
          remoteHost,
          remotePort,
        },
        this.options.channelCommandTimeoutMs ?? 15_000,
      )
      if (isRecord(started) && typeof started.pid === 'number') channel.markStarted(started.pid)
      return channel
    } catch (error) {
      channel.disposeLocal()
      this.removeAttemptChannel(attemptId, channel)
      throw remapSupervisorError(error, 'channel', 'ssh_channel_failed')
    }
  }

  async stopMaster(_profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<void> {
    const session = this.sessions.get(attemptId)
    if (session !== undefined && session.generation !== generation) {
      // Never let a stale generation stop callback kill a newer Master.
      return
    }
    if (session !== undefined) session.stopping = true

    if (this.client.isRunning && isValidOpaqueId(attemptId)) {
      try {
        await this.client.sendRequest(
          'stop',
          { attemptId, generation },
          this.options.stopCommandTimeoutMs ?? 20_000,
        )
      } catch {
        // Idempotent cleanup: stale/attempt-gone/supervisor-exit are all clean outcomes.
      }
    }

    if (this.sessions.get(attemptId) === session) this.sessions.delete(attemptId)
    await this.killLocalAttemptChannels(attemptId)
    await this.cleanupAttemptHome(attemptId, generation)
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise
    for (const session of this.sessions.values()) session.stopping = true
    this.shutdownPromise = (async () => {
      await this.client.shutdown()
      const kills: Promise<void>[] = []
      for (const channels of this.attemptChannels.values()) {
        for (const channel of channels) kills.push(channel.kill())
      }
      await Promise.allSettled(kills)
      this.attemptChannels.clear()
      this.sessions.clear()
      await this.cleanupAllAttemptHomes()
    })().catch(() => undefined)
    return this.shutdownPromise
  }

  private async cleanupAttemptHome(attemptId: string, generation?: number): Promise<void> {
    const entry = this.attemptHomes.get(attemptId)
    if (entry === undefined) return
    if (generation !== undefined && entry.generation !== generation) return
    this.attemptHomes.delete(attemptId)
    await removeProxyJumpHome(entry.homePath).catch(() => undefined)
  }

  private async cleanupAllAttemptHomes(): Promise<void> {
    const entries = [...this.attemptHomes.values()]
    this.attemptHomes.clear()
    await Promise.allSettled(entries.map(async (entry) => removeProxyJumpHome(entry.homePath)))
  }

  private async ensureClientStarted(): Promise<void> {
    try {
      await this.client.start()
    } catch (error) {
      throw remapSupervisorError(error, 'start', 'tunnel_start_failed')
    }
  }

  private buildStartMasterParams(
    profile: ConnectionProfileV1,
    generation: number,
    attemptId: string,
    isolatedHomePath?: string,
  ): Record<string, unknown> {
    const authMethod = profile.ssh.authMethod
    const params: Record<string, unknown> = {
      attemptId,
      generation,
      target: profile.ssh.target,
      port: profile.ssh.port,
      authMethod,
    }
    if (profile.connectionId.length > 0 && isValidOpaqueId(profile.connectionId)) {
      params.connectionId = profile.connectionId
    }
    if (profile.ssh.user !== undefined) params.user = profile.ssh.user
    if (profile.ssh.configPath !== undefined) {
      if (!isValidConfigPath(profile.ssh.configPath)) {
        throw new SupervisorClientError('profile_invalid', 'profile_invalid')
      }
      params.configPath = profile.ssh.configPath
    }
    if (isolatedHomePath !== undefined) {
      // Both outer Master and inner jump (which inherits outer -F) read the hardened isolated config.
      params.configPath = proxyJumpHomeConfigPath(isolatedHomePath)
      params.homePath = isolatedHomePath
      params.systemKnownHostsPath = this.options.systemKnownHostsPath ?? defaultSystemKnownHostsPath()
      if (this.options.appKnownHostsPath !== undefined) {
        params.appKnownHostsPath = this.options.appKnownHostsPath
      }
    }

    const askpass = this.resolveAskpass(profile, attemptId)
    if (authMethod === 'agent') {
      params.authMode = 'batch'
    } else if (authMethod === 'private_key') {
      const keyPath = profile.ssh.privateKeyPath
      if (typeof keyPath !== 'string' || keyPath.length === 0) {
        throw new SupervisorClientError('profile_invalid', 'profile_invalid')
      }
      params.privateKeyPath = keyPath
      if (askpass !== undefined) {
        params.askpassPath = askpass.askpassPath
        params.authMode = 'interactive'
        if (askpass.askpassCapability !== undefined) params.askpassCapability = askpass.askpassCapability
      } else {
        params.authMode = 'batch'
      }
    } else if (authMethod === 'password') {
      if (askpass === undefined) {
        throw new SupervisorClientError('profile_invalid', 'profile_invalid')
      }
      params.authMode = 'interactive'
      params.askpassPath = askpass.askpassPath
      if (askpass.askpassCapability !== undefined) params.askpassCapability = askpass.askpassCapability
    } else {
      throw new SupervisorClientError('profile_invalid', 'profile_invalid')
    }

    if (this.options.systemKnownHostsPath !== undefined) {
      params.systemKnownHostsPath = this.options.systemKnownHostsPath
    }
    if (this.options.appKnownHostsPath !== undefined) {
      params.appKnownHostsPath = this.options.appKnownHostsPath
    }
    if (this.options.globalKnownHostsPath !== undefined) {
      params.globalKnownHostsPath = this.options.globalKnownHostsPath
    }
    return params
  }

  private resolveAskpass(
    profile: ConnectionProfileV1,
    attemptId: string,
  ): ResolvedAskpassOptions | undefined {
    if (profile.ssh.authMethod === 'agent') return undefined
    if (this.options.resolveAskpass !== undefined) {
      const resolved = this.options.resolveAskpass(profile, attemptId)
      if (resolved !== undefined) {
        return resolved.askpassPath.length > 0 ? resolved : undefined
      }
    }
    const askpassPath = this.options.askpassPath
    if (askpassPath === undefined || askpassPath.length === 0) return undefined
    const rawCap = this.options.askpassCapability
    const capability = typeof rawCap === 'function' ? rawCap(attemptId) : rawCap
    const resolved: ResolvedAskpassOptions = { askpassPath }
    if (capability !== undefined && capability.length > 0) resolved.askpassCapability = capability
    return resolved
  }

  private async waitForMasterReady(session: MasterSession): Promise<MasterStartResult> {
    const timeoutMs = this.options.masterReadyTimeoutMs ?? 20_000
    const intervalMs = this.options.masterCheckIntervalMs ?? 100
    const deadline = Date.now() + timeoutMs

    for (;;) {
      if (session.exitEvent !== null) {
        throw this.errorForMasterExit(session.exitEvent, session.stopping)
      }
      if (session.stopping) {
        throw new SupervisorClientError('stale_event_ignored', 'master_stopping')
      }
      if (!this.client.isRunning) {
        throw new SupervisorClientError('tunnel_lost', 'supervisor_exited')
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        await this.bestEffortStopAttempt(session.attemptId, session.generation)
        if (this.sessions.get(session.attemptId) === session) this.sessions.delete(session.attemptId)
        throw new SupervisorClientError('ssh_timeout', 'master_ready_timeout')
      }

      let checkResult: unknown
      let checkFailed = false
      try {
        checkResult = await this.client.sendRequest(
          'check',
          { attemptId: session.attemptId, generation: session.generation, runOwnershipCheck: true },
          Math.min(this.options.checkTimeoutMs ?? 4_000, Math.max(100, remaining)),
        )
      } catch (error) {
        if (error instanceof SupervisorClientError && error.supervisorCode === 'stale_event_ignored') {
          throw new SupervisorClientError('stale_event_ignored', 'stale_event_ignored')
        }
        if (error instanceof SupervisorClientError && error.supervisorCode === 'profile_invalid') {
          throw new SupervisorClientError('profile_invalid', 'profile_invalid')
        }
        checkFailed = true
      }

      if (session.exitEvent !== null) {
        throw this.errorForMasterExit(session.exitEvent, session.stopping)
      }
      if (!checkFailed && isRecord(checkResult)) {
        if (checkResult.tracked === false || checkResult.running === false) {
          // Supervisor queues master_exit before responding to check after reaping;
          // if a fake omitted the event, still fail closed on a dead Master.
          throw new SupervisorClientError('tunnel_start_failed', 'master_exited')
        }
        if (
          checkResult.ownershipVerified === true &&
          (session.pid === 0 || checkResult.pid === undefined || checkResult.pid === session.pid)
        ) {
          if (typeof checkResult.pid === 'number') session.pid = checkResult.pid
          if (typeof checkResult.controlPath === 'string') session.controlPath = checkResult.controlPath
          if (session.pid > 0 && session.controlPath.startsWith('/')) {
            return { pid: session.pid, controlPath: session.controlPath }
          }
        }
      }

      const waitMs = Math.min(intervalMs, Math.max(1, deadline - Date.now()))
      await delay(waitMs)
    }
  }

  private errorForMasterExit(event: MasterExitEvent, intentionalStop: boolean): SupervisorClientError {
    if (intentionalStop || event.reason === 'stopped') {
      return new SupervisorClientError('stale_event_ignored', 'master_stopped')
    }
    if (event.errorCode !== null && isSafeErrorCode(event.errorCode)) {
      return new SupervisorClientError(event.errorCode, event.errorCode)
    }
    return new SupervisorClientError('tunnel_start_failed', 'master_exit')
  }

  private async bestEffortStopAttempt(attemptId: string, generation: number): Promise<void> {
    if (!this.client.isRunning) return
    try {
      await this.client.sendRequest('stop', { attemptId, generation }, 5_000)
    } catch {
      // Ignore cleanup races.
    }
  }

  private handleMasterExitEvent(event: MasterExitEvent): void {
    const session = this.sessions.get(event.attemptId)
    if (
      session !== undefined &&
      (event.generation === null || session.generation === event.generation)
    ) {
      session.exitEvent = event
      this.sessions.delete(event.attemptId)
    }
    this.notifyMasterExitListeners(event)
  }

  private handleSupervisorExit(info: SupervisorExitInfo): void {
    const active = [...this.sessions.values()]
    this.sessions.clear()
    if (info.expected) return
    for (const session of active) {
      if (session.stopping) continue
      this.notifyMasterExitListeners({
        attemptId: session.attemptId,
        generation: session.generation,
        pid: session.pid,
        code: null,
        signal: null,
        reason: 'exit',
        errorCode: 'tunnel_lost',
      })
    }
  }

  private notifyMasterExitListeners(event: MasterExitEvent): void {
    if (this.primaryMasterExitListener !== undefined) {
      try {
        this.primaryMasterExitListener(event)
      } catch {
        // Listener isolation.
      }
    }
    for (const listener of this.masterExitListeners) {
      try {
        listener(event)
      } catch {
        // Listener isolation.
      }
    }
  }

  private removeAttemptChannel(attemptId: string, channel: OpenSshChannel): void {
    const set = this.attemptChannels.get(attemptId)
    if (set === undefined) return
    set.delete(channel)
    if (set.size === 0) this.attemptChannels.delete(attemptId)
  }

  private async killLocalAttemptChannels(attemptId: string): Promise<void> {
    const channels = [...(this.attemptChannels.get(attemptId) ?? [])]
    await Promise.allSettled(channels.map(async (channel) => channel.kill()))
    this.attemptChannels.delete(attemptId)
  }
}

export { OpenSshMasterAdapter as SupervisorMasterAdapter }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidOpaqueId(value: string): boolean {
  return (
    OPAQUE_ID_RE.test(value) &&
    !value.startsWith('-') &&
    value !== '.' &&
    value !== '..' &&
    Buffer.byteLength(value, 'utf8') <= 64
  )
}

function parseStartMasterResult(value: unknown): StartMasterResultPayload | null {
  if (!isRecord(value)) return null
  const pidCandidate = typeof value.pid === 'number' ? value.pid : value.masterPid
  const controlPath = value.controlPath
  if (
    typeof pidCandidate !== 'number' ||
    !Number.isInteger(pidCandidate) ||
    pidCandidate < 1 ||
    typeof controlPath !== 'string' ||
    !controlPath.startsWith('/') ||
    Buffer.byteLength(controlPath, 'utf8') > 1_024 ||
    controlPath.includes('\0')
  ) {
    return null
  }
  return { pid: pidCandidate, controlPath }
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

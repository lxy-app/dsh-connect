import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { createConnection as createNetConnection, type Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSafeErrorCode, type SafeErrorCode } from '../../shared/connection.js'

export const SUPERVISOR_PROTOCOL_VERSION = 1 as const
export const FRAME_HEADER_BYTES = 9
export const MAX_FRAME_PAYLOAD_BYTES = 65_536
export const MAX_CONTROL_LINE_BYTES = 65_536
export const MAX_ERROR_PAYLOAD_BYTES = 128
export const MAX_HELLO_PAYLOAD_BYTES = 128
const STDERR_TAIL_BYTES = 8_192

export const FRAME_KIND = {
  DATA: 1,
  EOF: 2,
  CLOSE: 3,
  ERROR: 4,
  HELLO: 5,
  HELLO_ACK: 6,
} as const

export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND]

export interface DataFrame {
  kind: FrameKind
  channelHandle: number
  payload: Buffer
}

export interface SupervisorHello {
  type: 'hello'
  version: 1
  pid: number
  parentPid: number
  dataSocketPath: string
  dataToken: string
  maxFrameBytes: number
  maxChannels: number
  maxChannelsPerMaster: number
  maxChannelRatePerSec: number
  sigtermGraceMs: number
}

export interface SupervisorExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  expected: boolean
  error?: Error
}

export interface MasterExitEvent {
  attemptId: string
  generation: number | null
  pid: number
  code: number | null
  signal: number | null
  reason: string
  errorCode: string | null
}

export interface ChannelExitEvent {
  attemptId: string
  channelId: string
  channelHandle: number
  generation: number | null
  pid: number
  code: number | null
  signal: number | null
  reason: string
  errorCode: string | null
}

/** Receives decoded frames for a registered channelHandle from SupervisorClient. */
export interface BridgeChannelEndpoint {
  onDataFrame(payload: Buffer): void
  onEofFrame(): void
  onCloseFrame(): void
  onErrorFrame(code: string): void
  onChannelExit(event: ChannelExitEvent): void
  onBridgeLost(error: Error): void
}

/** Bridge-side services used by OpenSshChannel (implemented by SupervisorClient). */
export interface ChannelFrameTransport {
  isReadyForChannelWrite(): boolean
  writeChannelData(handle: number, data: Buffer, callback: (error?: Error) => void): void
  writeChannelControl(
    kind: FrameKind,
    handle: number,
    payload?: Uint8Array,
    callback?: (error?: Error) => void,
  ): void
  unregisterChannel(handle: number, endpoint?: BridgeChannelEndpoint): void
  reportChannelPending(handle: number, pendingBytes: number): void
  pauseBridgeReads(): void
  resumeBridgeReads(): void
}

export type SupervisorErrorContext = 'start' | 'channel' | 'check' | 'stop' | 'runtime'

export class SupervisorClientError extends Error {
  readonly code: SafeErrorCode
  readonly supervisorCode: string

  constructor(code: SafeErrorCode, supervisorCode: string = code, options?: { cause?: unknown }) {
    super(code, options)
    this.name = 'SupervisorClientError'
    this.code = code
    this.supervisorCode = supervisorCode
  }
}

export class FrameCodecError extends Error {
  readonly code = 'protocol_error' as const

  constructor() {
    super('protocol_error')
    this.name = 'FrameCodecError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isInteger(value))
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** Maps supervisor error codes (README §6.2) onto stable SafeErrorCode values. */
export function mapSupervisorErrorCode(
  supervisorCode: string,
  context: SupervisorErrorContext = 'runtime',
): SafeErrorCode {
  if (isSafeErrorCode(supervisorCode)) return supervisorCode
  switch (supervisorCode) {
    case 'attempt_not_found':
    case 'master_not_running':
      return 'tunnel_lost'
    case 'master_not_ready':
    case 'channel_bridge_unavailable':
      return 'tunnel_start_failed'
    case 'channel_not_found':
      return 'ssh_channel_failed'
    case 'channel_already_exists':
    case 'master_already_exists':
      return 'profile_invalid'
    case 'shutdown_in_progress':
      return 'stale_event_ignored'
    case 'protocol_error':
      return context === 'start' ? 'tunnel_start_failed' : 'tunnel_lost'
    default:
      if (context === 'channel') return 'ssh_channel_failed'
      if (context === 'start') return 'tunnel_start_failed'
      return 'tunnel_lost'
  }
}

/**
 * Normalizes an unknown failure into a SafeErrorCode whose `message` and `code` are
 * both the SafeErrorCode (ConnectionService.safeError checks `error.message`).
 */
export function remapSupervisorError(
  error: unknown,
  context: SupervisorErrorContext = 'runtime',
  fallback?: SafeErrorCode,
): SupervisorClientError {
  if (error instanceof SupervisorClientError) {
    if (context === 'runtime') return error
    const mapped = mapSupervisorErrorCode(error.supervisorCode, context)
    const code = error.supervisorCode === 'protocol_error' && fallback !== undefined
      ? fallback
      : mapped
    return new SupervisorClientError(code, error.supervisorCode, { cause: error })
  }
  const rawCode =
    error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined
  if (rawCode !== undefined && (isSafeErrorCode(rawCode) || KNOWN_SUPERVISOR_CODES.has(rawCode))) {
    const mapped = mapSupervisorErrorCode(rawCode, context)
    return new SupervisorClientError(mapped, rawCode, { cause: error })
  }
  const defaultFallback: SafeErrorCode =
    fallback ?? (context === 'start' ? 'tunnel_start_failed' : context === 'channel' ? 'ssh_channel_failed' : 'tunnel_lost')
  return new SupervisorClientError(defaultFallback, 'unknown_error', { cause: error })
}

const KNOWN_SUPERVISOR_CODES: ReadonlySet<string> = new Set([
  'protocol_error',
  'attempt_not_found',
  'master_not_running',
  'master_not_ready',
  'channel_not_found',
  'channel_already_exists',
  'master_already_exists',
  'channel_bridge_unavailable',
  'shutdown_in_progress',
])

function validateFrameHeader(kind: number, channel: number, payloadLength: number): asserts kind is FrameKind {
  if (
    !Number.isInteger(channel) ||
    channel < 0 ||
    channel > 0xffffffff ||
    !Number.isInteger(payloadLength) ||
    payloadLength < 0 ||
    payloadLength > MAX_FRAME_PAYLOAD_BYTES
  ) {
    throw new FrameCodecError()
  }
  switch (kind) {
    case FRAME_KIND.DATA:
      if (channel === 0 || payloadLength === 0) throw new FrameCodecError()
      return
    case FRAME_KIND.EOF:
    case FRAME_KIND.CLOSE:
      if (channel === 0 || payloadLength !== 0) throw new FrameCodecError()
      return
    case FRAME_KIND.ERROR:
      if (channel === 0 || payloadLength === 0 || payloadLength > MAX_ERROR_PAYLOAD_BYTES) throw new FrameCodecError()
      return
    case FRAME_KIND.HELLO:
      if (channel !== 0 || payloadLength === 0 || payloadLength > MAX_HELLO_PAYLOAD_BYTES) throw new FrameCodecError()
      return
    case FRAME_KIND.HELLO_ACK:
      if (channel !== 0 || payloadLength !== 0) throw new FrameCodecError()
      return
    default:
      throw new FrameCodecError()
  }
}

export function encodeFrame(kind: FrameKind, channelHandle: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const body = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
  validateFrameHeader(kind, channelHandle, body.byteLength)
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + body.byteLength)
  frame.writeUInt32BE(body.byteLength, 0)
  frame.writeUInt32BE(channelHandle, 4)
  frame[8] = kind
  body.copy(frame, FRAME_HEADER_BYTES)
  return frame
}

/** Incremental, bounded 9-byte BE frame decoder (mirrors native frames.rs). */
export class FrameDecoder {
  private chunks: Buffer[] = []
  private headIndex = 0
  private headOffset = 0
  private totalBytes = 0

  get bufferedBytes(): number {
    return this.totalBytes
  }

  push(chunk: Uint8Array): void {
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    if (incoming.byteLength === 0) return
    this.chunks.push(incoming)
    this.totalBytes += incoming.byteLength
  }

  nextFrame(): DataFrame | null {
    if (this.totalBytes < FRAME_HEADER_BYTES) return null
    const header = this.peek(FRAME_HEADER_BYTES)
    if (header === null) return null
    const length = header.readUInt32BE(0)
    const channelHandle = header.readUInt32BE(4)
    const kindByte = header[8] ?? 0
    validateFrameHeader(kindByte, channelHandle, length)
    if (this.totalBytes < FRAME_HEADER_BYTES + length) {
      return null
    }
    const whole = this.take(FRAME_HEADER_BYTES + length)
    const payload = Buffer.from(whole.subarray(FRAME_HEADER_BYTES))
    return { kind: kindByte, channelHandle, payload }
  }

  reset(): void {
    this.chunks = []
    this.headIndex = 0
    this.headOffset = 0
    this.totalBytes = 0
  }

  private peek(byteCount: number): Buffer | null {
    const first = this.chunks[this.headIndex]
    if (first !== undefined && first.byteLength - this.headOffset >= byteCount) {
      return first.subarray(this.headOffset, this.headOffset + byteCount)
    }
    const out = Buffer.allocUnsafe(byteCount)
    let written = 0
    for (let i = this.headIndex; i < this.chunks.length && written < byteCount; i += 1) {
      const chunk = this.chunks[i]
      if (chunk === undefined) break
      const start = i === this.headIndex ? this.headOffset : 0
      const slice = chunk.subarray(start, start + (byteCount - written))
      slice.copy(out, written)
      written += slice.byteLength
    }
    return written === byteCount ? out : null
  }

  private take(byteCount: number): Buffer {
    const out = Buffer.allocUnsafe(byteCount)
    let written = 0
    while (written < byteCount && this.headIndex < this.chunks.length) {
      const chunk = this.chunks[this.headIndex]
      if (chunk === undefined) break
      const available = chunk.byteLength - this.headOffset
      const want = Math.min(available, byteCount - written)
      chunk.copy(out, written, this.headOffset, this.headOffset + want)
      written += want
      this.headOffset += want
      this.totalBytes -= want
      if (this.headOffset >= chunk.byteLength) {
        this.headIndex += 1
        this.headOffset = 0
      }
    }
    if (this.totalBytes === 0) {
      this.chunks = []
      this.headIndex = 0
      this.headOffset = 0
    } else if (this.headIndex >= 4_096) {
      this.chunks = this.chunks.slice(this.headIndex)
      this.headIndex = 0
    }
    return out
  }
}

/**
 * Bounded newline splitter for supervisor stdout (<=64 KiB per line, CRLF tolerated,
 * emits `null` once for an overlong line and resyncs after the next `\n`).
 */
export class StdoutLineFramer {
  private buffer: Buffer = Buffer.alloc(0)
  private discarding = false

  push(chunk: Uint8Array, onLine: (line: Buffer | null) => void): void {
    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    let offset = 0
    while (offset < incoming.byteLength) {
      const newline = incoming.indexOf(0x0a, offset)
      if (newline === -1) {
        if (!this.discarding) {
          const tail = incoming.subarray(offset)
          if (this.buffer.byteLength + tail.byteLength > MAX_CONTROL_LINE_BYTES) {
            this.buffer = Buffer.alloc(0)
            this.discarding = true
            onLine(null)
          } else if (tail.byteLength > 0) {
            this.buffer = this.buffer.byteLength === 0 ? Buffer.from(tail) : Buffer.concat([this.buffer, tail])
          }
        }
        return
      }
      const part = incoming.subarray(offset, newline)
      offset = newline + 1
      if (this.discarding) {
        this.discarding = false
        this.buffer = Buffer.alloc(0)
        continue
      }
      if (this.buffer.byteLength + part.byteLength > MAX_CONTROL_LINE_BYTES) {
        this.buffer = Buffer.alloc(0)
        onLine(null)
        continue
      }
      const line = this.buffer.byteLength === 0 ? Buffer.from(part) : Buffer.concat([this.buffer, part])
      this.buffer = Buffer.alloc(0)
      onLine(line.byteLength > 0 && line[line.byteLength - 1] === 0x0d ? line.subarray(0, line.byteLength - 1) : line)
    }
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
    this.discarding = false
  }
}

type SupervisorChild = ChildProcessByStdio<Writable, Readable, Readable>

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export function defaultSupervisorCommandPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.DSH_SSH_SUPERVISOR_PATH
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(moduleDir, '../../../native/ssh-supervisor/target/release/ssh-supervisor'),
    join(moduleDir, '../../native/ssh-supervisor/target/release/ssh-supervisor'),
    join(moduleDir, '../../../native/ssh-supervisor/target/debug/ssh-supervisor'),
    join(moduleDir, '../../native/ssh-supervisor/target/debug/ssh-supervisor'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? '/usr/local/libexec/ssh-supervisor'
}

export interface SupervisorClientOptions {
  /** Executable path for ssh-supervisor (never invoked through a shell). */
  commandPath?: string
  /** Fixed argv entries appended after commandPath (e.g. `--ssh-path`, `--runtime-dir`). */
  args?: readonly string[]
  /** Environment for the supervisor process itself (it whitelists OpenSSH child env separately). */
  env?: NodeJS.ProcessEnv
  cwd?: string
  helloTimeoutMs?: number
  /** UDS HELLO -> HELLO_ACK timeout. */
  handshakeTimeoutMs?: number
  bridgeTimeoutMs?: number
  requestTimeoutMs?: number
  /** Max wait after SIGTERM fallback before SIGKILL during shutdown. */
  shutdownTimeoutMs?: number
  /** Aggregate queued stdout bytes across channels that pauses UDS reads. */
  stdoutHighWaterBytes?: number
  stdoutLowWaterBytes?: number
  onSupervisorExit?: (info: SupervisorExitInfo) => void
  onBridgeLost?: (error: Error) => void
}

export class SupervisorClient extends EventEmitter implements ChannelFrameTransport {
  private readonly commandPath: string
  private readonly args: readonly string[]
  private readonly env: NodeJS.ProcessEnv
  private readonly cwd?: string
  private readonly helloTimeoutMs: number
  private readonly handshakeTimeoutMs: number
  private readonly requestTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly stdoutHighWaterBytes: number
  private readonly stdoutLowWaterBytes: number
  private readonly onSupervisorExitCallback?: (info: SupervisorExitInfo) => void
  private readonly onBridgeLostCallback?: (error: Error) => void

  private state: 'idle' | 'starting' | 'ready' | 'shutting_down' | 'closed' = 'idle'
  private closedPermanently = false
  private expectedExit = false
  private child: SupervisorChild | null = null
  private readonly exitedChildren = new WeakSet<SupervisorChild>()
  private helloValue: SupervisorHello | null = null
  private startPromise: Promise<SupervisorHello> | null = null
  private startupDeferred: Deferred<SupervisorHello> | null = null
  private helloTimer: NodeJS.Timeout | null = null
  private handshakeTimer: NodeJS.Timeout | null = null

  private dataSocket: Socket | null = null
  private dataSocketAuthenticated = false
  private bridgeLostHandled = true
  private lastBridgeSocketError: Error | null = null
  private readonly frameDecoder = new FrameDecoder()
  private readonly lineFramer = new StdoutLineFramer()
  private readonly pendingWriteAborters = new Set<() => void>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private nextRequestId = 1

  private readonly channelsByHandle = new Map<number, BridgeChannelEndpoint>()
  private readonly channelPendingBytes = new Map<number, number>()
  private totalChannelPendingBytes = 0
  private nextChannelHandle = 1
  private droppedLateFrames = 0
  private stderrTail: Buffer = Buffer.alloc(0)
  private shutdownPromise: Promise<void> | null = null

  constructor(options: SupervisorClientOptions = {}) {
    super()
    this.commandPath = options.commandPath ?? defaultSupervisorCommandPath(options.env ?? process.env)
    if (typeof this.commandPath !== 'string' || this.commandPath.length === 0 || this.commandPath.includes('\0')) {
      throw new Error('profile_invalid')
    }
    this.args = [...(options.args ?? [])]
    for (const arg of this.args) {
      if (typeof arg !== 'string' || arg.includes('\0')) throw new Error('profile_invalid')
    }
    this.env = options.env ?? process.env
    if (options.cwd !== undefined) this.cwd = options.cwd
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? options.bridgeTimeoutMs ?? 5_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 4_000
    this.stdoutHighWaterBytes = options.stdoutHighWaterBytes ?? 4 * 1024 * 1024
    this.stdoutLowWaterBytes =
      options.stdoutLowWaterBytes ?? Math.min(this.stdoutHighWaterBytes, 2 * 1024 * 1024)
    if (options.onSupervisorExit !== undefined) this.onSupervisorExitCallback = options.onSupervisorExit
    if (options.onBridgeLost !== undefined) this.onBridgeLostCallback = options.onBridgeLost
  }

  override on(event: 'masterExit', listener: (event: MasterExitEvent) => void): this
  override on(event: 'channelExit', listener: (event: ChannelExitEvent) => void): this
  override on(event: 'supervisorExit', listener: (event: SupervisorExitInfo) => void): this
  override on(event: 'bridgeLost', listener: (error: Error) => void): this
  override on(event: string | symbol, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void)
  }

  override once(event: 'masterExit', listener: (event: MasterExitEvent) => void): this
  override once(event: 'channelExit', listener: (event: ChannelExitEvent) => void): this
  override once(event: 'supervisorExit', listener: (event: SupervisorExitInfo) => void): this
  override once(event: 'bridgeLost', listener: (error: Error) => void): this
  override once(event: string | symbol, listener: (...args: never[]) => void): this {
    return super.once(event, listener as (...args: unknown[]) => void)
  }

  get isRunning(): boolean {
    return this.child !== null && !this.exitedChildren.has(this.child)
  }

  get isBridgeReady(): boolean {
    return (
      this.isRunning &&
      this.state === 'ready' &&
      this.dataSocketAuthenticated &&
      this.dataSocket !== null &&
      !this.dataSocket.destroyed
    )
  }

  get isReady(): boolean {
    return this.isBridgeReady
  }

  get bridgeReadsPaused(): boolean {
    const socket = this.dataSocket
    return socket !== null && socket.isPaused()
  }

  get pid(): number | undefined {
    return this.isRunning && this.child !== null ? this.child.pid : undefined
  }

  get hello(): SupervisorHello | undefined {
    return this.helloValue ?? undefined
  }

  get activeChannelCount(): number {
    return this.channelsByHandle.size
  }

  get droppedLateFrameCount(): number {
    return this.droppedLateFrames
  }

  get lastExitInfo(): SupervisorExitInfo | undefined {
    return this.exitInfo ?? undefined
  }

  private exitInfo: SupervisorExitInfo | null = null

  getChannelByHandle(handle: number): BridgeChannelEndpoint | undefined {
    return this.channelsByHandle.get(handle)
  }

  allocateChannelHandle(): number {
    for (let attempt = 0; attempt < 65_536; attempt += 1) {
      const candidate = this.nextChannelHandle
      this.nextChannelHandle = this.nextChannelHandle >= 0xffffffff ? 1 : this.nextChannelHandle + 1
      if (candidate >= 1 && !this.channelsByHandle.has(candidate)) return candidate
    }
    throw new SupervisorClientError('ssh_channel_limit_exceeded', 'channel_handle_exhausted')
  }

  registerChannel(handle: number, endpoint: BridgeChannelEndpoint): void {
    if (!Number.isInteger(handle) || handle < 1 || handle > 0xffffffff) {
      throw new SupervisorClientError('profile_invalid', 'channel_handle_invalid')
    }
    if (this.channelsByHandle.has(handle)) {
      throw new SupervisorClientError('profile_invalid', 'channel_already_exists')
    }
    if (!this.isReady) {
      throw new SupervisorClientError('tunnel_start_failed', 'channel_bridge_unavailable')
    }
    this.channelsByHandle.set(handle, endpoint)
  }

  unregisterChannel(handle: number, endpoint?: BridgeChannelEndpoint): void {
    const current = this.channelsByHandle.get(handle)
    if (current !== undefined && (endpoint === undefined || current === endpoint)) {
      this.channelsByHandle.delete(handle)
    }
    const pending = this.channelPendingBytes.get(handle) ?? 0
    if (pending > 0) {
      this.channelPendingBytes.delete(handle)
      this.totalChannelPendingBytes = Math.max(0, this.totalChannelPendingBytes - pending)
      this.maybeResumeBridgeReads()
    } else if (endpoint === undefined) {
      this.channelPendingBytes.delete(handle)
    }
  }

  isReadyForChannelWrite(): boolean {
    return this.isReady
  }

  writeChannelControl(
    kind: FrameKind,
    handle: number,
    payload: Uint8Array = Buffer.alloc(0),
    callback?: (error?: Error) => void,
  ): void {
    const socket = this.dataSocket
    if (!this.isReady || socket === null || socket.destroyed || !socket.writable) {
      if (callback !== undefined) queueMicrotask(() => callback(new SupervisorClientError('tunnel_lost', 'channel_bridge_unavailable')))
      return
    }
    let frame: Buffer
    try {
      frame = encodeFrame(kind, handle, payload)
    } catch (error) {
      if (callback !== undefined) queueMicrotask(() => callback(error as Error))
      return
    }
    if (callback !== undefined) {
      socket.write(frame, (error) => {
        callback(error ?? undefined)
      })
    } else {
      socket.write(frame)
    }
  }

  writeChannelData(handle: number, data: Buffer, callback: (error?: Error) => void): void {
    const socket = this.dataSocket
    if (!this.isReady || socket === null || socket.destroyed || !socket.writable) {
      queueMicrotask(() => callback(new SupervisorClientError('tunnel_lost', 'channel_bridge_unavailable')))
      return
    }
    if (data.byteLength === 0) {
      queueMicrotask(() => callback())
      return
    }
    const maxPayload = Math.max(1, Math.min(MAX_FRAME_PAYLOAD_BYTES, this.helloValue?.maxFrameBytes ?? MAX_FRAME_PAYLOAD_BYTES))
    const frames: Buffer[] = []
    for (let offset = 0; offset < data.byteLength; offset += maxPayload) {
      const end = Math.min(data.byteLength, offset + maxPayload)
      frames.push(encodeFrame(FRAME_KIND.DATA, handle, data.subarray(offset, end)))
    }

    let index = 0
    let finished = false
    let waitingDrain = false

    const cleanupListeners = (): void => {
      if (waitingDrain) {
        waitingDrain = false
        socket.off('drain', onDrain)
      }
      socket.off('error', onSocketError)
      socket.off('close', onClose)
    }
    const finish = (error?: Error): void => {
      if (finished) return
      finished = true
      this.pendingWriteAborters.delete(abort)
      cleanupListeners()
      callback(error)
    }

    const onDrain = (): void => {
      waitingDrain = false
      socket.off('error', onSocketError)
      socket.off('close', onClose)
      if (finished) return
      pump()
    }
    const onGone = (error?: Error): void => {
      finish(error ?? new SupervisorClientError('tunnel_lost', 'channel_bridge_closed'))
    }
    const onSocketError = (error: Error): void => onGone(error)
    const onClose = (): void => onGone()
    const abort = (): void => {
      finish(new SupervisorClientError('tunnel_lost', 'channel_bridge_closed'))
    }
    this.pendingWriteAborters.add(abort)

    const pump = (): void => {
      if (finished) return
      if (socket.destroyed || !socket.writable || this.dataSocket !== socket) {
        finish(new SupervisorClientError('tunnel_lost', 'channel_bridge_closed'))
        return
      }
      while (index < frames.length) {
        const frame = frames[index]
        if (frame === undefined) break
        index += 1
        const flushed = socket.write(frame)
        if (!flushed) {
          waitingDrain = true
          socket.once('drain', onDrain)
          socket.once('error', onSocketError)
          socket.once('close', onClose)
          return
        }
      }
      finish()
    }

    pump()
  }

  pauseBridgeReads(): void {
    const socket = this.dataSocket
    if (socket === null || socket.destroyed || socket.isPaused()) return
    socket.pause()
  }

  resumeBridgeReads(): void {
    this.maybeResumeBridgeReads()
  }

  reportChannelPending(handle: number, pendingBytes: number): void {
    const normalized = Math.max(0, pendingBytes)
    const previous = this.channelPendingBytes.get(handle) ?? 0
    this.totalChannelPendingBytes = Math.max(0, this.totalChannelPendingBytes - previous + normalized)
    if (normalized === 0) this.channelPendingBytes.delete(handle)
    else this.channelPendingBytes.set(handle, normalized)

    const socket = this.dataSocket
    if (socket === null || socket.destroyed) return
    if (this.totalChannelPendingBytes >= this.stdoutHighWaterBytes) {
      this.pauseBridgeReads()
    } else if (this.totalChannelPendingBytes <= this.stdoutLowWaterBytes) {
      this.maybeResumeBridgeReads()
    }
  }

  private maybeResumeBridgeReads(): void {
    const socket = this.dataSocket
    if (socket === null || socket.destroyed) return
    if (this.totalChannelPendingBytes > this.stdoutLowWaterBytes) return
    if (socket.isPaused()) socket.resume()
  }

  start(): Promise<SupervisorHello> {
    if (this.closedPermanently || this.state === 'shutting_down') {
      return Promise.reject(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))
    }
    if (this.state === 'ready' && this.isBridgeReady && this.helloValue !== null) {
      return Promise.resolve(this.helloValue)
    }
    if (this.state === 'starting' && this.startPromise !== null) return this.startPromise

    // Bridge dropped while supervisor is still alive: reconnect UDS and re-run HELLO
    // without killing the running supervisor or its Masters (README §4.2).
    if (this.state === 'ready' && this.isRunning && this.child !== null && this.helloValue !== null) {
      const child = this.child
      const hello = this.helloValue
      this.closeDataSocketOnly()
      this.state = 'starting'
      const reconnectDeferred = createDeferred<SupervisorHello>()
      this.startupDeferred = reconnectDeferred
      this.startPromise = reconnectDeferred.promise
        .catch((error: unknown) => {
          const mapped = remapSupervisorError(error, 'start', 'tunnel_start_failed')
          this.state = 'closed'
          throw mapped
        })
        .finally(() => {
          this.startPromise = null
        })
      this.connectDataBridge(child, hello)
      return this.startPromise
    }

    this.cleanupPreviousAttempt()
    this.state = 'starting'
    const helloDeferred = createDeferred<SupervisorHello>()
    this.startupDeferred = helloDeferred
    this.startPromise = helloDeferred.promise
      .catch((error: unknown) => {
        const mapped = remapSupervisorError(error, 'start', 'tunnel_start_failed')
        this.state = 'closed'
        throw mapped
      })
      .finally(() => {
        this.startPromise = null
      })

    this.spawnSupervisor()
    const spawnedChild = this.child

    this.helloTimer = setTimeout(() => {
      this.failStartup(new SupervisorClientError('tunnel_start_failed', 'hello_timeout'))
      if (spawnedChild !== null) this.terminateChildGracefully(spawnedChild)
    }, this.helloTimeoutMs)
    this.helloTimer.unref()

    return this.startPromise
  }

  ensureStarted(): Promise<SupervisorHello> {
    return this.start()
  }

  sendRequest<T = unknown>(
    cmd: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<T> {
    const allowShuttingDown = cmd === 'shutdown'
    if (
      (this.state !== 'ready' && !(allowShuttingDown && this.state === 'shutting_down')) ||
      !this.isRunning ||
      this.child === null ||
      this.child.stdin.destroyed ||
      !this.child.stdin.writable
    ) {
      const code: SafeErrorCode = this.state === 'starting' || this.state === 'idle' ? 'tunnel_start_failed' : 'tunnel_lost'
      return Promise.reject(new SupervisorClientError(code, 'supervisor_not_ready'))
    }
    if (typeof cmd !== 'string' || cmd.length === 0 || cmd.includes('\0')) {
      return Promise.reject(new SupervisorClientError('profile_invalid', 'protocol_error'))
    }

    const id = `r${this.nextRequestId}`
    this.nextRequestId += 1
    let line: string
    try {
      line = `${JSON.stringify({ ...params, id, cmd })}\n`
    } catch (error) {
      return Promise.reject(new SupervisorClientError('profile_invalid', 'protocol_error', { cause: error }))
    }
    if (Buffer.byteLength(line, 'utf8') - 1 > MAX_CONTROL_LINE_BYTES) {
      return Promise.reject(new SupervisorClientError('profile_invalid', 'protocol_error'))
    }

    const child = this.child
    const effectiveTimeout = timeoutMs ?? this.requestTimeoutMs
    const deferred = createDeferred<T>()

    const timer = setTimeout(() => {
      if (!this.pendingRequests.delete(id)) return
      deferred.reject(new SupervisorClientError('ssh_timeout', 'request_timeout'))
    }, Math.max(1, effectiveTimeout))
    timer.unref()

    this.pendingRequests.set(id, {
      resolve: (value) => deferred.resolve(value as T),
      reject: (error) => deferred.reject(error),
      timer,
    })

    child.stdin.write(line, 'utf8', (error) => {
      if (error === null || error === undefined) return
      const pending = this.pendingRequests.get(id)
      if (pending === undefined) return
      this.pendingRequests.delete(id)
      clearTimeout(pending.timer)
      pending.reject(new SupervisorClientError('tunnel_lost', 'supervisor_stdin_write_failed', { cause: error }))
    })

    return deferred.promise
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise
    this.closedPermanently = true
    this.expectedExit = true
    this.shutdownPromise = this.performShutdown().catch(() => undefined).finally(() => {
      this.state = 'closed'
    })
    return this.shutdownPromise
  }

  private async performShutdown(): Promise<void> {
    this.cancelStartupTimers()
    this.rejectStartupIfPending(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))

    const child = this.child
    if (child === null || !this.isRunning) {
      this.state = 'closed'
      this.closeDataSocketOnly()
      this.failAllChannels(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))
      this.rejectAllPendingRequests(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))
      return
    }

    const exitPromise = new Promise<void>((resolve) => {
      const done = (): void => resolve()
      if (this.exitedChildren.has(child)) {
        resolve()
        return
      }
      child.once('exit', done)
      child.once('close', done)
    })

    this.state = 'shutting_down'
    // Fire `shutdown` and await process exit concurrently: supervisor flushes its
    // shutdown response before exiting, and exit itself proves child cleanup ran.
    void this.sendRequest('shutdown', {}, Math.max(1_000, this.shutdownTimeoutMs + 1_000)).catch(() => undefined)
    const exitedAfterCommand = await waitWithTimeout(exitPromise, this.shutdownTimeoutMs)
    if (!exitedAfterCommand && !this.exitedChildren.has(child)) {
      try {
        child.stdin.end()
      } catch {
        // Ignore EPIPE during shutdown.
      }
      this.signalChild(child, 'SIGTERM')
      const exitedAfterTerm = await waitWithTimeout(exitPromise, 1_500)
      if (!exitedAfterTerm && !this.exitedChildren.has(child)) {
        this.signalChild(child, 'SIGKILL')
        await waitWithTimeout(exitPromise, 2_000)
      }
    }

    this.closeDataSocketOnly()
    this.rejectAllPendingRequests(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))
    this.failAllChannels(new SupervisorClientError('tunnel_lost', 'supervisor_shut_down'))
    this.state = 'closed'
  }

  private signalChild(child: SupervisorChild, signal: NodeJS.Signals): void {
    if (this.exitedChildren.has(child)) return
    try {
      child.kill(signal)
    } catch {
      // Process already gone.
    }
  }

  private spawnSupervisor(): void {
    let child: SupervisorChild
    try {
      child = spawn(this.commandPath, [...this.args], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...this.env },
        ...(this.cwd !== undefined ? { cwd: this.cwd } : {}),
        windowsHide: true,
      }) as SupervisorChild
    } catch (error) {
      this.failStartup(new SupervisorClientError('tunnel_start_failed', 'spawn_failed', { cause: error }))
      this.state = 'closed'
      return
    }

    this.child = child
    this.expectedExit = false
    this.helloValue = null
    this.lineFramer.reset()
    this.frameDecoder.reset()
    this.stderrTail = Buffer.alloc(0)
    this.dataSocketAuthenticated = false
    this.bridgeLostHandled = true

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = Buffer.concat([this.stderrTail, chunk]).subarray(-STDERR_TAIL_BYTES)
    })
    child.stderr.on('error', () => undefined)

    child.stdin.on('error', () => {
      // EPIPE is reported to individual pending write callbacks / child exit handling.
    })

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.child !== child) return
      try {
        this.lineFramer.push(chunk, (line) => this.handleStdoutLine(child, line))
      } catch (error) {
        this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error', { cause: error }))
      }
    })
    child.stdout.on('error', () => undefined)

    child.on('error', (error: Error) => {
      if (this.child !== child) return
      this.handleChildExit(child, null, null, error)
    })
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      this.handleChildExit(child, code, signal)
    })
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      this.handleChildExit(child, code, signal)
    })
  }

  private handleStdoutLine(child: SupervisorChild, line: Buffer | null): void {
    if (this.child !== child) return
    if (line === null) {
      this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error'))
      return
    }
    let text: string
    try {
      text = line.toString('utf8')
    } catch (error) {
      this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error', { cause: error }))
      return
    }
    if (text.trim().length === 0) return

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error', { cause: error }))
      return
    }
    if (!isRecord(parsed)) {
      this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error'))
      return
    }

    if (parsed.type === 'hello') {
      if (this.helloValue !== null || this.state !== 'starting') {
        this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error'))
        return
      }
      const hello = parseHello(parsed, child.pid)
      if (hello === null) {
        this.failStartup(new SupervisorClientError('tunnel_start_failed', 'protocol_error'))
        this.killChildForFailedStartup()
        return
      }
      this.helloValue = hello
      if (this.helloTimer !== null) {
        clearTimeout(this.helloTimer)
        this.helloTimer = null
      }
      this.connectDataBridge(child, hello)
      return
    }

    if (this.helloValue === null) {
      if (parsed.type === 'response' && parsed.ok === false) {
        const errObj = isRecord(parsed.error) ? parsed.error : undefined
        const code = errObj !== undefined && typeof errObj.code === 'string' ? errObj.code : 'protocol_error'
        this.failStartup(new SupervisorClientError(mapSupervisorErrorCode(code, 'start'), code))
      } else {
        this.failStartup(new SupervisorClientError('tunnel_start_failed', 'protocol_error'))
      }
      this.killChildForFailedStartup()
      return
    }

    this.handleControlMessage(parsed)
  }

  private handleControlMessage(message: Record<string, unknown>): void {
    if (message.type === 'response') {
      const rawId = message.id
      if (rawId === null || (typeof rawId !== 'string' && typeof rawId !== 'number')) {
        this.handleFatalControlError(new SupervisorClientError('tunnel_lost', 'protocol_error'))
        return
      }
      const key = String(rawId)
      const pending = this.pendingRequests.get(key)
      if (pending === undefined) return
      this.pendingRequests.delete(key)
      clearTimeout(pending.timer)
      if (message.ok === true) {
        pending.resolve(message.result)
      } else {
        const errorObj = isRecord(message.error) ? message.error : undefined
        const code = errorObj !== undefined && typeof errorObj.code === 'string' ? errorObj.code : 'protocol_error'
        pending.reject(new SupervisorClientError(mapSupervisorErrorCode(code, 'runtime'), code))
      }
      return
    }

    if (message.type === 'event') {
      if (message.event === 'master_exit') {
        const attemptId = message.attemptId
        if (typeof attemptId !== 'string' || attemptId.length === 0) return
        const event: MasterExitEvent = {
          attemptId,
          generation: typeof message.generation === 'number' ? message.generation : null,
          pid: typeof message.pid === 'number' ? message.pid : 0,
          code: isNullableInteger(message.code) ? message.code : null,
          signal: isNullableInteger(message.signal) ? message.signal : null,
          reason: typeof message.reason === 'string' ? message.reason : 'exit',
          errorCode: nullableString(message.errorCode),
        }
        this.emitSafely('masterExit', event)
      } else if (message.event === 'channel_exit') {
        const attemptId = message.attemptId
        const channelId = message.channelId
        const channelHandle = message.channelHandle
        if (
          typeof attemptId !== 'string' ||
          attemptId.length === 0 ||
          typeof channelId !== 'string' ||
          typeof channelHandle !== 'number' ||
          !Number.isInteger(channelHandle)
        ) {
          return
        }
        const event: ChannelExitEvent = {
          attemptId,
          channelId,
          channelHandle,
          generation: typeof message.generation === 'number' ? message.generation : null,
          pid: typeof message.pid === 'number' ? message.pid : 0,
          code: isNullableInteger(message.code) ? message.code : null,
          signal: isNullableInteger(message.signal) ? message.signal : null,
          reason: typeof message.reason === 'string' ? message.reason : 'exit',
          errorCode: nullableString(message.errorCode),
        }
        const endpoint = this.channelsByHandle.get(channelHandle)
        if (endpoint !== undefined) {
          try {
            endpoint.onChannelExit(event)
          } catch {
            // Isolate endpoint callback failures from control stream.
          }
        }
        this.emitSafely('channelExit', event)
      }
    }
  }

  private connectDataBridge(child: SupervisorChild, hello: SupervisorHello): void {
    this.bridgeLostHandled = false
    this.dataSocketAuthenticated = false
    this.lastBridgeSocketError = null
    this.frameDecoder.reset()

    let socket: Socket
    try {
      socket = createNetConnection({ path: hello.dataSocketPath, allowHalfOpen: true })
    } catch (error) {
      this.failStartup(new SupervisorClientError('tunnel_start_failed', 'bridge_connect_failed', { cause: error }))
      this.killChildForFailedStartup()
      return
    }
    this.dataSocket = socket

    this.handshakeTimer = setTimeout(() => {
      this.handleBridgeLost(socket, new SupervisorClientError('tunnel_start_failed', 'bridge_hello_timeout'))
      if (this.state === 'starting') this.killChildForFailedStartup()
    }, this.handshakeTimeoutMs)
    this.handshakeTimer.unref()

    socket.on('data', (chunk: Buffer) => {
      if (this.dataSocket !== socket || this.child !== child) return
      try {
        this.frameDecoder.push(chunk)
        for (;;) {
          const frame = this.frameDecoder.nextFrame()
          if (frame === null) break
          this.handleBridgeFrame(frame)
          if (this.dataSocket !== socket || socket.destroyed || this.bridgeLostHandled) break
        }
      } catch (error) {
        this.handleBridgeProtocolFailure(socket, error)
      }
    })
    socket.on('error', (error: Error) => {
      if (this.dataSocket !== socket) return
      this.lastBridgeSocketError = error
    })
    socket.once('end', () => {
      if (this.dataSocket !== socket) return
      this.handleBridgeLost(socket, this.lastBridgeSocketError ?? new SupervisorClientError('tunnel_lost', 'bridge_eof'))
    })
    socket.once('close', () => {
      if (this.dataSocket !== socket) return
      this.handleBridgeLost(socket, this.lastBridgeSocketError ?? new SupervisorClientError('tunnel_lost', 'bridge_closed'))
    })

    try {
      const helloFrame = encodeFrame(FRAME_KIND.HELLO, 0, Buffer.from(hello.dataToken, 'utf8'))
      socket.write(helloFrame, (error) => {
        if (error !== null && error !== undefined && this.dataSocket === socket && !this.dataSocketAuthenticated) {
          this.handleBridgeLost(socket, error)
        }
      })
    } catch (error) {
      this.handleBridgeLost(socket, error instanceof Error ? error : new Error('tunnel_start_failed'))
    }
  }

  private handleBridgeFrame(frame: DataFrame): void {
    if (!this.dataSocketAuthenticated) {
      if (frame.kind !== FRAME_KIND.HELLO_ACK) {
        throw new FrameCodecError()
      }
      this.dataSocketAuthenticated = true
      if (this.handshakeTimer !== null) {
        clearTimeout(this.handshakeTimer)
        this.handshakeTimer = null
      }
      if (this.state === 'starting') {
        this.state = 'ready'
        const startup = this.startupDeferred
        this.startupDeferred = null
        if (startup !== null && this.helloValue !== null) startup.resolve(this.helloValue)
      }
      return
    }

    switch (frame.kind) {
      case FRAME_KIND.DATA: {
        const endpoint = this.channelsByHandle.get(frame.channelHandle)
        if (endpoint === undefined) {
          this.droppedLateFrames += 1
          return
        }
        try {
          endpoint.onDataFrame(frame.payload)
        } catch {
          // Isolate per-channel delivery failures.
        }
        return
      }
      case FRAME_KIND.EOF: {
        const endpoint = this.channelsByHandle.get(frame.channelHandle)
        if (endpoint === undefined) {
          this.droppedLateFrames += 1
          return
        }
        try {
          endpoint.onEofFrame()
        } catch {
          // Isolate per-channel delivery failures.
        }
        return
      }
      case FRAME_KIND.CLOSE: {
        const endpoint = this.channelsByHandle.get(frame.channelHandle)
        if (endpoint === undefined) {
          this.droppedLateFrames += 1
          return
        }
        try {
          endpoint.onCloseFrame()
        } catch {
          // Isolate per-channel delivery failures.
        }
        return
      }
      case FRAME_KIND.ERROR: {
        const endpoint = this.channelsByHandle.get(frame.channelHandle)
        if (endpoint === undefined) {
          this.droppedLateFrames += 1
          return
        }
        try {
          endpoint.onErrorFrame(frame.payload.toString('utf8'))
        } catch {
          // Isolate per-channel delivery failures.
        }
        return
      }
      case FRAME_KIND.HELLO:
      case FRAME_KIND.HELLO_ACK:
        throw new FrameCodecError()
    }
  }

  private handleBridgeProtocolFailure(socket: Socket, cause: unknown): void {
    const reason =
      cause instanceof SupervisorClientError
        ? cause
        : new SupervisorClientError(this.state === 'starting' ? 'tunnel_start_failed' : 'tunnel_lost', 'protocol_error', { cause })
    this.handleBridgeLost(socket, reason)
    if (this.state === 'starting') this.killChildForFailedStartup()
  }

  private handleBridgeLost(socket: Socket, cause: Error): void {
    if (this.dataSocket !== socket || this.bridgeLostHandled) return
    this.bridgeLostHandled = true
    this.dataSocketAuthenticated = false
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    this.dataSocket = null

    this.abortPendingWrites()
    if (!socket.destroyed) {
      try {
        socket.destroy()
      } catch {
        // Already destroyed.
      }
    }

    const bridgeError =
      cause instanceof SupervisorClientError
        ? cause
        : new SupervisorClientError('tunnel_lost', 'bridge_closed', { cause })
    const endpoints = [...this.channelsByHandle.values()]
    this.channelsByHandle.clear()
    this.channelPendingBytes.clear()
    this.totalChannelPendingBytes = 0
    for (const endpoint of endpoints) {
      try {
        endpoint.onBridgeLost(bridgeError)
      } catch {
        // Isolate endpoint cleanup errors.
      }
    }

    if (this.state === 'starting') {
      this.failStartup(
        this.helloValue !== null
          ? remapSupervisorError(bridgeError, 'start', 'tunnel_start_failed')
          : bridgeError,
      )
    }
    if (this.onBridgeLostCallback !== undefined) {
      try {
        this.onBridgeLostCallback(bridgeError)
      } catch {
        // User callback isolation.
      }
    }
    this.emitSafely('bridgeLost', bridgeError)
  }

  private closeDataSocketOnly(): void {
    const socket = this.dataSocket
    this.dataSocket = null
    this.dataSocketAuthenticated = false
    this.bridgeLostHandled = true
    this.abortPendingWrites()
    this.failAllChannels(new SupervisorClientError('tunnel_lost', 'channel_bridge_closed'))
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (socket !== null && !socket.destroyed) {
      try {
        socket.destroy()
      } catch {
        // Ignore close errors.
      }
    }
  }

  private handleFatalControlError(error: Error): void {
    if (this.state === 'starting') {
      this.failStartup(remapSupervisorError(error, 'start', 'tunnel_start_failed'))
      this.killChildForFailedStartup()
      return
    }
    this.failStartupIfRunning(error)
    this.rejectAllPendingRequests(new SupervisorClientError('tunnel_lost', 'protocol_error', { cause: error }))
    this.closeDataSocketOnly()
    this.failAllChannels(new SupervisorClientError('tunnel_lost', 'protocol_error', { cause: error }))
    const child = this.child
    if (child !== null) {
      try {
        child.stdin.end()
      } catch {
        // Ignore pipe close races.
      }
    }
    if (child !== null && this.isRunning) this.terminateChildGracefully(child)
  }

  private failStartupIfRunning(error: Error): void {
    if (this.state === 'starting') this.failStartup(error)
  }

  private failStartup(error: Error): void {
    const startup = this.startupDeferred
    this.startupDeferred = null
    this.cancelStartupTimers()
    startup?.reject(error)
  }

  private rejectStartupIfPending(error: Error): void {
    const startup = this.startupDeferred
    this.startupDeferred = null
    this.cancelStartupTimers()
    startup?.reject(error)
  }

  private cancelStartupTimers(): void {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer)
      this.helloTimer = null
    }
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
  }

  private killChildForFailedStartup(): void {
    const child = this.child
    if (child !== null && this.isRunning) this.terminateChildGracefully(child)
    this.closeDataSocketOnly()
  }

  /**
   * Never leave Masters orphaned: closing stdin and SIGTERM both drive the Rust
   * supervisor through its full child cleanup; SIGKILL is only a last-resort bound.
   */
  private terminateChildGracefully(child: SupervisorChild): void {
    try {
      child.stdin.end()
      child.stdin.destroy()
    } catch {
      // Pipe already closed.
    }
    this.signalChild(child, 'SIGTERM')
    const killer = setTimeout(() => {
      if (!this.exitedChildren.has(child)) {
        this.signalChild(child, 'SIGKILL')
      }
    }, 3_000)
    killer.unref()
  }

  private cleanupPreviousAttempt(): void {
    this.cancelStartupTimers()
    const oldChild = this.child
    if (oldChild !== null && this.isRunning) this.terminateChildGracefully(oldChild)
    this.closeDataSocketOnly()
    this.rejectAllPendingRequests(new SupervisorClientError('tunnel_lost', 'supervisor_restart'))
    this.failAllChannels(new SupervisorClientError('tunnel_lost', 'supervisor_restart'))
    this.startupDeferred = null
  }

  private abortPendingWrites(): void {
    const aborters = [...this.pendingWriteAborters]
    this.pendingWriteAborters.clear()
    for (const abort of aborters) {
      try {
        abort()
      } catch {
        // Stream callbacks must not break transport teardown.
      }
    }
  }

  private handleChildExit(
    child: SupervisorChild,
    code: number | null,
    signal: NodeJS.Signals | null,
    spawnError?: Error,
  ): void {
    this.exitedChildren.add(child)
    if (this.child !== child) return

    this.abortPendingWrites()
    const wasExpected = this.expectedExit || this.closedPermanently
    const failure = new SupervisorClientError('tunnel_lost', 'supervisor_exited', {
      cause: spawnError ?? undefined,
    })
    this.cancelStartupTimers()
    this.rejectStartupIfPending(new SupervisorClientError('tunnel_start_failed', 'supervisor_exited_before_ready', { cause: spawnError ?? undefined }))
    this.rejectAllPendingRequests(failure)

    const socket = this.dataSocket
    if (socket !== null) {
      // Route through handleBridgeLost so endpoints and callbacks see one consistent teardown.
      this.bridgeLostHandled = false
      this.handleBridgeLost(socket, failure)
    } else {
      this.failAllChannels(failure)
    }

    try {
      child.stdin.destroy()
    } catch {
      // Pipe already closed.
    }

    this.child = null
    this.helloValue = null
    this.state = 'closed'
    this.dataSocketAuthenticated = false

    const info: SupervisorExitInfo = {
      code,
      signal,
      expected: wasExpected,
      ...(spawnError !== undefined ? { error: spawnError } : {}),
    }
    this.exitInfo = info

    if (this.onSupervisorExitCallback !== undefined) {
      try {
        this.onSupervisorExitCallback(info)
      } catch {
        // User callback isolation.
      }
    }
    this.emitSafely('supervisorExit', info)
  }

  private rejectAllPendingRequests(error: Error): void {
    const pending = [...this.pendingRequests.values()]
    this.pendingRequests.clear()
    for (const entry of pending) {
      clearTimeout(entry.timer)
      try {
        entry.reject(error)
      } catch {
        // Promise reject never throws; guard defensively.
      }
    }
  }

  private failAllChannels(error: Error): void {
    const endpoints = [...this.channelsByHandle.values()]
    this.channelsByHandle.clear()
    this.channelPendingBytes.clear()
    this.totalChannelPendingBytes = 0
    for (const endpoint of endpoints) {
      try {
        endpoint.onBridgeLost(error)
      } catch {
        // Isolate endpoint cleanup errors.
      }
    }
  }

  private emitSafely(event: string, payload: unknown): void {
    try {
      super.emit(event, payload)
    } catch {
      // A throwing consumer listener must never break stdout/frame processing.
    }
  }
}

function parseHello(value: Record<string, unknown>, expectedPid: number | undefined): SupervisorHello | null {
  const version = value.version
  const pid = value.pid
  const parentPid = value.parentPid
  const dataSocketPath = value.dataSocketPath
  const dataToken = value.dataToken
  if (
    version !== SUPERVISOR_PROTOCOL_VERSION ||
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid < 1 ||
    (expectedPid !== undefined && pid !== expectedPid) ||
    typeof parentPid !== 'number' ||
    !Number.isInteger(parentPid) ||
    typeof dataSocketPath !== 'string' ||
    !dataSocketPath.startsWith('/') ||
    isAbsolute(dataSocketPath) === false ||
    typeof dataToken !== 'string' ||
    Buffer.byteLength(dataToken, 'utf8') < 1 ||
    Buffer.byteLength(dataToken, 'utf8') > MAX_HELLO_PAYLOAD_BYTES
  ) {
    return null
  }
  const maxFrameBytes = optionalPositiveInt(value.maxFrameBytes, MAX_FRAME_PAYLOAD_BYTES)
  if (maxFrameBytes === null || maxFrameBytes > MAX_FRAME_PAYLOAD_BYTES) return null
  const maxChannels = optionalPositiveInt(value.maxChannels, 256)
  const maxChannelsPerMaster = optionalPositiveInt(value.maxChannelsPerMaster, 64)
  const maxChannelRatePerSec = optionalPositiveInt(value.maxChannelRatePerSec, 120)
  const sigtermGraceMs = optionalPositiveInt(value.sigtermGraceMs, 1_000)
  if (
    maxChannels === null ||
    maxChannelsPerMaster === null ||
    maxChannelRatePerSec === null ||
    sigtermGraceMs === null
  ) {
    return null
  }
  return {
    type: 'hello',
    version: SUPERVISOR_PROTOCOL_VERSION,
    pid,
    parentPid,
    dataSocketPath,
    dataToken,
    maxFrameBytes,
    maxChannels,
    maxChannelsPerMaster,
    maxChannelRatePerSec,
    sigtermGraceMs,
  }
}

function optionalPositiveInt(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) return null
  return value
}

function waitWithTimeout(promise: Promise<void>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      resolve(false)
    }, ms)
    timer.unref()
    promise.then(
      () => {
        clearTimeout(timer)
        resolve(true)
      },
      () => {
        clearTimeout(timer)
        resolve(false)
      },
    )
  })
}

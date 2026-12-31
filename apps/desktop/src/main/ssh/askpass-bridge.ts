/**
 * AskpassBridge: private local UDS bridge between OpenSSH's SSH_ASKPASS helper and Electron Main.
 *
 * Security & lifecycle contract (docs/34 §5.4, §7.4):
 * - Private 0700 directory (never a symlink, owned by current euid) and 0600 socket (never a symlink,
 *   pre-existing socket paths are never unlinked or replaced). Socket path is <= 90 UTF-8 bytes.
 * - Per-attempt one-time capability (32 lowercase hex chars, randomBytes(16)), default 60s TTL.
 *   `promptId` === `capability`, so a capability maps to at most one prompt for its whole lifetime.
 * - One single-line JSONL request per UDS connection:
 *     { "version": 1, "type": "request", "capability": "<32hex>", "prompt": "<raw prompt>" }\n
 * - Exactly one JSONL response line back to the helper:
 *     { "version": 1, "type": "secret", "secret": "..." }\n   or   { "version": 1, "type": "cancel" }\n
 * - `respond()` validates the reply and pending prompt, then awaits `onResponse` (Main injects
 *   `service.respondAuthPrompt`) BEFORE writing any secret to the socket. Late, duplicate, expired,
 *   invalidated, wrong-capability, or disconnected prompts never receive a secret.
 * - Secrets and prompts NEVER appear in logs or Error messages (all errors use static codes).
 */

import { isUtf8 } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ConnectionProfileV1 } from '../../shared/profile.js'

export const ASKPASS_SOCKET_ENV = 'DSH_SSH_ASKPASS_SOCKET' as const
export const ASKPASS_CAPABILITY_ENV = 'DSH_SSH_ASKPASS_CAPABILITY' as const
export const ASKPASS_HELPER_ENV = 'DSH_SSH_ASKPASS_PATH' as const

export const MAX_ASKPASS_SOCKET_PATH_BYTES = 90
export const DEFAULT_ASKPASS_CAPABILITY_TTL_MS = 60_000
export const MAX_ASKPASS_SECRET_BYTES = 4_096
export const MAX_ASKPASS_PROMPT_BYTES = 4_096

const CAPABILITY_PATTERN = /^[0-9a-f]{32}$/
const CANCEL_LINE = `${JSON.stringify({ version: 1, type: 'cancel' })}\n`
const REQUEST_KEYS = new Set(['version', 'type', 'capability', 'prompt'])

export type AskpassReply = { kind: 'secret'; value: string } | { kind: 'cancel' }

export interface AskpassPromptRequest {
  promptId: string
  connectionId: string
  attemptId: string
  prompt: string
}

export interface IssuedAskpass {
  askpassPath: string
  askpassCapability: string
}

export interface AskpassBridgeOptions {
  /** Absolute path to the ssh-askpass executable; defaults to DSH_SSH_ASKPASS_PATH or target/{release,debug}. */
  helperPath?: string
  /** Exact UDS socket file path (<= 90 UTF-8 bytes). Parent dir must be 0700, non-symlink, owned by euid. */
  socketPath?: string
  /** Base directory under which a fresh private 0700 subdirectory is created. Defaults to os.tmpdir(). */
  runtimeDir?: string
  /** Invoked once per accepted capability/prompt (Main wires `service.requestAuthPrompt`). */
  onRequest?: (input: AskpassPromptRequest) => void | Promise<void>
  /** Invoked before writing secret/cancel to the helper (Main wires `service.respondAuthPrompt`). */
  onResponse?: (promptId: string, reply: AskpassReply) => void | Promise<void>
  /** Millisecond clock (defaults to Date.now); injectable for deterministic expiry tests. */
  clock?: () => number
  env?: NodeJS.ProcessEnv
  /** Capability lifetime from issue() in ms (default 60_000). */
  capabilityTtlMs?: number
  /** Max simultaneously pending (unanswered) prompts (default 8). */
  maxPendingPrompts?: number
  /** Max simultaneously open client UDS connections (default 32). */
  maxConnections?: number
  /** Max outstanding issued capabilities in memory (default 256). */
  maxIssuedCapabilities?: number
  /** Max request line bytes excluding `\n` (default 16_384; prompt itself is capped at 4_096 bytes). */
  maxLineBytes?: number
  /** Max ms from connection accept to receiving a complete single-line request (default 5_000). */
  lineTimeoutMs?: number
  /** Max ms to wait for `respond()` after a valid request (default = capabilityTtlMs, further capped by expiry). */
  promptTimeoutMs?: number
  /** Max ms to flush a response line before giving up (default 3_000). */
  writeTimeoutMs?: number
}

type EntryState = 'issued' | 'pending' | 'responding'

interface CapabilityEntry {
  capability: string
  connectionId: string
  attemptId: string
  profileRevision: number
  generation?: number
  createdAt: number
  expiresAt: number
  promptExpiresAt?: number
  state: EntryState
  socket?: Socket
  prompt?: string
  timer?: NodeJS.Timeout
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function euidOrUndefined(): number | undefined {
  return typeof process.geteuid === 'function' ? process.geteuid() : undefined
}

function assertOwnedPrivateDir(path: string, expectedMode: number): void {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('askpass_socket_dir_insecure')
  if ((stat.mode & 0o777) !== expectedMode) throw new Error('askpass_socket_dir_insecure')
  const euid = euidOrUndefined()
  if (euid !== undefined && stat.uid !== euid) throw new Error('askpass_socket_dir_insecure')
}

function positiveIntOption(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) throw new Error('askpass_option_invalid')
  return value
}

function validateHelperPath(helperPath: string): string {
  if (
    typeof helperPath !== 'string' ||
    helperPath.length === 0 ||
    helperPath.length > 1024 ||
    !isAbsolute(helperPath) ||
    helperPath.startsWith('-') ||
    hasControlChars(helperPath)
  ) {
    throw new Error('askpass_helper_invalid')
  }
  return helperPath
}

/**
 * Resolves the ssh-askpass executable path from DSH_SSH_ASKPASS_PATH, packaged resources, or local
 * `native/ssh-askpass/target/{release,debug}/ssh-askpass` (works from both src/main/ssh and bundled dist/main).
 */
export function defaultAskpassHelperPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[ASKPASS_HELPER_ENV]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv

  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const binName = process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass'
  const candidates: string[] = []

  const resourcesPath = (process as unknown as { resourcesPath?: unknown }).resourcesPath
  if (typeof resourcesPath === 'string' && isAbsolute(resourcesPath)) {
    candidates.push(join(resourcesPath, binName), join(resourcesPath, 'askpass', binName))
  }

  candidates.push(
    join(moduleDir, '../../../native/ssh-askpass/target/release', binName),
    join(moduleDir, '../../native/ssh-askpass/target/release', binName),
    join(moduleDir, '../../../native/ssh-askpass/target/debug', binName),
    join(moduleDir, '../../native/ssh-askpass/target/debug', binName),
  )

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? join('/usr/local/libexec', binName)
}

export class AskpassBridge {
  readonly helperPath: string
  readonly socketPath: string
  readonly privateDir: string

  private readonly options: AskpassBridgeOptions
  private readonly clock: () => number
  private readonly capabilityTtlMs: number
  private readonly maxPendingPrompts: number
  private readonly maxConnections: number
  private readonly maxIssuedCapabilities: number
  private readonly maxLineBytes: number
  private readonly lineTimeoutMs: number
  private readonly promptTimeoutMs: number
  private readonly writeTimeoutMs: number
  private readonly ownsPrivateDir: boolean

  private readonly entries = new Map<string, CapabilityEntry>()
  private readonly activeSockets = new Set<Socket>()
  private server?: Server
  private startPromise?: Promise<void>
  private shutdownPromise?: Promise<void>
  private closed = false

  constructor(options: AskpassBridgeOptions = {}) {
    this.options = options
    this.helperPath = validateHelperPath(options.helperPath ?? defaultAskpassHelperPath(options.env ?? process.env))
    this.clock = options.clock ?? (() => Date.now())
    this.capabilityTtlMs = positiveIntOption(options.capabilityTtlMs, DEFAULT_ASKPASS_CAPABILITY_TTL_MS)
    this.maxPendingPrompts = positiveIntOption(options.maxPendingPrompts, 8)
    this.maxConnections = positiveIntOption(options.maxConnections, 32)
    this.maxIssuedCapabilities = positiveIntOption(options.maxIssuedCapabilities, 256)
    this.maxLineBytes = positiveIntOption(options.maxLineBytes, 16_384)
    this.lineTimeoutMs = positiveIntOption(options.lineTimeoutMs, 5_000)
    this.promptTimeoutMs = positiveIntOption(options.promptTimeoutMs, this.capabilityTtlMs)
    this.writeTimeoutMs = positiveIntOption(options.writeTimeoutMs, 3_000)

    const layout = this.prepareSocketLayout(options)
    this.socketPath = layout.socketPath
    this.privateDir = layout.privateDir
    this.ownsPrivateDir = layout.ownsPrivateDir

    // Auto-start listening; start() (or awaiting bridge.start()) surfaces any bind failure.
    this.startPromise = this.doStart()
    void this.startPromise.catch(() => undefined)
  }

  get listening(): boolean {
    return this.server?.listening === true
  }

  get pendingPromptCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.state === 'pending' || entry.state === 'responding') count += 1
    }
    return count
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('askpass_closed'))
    if (this.startPromise === undefined) {
      this.startPromise = this.doStart()
      void this.startPromise.catch(() => undefined)
    }
    return this.startPromise
  }

  /**
   * Mints a one-time capability bound to profile.connectionId / profile.profileRevision / attemptId.
   * Synchronous so it can back OpenSshMasterAdapterOptions.resolveAskpass (call after `await start()`).
   */
  issue(profile: ConnectionProfileV1, attemptId: string, generation?: number): IssuedAskpass {
    if (this.closed) throw new Error('askpass_closed')
    if (this.server?.listening !== true) throw new Error('askpass_not_started')
    if (
      profile === null ||
      typeof profile !== 'object' ||
      typeof profile.connectionId !== 'string' ||
      profile.connectionId.length === 0 ||
      profile.connectionId.length > 128 ||
      hasControlChars(profile.connectionId) ||
      typeof profile.profileRevision !== 'number' ||
      !Number.isInteger(profile.profileRevision) ||
      profile.profileRevision < 1 ||
      typeof attemptId !== 'string' ||
      attemptId.length === 0 ||
      attemptId.length > 128 ||
      hasControlChars(attemptId) ||
      (generation !== undefined && (!Number.isInteger(generation) || generation < 0))
    ) {
      throw new Error('askpass_issue_invalid')
    }

    this.pruneExpired()
    if (this.entries.size >= this.maxIssuedCapabilities) throw new Error('askpass_capacity_exceeded')

    let capability = randomBytes(16).toString('hex')
    while (this.entries.has(capability)) capability = randomBytes(16).toString('hex')

    const now = this.clock()
    const entry: CapabilityEntry = {
      capability,
      connectionId: profile.connectionId,
      attemptId,
      profileRevision: profile.profileRevision,
      ...(generation !== undefined ? { generation } : {}),
      createdAt: now,
      expiresAt: now + this.capabilityTtlMs,
      state: 'issued',
    }
    this.entries.set(capability, entry)
    this.armEntryTimer(entry, entry.expiresAt)

    return { askpassPath: this.helperPath, askpassCapability: capability }
  }

  /**
   * Validates prompt + reply, runs `onResponse` first, and only then writes secret/cancel to the helper socket.
   * Rejects unknown, duplicate, late/expired, invalidated, or disconnected prompts with static error codes.
   */
  async respond(promptId: string, reply: AskpassReply): Promise<void> {
    if (typeof promptId !== 'string' || !CAPABILITY_PATTERN.test(promptId)) {
      throw new Error('prompt_not_found')
    }
    const normalized = this.validateReply(reply)
    const entry = this.entries.get(promptId)
    if (
      entry === undefined ||
      entry.state !== 'pending' ||
      entry.prompt === undefined ||
      entry.socket === undefined ||
      entry.socket.destroyed ||
      !entry.socket.writable ||
      entry.socket.writableEnded
    ) {
      throw new Error('prompt_not_found')
    }
    const socket = entry.socket
    const deadline = this.entryDeadline(entry)
    if (this.closed || this.clock() >= deadline) {
      this.removeEntry(entry)
      this.sendCancelAndClose(socket)
      throw new Error('prompt_not_found')
    }

    entry.state = 'responding'
    this.clearEntryTimer(entry)

    try {
      await this.options.onResponse?.(promptId, normalized)
    } catch {
      if (this.entries.get(entry.capability) === entry) this.removeEntry(entry)
      this.sendCancelAndClose(socket)
      throw new Error('prompt_not_found')
    }

    if (
      this.closed ||
      this.entries.get(entry.capability) !== entry ||
      entry.state !== 'responding' ||
      entry.socket !== socket ||
      socket.destroyed ||
      !socket.writable ||
      socket.writableEnded ||
      this.clock() >= deadline
    ) {
      if (this.entries.get(entry.capability) === entry) this.removeEntry(entry)
      if (!socket.destroyed) socket.destroy()
      throw new Error('prompt_not_found')
    }

    // Remove from active map before writing so concurrent respond()/disconnect cannot double-send.
    this.removeEntry(entry)
    const line =
      normalized.kind === 'secret'
        ? `${JSON.stringify({ version: 1, type: 'secret', secret: normalized.value })}\n`
        : CANCEL_LINE

    const written = await this.writeLineAndEnd(socket, line)
    if (!written) throw new Error('askpass_socket_closed')
  }

  /** Invalidates every capability and pending prompt for attemptId; never writes secrets to sockets. */
  invalidate(attemptId: string): void {
    if (typeof attemptId !== 'string' || attemptId.length === 0) return
    for (const entry of [...this.entries.values()]) {
      if (entry.attemptId !== attemptId) continue
      const socket = entry.socket
      this.removeEntry(entry)
      if (socket !== undefined) this.sendCancelAndClose(socket)
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise
    this.closed = true
    this.shutdownPromise = this.doShutdown()
    return this.shutdownPromise
  }

  /* ------------------------------------------------------------------------ */
  /* Internal setup & lifecycle                                               */
  /* ------------------------------------------------------------------------ */

  private prepareSocketLayout(options: AskpassBridgeOptions): {
    socketPath: string
    privateDir: string
    ownsPrivateDir: boolean
  } {
    if (options.socketPath !== undefined && options.runtimeDir !== undefined) {
      throw new Error('askpass_option_invalid')
    }

    if (options.socketPath !== undefined) {
      const socketPath = options.socketPath
      if (
        typeof socketPath !== 'string' ||
        !isAbsolute(socketPath) ||
        socketPath.startsWith('-') ||
        hasControlChars(socketPath) ||
        Buffer.byteLength(socketPath, 'utf8') > MAX_ASKPASS_SOCKET_PATH_BYTES
      ) {
        throw new Error('askpass_socket_path_invalid')
      }
      const parent = dirname(socketPath)
      if (!existsSync(parent)) {
        try {
          mkdirSync(parent, { recursive: true, mode: 0o700 })
        } catch {
          throw new Error('askpass_socket_dir_insecure')
        }
      }
      // Parent must already be a real (non-symlink) 0700 dir owned by us; never chmod shared dirs.
      assertOwnedPrivateDir(parent, 0o700)
      if (existsSync(socketPath)) throw new Error('askpass_socket_exists')
      return { socketPath, privateDir: parent, ownsPrivateDir: false }
    }

    const baseInput = options.runtimeDir ?? tmpdir()
    if (typeof baseInput !== 'string' || baseInput.length === 0 || hasControlChars(baseInput)) {
      throw new Error('askpass_socket_path_invalid')
    }
    let baseReal: string
    try {
      if (!existsSync(baseInput)) mkdirSync(baseInput, { recursive: true, mode: 0o700 })
      baseReal = realpathSync(baseInput)
    } catch {
      throw new Error('askpass_socket_dir_insecure')
    }

    let privateDir: string
    try {
      privateDir = mkdtempSync(join(baseReal, 'dsh-ask-'))
      chmodSync(privateDir, 0o700)
    } catch {
      throw new Error('askpass_socket_dir_insecure')
    }
    try {
      assertOwnedPrivateDir(privateDir, 0o700)
      const socketPath = join(privateDir, 's.sock')
      if (Buffer.byteLength(socketPath, 'utf8') > MAX_ASKPASS_SOCKET_PATH_BYTES) {
        throw new Error('askpass_socket_path_invalid')
      }
      return { socketPath, privateDir, ownsPrivateDir: true }
    } catch (error) {
      try {
        rmdirSync(privateDir)
      } catch {
        // Best-effort cleanup of the directory we just created.
      }
      throw error
    }
  }

  private async doStart(): Promise<void> {
    if (this.closed) throw new Error('askpass_closed')

    // Re-verify private dir is still a real non-symlink directory before binding.
    assertOwnedPrivateDir(this.privateDir, 0o700)
    if (existsSync(this.socketPath)) throw new Error('askpass_socket_exists')

    const server = createServer({ allowHalfOpen: true, pauseOnConnect: false }, (socket) => {
      this.handleConnection(socket)
    })
    this.server = server

    // Persistent error listener so late server/socket errors never crash Electron Main.
    server.on('error', () => undefined)

    await new Promise<void>((resolve, reject) => {
      const onError = (): void => {
        server.removeListener('listening', onListening)
        reject(new Error('askpass_start_failed'))
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(this.socketPath)
      } catch {
        server.removeListener('listening', onListening)
        server.removeListener('error', onError)
        reject(new Error('askpass_start_failed'))
      }
    }).catch(async (error: unknown) => {
      await this.closeServerQuietly(server)
      this.cleanupSocketArtifacts()
      if (error instanceof Error && error.message === 'askpass_socket_exists') throw error
      throw new Error('askpass_start_failed')
    })

    try {
      chmodSync(this.socketPath, 0o600)
      const stat = lstatSync(this.socketPath)
      const euid = euidOrUndefined()
      if (
        !stat.isSocket() ||
        stat.isSymbolicLink() ||
        (stat.mode & 0o777) !== 0o600 ||
        (euid !== undefined && stat.uid !== euid)
      ) {
        throw new Error('askpass_socket_insecure')
      }
      assertOwnedPrivateDir(this.privateDir, 0o700)
    } catch {
      await this.closeServerQuietly(server)
      this.cleanupSocketArtifacts()
      throw new Error('askpass_start_failed')
    }
  }

  private async doShutdown(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      const socket = entry.socket
      this.removeEntry(entry)
      if (socket !== undefined) socket.destroy()
    }
    for (const socket of [...this.activeSockets]) socket.destroy()
    this.activeSockets.clear()

    const server = this.server
    this.server = undefined
    if (server !== undefined) await this.closeServerQuietly(server)
    this.cleanupSocketArtifacts()
  }

  private async closeServerQuietly(server: Server): Promise<void> {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  private cleanupSocketArtifacts(): void {
    try {
      const stat = lstatSync(this.socketPath)
      // Only unlink an actual socket file — never follow or delete symlinks / regular files.
      if (stat.isSocket() && !stat.isSymbolicLink()) unlinkSync(this.socketPath)
    } catch {
      // Already removed.
    }
    if (this.ownsPrivateDir) {
      try {
        const dirStat = lstatSync(this.privateDir)
        if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) rmdirSync(this.privateDir)
      } catch {
        // Non-empty or already removed: never recursively force-delete.
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Connection & JSONL handling                                              */
  /* ------------------------------------------------------------------------ */

  private handleConnection(socket: Socket): void {
    // Permanent error isolation: EPIPE/ECONNRESET on late replies never crashes Main.
    socket.on('error', () => {
      socket.destroy()
    })

    if (this.closed || this.server?.listening !== true || this.activeSockets.size >= this.maxConnections) {
      socket.destroy()
      return
    }

    this.activeSockets.add(socket)
    let buffer: Buffer = Buffer.alloc(0)
    let lineHandled = false
    let closed = false
    let boundEntry: CapabilityEntry | undefined

    const lineTimer = setTimeout(() => {
      if (!lineHandled && !closed) {
        lineHandled = true
        socket.destroy()
      }
    }, this.lineTimeoutMs)
    lineTimer.unref?.()

    const cleanupEntry = (): void => {
      if (boundEntry === undefined) return
      if (this.entries.get(boundEntry.capability) === boundEntry) {
        this.removeEntry(boundEntry)
      }
    }

    socket.on('close', () => {
      closed = true
      clearTimeout(lineTimer)
      this.activeSockets.delete(socket)
      // Disconnect before settle cancels the pending prompt locally; late respond() cannot match.
      cleanupEntry()
    })

    socket.on('end', () => {
      // Helper contract: connect -> write one JSONL line -> read response line -> close.
      // It never half-closes write while still expecting a response, so receiving EOF on
      // our readable side before answering means helper exited/timed out/disconnected.
      // Fail closed: remove the prompt immediately and close our handle (releasing 'close').
      lineHandled = true
      clearTimeout(lineTimer)
      cleanupEntry()
      socket.destroy()
    })

    const onData = (chunk: Buffer): void => {
      if (lineHandled || closed) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])

      const newlineIndex = buffer.indexOf(0x0a)
      if (newlineIndex === -1) {
        if (buffer.length > this.maxLineBytes) {
          lineHandled = true
          clearTimeout(lineTimer)
          buffer = Buffer.alloc(0)
          socket.destroy()
        }
        return
      }

      lineHandled = true
      clearTimeout(lineTimer)
      socket.removeListener('data', onData)
      // Drain & discard any further client bytes in flowing mode (never buffer them, and
      // never pause the handle so EOF/error/close notifications keep flowing promptly).
      socket.on('data', () => undefined)

      // Strict single-line protocol: reject pipelined extra lines or oversize line.
      const trailing = buffer.subarray(newlineIndex + 1)
      const lineBuf = buffer.subarray(0, newlineIndex)
      buffer = Buffer.alloc(0)

      if (newlineIndex > this.maxLineBytes || trailing.length > 0) {
        socket.destroy()
        return
      }

      this.handleRequestLine(socket, lineBuf, (entry) => {
        boundEntry = entry
      }).catch(() => {
        if (!socket.destroyed) socket.destroy()
      })
    }

    socket.on('data', onData)
  }

  private async handleRequestLine(
    socket: Socket,
    lineBuf: Buffer,
    bindEntry: (entry: CapabilityEntry) => void,
  ): Promise<void> {
    if (this.closed || socket.destroyed) return

    const rejectRequest = (): void => {
      this.sendCancelAndClose(socket)
    }

    if (!isUtf8(lineBuf)) {
      rejectRequest()
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(lineBuf.toString('utf8'))
    } catch {
      // Never include SyntaxError message/cause (V8 may quote input snippets).
      rejectRequest()
      return
    }

    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== REQUEST_KEYS.size ||
      !Object.keys(parsed).every((key) => REQUEST_KEYS.has(key)) ||
      parsed.version !== 1 ||
      parsed.type !== 'request' ||
      typeof parsed.capability !== 'string' ||
      !CAPABILITY_PATTERN.test(parsed.capability) ||
      typeof parsed.prompt !== 'string' ||
      Buffer.byteLength(parsed.prompt, 'utf8') > MAX_ASKPASS_PROMPT_BYTES ||
      parsed.prompt.includes('\0')
    ) {
      rejectRequest()
      return
    }

    this.pruneExpired()
    const entry = this.entries.get(parsed.capability)
    if (entry === undefined || entry.state !== 'issued') {
      // Unknown, wrong, duplicate/consumed, or invalidated capability -> explicit cancel.
      rejectRequest()
      return
    }

    if (this.pendingPromptCount >= this.maxPendingPrompts) {
      rejectRequest()
      return
    }

    // Atomically consume the one-time capability BEFORE any await / callback.
    this.clearEntryTimer(entry)
    const now = this.clock()
    const promptDeadline = Math.min(entry.expiresAt, now + this.promptTimeoutMs)
    entry.state = 'pending'
    entry.socket = socket
    entry.prompt = parsed.prompt
    entry.promptExpiresAt = promptDeadline
    bindEntry(entry)
    this.armEntryTimer(entry, promptDeadline)

    try {
      await this.options.onRequest?.({
        promptId: entry.capability,
        connectionId: entry.connectionId,
        attemptId: entry.attemptId,
        prompt: parsed.prompt,
      })
    } catch {
      // Only clean up if respond() has not already claimed this entry concurrently.
      if (this.entries.get(entry.capability) === entry && entry.state === 'pending') {
        this.removeEntry(entry)
        this.sendCancelAndClose(socket)
      }
      return
    }

    // If entry is gone, closed by peer, or already claimed by respond() ('responding'),
    // handleRequestLine must not touch entry state or socket lifecycle anymore.
    if (this.entries.get(entry.capability) !== entry || entry.state !== 'pending') return
    if (this.closed || socket.destroyed || socket.writableEnded || this.clock() >= this.entryDeadline(entry)) {
      if (this.entries.get(entry.capability) === entry) {
        this.removeEntry(entry)
        if (!socket.destroyed) this.sendCancelAndClose(socket)
      }
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Entry & timer helpers                                                    */
  /* ------------------------------------------------------------------------ */

  private entryDeadline(entry: CapabilityEntry): number {
    return Math.min(entry.expiresAt, entry.promptExpiresAt ?? entry.expiresAt)
  }

  private armEntryTimer(entry: CapabilityEntry, deadline: number): void {
    this.clearEntryTimer(entry)
    const delay = Math.max(1, deadline - this.clock())
    entry.timer = setTimeout(() => {
      if (this.entries.get(entry.capability) !== entry) return
      const now = this.clock()
      const effectiveDeadline = this.entryDeadline(entry)
      if (now < effectiveDeadline) {
        // Injected clock advanced less than wall timer: re-arm without early expiry.
        this.armEntryTimer(entry, effectiveDeadline)
        return
      }
      const socket = entry.socket
      this.removeEntry(entry)
      if (socket !== undefined) this.sendCancelAndClose(socket)
    }, delay)
    entry.timer.unref?.()
  }

  private clearEntryTimer(entry: CapabilityEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  private removeEntry(entry: CapabilityEntry): void {
    this.clearEntryTimer(entry)
    if (this.entries.get(entry.capability) === entry) {
      this.entries.delete(entry.capability)
    }
    // Shorten prompt/secret reference lifetime in Main memory.
    entry.prompt = undefined
  }

  private pruneExpired(): void {
    const now = this.clock()
    for (const entry of [...this.entries.values()]) {
      if (now >= this.entryDeadline(entry)) {
        const socket = entry.socket
        this.removeEntry(entry)
        if (socket !== undefined) this.sendCancelAndClose(socket)
      }
    }
  }

  private validateReply(reply: AskpassReply): AskpassReply {
    if (!isRecord(reply)) throw new Error('askpass_reply_invalid')
    if (reply.kind === 'cancel') {
      const keys = Object.keys(reply)
      if (keys.length !== 1 || keys[0] !== 'kind') throw new Error('askpass_reply_invalid')
      return { kind: 'cancel' }
    }
    if (reply.kind === 'secret') {
      const keys = Object.keys(reply)
      if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('value')) {
        throw new Error('askpass_reply_invalid')
      }
      const value = reply.value
      if (
        typeof value !== 'string' ||
        value.length === 0 ||
        Buffer.byteLength(value, 'utf8') > MAX_ASKPASS_SECRET_BYTES ||
        value.includes('\n') ||
        value.includes('\r') ||
        value.includes('\0')
      ) {
        throw new Error('askpass_reply_invalid')
      }
      return { kind: 'secret', value }
    }
    throw new Error('askpass_reply_invalid')
  }

  private sendCancelAndClose(socket: Socket): void {
    if (socket.destroyed) return
    if (!socket.writable || socket.writableEnded) {
      socket.destroy()
      return
    }
    try {
      socket.end(CANCEL_LINE, 'utf8', () => {
        socket.destroy()
      })
    } catch {
      socket.destroy()
    }
  }

  private writeLineAndEnd(socket: Socket, line: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (socket.destroyed || !socket.writable || socket.writableEnded) {
        socket.destroy()
        resolve(false)
        return
      }
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeListener('close', onClose)
        if (ok) socket.destroySoon()
        else socket.destroy()
        resolve(ok)
      }
      const onClose = (): void => finish(false)
      const timer = setTimeout(() => finish(socket.writableFinished), this.writeTimeoutMs)
      timer.unref?.()
      socket.once('close', onClose)
      try {
        socket.end(line, 'utf8', () => finish(true))
      } catch {
        finish(false)
      }
    })
  }
}

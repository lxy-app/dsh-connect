import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ASKPASS_HELPER_ENV,
  ASKPASS_SOCKET_ENV,
  AskpassBridge,
  defaultAskpassHelperPath,
  type AskpassBridgeOptions,
  type AskpassPromptRequest,
  type AskpassReply,
} from '../../src/main/ssh/askpass-bridge.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'

const openBridges = new Set<AskpassBridge>()
const clientSockets = new Set<Socket>()
const tempDirs = new Set<string>()
const childProcesses = new Set<ChildProcess>()

afterEach(async () => {
  for (const child of childProcesses) {
    try {
      child.kill('SIGKILL')
    } catch {
      // Already exited.
    }
  }
  childProcesses.clear()
  for (const socket of clientSockets) socket.destroy()
  clientSockets.clear()
  await Promise.allSettled([...openBridges].map(async (bridge) => bridge.shutdown()))
  openBridges.clear()
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort temp cleanup.
    }
  }
  tempDirs.clear()
})

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'abt-'))
  chmodSync(dir, 0o700)
  tempDirs.add(dir)
  return dir
}

function makePrivateSubdir(parent: string, name: string): string {
  const dir = join(parent, name)
  mkdirSync(dir, { mode: 0o700 })
  chmodSync(dir, 0o700)
  return dir
}

function trackBridge(options: AskpassBridgeOptions = {}): AskpassBridge {
  const bridge = new AskpassBridge(options)
  openBridges.add(bridge)
  return bridge
}

function makeProfile(overrides?: Partial<ConnectionProfileV1>): ConnectionProfileV1 {
  const connectionId = overrides?.connectionId ?? randomUUID()
  return {
    connectionId,
    profileRevision: 1,
    displayName: 'test-host',
    color: '#3b82f6',
    favorite: false,
    ssh: { target: 'example.test', port: 22, authMethod: 'password' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: 13080 },
    partitionKey: `persist:dshc-instance-${connectionId}`,
    reconnect: { enabled: false, maxAttempts: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

interface ClientRun {
  socket: Socket
  done: Promise<{ raw: string; closed: boolean }>
}

/**
 * Opens a real UDS client, immediately starts collecting all bytes until close (or safety timeout),
 * then writes payload (optionally split across chunks and/or half-closing write side).
 */
function openClient(
  socketPath: string,
  payload: string | Record<string, unknown>,
  options?: { splitAt?: number; endAfterWrite?: boolean; timeoutMs?: number },
): Promise<ClientRun> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath })
    clientSockets.add(socket)
    const onEarlyError = (error: Error): void => {
      clientSockets.delete(socket)
      reject(error)
    }
    socket.once('error', onEarlyError)
    socket.once('connect', () => {
      socket.removeListener('error', onEarlyError)
      let raw = ''
      let settled = false
      const done = new Promise<{ raw: string; closed: boolean }>((res) => {
        const finish = (closed: boolean): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          socket.removeListener('close', onClose)
          if (!socket.destroyed) socket.destroy()
          clientSockets.delete(socket)
          res({ raw, closed })
        }
        const onClose = (): void => finish(true)
        const timer = setTimeout(() => finish(false), options?.timeoutMs ?? 3_000)
        timer.unref?.()
        socket.on('data', (chunk: Buffer) => {
          raw += chunk.toString('utf8')
        })
        socket.on('error', () => {
          // Socket error is always followed by close; collector resolves on close.
        })
        socket.on('close', onClose)
      })

      const text = typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`
      const splitAt = options?.splitAt
      if (splitAt !== undefined && splitAt > 0 && splitAt < text.length) {
        socket.write(text.slice(0, splitAt))
        setTimeout(() => {
          if (!socket.destroyed) {
            socket.write(text.slice(splitAt))
            if (options?.endAfterWrite === true) socket.end()
          }
        }, 5)
      } else {
        socket.write(text)
        if (options?.endAfterWrite === true) socket.end()
      }
      resolve({ socket, done })
    })
  })
}

function parseSingleLine(raw: string): Record<string, unknown> {
  expect(raw.endsWith('\n')).toBe(true)
  expect(raw.slice(0, -1).includes('\n')).toBe(false)
  const parsed: unknown = JSON.parse(raw.slice(0, -1))
  expect(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)).toBe(true)
  return parsed as Record<string, unknown>
}

function expectCancelLine(raw: string): void {
  expect(parseSingleLine(raw)).toEqual({ version: 1, type: 'cancel' })
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (condition()) return
    if (Date.now() - start > timeoutMs) throw new Error('condition_timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/* -------------------------------------------------------------------------- */
/* Socket privacy / permissions / helper path resolution                      */
/* -------------------------------------------------------------------------- */

describe('AskpassBridge socket privacy, permissions and helper path lookup', () => {
  it('creates a private 0700 non-symlink directory and 0600 socket within 90 bytes and cleans them on shutdown', async () => {
    const base = makeTempDir()
    const bridge = trackBridge({ runtimeDir: base })
    expect(Buffer.byteLength(bridge.socketPath, 'utf8')).toBeLessThanOrEqual(90)
    await bridge.start()

    const dirStat = lstatSync(bridge.privateDir)
    expect(dirStat.isDirectory()).toBe(true)
    expect(dirStat.isSymbolicLink()).toBe(false)
    expect(dirStat.mode & 0o777).toBe(0o700)

    const socketStat = lstatSync(bridge.socketPath)
    expect(socketStat.isSocket()).toBe(true)
    expect(socketStat.isSymbolicLink()).toBe(false)
    expect(socketStat.mode & 0o777).toBe(0o600)
    if (typeof process.geteuid === 'function') {
      expect(socketStat.uid).toBe(process.geteuid())
      expect(dirStat.uid).toBe(process.geteuid())
    }

    expect(bridge.listening).toBe(true)
    await bridge.shutdown()
    expect(existsSync(bridge.socketPath)).toBe(false)
    expect(existsSync(bridge.privateDir)).toBe(false)
    await bridge.shutdown()
    expect(bridge.listening).toBe(false)
  })

  it('rejects >90B socket paths, symlinked parent dirs, insecure dirs, and pre-existing files/symlinks without deleting them', () => {
    const base = makeTempDir()
    const longDir = makePrivateSubdir(base, 'x'.repeat(100))
    expect(() => trackBridge({ socketPath: join(longDir, 's.sock') })).toThrow('askpass_socket_path_invalid')

    const realParent = makePrivateSubdir(base, 'real-parent')
    const linkParent = join(base, 'link-parent')
    symlinkSync(realParent, linkParent)
    expect(() => trackBridge({ socketPath: join(linkParent, 's.sock') })).toThrow('askpass_socket_dir_insecure')

    const wideParent = makePrivateSubdir(base, 'wide-parent')
    chmodSync(wideParent, 0o755)
    expect(() => trackBridge({ socketPath: join(wideParent, 's.sock') })).toThrow('askpass_socket_dir_insecure')
    expect(lstatSync(wideParent).mode & 0o777).toBe(0o755)

    const fileParent = makePrivateSubdir(base, 'file-parent')
    const occupied = join(fileParent, 's.sock')
    writeFileSync(occupied, 'do-not-delete', { mode: 0o600 })
    expect(() => trackBridge({ socketPath: occupied })).toThrow('askpass_socket_exists')
    expect(readFileSync(occupied, 'utf8')).toBe('do-not-delete')

    const victim = join(base, 'victim.txt')
    writeFileSync(victim, 'victim-content', { mode: 0o600 })
    const symlinkSocket = join(fileParent, 'link.sock')
    symlinkSync(victim, symlinkSocket)
    expect(() => trackBridge({ socketPath: symlinkSocket })).toThrow('askpass_socket_exists')
    expect(lstatSync(symlinkSocket).isSymbolicLink()).toBe(true)
    expect(readFileSync(victim, 'utf8')).toBe('victim-content')
  })

  it('never touches symlink targets or sibling files when socketPath is replaced before shutdown', async () => {
    const base = makeTempDir()
    const bridge = trackBridge({ runtimeDir: base })
    await bridge.start()

    const victim = join(base, 'victim.txt')
    writeFileSync(victim, 'still-here', { mode: 0o600 })
    const sibling = join(bridge.privateDir, 'keep.txt')
    writeFileSync(sibling, 'keep-me', { mode: 0o600 })
    unlinkSync(bridge.socketPath)
    symlinkSync(victim, bridge.socketPath)

    await bridge.shutdown()
    // Never follow symlinks or delete their targets, and never recursively wipe privateDir.
    expect(existsSync(victim)).toBe(true)
    expect(readFileSync(victim, 'utf8')).toBe('still-here')
    expect(existsSync(sibling)).toBe(true)
    expect(readFileSync(sibling, 'utf8')).toBe('keep-me')
    expect(existsSync(bridge.privateDir)).toBe(true)
  })

  it('supports DSH_SSH_ASKPASS_PATH env override, explicit helperPath priority, and default target lookup', async () => {
    const envPath = '/opt/dsh-bin/ssh-askpass-env'
    expect(defaultAskpassHelperPath({ [ASKPASS_HELPER_ENV]: envPath })).toBe(envPath)
    expect(ASKPASS_SOCKET_ENV).toBe('DSH_SSH_ASKPASS_SOCKET')

    const bridge = trackBridge({
      helperPath: '/opt/dsh-bin/ssh-askpass-explicit',
      env: { [ASKPASS_HELPER_ENV]: envPath },
      runtimeDir: makeTempDir(),
    })
    await bridge.start()
    expect(bridge.helperPath).toBe('/opt/dsh-bin/ssh-askpass-explicit')
    const issued = bridge.issue(makeProfile(), 'attempt-1')
    expect(issued.askpassPath).toBe('/opt/dsh-bin/ssh-askpass-explicit')

    const envBridge = trackBridge({ env: { [ASKPASS_HELPER_ENV]: envPath }, runtimeDir: makeTempDir() })
    expect(envBridge.helperPath).toBe(envPath)

    expect(() => trackBridge({ helperPath: '' })).toThrow('askpass_helper_invalid')
    expect(() => trackBridge({ helperPath: 'relative/ssh-askpass' })).toThrow('askpass_helper_invalid')
    expect(() => trackBridge({ helperPath: '/tmp/askpass\nbad' })).toThrow('askpass_helper_invalid')
    expect(() => trackBridge({ socketPath: join(makeTempDir(), 'a.sock'), runtimeDir: makeTempDir() })).toThrow(
      'askpass_option_invalid',
    )
  })

  it('rejects issue before start completes or after shutdown, and validates issue arguments', async () => {
    const base = makeTempDir()
    // Use explicit runtimeDir path longer so start is async; immediately calling issue before listening rejects.
    const bridge = new AskpassBridge({ runtimeDir: base })
    openBridges.add(bridge)
    if (!bridge.listening) {
      expect(() => bridge.issue(makeProfile(), 'attempt-1')).toThrow('askpass_not_started')
    }
    await bridge.start()
    const profile = makeProfile()
    expect(() => bridge.issue(profile, '')).toThrow('askpass_issue_invalid')
    expect(() => bridge.issue(profile, 'attempt\nbad')).toThrow('askpass_issue_invalid')
    await bridge.shutdown()
    expect(() => bridge.issue(profile, 'attempt-1')).toThrow('askpass_closed')
    await expect(bridge.start()).rejects.toThrow('askpass_closed')
  })
})

/* -------------------------------------------------------------------------- */
/* Core JSONL / secret / cancel flows over real UDS                            */
/* -------------------------------------------------------------------------- */

describe('AskpassBridge JSONL protocol over real UDS', () => {
  it('delivers a secret after onResponse, with promptId === capability, strict response shape and one-time respond', async () => {
    const profile = makeProfile()
    const secret = 'p@ssw0rd-秘密-42'
    const promptText = "alice@example.test's password: "
    const events: string[] = []
    const requests: AskpassPromptRequest[] = []
    const onResponse = vi.fn(async (_promptId: string, reply: AskpassReply) => {
      events.push(`onResponse:${reply.kind}`)
    })
    const onRequest = vi.fn((input: AskpassPromptRequest) => {
      events.push('onRequest')
      requests.push(input)
    })

    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest, onResponse })
    await bridge.start()
    const issued = bridge.issue(profile, 'attempt-xyz', 7)
    expect(issued.askpassPath).toBe(bridge.helperPath)
    expect(issued.askpassCapability).toMatch(/^[0-9a-f]{32}$/)

    const line =
      JSON.stringify({ version: 1, type: 'request', capability: issued.askpassCapability, prompt: promptText }) + '\n'
    const client = await openClient(bridge.socketPath, line, { splitAt: 17 })

    await waitFor(() => requests.length === 1)
    expect(requests[0]).toEqual({
      promptId: issued.askpassCapability,
      connectionId: profile.connectionId,
      attemptId: 'attempt-xyz',
      prompt: promptText,
    })
    expect(bridge.pendingPromptCount).toBe(1)

    await bridge.respond(issued.askpassCapability, { kind: 'secret', value: secret })
    const result = await client.done

    expect(events.slice(0, 2)).toEqual(['onRequest', 'onResponse:secret'])
    expect(result.closed).toBe(true)
    expect(result.raw).toBe(`${JSON.stringify({ version: 1, type: 'secret', secret })}\n`)
    expect(parseSingleLine(result.raw)).toEqual({ version: 1, type: 'secret', secret })
    expect(onResponse).toHaveBeenCalledTimes(1)
    expect(onResponse).toHaveBeenCalledWith(issued.askpassCapability, { kind: 'secret', value: secret })

    await expect(bridge.respond(issued.askpassCapability, { kind: 'secret', value: 'other' })).rejects.toThrow(
      'prompt_not_found',
    )
    await expect(bridge.respond(issued.askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    expect(onResponse).toHaveBeenCalledTimes(1)
  })

  it('supports onRequest matching ConnectionService.requestAuthPrompt callback signature directly', async () => {
    const profile = makeProfile()
    const serviceLike = {
      requestAuthPrompt: vi.fn(async (_input: { promptId: string; connectionId: string; attemptId: string; prompt: string }) => {
        return undefined
      }),
    }
    // Direct callback shape: (input: {promptId, connectionId, attemptId, prompt}) => Promise<void>
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest: serviceLike.requestAuthPrompt })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-1')
    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => serviceLike.requestAuthPrompt.mock.calls.length === 1)
    expect(serviceLike.requestAuthPrompt.mock.calls[0]?.[0]).toEqual({
      promptId: askpassCapability,
      connectionId: profile.connectionId,
      attemptId: 'attempt-1',
      prompt: 'Password:',
    })
    await bridge.respond(askpassCapability, { kind: 'cancel' })
    expectCancelLine((await client.done).raw)
  })

  it('delivers cancel over UDS and invokes onResponse with cancel reply', async () => {
    const profile = makeProfile()
    const seen = deferred<AskpassPromptRequest>()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      onRequest: (input) => seen.resolve(input),
      onResponse,
    })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-cancel')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Enter passphrase for key:',
    })
    const req = await seen.promise
    expect(req.promptId).toBe(askpassCapability)

    await bridge.respond(req.promptId, { kind: 'cancel' })
    const result = await client.done
    expectCancelLine(result.raw)
    expect(onResponse).toHaveBeenCalledWith(askpassCapability, { kind: 'cancel' })
    expect(bridge.pendingPromptCount).toBe(0)
  })

  it('rejects respond before a socket consumes the capability and rejects non-capability promptIds', async () => {
    const profile = makeProfile()
    const onResponse = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onResponse })
    await bridge.start()
    const issued = bridge.issue(profile, 'attempt-1')

    await expect(bridge.respond(issued.askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    await expect(bridge.respond('some-other-id', { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    await expect(bridge.respond(randomBytes(16).toString('hex'), { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()
  })

  it('never sends secret to socket when onResponse rejects, and never leaks secret/prompt in error messages or stacks', async () => {
    const profile = makeProfile()
    const secret = 'super-private-secret-value-999'
    const promptText = 'sensitive-prompt-do-not-leak: '
    let seenPromptId = ''
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      onRequest: (input) => {
        seenPromptId = input.promptId
      },
      onResponse: () => {
        throw new Error(`prompt_not_found:${secret}:${promptText}`)
      },
    })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-1')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: promptText,
    })
    await waitFor(() => seenPromptId !== '')
    await expect(bridge.respond(seenPromptId, { kind: 'secret', value: secret })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error)
      const err = error as Error
      expect(`${err.message}\n${err.stack ?? ''}`).not.toContain(secret)
      expect(`${err.message}\n${err.stack ?? ''}`).not.toContain(promptText)
      return true
    })
    const result = await client.done
    expect(result.raw).not.toContain(secret)
    expect(result.raw).not.toContain(promptText)
    if (result.raw.length > 0) expectCancelLine(result.raw)
  })

  it('rejects invalid secret/cancel payloads before onResponse and allows a subsequent valid cancel', async () => {
    const profile = makeProfile()
    const onResponse = vi.fn(async () => undefined)
    const promptSeen = deferred<string>()
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      onRequest: (input) => promptSeen.resolve(input.promptId),
      onResponse,
    })
    await bridge.start()
    const issued = bridge.issue(profile, 'attempt-1')
    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: issued.askpassCapability,
      prompt: 'Passphrase:',
    })
    const promptId = await promptSeen.promise

    const invalidReplies: unknown[] = [
      { kind: 'secret', value: '' },
      { kind: 'secret', value: 'line1\nline2' },
      { kind: 'secret', value: 'line1\rline2' },
      { kind: 'secret', value: 'nul\0secret' },
      { kind: 'secret', value: 'x'.repeat(4097) },
      { kind: 'cancel', value: 'unexpected-extra-field' },
      { kind: 'unknown' },
      null,
    ]
    for (const bad of invalidReplies) {
      await expect(bridge.respond(promptId, bad as AskpassReply)).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe('askpass_reply_invalid')
        return true
      })
    }
    expect(onResponse).not.toHaveBeenCalled()
    // Prompt is still pending and can be answered with a valid cancel.
    await bridge.respond(promptId, { kind: 'cancel' })
    expectCancelLine((await client.done).raw)
    expect(bridge.pendingPromptCount).toBe(0)
  })

  it('rejects prompts when onRequest throws (e.g. stale attempt/phase in ConnectionService) and fails closed', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn(() => {
      throw new Error('stale_event_ignored')
    })
    const onResponse = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest, onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-stale')

    const result = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    expectCancelLine((await result.done).raw)
    expect(bridge.pendingPromptCount).toBe(0)
    await expect(bridge.respond(askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()
  })
})

/* -------------------------------------------------------------------------- */
/* One-time, expiry, wrong token, invalidate, disconnect, races               */
/* -------------------------------------------------------------------------- */

describe('AskpassBridge capability lifecycle and failure-closed gating', () => {
  it('enforces one-time capability: concurrent and sequential duplicate connections get cancel and onRequest runs once', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest, onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-once')

    // Two concurrent connections present the exact same valid capability at the same time.
    const req = { version: 1, type: 'request', capability: askpassCapability, prompt: 'Password:' }
    const c1 = await openClient(bridge.socketPath, req)
    const c2 = await openClient(bridge.socketPath, req)

    await waitFor(() => onRequest.mock.calls.length >= 1)
    // One connection wins consumption; the other receives cancel without onRequest.
    await waitFor(() => bridge.pendingPromptCount === 1 && onRequest.mock.calls.length === 1)

    // Sequential third attempt while first is pending or after completion also fails.
    const c3 = await openClient(bridge.socketPath, req)
    expectCancelLine((await c3.done).raw)

    await bridge.respond(askpassCapability, { kind: 'secret', value: 'one-time-secret' })
    const r1 = await c1.done
    const r2 = await c2.done

    // Exactly one of c1/c2 got the secret and the other got cancel; neither got two lines.
    const secretJson = JSON.stringify({ version: 1, type: 'secret', secret: 'one-time-secret' }) + '\n'
    const cancelJson = JSON.stringify({ version: 1, type: 'cancel' }) + '\n'
    expect([r1.raw, r2.raw].sort()).toEqual([secretJson, cancelJson].sort())
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(onResponse).toHaveBeenCalledTimes(1)

    // After completion, re-presenting the same capability again gets cancel (not a new prompt).
    const c4 = await openClient(bridge.socketPath, req)
    expectCancelLine((await c4.done).raw)
    expect(onRequest).toHaveBeenCalledTimes(1)
  })

  it('rejects wrong/malformed tokens, wrong version/type, extra fields and bad JSON without consuming a real capability', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-auth')

    const badPayloads: Array<string | Record<string, unknown>> = [
      { version: 1, type: 'request', capability: randomBytes(16).toString('hex'), prompt: 'Password:' },
      { version: 1, type: 'request', capability: 'short-token', prompt: 'Password:' },
      { version: 1, type: 'request', capability: askpassCapability.toUpperCase(), prompt: 'Password:' },
      { version: 2, type: 'request', capability: askpassCapability, prompt: 'Password:' },
      { version: 1, type: 'exec', capability: askpassCapability, prompt: 'Password:' },
      { version: 1, type: 'request', capability: askpassCapability, prompt: 'Password:', command: '/bin/sh' },
      { version: 1, type: 'request', capability: askpassCapability },
      { version: 1, type: 'request', capability: 123, prompt: 'Password:' },
      '{"version":1,"type":"request",broken\n',
      '[]\n',
      'null\n',
    ]
    for (const bad of badPayloads) {
      const client = await openClient(bridge.socketPath, bad)
      expectCancelLine((await client.done).raw)
    }
    expect(onRequest).not.toHaveBeenCalled()

    // Legitimate capability is still intact and works after all hostile probes.
    const okClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => onRequest.mock.calls.length === 1)
    await bridge.respond(askpassCapability, { kind: 'secret', value: 'valid-secret' })
    expect(parseSingleLine((await okClient.done).raw)).toEqual({
      version: 1,
      type: 'secret',
      secret: 'valid-secret',
    })
  })

  it('expires unused capabilities by injected clock and rejects expired/late respond without onResponse', async () => {
    let now = 10_000_000
    const profile = makeProfile()
    const onRequest = vi.fn()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      clock: () => now,
      capabilityTtlMs: 60_000,
      onRequest,
      onResponse,
    })
    await bridge.start()

    // Unused capability expires after 60s.
    const expiredIssue = bridge.issue(profile, 'attempt-exp-1')
    now += 60_001
    const expiredClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: expiredIssue.askpassCapability,
      prompt: 'Password:',
    })
    expectCancelLine((await expiredClient.done).raw)
    expect(onRequest).not.toHaveBeenCalled()

    // Consumed capability whose prompt deadline passes -> respond() is late and rejected.
    const secondIssue = bridge.issue(profile, 'attempt-exp-2')
    const pendingClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: secondIssue.askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => onRequest.mock.calls.length === 1)
    expect(bridge.pendingPromptCount).toBe(1)

    now += 60_001
    await expect(
      bridge.respond(secondIssue.askpassCapability, { kind: 'secret', value: 'too-late-secret' }),
    ).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()
    const result = await pendingClient.done
    expect(result.raw).not.toContain('too-late-secret')
    if (result.raw.length > 0) expectCancelLine(result.raw)
    expect(bridge.pendingPromptCount).toBe(0)
  })

  it('enforces promptTimeoutMs independently of capability TTL using real timers', async () => {
    const profile = makeProfile()
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      capabilityTtlMs: 60_000,
      promptTimeoutMs: 60,
    })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-short-prompt')
    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)
    const result = await client.done
    expectCancelLine(result.raw)
    await expect(bridge.respond(askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
  })

  it('invalidate(attemptId) cancels pending sockets, kills unused capabilities for that attempt only, and blocks respond', async () => {
    const profile = makeProfile()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onResponse })
    await bridge.start()

    const pendingA = bridge.issue(profile, 'attempt-1')
    const unusedA = bridge.issue(profile, 'attempt-1')
    const otherB = bridge.issue(makeProfile(), 'attempt-2')

    const pendingClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: pendingA.askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)

    bridge.invalidate('attempt-1')

    const pendingResult = await pendingClient.done
    expectCancelLine(pendingResult.raw)
    await expect(
      bridge.respond(pendingA.askpassCapability, { kind: 'secret', value: 'secret-after-invalidate' }),
    ).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()

    const unusedClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: unusedA.askpassCapability,
      prompt: 'Password:',
    })
    expectCancelLine((await unusedClient.done).raw)

    // Other attempt is unaffected.
    const otherClient = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: otherB.askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)
    await bridge.respond(otherB.askpassCapability, { kind: 'cancel' })
    expectCancelLine((await otherClient.done).raw)
  })

  it('cleans up prompt on socket disconnect before respond and rejects late respond without onResponse or secret', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest, onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-drop')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => onRequest.mock.calls.length === 1 && bridge.pendingPromptCount === 1)
    client.socket.destroy()
    await client.done
    await waitFor(() => bridge.pendingPromptCount === 0)

    await expect(
      bridge.respond(askpassCapability, { kind: 'secret', value: 'secret-after-disconnect' }),
    ).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()
  })

  it('aborts secret delivery if socket disconnects while onResponse is in flight', async () => {
    const profile = makeProfile()
    const responseGate = deferred()
    let receivedAnyBytes = false
    const onResponse = vi.fn(async () => responseGate.promise)
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-race')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    client.socket.on('data', () => {
      receivedAnyBytes = true
    })
    await waitFor(() => bridge.pendingPromptCount === 1)

    const respondPromise = bridge.respond(askpassCapability, { kind: 'secret', value: 'in-flight-secret' })
    const outcome = respondPromise.then(
      () => 'resolved',
      (error: unknown) => (error as Error).message,
    )
    // Let onResponse start, then disconnect helper before releasing onResponse.
    await waitFor(() => onResponse.mock.calls.length === 1)
    client.socket.destroy()
    await client.done
    responseGate.resolve()

    expect(await outcome).toBe('prompt_not_found')
    expect(receivedAnyBytes).toBe(false)
    expect(bridge.pendingPromptCount).toBe(0)
  })

  it('aborts cleanly when socket disconnects while onRequest callback is still running', async () => {
    const profile = makeProfile()
    const requestGate = deferred()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest: () => requestGate.promise })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-slow-req')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)
    client.socket.destroy()
    await client.done
    await waitFor(() => bridge.pendingPromptCount === 0)
    requestGate.resolve()
    await expect(bridge.respond(askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
  })

  it('prevents concurrent double respond from both passing validation and calling onResponse twice', async () => {
    const profile = makeProfile()
    const responseGate = deferred()
    const onResponse = vi.fn(() => responseGate.promise)
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-double-respond')

    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)

    const first = bridge.respond(askpassCapability, { kind: 'secret', value: 'first-secret' })
    const second = bridge.respond(askpassCapability, { kind: 'secret', value: 'second-secret' })
    await expect(second).rejects.toThrow('prompt_not_found')
    responseGate.resolve()
    await first

    const result = await client.done
    expect(result.raw).toBe(`${JSON.stringify({ version: 1, type: 'secret', secret: 'first-secret' })}\n`)
    expect(onResponse).toHaveBeenCalledTimes(1)
  })
})

/* -------------------------------------------------------------------------- */
/* Resource limits, single-line framing, timeouts and shutdown                */
/* -------------------------------------------------------------------------- */

describe('AskpassBridge limits, single-line framing, timeouts and shutdown', () => {
  it('enforces maxLineBytes for lines without newline and lines terminated beyond limit, without calling onRequest', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), maxLineBytes: 256, onRequest })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-line-limit')

    // Oversize without newline -> destroyed immediately.
    const noNewline = await openClient(bridge.socketPath, 'x'.repeat(1_024))
    expect((await noNewline.done).raw).toBe('')

    // Oversize with newline -> rejected, no onRequest.
    const tooLong = JSON.stringify({
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'p'.repeat(400),
    }) + '\n'
    const withNewline = await openClient(bridge.socketPath, tooLong)
    const result = await withNewline.done
    expect(result.raw).not.toContain('secret')
    expect(onRequest).not.toHaveBeenCalled()

    // Prompt > 4096 bytes (within maxLineBytes) -> cancel, no onRequest.
    const bigPromptBridge = trackBridge({ runtimeDir: makeTempDir(), maxLineBytes: 16_384, onRequest })
    await bigPromptBridge.start()
    const bigCap = bigPromptBridge.issue(profile, 'attempt-big-prompt').askpassCapability
    const bigPromptClient = await openClient(bigPromptBridge.socketPath, {
      version: 1,
      type: 'request',
      capability: bigCap,
      prompt: 'q'.repeat(4_097),
    })
    expectCancelLine((await bigPromptClient.done).raw)
    expect(onRequest).not.toHaveBeenCalled()
  })

  it('rejects multi-line / pipelined extra bytes in one connection and never processes a second request', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), onRequest })
    await bridge.start()
    const cap1 = bridge.issue(profile, 'attempt-ml-1').askpassCapability
    const cap2 = bridge.issue(profile, 'attempt-ml-2').askpassCapability

    const line1 = JSON.stringify({ version: 1, type: 'request', capability: cap1, prompt: 'p1' })
    const line2 = JSON.stringify({ version: 1, type: 'request', capability: cap2, prompt: 'p2' })
    const client = await openClient(bridge.socketPath, `${line1}\n${line2}\n`)
    await client.done
    expect(onRequest).not.toHaveBeenCalled()
  })

  it('enforces maxPendingPrompts and maxConnections', async () => {
    const profile = makeProfile()
    const onRequest = vi.fn()
    const bridge = trackBridge({
      runtimeDir: makeTempDir(),
      maxPendingPrompts: 2,
      maxConnections: 8,
      onRequest,
    })
    await bridge.start()
    const caps = [1, 2, 3].map((i) => bridge.issue(profile, `attempt-conc-${i}`).askpassCapability)

    const c1 = await openClient(bridge.socketPath, { version: 1, type: 'request', capability: caps[0]!, prompt: 'p' })
    const c2 = await openClient(bridge.socketPath, { version: 1, type: 'request', capability: caps[1]!, prompt: 'p' })
    await waitFor(() => bridge.pendingPromptCount === 2 && onRequest.mock.calls.length === 2)

    // 3rd valid capability while pendingPromptCount == maxPendingPrompts (2) is cancelled.
    const c3 = await openClient(bridge.socketPath, { version: 1, type: 'request', capability: caps[2]!, prompt: 'p' })
    expectCancelLine((await c3.done).raw)
    expect(onRequest).toHaveBeenCalledTimes(2)

    // Connection count cap on a separate bridge with maxConnections: 2.
    const tightBridge = trackBridge({ runtimeDir: makeTempDir(), maxConnections: 2 })
    await tightBridge.start()
    const hold1 = connect({ path: tightBridge.socketPath })
    const hold2 = connect({ path: tightBridge.socketPath })
    clientSockets.add(hold1).add(hold2)
    await Promise.all([
      new Promise<void>((r) => hold1.once('connect', () => r())),
      new Promise<void>((r) => hold2.once('connect', () => r())),
    ])
    const rejected = await openClient(tightBridge.socketPath, '')
    expect((await rejected.done).raw).toBe('')
    hold1.destroy()
    hold2.destroy()

    // Clean up pending prompts on first bridge.
    await bridge.respond(caps[0]!, { kind: 'cancel' })
    await bridge.respond(caps[1]!, { kind: 'cancel' })
    await Promise.all([c1.done, c2.done])
  })

  it('enforces total lineTimeoutMs deadline without resetting on trickled chunks', async () => {
    const onRequest = vi.fn()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), lineTimeoutMs: 80, onRequest })
    await bridge.start()

    const trickler = await openClient(bridge.socketPath, '')
    trickler.socket.write('{"ver')
    const interval = setInterval(() => {
      if (!trickler.socket.destroyed) trickler.socket.write('s')
    }, 10)
    try {
      const result = await trickler.done
      expect(result.closed).toBe(true)
      expect(result.raw).toBe('')
    } finally {
      clearInterval(interval)
    }
    expect(onRequest).not.toHaveBeenCalled()
  })

  it('enforces maxIssuedCapabilities until invalidated or expired', async () => {
    const profile = makeProfile()
    const bridge = trackBridge({ runtimeDir: makeTempDir(), maxIssuedCapabilities: 2 })
    await bridge.start()
    bridge.issue(profile, 'attempt-cap-1')
    bridge.issue(profile, 'attempt-cap-2')
    expect(() => bridge.issue(profile, 'attempt-cap-3')).toThrow('askpass_capacity_exceeded')
    bridge.invalidate('attempt-cap-1')
    expect(() => bridge.issue(profile, 'attempt-cap-4')).not.toThrow()
  })

  it('shutdown closes server, destroys open sockets without secret, cleans artifacts, and is idempotent', async () => {
    const profile = makeProfile()
    const bridge = trackBridge({ runtimeDir: makeTempDir() })
    await bridge.start()
    const { askpassCapability } = bridge.issue(profile, 'attempt-shutdown')
    const client = await openClient(bridge.socketPath, {
      version: 1,
      type: 'request',
      capability: askpassCapability,
      prompt: 'Password:',
    })
    await waitFor(() => bridge.pendingPromptCount === 1)

    await Promise.all([bridge.shutdown(), bridge.shutdown()])
    const result = await client.done
    expect(result.raw).not.toContain('secret')
    expect(existsSync(bridge.socketPath)).toBe(false)
    expect(existsSync(bridge.privateDir)).toBe(false)
    await expect(bridge.respond(askpassCapability, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    expect(() => bridge.issue(profile, 'attempt-after-shutdown')).toThrow('askpass_closed')
  })
})

/* -------------------------------------------------------------------------- */
/* Real Rust ssh-askpass binary + real UDS end-to-end tests                    */
/* -------------------------------------------------------------------------- */

function resolvePrebuiltHelper(): string | undefined {
  const fromEnv = process.env[ASKPASS_HELPER_ENV]
  if (typeof fromEnv === 'string' && fromEnv.length > 0 && existsSync(fromEnv)) return fromEnv
  const resolved = defaultAskpassHelperPath(process.env)
  return existsSync(resolved) ? resolved : undefined
}

const prebuiltHelperPath = resolvePrebuiltHelper()

function runHelperBinary(options: {
  binaryPath: string
  args: string[]
  socketPath?: string
  capability?: string
  extraEnv?: Record<string, string>
  timeoutMs?: number
}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      ...(typeof process.env.HOME === 'string' ? { HOME: process.env.HOME } : {}),
      ...(options.socketPath !== undefined ? { [ASKPASS_SOCKET_ENV]: options.socketPath } : {}),
      ...(options.capability !== undefined ? { DSH_SSH_ASKPASS_CAPABILITY: options.capability } : {}),
      ...options.extraEnv,
    }
    const child = spawn(options.binaryPath, options.args, { shell: false, env, stdio: ['ignore', 'pipe', 'pipe'] })
    childProcesses.add(child)
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, options.timeoutMs ?? 6_000)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      childProcesses.delete(child)
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      childProcesses.delete(child)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

describe.skipIf(prebuiltHelperPath === undefined)('AskpassBridge with real Rust ssh-askpass binary over UDS', () => {
  const helperPath = prebuiltHelperPath ?? ''

  it('uses the prebuilt helper as default helperPath and completes secret round-trip (exit 0, stdout = secret\\n, empty stderr)', async () => {
    const promptText = "alice@example.test's password: "
    const secret = 'Real-Rust-Secret-7788-秘密'
    const onRequest = vi.fn()
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({ helperPath, runtimeDir: makeTempDir(), onRequest, onResponse })
    await bridge.start()

    // Default helper lookup (without helperPath override) should also find the built ssh-askpass binary.
    const defaultBridge = trackBridge({ runtimeDir: makeTempDir() })
    await defaultBridge.start()
    expect(defaultBridge.helperPath).toBe(helperPath)

    const profile = makeProfile()
    const { askpassPath, askpassCapability } = bridge.issue(profile, 'attempt-rust-secret')
    expect(askpassPath).toBe(helperPath)

    const running = runHelperBinary({
      binaryPath: askpassPath,
      args: [promptText],
      socketPath: bridge.socketPath,
      capability: askpassCapability,
    })

    await waitFor(() => onRequest.mock.calls.length === 1)
    const req = onRequest.mock.calls[0]?.[0] as AskpassPromptRequest
    expect(req).toEqual({
      promptId: askpassCapability,
      connectionId: profile.connectionId,
      attemptId: 'attempt-rust-secret',
      prompt: promptText,
    })

    await bridge.respond(req.promptId, { kind: 'secret', value: secret })
    const result = await running
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
    expect(result.stdout).toBe(`${secret}\n`)
    expect(result.stderr).toBe('')
    expect(onResponse).toHaveBeenCalledWith(req.promptId, { kind: 'secret', value: secret })
  })

  it('user cancel produces empty stdout, exit code 1, and static stderr without prompt/capability/socket path', async () => {
    const promptText = 'super-private-prompt-phrase-never-log: '
    const bridge = trackBridge({ helperPath, runtimeDir: makeTempDir(), onRequest: vi.fn() })
    await bridge.start()
    const { askpassCapability } = bridge.issue(makeProfile(), 'attempt-rust-cancel')

    const running = runHelperBinary({
      binaryPath: helperPath,
      args: [promptText],
      socketPath: bridge.socketPath,
      capability: askpassCapability,
    })
    await waitFor(() => bridge.pendingPromptCount === 1)
    await bridge.respond(askpassCapability, { kind: 'cancel' })

    const result = await running
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr.length).toBeGreaterThan(0)
    expect(result.stderr).not.toContain(promptText)
    expect(result.stderr).not.toContain(askpassCapability)
    expect(result.stderr).not.toContain(bridge.socketPath)
  })

  it('wrong capability, reused capability and missing socket env all fail closed with zero stdout bytes', async () => {
    const promptText = 'token-prompt-must-not-leak'
    const onRequest = vi.fn()
    const bridge = trackBridge({ helperPath, runtimeDir: makeTempDir(), onRequest })
    await bridge.start()

    // 1) Wrong (never issued) 32-hex capability.
    const wrongCap = randomBytes(16).toString('hex')
    const wrongRun = await runHelperBinary({
      binaryPath: helperPath,
      args: [promptText],
      socketPath: bridge.socketPath,
      capability: wrongCap,
    })
    expect(wrongRun.code).not.toBe(0)
    expect(wrongRun.stdout).toBe('')
    expect(wrongRun.stderr).not.toContain(promptText)
    expect(wrongRun.stderr).not.toContain(wrongCap)

    // 2) Legitimate first use succeeds, second invocation with the SAME capability is rejected.
    const { askpassCapability } = bridge.issue(makeProfile(), 'attempt-rust-once')
    const firstRunPromise = runHelperBinary({
      binaryPath: helperPath,
      args: ['Passphrase:'],
      socketPath: bridge.socketPath,
      capability: askpassCapability,
    })
    await waitFor(() => bridge.pendingPromptCount === 1)
    await bridge.respond(askpassCapability, { kind: 'secret', value: 'first-use-only-secret' })
    const firstRun = await firstRunPromise
    expect(firstRun.code).toBe(0)
    expect(firstRun.stdout).toBe('first-use-only-secret\n')

    const secondRun = await runHelperBinary({
      binaryPath: helperPath,
      args: ['Passphrase:'],
      socketPath: bridge.socketPath,
      capability: askpassCapability,
    })
    expect(secondRun.code).not.toBe(0)
    expect(secondRun.stdout).toBe('')
    expect(secondRun.stderr).not.toContain('first-use-only-secret')
    expect(secondRun.stderr).not.toContain('Passphrase:')

    // 3) Missing DSH_SSH_ASKPASS_SOCKET env -> helper fails closed with exit 2 and empty stdout.
    const missingSocketRun = await runHelperBinary({
      binaryPath: helperPath,
      args: ['Passphrase:'],
      capability: askpassCapability,
    })
    expect(missingSocketRun.code).toBe(2)
    expect(missingSocketRun.stdout).toBe('')
    expect(onRequest).toHaveBeenCalledTimes(1)
  })

  it('helper timeout/disconnect cleans bridge prompt state and late respond never reaches a socket', async () => {
    const promptText = 'timeout-prompt-never-leak'
    const onResponse = vi.fn(async () => undefined)
    const bridge = trackBridge({ helperPath, runtimeDir: makeTempDir(), onResponse })
    await bridge.start()
    const { askpassCapability } = bridge.issue(makeProfile(), 'attempt-rust-timeout')

    // askpass-native supports DSH_SSH_ASKPASS_TIMEOUT_MS (clamped 50..120000) for timeout tests.
    const result = await runHelperBinary({
      binaryPath: helperPath,
      args: [promptText],
      socketPath: bridge.socketPath,
      capability: askpassCapability,
      extraEnv: { DSH_SSH_ASKPASS_TIMEOUT_MS: '150' },
      timeoutMs: 4_000,
    })
    expect(result.code).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).not.toContain(promptText)
    expect(result.stderr).not.toContain(askpassCapability)

    await waitFor(() => bridge.pendingPromptCount === 0)
    await expect(
      bridge.respond(askpassCapability, { kind: 'secret', value: 'late-after-helper-timeout' }),
    ).rejects.toThrow('prompt_not_found')
    expect(onResponse).not.toHaveBeenCalled()
  })
})

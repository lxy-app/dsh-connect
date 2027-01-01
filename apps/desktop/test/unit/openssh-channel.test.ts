import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { chmod, mkdtemp, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { createServer as createTcpServer, connect as tcpConnect, type AddressInfo, type NetConnectOpts } from 'node:net'
import { createServer as createUdsServer, createConnection as udsConnect, type Server as UdsServer, type Socket as UdsSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { LoopbackListener } from '../../src/main/ssh/loopback-listener.js'
import {
  OpenSshChannel,
  OpenSshMasterAdapter,
  type OpenSshMasterAdapterOptions,
} from '../../src/main/ssh/openssh-channel.js'
import {
  FRAME_KIND,
  FrameDecoder,
  SupervisorClient,
  encodeFrame,
  type BridgeChannelEndpoint,
  type ChannelExitEvent,
  type ChannelFrameTransport,
  type FrameKind,
} from '../../src/main/ssh/supervisor-client.js'
import { createConnectionProfile, type ConnectionProfileV1 } from '../../src/shared/profile.js'
import { isSafeErrorCode } from '../../src/shared/connection.js'
import { createProxyJumpHomeDir, proxyJumpHomeConfigPath } from '../../src/main/ssh/proxy-jump.js'

const execFileAsync = promisify(execFile)

const crateDir = fileURLToPath(new URL('../../native/ssh-supervisor/', import.meta.url))
const releaseSupervisor = join(crateDir, 'target/release/ssh-supervisor')
const debugSupervisor = join(crateDir, 'target/debug/ssh-supervisor')
const supervisorBinary = existsSync(releaseSupervisor) ? releaseSupervisor : debugSupervisor

const cleanups = new Set<() => Promise<void>>()
const trackedMasterGroups = new Set<number>()
const trackedChildGroups = new Set<number>()
const testTempDirs = new Set<string>()

let fakeSshBinary = ''

function fnv1aHex(text: string): string {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (const byte of Buffer.from(text, 'utf8')) {
    hash ^= BigInt(byte)
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

async function ensureFakeSshBinary(): Promise<string> {
  const sourcePath = join(crateDir, 'tests/fixtures/fake_ssh.rs')
  const text = await readFile(sourcePath, 'utf8')
  const target = join(tmpdir(), `dshc-fake-ssh-${fnv1aHex(text)}`)
  if (existsSync(target)) return target
  const tmpOut = `${target}.tmp-${process.pid}-${Date.now()}`
  await execFileAsync('rustc', ['--edition=2021', '-C', 'opt-level=1', sourcePath, '-o', tmpOut], { timeout: 90_000 })
  await chmod(tmpOut, 0o755)
  await rename(tmpOut, target).catch(async () => {
    if (!existsSync(target)) throw new Error('fake_ssh_rename_failed')
  })
  return target
}

beforeAll(async () => {
  if (!existsSync(supervisorBinary)) {
    throw new Error(`ssh-supervisor binary missing at ${supervisorBinary}; run cargo build in native/ssh-supervisor first`)
  }
  fakeSshBinary = await ensureFakeSshBinary()
}, 120_000)

afterEach(async () => {
  const pending = [...cleanups]
  cleanups.clear()
  await Promise.allSettled(pending.map(async (fn) => fn()))
  for (const pid of [...trackedMasterGroups, ...trackedChildGroups]) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Group already reaped.
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
  trackedMasterGroups.clear()
  trackedChildGroups.clear()
  await Promise.allSettled([...testTempDirs].map(async (dir) => rm(dir, { recursive: true, force: true })))
  testTempDirs.clear()
})

async function makeTempDir(prefix = 'dshc-oa-'): Promise<string> {
  // Short base path keeps supervisor ControlPath well below the 90-byte limit.
  const dir = await mkdtemp(join('/tmp', prefix))
  await chmod(dir, 0o700)
  testTempDirs.add(dir)
  return dir
}

function buildProfile(overrides?: {
  target?: string
  user?: string
  port?: number
  authMethod?: 'agent' | 'private_key' | 'password'
  privateKeyPath?: string
  configPath?: string
  remoteHost?: '127.0.0.1' | '::1'
  remotePort?: number
}): ConnectionProfileV1 {
  const ssh: Record<string, unknown> = {
    target: overrides?.target ?? 'ok.invalid',
    port: overrides?.port ?? 22,
    authMethod: overrides?.authMethod ?? 'agent',
  }
  if (overrides?.user !== undefined) ssh.user = overrides.user
  if (overrides?.privateKeyPath !== undefined) ssh.privateKeyPath = overrides.privateKeyPath
  if (overrides?.configPath !== undefined) ssh.configPath = overrides.configPath
  return createConnectionProfile(
    {
      displayName: 'Supervisor Adapter Test',
      ssh,
      remote: { host: overrides?.remoteHost ?? '127.0.0.1', port: overrides?.remotePort ?? 30_880 },
    },
    { connectionId: crypto.randomUUID(), allocateLocalPort: () => 31_234 },
  )
}

interface RealAdapterHandle {
  adapter: OpenSshMasterAdapter
  client: SupervisorClient
  runtimeDir: string
  masterPids: number[]
}

async function createRealAdapter(options: Omit<OpenSshMasterAdapterOptions, 'client' | 'supervisor'> & {
  stdoutHighWaterBytes?: number
  stdoutLowWaterBytes?: number
} = {}): Promise<RealAdapterHandle> {
  const runtimeDir = await makeTempDir('dshc-rt-')
  const {
    stdoutHighWaterBytes,
    stdoutLowWaterBytes,
    ...adapterOptions
  } = options
  const client = new SupervisorClient({
    commandPath: supervisorBinary,
    args: [
      '--ssh-path', fakeSshBinary,
      '--runtime-dir', runtimeDir,
      '--grace-ms', '200',
    ],
    env: { ...process.env, TMPDIR: runtimeDir },
    requestTimeoutMs: 10_000,
    ...(stdoutHighWaterBytes !== undefined ? { stdoutHighWaterBytes } : {}),
    ...(stdoutLowWaterBytes !== undefined ? { stdoutLowWaterBytes } : {}),
  })
  const adapter = new OpenSshMasterAdapter({ ...adapterOptions, client })
  const handle: RealAdapterHandle = { adapter, client, runtimeDir, masterPids: [] }
  cleanups.add(async () => {
    await adapter.shutdown()
    await client.shutdown()
  })
  return handle
}

function captureDirFor(runtimeDir: string, controlPath: string): string {
  return join(runtimeDir, `dshc-fakecap-${fnv1aHex(controlPath)}`)
}

interface CapturedProcess {
  pid: number
  mode: string
  args: string[]
  env: Record<string, string | null>
}

async function readCapture(path: string, timeoutMs = 3_000): Promise<CapturedProcess> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (existsSync(path)) {
      const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as CapturedProcess).args)) {
        return parsed as CapturedProcess
      }
    }
    if (Date.now() >= deadline) throw new Error(`capture_timeout:${path}`)
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
  }
}

async function collectReadable(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    stream.once('end', () => resolve(Buffer.concat(chunks)))
    stream.once('error', reject)
  })
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() >= deadline) throw new Error('wait_for_timeout')
    await new Promise<void>((resolve) => setTimeout(resolve, 15))
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

describe('OpenSshChannel stream wire semantics over a real UDS socket pair', () => {
  interface PairBridge {
    server: UdsServer
    peer: UdsSocket
    clientSocket: UdsSocket
    transport: ChannelFrameTransport
    receivedFrames: Array<{ kind: FrameKind; channelHandle: number; payload: Buffer }>
    closeConnection: () => Promise<void>
  }

  async function createUdsPairTransport(writableHighWaterMark = 16 * 1024): Promise<PairBridge> {
    const dir = await makeTempDir('dshc-ups-')
    const socketPath = join(dir, 'pair.sock')
    let peerResolve!: (socket: UdsSocket) => void
    const peerPromise = new Promise<UdsSocket>((resolve) => {
      peerResolve = resolve
    })
    const server = createUdsServer((socket) => peerResolve(socket))
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    const clientSocket = udsConnect({
      path: socketPath,
      allowHalfOpen: true,
      writableHighWaterMark,
    } as unknown as NetConnectOpts)
    await once(clientSocket, 'connect')
    const peer = await peerPromise

    const receivedFrames: Array<{ kind: FrameKind; channelHandle: number; payload: Buffer }> = []
    const endpoints = new Map<number, BridgeChannelEndpoint>()
    const decoder = new FrameDecoder()
    clientSocket.on('error', () => undefined)
    peer.on('error', () => undefined)
    const peerDecoder = new FrameDecoder()
    peer.on('data', (chunk: Buffer) => {
      peerDecoder.push(chunk)
      for (;;) {
        const frame = peerDecoder.nextFrame()
        if (frame === null) break
        receivedFrames.push({ kind: frame.kind, channelHandle: frame.channelHandle, payload: frame.payload })
      }
    })
    clientSocket.on('data', (chunk: Buffer) => {
      decoder.push(chunk)
      for (;;) {
        const frame = decoder.nextFrame()
        if (frame === null) break
        const ep = endpoints.get(frame.channelHandle)
        if (ep === undefined) continue
        if (frame.kind === FRAME_KIND.DATA) ep.onDataFrame(frame.payload)
        else if (frame.kind === FRAME_KIND.EOF) ep.onEofFrame()
        else if (frame.kind === FRAME_KIND.CLOSE) ep.onCloseFrame()
        else if (frame.kind === FRAME_KIND.ERROR) ep.onErrorFrame(frame.payload.toString('utf8'))
      }
    })

    const transport: ChannelFrameTransport = {
      isReadyForChannelWrite: () => !clientSocket.destroyed && clientSocket.writable,
      writeChannelData: (handle, data, callback) => {
        const frames: Buffer[] = []
        for (let offset = 0; offset < data.byteLength; offset += 65_536) {
          frames.push(encodeFrame(FRAME_KIND.DATA, handle, data.subarray(offset, offset + 65_536)))
        }
        if (frames.length === 0) {
          callback()
          return
        }
        for (let i = 0; i < frames.length - 1; i += 1) clientSocket.write(frames[i] as Buffer)
        const last = frames[frames.length - 1] as Buffer
        clientSocket.write(last, (error) => callback(error ?? undefined))
      },
      writeChannelControl: (kind, handle, payload, callback) => {
        clientSocket.write(encodeFrame(kind, handle, payload ?? Buffer.alloc(0)), (error) => {
          if (callback !== undefined) callback(error ?? undefined)
        })
      },
      unregisterChannel: (handle, endpoint) => {
        const current = endpoints.get(handle)
        if (current !== undefined && (endpoint === undefined || current === endpoint)) endpoints.delete(handle)
      },
      reportChannelPending: () => undefined,
      pauseBridgeReads: () => clientSocket.pause(),
      resumeBridgeReads: () => clientSocket.resume(),
    }
    // Expose registration helper on transport object for tests.
    ;(transport as ChannelFrameTransport & { attach: (h: number, ep: BridgeChannelEndpoint) => void }).attach =
      (h, ep) => endpoints.set(h, ep)

    cleanups.add(async () => {
      clientSocket.destroy()
      peer.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })

    return {
      server,
      peer,
      clientSocket,
      transport,
      receivedFrames,
      closeConnection: async () => {
        clientSocket.destroy()
        peer.destroy()
        await new Promise<void>((resolve) => server.close(() => resolve()))
      },
    }
  }

  it('maps stdin writes and half-close to DATA/EOF frames and handles EOF/CLOSE without dropping tail data', async () => {
    const pair = await createUdsPairTransport()
    const handle = 42
    const channel = new OpenSshChannel({
      channelHandle: handle,
      attemptId: 'a1',
      channelId: 'c1',
      generation: 1,
      transport: pair.transport,
    })
    ;(pair.transport as ChannelFrameTransport & { attach: (h: number, ep: OpenSshChannel) => void }).attach(handle, channel)
    const received = collectReadable(channel.stdout)
    const stderrEnded = once(channel.stderr, 'end')
    channel.stderr.resume()

    // Write a chunk larger than one 64 KiB DATA frame so splitting is exercised on wire.
    const big = Buffer.alloc(150_000, 0x5a)
    channel.stdin.write(big)
    channel.stdin.end()

    await waitFor(() => pair.receivedFrames.some((f) => f.kind === FRAME_KIND.EOF && f.channelHandle === handle))
    const eofIndex = pair.receivedFrames.findIndex((f) => f.kind === FRAME_KIND.EOF && f.channelHandle === handle)
    const dataFrames = pair.receivedFrames.slice(0, eofIndex).filter((f) => f.kind === FRAME_KIND.DATA)
    expect(dataFrames.every((f) => f.payload.length <= 65_536)).toBe(true)
    expect(Buffer.concat(dataFrames.map((f) => f.payload))).toEqual(big)

    // Half-close: stdout must still deliver DATA arriving after local EOF.
    pair.peer.write(Buffer.concat([
      encodeFrame(FRAME_KIND.DATA, handle, Buffer.from('reply-after-local-eof')),
      encodeFrame(FRAME_KIND.EOF, handle),
    ]))
    // Give EOF -> push(null) -> autoDestroy a tick, then peer CLOSE (idempotent).
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    pair.peer.write(encodeFrame(FRAME_KIND.CLOSE, handle))

    const body = await received
    expect(body.toString('utf8')).toBe('reply-after-local-eof')
    await stderrEnded
    await waitFor(() => !pair.transport.isReadyForChannelWrite() || channel.closed)
    expect(channel.closed).toBe(true)

    // kill() after peer CLOSE is idempotent and never sends a redundant CLOSE back.
    await Promise.all([channel.kill(), channel.kill()])
    const closeFramesFromClient = pair.receivedFrames.filter((f) => f.kind === FRAME_KIND.CLOSE && f.channelHandle === handle)
    expect(closeFramesFromClient).toHaveLength(0)
  })

  it('delivers DATA before peer CLOSE without EOF and drops writes after close cleanly', async () => {
    const pair = await createUdsPairTransport()
    const handle = 77
    const channel = new OpenSshChannel({
      channelHandle: handle,
      attemptId: 'a1',
      channelId: 'c77',
      generation: 1,
      transport: pair.transport,
    })
    ;(pair.transport as ChannelFrameTransport & { attach: (h: number, ep: OpenSshChannel) => void }).attach(handle, channel)
    const bodyPromise = collectReadable(channel.stdout)
    pair.peer.write(Buffer.concat([
      encodeFrame(FRAME_KIND.DATA, handle, Buffer.from('part1-')),
      encodeFrame(FRAME_KIND.DATA, handle, Buffer.from('part2')),
      encodeFrame(FRAME_KIND.CLOSE, handle),
    ]))
    const body = await bodyPromise
    expect(body.toString('utf8')).toBe('part1-part2')
    expect(channel.closed).toBe(true)
    channel.stdin.write('late-after-close')
    channel.stdin.end()
    await channel.kill()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(pair.receivedFrames.filter((f) => f.channelHandle === handle && (f.kind === FRAME_KIND.DATA || f.kind === FRAME_KIND.CLOSE))).toHaveLength(0)
  })

  it('propagates stdin write backpressure from socket drain and resumes without data loss', async () => {
    const pair = await createUdsPairTransport(16 * 1024)
    const handle = 91
    const channel = new OpenSshChannel({
      channelHandle: handle,
      attemptId: 'a1',
      channelId: 'c91',
      generation: 1,
      transport: pair.transport,
    })
    ;(pair.transport as ChannelFrameTransport & { attach: (h: number, ep: OpenSshChannel) => void }).attach(handle, channel)
    channel.stdout.resume()

    const totalBytes = 16 * 1024 * 1024
    const source = Buffer.alloc(totalBytes)
    for (let i = 0; i < totalBytes; i += 1) source[i] = (i * 13) % 256

    // Peer stops reading from UDS so kernel + client socket write buffers fill up.
    pair.peer.pause()

    let returnedFalse = false
    let issuedBytes = 0
    const allWritten = new Promise<void>((resolve) => {
      const step = (offset: number): void => {
        if (offset >= totalBytes) {
          channel.stdin.end(() => resolve())
          return
        }
        const end = Math.min(totalBytes, offset + 32 * 1024)
        const ok = channel.stdin.write(source.subarray(offset, end))
        issuedBytes = end
        if (!ok) returnedFalse = true
        // Wait for drain even if write returned false to respect backpressure.
        if (!ok) channel.stdin.once('drain', () => step(end))
        else queueMicrotask(() => step(end))
      }
      step(0)
    })

    await waitFor(() => returnedFalse, 4_000)
    // While peer remains paused, producer must be stalled by backpressure (no infinite buffering).
    const firstSample = issuedBytes
    await new Promise<void>((resolve) => setTimeout(resolve, 120))
    expect(issuedBytes).toBeLessThan(totalBytes)
    expect(issuedBytes).toBe(firstSample)
    pair.peer.resume()

    await Promise.race([
      allWritten,
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('stdin_drain_timeout')), 8_000)
        timer.unref()
      }),
    ])
    await waitFor(() => pair.receivedFrames.some((f) => f.kind === FRAME_KIND.EOF && f.channelHandle === handle), 5_000)
    const dataHex = Buffer.concat(
      pair.receivedFrames.filter((f) => f.kind === FRAME_KIND.DATA && f.channelHandle === handle).map((f) => f.payload),
    )
    expect(dataHex.byteLength).toBe(totalBytes)
    expect(dataHex.equals(source)).toBe(true)
  })
})

describe('OpenSshMasterAdapter against real ssh-supervisor crate and fake OpenSSH fixture', () => {
  it('runs startMaster -> checkMaster -> streaming echo half-close -> stopMaster -> shutdown cleanly', async () => {
    const { adapter, client } = await createRealAdapter({
      systemKnownHostsPath: '/tmp/dshc-test-system-kh',
      appKnownHostsPath: '/tmp/dshc-test-app-kh',
    })
    const profile = buildProfile({ target: 'ok.invalid', port: 22, authMethod: 'agent', remotePort: 30_880 })
    const started = await adapter.startMaster(profile, 1, 'attempt-ok-1')
    trackedMasterGroups.add(started.pid)
    expect(started.pid).toBeGreaterThan(1)
    expect(Buffer.byteLength(started.controlPath, 'utf8')).toBeLessThanOrEqual(90)
    expect(statSync(started.controlPath).isSocket()).toBe(true)
    expect(await adapter.checkMaster(profile, 1, 'attempt-ok-1')).toBe(true)

    const channel = await adapter.createChannel(profile, 1, 'attempt-ok-1')
    expect(typeof channel.stdin.write).toBe('function')
    expect(typeof channel.stdout.on).toBe('function')
    expect(typeof channel.stderr.on).toBe('function')
    expect(typeof channel.kill).toBe('function')
    const stderrEnd = once(channel.stderr, 'end')
    channel.stderr.resume()

    // Streaming echo arrives BEFORE stdin EOF (proves full duplex, not buffered until close).
    const first = Buffer.from('stream-before-eof:')
    const firstEcho = new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      const onData = (chunk: Buffer): void => {
        chunks.push(chunk)
        total += chunk.byteLength
        if (total >= first.byteLength) {
          channel.stdout.off('data', onData)
          resolve(Buffer.concat(chunks).subarray(0, first.byteLength))
        }
      }
      channel.stdout.on('data', onData)
    })
    channel.stdin.write(first)
    expect((await firstEcho).toString('utf8')).toBe('stream-before-eof:')

    // Half-close stdin -> remaining echo + EOF -> stdout ends with complete data.
    const rest = Buffer.concat([Buffer.from('尾段-'), Buffer.from([0x00, 0xff, 0x10])])
    const restPromise = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      channel.stdout.on('data', (c: Buffer) => chunks.push(c))
      channel.stdout.once('end', () => resolve(Buffer.concat(chunks)))
      channel.stdout.once('error', reject)
    })
    channel.stdin.write(rest)
    channel.stdin.end()
    const tail = await restPromise
    expect(tail.equals(rest)).toBe(true)
    await stderrEnd
    expect(await adapter.checkMaster(profile, 1, 'attempt-ok-1')).toBe(true)

    await adapter.stopMaster(profile, 1, 'attempt-ok-1')
    expect(await adapter.checkMaster(profile, 1, 'attempt-ok-1')).toBe(false)
    expect(existsSync(started.controlPath)).toBe(false)
    await adapter.stopMaster(profile, 1, 'attempt-ok-1')

    await adapter.shutdown()
    expect(client.isRunning).toBe(false)
    await adapter.shutdown()
  }, 30_000)

  it('works end-to-end through the unmodified LoopbackListener with real TCP half-close', async () => {
    const { adapter } = await createRealAdapter()
    const targetPort = 30_881
    const profile = buildProfile({ remotePort: targetPort })

    const portServer = createTcpServer()
    portServer.listen(0, '127.0.0.1')
    await once(portServer, 'listening')
    const freePort = (portServer.address() as AddressInfo).port
    await new Promise<void>((resolve) => portServer.close(() => resolve()))

    await adapter.startMaster(profile, 1, 'attempt-loopback-1')
    const listener = new LoopbackListener({
      port: freePort,
      gate: {
        snapshot: () => ({ generation: 1, allowed: true }),
        check: async (generation) => adapter.checkMaster(profile, generation, 'attempt-loopback-1'),
      },
      createChannel: async (generation) => adapter.createChannel(profile, generation, 'attempt-loopback-1'),
    })
    cleanups.add(async () => listener.close())
    await listener.start()

    const client = tcpConnect({ host: '127.0.0.1', port: freePort, allowHalfOpen: true })
    await once(client, 'connect')
    const echoed = collectReadable(client)
    const payload = Buffer.alloc(200_000)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 7 + 3) % 256
    client.end(payload)
    const result = await echoed
    expect(result.equals(payload)).toBe(true)
    expect(listener.listening).toBe(true)
    await listener.close()
  }, 30_000)

  it('classifies master startup failures into SafeErrorCodes and invokes onMasterExit callbacks', async () => {
    const exits: Array<{ attemptId: string; errorCode: string | null; reason: string }> = []
    const { adapter } = await createRealAdapter({
      masterReadyTimeoutMs: 5_000,
      masterCheckIntervalMs: 25,
      onMasterExit: (event) => {
        exits.push({ attemptId: event.attemptId, errorCode: event.errorCode, reason: event.reason })
      },
    })
    const cases: Array<[string, string]> = [
      ['fail-auth.invalid', 'ssh_auth_failed'],
      ['host-key-unknown.invalid', 'host_key_unknown'],
      ['host-key-changed.invalid', 'host_key_changed'],
      ['dns-fail.invalid', 'dns_failed'],
    ]
    let generation = 1
    for (const [target, expectedCode] of cases) {
      const attemptId = `attempt-${expectedCode}`
      const profile = buildProfile({ target })
      let caught: unknown
      try {
        await adapter.startMaster(profile, generation, attemptId)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      const err = caught as Error & { code?: string }
      expect(isSafeErrorCode(err.message)).toBe(true)
      expect(err.message).toBe(expectedCode)
      expect(err.code).toBe(expectedCode)
      expect(await adapter.checkMaster(profile, generation, attemptId)).toBe(false)
      await waitFor(() => exits.some((e) => e.attemptId === attemptId))
      expect(exits.find((e) => e.attemptId === attemptId)).toMatchObject({ errorCode: expectedCode, reason: 'exit' })
      generation += 1
    }
  }, 45_000)

  it('never accepts -O check PID mismatch or failing -O check as ownership proof', async () => {
    const { adapter } = await createRealAdapter({
      masterReadyTimeoutMs: 900,
      masterCheckIntervalMs: 40,
    })
    for (const [index, target] of ['wrong-pid.invalid', 'check-fail.invalid'].entries()) {
      const profile = buildProfile({ target })
      const attemptId = `attempt-own-${index}`
      await expect(adapter.startMaster(profile, 1, attemptId)).rejects.toMatchObject({ message: 'ssh_timeout', code: 'ssh_timeout' })
      expect(await adapter.checkMaster(profile, 1, attemptId)).toBe(false)
    }
  }, 20_000)

  it('passes strict argv/env rules: Askpass only on interactive Master, stripped on slave, known_hosts quoted, IPv6 -W bracketed', async () => {
    const { adapter, runtimeDir } = await createRealAdapter({
      systemKnownHostsPath: '/tmp/dshc sys known_hosts',
      appKnownHostsPath: '/tmp/dshc app known_hosts',
      globalKnownHostsPath: '/etc/ssh/ssh_known_hosts',
      askpassPath: '/tmp/fake-askpass-helper',
      askpassCapability: (attemptId) => `cap_${attemptId}`,
    })
    const keyPath = '/tmp/dshc-test-id_ed25519'
    const profile = buildProfile({
      target: 'alias.example.invalid',
      user: 'devuser',
      port: 2222,
      authMethod: 'password',
      remoteHost: '::1',
      remotePort: 30_885,
    })
    // privateKeyPath must NOT be sent for password auth; buildProfile omits when undefined.
    expect(profile.ssh.privateKeyPath).toBeUndefined()

    const started = await adapter.startMaster(profile, 7, 'attempt-env-pass')
    trackedMasterGroups.add(started.pid)
    const masterCapture = await readCapture(join(captureDirFor(runtimeDir, started.controlPath), `master-${started.pid}.json`))

    expect(masterCapture.args).toContain('-M')
    expect(masterCapture.args).toContain('BatchMode=no')
    expect(masterCapture.args).toContain('NumberOfPasswordPrompts=1')
    expect(masterCapture.args).toContain('StrictHostKeyChecking=yes')
    expect(masterCapture.args).toContain('UserKnownHostsFile="/tmp/dshc sys known_hosts" "/tmp/dshc app known_hosts"')
    expect(masterCapture.args).toContain('-l')
    expect(masterCapture.args).toContain('devuser')
    expect(masterCapture.args).toContain('-p')
    expect(masterCapture.args).toContain('2222')
    expect(masterCapture.args).not.toContain('-i')
    expect(masterCapture.env.SSH_ASKPASS).toBe('/tmp/fake-askpass-helper')
    expect(masterCapture.env.SSH_ASKPASS_REQUIRE).toBe('force')
    expect(masterCapture.env.DSH_SSH_ASKPASS_CAPABILITY).toBe('cap_attempt-env-pass')

    // Slave channel over IPv6 loopback: non-interactive and SSH_ASKPASS* explicitly stripped.
    const channel = await adapter.createChannel(profile, 7, 'attempt-env-pass')
    const channelCap = channel as OpenSshChannel
    const chPid = channelCap.childPid
    expect(chPid).toBeDefined()
    trackedChildGroups.add(chPid as number)
    const slaveCapture = await readCapture(
      join(captureDirFor(runtimeDir, started.controlPath), `ch-${chPid}.json`),
    )
    expect(slaveCapture.args).not.toContain('-M')
    expect(slaveCapture.args).toContain('ControlMaster=no')
    expect(slaveCapture.args).toContain('BatchMode=yes')
    expect(slaveCapture.args).not.toContain('BatchMode=no')
    const wIndex = slaveCapture.args.indexOf('-W')
    expect(slaveCapture.args[wIndex + 1]).toBe('[::1]:30885')
    expect(slaveCapture.env.SSH_ASKPASS).toBeNull()
    expect(slaveCapture.env.SSH_ASKPASS_REQUIRE).toBeNull()
    expect(slaveCapture.env.DSH_SSH_ASKPASS_CAPABILITY).toBeNull()
    expect(slaveCapture.env.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin')

    await channel.kill()
    await adapter.stopMaster(profile, 7, 'attempt-env-pass')

    // Private key WITHOUT askpass runs batch with -i and no SSH_ASKPASS env.
    const { adapter: keyAdapter, runtimeDir: keyRuntimeDir } = await createRealAdapter({})
    const keyProfile = buildProfile({ authMethod: 'private_key', privateKeyPath: keyPath })
    const keyStarted = await keyAdapter.startMaster(keyProfile, 1, 'attempt-pk-batch')
    trackedMasterGroups.add(keyStarted.pid)
    const keyCap = await readCapture(
      join(captureDirFor(keyRuntimeDir, keyStarted.controlPath), `master-${keyStarted.pid}.json`),
    )
    const iIndex = keyCap.args.indexOf('-i')
    expect(iIndex).toBeGreaterThanOrEqual(0)
    expect(keyCap.args[iIndex + 1]).toBe(keyPath)
    expect(keyCap.args).toContain('BatchMode=yes')
    expect(keyCap.args).toContain('NumberOfPasswordPrompts=0')
    expect(keyCap.env.SSH_ASKPASS).toBeNull()
    expect(keyCap.env.SSH_ASKPASS_REQUIRE).toBeNull()
    await keyAdapter.stopMaster(keyProfile, 1, 'attempt-pk-batch')
  }, 45_000)

  it('rejects password profile without askpassPath with profile_invalid before spawning anything', async () => {
    const { adapter, client } = await createRealAdapter({ askpassPath: undefined })
    const profile = buildProfile({ authMethod: 'password' })
    await expect(adapter.startMaster(profile, 1, 'attempt-no-askpass')).rejects.toMatchObject({
      message: 'profile_invalid',
      code: 'profile_invalid',
    })
    // Supervisor never spawned a master for this attempt.
    expect(await adapter.checkMaster(profile, 1, 'attempt-no-askpass')).toBe(false)
    await adapter.shutdown()
    expect(client.isRunning).toBe(false)
  }, 20_000)

  it('propagates configPath as -F on Master, -O check and -W slave via real supervisor and validates it', async () => {
    const { adapter, runtimeDir } = await createRealAdapter({})
    const configPath = '/tmp/dshc custom ssh config dir/selected_config'
    const profile = buildProfile({
      target: 'alias.example.invalid',
      user: 'cfguser',
      port: 2222,
      configPath,
      remotePort: 30_889,
    })
    expect(profile.ssh.configPath).toBe(configPath)

    const started = await adapter.startMaster(profile, 3, 'attempt-config-f')
    trackedMasterGroups.add(started.pid)
    expect(await adapter.checkMaster(profile, 3, 'attempt-config-f')).toBe(true)

    const channel = await adapter.createChannel(profile, 3, 'attempt-config-f')
    const chPid = (channel as OpenSshChannel).childPid as number
    expect(chPid).toBeDefined()
    trackedChildGroups.add(chPid)

    const captureDir = captureDirFor(runtimeDir, started.controlPath)
    let checkFile = ''
    await waitFor(async () => {
      const files = await readdir(captureDir).catch(() => [] as string[])
      checkFile = files.find((name) => name.startsWith('check-') && name.endsWith('.json')) ?? ''
      return checkFile !== ''
    })

    const masterCap = await readCapture(join(captureDir, `master-${started.pid}.json`))
    const channelCap = await readCapture(join(captureDir, `ch-${chPid}.json`))
    const checkCap = await readCapture(join(captureDir, checkFile))

    for (const cap of [masterCap, channelCap, checkCap]) {
      expect(cap.args.filter((arg) => arg === '-F')).toHaveLength(1)
      const fIndex = cap.args.indexOf('-F')
      expect(fIndex).toBeGreaterThan(0)
      expect(cap.args[fIndex + 1]).toBe(configPath)
      expect(cap.args.at(-1)).toBe('alias.example.invalid')
    }
    for (const cap of [masterCap, channelCap]) {
      expect(cap.args).toContain('KnownHostsCommand=none')
    }
    expect(channelCap.args).toContain('BatchMode=yes')

    await channel.kill()
    await adapter.stopMaster(profile, 3, 'attempt-config-f')

    // Invalid configPath on an otherwise typed profile fails before starting a master attempt.
    const invalidProfile: ConnectionProfileV1 = {
      ...profile,
      ssh: { ...profile.ssh, configPath: 'relative/bad_config' },
    }
    await expect(adapter.startMaster(invalidProfile, 1, 'attempt-bad-config-f')).rejects.toMatchObject({
      message: 'profile_invalid',
      code: 'profile_invalid',
    })
    expect(await adapter.checkMaster(invalidProfile, 1, 'attempt-bad-config-f')).toBe(false)
    await adapter.shutdown()
  }, 45_000)

  it('overrides HOME to isolated homePath on Master and -W slave via real supervisor, and cleans it up', async () => {
    const { adapter, runtimeDir, client } = await createRealAdapter({})
    const userConfigPath = '/tmp/dshc-user-selected-ssh-config'
    const profile = buildProfile({
      target: 'proxy-target-alias', user: 'devuser', port: 2222, authMethod: 'agent',
      configPath: userConfigPath, remotePort: 30_895,
    })

    // 1) Direct connection without homePath keeps original HOME and profile configPath (-F unchanged).
    const directProfile = buildProfile({
      target: 'ok.invalid', configPath: '/tmp/dshc-direct-only-config', authMethod: 'agent',
    })
    const directStarted = await adapter.startMaster(directProfile, 1, 'attempt-direct-home')
    trackedMasterGroups.add(directStarted.pid)
    const directMasterCap = await readCapture(
      join(captureDirFor(runtimeDir, directStarted.controlPath), `master-${directStarted.pid}.json`),
    )
    expect(directMasterCap.env.HOME).toBe(process.env.HOME)
    expect(directMasterCap.args[directMasterCap.args.indexOf('-F') + 1]).toBe('/tmp/dshc-direct-only-config')
    await adapter.stopMaster(directProfile, 1, 'attempt-direct-home')

    // 2) ProxyJump attempt with explicit homePath: Master & -W slave get HOME=homePath and -F=<home>/.ssh/config.
    const home1 = await createProxyJumpHomeDir()
    expect(existsSync(home1)).toBe(true)
    const started = await adapter.startMaster(profile, 2, 'attempt-pj-home-ok', home1)
    trackedMasterGroups.add(started.pid)
    const isolatedConfig = proxyJumpHomeConfigPath(home1)
    expect(existsSync(isolatedConfig)).toBe(true)
    expect((await stat(isolatedConfig)).mode & 0o777).toBe(0o600)
    expect(await readFile(isolatedConfig, 'utf8')).toContain(`Include "${userConfigPath}"`)

    const masterCap = await readCapture(
      join(captureDirFor(runtimeDir, started.controlPath), `master-${started.pid}.json`),
    )
    expect(masterCap.env.HOME).toBe(home1)
    expect(masterCap.args.filter((a) => a === '-F')).toHaveLength(1)
    expect(masterCap.args[masterCap.args.indexOf('-F') + 1]).toBe(isolatedConfig)
    expect(masterCap.args).toContain('StrictHostKeyChecking=yes')
    expect(masterCap.args).toContain('BatchMode=yes')

    expect(await adapter.checkMaster(profile, 2, 'attempt-pj-home-ok')).toBe(true)
    const channel = await adapter.createChannel(profile, 2, 'attempt-pj-home-ok')
    const chPid = (channel as OpenSshChannel).childPid as number
    expect(chPid).toBeDefined()
    trackedChildGroups.add(chPid)
    const slaveCap = await readCapture(
      join(captureDirFor(runtimeDir, started.controlPath), `ch-${chPid}.json`),
    )
    expect(slaveCap.env.HOME).toBe(home1)
    expect(slaveCap.args.filter((a) => a === '-F')).toHaveLength(1)
    expect(slaveCap.args[slaveCap.args.indexOf('-F') + 1]).toBe(isolatedConfig)
    expect(slaveCap.args).toContain('BatchMode=yes')
    expect(slaveCap.env.SSH_ASKPASS).toBeNull()

    await channel.kill()
    await adapter.stopMaster(profile, 2, 'attempt-pj-home-ok')
    expect(existsSync(home1)).toBe(false)

    // 3) Failed Master start (host_key_unknown from inner) still cleans isolated HOME.
    const failProfile = buildProfile({
      target: 'host-key-unknown.invalid', configPath: userConfigPath, authMethod: 'agent',
    })
    const homeFail = await createProxyJumpHomeDir()
    await expect(
      adapter.startMaster(failProfile, 3, 'attempt-pj-home-fail', homeFail),
    ).rejects.toThrow('host_key_unknown')
    expect(existsSync(homeFail)).toBe(false)

    // 4) shutdown() cleans any remaining isolated HOMEs of live Masters.
    const homeShutdown = await createProxyJumpHomeDir()
    const shutdownStarted = await adapter.startMaster(profile, 4, 'attempt-pj-home-shutdown', homeShutdown)
    trackedMasterGroups.add(shutdownStarted.pid)
    expect(existsSync(homeShutdown)).toBe(true)
    await adapter.shutdown()
    expect(existsSync(homeShutdown)).toBe(false)
    expect(client.isRunning).toBe(false)
  }, 60_000)

  it('keeps Master alive on single channel refusal (web_unreachable) and serves later healthy channels', async () => {
    const channelExits: ChannelExitEvent[] = []
    const { adapter, client } = await createRealAdapter()
    client.on('channelExit', (event) => channelExits.push(event))
    const profile = buildProfile({ remotePort: 1 })
    const started = await adapter.startMaster(profile, 1, 'attempt-degraded')
    trackedMasterGroups.add(started.pid)

    const refused = await adapter.createChannel(profile, 1, 'attempt-degraded')
    const refusedBody = collectReadable(refused.stdout)
    refused.stderr.resume()
    await refusedBody
    await waitFor(() => channelExits.some((e) => e.channelHandle === (refused as OpenSshChannel).channelHandle))
    expect(channelExits.find((e) => e.channelHandle === (refused as OpenSshChannel).channelHandle)).toMatchObject({
      errorCode: 'web_unreachable',
      reason: 'exit',
      code: 1,
    })
    expect(await adapter.checkMaster(profile, 1, 'attempt-degraded')).toBe(true)

    const healthyProfile = buildProfile({ remotePort: 30_888 })
    const healthy = await adapter.createChannel(healthyProfile, 1, 'attempt-degraded')
    const echoed = collectReadable(healthy.stdout)
    healthy.stdin.end('still-alive')
    expect((await echoed).toString('utf8')).toBe('still-alive')
    await adapter.stopMaster(healthyProfile, 1, 'attempt-degraded')
  }, 30_000)

  it('preserves final stdout bytes when child exits immediately without reading stdin', async () => {
    const { adapter } = await createRealAdapter()
    const profile = buildProfile({ remotePort: 65_002 })
    const started = await adapter.startMaster(profile, 1, 'attempt-fast-exit')
    trackedMasterGroups.add(started.pid)

    const channel = await adapter.createChannel(profile, 1, 'attempt-fast-exit')
    // Do not write or end stdin: supervisor must still deliver final stdout + EOF/CLOSE.
    const out = await collectReadable(channel.stdout)
    expect(out.toString('utf8')).toBe('immediate-bye')
    await adapter.stopMaster(profile, 1, 'attempt-fast-exit')
  }, 30_000)

  it('applies bounded backpressure on 4 MiB channel stdout, pauses/resumes UDS reads and delivers exact bytes', async () => {
    const { adapter, client } = await createRealAdapter({
      stdoutHighWaterBytes: 512 * 1024,
      stdoutLowWaterBytes: 128 * 1024,
    })
    const profile = buildProfile({ remotePort: 65_001 })
    const started = await adapter.startMaster(profile, 1, 'attempt-bp')
    trackedMasterGroups.add(started.pid)

    const channel = await adapter.createChannel(profile, 1, 'attempt-bp')
    // Do not consume stdout yet; let bounded queues fill until bridge pauses UDS reads.
    channel.stdout.pause()
    await waitFor(() => client.bridgeReadsPaused, 5_000)
    expect(client.bridgeReadsPaused).toBe(true)

    const total = 4 * 1024 * 1024
    const chunks: Buffer[] = []
    let receivedBytes = 0
    channel.stdout.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      receivedBytes += chunk.byteLength
    })
    channel.stdout.resume()
    await once(channel.stdout, 'end')
    expect(receivedBytes).toBe(total)
    await waitFor(() => !client.bridgeReadsPaused, 3_000)

    const all = Buffer.concat(chunks)
    let mismatch = -1
    for (let i = 0; i < total; i += 1) {
      if (all[i] !== (i * 31) % 251) {
        mismatch = i
        break
      }
    }
    expect(mismatch).toBe(-1)
    await adapter.stopMaster(profile, 1, 'attempt-bp')
  }, 30_000)

  it('protects newer generations from stale checkMaster and stale stopMaster and validates stop bindings', async () => {
    const { adapter, client } = await createRealAdapter()
    const profile = buildProfile({ remotePort: 30_890 })
    const started = await adapter.startMaster(profile, 5, 'attempt-gen5')
    trackedMasterGroups.add(started.pid)

    expect(await adapter.checkMaster(profile, 4, 'attempt-gen5')).toBe(false)
    await adapter.stopMaster(profile, 4, 'attempt-gen5')
    expect(await adapter.checkMaster(profile, 5, 'attempt-gen5')).toBe(true)

    const channel = await adapter.createChannel(profile, 5, 'attempt-gen5')
    // Supervisor-level stop binding mismatch (wrong generation/channelId pairing) must not kill.
    await expect(
      client.sendRequest('stop', {
        attemptId: 'attempt-gen5',
        channelHandle: (channel as OpenSshChannel).channelHandle,
        generation: 999,
      }),
    ).rejects.toMatchObject({ supervisorCode: 'stale_event_ignored' })
    expect(await adapter.checkMaster(profile, 5, 'attempt-gen5')).toBe(true)

    await adapter.stopMaster(profile, 5, 'attempt-gen5')
    expect(await adapter.checkMaster(profile, 5, 'attempt-gen5')).toBe(false)
    await waitFor(() => !pidAlive(started.pid), 3_000)
  }, 30_000)

  it('makes channel.kill idempotent on real supervisor without affecting other channels', async () => {
    const { adapter } = await createRealAdapter()
    const profile = buildProfile({ remotePort: 30_891 })
    const started = await adapter.startMaster(profile, 1, 'attempt-kills')
    trackedMasterGroups.add(started.pid)

    const first = (await adapter.createChannel(profile, 1, 'attempt-kills')) as OpenSshChannel
    const second = (await adapter.createChannel(profile, 1, 'attempt-kills')) as OpenSshChannel
    const firstPid = first.childPid as number
    trackedChildGroups.add(firstPid)

    await Promise.all([first.kill(), first.kill(), first.kill()])
    await first.kill()
    await waitFor(() => !pidAlive(firstPid), 4_000)
    expect(await adapter.checkMaster(profile, 1, 'attempt-kills')).toBe(true)

    const secondEcho = collectReadable(second.stdout)
    second.stdin.end('second-ok')
    expect((await secondEcho).toString('utf8')).toBe('second-ok')

    await adapter.stopMaster(profile, 1, 'attempt-kills')
  }, 30_000)

  it('forwards external Master SIGKILL via master_exit callback and cleans channels while supervisor survives', async () => {
    const exitEvents: string[] = []
    const { adapter, client } = await createRealAdapter({
      onMasterExit: (event) => exitEvents.push(`${event.attemptId}:${event.reason}`),
    })
    const profile = buildProfile({ remotePort: 30_892 })
    const started = await adapter.startMaster(profile, 2, 'attempt-mkill')
    const channel = await adapter.createChannel(profile, 2, 'attempt-mkill')
    const stdoutOutcome = new Promise<string>((resolve) => {
      channel.stdout.on('data', () => undefined)
      channel.stdout.on('end', () => resolve('end'))
      channel.stdout.on('error', () => resolve('error'))
      channel.stdout.on('close', () => resolve('close'))
    })

    process.kill(started.pid, 'SIGKILL')
    await waitFor(() => exitEvents.some((entry) => entry.startsWith('attempt-mkill:')))
    expect(exitEvents[0]).toBe('attempt-mkill:signal')
    await stdoutOutcome
    await waitFor(async () => !(await adapter.checkMaster(profile, 2, 'attempt-mkill')))
    expect(client.isRunning).toBe(true)
    expect(client.isBridgeReady).toBe(true)
    await adapter.stopMaster(profile, 2, 'attempt-mkill')
  }, 30_000)

  it('detects unexpected supervisor SIGKILL, notifies master exit callbacks with tunnel_lost and can restart cleanly', async () => {
    const { adapter, client } = await createRealAdapter()
    const exits: Array<{ attemptId: string; errorCode: string | null }> = []
    const unsubscribe = adapter.onMasterExit((event) => exits.push({ attemptId: event.attemptId, errorCode: event.errorCode }))
    cleanups.add(async () => unsubscribe())

    const profile = buildProfile({ remotePort: 30_893 })
    const firstMaster = await adapter.startMaster(profile, 1, 'attempt-before-crash')
    trackedMasterGroups.add(firstMaster.pid)
    const supPid = client.pid as number
    const channel = await adapter.createChannel(profile, 1, 'attempt-before-crash')
    const chClosed = new Promise<void>((resolve) => {
      channel.stdout.on('error', () => resolve())
      channel.stdout.on('close', () => resolve())
      channel.stdout.on('end', () => resolve())
    })

    process.kill(supPid, 'SIGKILL')
    await waitFor(() => client.lastExitInfo !== undefined && !client.isRunning)
    expect(client.lastExitInfo?.expected).toBe(false)
    await chClosed
    await waitFor(() => exits.some((e) => e.attemptId === 'attempt-before-crash' && e.errorCode === 'tunnel_lost'))
    expect(client.activeChannelCount).toBe(0)

    // Kill orphaned master group left by SIGKILLed supervisor before restarting.
    try {
      process.kill(-firstMaster.pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
    await adapter.shutdown()

    // Fresh client start on a brand-new adapter is verified separately via restart on SupervisorClient.
    const fresh = createRealAdapter()
    const second = await fresh
    const secondMaster = await second.adapter.startMaster(profile, 2, 'attempt-after-crash')
    trackedMasterGroups.add(secondMaster.pid)
    expect(await second.adapter.checkMaster(profile, 2, 'attempt-after-crash')).toBe(true)
  }, 40_000)

  it('allows SupervisorClient.start() to restart a crashed supervisor process directly', async () => {
    const { client } = await createRealAdapter()
    const hello1 = await client.start()
    const supPid1 = hello1.pid
    process.kill(supPid1, 'SIGKILL')
    await waitFor(() => !client.isRunning)
    const hello2 = await client.start()
    expect(hello2.pid).not.toBe(supPid1)
    expect(client.isReady).toBe(true)
    const health = await client.sendRequest<{ running: boolean; dataBridgeAuthenticated: boolean }>('check')
    expect(health.running).toBe(true)
    expect(health.dataBridgeAuthenticated).toBe(true)
    await client.shutdown()
  }, 30_000)
})

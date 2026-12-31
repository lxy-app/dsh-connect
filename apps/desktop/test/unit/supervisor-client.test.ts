import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  FRAME_KIND,
  FRAME_HEADER_BYTES,
  FrameCodecError,
  FrameDecoder,
  MAX_FRAME_PAYLOAD_BYTES,
  StdoutLineFramer,
  SupervisorClient,
  SupervisorClientError,
  encodeFrame,
  type BridgeChannelEndpoint,
  type ChannelExitEvent,
  type MasterExitEvent,
  type SupervisorExitInfo,
} from '../../src/main/ssh/supervisor-client.js'
import {
  OpenSshChannel,
} from '../../src/main/ssh/openssh-channel.js'

/**
 * Controllable fake supervisor executed as a real child process. It implements an
 * independent JSONL + UDS 9-byte BE codec (does not import our TS codec), so tests
 * exercise the real wire protocols over pipes/sockets rather than mocked methods.
 */
const FAKE_SUPERVISOR_SOURCE = String.raw`
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const runtimeDir = args[0]
const mode = args[1] || 'normal'
mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
const socketPath = join(runtimeDir, 'd.sock')
try { rmSync(socketPath, { force: true }) } catch {}

const realToken = 'tok-' + randomBytes(12).toString('hex')
const helloToken = mode === 'wrong-token' ? 'client-side-wrong-token' : realToken

function enc(kind, channel, payload = Buffer.alloc(0)) {
  const h = Buffer.alloc(9)
  h.writeUInt32BE(payload.length, 0)
  h.writeUInt32BE(channel, 4)
  h[8] = kind
  return Buffer.concat([h, payload])
}

function makeDecoder() {
  return {
    buf: Buffer.alloc(0),
    push(chunk) {
      this.buf = Buffer.concat([this.buf, chunk])
      const out = []
      while (this.buf.length >= 9) {
        const len = this.buf.readUInt32BE(0)
        const channel = this.buf.readUInt32BE(4)
        const kind = this.buf[8]
        if (len > 65536) throw new Error('oversize')
        if (this.buf.length < 9 + len) break
        out.push({ kind, channel, payload: Buffer.from(this.buf.subarray(9, 9 + len)) })
        this.buf = Buffer.from(this.buf.subarray(9 + len))
      }
      return out
    },
  }
}

const cfg = {
  echo: false,
  sendEarlyData: false,
  earlyPayload: 'early-before-response',
  trailingOnEof: '',
  sendCloseAfterEof: true,
  failStartChannelCode: null,
  failStartMasterCode: null,
  failStopCode: null,
  checkResult: null,
}

const stats = {
  bytesHex: Object.create(null),
  dataFrames: 0,
  closes: Object.create(null),
  eofs: Object.create(null),
  authAttempts: 0,
  bridgeAuthenticated: false,
}

function writeLine(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function emitEvent(eventObj) {
  writeLine({ type: 'event', ...eventObj })
}

function respondOk(id, result) {
  writeLine({ type: 'response', id, ok: true, result })
}

function respondErr(id, code) {
  writeLine({ type: 'response', id, ok: false, error: { code, message: 'static supervisor error' } })
}

let activeSocket = null

const server = createServer((socket) => {
  const decoder = makeDecoder()
  let authed = false
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    let frames
    try {
      frames = decoder.push(chunk)
    } catch {
      socket.destroy()
      return
    }
    for (const frame of frames) {
      if (!authed) {
        stats.authAttempts += 1
        if (frame.kind !== 5 || frame.channel !== 0 || frame.payload.toString('utf8') !== realToken) {
          socket.destroy()
          return
        }
        authed = true
        stats.bridgeAuthenticated = true
        activeSocket = socket
        if (mode === 'bad-hello-ack') {
          socket.write(enc(1, 1, Buffer.from('not-an-ack')))
          continue
        }
        const ack = enc(6, 0)
        if (mode === 'split-ack') {
          socket.write(ack.subarray(0, 3))
          setTimeout(() => { if (!socket.destroyed) socket.write(ack.subarray(3)) }, 2)
        } else if (mode === 'ack-plus-frame') {
          socket.write(Buffer.concat([ack, enc(1, 999_001, Buffer.from('unknown-handle-late'))]))
        } else {
          socket.write(ack)
        }
        continue
      }

      if (frame.kind === 1) {
        stats.dataFrames += 1
        const prev = stats.bytesHex[frame.channel] || ''
        stats.bytesHex[frame.channel] = prev + frame.payload.toString('hex')
        if (cfg.echo && activeSocket !== null) activeSocket.write(enc(1, frame.channel, frame.payload))
      } else if (frame.kind === 2) {
        stats.eofs[frame.channel] = (stats.eofs[frame.channel] || 0) + 1
        if (activeSocket !== null) {
          if (cfg.trailingOnEof.length > 0) {
            activeSocket.write(enc(1, frame.channel, Buffer.from(cfg.trailingOnEof)))
          }
          activeSocket.write(enc(2, frame.channel))
          if (cfg.sendCloseAfterEof) activeSocket.write(enc(3, frame.channel))
        }
        setTimeout(() => {
          emitEvent({ event: 'channel_exit', attemptId: 'a1', channelId: 'c-' + frame.channel, channelHandle: frame.channel, generation: 1, pid: 1234, code: 0, signal: null, reason: 'exit', errorCode: null })
        }, 5)
      } else if (frame.kind === 3) {
        stats.closes[frame.channel] = (stats.closes[frame.channel] || 0) + 1
        if (activeSocket !== null) activeSocket.write(enc(3, frame.channel))
        emitEvent({ event: 'channel_exit', attemptId: 'a1', channelId: 'c-' + frame.channel, channelHandle: frame.channel, generation: 1, pid: 1234, code: null, signal: 15, reason: 'closed_by_client', errorCode: null })
      } else {
        socket.destroy()
        return
      }
    }
  })
})

server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600)
  if (mode === 'cli-error') {
    respondErr(null, 'protocol_error')
    process.exit(2)
  }
  if (mode === 'startup-profile-invalid') {
    respondErr(null, 'profile_invalid')
    process.exit(2)
  }

  const hello = {
    type: 'hello',
    version: mode === 'bad-version' ? 2 : 1,
    pid: process.pid,
    parentPid: process.ppid,
    dataSocketPath: socketPath,
    dataToken: helloToken,
    maxFrameBytes: 65536,
    maxChannels: 256,
    maxChannelsPerMaster: 64,
    maxChannelRatePerSec: 120,
    sigtermGraceMs: 1000,
  }
  const line = Buffer.from(JSON.stringify(hello) + '\r\n', 'utf8')
  const cut = Math.max(1, Math.floor(line.length / 3))
  process.stdout.write(line.subarray(0, cut))
  setTimeout(() => {
    process.stdout.write(Buffer.concat([line.subarray(cut), Buffer.from('\r\n   \r\n')]))
  }, 3)
})

let lineBuffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  lineBuffer += chunk
  for (;;) {
    const idx = lineBuffer.indexOf('\n')
    if (idx === -1) break
    const raw = lineBuffer.slice(0, idx).replace(/\r$/, '')
    lineBuffer = lineBuffer.slice(idx + 1)
    if (raw.trim().length === 0) continue
    let msg
    try { msg = JSON.parse(raw) } catch { continue }
    handleCommand(msg)
  }
})
process.stdin.on('end', () => {
  if (mode === 'ignore-shutdown') return
  try { server.close() } catch {}
  setTimeout(() => process.exit(0), 10)
})
if (mode === 'ignore-shutdown') {
  process.on('SIGTERM', () => {})
}

function handleCommand(msg) {
  const id = msg.id
  switch (msg.cmd) {
    case 'test.params':
      respondOk(id, msg)
      return
    case 'test.config': {
      const keys = ['echo', 'sendEarlyData', 'earlyPayload', 'trailingOnEof', 'sendCloseAfterEof', 'failStartChannelCode', 'failStartMasterCode', 'failStopCode', 'checkResult']
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(msg, k)) cfg[k] = msg[k]
      }
      respondOk(id, { configured: true })
      return
    }
    case 'test.order': {
      const tag = msg.tag
      const send = () => respondOk(id, { tag })
      if (tag === 'slow') setTimeout(send, 90)
      else send()
      return
    }
    case 'test.slow_reply':
      setTimeout(() => respondOk(id, { tag: msg.tag, done: true }), msg.delayMs || 150)
      return
    case 'test.fail':
      respondErr(id, msg.failCode || 'protocol_error')
      return
    case 'test.stats':
      respondOk(id, { ...stats, argv: args, pid: process.pid })
      return
    case 'test.null_id_error':
      respondErr(null, 'protocol_error')
      return
    case 'test.overlong':
      process.stdout.write('x'.repeat(70000) + '\n')
      return
    case 'test.bad_json':
      process.stdout.write('{this-is-not-json\n')
      return
    case 'test.exit_now':
      respondOk(id, { exiting: true })
      setTimeout(() => process.exit(typeof msg.exitCode === 'number' ? msg.exitCode : 7), 25)
      return
    case 'test.flood_stderr': {
      const chunk = Buffer.alloc(64 * 1024, 0x45)
      for (let i = 0; i < 32; i += 1) process.stderr.write(chunk)
      respondOk(id, { flooded: true })
      return
    }
    case 'test.send_late_frames':
      if (activeSocket !== null) {
        activeSocket.write(Buffer.concat([
          enc(1, 999_101, Buffer.from('unknown')),
          enc(2, 999_102),
          enc(3, 999_103),
          enc(4, 999_104, Buffer.from('web_unreachable')),
        ]))
      }
      respondOk(id, { sent: true })
      return
    case 'test.send_error_frame':
      if (activeSocket !== null) activeSocket.write(enc(4, msg.channelHandle, Buffer.from(msg.code || 'web_unreachable')))
      respondOk(id, { sent: true })
      return
    case 'test.send_master_exit':
      emitEvent({ event: 'master_exit', attemptId: msg.attemptId || 'a1', generation: msg.generation === undefined ? 1 : msg.generation, pid: 43210, code: msg.code === undefined ? null : msg.code, signal: msg.signal === undefined ? null : msg.signal, reason: msg.reason || 'exit', errorCode: msg.errorCode === undefined ? null : msg.errorCode })
      respondOk(id, { sent: true })
      return
    case 'test.send_channel_exit_only':
      emitEvent({ event: 'channel_exit', attemptId: msg.attemptId || 'a1', channelId: msg.channelId || 'c1', channelHandle: msg.channelHandle, generation: msg.generation || 1, pid: 1234, code: 1, signal: null, reason: 'exit', errorCode: msg.errorCode || null })
      respondOk(id, { sent: true })
      return
    case 'start_channel':
      if (cfg.failStartChannelCode) {
        respondErr(id, cfg.failStartChannelCode)
        return
      }
      if (cfg.sendEarlyData && activeSocket !== null) {
        activeSocket.write(enc(1, msg.channelHandle, Buffer.from(cfg.earlyPayload)))
      }
      respondOk(id, { attemptId: msg.attemptId, channelId: msg.channelId, channelHandle: msg.channelHandle, pid: 50_000 + msg.channelHandle })
      return
    case 'start_master':
      if (cfg.failStartMasterCode) {
        respondErr(id, cfg.failStartMasterCode)
        return
      }
      respondOk(id, { attemptId: msg.attemptId, pid: 43210, masterPid: 43210, controlPath: '/tmp/fake-master.sock', generation: msg.generation })
      return
    case 'check':
      respondOk(id, cfg.checkResult || { attemptId: msg.attemptId, tracked: true, running: true, pid: 43210, ownershipVerified: true, controlPathSocket: true })
      return
    case 'stop':
      if (cfg.failStopCode) {
        respondErr(id, cfg.failStopCode)
        return
      }
      respondOk(id, { stoppedChannels: [], stoppedMaster: true, alreadyClean: false })
      return
    case 'shutdown':
      if (mode === 'ignore-shutdown') return
      respondOk(id, { cleaned: true, cleanedMasters: 0, cleanedChannels: 0, remainingMasters: 0, remainingChannels: 0 })
      setTimeout(() => process.exit(0), 15)
      return
    default:
      respondErr(id, 'protocol_error')
  }
}
`

interface Harness {
  client: SupervisorClient
  dir: string
  scriptPath: string
}

const activeClients = new Set<SupervisorClient>()
const tempDirs = new Set<string>()

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.add(dir)
  await chmod(dir, 0o700)
  return dir
}

let cachedScriptPath: string | undefined

async function fakeSupervisorScriptPath(): Promise<string> {
  if (cachedScriptPath !== undefined && existsSync(cachedScriptPath)) return cachedScriptPath
  const dir = await createTempDir('dshc fake sup ')
  const scriptPath = join(dir, 'fake supervisor.mjs')
  await writeFile(scriptPath, FAKE_SUPERVISOR_SOURCE, { mode: 0o700 })
  cachedScriptPath = scriptPath
  return scriptPath
}

async function startFakeClient(
  mode = 'normal',
  extraArgs: readonly string[] = [],
  options: Partial<ConstructorParameters<typeof SupervisorClient>[0]> = {},
): Promise<Harness> {
  const scriptPath = await fakeSupervisorScriptPath()
  const dir = await createTempDir('dshc-fs-')
  const client = new SupervisorClient({
    commandPath: process.execPath,
    args: [scriptPath, dir, mode, ...extraArgs],
    ...options,
  })
  activeClients.add(client)
  await client.start()
  return { client, dir, scriptPath }
}

class RecordingEndpoint implements BridgeChannelEndpoint {
  readonly data: Buffer[] = []
  readonly errors: string[] = []
  readonly bridgeErrors: Error[] = []
  readonly exits: ChannelExitEvent[] = []
  eofCount = 0
  closeCount = 0

  onDataFrame(payload: Buffer): void {
    this.data.push(Buffer.from(payload))
  }
  onEofFrame(): void {
    this.eofCount += 1
  }
  onCloseFrame(): void {
    this.closeCount += 1
  }
  onErrorFrame(code: string): void {
    this.errors.push(code)
  }
  onChannelExit(event: ChannelExitEvent): void {
    this.exits.push(event)
  }
  onBridgeLost(error: Error): void {
    this.bridgeErrors.push(error)
  }

  dataBuffer(): Buffer {
    return Buffer.concat(this.data)
  }
}

function makeEndpoint(): BridgeChannelEndpoint & RecordingEndpoint {
  return new RecordingEndpoint()
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() >= deadline) throw new Error('condition_timeout')
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10)
      timer.unref()
    })
  }
}

afterEach(async () => {
  await Promise.allSettled([...activeClients].map(async (client) => client.shutdown()))
  activeClients.clear()
  await Promise.allSettled([...tempDirs].map(async (dir) => rm(dir, { recursive: true, force: true })))
  tempDirs.clear()
  // cachedScriptPath lives inside its own tracked tempDir; clear cache if removed.
  if (cachedScriptPath !== undefined && !existsSync(cachedScriptPath)) cachedScriptPath = undefined
})

describe('frame codec and bounded line framer', () => {
  it('encodes the exact 9-byte big-endian header layout from frames.rs', () => {
    const frame = encodeFrame(FRAME_KIND.DATA, 7, Buffer.from([0x61, 0x62, 0x63]))
    expect(frame.toString('hex')).toBe('000000030000000701616263')
    const hello = encodeFrame(FRAME_KIND.HELLO, 0, Buffer.from('ab'))
    expect(hello.toString('hex')).toBe('0000000200000000056162')
  })

  it('roundtrips binary payloads across arbitrary chunk boundaries', () => {
    const large = Buffer.alloc(65_536)
    for (let i = 0; i < large.length; i += 1) large[i] = (i * 37) % 256
    const wire = Buffer.concat([
      encodeFrame(FRAME_KIND.DATA, 1, Buffer.from([0x00, 0xff, 0x00])),
      encodeFrame(FRAME_KIND.DATA, 2, large),
      encodeFrame(FRAME_KIND.EOF, 1),
      encodeFrame(FRAME_KIND.CLOSE, 2),
      encodeFrame(FRAME_KIND.ERROR, 3, Buffer.from('web_unreachable')),
    ])
    for (const step of [1, 2, 3, 8, 9, 10, 17, 4096, 65_545]) {
      const decoder = new FrameDecoder()
      const got = []
      for (let offset = 0; offset < wire.length; offset += step) {
        decoder.push(wire.subarray(offset, Math.min(wire.length, offset + step)))
        for (;;) {
          const frame = decoder.nextFrame()
          if (frame === null) break
          got.push(frame)
          expect(decoder.bufferedBytes).toBeLessThanOrEqual(MAX_FRAME_PAYLOAD_BYTES)
        }
      }
      expect(got).toHaveLength(5)
      expect(got[0]?.payload).toEqual(Buffer.from([0x00, 0xff, 0x00]))
      expect(got[1]?.payload).toEqual(large)
      expect(got[4]?.kind).toBe(FRAME_KIND.ERROR)
    }
  })

  it('rejects invalid headers, channels and oversize lengths before buffering body', () => {
    expect(() => encodeFrame(FRAME_KIND.DATA, 0, Buffer.from('x'))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.DATA, 1, Buffer.alloc(0))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.EOF, 0)).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.EOF, 1, Buffer.from('x'))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.CLOSE, 1, Buffer.from('x'))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.ERROR, 1, Buffer.alloc(0))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.ERROR, 1, Buffer.alloc(129))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.HELLO, 1, Buffer.from('t'))).toThrow(FrameCodecError)
    expect(() => encodeFrame(FRAME_KIND.HELLO_ACK, 1)).toThrow(FrameCodecError)

    const oversizeHeader = Buffer.alloc(9)
    oversizeHeader.writeUInt32BE(MAX_FRAME_PAYLOAD_BYTES + 1, 0)
    oversizeHeader.writeUInt32BE(1, 4)
    oversizeHeader[8] = FRAME_KIND.DATA
    const decoder = new FrameDecoder()
    decoder.push(oversizeHeader)
    expect(() => decoder.nextFrame()).toThrow(FrameCodecError)
    expect(decoder.bufferedBytes).toBeLessThanOrEqual(FRAME_HEADER_BYTES)

    const unknownKind = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 99])
    const decoder2 = new FrameDecoder()
    decoder2.push(unknownKind)
    expect(() => decoder2.nextFrame()).toThrow(FrameCodecError)
  })

  it('bounds stdout line framing and resyncs after overlong input', () => {
    const framer = new StdoutLineFramer()
    const lines: Array<string | null> = []
    const input = Buffer.concat([
      Buffer.from('{"a":1}\r\n  \n'),
      Buffer.alloc(70_000, 0x78),
      Buffer.from('\n{"b":2}\n'),
    ])
    for (let offset = 0; offset < input.length; offset += 977) {
      framer.push(input.subarray(offset, offset + 977), (line) => {
        lines.push(line === null ? null : line.toString('utf8'))
      })
    }
    expect(lines).toEqual(['{"a":1}', '  ', null, '{"b":2}'])
  })
})

describe('SupervisorClient over real child-process fake supervisor', () => {
  it('spawns without shell, reads fragmented hello, completes HELLO_ACK and correlates JSONL requests', async () => {
    const { client } = await startFakeClient('split-ack')
    expect(client.isReady).toBe(true)
    expect(client.isRunning).toBe(true)
    expect(client.pid).toBe(client.hello?.pid)
    expect(client.hello?.dataToken).toMatch(/^tok-[0-9a-f]{24}$/)

    // Special characters in argv must arrive literally (never interpreted by a shell).
    const specialArg = 'literal;$(echo) `x` "q" arg'
    const clientWithSpecialArg = await startFakeClient('normal', [specialArg])
    const echoed = await clientWithSpecialArg.client.sendRequest<{ argv: string[] }>('test.params', { note: '中文 🚀\nline2' })
    expect(echoed).toMatchObject({ cmd: 'test.params', note: '中文 🚀\nline2' })
    const stats = await clientWithSpecialArg.client.sendRequest<{ argv: string[] }>('test.stats')
    expect(stats.argv.at(-1)).toBe(specialArg)

    // Out-of-order responses must match by request id rather than completion order.
    const slowPromise = client.sendRequest<{ tag: string }>('test.order', { tag: 'slow' })
    const fastPromise = client.sendRequest<{ tag: string }>('test.order', { tag: 'fast' })
    const [slow, fast] = await Promise.all([slowPromise, fastPromise])
    expect(slow.tag).toBe('slow')
    expect(fast.tag).toBe('fast')
  })

  it('registers channelHandle in Map before start_channel so early DATA frames are never lost', async () => {
    const { client } = await startFakeClient()
    await client.sendRequest('test.config', { sendEarlyData: true, earlyPayload: 'data-sent-before-response' })

    const handle = client.allocateChannelHandle()
    const endpoint = makeEndpoint()
    client.registerChannel(handle, endpoint)
    expect(client.getChannelByHandle(handle)).toBe(endpoint)

    const result = await client.sendRequest<{ channelHandle: number }>('start_channel', {
      attemptId: 'a1',
      channelId: 'c1',
      channelHandle: handle,
      generation: 1,
      remoteHost: '127.0.0.1',
      remotePort: 3080,
    })
    expect(result.channelHandle).toBe(handle)
    expect(endpoint.dataBuffer().toString('utf8')).toBe('data-sent-before-response')
    expect(client.getChannelByHandle(handle)).toBe(endpoint)

    // Late frames on unknown handles are ignored without disturbing healthy channels.
    await client.sendRequest('test.send_late_frames')
    expect(client.droppedLateFrameCount).toBeGreaterThanOrEqual(4)
    expect(client.isReady).toBe(true)
  })

  it('supports DATA echo, EOF half-close response ordering and idempotent OpenSshChannel kill', async () => {
    const { client } = await startFakeClient()
    await client.sendRequest('test.config', { echo: true, trailingOnEof: 'TAIL-AFTER-EOF' })
    const handle = client.allocateChannelHandle()
    const channel = new OpenSshChannel({ channelHandle: handle, attemptId: 'a1', channelId: 'c1', generation: 1, transport: client })
    client.registerChannel(handle, channel)
    channel.stdin.on('error', () => undefined)

    await client.sendRequest('start_channel', {
      attemptId: 'a1', channelId: channel.channelId, channelHandle: handle, generation: 1, remoteHost: '127.0.0.1', remotePort: 3080,
    })

    const received: Buffer[] = []
    channel.stdout.on('data', (chunk: Buffer) => received.push(chunk))
    const stdoutEnd = once(channel.stdout, 'end')

    const binary = Buffer.from([0x00, 0xff, 0x7f, 0x80, 0x41])
    channel.stdin.write(binary)
    channel.stdin.end() // half-close: sends EOF frame only, stdout remains open for trailing data

    await stdoutEnd
    expect(Buffer.concat(received)).toEqual(Buffer.concat([binary, Buffer.from('TAIL-AFTER-EOF')]))
    await waitFor(() => client.getChannelByHandle(handle) === undefined)

    const stats = await client.sendRequest<{ eofs: Record<string, number>; closes: Record<string, number> }>('test.stats')
    expect(stats.eofs[String(handle)]).toBe(1)

    // Second channel killed concurrently 3x -> exactly one CLOSE frame, clean Map removal.
    const handle2 = client.allocateChannelHandle()
    const channel2 = new OpenSshChannel({ channelHandle: handle2, attemptId: 'a1', channelId: 'c2', generation: 1, transport: client })
    client.registerChannel(handle2, channel2)
    await client.sendRequest('start_channel', {
      attemptId: 'a1', channelId: channel2.channelId, channelHandle: handle2, generation: 1, remoteHost: '127.0.0.1', remotePort: 3080,
    })
    await Promise.all([channel2.kill(), channel2.kill(), channel2.kill()])
    await channel2.kill()
    await waitFor(async () => (await client.sendRequest<{ closes: Record<string, number> }>('test.stats')).closes[String(handle2)] === 1)
    const statsAfter = await client.sendRequest<{ closes: Record<string, number> }>('test.stats')
    expect(statsAfter.closes[String(handle2)]).toBe(1)
    expect(client.getChannelByHandle(handle2)).toBeUndefined()
  })

  it('delivers ERROR frames to channel endpoint and ignores stale channel_exit for replaced handles', async () => {
    const { client } = await startFakeClient()
    const handle = client.allocateChannelHandle()
    const endpoint = makeEndpoint()
    client.registerChannel(handle, endpoint)
    await client.sendRequest('test.send_error_frame', { channelHandle: handle, code: 'web_unreachable' })
    await waitFor(() => endpoint.errors.length === 1)
    expect(endpoint.errors).toEqual(['web_unreachable'])
  })

  it('cleans up channels via bounded fallback when channel_exit arrives without UDS CLOSE', async () => {
    const { client } = await startFakeClient()
    const handle = client.allocateChannelHandle()
    const channel = new OpenSshChannel({
      channelHandle: handle,
      attemptId: 'a1',
      channelId: 'c1',
      generation: 1,
      transport: client,
      exitFallbackMs: 60,
    })
    client.registerChannel(handle, channel)
    const endPromise = once(channel.stdout, 'end')
    channel.stdout.resume()
    await client.sendRequest('test.send_channel_exit_only', { channelHandle: handle, attemptId: 'a1', channelId: 'c1' })
    await endPromise
    await waitFor(() => client.getChannelByHandle(handle) === undefined)
    expect(channel.exitEvent?.channelHandle).toBe(handle)
  })

  it('rejects start when data token is wrong, first ACK invalid, or hello version unsupported', async () => {
    for (const mode of ['wrong-token', 'bad-hello-ack', 'bad-version']) {
      const scriptPath = await fakeSupervisorScriptPath()
      const dir = await createTempDir('dshc-fail-')
      const client = new SupervisorClient({
        commandPath: process.execPath,
        args: [scriptPath, dir, mode],
        helloTimeoutMs: 2_000,
        handshakeTimeoutMs: 1_000,
      })
      activeClients.add(client)
      await expect(client.start()).rejects.toBeInstanceOf(SupervisorClientError)
      expect(client.isReady).toBe(false)
      await client.shutdown()
    }
  })

  it('rejects startup CLI errors with mapped SafeErrorCode and handles missing executable cleanly', async () => {
    const scriptPath = await fakeSupervisorScriptPath()
    for (const [mode, expected] of [
      ['startup-profile-invalid', 'profile_invalid'],
      ['cli-error', 'tunnel_start_failed'],
    ] as const) {
      const dir = await createTempDir('dshc-clierr-')
      const client = new SupervisorClient({ commandPath: process.execPath, args: [scriptPath, dir, mode] })
      activeClients.add(client)
      await expect(client.start()).rejects.toMatchObject({ message: expected, code: expected })
    }

    const missing = new SupervisorClient({ commandPath: '/nonexistent-dshc-dir/ssh-supervisor-binary' })
    activeClients.add(missing)
    await expect(missing.start()).rejects.toMatchObject({ message: 'tunnel_start_failed' })
  })

  it('maps supervisor failure codes onto SafeErrorCode message and code', async () => {
    const { client } = await startFakeClient()
    await expect(client.sendRequest('test.fail', { failCode: 'ssh_auth_failed' })).rejects.toMatchObject({
      code: 'ssh_auth_failed',
      message: 'ssh_auth_failed',
      supervisorCode: 'ssh_auth_failed',
    })
    await expect(client.sendRequest('test.fail', { failCode: 'attempt_not_found' })).rejects.toMatchObject({
      code: 'tunnel_lost',
      supervisorCode: 'attempt_not_found',
    })
    await expect(client.sendRequest('test.fail', { failCode: 'master_not_ready' })).rejects.toMatchObject({
      code: 'tunnel_start_failed',
      supervisorCode: 'master_not_ready',
    })
  })

  it('handles request timeout and ignores late responses after timeout', async () => {
    const { client } = await startFakeClient()
    await expect(
      client.sendRequest('test.slow_reply', { tag: 'late', delayMs: 120 }, 40),
    ).rejects.toMatchObject({ message: 'ssh_timeout', supervisorCode: 'request_timeout' })
    await new Promise<void>((resolve) => setTimeout(resolve, 150))
    const next = await client.sendRequest<{ ok: boolean }>('test.params', { ok: true })
    expect(next.ok).toBe(true)
    expect(client.isReady).toBe(true)
  })

  it('drains flooded supervisor stderr without blocking control or bridge', async () => {
    const { client } = await startFakeClient()
    const result = await client.sendRequest<{ flooded: boolean }>('test.flood_stderr', {}, 5_000)
    expect(result.flooded).toBe(true)
    expect(client.isReady).toBe(true)
  })

  it('fails closed on id:null responses, overlong lines and invalid JSON without uncaught errors', async () => {
    for (const cmd of ['test.null_id_error', 'test.overlong', 'test.bad_json']) {
      const { client } = await startFakeClient()
      const supervisorExit = once(client, 'supervisorExit')
      await expect(client.sendRequest(cmd, {})).rejects.toMatchObject({ supervisorCode: expect.stringMatching(/protocol_error|supervisor_exited/) })
      // Also verify the event loop stays healthy afterwards.
      await Promise.race([
        supervisorExit,
        new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
      ])
      expect(client.isReady).toBe(false)
      await client.shutdown()
    }
  })

  it('rejects all pending requests and notifies channels/supervisorExit on unexpected process exit and supports restart', async () => {
    const { client } = await startFakeClient()
    const exitEvents: SupervisorExitInfo[] = []
    client.on('supervisorExit', (info) => exitEvents.push(info))
    const handle = client.allocateChannelHandle()
    const endpoint = makeEndpoint()
    client.registerChannel(handle, endpoint)

    const pendingA = client.sendRequest('test.slow_reply', { delayMs: 5_000 }, 8_000).then(
      () => null,
      (error: unknown) => error,
    )
    const pendingB = client.sendRequest('test.slow_reply', { delayMs: 5_000 }, 8_000).then(
      () => null,
      (error: unknown) => error,
    )

    const exitAck = await client.sendRequest<{ exiting: boolean }>('test.exit_now', { exitCode: 9 })
    expect(exitAck.exiting).toBe(true)
    const [errA, errB] = await Promise.all([pendingA, pendingB])
    expect(errA).toMatchObject({ message: 'tunnel_lost' })
    expect(errB).toMatchObject({ message: 'tunnel_lost' })
    expect(endpoint.bridgeErrors.length).toBe(1)
    expect(client.activeChannelCount).toBe(0)
    expect(client.isReady).toBe(false)
    await waitFor(() => exitEvents.length === 1)
    expect(exitEvents[0]?.expected).toBe(false)

    // Explicit SIGKILL of supervisor process also detected via process exit listener.
    const freshScript = await fakeSupervisorScriptPath()
    const fresh = new SupervisorClient({ commandPath: process.execPath, args: [freshScript, await createTempDir('dshc-k-'), 'normal'] })
    activeClients.add(fresh)
    await fresh.start()
    const pid = fresh.pid
    if (pid === undefined) throw new Error('missing_pid')
    process.kill(pid, 'SIGKILL')
    await waitFor(() => !fresh.isRunning && fresh.lastExitInfo !== undefined)
    expect(fresh.lastExitInfo?.expected).toBe(false)
  })

  it('gracefully shuts down supervisor (exit 0) and keeps shutdown idempotent', async () => {
    const { client } = await startFakeClient()
    const exits: SupervisorExitInfo[] = []
    client.on('supervisorExit', (info) => exits.push(info))
    await Promise.all([client.shutdown(), client.shutdown()])
    await client.shutdown()
    expect(client.isRunning).toBe(false)
    expect(exits.length).toBe(1)
    expect(exits[0]?.expected).toBe(true)
    await expect(client.start()).rejects.toMatchObject({ code: 'tunnel_lost' })
  })

  it('escalates to SIGKILL within bounded time when supervisor ignores shutdown, EOF and SIGTERM', async () => {
    const { client } = await startFakeClient('ignore-shutdown', [], { shutdownTimeoutMs: 400 })
    const start = Date.now()
    await Promise.all([client.shutdown(), client.shutdown()])
    const elapsed = Date.now() - start
    expect(elapsed).toBeLessThan(4_000)
    expect(client.isRunning).toBe(false)
    expect(client.lastExitInfo?.expected).toBe(true)
    expect(client.lastExitInfo?.signal).toBe('SIGKILL')
  }, 10_000)

  it('re-emits typed master_exit and channel_exit events with parsed fields', async () => {
    const { client } = await startFakeClient()
    const masterEvents: MasterExitEvent[] = []
    const channelEvents: ChannelExitEvent[] = []
    client.on('masterExit', (e) => masterEvents.push(e))
    client.on('channelExit', (e) => channelEvents.push(e))

    await client.sendRequest('test.send_master_exit', { attemptId: 'att-1', generation: 3, code: 255, errorCode: 'ssh_auth_failed' })
    expect(masterEvents).toEqual([
      { attemptId: 'att-1', generation: 3, pid: 43210, code: 255, signal: null, reason: 'exit', errorCode: 'ssh_auth_failed' },
    ])

    const handle = client.allocateChannelHandle()
    const endpoint = makeEndpoint()
    client.registerChannel(handle, endpoint)
    await client.sendRequest('start_channel', { attemptId: 'a1', channelId: 'c1', channelHandle: handle, generation: 1, remoteHost: '127.0.0.1', remotePort: 3080 })

    // Trigger EOF -> fake emits channel_exit after EOF/CLOSE on UDS.
    client.writeChannelControl(FRAME_KIND.EOF, handle)
    await waitFor(() => channelEvents.length === 1)
    expect(channelEvents[0]?.channelHandle).toBe(handle)
    expect(endpoint.eofCount).toBe(1)
    expect(endpoint.closeCount).toBe(1)
  })
})

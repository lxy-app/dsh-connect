import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LoopbackListener,
  type ListenerGenerationGate,
  type SupervisorChannel,
} from '../../src/main/ssh/loopback-listener.js'

const openListeners = new Set<LoopbackListener>()

afterEach(async () => {
  await Promise.allSettled([...openListeners].map(async (listener) => listener.close()))
  openListeners.clear()
})

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing test port')
  const { port } = address
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function fakeChannel(): SupervisorChannel & { kill: ReturnType<typeof vi.fn> } {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const kill = vi.fn(async () => {
    stdin.destroy()
    stdout.destroy()
    stderr.destroy()
  })
  stdin.on('data', (chunk: Buffer) => {
    stdout.write(`echo:${chunk.toString('utf8')}`)
  })
  return { stdin, stdout, stderr, kill }
}

function gate(): ListenerGenerationGate & { current: { generation: number; allowed: boolean } } {
  const current = { generation: 1, allowed: true }
  return {
    current,
    snapshot: () => current,
    check: vi.fn(async (generation: number) => current.allowed && current.generation === generation),
  }
}

async function startListener(port: number, listenerGate: ListenerGenerationGate, factory = async () => fakeChannel(), maxChannels?: number): Promise<LoopbackListener> {
  const listener = new LoopbackListener({ port, gate: listenerGate, createChannel: factory, maxChannels })
  await listener.start()
  openListeners.add(listener)
  return listener
}

function client(port: number): Socket {
  const socket = connect(port, '127.0.0.1')
  socket.setEncoding('utf8')
  return socket
}

describe('LoopbackListener', () => {
  it('binds only IPv4 loopback and forwards bytes in both directions', async () => {
    const port = await freePort()
    const listenerGate = gate()
    const listener = await startListener(port, listenerGate)
    expect(listener.listening).toBe(true)

    const socket = client(port)
    await once(socket, 'connect')
    const response = once(socket, 'data')
    socket.write('ping')
    const [chunk] = await response
    expect(chunk).toBe('echo:ping')
    expect(listenerGate.check).toHaveBeenCalledWith(1)
    socket.destroy()
  })

  it('fails closed when the fixed port is already occupied', async () => {
    const port = await freePort()
    const first = await startListener(port, gate())
    const second = new LoopbackListener({ port, gate: gate(), createChannel: async () => fakeChannel() })
    await expect(second.start()).rejects.toThrow('local_port_unavailable')
    expect(first.listening).toBe(true)
  })

  it('keeps the port owned across invalidation and refuses a stale generation', async () => {
    const port = await freePort()
    const listenerGate = gate()
    const listener = await startListener(port, listenerGate)
    const socket = client(port)
    await once(socket, 'connect')
    await vi.waitFor(() => {
      if (listener.activeChannelCount !== 1) throw new Error('channel not attached')
    })
    await listener.invalidate()
    expect(listener.listening).toBe(true)
    expect(listener.activeChannelCount).toBe(0)

    const competing = createServer()
    competing.listen(port, '127.0.0.1')
    const [error] = await once(competing, 'error')
    expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
    listenerGate.current.generation = 2
    listenerGate.current.allowed = false
    const rejected = client(port)
    await once(rejected, 'close')
    expect(listener.activeChannelCount).toBe(0)
  })

  it('enforces the active channel bound without spawning more channels', async () => {
    const port = await freePort()
    const factory = vi.fn(async () => fakeChannel())
    const listener = await startListener(port, gate(), factory, 1)
    const first = client(port)
    await once(first, 'connect')
    await vi.waitFor(() => {
      if (listener.activeChannelCount !== 1) throw new Error('channel not attached')
    })
    const second = client(port)
    await once(second, 'close')
    expect(factory).toHaveBeenCalledTimes(1)
    expect(listener.activeChannelCount).toBe(1)
  })

  it('does not restart the master when one channel factory fails', async () => {
    const port = await freePort()
    const listenerGate = gate()
    const onChannelError = vi.fn()
    const listener = new LoopbackListener({
      port,
      gate: listenerGate,
      createChannel: async () => { throw new Error('web_unreachable') },
      onChannelError,
    })
    await listener.start()
    openListeners.add(listener)
    const socket = client(port)
    await once(socket, 'close')
    expect(onChannelError).toHaveBeenCalledOnce()
    expect(onChannelError.mock.calls[0]?.[1]).toBe(1)
    expect(listener.listening).toBe(true)
  })
})

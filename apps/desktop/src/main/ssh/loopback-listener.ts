import { once } from 'node:events'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import type { Readable, Writable } from 'node:stream'

export interface ListenerGenerationGate {
  snapshot(): { generation: number; allowed: boolean }
  check(generation: number): Promise<boolean>
}

export interface SupervisorChannel {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  kill(): Promise<void> | void
}

export interface LoopbackListenerOptions {
  port: number
  gate: ListenerGenerationGate
  createChannel: (generation: number) => Promise<SupervisorChannel>
  maxChannels?: number
  maxNewChannelsPerSecond?: number
  onChannelError?: (error: unknown, generation: number) => void
  onListenerLost?: (error: Error) => void
}

interface ChannelRecord {
  socket: Socket
  channel: SupervisorChannel
  generation: number
  cleaned: boolean
  stderrTail: string
  cleanup: () => Promise<void>
}

export class LoopbackListener {
  private readonly options: LoopbackListenerOptions
  private readonly maxChannels: number
  private readonly maxNewChannelsPerSecond: number
  private readonly records = new Set<ChannelRecord>()
  private readonly pendingSockets = new Set<Socket>()
  private readonly channelStartTimes: number[] = []
  private server?: Server
  private closed = false
  private pending = 0

  constructor(options: LoopbackListenerOptions) {
    this.options = options
    this.maxChannels = options.maxChannels ?? 16
    this.maxNewChannelsPerSecond = options.maxNewChannelsPerSecond ?? 8
  }

  get activeChannelCount(): number {
    return this.records.size
  }

  get listening(): boolean {
    return this.server?.listening === true
  }

  async start(): Promise<void> {
    if (this.server !== undefined) throw new Error('listener_already_started')
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      void this.accept(socket)
    })
    this.server = server
    server.on('error', (error: Error) => {
      if (server.listening) this.options.onListenerLost?.(error)
    })
    server.on('close', () => {
      if (!this.closed) this.options.onListenerLost?.(new Error('listener_lost'))
    })
    const errorPromise = once(server, 'error').then(([error]) => {
      throw error
    })
    const listeningPromise = once(server, 'listening').then(() => undefined)
    server.listen({ host: '127.0.0.1', port: this.options.port, exclusive: true })
    try {
      await Promise.race([listeningPromise, errorPromise])
      this.assertOwnedAddress()
    } catch (error) {
      this.closed = true
      server.close()
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EADDRINUSE') throw new Error('local_port_unavailable', { cause: error })
      throw new Error('listener_start_failed', { cause: error })
    }
  }

  assertOwnedAddress(): void {
    const address = this.server?.address()
    if (address === null || address === undefined || typeof address === 'string') {
      throw new Error('listener_ownership_invalid')
    }
    const expected: Partial<AddressInfo> = { address: '127.0.0.1', family: 'IPv4', port: this.options.port }
    if (address.address !== expected.address || address.family !== expected.family || address.port !== expected.port) {
      throw new Error('listener_ownership_invalid')
    }
  }

  async invalidate(): Promise<void> {
    for (const socket of this.pendingSockets) socket.destroy()
    const cleanups = [...this.records].map(async (record) => record.cleanup())
    await Promise.allSettled(cleanups)
  }

  async close(): Promise<void> {
    if (this.closed && this.server === undefined) return
    this.closed = true
    await this.invalidate()
    const server = this.server
    this.server = undefined
    if (server === undefined) return
    if (!server.listening) return
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) reject(error)
        else resolve()
      })
    })
  }

  private reserve(socket: Socket): number | undefined {
    if (this.closed || this.pending + this.records.size >= this.maxChannels) return undefined
    const now = Date.now()
    while (this.channelStartTimes.length > 0 && (this.channelStartTimes[0] ?? 0) <= now - 1_000) {
      this.channelStartTimes.shift()
    }
    if (this.channelStartTimes.length >= this.maxNewChannelsPerSecond) return undefined
    const generation = this.options.gate.snapshot().generation
    this.pending += 1
    this.channelStartTimes.push(now)
    this.pendingSockets.add(socket)
    return generation
  }

  private async accept(socket: Socket): Promise<void> {
    socket.on('error', () => {
      socket.destroy()
    })
    const generation = this.reserve(socket)
    if (generation === undefined) {
      socket.destroy()
      return
    }
    const initial = this.options.gate.snapshot()
    if (!initial.allowed || initial.generation !== generation) {
      socket.destroy()
      return
    }
    try {
      const allowed = await this.options.gate.check(generation)
      const current = this.options.gate.snapshot()
      if (this.closed || !allowed || !current.allowed || current.generation !== generation) {
        socket.destroy()
        return
      }
      const channel = await this.options.createChannel(generation)
      if (this.closed || !this.options.gate.snapshot().allowed || this.options.gate.snapshot().generation !== generation) {
        await channel.kill()
        socket.destroy()
        return
      }
      this.pendingSockets.delete(socket)
      this.attach(socket, channel, generation)
    } catch (error) {
      socket.destroy()
      this.options.onChannelError?.(error, generation)
    } finally {
      this.pending = Math.max(0, this.pending - 1)
      this.pendingSockets.delete(socket)
    }
  }

  private attach(socket: Socket, channel: SupervisorChannel, generation: number): void {
    const record = {} as ChannelRecord
    const cleanup = async (): Promise<void> => {
      if (record.cleaned) return
      record.cleaned = true
      this.records.delete(record)
      socket.destroy()
      await channel.kill()
    }
    Object.assign(record, { socket, channel, generation, cleaned: false, stderrTail: '', cleanup } satisfies ChannelRecord)
    this.records.add(record)

    socket.on('data', (chunk: Buffer) => {
      if (record.cleaned) return
      if (!channel.stdin.write(chunk)) {
        socket.pause()
        channel.stdin.once('drain', () => socket.resume())
      }
    })
    socket.on('end', () => {
      if (!record.cleaned) channel.stdin.end()
    })
    socket.on('close', () => {
      void cleanup()
    })
    channel.stdin.on('error', () => {
      void cleanup()
    })
    channel.stdout.on('data', (chunk: Buffer) => {
      if (record.cleaned) return
      if (!socket.write(chunk)) {
        channel.stdout.pause()
        socket.once('drain', () => channel.stdout.resume())
      }
    })
    channel.stdout.on('end', () => {
      if (!record.cleaned) socket.end()
    })
    channel.stdout.on('error', () => {
      void cleanup()
    })
    channel.stderr.on('data', (chunk: Buffer) => {
      record.stderrTail = `${record.stderrTail}${chunk.toString('utf8')}`.slice(-4_096)
    })
    channel.stderr.on('error', () => {
      void cleanup()
    })
  }
}

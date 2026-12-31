import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  buildKeyscanArgs,
  buildOpenSshEnvironment,
  SYSTEM_SSH_KEYSCAN_PATH,
} from './openssh-args.js'
import type { MasterAdapter, MasterStartResult } from '../connection/connection-service.js'
import type { ConnectionProfileV1 } from '../../shared/profile.js'
import type { SupervisorChannel } from './loopback-listener.js'
import { preflightSshConfig, type ResolvedSshConfig } from './openssh-config.js'

export interface DiscoveredHostKey {
  lookupKey: string
  hostname: string
  port: number
  keyType: string
  keyBase64: string
  fingerprint: string
  keyLine: string
}

export class HostKeyRequiredError extends Error {
  readonly key: DiscoveredHostKey

  constructor(key: DiscoveredHostKey) {
    super('host_key_unknown')
    this.name = 'HostKeyRequiredError'
    this.key = key
  }
}

function lookupKey(config: ResolvedSshConfig): string {
  const hostname = config.hostKeyAlias ?? config.hostname
  return config.port === 22 ? hostname : `[${hostname}]:${config.port}`
}

export function parseKeyscan(output: string, config: ResolvedSshConfig): DiscoveredHostKey {
  const allowedAlgorithms = new Set(config.hostKeyAlgorithms)
  for (const line of output.split('\n')) {
    if (line === '' || line.startsWith('#')) continue
    const fields = line.trim().split(/\s+/u)
    if (fields.length < 3) continue
    const keyType = fields[1]
    const keyBase64 = fields[2]
    if (keyType === undefined || keyBase64 === undefined || !/^[A-Za-z0-9+/]+={0,2}$/u.test(keyBase64)) continue
    if (allowedAlgorithms.size > 0 && !allowedAlgorithms.has(keyType)) continue
    let decoded: Buffer
    try {
      decoded = Buffer.from(keyBase64, 'base64')
    } catch {
      continue
    }
    if (decoded.byteLength === 0) continue
    const fingerprint = `SHA256:${createHash('sha256').update(decoded).digest('base64').replace(/=+$/u, '')}`
    return {
      lookupKey: lookupKey(config), hostname: config.hostname, port: config.port,
      keyType, keyBase64, fingerprint, keyLine: `${lookupKey(config)} ${keyType} ${keyBase64}`,
    }
  }
  throw new Error('host_key_unknown')
}

async function runKeyscan(config: ResolvedSshConfig): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(SYSTEM_SSH_KEYSCAN_PATH, buildKeyscanArgs(config.hostname, config.port), {
      shell: false,
      env: buildOpenSshEnvironment(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output: Buffer[] = []
    const timeout = setTimeout(() => child.kill('SIGKILL'), 7_000)
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.reduce((total, item) => total + item.byteLength, 0) <= 65_536) output.push(chunk)
    })
    child.stderr.resume()
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timeout)
      if (code === 0) resolve(Buffer.concat(output).toString('utf8'))
      else reject(new Error('host_key_unknown'))
    })
  })
}

export class HostKeyStore {
  readonly filePath: string
  private readonly scan: (config: ResolvedSshConfig) => Promise<string>
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(filePath: string, scan: (config: ResolvedSshConfig) => Promise<string> = runKeyscan) {
    this.filePath = filePath
    this.scan = scan
  }

  async discover(config: ResolvedSshConfig): Promise<DiscoveredHostKey> {
    return parseKeyscan(await this.scan(config), config)
  }

  async trust(key: DiscoveredHostKey): Promise<void> {
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => this.writeTrustedKey(key))
    return this.writeQueue
  }

  private async writeTrustedKey(key: DiscoveredHostKey): Promise<void> {
    let existing = ''
    try {
      existing = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const lines = existing.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'))
    const conflicting = lines.some((line) => line.startsWith(`${key.lookupKey} `) && line !== key.keyLine)
    if (conflicting) throw new Error('host_key_changed')
    if (lines.includes(key.keyLine)) return
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 })
    const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(`${existing}${key.keyLine}\n`, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, this.filePath)
    } catch (error) {
      await unlink(temporary).catch(() => undefined)
      throw error
    }
  }
}

export class GuardedMasterAdapter implements MasterAdapter {
  private readonly inner: MasterAdapter
  private readonly hostKeys: HostKeyStore
  private readonly preflight: (target: string) => Promise<ResolvedSshConfig>

  constructor(inner: MasterAdapter, hostKeys: HostKeyStore, preflight: (target: string) => Promise<ResolvedSshConfig> = preflightSshConfig) {
    this.inner = inner
    this.hostKeys = hostKeys
    this.preflight = preflight
  }

  async startMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<MasterStartResult> {
    const config = { ...await this.preflight(profile.ssh.target), port: profile.ssh.port }
    try {
      return await this.inner.startMaster(profile, generation, attemptId)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'host_key_unknown') throw error
      const key = await this.hostKeys.discover(config)
      throw new HostKeyRequiredError(key)
    }
  }

  async checkMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<boolean> {
    return this.inner.checkMaster(profile, generation, attemptId)
  }

  async createChannel(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<SupervisorChannel> {
    return this.inner.createChannel(profile, generation, attemptId)
  }

  async stopMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<void> {
    await this.inner.stopMaster(profile, generation, attemptId)
  }

  async shutdown(): Promise<void> {
    await this.inner.shutdown?.()
  }
}

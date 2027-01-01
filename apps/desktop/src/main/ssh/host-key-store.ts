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
import { isValidSshTarget, type ConnectionProfileV1 } from '../../shared/profile.js'
import type { SupervisorChannel } from './loopback-listener.js'
import {
  preflightSshConfig,
  type ResolvedSshConfig,
  type SshConfigPreflightOptions,
} from './openssh-config.js'
import {
  createProxyJumpHomeDir,
  defaultSystemKnownHostsPath,
  parseProxyJump,
  prepareProxyJumpHome,
  removeProxyJumpHome,
} from './proxy-jump.js'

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
  // OpenSSH HostKeyAlias replaces the complete known_hosts lookup name, including when
  // the transport uses a non-default port. Bracketing the alias makes a valid trust unreachable.
  if (config.hostKeyAlias !== undefined) return config.hostKeyAlias
  return config.port === 22 ? config.hostname : `[${config.hostname}]:${config.port}`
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

export interface GuardedMasterAdapterOptions {
  systemKnownHostsPath?: string
  globalKnownHostsPath?: string
  homeBaseDir?: string
}

type InnerStartMaster = (
  profile: ConnectionProfileV1,
  generation: number,
  attemptId: string,
  homePath?: string,
) => Promise<MasterStartResult>

function activeProxyJumpValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'none') return undefined
  return trimmed
}

function isHostKeyUnknownError(error: unknown): boolean {
  return (
    error instanceof Error &&
    !(error instanceof HostKeyRequiredError) &&
    (error.message === 'host_key_unknown' ||
      (error as Error & { code?: unknown }).code === 'host_key_unknown')
  )
}

export class GuardedMasterAdapter implements MasterAdapter {
  private readonly inner: MasterAdapter
  private readonly hostKeys: HostKeyStore
  private readonly preflight: (target: string, options?: SshConfigPreflightOptions) => Promise<ResolvedSshConfig>
  private readonly options: GuardedMasterAdapterOptions
  private readonly proxyHomes = new Map<string, { generation: number; homePath: string }>()

  constructor(
    inner: MasterAdapter,
    hostKeys: HostKeyStore,
    preflight: (target: string, options?: SshConfigPreflightOptions) => Promise<ResolvedSshConfig> = preflightSshConfig,
    options: GuardedMasterAdapterOptions = {},
  ) {
    this.inner = inner
    this.hostKeys = hostKeys
    this.preflight = preflight
    this.options = options
  }

  async startMaster(
    profile: ConnectionProfileV1,
    generation: number,
    attemptId: string,
    homePath?: string,
  ): Promise<MasterStartResult> {
    // Preflight the exact same config file (-F) and user/port overrides (-l/-p) used by Master.
    const preflightOptions: SshConfigPreflightOptions = {
      ...(profile.ssh.configPath !== undefined ? { configPath: profile.ssh.configPath } : {}),
      ...(profile.ssh.user !== undefined ? { user: profile.ssh.user } : {}),
      port: profile.ssh.port,
      ...(profile.ssh.authMethod !== 'agent' ? { authMethod: profile.ssh.authMethod } : {}),
    }
    const config = { ...await this.preflight(profile.ssh.target, preflightOptions), port: profile.ssh.port }
    const proxyJumpValue = activeProxyJumpValue(config.proxyJump)

    if (proxyJumpValue === undefined) {
      // Direct connection flow is unchanged: direct keyscan + explicit fingerprint prompt on first trust.
      try {
        return await this.callInnerStartMaster(profile, generation, attemptId, homePath)
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'host_key_unknown') throw error
        const key = await this.hostKeys.discover(config)
        throw new HostKeyRequiredError(key)
      }
    }

    // ProxyJump boundary: single-hop, SSH Agent only, explicit user-selected config file.
    if (profile.ssh.authMethod !== 'agent' || profile.ssh.configPath === undefined) {
      throw new Error('ssh_option_unsupported')
    }
    const jump = parseProxyJump(proxyJumpValue)
    if (jump === null || !isValidSshTarget(jump.host)) throw new Error('ssh_option_unsupported')

    await this.cleanupProxyHome(attemptId)
    const home = homePath ?? await createProxyJumpHomeDir(this.options.homeBaseDir)
    this.proxyHomes.set(attemptId, { generation, homePath: home })

    try {
      const isolatedConfigPath = await prepareProxyJumpHome({
        homePath: home,
        configPath: profile.ssh.configPath,
        systemKnownHostsPath: this.options.systemKnownHostsPath ?? defaultSystemKnownHostsPath(),
        appKnownHostsPath: this.hostKeys.filePath,
        ...(this.options.globalKnownHostsPath !== undefined
          ? { globalKnownHostsPath: this.options.globalKnownHostsPath }
          : {}),
      })

      // Second preflight: evaluate the bastion under the exact isolated config inner jump will read,
      // rejecting nested/multi-hop ProxyJump, ProxyCommand, RemoteCommand, KnownHostsCommand, bad target.
      const bastionConfig = await this.preflight(jump.host, {
        configPath: isolatedConfigPath,
        ...(jump.user !== undefined ? { user: jump.user } : {}),
        ...(jump.port !== undefined ? { port: jump.port } : {}),
        authMethod: 'agent',
        allowProxyJump: false,
      })
      if (
        activeProxyJumpValue(bastionConfig.proxyJump) !== undefined ||
        typeof bastionConfig.hostname !== 'string' ||
        !isValidSshTarget(bastionConfig.hostname) ||
        !Number.isInteger(bastionConfig.port) ||
        bastionConfig.port < 1 ||
        bastionConfig.port > 65_535
      ) {
        throw new Error('ssh_option_unsupported')
      }

      return await this.callInnerStartMaster(profile, generation, attemptId, home)
    } catch (error) {
      await this.cleanupProxyHome(attemptId, generation)
      // Pre-trusted HostKey model only: never keyscan target directly and never open a
      // fingerprint trust prompt loop for a proxied connection.
      if (isHostKeyUnknownError(error)) throw new Error('proxy_host_key_unverified')
      // host_key_changed and all other stable failures pass through unchanged (fail closed).
      throw error
    }
  }

  private callInnerStartMaster(
    profile: ConnectionProfileV1,
    generation: number,
    attemptId: string,
    homePath?: string,
  ): Promise<MasterStartResult> {
    // MasterAdapter interface in connection-service.ts keeps 3 params; implementations may
    // accept an optional 4th isolated homePath (assignable by TS parameter rules).
    const start = this.inner.startMaster as InnerStartMaster
    if (homePath !== undefined) return start.call(this.inner, profile, generation, attemptId, homePath)
    return start.call(this.inner, profile, generation, attemptId)
  }

  async checkMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<boolean> {
    return this.inner.checkMaster(profile, generation, attemptId)
  }

  async createChannel(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<SupervisorChannel> {
    return this.inner.createChannel(profile, generation, attemptId)
  }

  async stopMaster(profile: ConnectionProfileV1, generation: number, attemptId: string): Promise<void> {
    try {
      await this.inner.stopMaster(profile, generation, attemptId)
    } finally {
      await this.cleanupProxyHome(attemptId, generation)
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this.inner.shutdown?.()
    } finally {
      await this.cleanupAllProxyHomes()
    }
  }

  private async cleanupProxyHome(attemptId: string, generation?: number): Promise<void> {
    const entry = this.proxyHomes.get(attemptId)
    if (entry === undefined) return
    if (generation !== undefined && entry.generation !== generation) return
    this.proxyHomes.delete(attemptId)
    await removeProxyJumpHome(entry.homePath).catch(() => undefined)
  }

  private async cleanupAllProxyHomes(): Promise<void> {
    const entries = [...this.proxyHomes.values()]
    this.proxyHomes.clear()
    await Promise.allSettled(entries.map(async (entry) => removeProxyJumpHome(entry.homePath)))
  }
}

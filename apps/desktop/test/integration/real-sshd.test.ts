import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ConnectionService } from '../../src/main/connection/connection-service.js'
import { AskpassBridge } from '../../src/main/ssh/askpass-bridge.js'
import { GuardedMasterAdapter, HostKeyStore, parseKeyscan } from '../../src/main/ssh/host-key-store.js'
import { OpenSshMasterAdapter } from '../../src/main/ssh/openssh-channel.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'

const PACKAGED = process.env.DSHC_TEST_PACKAGED_HELPERS === '1'
const ENABLED = process.env.DSHC_TEST_REAL_SSHD === '1' || PACKAGED
const TEST_PASSWORD = 'dsh-test-only-password'
const TEST_PASSPHRASE = 'dsh-test-only-passphrase'
const fixtureDirectory = dirname(fileURLToPath(import.meta.url))
const packagedApp = process.env.DSHC_PACKAGED_APP_PATH === undefined ? undefined : resolve(process.env.DSHC_PACKAGED_APP_PATH)
if (PACKAGED && packagedApp === undefined) throw new Error('packaged_app_path_required')
const packagedResources = packagedApp === undefined ? undefined : realpathSync(join(packagedApp, 'Contents', 'Resources'))
const supervisorPath = packagedResources === undefined
  ? join(fixtureDirectory, '../../native/ssh-supervisor/target/release/ssh-supervisor')
  : realpathSync(join(packagedResources, 'ssh-supervisor'))
const askpassPath = packagedResources === undefined ? undefined : realpathSync(join(packagedResources, 'ssh-askpass'))
if (PACKAGED && (packagedResources === undefined || !supervisorPath.startsWith(`${packagedResources}/`) || askpassPath?.startsWith(`${packagedResources}/`) !== true)) {
  throw new Error('packaged_helper_path_escape')
}
const resources = new Set<() => Promise<void>>()

interface CommandResult {
  stdout: string
  stderr: string
}

async function command(executable: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      const result = { stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }
      if (code === 0) resolve(result)
      else reject(new Error(`${executable}_failed_${code}`, { cause: result })
      )
    })
  })
}

async function docker(...args: string[]): Promise<string> {
  return (await command('docker', args)).stdout.trim()
}

async function freePort(): Promise<number> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  const { port } = address
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

class SshdContainer {
  readonly hostPort: number
  readonly authorizedKeysPath: string
  private name = ''

  constructor(hostPort: number, authorizedKeysPath: string, private readonly options: {
    permitOpen?: string
    network?: string
    publish?: boolean
  } = {}) {
    this.hostPort = hostPort
    this.authorizedKeysPath = authorizedKeysPath
  }

  async start(): Promise<void> {
    this.name = `dshc-sshd-${randomUUID().slice(0, 12)}`
    const authorizedKeys = await readFile(this.authorizedKeysPath, 'utf8')
    await docker('run', '-d', '--name', this.name,
      ...(this.options.publish === false ? [] : ['-p', `127.0.0.1:${this.hostPort}:22`]),
      ...(this.options.network === undefined ? [] : ['--network', this.options.network]),
      '-e', `DSH_TEST_PASSWORD=${TEST_PASSWORD}`,
      '-e', `DSH_TEST_AUTHORIZED_KEYS=${authorizedKeys}`,
      ...(this.options.permitOpen === undefined ? [] : ['-e', `DSH_TEST_PERMIT_OPEN=${this.options.permitOpen}`]),
      'dsh-connect-sshd-fixture:local')
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        if (this.options.publish === false) {
          await command('docker', ['exec', this.name, 'python3', '-B', '-c',
            'import socket; s=socket.create_connection(("127.0.0.1",22),timeout=1); s.close()'])
          return
        }
        const result = await command('/usr/bin/ssh-keyscan', ['-T', '1', '-p', String(this.hostPort), '127.0.0.1'])
        if (result.stdout.includes('ssh-')) return
      } catch {
        // sshd is still starting.
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error('sshd_start_timeout')
  }

  async stop(): Promise<void> {
    if (this.name !== '' && process.env.DSHC_DEBUG_REAL_SSHD === '1') {
      console.error('real_sshd_container_logs', await docker('logs', this.name).catch(() => ''))
    }
    if (this.name !== '') await docker('rm', '-f', this.name).catch(() => '')
    this.name = ''
  }

  get containerName(): string {
    return this.name
  }
}

async function generateKey(path: string, passphrase: string): Promise<void> {
  await command('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', passphrase, '-f', path])
}

async function startAgent(privateKeyPath: string): Promise<{ env: NodeJS.ProcessEnv; stop: () => Promise<void> }> {
  const result = await command('/usr/bin/ssh-agent', ['-s'])
  const socket = /SSH_AUTH_SOCK=([^;]+);/.exec(result.stdout)?.[1]
  const pid = /SSH_AGENT_PID=(\d+);/.exec(result.stdout)?.[1]
  if (socket === undefined || pid === undefined) throw new Error('ssh_agent_start_failed')
  const env = { ...process.env, SSH_AUTH_SOCK: socket, SSH_AGENT_PID: pid }
  await command('/usr/bin/ssh-add', [privateKeyPath], env)
  return {
    env,
    stop: async () => {
      await command('/usr/bin/ssh-agent', ['-k'], env).catch(() => ({ stdout: '', stderr: '' }))
    },
  }
}

interface RuntimeFixture {
  service: ConnectionService
  bridge: AskpassBridge
  store: ProfileStore
  profile: ConnectionProfileV1
  openMaster: OpenSshMasterAdapter
  authRequestCount: () => number
  hostKeyRequestCount: () => number
}

async function createRuntime(options: {
  directory: string
  hostPort: number
  authMethod: 'agent' | 'private_key' | 'password'
  privateKeyPath?: string
  agentEnv?: NodeJS.ProcessEnv
  target?: string
  configPath?: string
}): Promise<RuntimeFixture> {
  const store = new ProfileStore(join(options.directory, 'profiles.json'))
  const hostKeys = new HostKeyStore(join(options.directory, 'known_hosts'))
  let service: ConnectionService
  let authRequests = 0
  let hostKeyRequests = 0
  const bridge = new AskpassBridge({
    ...(askpassPath === undefined ? {} : { helperPath: askpassPath }),
    onRequest: async (input) => {
      authRequests += 1
      if (process.env.DSHC_DEBUG_REAL_SSHD === '1') console.error('real_sshd_auth_request_received')
      await service.requestAuthPrompt(input)
      await bridge.respond(input.promptId, {
        kind: 'secret', value: options.authMethod === 'password' ? TEST_PASSWORD : TEST_PASSPHRASE,
      })
    },
    onResponse: (promptId, reply) => service.respondAuthPrompt(promptId, reply),
  })
  await bridge.start()
  if (process.env.DSHC_DEBUG_REAL_SSHD === '1') {
    console.error('real_sshd_askpass_bridge', { helperPath: bridge.helperPath, socketPath: bridge.socketPath })
  }
  const openMaster = new OpenSshMasterAdapter({
    appKnownHostsPath: hostKeys.filePath,
    resolveAskpass: (profile, attemptId) => profile.ssh.authMethod === 'agent' ? undefined : bridge.issue(profile, attemptId),
    supervisor: {
      commandPath: process.env.DSHC_SUPERVISOR_WRAPPER ?? supervisorPath,
      args: process.env.DSHC_SSH_WRAPPER === undefined ? [] : ['--ssh-path', process.env.DSHC_SSH_WRAPPER],
      env: { ...process.env, ...(options.agentEnv ?? {}), DSH_SSH_ASKPASS_SOCKET: bridge.socketPath },
    },
  })
  const master = new GuardedMasterAdapter(openMaster, hostKeys)
  if (process.env.DSHC_DEBUG_REAL_SSHD === '1') {
    openMaster.onMasterExit((event) => {
      console.error('real_sshd_master_exit', event)
    })
  }
  let promptError: unknown
  service = new ConnectionService({
    store, master, hostKeys,
    onPrompt: (prompt) => {
      if (process.env.DSHC_DEBUG_REAL_SSHD === '1') console.error('real_sshd_prompt', prompt)
      if (prompt.kind !== 'host_key') return
      hostKeyRequests += 1
      void service.respondHostKey(prompt.connectionId, prompt.promptId, 'trust').then(async () => {
        if (process.env.DSHC_DEBUG_REAL_SSHD === '1') {
          console.error('real_sshd_known_hosts', await readFile(hostKeys.filePath, 'utf8'))
        }
      }).catch((error: unknown) => {
        promptError = error
      })
    },
  })
  await service.initialize()
  openMaster.setOnMasterExit((event) => {
    bridge.invalidate(event.attemptId)
    if (event.reason !== 'stopped') void service.masterExited(event.attemptId).catch(() => undefined)
  })
  const profile = await store.save({
    displayName: `真实 sshd ${options.authMethod}`,
    ssh: {
      target: options.target ?? '127.0.0.1', user: 'dsh', port: options.hostPort, authMethod: options.authMethod,
      ...(options.privateKeyPath !== undefined ? { privateKeyPath: options.privateKeyPath } : {}),
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    },
    remote: { host: '127.0.0.1', port: 3080 },
    reconnect: { enabled: false, maxAttempts: 0 },
  })
  await service.upsertProfile(profile)
  await service.connect(profile.connectionId)
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (promptError !== undefined) throw promptError
    if (service.list()[0]?.runtime.phase === 'ready') {
      return { service, bridge, store, profile, openMaster, authRequestCount: () => authRequests, hostKeyRequestCount: () => hostKeyRequests }
    }
    if (service.list()[0]?.runtime.phase === 'error') {
      throw new Error(service.list()[0]?.runtime.lastError?.code ?? 'connection_failed')
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('real_sshd_ready_timeout')
}

async function pretrustBastionKey(directory: string, bastion: SshdContainer): Promise<void> {
  const hostKeys = new HostKeyStore(join(directory, 'known_hosts'))
  const bastionScan = await command('/usr/bin/ssh-keyscan', ['-T', '5', '-p', String(bastion.hostPort), '127.0.0.1'])
  await hostKeys.trust(parseKeyscan(bastionScan.stdout, {
    hostname: '127.0.0.1', port: bastion.hostPort, hostKeyAlias: 'bastion-alias',
    hostKeyAlgorithms: ['ssh-ed25519'], identityFiles: [],
  }))
}

async function pretrustTargetKey(directory: string, target: SshdContainer): Promise<void> {
  const hostKeys = new HostKeyStore(join(directory, 'known_hosts'))
  const publicKey = await docker('exec', target.containerName, 'cat', '/run/dsh-sshd-fixture/ssh_host_ed25519_key.pub')
  const fields = publicKey.trim().split(/\s+/u)
  const keyType = fields[0]
  const keyBase64 = fields[1]
  if (keyType === undefined || keyBase64 === undefined) throw new Error('target_host_key_missing')
  await hostKeys.trust(parseKeyscan(`target ${keyType} ${keyBase64}\n`, {
    hostname: target.containerName, port: 22, hostKeyAlias: 'target-alias',
    hostKeyAlgorithms: ['ssh-ed25519'], identityFiles: [],
  }))
}

async function pretrustProxyJumpKeys(directory: string, bastion: SshdContainer, target: SshdContainer): Promise<void> {
  await pretrustBastionKey(directory, bastion)
  await pretrustTargetKey(directory, target)
}

beforeAll(async () => {
  if (!ENABLED) return
  await docker('version', '--format', '{{.Server.Version}}')
  await docker('build', '-t', 'dsh-connect-sshd-fixture:local', join(fixtureDirectory, '../fixtures/sshd'))
}, 180_000)

afterEach(async () => {
  const tasks = [...resources].map(async (cleanup) => cleanup())
  resources.clear()
  await Promise.allSettled(tasks)
})

describe.skipIf(!ENABLED)('real OpenSSH/sshd acceptance', () => {
  it('authenticates with an isolated SSH agent and completes ControlMaster/-W/probe/cleanup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-real-agent-'))
    const container = new SshdContainer(await freePort(), join(directory, 'authorized_keys'))
    let agent: { env: NodeJS.ProcessEnv; stop: () => Promise<void> } | undefined
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => { await agent?.stop() })
    resources.add(async () => container.stop())
    resources.add(async () => rm(directory, { recursive: true, force: true }))

    const privateKey = join(directory, 'agent_key')
    await generateKey(privateKey, '')
    const encryptedKey = join(directory, 'unused_key')
    await generateKey(encryptedKey, TEST_PASSPHRASE)
    await writeFile(container.authorizedKeysPath, `${await readFile(`${privateKey}.pub`, 'utf8')}${await readFile(`${encryptedKey}.pub`, 'utf8')}`, { mode: 0o600 })
    await container.start()
    agent = await startAgent(privateKey)
    runtime = await createRuntime({ directory, hostPort: container.hostPort, authMethod: 'agent', agentEnv: agent.env })
    expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    expect(runtime.service.isNetworkAllowed(runtime.profile.connectionId)).toBe(true)
    expect(runtime.authRequestCount()).toBe(0)
    await runtime.service.disconnect(runtime.profile.connectionId)
    expect(runtime.service.list()[0]?.runtime.phase).toBe('disconnected')
  }, 120_000)

  it('authenticates an encrypted private key through the real Askpass helper', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-real-private-key-'))
    const container = new SshdContainer(await freePort(), join(directory, 'authorized_keys'))
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => container.stop())
    resources.add(async () => rm(directory, { recursive: true, force: true }))

    const privateKey = join(directory, 'encrypted_key')
    await generateKey(privateKey, TEST_PASSPHRASE)
    await writeFile(container.authorizedKeysPath, await readFile(`${privateKey}.pub`, 'utf8'), { mode: 0o600 })
    await container.start()
    runtime = await createRuntime({ directory, hostPort: container.hostPort, authMethod: 'private_key', privateKeyPath: privateKey })
    expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    expect(runtime.authRequestCount()).toBeGreaterThan(0)
    expect(JSON.stringify(runtime.service.list())).not.toContain(TEST_PASSPHRASE)
    await runtime.service.disconnect(runtime.profile.connectionId)
  }, 120_000)

  it('authenticates a test-only password and rejects a changed host key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-real-password-'))
    const container = new SshdContainer(await freePort(), join(directory, 'authorized_keys'))
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => container.stop())
    resources.add(async () => rm(directory, { recursive: true, force: true }))

    const privateKey = join(directory, 'password_fallback_key')
    await generateKey(privateKey, '')
    await writeFile(container.authorizedKeysPath, await readFile(`${privateKey}.pub`, 'utf8'), { mode: 0o600 })
    await container.start()
    runtime = await createRuntime({ directory, hostPort: container.hostPort, authMethod: 'password' })
    expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    expect(runtime.authRequestCount()).toBeGreaterThan(0)
    expect(JSON.stringify(runtime.service.list())).not.toContain(TEST_PASSWORD)
    await runtime.service.disconnect(runtime.profile.connectionId)

    await container.stop()
    await container.start()
    await runtime.service.connect(runtime.profile.connectionId)
    expect(runtime.service.list()[0]?.runtime.phase).toBe('error')
    expect(runtime.service.list()[0]?.runtime.lastError?.code).toBe('host_key_changed')
  }, 120_000)

  it('uses a pretrusted Agent-only ProxyJump without exposing the target SSH port to the host', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-real-proxyjump-'))
    resources.add(async () => rm(directory, { recursive: true, force: true }))
    const network = await docker('network', 'create', `dshc-proxy-${randomUUID().slice(0, 12)}`)
    resources.add(async () => { await docker('network', 'rm', network).catch(() => '') })
    const bastionKey = join(directory, 'bastion_key')
    const targetKey = join(directory, 'target_key')
    await generateKey(bastionKey, '')
    await generateKey(targetKey, '')
    const bastionAuthorizedKeys = join(directory, 'bastion_authorized_keys')
    const targetAuthorizedKeys = join(directory, 'target_authorized_keys')
    await writeFile(bastionAuthorizedKeys, await readFile(`${bastionKey}.pub`, 'utf8'), { mode: 0o600 })
    await writeFile(targetAuthorizedKeys, await readFile(`${targetKey}.pub`, 'utf8'), { mode: 0o600 })
    const target = new SshdContainer(0, targetAuthorizedKeys, { network, publish: false })
    resources.add(async () => target.stop())
    await target.start()
    const bastion = new SshdContainer(await freePort(), bastionAuthorizedKeys, {
      network,
      permitOpen: `${target.containerName}:22`,
    })
    resources.add(async () => bastion.stop())
    let agent: { env: NodeJS.ProcessEnv; stop: () => Promise<void> } | undefined
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => { await agent?.stop() })

    await bastion.start()
    agent = await startAgent(bastionKey)
    await command('/usr/bin/ssh-add', [targetKey], agent.env)
    await pretrustProxyJumpKeys(directory, bastion, target)
    const configPath = join(directory, 'ssh_config')
    await writeFile(configPath, [
      'Host target-alias',
      `  HostName ${target.containerName}`,
      '  Port 22',
      '  User dsh',
      '  ProxyJump bastion-alias',
      '  HostKeyAlias target-alias',
      `  IdentityFile ${targetKey}`,
      '  IdentitiesOnly yes',
      '',
      'Host bastion-alias',
      '  HostName 127.0.0.1',
      `  Port ${bastion.hostPort}`,
      '  User dsh',
      '  HostKeyAlias bastion-alias',
      `  IdentityFile ${bastionKey}`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'), { mode: 0o600 })
    runtime = await createRuntime({
      directory, hostPort: 22, authMethod: 'agent', agentEnv: agent.env,
      target: 'target-alias', configPath,
    })
    expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    expect(runtime.service.isNetworkAllowed(runtime.profile.connectionId)).toBe(true)
    expect(runtime.hostKeyRequestCount()).toBe(0)
    expect(runtime.authRequestCount()).toBe(0)
    await runtime.service.disconnect(runtime.profile.connectionId)
    expect(runtime.service.list()[0]?.runtime.phase).toBe('disconnected')
    const status = await runtime.openMaster.client.sendRequest<{ activeMasters: number; activeChannels: number }>('check', {})
    expect(status.activeMasters).toBe(0)
    expect(status.activeChannels).toBe(0)

    let unknownTargetRuntime: RuntimeFixture | undefined
    resources.add(async () => { await unknownTargetRuntime?.bridge.shutdown() })
    resources.add(async () => { await unknownTargetRuntime?.service.shutdown() })
    const unknownTargetDirectory = join(directory, 'unknown-target')
    await pretrustBastionKey(unknownTargetDirectory, bastion)
    await expect(createRuntime({
      directory: unknownTargetDirectory, hostPort: 22, authMethod: 'agent', agentEnv: agent.env,
      target: 'target-alias', configPath,
    })).rejects.toThrow('proxy_host_key_unverified')

    let unknownBastionRuntime: RuntimeFixture | undefined
    resources.add(async () => { await unknownBastionRuntime?.bridge.shutdown() })
    resources.add(async () => { await unknownBastionRuntime?.service.shutdown() })
    const unknownBastionDirectory = join(directory, 'unknown-bastion')
    await expect(createRuntime({
      directory: unknownBastionDirectory, hostPort: 22, authMethod: 'agent', agentEnv: agent.env,
      target: 'target-alias', configPath,
    })).rejects.toThrow('proxy_host_key_unverified')
  }, 120_000)

  it.runIf(PACKAGED)('reclaims packaged supervisor channels and file descriptors across 20 reconnects', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-packaged-reconnect-'))
    const container = new SshdContainer(await freePort(), join(directory, 'authorized_keys'))
    let agent: { env: NodeJS.ProcessEnv; stop: () => Promise<void> } | undefined
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => { await agent?.stop() })
    resources.add(async () => container.stop())
    resources.add(async () => rm(directory, { recursive: true, force: true }))

    const privateKey = join(directory, 'reconnect_key')
    await generateKey(privateKey, '')
    await writeFile(container.authorizedKeysPath, await readFile(`${privateKey}.pub`, 'utf8'), { mode: 0o600 })
    await container.start()
    agent = await startAgent(privateKey)
    runtime = await createRuntime({ directory, hostPort: container.hostPort, authMethod: 'agent', agentEnv: agent.env })
    const supervisorPid = runtime.openMaster.client.pid
    if (supervisorPid === undefined) throw new Error('packaged_supervisor_not_running')
    const mainFdSamples: number[] = []
    const supervisorFdSamples: number[] = []

    for (let cycle = 1; cycle <= 20; cycle += 1) {
      await runtime.service.disconnect(runtime.profile.connectionId)
      expect(runtime.service.list()[0]?.runtime.phase).toBe('disconnected')
      expect(runtime.openMaster.client.activeChannelCount).toBe(0)
      const status = await runtime.openMaster.client.sendRequest<{ activeMasters: number; activeChannels: number }>('check', {})
      expect(status.activeMasters).toBe(0)
      expect(status.activeChannels).toBe(0)
      mainFdSamples.push(await openFdCount(process.pid))
      supervisorFdSamples.push(await openFdCount(supervisorPid))
      await runtime.service.connect(runtime.profile.connectionId)
      expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    }
    const mainBaseline = mainFdSamples[2]
    const supervisorBaseline = supervisorFdSamples[2]
    const mainLast = mainFdSamples[19]
    const supervisorLast = supervisorFdSamples[19]
    if (mainBaseline === undefined || supervisorBaseline === undefined || mainLast === undefined || supervisorLast === undefined) {
      throw new Error('fd_baseline_missing')
    }
    expect(mainLast - mainBaseline).toBeLessThanOrEqual(4)
    expect(supervisorLast - supervisorBaseline).toBeLessThanOrEqual(4)
    process.stdout.write(`${JSON.stringify({
      type: 'packaged_reconnect_baseline', cycles: 20,
      mainFd: { baseline: mainBaseline, last: mainLast },
      supervisorFd: { baseline: supervisorBaseline, last: supervisorLast },
    })}\n`)
  }, 240_000)

  it('uses the selected -F config for alias resolution, HostKey lookup and ControlMaster channels', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-real-config-path-'))
    const container = new SshdContainer(await freePort(), join(directory, 'authorized_keys'))
    let agent: { env: NodeJS.ProcessEnv; stop: () => Promise<void> } | undefined
    let runtime: RuntimeFixture | undefined
    resources.add(async () => { await runtime?.bridge.shutdown() })
    resources.add(async () => { await runtime?.service.shutdown() })
    resources.add(async () => { await agent?.stop() })
    resources.add(async () => container.stop())
    resources.add(async () => rm(directory, { recursive: true, force: true }))

    const privateKey = join(directory, 'config_key')
    await generateKey(privateKey, '')
    await writeFile(container.authorizedKeysPath, await readFile(`${privateKey}.pub`, 'utf8'), { mode: 0o600 })
    await container.start()
    agent = await startAgent(privateKey)
    const configPath = join(directory, 'ssh_config')
    await writeFile(configPath, [
      'Host fixture-alias',
      '  HostName 127.0.0.1',
      `  Port ${container.hostPort}`,
      '  User dsh',
      `  IdentityFile ${privateKey}`,
      '  IdentitiesOnly yes',
      '  HostKeyAlias fixture-host-key',
      '',
    ].join('\n'), { mode: 0o600 })
    runtime = await createRuntime({
      directory, hostPort: container.hostPort, authMethod: 'agent', agentEnv: agent.env,
      target: 'fixture-alias', configPath,
    })
    expect(runtime.service.list()[0]?.runtime.phase).toBe('ready')
    expect(runtime.profile.ssh.configPath).toBe(configPath)
    expect(runtime.service.isNetworkAllowed(runtime.profile.connectionId)).toBe(true)
    expect(await readFile(join(directory, 'known_hosts'), 'utf8')).toContain('fixture-host-key ssh-')
    await runtime.service.disconnect(runtime.profile.connectionId)
    expect(runtime.service.list()[0]?.runtime.phase).toBe('disconnected')
  }, 120_000)
})

async function openFdCount(pid: number): Promise<number> {
  const result = await command('/usr/sbin/lsof', ['-nP', '-p', String(pid), '-F', 'f'])
  return result.stdout.split('\n').filter((line) => /^f\d+$/u.test(line)).length
}

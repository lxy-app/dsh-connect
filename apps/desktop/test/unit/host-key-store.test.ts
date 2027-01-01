import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GuardedMasterAdapter,
  HostKeyRequiredError,
  HostKeyStore,
  parseKeyscan,
} from '../../src/main/ssh/host-key-store.js'
import type { ResolvedSshConfig } from '../../src/main/ssh/openssh-config.js'
import type { MasterAdapter } from '../../src/main/connection/connection-service.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'
import type { SshConfigPreflightOptions } from '../../src/main/ssh/openssh-config.js'

const config: ResolvedSshConfig = {
  hostname: 'dev.example.com', port: 2222, hostKeyAlias: 'dev-key',
  hostKeyAlgorithms: ['ssh-ed25519'], identityFiles: [],
}
const keyBytes = Buffer.from('test-public-host-key')
const keyBase64 = keyBytes.toString('base64')
const directories = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...directories].map(async (path) => rm(path, { recursive: true, force: true })))
  directories.clear()
})

describe('HostKeyStore', () => {
  it('computes the SHA256 fingerprint and OpenSSH lookup key', () => {
    const key = parseKeyscan(`dev.example.com ssh-ed25519 ${keyBase64}\n`, config)
    const fingerprint = `SHA256:${createHash('sha256').update(keyBytes).digest('base64').replace(/=+$/u, '')}`
    expect(key).toMatchObject({
      lookupKey: 'dev-key', keyType: 'ssh-ed25519', keyBase64, fingerprint,
      keyLine: `dev-key ssh-ed25519 ${keyBase64}`,
    })
  })

  it('persists an explicitly trusted key once and rejects a changed key', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-host-keys-'))
    directories.add(directory)
    const path = join(directory, 'known_hosts')
    const key = parseKeyscan(`dev.example.com ssh-ed25519 ${keyBase64}\n`, config)
    const store = new HostKeyStore(path, async () => `dev.example.com ssh-ed25519 ${keyBase64}\n`)
    await store.trust(key)
    await store.trust(key)
    expect((await readFile(path, 'utf8')).split('\n').filter(Boolean)).toHaveLength(1)
    await expect(store.trust({ ...key, keyBase64: Buffer.from('changed').toString('base64'), keyLine: `${key.lookupKey} ssh-ed25519 ${Buffer.from('changed').toString('base64')}` })).rejects.toThrow('host_key_changed')
  })

  it('discovers only an algorithm accepted by the effective SSH config', () => {
    expect(() => parseKeyscan('dev.example.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7\n', config)).toThrow('host_key_unknown')
  })

  it('uses the explicit profile SSH port instead of the ssh -G default port', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'dshc-host-key-port-'))
    directories.add(directory)
    const store = new HostKeyStore(join(directory, 'known_hosts'), async (resolved) => {
      expect(resolved.port).toBe(2222)
      return `dev.example.com ssh-ed25519 ${keyBase64}\n`
    })
    const inner: MasterAdapter = {
      startMaster: async () => { throw new Error('host_key_unknown') },
      checkMaster: async () => false,
      createChannel: async () => { throw new Error('not_used') },
      stopMaster: async () => undefined,
    }
    const guarded = new GuardedMasterAdapter(inner, store, async () => ({ ...config, port: 22 }))
    const profile: ConnectionProfileV1 = {
      connectionId: '11111111-1111-4111-8111-111111111111', profileRevision: 1,
      displayName: 'port-check', color: '#3b82f6', favorite: false,
      ssh: { target: 'dev.example.com', port: 2222, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: 13080 },
      partitionKey: 'persist:dshc-instance-11111111-1111-4111-8111-111111111111',
      reconnect: { enabled: false, maxAttempts: 0 },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await expect(guarded.startMaster(profile, 1, 'attempt-port')).rejects.toMatchObject({
      key: { lookupKey: 'dev-key' },
    })
  })

  it('passes configPath, user and port to HostKey preflight so HostKey resolution matches Master', async () => {
    let seenTarget: string | undefined
    let seenOptions: SshConfigPreflightOptions | undefined
    let scannedConfig: ResolvedSshConfig | undefined
    const hostKeys = new HostKeyStore('/tmp/unused-host-key-store-test-2', async (resolved) => {
      scannedConfig = resolved
      return `resolved.internal.example ssh-ed25519 ${Buffer.from('cfg-host-key').toString('base64')}\n`
    })
    const inner: MasterAdapter = {
      startMaster: async () => { throw new Error('host_key_unknown') },
      checkMaster: async () => false,
      createChannel: async () => { throw new Error('not_used') },
      stopMaster: async () => undefined,
    }
    const guarded = new GuardedMasterAdapter(inner, hostKeys, async (target, options) => {
      seenTarget = target
      seenOptions = options
      return { ...config, hostname: 'resolved.internal.example', port: 9999, hostKeyAlias: 'cfg-alias' }
    })
    const profile: ConnectionProfileV1 = {
      connectionId: '11111111-1111-4111-8111-111111111111', profileRevision: 1,
      displayName: 'config-path-hostkey', color: '#3b82f6', favorite: false,
      ssh: {
        target: 'custom-alias', user: 'devuser', port: 2222, authMethod: 'agent',
        configPath: '/tmp/custom ssh config',
      },
      remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: 13080 },
      partitionKey: 'persist:dshc-instance-11111111-1111-4111-8111-111111111111',
      reconnect: { enabled: false, maxAttempts: 0 },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await expect(guarded.startMaster(profile, 1, 'attempt-cfg-hostkey')).rejects.toMatchObject({
      name: 'HostKeyRequiredError',
      key: { lookupKey: 'cfg-alias', hostname: 'resolved.internal.example', port: 2222 },
    })
    expect(seenTarget).toBe('custom-alias')
    expect(seenOptions).toEqual({ configPath: '/tmp/custom ssh config', user: 'devuser', port: 2222 })
    expect(scannedConfig).toMatchObject({ hostname: 'resolved.internal.example', port: 2222, hostKeyAlias: 'cfg-alias' })
  })

  it('omits absent configPath/user in preflight options and propagates unsupported option before spawning Master', async () => {
    let seenOptions: SshConfigPreflightOptions | undefined
    let innerStarted = false
    let scanned = false
    const store = new HostKeyStore('/tmp/unused-host-key-store-test-3', async () => {
      scanned = true
      return ''
    })
    const inner: MasterAdapter = {
      startMaster: async () => { innerStarted = true; return { pid: 4242, controlPath: '/tmp/m.sock' } },
      checkMaster: async () => false,
      createChannel: async () => { throw new Error('not_used') },
      stopMaster: async () => undefined,
    }
    const guardedOk = new GuardedMasterAdapter(inner, store, async (_target, options) => {
      seenOptions = options
      return config
    })
    const profile: ConnectionProfileV1 = {
      connectionId: '11111111-1111-4111-8111-111111111111', profileRevision: 1,
      displayName: 'preflight-options', color: '#3b82f6', favorite: false,
      ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: 13080 },
      partitionKey: 'persist:dshc-instance-11111111-1111-4111-8111-111111111111',
      reconnect: { enabled: false, maxAttempts: 0 },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
    await expect(guardedOk.startMaster(profile, 1, 'attempt-opts')).resolves.toEqual({ pid: 4242, controlPath: '/tmp/m.sock' })
    expect(innerStarted).toBe(true)
    expect(seenOptions).toEqual({ port: 22 })

    innerStarted = false
    const guardedReject = new GuardedMasterAdapter(inner, store, async () => {
      throw new Error('ssh_option_unsupported')
    })
    await expect(guardedReject.startMaster(profile, 1, 'attempt-opt-reject')).rejects.toThrow('ssh_option_unsupported')
    expect(innerStarted).toBe(false)
    expect(scanned).toBe(false)
  })

  describe('GuardedMasterAdapter single-hop Agent ProxyJump with pre-trusted HostKeys', () => {
    function proxyProfile(sshOverrides: Record<string, unknown> = {}): ConnectionProfileV1 {
      return {
        connectionId: '22222222-2222-4222-8222-222222222222', profileRevision: 1,
        displayName: 'proxy-jump-test', color: '#3b82f6', favorite: false,
        ssh: {
          target: 'target-alias', port: 22, authMethod: 'agent', configPath: '/tmp/selected-custom-config',
          ...sshOverrides,
        },
        remote: { host: '127.0.0.1', port: 3080 }, local: { host: '127.0.0.1', port: 13080 },
        partitionKey: 'persist:dshc-instance-22222222-2222-4222-8222-222222222222',
        reconnect: { enabled: true, maxAttempts: 5 },
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      }
    }

    async function makeHomeBase(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'dshc-guarded-pj-'))
      directories.add(dir)
      return dir
    }

    it('default constructor without options prepares isolated home, re-preflights bastion, and cleans on stop', async () => {
      const homeBase = await makeHomeBase()
      let scanCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => {
        scanCalls += 1
        return ''
      })
      const preflightCalls: Array<{ target: string; options?: SshConfigPreflightOptions }> = []
      let configExistedAtBastionPreflight = false
      const preflight = async (target: string, options?: SshConfigPreflightOptions): Promise<ResolvedSshConfig> => {
        preflightCalls.push({ target, ...(options !== undefined ? { options } : {}) })
        if (target === 'target-alias') {
          return { ...config, hostname: 'target.internal.test', proxyJump: 'jumpuser@bastion-alias' }
        }
        expect(target).toBe('bastion-alias')
        const isolatedConfig = options?.configPath
        expect(typeof isolatedConfig).toBe('string')
        expect(isolatedConfig).not.toBe('/tmp/selected-custom-config')
        configExistedAtBastionPreflight = existsSync(isolatedConfig as string)
        return { ...config, hostname: 'bastion.internal.test', port: 2222, proxyJump: undefined }
      }

      let receivedHome: string | undefined
      let innerCalls = 0
      let innerArgCount = 0
      const inner: MasterAdapter = {
        startMaster: async (...args: unknown[]) => {
          innerCalls += 1
          innerArgCount = args.length
          receivedHome = args[3] as string
          return { pid: 555, controlPath: '/tmp/m.sock' }
        },
        checkMaster: async () => true,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }

      // Construct WITHOUT 4th options arg (production default construction shape -> default tmpdir base).
      const guarded = new GuardedMasterAdapter(inner, hostKeys, preflight)
      try {
        const result = await guarded.startMaster(proxyProfile(), 1, 'attempt-pj-default')
        expect(result).toEqual({ pid: 555, controlPath: '/tmp/m.sock' })
        expect(innerCalls).toBe(1)
        expect(innerArgCount).toBe(4)
        expect(typeof receivedHome).toBe('string')
        expect(existsSync(receivedHome as string)).toBe(true)
        expect(configExistedAtBastionPreflight).toBe(true)
        expect(scanCalls).toBe(0)
        expect(readdirSyncNames(homeBase)).toEqual([])

        expect(preflightCalls).toHaveLength(2)
        expect(preflightCalls[1]?.target).toBe('bastion-alias')
        expect(preflightCalls[1]?.options).toMatchObject({
          user: 'jumpuser',
          authMethod: 'agent',
          allowProxyJump: false,
        })

        const isolatedBody = await readFile(`${receivedHome as string}/.ssh/config`, 'utf8')
        expect(isolatedBody.startsWith('Host *\n')).toBe(true)
        expect(isolatedBody).toContain('StrictHostKeyChecking yes')
        expect(isolatedBody).toContain('ControlMaster no')
        expect(isolatedBody).toContain('Include "/tmp/selected-custom-config"')
        expect(isolatedBody).toContain(hostKeys.filePath)
        expect((await stat(`${receivedHome as string}/.ssh/config`)).mode & 0o777).toBe(0o600)

        await guarded.stopMaster(proxyProfile(), 1, 'attempt-pj-default')
        expect(existsSync(receivedHome as string)).toBe(false)
      } finally {
        if (receivedHome !== undefined) await rm(receivedHome, { recursive: true, force: true })
      }
    })

    it('proxy host_key_unknown converts to proxy_host_key_unverified with NO direct keyscan and NO HostKeyRequiredError', async () => {
      const homeBase = await makeHomeBase()
      let scanCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => {
        scanCalls += 1
        return `x ssh-ed25519 ${Buffer.from('k').toString('base64')}\n`
      })
      let innerHome: string | undefined
      const inner: MasterAdapter = {
        startMaster: async (...args: unknown[]) => {
          innerHome = args[3] as string
          throw new Error('host_key_unknown')
        },
        checkMaster: async () => false,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }
      const preflight = async (target: string): Promise<ResolvedSshConfig> =>
        target === 'target-alias'
          ? { ...config, proxyJump: 'bastion-alias' }
          : { ...config, hostname: 'bastion.test' }
      const guarded = new GuardedMasterAdapter(inner, hostKeys, preflight, { homeBaseDir: homeBase })

      let caught: unknown
      try {
        await guarded.startMaster(proxyProfile(), 2, 'attempt-pj-unknown')
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(Error)
      expect(caught).not.toBeInstanceOf(HostKeyRequiredError)
      expect((caught as Error).message).toBe('proxy_host_key_unverified')
      expect(scanCalls).toBe(0)
      expect(typeof innerHome).toBe('string')
      expect(existsSync(innerHome as string)).toBe(false)
      expect(readdirSyncNames(homeBase)).toEqual([])
    })

    it('proxy host_key_changed stays host_key_changed and cleans home without keyscan', async () => {
      const homeBase = await makeHomeBase()
      let scanCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => {
        scanCalls += 1
        return ''
      })
      const inner: MasterAdapter = {
        startMaster: async () => { throw new Error('host_key_changed') },
        checkMaster: async () => false,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }
      const guarded = new GuardedMasterAdapter(
        inner,
        hostKeys,
        async (target) => target === 'target-alias' ? { ...config, proxyJump: 'bastion' } : { ...config },
        { homeBaseDir: homeBase },
      )
      await expect(guarded.startMaster(proxyProfile(), 1, 'attempt-pj-changed')).rejects.toThrow('host_key_changed')
      expect(scanCalls).toBe(0)
      expect(readdirSyncNames(homeBase)).toEqual([])
    })

    it('rejects password/private_key auth, multi-hop or invalid ProxyJump before spawning inner Master', async () => {
      const homeBase = await makeHomeBase()
      let innerCalls = 0
      let scanCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => {
        scanCalls += 1
        return ''
      })
      const inner: MasterAdapter = {
        startMaster: async () => { innerCalls += 1; return { pid: 1, controlPath: '/tmp/m.sock' } },
        checkMaster: async () => true,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }

      for (const sshOverrides of [
        { authMethod: 'password' },
        { authMethod: 'private_key', privateKeyPath: '/tmp/id_test' },
      ]) {
        const guarded = new GuardedMasterAdapter(
          inner, hostKeys, async () => ({ ...config, proxyJump: 'bastion' }), { homeBaseDir: homeBase },
        )
        await expect(guarded.startMaster(proxyProfile(sshOverrides), 1, 'attempt-non-agent')).rejects.toThrow(
          'ssh_option_unsupported',
        )
      }
      for (const badJump of ['a.example,b.example', 'ssh://bastion', '-oProxyCommand=x', '[::1]:22']) {
        const guarded = new GuardedMasterAdapter(
          inner, hostKeys, async () => ({ ...config, proxyJump: badJump }), { homeBaseDir: homeBase },
        )
        await expect(guarded.startMaster(proxyProfile(), 1, 'attempt-bad-jump')).rejects.toThrow(
          'ssh_option_unsupported',
        )
      }
      // ProxyJump from implicit default ~/.ssh/config without explicit configPath is not silently used.
      const noConfigGuarded = new GuardedMasterAdapter(
        inner, hostKeys, async () => ({ ...config, proxyJump: 'bastion' }), { homeBaseDir: homeBase },
      )
      await expect(noConfigGuarded.startMaster(
        proxyProfile({ configPath: undefined }), 1, 'attempt-no-config',
      )).rejects.toThrow('ssh_option_unsupported')

      expect(innerCalls).toBe(0)
      expect(scanCalls).toBe(0)
      expect(readdirSyncNames(homeBase)).toEqual([])
    })

    it('rejects bastion nested ProxyJump or illegal bastion hostname in second preflight and cleans HOME', async () => {
      const homeBase = await makeHomeBase()
      let innerCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => '')
      const inner: MasterAdapter = {
        startMaster: async () => { innerCalls += 1; return { pid: 1, controlPath: '/tmp/m.sock' } },
        checkMaster: async () => true,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }

      for (const bastionOverride of [
        { proxyJump: 'nested-bastion' },
        { hostname: '-oBadOption' },
      ]) {
        const guarded = new GuardedMasterAdapter(
          inner,
          hostKeys,
          async (target) => target === 'target-alias'
            ? { ...config, proxyJump: 'bastion' }
            : { ...config, ...bastionOverride },
          { homeBaseDir: homeBase },
        )
        await expect(guarded.startMaster(proxyProfile(), 1, 'attempt-bastion-bad')).rejects.toThrow(
          'ssh_option_unsupported',
        )
      }
      expect(innerCalls).toBe(0)
      expect(readdirSyncNames(homeBase)).toEqual([])
    })

    it('keeps direct-connection fingerprint discovery and 3-arg inner calls unchanged', async () => {
      const homeBase = await makeHomeBase()
      let scanCalls = 0
      const hostKeys = new HostKeyStore(join(homeBase, 'app_known_hosts'), async () => {
        scanCalls += 1
        return `dev.example.com ssh-ed25519 ${keyBase64}\n`
      })
      let innerArgCount = 0
      const inner: MasterAdapter = {
        startMaster: async (...args: unknown[]) => {
          innerArgCount = args.length
          throw new Error('host_key_unknown')
        },
        checkMaster: async () => false,
        createChannel: async () => { throw new Error('not_used') },
        stopMaster: async () => undefined,
      }
      for (const extra of [{}, { proxyJump: 'none' }]) {
        const directConfigResolved: ResolvedSshConfig = { ...config, hostname: 'dev.example.com', ...extra }
        const guarded = new GuardedMasterAdapter(inner, hostKeys, async () => directConfigResolved)
        const directProfile = proxyProfile({ target: 'dev.example.com', port: 2222, configPath: undefined })
        await expect(guarded.startMaster(directProfile, 1, 'attempt-direct')).rejects.toBeInstanceOf(
          HostKeyRequiredError,
        )
        expect(innerArgCount).toBe(3)
      }
      expect(scanCalls).toBe(2)
    })
  })
})

function readdirSyncNames(path: string): string[] {
  return readdirSync(path).filter((name) => name !== 'app_known_hosts')
}

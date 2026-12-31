import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GuardedMasterAdapter, HostKeyStore, parseKeyscan } from '../../src/main/ssh/host-key-store.js'
import type { ResolvedSshConfig } from '../../src/main/ssh/openssh-config.js'
import type { MasterAdapter } from '../../src/main/connection/connection-service.js'
import type { ConnectionProfileV1 } from '../../src/shared/profile.js'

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
      lookupKey: '[dev-key]:2222', keyType: 'ssh-ed25519', keyBase64, fingerprint,
      keyLine: `[dev-key]:2222 ssh-ed25519 ${keyBase64}`,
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
      key: { lookupKey: '[dev-key]:2222' },
    })
  })
})

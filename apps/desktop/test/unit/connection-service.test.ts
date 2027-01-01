import { once } from 'node:events'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer, connect, type Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ConnectionService, type MasterAdapter } from '../../src/main/connection/connection-service.js'
import { ProfileStore } from '../../src/main/store/profile-store.js'
import type { ShellConnectionSnapshot } from '../../src/shared/shell-contract.js'
import type { SupervisorChannel } from '../../src/main/ssh/loopback-listener.js'
import { GuardedMasterAdapter, HostKeyStore } from '../../src/main/ssh/host-key-store.js'
import type { ShellInteractionPrompt } from '../../src/shared/shell-contract.js'

const cleanups = new Set<() => Promise<void>>()

afterEach(async () => {
  const tasks = [...cleanups].map(async (cleanup) => cleanup())
  cleanups.clear()
  await Promise.allSettled(tasks)
})

function fakeDshResponse(path: string): { status: number; headers: Record<string, string>; body: string } {
  if (path === '/pairing/client.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: '/* pairing client fixture */ function startPairing() {}' }
  }
  return {
    status: 401,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'accept-ch': 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version-List',
      'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
    },
    body: '<html><body><dsh-device-pairing></dsh-device-pairing><form id="token-form"></form></body></html>',
  }
}

async function startDshFixture(): Promise<{ server: HttpServer; port: number }> {
  const server = createHttpServer((request, response) => {
    const result = fakeDshResponse(request.url ?? '/')
    response.writeHead(result.status, result.headers)
    response.end(result.body)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fixture_port_missing')
  return { server, port: address.port }
}

function channelTo(port: number): SupervisorChannel {
  const upstream: Socket = connect(port, '127.0.0.1')
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.on('data', (chunk: Buffer) => {
    if (!upstream.write(chunk)) stdin.pause()
  })
  upstream.on('drain', () => stdin.resume())
  upstream.on('data', (chunk: Buffer) => {
    if (!stdout.write(chunk)) upstream.pause()
  })
  stdout.on('drain', () => upstream.resume())
  stdin.on('end', () => upstream.end())
  upstream.on('end', () => stdout.end())
  return {
    stdin, stdout, stderr,
    kill: () => {
      stdin.destroy()
      stdout.destroy()
      stderr.destroy()
      upstream.destroy()
    },
  }
}

function fakeMaster(port: number): MasterAdapter {
  return {
    startMaster: async () => ({ pid: 4242, controlPath: '/tmp/dshc-test/master.sock' }),
    checkMaster: async () => true,
    createChannel: async () => channelTo(port),
    stopMaster: async () => undefined,
  }
}

describe('ConnectionService fixture integration', () => {
  it('reaches ready through the real listener/probe and keeps the port through master loss', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-connection-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const snapshots: ShellConnectionSnapshot[] = []
    const service = new ConnectionService({ store, master: fakeMaster(port), onSnapshot: (snapshot) => snapshots.push(snapshot) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })

    await service.initialize()
    const profile = await store.save({
      displayName: '受控 DSH Fixture',
      ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port },
      reconnect: { enabled: true, maxAttempts: 1 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    const ready = service.list().find((item) => item.profile.connectionId === profile.connectionId)
    expect(ready?.runtime.phase).toBe('ready')
    expect(ready?.runtime.tunnel?.masterPid).toBe(4242)
    expect(ready?.runtime.webContentsId).toBeUndefined()
    expect(snapshots.some((snapshot) => snapshot.runtime.phase === 'ready')).toBe(true)

    await service.disconnect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('disconnected')
    await service.connect(profile.connectionId)
    const attemptId = service.list()[0]?.runtime.attemptId
    if (attemptId === undefined) throw new Error('attempt_missing')
    await service.masterExited(attemptId)
    expect(service.list()[0]?.runtime.phase).toBe('reconnecting')

    const competing = createNetServer()
    competing.listen(profile.local.port, '127.0.0.1')
    const [error] = await once(competing, 'error')
    expect((error as NodeJS.ErrnoException).code).toBe('EADDRINUSE')
    await service.disconnect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('disconnected')
  })

  it('requires explicit host key trust before starting a new master attempt', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-host-key-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const keyBase64 = Buffer.from('fixture-public-key').toString('base64')
    const hostKeys = new HostKeyStore(join(directory, 'known_hosts'), async () => `dev.example.com ssh-ed25519 ${keyBase64}\n`)
    let attempts = 0
    const inner = fakeMaster(port)
    const master = new GuardedMasterAdapter(inner, hostKeys, async () => ({
      hostname: 'dev.example.com', port: 22, hostKeyAlias: 'dev-key',
      hostKeyAlgorithms: ['ssh-ed25519'], identityFiles: [],
    }))
    inner.startMaster = async () => {
      attempts += 1
      if (attempts === 1) throw new Error('host_key_unknown')
      return { pid: 4242, controlPath: '/tmp/dshc-test/master.sock' }
    }
    const prompts: ShellInteractionPrompt[] = []
    const service = new ConnectionService({ store, master, hostKeys, onPrompt: (prompt) => prompts.push(prompt) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '需要主机信任', ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    expect(service.list()[0]?.runtime.phase).toBe('host_key_confirmation')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.fingerprint).toMatch(/^SHA256:/u)
    const startingAttemptId = service.list()[0]?.runtime.attemptId
    if (startingAttemptId === undefined) throw new Error('starting_attempt_missing')
    await service.masterExited(startingAttemptId)
    expect(service.list()[0]?.runtime.phase).toBe('host_key_confirmation')
    const prompt = prompts[0]
    if (prompt === undefined) throw new Error('host_key_prompt_missing')
    await service.respondHostKey(profile.connectionId, prompt.promptId, 'trust')
    expect(service.list()[0]?.runtime.lastError).toBeUndefined()
    expect(service.list()[0]?.runtime.phase).toBe('ready')
    expect(attempts).toBe(2)
    expect(await readFile(join(directory, 'known_hosts'), 'utf8')).toContain('dev-key ssh-ed25519')
  })

  it('preserves a ready connection for metadata edits and batches only opened profiles', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-batch-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const service = new ConnectionService({ store, master: fakeMaster(port) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '收藏与批量控制', ssh: { target: 'fixture.invalid', port: 22, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    const closed = await store.save({ displayName: '保持关闭', ssh: { target: 'closed.invalid' } })
    await service.upsertProfile(profile)
    await service.upsertProfile(closed)
    await service.connect(profile.connectionId)
    const ready = service.list().find((item) => item.profile.connectionId === profile.connectionId)?.runtime
    expect(ready?.phase).toBe('ready')

    const updated = await store.save({
      connectionId: profile.connectionId, displayName: profile.displayName, favorite: true, group: '生产',
      ssh: { ...profile.ssh }, remote: { ...profile.remote }, local: { ...profile.local }, reconnect: { ...profile.reconnect },
    })
    await service.upsertProfile(updated)
    const afterMetadata = service.list().find((item) => item.profile.connectionId === profile.connectionId)
    expect(afterMetadata?.profile.group).toBe('生产')
    expect(afterMetadata?.runtime.generation).toBe(ready?.generation)
    expect(afterMetadata?.runtime.profileRevision).toBe(updated.profileRevision)
    expect(afterMetadata?.runtime.phase).toBe('ready')

    const results = await service.reconnectAll()
    expect(results).toEqual([{ connectionId: profile.connectionId, ok: true }])
    expect(service.list().find((item) => item.profile.connectionId === profile.connectionId)?.runtime.generation)
      .toBeGreaterThan(ready?.generation ?? 0)
    expect(service.list().find((item) => item.profile.connectionId === closed.connectionId)?.runtime.generation).toBe(0)

    await expect(service.reconnectMany([profile.connectionId, 'invalid'])).rejects.toThrow('profile_invalid')
    await expect(service.reconnectMany([profile.connectionId, profile.connectionId, closed.connectionId]))
      .resolves.toEqual([
        { connectionId: profile.connectionId, ok: true },
        { connectionId: closed.connectionId, ok: false, errorCode: 'connection_not_open' },
      ])
    expect(service.list().find((item) => item.profile.connectionId === closed.connectionId)?.runtime.generation).toBe(0)

    await expect(service.disconnectMany([profile.connectionId, profile.connectionId]))
      .resolves.toEqual([{ connectionId: profile.connectionId, ok: true }])
    expect(service.list().find((item) => item.profile.connectionId === profile.connectionId)?.runtime.phase).toBe('disconnected')
    await expect(service.disconnectMany([profile.connectionId, closed.connectionId, 'invalid']))
      .rejects.toThrow('profile_invalid')
  })

  it('routes an attempt-bound auth prompt without storing the secret in snapshots', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-auth-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    const prompts: ShellInteractionPrompt[] = []
    let service: ConnectionService
    let connectionId = ''
    master.startMaster = async (_profile, _generation, attemptId) => {
      await service.requestAuthPrompt({ promptId: 'auth-1', connectionId, attemptId, prompt: 'Password for test-only account:' })
      await service.respondAuthPrompt('auth-1', { kind: 'secret', value: 'dummy-secret-not-real' })
      return { pid: 4242, controlPath: '/tmp/dshc-test/master.sock' }
    }
    service = new ConnectionService({ store, master, onPrompt: (prompt) => prompts.push(prompt) })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '密码认证', ssh: { target: 'dev.example.com', port: 22, authMethod: 'password' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    connectionId = profile.connectionId
    await service.upsertProfile(profile)
    await service.connect(profile.connectionId)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.kind).toBe('auth_secret')
    expect(prompts[0]?.detail).toContain('test-only account')
    expect(service.list()[0]?.runtime.phase).toBe('ready')
    expect(JSON.stringify(service.list())).not.toContain('dummy-secret-not-real')
    await expect(service.respondAuthPrompt('auth-1', { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    await expect(service.requestAuthPrompt({ promptId: 'stale-auth', connectionId, attemptId: 'stale-attempt', prompt: 'late' })).rejects.toThrow('stale_event_ignored')
  })

  it('invalidates every unresolved auth prompt after a failed attempt', async () => {
    const { server, port } = await startDshFixture()
    const directory = await mkdtemp(join(tmpdir(), 'dshc-stale-auth-service-'))
    const store = new ProfileStore(join(directory, 'profiles.json'))
    const master = fakeMaster(port)
    let service: ConnectionService
    let connectionId = ''
    let attempt = 0
    master.startMaster = async (_profile, _generation, attemptId) => {
      attempt += 1
      await service.requestAuthPrompt({
        promptId: `stale-auth-${attempt}`, connectionId, attemptId, prompt: 'Password for test-only account:',
      })
      throw new Error('tunnel_start_failed')
    }
    service = new ConnectionService({ store, master })
    cleanups.add(async () => service.shutdown())
    cleanups.add(async () => {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    })
    await service.initialize()
    const profile = await store.save({
      displayName: '失败认证清理', ssh: { target: 'dev.example.com', port: 22, authMethod: 'password' },
      remote: { host: '127.0.0.1', port }, reconnect: { enabled: false, maxAttempts: 0 },
    })
    connectionId = profile.connectionId
    await service.upsertProfile(profile)
    for (let index = 1; index <= 20; index += 1) {
      await service.connect(profile.connectionId)
      expect(service.list()[0]?.runtime.phase).toBe('error')
      await expect(service.respondAuthPrompt(`stale-auth-${index}`, { kind: 'cancel' })).rejects.toThrow('prompt_not_found')
    }
  })
})

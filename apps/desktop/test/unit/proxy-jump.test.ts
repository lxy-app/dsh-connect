import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createSafeConnectionError,
  isAutoRetryableError,
  isSafeErrorCode,
  parseProxyJump,
  parseRuntimeConnection,
  parseSafeConnectionError,
} from '../../src/shared/connection.js'
import {
  buildProxyJumpHomeConfig,
  createProxyJumpHomeDir,
  prepareProxyJumpHome,
  proxyJumpHomeConfigPath,
  removeProxyJumpHome,
} from '../../src/main/ssh/proxy-jump.js'
import {
  createInitialConnectionState,
  reduceConnection,
} from '../../src/main/connection/connection-machine.js'


const temporaryDirs = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...temporaryDirs].map(async (dir) => rm(dir, { recursive: true, force: true })))
  temporaryDirs.clear()
})

async function tempBase(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-pj-unit-'))
  temporaryDirs.add(dir)
  return dir
}

describe('parseProxyJump single-hop [user@]host[:port] parser', () => {
  it('accepts valid single-hop host, user@host and user@host:port forms', () => {
    expect(parseProxyJump('bastion')).toEqual({ host: 'bastion' })
    expect(parseProxyJump('bastion.example.com')).toEqual({ host: 'bastion.example.com' })
    expect(parseProxyJump('alice@bastion.example.com')).toEqual({ user: 'alice', host: 'bastion.example.com' })
    expect(parseProxyJump('alice@bastion.example.com:2222')).toEqual({
      user: 'alice', host: 'bastion.example.com', port: 2222,
    })
    expect(parseProxyJump('bastion_1.local:22')).toEqual({ host: 'bastion_1.local', port: 22 })
  })

  it('rejects multi-hop, URI, IPv6/brackets, wildcard, bad ports, metacharacters and none', () => {
    const bad: string[] = [
      '', 'none', 'NONE', ' bastion', 'bastion ',
      'a.example.com,b.example.com', 'u@a:22,v@b:22', 'a,,b',
      'ssh://alice@bastion', 'ssh://bastion', 'https://bastion', 'host/path',
      'alice@', '@bastion', 'u1@u2@bastion', '-l@bastion', 'dom\\user@bastion', 'user name@bastion',
      'bastion:0', 'bastion:-1', 'bastion:65536', 'bastion:abc', 'bastion:22:33', 'bastion:',
      '::1', '::1:22', '[::1]:2222', '[::1]',
      '*.bastion.example', 'bastion?.example', 'host;id', 'host$(x)', 'host`x`', 'host|x', 'host"x',
      'bastion\nProxyCommand=x',
    ]
    for (const value of bad) {
      expect(parseProxyJump(value), `expected rejection for ${value}`).toBeNull()
    }
  })
})

describe('ProxyJump isolated HOME config and lifecycle helpers', () => {
  it('writes hardened Host * lines BEFORE Include so first-obtained-wins locks jump defaults', () => {
    const configPath = '/Users/test/.ssh/my custom_config'
    const text = buildProxyJumpHomeConfig({
      configPath,
      systemKnownHostsPath: '/Users/test/.ssh/known_hosts',
      appKnownHostsPath: '/Users/test/Library/Application Support/DSH/known_hosts',
    })
    expect(text.startsWith('Host *\n')).toBe(true)
    const firstBlock = text.split('\n\n')[0]!
    const includeLine = `Include "${configPath}"`
    expect(text).toContain(includeLine)
    expect(firstBlock).not.toContain('Include')
    expect(text.indexOf('Host *')).toBeLessThan(text.indexOf(includeLine))
    // Include must come after all hardened Host * directives, with no intervening Host stanza.
    const hostLineMatches = text.slice(0, text.indexOf(includeLine)).match(/^Host /gmu) ?? []
    expect(hostLineMatches).toHaveLength(1)

    for (const required of [
      'StrictHostKeyChecking yes',
      'UpdateHostKeys no',
      'ControlMaster no',
      'ControlPersist no',
      'ForwardAgent no',
      'ForwardX11 no',
      'PermitLocalCommand no',
      'RemoteCommand none',
      'KnownHostsCommand none',
      'BatchMode yes',
      'NumberOfPasswordPrompts 0',
      'UserKnownHostsFile "/Users/test/.ssh/known_hosts" "/Users/test/Library/Application Support/DSH/known_hosts"',
    ]) {
      expect(firstBlock).toContain(`    ${required}\n`)
    }
    // ProxyJump must NEVER be set inside Host * (would recurse onto the bastion itself).
    expect(firstBlock).not.toContain('ProxyJump')

    // Omitting configPath writes only the hardened Host * stanza (no Include).
    const noInclude = buildProxyJumpHomeConfig({
      systemKnownHostsPath: '/tmp/sys_kh',
      appKnownHostsPath: '/tmp/app_kh',
    })
    expect(noInclude).not.toContain('Include')

    // Invalid or relative paths are rejected and never interpolated.
    expect(() => buildProxyJumpHomeConfig({ configPath: 'relative.conf', systemKnownHostsPath: '/tmp/kh' }))
      .toThrow('config_path_invalid')
    expect(() => buildProxyJumpHomeConfig({ systemKnownHostsPath: 'relative_kh' }))
      .toThrow('system_known_hosts_path_invalid')
  })

  it('creates 0700 HOME/.ssh and 0600 config atomically, cleans owned homes, and never deletes unowned dirs', async () => {
    const base = await tempBase()
    const home = await createProxyJumpHomeDir(base)
    expect(existsSync(home)).toBe(true)
    const configFile = await prepareProxyJumpHome({
      homePath: home,
      configPath: '/tmp/user_selected_ssh_config',
      systemKnownHostsPath: '/tmp/system_known_hosts_fixture',
      appKnownHostsPath: join(base, 'app_known_hosts'),
    })
    expect(configFile).toBe(proxyJumpHomeConfigPath(home))
    expect((await stat(home)).mode & 0o777).toBe(0o700)
    expect((await stat(join(home, '.ssh'))).mode & 0o777).toBe(0o700)
    expect((await stat(configFile)).mode & 0o777).toBe(0o600)
    const body = await readFile(configFile, 'utf8')
    expect(body).toContain('Include "/tmp/user_selected_ssh_config"')
    expect(body).toContain(`"${join(base, 'app_known_hosts')}"`)

    // Re-preparing the same home keeps 0600 (atomic temp+rename replaces rather than truncating wide file).
    await writeFile(configFile, 'tampered\n', { mode: 0o644 })
    await chmodForTest(configFile)
    await prepareProxyJumpHome({
      homePath: home,
      configPath: '/tmp/user_selected_ssh_config',
      systemKnownHostsPath: '/tmp/system_known_hosts_fixture',
      appKnownHostsPath: join(base, 'app_known_hosts'),
    })
    expect((await stat(configFile)).mode & 0o777).toBe(0o600)
    expect(await readFile(configFile, 'utf8')).not.toContain('tampered')

    await removeProxyJumpHome(home)
    expect(existsSync(home)).toBe(false)
    await expect(removeProxyJumpHome(home)).resolves.toBeUndefined()

    // Unregistered / arbitrary paths are NEVER removed by removeProxyJumpHome.
    const protectedDir = join(base, 'not-a-managed-home')
    await writeFile(join(base, 'marker'), 'keep')
    await prepareUnownedDir(protectedDir)
    await removeProxyJumpHome(protectedDir)
    expect(existsSync(protectedDir)).toBe(true)
    await removeProxyJumpHome(base)
    expect(existsSync(base)).toBe(true)
  })

  it('refuses symlinked HOME or .ssh directories instead of writing into another directory', async () => {
    const base = await tempBase()
    const victim = join(base, 'victim')
    await prepareUnownedDir(victim)
    const linkHome = await createProxyJumpHomeDir(base)
    await rm(linkHome, { recursive: true, force: true })
    await symlink(victim, linkHome)

    await expect(prepareProxyJumpHome({
      homePath: linkHome,
      systemKnownHostsPath: '/tmp/sys_kh',
    })).rejects.toThrow('proxy_jump_home_invalid')
    expect(existsSync(join(victim, '.ssh'))).toBe(false)

    const linkSshHome = await createProxyJumpHomeDir(base)
    await symlink(victim, join(linkSshHome, '.ssh'))
    await expect(prepareProxyJumpHome({
      homePath: linkSshHome,
      systemKnownHostsPath: '/tmp/sys_kh',
    })).rejects.toThrow('proxy_jump_ssh_dir_invalid')
    expect(existsSync(join(victim, 'config'))).toBe(false)
  })
})

describe('proxy_host_key_unverified stable error and state-machine behavior', () => {
  it('is a stable non-auto-retryable SafeErrorCode with the exact fixed Chinese message', () => {
    expect(isSafeErrorCode('proxy_host_key_unverified')).toBe(true)
    expect(isAutoRetryableError('proxy_host_key_unverified')).toBe(false)
    const err = createSafeConnectionError('proxy_host_key_unverified')
    expect(err).toMatchObject({
      code: 'proxy_host_key_unverified',
      message: '跳板或目标主机密钥未预先信任，已阻止连接',
      retryable: false,
    })
    expect(parseSafeConnectionError(err)).toEqual(err)
  })

  it('enters terminal non-retryable error on ssh_connect_failed instead of host_key_confirmation or retry', () => {
    const localOrigin = 'http://127.0.0.1:43155'
    let state = createInitialConnectionState({
      connectionId: '123e4567-e89b-42d3-a456-426614174000',
      profileRevision: 1,
      localOrigin,
    })
    const reduce = (event: Parameters<typeof reduceConnection>[1]): string[] => {
      const result = reduceConnection(state, event)
      state = result.state
      expect(() => parseRuntimeConnection(state)).not.toThrow()
      return result.effects.map((effect) => effect.type)
    }
    reduce({
      type: 'connect', connectionId: state.connectionId, attemptId: 'attempt-pj', profileRevision: 1, localOrigin,
    })
    reduce({ type: 'validation_succeeded', connectionId: state.connectionId, generation: state.generation, profileRevision: 1 })
    reduce({
      type: 'listener_bound', connectionId: state.connectionId, generation: state.generation,
      profileRevision: 1, localOrigin, owner: 'electron-main',
    })
    expect(state.phase).toBe('ssh_connecting')

    const effectTypes = reduce({
      type: 'ssh_connect_failed', connectionId: state.connectionId, generation: state.generation,
      profileRevision: 1, error: createSafeConnectionError('proxy_host_key_unverified'),
    })
    expect(state.phase).toBe('error')
    expect(state.desiredState).toBe('disconnected')
    expect(state.retryCount).toBe(0)
    expect(state.lastError).toMatchObject({
      code: 'proxy_host_key_unverified',
      message: '跳板或目标主机密钥未预先信任，已阻止连接',
      retryable: false,
    })
    expect(state.nextRetryAt).toBeUndefined()
    expect(effectTypes).not.toContain('host_key_prompt')
    expect(effectTypes).not.toContain('schedule_reconnect')
  })
})

async function chmodForTest(path: string): Promise<void> {
  await chmod(path, 0o644)
}

async function prepareUnownedDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
}

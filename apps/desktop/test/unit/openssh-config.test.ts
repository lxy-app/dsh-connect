import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { checkSshOptionSupport } from '../../src/shared/connection.js'
import {
  MAX_SSH_CONFIG_OUTPUT_BYTES,
  buildSshConfigArgs,
  parseSshConfig,
  preflightSshConfig,
  runSshConfigProcess,
  type SshConfigPreflightOptions,
} from '../../src/main/ssh/openssh-config.js'

const directConfig = `
hostname dev.example.com
user developer
port 2222
hostkeyalias dev-key
hostkeyalgorithms ssh-ed25519,ecdsa-sha2-nistp256
identityfile ~/.ssh/id_ed25519
proxycommand none
`

const temporaryDirs = new Set<string>()

afterEach(async () => {
  await Promise.allSettled([...temporaryDirs].map(async (dir) => rm(dir, { recursive: true, force: true })))
  temporaryDirs.clear()
})

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitForCondition(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (condition()) return
    if (Date.now() >= deadline) throw new Error('condition_timeout')
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
  }
}

describe('OpenSSH config preflight', () => {
  it('resolves host key lookup inputs without changing user config', async () => {
    const config = parseSshConfig(directConfig)
    expect(config).toMatchObject({
      hostname: 'dev.example.com', port: 2222, user: 'developer', hostKeyAlias: 'dev-key',
      hostKeyAlgorithms: ['ssh-ed25519', 'ecdsa-sha2-nistp256'], identityFiles: ['~/.ssh/id_ed25519'],
    })
    await expect(preflightSshConfig('alias', async () => directConfig)).resolves.toMatchObject({ hostname: 'dev.example.com' })
  })

  it.each([
    'proxyjump bastion1.example.com,bastion2.example.com',
    'proxyjump user@a.example.com:22,b.example.com',
    'proxyjump ssh://bastion.example.com',
    'proxyjump [::1]:2222',
    'proxycommand nc %h %p',
    'proxycommand none\nproxyjump bastion,bastion2',
    'remotecommand tmux new-session',
    'knownhostscommand /usr/bin/printf %H',
    'knownhostscommand /usr/local/bin/fetch-host-key',
  ])('rejects unsupported or multi-hop jump option: %s', (option) => {
    expect(() => parseSshConfig(`hostname dev.example.com\n${option}\n`)).toThrow('ssh_option_unsupported')
  })

  it('parses approved single-hop ProxyJump into ResolvedSshConfig and keeps checkSshOptionSupport opt-in', async () => {
    const simple = parseSshConfig('hostname target.internal\nproxyjump bastion.example.com\n')
    expect(simple.proxyJump).toBe('bastion.example.com')
    const withUserPort = parseSshConfig('hostname target.internal\nproxyjump jumpuser@bastion.example.com:2222\n')
    expect(withUserPort.proxyJump).toBe('jumpuser@bastion.example.com:2222')
    expect(parseSshConfig('hostname target.internal\nproxyjump none\n').proxyJump).toBeUndefined()

    // Default checkSshOptionSupport stays closed unless allowProxyJump is explicitly opted in.
    expect(checkSshOptionSupport({ proxyjump: 'bastion.example.com' })?.code).toBe('ssh_option_unsupported')
    expect(checkSshOptionSupport({ proxyjump: 'bastion.example.com' }, { allowProxyJump: true })).toBeNull()
    expect(checkSshOptionSupport({ proxyjump: 'a.example,b.example' }, { allowProxyJump: true })?.code)
      .toBe('ssh_option_unsupported')
    expect(checkSshOptionSupport({ proxyjump: 'bastion', proxycommand: 'nc %h %p' }, { allowProxyJump: true })?.code)
      .toBe('ssh_option_unsupported')
  })

  it('shares one production option-support check for none/case variants and neutralized LocalCommand', () => {
    expect(checkSshOptionSupport({ knownhostscommand: ' /usr/bin/echo key ' })?.code).toBe('ssh_option_unsupported')
    expect(checkSshOptionSupport({
      proxyjump: 'None',
      proxycommand: 'NONE',
      remotecommand: ' none ',
      knownhostscommand: 'NONE',
      localcommand: '/usr/bin/printf hi',
    })).toBeNull()
    expect(checkSshOptionSupport({ proxyjump: '' })).toBeNull()
    expect(checkSshOptionSupport({ ProxyJump: 'bastion.example.com' })?.code).toBe('ssh_option_unsupported')

    // none variants and LocalCommand (disabled by Master/slave PermitLocalCommand=no) do not block parsing.
    expect(() =>
      parseSshConfig([
        'hostname dev.example.com',
        'proxyjump none',
        'proxycommand NONE',
        'remotecommand none',
        'knownhostscommand NONE',
        'localcommand /usr/bin/printf hi',
      ].join('\n')),
    ).not.toThrow()
  })

  it('rejects a missing hostname or invalid port', () => {
    expect(() => parseSshConfig('port 22\n')).toThrow('profile_invalid')
    expect(() => parseSshConfig('hostname dev.example.com\nport 0\n')).toThrow('profile_invalid')
  })

  it('builds ssh -G args with independent -F/-l/-p argv entries and strict input validation', () => {
    expect(buildSshConfigArgs('dev-alias')).toEqual(['-G', 'dev-alias'])
    expect(
      buildSshConfigArgs('dev-alias', { configPath: '/tmp/custom dir/ssh_config', user: 'dev_user', port: 2222 }),
    ).toEqual(['-G', '-F', '/tmp/custom dir/ssh_config', '-l', 'dev_user', '-p', '2222', 'dev-alias'])
    expect(buildSshConfigArgs('dev-alias', { configPath: '/tmp/ssh_config' })).toEqual([
      '-G', '-F', '/tmp/ssh_config', 'dev-alias',
    ])
    expect(buildSshConfigArgs('dev-alias', { user: 'alice' })).toEqual(['-G', '-l', 'alice', 'dev-alias'])
    expect(buildSshConfigArgs('dev-alias', { port: 22 })).toEqual(['-G', '-p', '22', 'dev-alias'])
    expect(buildSshConfigArgs('dev-alias', { authMethod: 'agent', allowProxyJump: true })).toEqual([
      '-G', 'dev-alias',
    ])

    const badCases: Array<readonly [string, SshConfigPreflightOptions?]> = [
      ['-oProxyCommand=x'],
      ['user@host'],
      ['host name'],
      ['host;id'],
      ['ok-alias', { configPath: 'relative.conf' }],
      ['ok-alias', { configPath: '/tmp/bad\0path' }],
      ['ok-alias', { user: 'bad;user' }],
      ['ok-alias', { user: '-lroot' }],
      ['ok-alias', { port: 0 }],
      ['ok-alias', { port: 65_536 }],
      ['ok-alias', { port: 1.5 }],
      ['ok-alias', { authMethod: 'key' as never }],
      ['ok-alias', { allowProxyJump: 'yes' as never }],
    ]
    for (const [target, opts] of badCases) {
      expect(() => buildSshConfigArgs(target, opts)).toThrow('profile_invalid')
    }
  })

  it('preflightSshConfig forwards configPath/user/port options to the runner and validates before invoking it', async () => {
    let seenTarget: string | undefined
    let seenOptions: unknown
    const resolved = await preflightSshConfig(
      'custom-alias',
      { configPath: '/tmp/selected config', user: 'alice', port: 2202 },
      async (target, options) => {
        seenTarget = target
        seenOptions = options
        return directConfig
      },
    )
    expect(resolved.hostname).toBe('dev.example.com')
    expect(seenTarget).toBe('custom-alias')
    expect(seenOptions).toEqual({ configPath: '/tmp/selected config', user: 'alice', port: 2202 })

    let runnerCalled = false
    const spyRunner = async (): Promise<string> => {
      runnerCalled = true
      return directConfig
    }
    await expect(preflightSshConfig('-F', spyRunner)).rejects.toThrow('profile_invalid')
    await expect(preflightSshConfig('ok-alias', { configPath: '../bad' }, spyRunner)).rejects.toThrow('profile_invalid')
    expect(runnerCalled).toBe(false)
  })

  it('enforces agent-only single-hop ProxyJump policy in preflightSshConfig', async () => {
    const jumpOutput = `${directConfig.replace('proxycommand none\n', '')}proxyjump bastion.example.com\n`
    // Default (import preview default authMethod is agent) and explicit agent allow single-hop.
    await expect(
      preflightSshConfig('jump-alias', { configPath: '/tmp/custom_ssh_config', port: 22 }, async () => jumpOutput),
    ).resolves.toMatchObject({ proxyJump: 'bastion.example.com' })
    await expect(
      preflightSshConfig('jump-alias', { authMethod: 'agent' }, async () => jumpOutput),
    ).resolves.toMatchObject({ proxyJump: 'bastion.example.com' })

    // Password and private_key continue to fail closed with ssh_option_unsupported.
    for (const authMethod of ['password', 'private_key'] as const) {
      await expect(
        preflightSshConfig('jump-alias', { authMethod, configPath: '/tmp/custom_ssh_config' }, async () => jumpOutput),
      ).rejects.toThrow('ssh_option_unsupported')
    }
    // Explicit allowProxyJump:false (bastion preflight) rejects even a single hop on the bastion.
    await expect(
      preflightSshConfig('bastion', { authMethod: 'agent', allowProxyJump: false }, async () => jumpOutput),
    ).rejects.toThrow('ssh_option_unsupported')

    // ProxyJump never excuses ProxyCommand / RemoteCommand / KnownHostsCommand.
    await expect(
      preflightSshConfig('khc-alias', { configPath: '/tmp/custom_ssh_config' }, async () =>
        'hostname dev.example.com\nproxyjump bastion.example.com\nknownhostscommand /tmp/get-keys\n',
      ),
    ).rejects.toThrow('ssh_option_unsupported')
    await expect(
      preflightSshConfig('pc-alias', { configPath: '/tmp/custom_ssh_config' }, async () =>
        'hostname dev.example.com\nproxycommand nc %h %p\n',
      ),
    ).rejects.toThrow('ssh_option_unsupported')
  })

  it('runSshConfigProcess resolves stdout on exit 0 and fails closed with redacted errors on non-zero exit', async () => {
    const okOut = await runSshConfigProcess(
      ['-e', 'process.stdout.write("hostname dev.example.com\\nport 2201\\n")'],
      { commandPath: process.execPath, timeoutMs: 5_000 },
    )
    expect(parseSshConfig(okOut)).toMatchObject({ hostname: 'dev.example.com', port: 2201 })

    const secret = 'super_secret_stderr_token_value'
    let caught: unknown
    try {
      await runSshConfigProcess(
        ['-e', `process.stderr.write(${JSON.stringify(secret)}); process.exit(9)`],
        { commandPath: process.execPath, timeoutMs: 5_000 },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('profile_invalid')
    expect(JSON.stringify(caught)).not.toContain(secret)
    expect(JSON.stringify((caught as { cause?: unknown }).cause ?? null)).not.toContain(secret)
    expect(String((caught as Error).stack ?? '')).not.toContain(secret)
  })

  it('runSshConfigProcess kills and reaps on timeout with ssh_timeout instead of profile_invalid', async () => {
    let childPid = 0
    const startedAt = Date.now()
    await expect(
      runSshConfigProcess(['-e', 'setInterval(() => {}, 1000)'], {
        commandPath: process.execPath,
        timeoutMs: 200,
        onSpawn: (pid) => {
          childPid = pid
        },
      }),
    ).rejects.toThrow('ssh_timeout')
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(childPid).toBeGreaterThan(0)
    await waitForCondition(() => !pidAlive(childPid))
  })

  it('runSshConfigProcess timeout kills grandchildren in the child process group', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dshc-sshcfg-timeout-'))
    temporaryDirs.add(dir)
    const pidFile = join(dir, 'grandchild.pid')
    const script = [
      'const { spawn } = require("node:child_process")',
      'const fs = require("node:fs")',
      'const g = spawn("sleep", ["30"], { stdio: "ignore" })',
      'fs.writeFileSync(process.argv[1], String(g.pid))',
      'setInterval(() => {}, 1000)',
    ].join('; ')

    await expect(
      runSshConfigProcess(['-e', script, pidFile], {
        commandPath: process.execPath,
        timeoutMs: 600,
      }),
    ).rejects.toThrow('ssh_timeout')

    const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim())
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true)
    await waitForCondition(() => !pidAlive(grandchildPid))
  })

  it('runSshConfigProcess fails closed on stdout overflow instead of parsing truncated output', async () => {
    // Valid-looking prefix followed by overflow + long sleep: must reject quickly, never resolve prefix.
    const prefix = 'hostname should-not-be-trusted.example\\n'
    const startedAt = Date.now()
    await expect(
      runSshConfigProcess(
        ['-e', `process.stdout.write(${JSON.stringify(prefix)} + "x".repeat(8192)); setInterval(() => {}, 1000)`],
        { commandPath: process.execPath, maxStdoutBytes: 128, timeoutMs: 10_000 },
      ),
    ).rejects.toThrow('profile_invalid')
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(MAX_SSH_CONFIG_OUTPUT_BYTES).toBe(1024 * 1024)
  })

  it('runSshConfigProcess rejects spawn failures without hanging on its timer', async () => {
    await expect(
      runSshConfigProcess(['-G', 'example.invalid'], {
        commandPath: '/nonexistent-dshc-ssh-binary-dir/ssh',
        timeoutMs: 10_000,
      }),
    ).rejects.toBeInstanceOf(Error)
  })
})

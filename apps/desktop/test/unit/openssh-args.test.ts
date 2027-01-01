import { describe, expect, it } from 'vitest'
import {
  buildChannelArgs,
  buildKeyscanArgs,
  buildMasterArgs,
  buildMasterCheckArgs,
  buildOpenSshEnvironment,
  MAX_CONTROL_PATH_BYTES,
  quoteSshConfigValue,
  validateControlPath,
  type OpenSshChannelOptions,
} from '../../src/main/ssh/openssh-args.js'

const options: OpenSshChannelOptions = {
  target: 'dev.example.com',
  user: 'developer',
  port: 2222,
  privateKeyPath: '/Users/test/.ssh/id_ed25519',
  controlPath: '/tmp/dshc-test/master.sock',
  systemKnownHostsPath: '/Users/test/.ssh/known_hosts',
  appKnownHostsPath: '/Users/test/Library/Application Support/DSH/known_hosts',
  remoteHost: '127.0.0.1',
  remotePort: 3080,
}

describe('OpenSSH argv contracts', () => {
  it('builds a non-interactive master with isolated forwarding and host keys', () => {
    const args = buildMasterArgs(options, 'batch')
    expect(args.slice(0, 5)).toEqual(['-M', '-N', '-T', '-a', '-x'])
    expect(args).toContain('ControlMaster=yes')
    expect(args).toContain('ControlPersist=no')
    expect(args).toContain('ClearAllForwardings=yes')
    expect(args).toContain('StrictHostKeyChecking=yes')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('NumberOfPasswordPrompts=0')
    expect(args).toContain('UpdateHostKeys=no')
    expect(args).toContain('ForwardAgent=no')
    expect(args).toContain('RemoteCommand=none')
    expect(args).toContain('ServerAliveInterval=15')
    expect(args.at(-1)).toBe(options.target)
    expect(args).not.toContain('-L')
    expect(args.join(' ')).toContain('UserKnownHostsFile="/Users/test/.ssh/known_hosts" "/Users/test/Library/Application Support/DSH/known_hosts"')
  })

  it('keeps channel authentication batch-only and uses -W rather than -L', () => {
    const args = buildChannelArgs(options)
    expect(args).toContain('ControlMaster=no')
    expect(args).toContain('BatchMode=yes')
    expect(args).toContain('ConnectTimeout=5')
    expect(args).toContain('NumberOfPasswordPrompts=0')
    expect(args.slice(-3)).toEqual(['-W', '127.0.0.1:3080', options.target])
    expect(args).not.toContain('-L')
  })

  it('supports interactive master auth only when explicitly requested', () => {
    const args = buildMasterArgs(options, 'interactive')
    expect(args).toContain('BatchMode=no')
    expect(args).toContain('NumberOfPasswordPrompts=1')
    expect(args).not.toContain('BatchMode=yes')
  })

  it('builds a bounded master check and keyscan command', () => {
    expect(buildMasterCheckArgs(options).slice(-3)).toEqual(['-O', 'check', options.target])
    expect(buildKeyscanArgs('dev.example.com', 2222)).toEqual(['-T', '5', '-p', '2222', 'dev.example.com'])
  })

  it('rejects option injection and overlong control paths', () => {
    expect(() => buildMasterArgs({ ...options, target: '-oProxyCommand=bad' }, 'batch')).toThrow('ssh_target_invalid')
    expect(() => buildChannelArgs({ ...options, privateKeyPath: '-bad' })).toThrow('private_key_path_invalid')
    expect(() => validateControlPath(`/tmp/${'x'.repeat(MAX_CONTROL_PATH_BYTES)}`)).toThrow('control_path_too_long')
  })

  it('passes configPath as an adjacent -F pair on Master, channel and check without masking ProxyJump', () => {
    const configPath = '/tmp/dshc custom configs/ssh_config'
    const withConfig = { ...options, configPath }
    const masters = [buildMasterArgs(withConfig, 'batch'), buildMasterArgs(withConfig, 'interactive')]
    const channels = [buildChannelArgs(withConfig)]
    const checks = [buildMasterCheckArgs(withConfig)]
    for (const args of [...masters, ...channels, ...checks]) {
      const fIndex = args.indexOf('-F')
      expect(fIndex).toBeGreaterThan(0)
      expect(args[fIndex + 1]).toBe(configPath)
      expect(args.filter((a) => a === '-F')).toHaveLength(1)
      expect(args.at(-1)).toBe(options.target)
    }
    for (const args of [...masters, ...channels]) {
      expect(args).toContain('KnownHostsCommand=none')
      expect(args.some((a) => a.startsWith('ProxyJump=') || a.startsWith('ProxyCommand='))).toBe(false)
    }

    for (const args of [
      buildMasterArgs(options, 'batch'),
      buildChannelArgs(options),
      buildMasterCheckArgs(options),
    ]) {
      expect(args).not.toContain('-F')
      expect(args).not.toContain('configPath')
    }
  })

  it('rejects invalid configPath on Master/channel/check and leading-dash hostnames on keyscan', () => {
    const badPaths = [
      '',
      'relative.conf',
      '../config',
      '-F',
      ' /tmp/config',
      '/tmp/config ',
      '/tmp/config\0bad',
      '/tmp/config\nbad',
      `/${'秘'.repeat(342)}`,
    ]
    for (const configPath of badPaths) {
      expect(() => buildMasterArgs({ ...options, configPath }, 'batch')).toThrow('ssh_config_path_invalid')
      expect(() => buildChannelArgs({ ...options, configPath })).toThrow('ssh_config_path_invalid')
      expect(() => buildMasterCheckArgs({ ...options, configPath })).toThrow('ssh_config_path_invalid')
    }

    for (const hostname of ['-oProxyCommand=x', '-T', '-p', '--help', '', 'bad\nhost', 'host\u0000name']) {
      expect(() => buildKeyscanArgs(hostname, 22)).toThrow('ssh_hostname_invalid')
    }
    expect(buildKeyscanArgs('dev.example.com', 2222)).toEqual(['-T', '5', '-p', '2222', 'dev.example.com'])
    expect(buildKeyscanArgs('::1', 22)).toEqual(['-T', '5', '-p', '22', '::1'])
  })

  it('quotes config paths without executing shell syntax', () => {
    expect(quoteSshConfigValue('/tmp/a b/$(touch nope)/"x"')).toBe('"/tmp/a b/$(touch nope)/\\"x\\""')
  })
})

describe('OpenSSH environment', () => {
  it('uses a whitelist and only adds askpass for an interactive master', () => {
    const source = {
      HOME: '/Users/test',
      PATH: '/ malicious',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      DEEPSEEK_API_KEY: 'must-not-leak',
      DSH_TOKEN: 'must-not-leak',
      SSH_ASKPASS: '/old/helper',
      SSH_ASKPASS_REQUIRE: 'force',
    }
    const slave = buildOpenSshEnvironment(source)
    expect(slave).toMatchObject({
      HOME: '/Users/test',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    })
    expect(slave.DEEPSEEK_API_KEY).toBeUndefined()
    expect(slave.DSH_TOKEN).toBeUndefined()
    expect(slave.SSH_ASKPASS).toBeUndefined()
    expect(slave.SSH_ASKPASS_REQUIRE).toBeUndefined()

    const master = buildOpenSshEnvironment(source, { helperPath: '/app/askpass' })
    expect(master.SSH_ASKPASS).toBe('/app/askpass')
    expect(master.SSH_ASKPASS_REQUIRE).toBe('force')
    expect(master.DEEPSEEK_API_KEY).toBeUndefined()
  })
})

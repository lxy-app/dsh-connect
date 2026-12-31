import { describe, expect, it } from 'vitest'
import { parseSshConfig, preflightSshConfig } from '../../src/main/ssh/openssh-config.js'

const directConfig = `
hostname dev.example.com
user developer
port 2222
hostkeyalias dev-key
hostkeyalgorithms ssh-ed25519,ecdsa-sha2-nistp256
identityfile ~/.ssh/id_ed25519
proxycommand none
`

describe('OpenSSH config preflight', () => {
  it('resolves host key lookup inputs without changing user config', async () => {
    const config = parseSshConfig(directConfig)
    expect(config).toMatchObject({
      hostname: 'dev.example.com', port: 2222, user: 'developer', hostKeyAlias: 'dev-key',
      hostKeyAlgorithms: ['ssh-ed25519', 'ecdsa-sha2-nistp256'], identityFiles: ['~/.ssh/id_ed25519'],
    })
    await expect(preflightSshConfig('alias', async () => directConfig)).resolves.toMatchObject({ hostname: 'dev.example.com' })
  })

  it.each(['proxyjump bastion.example.com', 'proxycommand nc %h %p', 'remotecommand tmux new-session'])(
    'rejects unsupported option: %s',
    (option) => {
      expect(() => parseSshConfig(`hostname dev.example.com\n${option}\n`)).toThrow('ssh_option_unsupported')
    },
  )

  it('rejects a missing hostname or invalid port', () => {
    expect(() => parseSshConfig('port 22\n')).toThrow('profile_invalid')
    expect(() => parseSshConfig('hostname dev.example.com\nport 0\n')).toThrow('profile_invalid')
  })
})

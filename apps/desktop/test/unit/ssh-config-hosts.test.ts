import { describe, expect, it } from 'vitest'
import {
  MAX_SSH_CONFIG_HOSTS,
  isSafeSshConfigAlias,
  parseSshConfigHosts,
} from '../../src/main/ssh/ssh-config-hosts.js'

describe('SSH Config literal Host discovery', () => {
  it('lists explicit aliases from Host blocks with whitespace, equals, quotes and comments', () => {
    const result = parseSshConfigHosts([
      'host dev "staging-box" production # comment',
      'Host=ops',
      'HOST = "quoted-alias"',
      'Host dev duplicate',
      'Host dev',
      'Include ~/.ssh/conf.d/*',
    ].join('\n'))
    expect(result.hosts).toEqual([
      { alias: 'dev', line: 1 },
      { alias: 'staging-box', line: 1 },
      { alias: 'production', line: 1 },
      { alias: 'ops', line: 2 },
      { alias: 'quoted-alias', line: 3 },
      { alias: 'duplicate', line: 4 },
    ])
    expect(result.hasIncludes).toBe(true)
    expect(result.truncated).toBe(false)
  })

  it('skips wildcard and negated blocks as a whole and resumes after Match', () => {
    const result = parseSshConfigHosts([
      'Host *',
      'Host safe *.example.com',
      'Host !blocked',
      'Match host "*.internal" exec "true # not a comment inside quotes"',
      'IdentityFile "/tmp/#not-a-comment"',
      'Host after-match',
    ].join('\n'))
    expect(result.hosts).toEqual([{ alias: 'after-match', line: 6 }])
  })

  it('honors comment and escaped-quote boundaries', () => {
    expect(parseSshConfigHosts('Host "a\\"b" # Host ignored\nHost valid').hosts)
      .toEqual([{ alias: 'valid', line: 2 }])
    expect(() => parseSshConfigHosts('Host "unterminated')).toThrow('profile_invalid')
    expect(() => parseSshConfigHosts('Host "trailing\\')).toThrow('profile_invalid')
  })

  it('rejects unsafe aliases before they can reach ssh -G argv', () => {
    expect(parseSshConfigHosts('Host -oProxyCommand=x\nHost user@host\nHost good').hosts)
      .toEqual([{ alias: 'good', line: 3 }])
    for (const alias of ['ok', 'dev.example.com', 'my-alias_1', '[::1]']) {
      expect(isSafeSshConfigAlias(alias)).toBe(true)
    }
    for (const alias of ['', '-bad', 'user@host', 'a/b', 'a b', 'a;b', 'a$(id)', 'a`id`', 'a"b']) {
      expect(isSafeSshConfigAlias(alias)).toBe(false)
    }
  })

  it('bounds host count and reports truncation without silently claiming a complete listing', () => {
    const input = Array.from({ length: MAX_SSH_CONFIG_HOSTS + 2 }, (_, index) => `Host host-${index}`).join('\n')
    const result = parseSshConfigHosts(input)
    expect(result.hosts).toHaveLength(MAX_SSH_CONFIG_HOSTS)
    expect(result.truncated).toBe(true)
  })

  it('fails closed on oversized input, NUL, excessive lines and oversized lines', () => {
    expect(() => parseSshConfigHosts('a'.repeat(1024 * 1024 + 1))).toThrow('profile_invalid')
    expect(() => parseSshConfigHosts('Host ok\0')).toThrow('profile_invalid')
    expect(() => parseSshConfigHosts(`Host ${'a'.repeat(16_385)}`)).toThrow('profile_invalid')
    expect(() => parseSshConfigHosts(Array.from({ length: 65_537 }, () => '#').join('\n'))).toThrow('profile_invalid')
  })
})

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PROFILE_COLOR,
  DEFAULT_RECONNECT_MAX_ATTEMPTS,
  DEFAULT_SSH_PORT,
  DEFAULT_REMOTE_PORT,
  LEGACY_DEFAULT_PROFILE_COLORS,
  PARTITION_KEY_PREFIX,
  ProfileValidationError,
  appendProfileToStore,
  createConnectionProfile,
  createEmptyProfileStore,
  deriveLocalOrigin,
  derivePartitionKey,
  hasConnectionConfigurationChanged,
  importConnectionProfiles,
  isCanonicalUuid,
  isConnectionProfileV1,
  isValidConfigPath,
  isValidSshTarget,
  isValidSshUser,
  isProfileStoreV1,
  isValidIsoDateTime,
  parseConnectionProfileV1,
  parseProfileStoreV1,
  replaceProfileInStore,
  resolveProfileColor,
  safeParseConnectionProfileV1,
  updateConnectionProfile,
  validateConnectionProfileV1,
  type ConnectionProfileV1,
} from '../../src/shared/profile.js'

const UUID_A = 'a1b2c3d4-e5f6-4789-8abc-def012345678'
const UUID_B = 'bbbbbbbb-aaaa-4ccc-9ddd-cccccccccccc'
const UUID_C = '99999999-8888-4777-a666-555555555555'
const NOW = '2026-12-29T12:00:00.000Z'
const NOW_LATER = '2026-12-29T12:05:00.000Z'

function makeDraft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    displayName: '生产机 DSH',
    color: '#3b82f6',
    ssh: { target: 'gpu-host.internal', port: 22, authMethod: 'agent' },
    remote: { host: '127.0.0.1', port: 3080 },
    local: { host: '127.0.0.1', port: 43101 },
    ...overrides,
  }
}

function validProfile(overrides: Record<string, unknown> = {}): ConnectionProfileV1 {
  const base = createConnectionProfile(makeDraft(overrides), { connectionId: UUID_A, now: NOW })
  return parseConnectionProfileV1({ ...base, ...overrides })
}

describe('UUID, partition and localOrigin derivation', () => {
  it('derives partitionKey strictly from connectionId', () => {
    expect(derivePartitionKey(UUID_A)).toBe(`${PARTITION_KEY_PREFIX}${UUID_A}`)
    expect(derivePartitionKey(UUID_A)).toBe(`persist:dshc-instance-${UUID_A}`)
  })

  it('rejects non-canonical and nil UUIDs for partition derivation', () => {
    const badIds: unknown[] = [
      '',
      'conn-1',
      UUID_A.toUpperCase(),
      `{${UUID_A}}`,
      `urn:uuid:${UUID_A}`,
      UUID_A.replaceAll('-', ''),
      ` ${UUID_A}`,
      '00000000-0000-0000-0000-000000000000',
      123,
      null,
      undefined,
    ]
    for (const id of badIds) {
      expect(isCanonicalUuid(id)).toBe(false)
      expect(() => derivePartitionKey(id as string)).toThrow(ProfileValidationError)
    }
  })

  it('derives canonical localOrigin without trailing slash', () => {
    expect(deriveLocalOrigin({ host: '127.0.0.1', port: 3080 })).toBe('http://127.0.0.1:3080')
    expect(deriveLocalOrigin('127.0.0.1', 65535)).toBe('http://127.0.0.1:65535')
    expect(() => deriveLocalOrigin('localhost', 3080)).toThrow(ProfileValidationError)
    expect(() => deriveLocalOrigin('0.0.0.0', 3080)).toThrow(ProfileValidationError)
    expect(() => deriveLocalOrigin('127.0.0.1', 0)).toThrow(ProfileValidationError)
  })

  it('validates calendar-correct ISO 8601 timestamps', () => {
    expect(isValidIsoDateTime('2026-12-29T12:00:00.000Z')).toBe(true)
    expect(isValidIsoDateTime('2026-12-29T12:00:00Z')).toBe(true)
    expect(isValidIsoDateTime('2026-12-29T20:00:00+08:00')).toBe(true)
    expect(isValidIsoDateTime('2026-02-30T00:00:00.000Z')).toBe(false)
    expect(isValidIsoDateTime('2026-13-01T00:00:00Z')).toBe(false)
    expect(isValidIsoDateTime('2026-12-29 12:00:00')).toBe(false)
    expect(isValidIsoDateTime('not-a-date')).toBe(false)
  })
})

describe('ConnectionProfileV1 strict schema', () => {
  it('creates a profile with documented defaults and Store-derived fields', () => {
    const profile = createConnectionProfile(
      { displayName: 'Dev Box', ssh: { target: 'dev.example.com' } },
      { connectionId: UUID_A, now: NOW, allocateLocalPort: () => 44001 },
    )
    expect(profile).toEqual({
      connectionId: UUID_A,
      profileRevision: 1,
      displayName: 'Dev Box',
      color: expect.any(String),
      favorite: false,
      ssh: { target: 'dev.example.com', port: DEFAULT_SSH_PORT, authMethod: 'agent' },
      remote: { host: '127.0.0.1', port: DEFAULT_REMOTE_PORT },
      local: { host: '127.0.0.1', port: 44001 },
      partitionKey: `persist:dshc-instance-${UUID_A}`,
      reconnect: { enabled: true, maxAttempts: DEFAULT_RECONNECT_MAX_ATTEMPTS },
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(isConnectionProfileV1(profile)).toBe(true)
    expect(validateConnectionProfileV1(profile)).toEqual([])
    expect(parseConnectionProfileV1(profile)).toEqual(profile)
  })

  it('supports ::1 remote loopback and private_key with paths containing spaces', () => {
    const profile = createConnectionProfile(
      makeDraft({
        ssh: {
          target: '::1',
          user: 'dev_user',
          port: 2222,
          authMethod: 'private_key',
          privateKeyPath: '/Users/test/Library/Application Support/Keys/id_ed25519',
        },
        remote: { host: '::1', port: 13080 },
      }),
      { connectionId: UUID_A, now: NOW },
    )
    expect(profile.remote.host).toBe('::1')
    expect(profile.ssh.privateKeyPath).toContain('Application Support')
    expect(() => parseConnectionProfileV1(profile)).not.toThrow()
  })

  it('rejects unknown fields at root and in every nested object', () => {
    const base = validProfile()
    const cases: Record<string, unknown>[] = [
      { ...base, extra: true },
      { ...base, password: 'hunter2' },
      { ...base, token: 'secret-token' },
      { ...base, ssh: { ...base.ssh, extraFlag: '-oProxyCommand=evil' } },
      { ...base, remote: { ...base.remote, extra: 1 } },
      { ...base, local: { ...base.local, extra: 1 } },
      { ...base, reconnect: { ...base.reconnect, jitter: true } },
      { ...base, lastSafeError: { code: 'tunnel_lost', at: NOW, detail: 'raw stderr' } },
    ]
    for (const input of cases) {
      expect(() => parseConnectionProfileV1(input)).toThrow(ProfileValidationError)
      const issues = validateConnectionProfileV1(input)
      expect(issues.some((i) => i.code === 'unknown_field')).toBe(true)
    }
    expect(safeParseConnectionProfileV1({ ...base, extra: 1 }).ok).toBe(false)
  })

  it('rejects non-plain objects, arrays, null and prototype-tainted objects', () => {
    for (const bad of [null, [], 'str', 42, Object.create({ connectionId: UUID_A })]) {
      expect(() => parseConnectionProfileV1(bad)).toThrow(ProfileValidationError)
    }
    // Own __proto__ key in a JSON-parsed object is an unknown field.
    const tainted = JSON.parse(`{"__proto__":{"polluted":true},"connectionId":"${UUID_A}"}`)
    expect(() => parseConnectionProfileV1(tainted)).toThrow(ProfileValidationError)
  })

  it('rejects arbitrary or mismatched partitionKey and non-canonical UUIDs', () => {
    const base = validProfile()
    const badPartitions = [
      'persist:dshc-instance-other',
      'persist:default',
      'persist:dshc-instance-UPPER',
      '',
      `${PARTITION_KEY_PREFIX}${UUID_B}`,
    ]
    for (const partitionKey of badPartitions) {
      expect(() => parseConnectionProfileV1({ ...base, partitionKey })).toThrow(ProfileValidationError)
    }
    const uppercase = { ...base, connectionId: UUID_A.toUpperCase(), partitionKey: derivePartitionKey(UUID_A) }
    expect(() => parseConnectionProfileV1(uppercase)).toThrow(ProfileValidationError)
  })

  it('rejects invalid ports, revisions and non-loopback local/remote hosts', () => {
    const base = validProfile()
    for (const port of [0, -1, 65536, 1.5, NaN, Infinity, '22', null, true]) {
      expect(() => parseConnectionProfileV1({ ...base, local: { ...base.local, port } })).toThrow(ProfileValidationError)
      expect(() => parseConnectionProfileV1({ ...base, remote: { ...base.remote, port } })).toThrow(ProfileValidationError)
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, port } })).toThrow(ProfileValidationError)
    }
    for (const host of ['localhost', '0.0.0.0', '127.0.0.2', '::', '[::1]', '192.168.1.5']) {
      expect(() => parseConnectionProfileV1({ ...base, local: { ...base.local, host } })).toThrow(ProfileValidationError)
    }
    for (const host of ['localhost', '0.0.0.0', '10.0.0.5', '192.168.1.1', 'example.com', '[::1]']) {
      expect(() => parseConnectionProfileV1({ ...base, remote: { ...base.remote, host } })).toThrow(ProfileValidationError)
    }
    for (const revision of [0, -1, 1.2, NaN, '1']) {
      expect(() => parseConnectionProfileV1({ ...base, profileRevision: revision })).toThrow(ProfileValidationError)
    }
  })

  it('rejects blank displayName, bad authMethod and bad reconnect values', () => {
    const base = validProfile()
    for (const displayName of ['', '   ', '\t\n', 42]) {
      expect(() => parseConnectionProfileV1({ ...base, displayName })).toThrow(ProfileValidationError)
    }
    expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, authMethod: 'key' } })).toThrow(
      ProfileValidationError,
    )
    for (const maxAttempts of [-1, 1.5, NaN, '5', 100000]) {
      expect(() => parseConnectionProfileV1({ ...base, reconnect: { enabled: true, maxAttempts } })).toThrow(
        ProfileValidationError,
      )
    }
  })
})

describe('SSH option injection & control character defenses (docs/34 §4.1, §5.1)', () => {
  const controlSamples = ['\0', '\n', '\r', '\t', '\x1b', '\x7f', '\x85', '\u2028']

  it('rejects ssh.target starting with "-" or containing control chars / whitespace / userinfo', () => {
    const base = validProfile()
    const badTargets = [
      '-oProxyCommand=touch /tmp/pwn',
      '--config',
      '-',
      'host\nProxyCommand=evil',
      ...controlSamples.map((c) => `bad${c}host`),
      'host name',
      ' host',
      'host ',
      'user@host',
      'ssh://host',
      'host/path',
      '',
    ]
    for (const target of badTargets) {
      const candidate = { ...base, ssh: { ...base.ssh, target } }
      expect(() => parseConnectionProfileV1(candidate)).toThrow(ProfileValidationError)
      expect(() => createConnectionProfile(makeDraft({ ssh: { target } }), { connectionId: UUID_A, now: NOW })).toThrow(
        ProfileValidationError,
      )
    }
  })

  it('rejects ssh.user and privateKeyPath starting with "-" or containing control chars', () => {
    const base = validProfile()
    const badUsers = ['-oProxyCommand=x', '-lroot', ...controlSamples.map((c) => `u${c}`), 'user name', '']
    for (const user of badUsers) {
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, user } })).toThrow(ProfileValidationError)
    }
    const badPaths = [
      '-i /tmp/evil',
      '--foo',
      ...controlSamples.map((c) => `/tmp/key${c}`),
      ' /tmp/key',
      '/tmp/key ',
      '',
    ]
    for (const privateKeyPath of badPaths) {
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, privateKeyPath } })).toThrow(
        ProfileValidationError,
      )
    }
  })

  it('enforces absolute privateKeyPath and authMethod consistency with stable non-echoing issues', () => {
    const secretPath = '/Users/alice/.ssh/secret-customer-key'
    const privateKeyDraft = () => makeDraft({
      ssh: { target: 'gpu-host.internal', port: 22, authMethod: 'private_key', privateKeyPath: secretPath },
    })

    const created = createConnectionProfile(privateKeyDraft(), { connectionId: UUID_A, now: NOW })
    expect(created.ssh.privateKeyPath).toBe(secretPath)
    expect(parseConnectionProfileV1(created).ssh.privateKeyPath).toBe(secretPath)

    // private_key without a key path -> private_key_path_required.
    const missingKey = privateKeyDraft()
    delete (missingKey.ssh as Record<string, unknown>).privateKeyPath
    const missingResult = safeParseConnectionProfileV1({
      ...validProfile(),
      ssh: { target: 'gpu-host.internal', port: 22, authMethod: 'private_key' },
    })
    expect(missingResult.ok).toBe(false)
    if (!missingResult.ok) {
      expect(missingResult.error.issues).toContainEqual(
        expect.objectContaining({ path: 'ssh.privateKeyPath', code: 'private_key_path_required' }),
      )
      expect(missingResult.error.message).not.toContain(secretPath)
    }
    expect(() => createConnectionProfile(missingKey, { connectionId: UUID_A, now: NOW })).toThrow(ProfileValidationError)

    // Non-absolute privateKeyPath is rejected specifically as invalid_private_key_path on private_key.
    for (const badPath of ['~/.ssh/id_ed25519', '.ssh/id_ed25519', 'relative/key', `/${'秘'.repeat(350)}`]) {
      const result = safeParseConnectionProfileV1({
        ...validProfile(),
        ssh: { target: 'gpu-host.internal', port: 22, authMethod: 'private_key', privateKeyPath: badPath },
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.issues.some((issue) => issue.path === 'ssh.privateKeyPath' && issue.code === 'invalid_private_key_path')).toBe(true)
        expect(JSON.stringify(result.error.issues)).not.toContain(badPath)
        expect(result.error.message).not.toContain(badPath)
      }
    }

    // agent/password must never carry privateKeyPath, even absolute ones; secrets never echoed.
    for (const authMethod of ['agent', 'password'] as const) {
      const result = safeParseConnectionProfileV1({
        ...validProfile(),
        ssh: { target: 'gpu-host.internal', port: 22, authMethod, privateKeyPath: secretPath },
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.issues).toContainEqual(
          expect.objectContaining({ path: 'ssh.privateKeyPath', code: 'private_key_path_not_allowed' }),
        )
        expect(result.error.message).not.toContain(secretPath)
        expect(JSON.stringify(result.error.issues)).not.toContain(secretPath)
      }
    }

    // Switching authMethod via updateConnectionProfile requires keeping paths consistent.
    expect(() => updateConnectionProfile(created, { ssh: { authMethod: 'agent' } })).toThrow(ProfileValidationError)
    const switchedToAgent = updateConnectionProfile(created, { ssh: { authMethod: 'agent', privateKeyPath: '' } })
    expect(switchedToAgent.ssh).toEqual({ target: created.ssh.target, port: created.ssh.port, authMethod: 'agent' })
    expect(() => updateConnectionProfile(switchedToAgent, { ssh: { authMethod: 'private_key' } })).toThrow(ProfileValidationError)
  })

  it('aligns target and user character sets with Rust supervisor validation', () => {
    const base = validProfile()
    // Characters accepted by older TS validateTarget but rejected by Rust validate_target.
    for (const target of [
      'host;id',
      'host$(id)',
      'host`id`',
      'host|cat',
      'host&x',
      'host>x',
      'host<x',
      'host"x',
      "host'x",
      `${'主'.repeat(86)}`, // 86 chars but 258 UTF-8 bytes (> Rust 255-byte limit)
    ]) {
      expect(isValidSshTarget(target)).toBe(false)
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, target } })).toThrow(
        ProfileValidationError,
      )
    }
    for (const target of ['dev.example.com', 'my-alias_1', '::1', '2001:db8::1', '127.0.0.1']) {
      expect(isValidSshTarget(target)).toBe(true)
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, target } })).not.toThrow()
    }

    // Rust validate_user only allows ASCII [A-Za-z0-9_.-] and forbids a leading '-'.
    for (const user of ['dom\\user', 'user:name', 'user name', 'üser', 'user+tag', 'user$x', `${'a'.repeat(65)}`]) {
      expect(isValidSshUser(user)).toBe(false)
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, user } })).toThrow(
        ProfileValidationError,
      )
    }
    for (const user of ['root', 'dev_user-1.2', '.hidden']) {
      expect(isValidSshUser(user)).toBe(true)
      expect(() => parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, user } })).not.toThrow()
    }
  })

  it('validates configPath as a bounded absolute path without control characters or secret echo', () => {
    const base = validProfile()
    const goodPaths = [
      '/Users/test/.ssh/config',
      '/Users/test/Library/Application Support/SSH/my config',
      '/tmp/配置',
      `/${'a'.repeat(1023)}`, // exactly 1024 UTF-8 bytes
    ]
    for (const configPath of goodPaths) {
      expect(isValidConfigPath(configPath)).toBe(true)
      const created = createConnectionProfile(makeDraft({ ssh: { ...base.ssh, configPath } }), {
        connectionId: UUID_A,
        now: NOW,
      })
      expect(created.ssh.configPath).toBe(configPath)
      expect(parseConnectionProfileV1(created).ssh.configPath).toBe(configPath)
    }

    const secretLike = 'super_secret_token_value'
    const badPaths: unknown[] = [
      '',
      '   ',
      'relative/config',
      './config',
      '../config',
      '~/.ssh/config',
      '-F',
      ' /tmp/config',
      '/tmp/config ',
      `/tmp/${secretLike}\nProxyCommand=x`,
      '/tmp/config\0x',
      '/tmp/config\x7f',
      '/tmp/config\u0085x', // C1 control char rejected by Rust is_control()
      `/${'秘'.repeat(342)}`, // >1024 UTF-8 bytes (1027) despite .length < 1024
      `/${'a'.repeat(1024)}`,
      123,
      null,
      true,
      {},
    ]
    for (const configPath of badPaths) {
      expect(isValidConfigPath(configPath)).toBe(false)
      const ssh = { ...base.ssh, configPath }
      expect(() => parseConnectionProfileV1({ ...base, ssh })).toThrow(ProfileValidationError)
      if (configPath === '') {
        // Draft empty string normalizes to omitted (same convention as privateKeyPath: '').
        const created = createConnectionProfile(makeDraft({ ssh }), { connectionId: UUID_A, now: NOW })
        expect(created.ssh).not.toHaveProperty('configPath')
        continue
      }
      expect(() => createConnectionProfile(makeDraft({ ssh }), { connectionId: UUID_A, now: NOW })).toThrow(
        ProfileValidationError,
      )
      expect(() => updateConnectionProfile(base, { ssh: { configPath } })).toThrow(ProfileValidationError)
      if (typeof configPath === 'string' && configPath.includes(secretLike)) {
        try {
          parseConnectionProfileV1({ ...base, ssh })
          throw new Error('unreachable')
        } catch (error) {
          expect(error).toBeInstanceOf(ProfileValidationError)
          expect((error as Error).message).not.toContain(secretLike)
          expect(JSON.stringify((error as ProfileValidationError).issues)).not.toContain(secretLike)
        }
      }
    }
    // ProxyJump is still not a profile field; unknown jump/proxy keys stay rejected.
    expect(() =>
      parseConnectionProfileV1({ ...base, ssh: { ...base.ssh, proxyJump: 'bastion.example.com' } }),
    ).toThrow(ProfileValidationError)
  })

  it('rejects invalid explicit local.host on create and update instead of silently rewriting it', () => {
    expect(() =>
      createConnectionProfile(makeDraft({ local: { host: '0.0.0.0', port: 43101 } }), {
        connectionId: UUID_A,
        now: NOW,
      }),
    ).toThrow(ProfileValidationError)
    const base = validProfile()
    expect(() => updateConnectionProfile(base, { local: { host: '192.168.1.2', port: 43101 } })).toThrow(
      ProfileValidationError,
    )
  })

  it('never echoes secret-like input values in ProfileValidationError messages', () => {
    const secretTarget = '-oProxyCommand=super_secret_token_value'
    try {
      createConnectionProfile(makeDraft({ ssh: { target: secretTarget } }), { connectionId: UUID_A, now: NOW })
      throw new Error('expected to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileValidationError)
      const err = error as ProfileValidationError
      expect(err.message).not.toContain('super_secret_token_value')
      expect(JSON.stringify(err.issues)).not.toContain('super_secret_token_value')
      expect(err.issues.some((i) => i.code === 'option_injection')).toBe(true)
    }
  })
})

describe('create / update / import / store invariants', () => {
  it('update increments profileRevision, preserves connectionId/partitionKey/createdAt, re-derives partitionKey', () => {
    const base = validProfile()
    const updated = updateConnectionProfile(
      base,
      { displayName: '新名字', ssh: { port: 2222 }, group: '工作' },
      { now: NOW_LATER },
    )
    expect(updated.profileRevision).toBe(base.profileRevision + 1)
    expect(updated.connectionId).toBe(base.connectionId)
    expect(updated.partitionKey).toBe(derivePartitionKey(base.connectionId))
    expect(updated.createdAt).toBe(NOW)
    expect(updated.updatedAt).toBe(NOW_LATER)
    expect(updated.ssh.port).toBe(2222)
    expect(updated.ssh.target).toBe(base.ssh.target)
    expect(updated.group).toBe('工作')

    // Explicitly passing partitionKey or connectionId does not let caller override derived identity.
    expect(() => updateConnectionProfile(base, { connectionId: UUID_B })).toThrow(ProfileValidationError)
    expect(() => updateConnectionProfile(base, { profileRevision: 99 })).toThrow(ProfileValidationError)
    const withPartitionField = updateConnectionProfile(base, { ...base, displayName: 'ok' })
    expect(withPartitionField.partitionKey).toBe(derivePartitionKey(UUID_A))
  })

  it('normalizes empty-string form optional fields on draft create/update while strict parser stays strict', () => {
    const created = createConnectionProfile(
      makeDraft({ group: '', note: '', ssh: { target: 'alias-host', user: '', privateKeyPath: '' } }),
      { connectionId: UUID_A, now: NOW },
    )
    expect(created.ssh).not.toHaveProperty('user')
    expect(created.ssh).not.toHaveProperty('privateKeyPath')
    expect(created).not.toHaveProperty('group')
    expect(parseConnectionProfileV1(created)).toEqual(created)

    const withUser = createConnectionProfile(
      makeDraft({ group: 'G', ssh: { target: 'alias-host', user: 'alice', authMethod: 'private_key', privateKeyPath: '/tmp/key' } }),
      { connectionId: UUID_A, now: NOW },
    )
    const cleared = updateConnectionProfile(
      withUser,
      { group: '', ssh: { authMethod: 'agent', user: '', privateKeyPath: '' } },
      { now: NOW_LATER },
    )
    expect(cleared).not.toHaveProperty('group')
    expect(cleared.ssh).not.toHaveProperty('user')
    expect(cleared.ssh).not.toHaveProperty('privateKeyPath')
    expect(parseConnectionProfileV1(cleared)).toEqual(cleared)

    // Strict persisted DTO still rejects persisted empty user/group, and whitespace-only user is never dropped.
    expect(() => parseConnectionProfileV1({ ...withUser, ssh: { ...withUser.ssh, user: '' } })).toThrow(ProfileValidationError)
    expect(() =>
      updateConnectionProfile(withUser, { ssh: { user: ' ' } }),
    ).toThrow(ProfileValidationError)
  })

  it('keeps profileRevision stable for organization and display-only updates', () => {
    const base = validProfile()
    const updated = updateConnectionProfile(base, {
      displayName: '仅修改显示信息', favorite: true, group: '生产', note: '责任人', color: '#123456',
    }, { now: NOW_LATER })
    expect(updated.profileRevision).toBe(base.profileRevision)
    expect(updated.favorite).toBe(true)
    expect(updated.group).toBe('生产')
    expect(updated.updatedAt).toBe(NOW_LATER)
    expect(updateConnectionProfile(updated, { ssh: { port: 2222 } }).profileRevision).toBe(base.profileRevision + 1)
  })

  it('normalizes and clears configPath and always covers it in configuration revision checks', () => {
    // Draft empty string normalizes to omitted; strict parser rejects persisted empty string.
    const createdEmpty = createConnectionProfile(
      makeDraft({ ssh: { target: 'alias-host', configPath: '' } }),
      { connectionId: UUID_A, now: NOW },
    )
    expect(createdEmpty.ssh).not.toHaveProperty('configPath')

    const base = validProfile()
    expect(base.ssh.configPath).toBeUndefined()

    // Adding configPath advances profileRevision and marks connection configuration changed.
    const withConfig = updateConnectionProfile(base, { ssh: { configPath: '/tmp/ssh_config_a' } }, { now: NOW_LATER })
    expect(withConfig.ssh.configPath).toBe('/tmp/ssh_config_a')
    expect(withConfig.profileRevision).toBe(base.profileRevision + 1)
    expect(hasConnectionConfigurationChanged(base, withConfig)).toBe(true)

    // Setting identical configPath is not a connection configuration change.
    const sameConfig = updateConnectionProfile(
      withConfig,
      { displayName: '改名不改链路', ssh: { configPath: '/tmp/ssh_config_a' } },
      { now: NOW_LATER },
    )
    expect(sameConfig.profileRevision).toBe(withConfig.profileRevision)
    expect(hasConnectionConfigurationChanged(withConfig, sameConfig)).toBe(false)

    // Changing configPath advances revision.
    const changedConfig = updateConnectionProfile(withConfig, { ssh: { configPath: '/tmp/ssh_config_b' } })
    expect(changedConfig.profileRevision).toBe(withConfig.profileRevision + 1)
    expect(changedConfig.ssh.configPath).toBe('/tmp/ssh_config_b')

    // Clearing via '' or explicit undefined removes the key and advances revision.
    for (const clearedPatch of [{ configPath: '' }, { configPath: undefined }]) {
      const cleared = updateConnectionProfile(withConfig, { ssh: clearedPatch }, { now: NOW_LATER })
      expect(cleared.ssh).not.toHaveProperty('configPath')
      expect(cleared.profileRevision).toBe(withConfig.profileRevision + 1)
      expect(cleared.partitionKey).toBe(withConfig.partitionKey)
      expect(cleared.connectionId).toBe(withConfig.connectionId)
      expect(cleared.local.port).toBe(withConfig.local.port)
      expect(cleared.createdAt).toBe(withConfig.createdAt)
      expect(hasConnectionConfigurationChanged(withConfig, cleared)).toBe(true)
      expect(hasConnectionConfigurationChanged(cleared, withConfig)).toBe(true)
    }

    // Invalid configPath cannot be persisted via update or import.
    expect(() => updateConnectionProfile(base, { ssh: { configPath: 'relative.conf' } })).toThrow(
      ProfileValidationError,
    )
    const importedOk = importConnectionProfiles(
      createEmptyProfileStore(),
      { ...withConfig, connectionId: UUID_B, local: { host: '127.0.0.1', port: 43199 } },
      { createConnectionId: () => UUID_C, now: NOW_LATER },
    )
    expect(importedOk.profiles[0]?.ssh.configPath).toBe('/tmp/ssh_config_a')
    expect(() =>
      importConnectionProfiles(
        createEmptyProfileStore(),
        { ...withConfig, connectionId: UUID_B, local: { host: '127.0.0.1', port: 43199 }, ssh: { ...withConfig.ssh, configPath: 'bad' } },
        { createConnectionId: () => UUID_C, now: NOW_LATER },
      ),
    ).toThrow(ProfileValidationError)
  })

  it('create ignores draft partitionKey/profileRevision and derives fresh ones', () => {
    const draft = makeDraft({ partitionKey: 'persist:evil-partition', profileRevision: 999 })
    const profile = createConnectionProfile(draft, { connectionId: UUID_B, now: NOW })
    expect(profile.partitionKey).toBe(derivePartitionKey(UUID_B))
    expect(profile.profileRevision).toBe(1)
  })

  it('profile store rejects unknown fields, schemaVersion != 1 and duplicate connectionId / local port', () => {
    const p1 = validProfile()
    const p2 = createConnectionProfile(makeDraft({ local: { host: '127.0.0.1', port: 43102 } }), {
      connectionId: UUID_B,
      now: NOW,
    })
    const store = parseProfileStoreV1({ schemaVersion: 1, profiles: [p1, p2] })
    expect(store.profiles).toHaveLength(2)
    expect(isProfileStoreV1(store)).toBe(true)

    expect(() => parseProfileStoreV1({ ...store, extra: 1 })).toThrow(ProfileValidationError)
    expect(() => parseProfileStoreV1({ ...store, schemaVersion: 2 })).toThrow(ProfileValidationError)
    expect(() => parseProfileStoreV1({ schemaVersion: '1', profiles: [] })).toThrow(ProfileValidationError)

    expect(() => parseProfileStoreV1({ schemaVersion: 1, profiles: [p1, p1] })).toThrow(ProfileValidationError)
    const portClash = { ...p1, connectionId: UUID_C, partitionKey: derivePartitionKey(UUID_C) }
    expect(() => parseProfileStoreV1({ schemaVersion: 1, profiles: [p1, portClash] })).toThrow(ProfileValidationError)

    expect(() => appendProfileToStore(store, p2)).toThrow(ProfileValidationError)
    expect(() => replaceProfileInStore(store, p1)).not.toThrow()
  })

  it('import remaps connectionId conflicts to a fresh UUID and partition while keeping Origin safety', () => {
    const existingProfile = validProfile()
    const baseStore = createEmptyProfileStore()
    const initial = appendProfileToStore(baseStore, existingProfile)

    const importedEntry = {
      ...existingProfile,
      displayName: 'Imported Copy',
      partitionKey: 'persist:attacker-chosen',
    }
    let minted = 0
    const merged = importConnectionProfiles(initial, [importedEntry], {
      now: NOW_LATER,
      createConnectionId: () => {
        minted += 1
        return UUID_C
      },
    })
    expect(minted).toBe(1)
    expect(merged.profiles).toHaveLength(2)
    const imported = merged.profiles[1]
    expect(imported?.connectionId).toBe(UUID_C)
    expect(imported?.partitionKey).toBe(derivePartitionKey(UUID_C))
    expect(imported?.partitionKey).not.toBe(existingProfile.partitionKey)
    expect(imported?.local.port).not.toBe(existingProfile.local.port)
    expect(imported?.local.host).toBe('127.0.0.1')
    expect(imported?.profileRevision).toBe(1)
    expect(imported?.createdAt).toBe(NOW_LATER)
    expect(merged.profiles[0]?.connectionId).toBe(UUID_A)
  })

  it('import derives partitionKey even without input partitionKey and rejects unknown fields or port clashes', () => {
    const existing = validProfile()
    const baseStore = appendProfileToStore(createEmptyProfileStore(), existing)

    const nonConflict = {
      ...existing,
      connectionId: UUID_B,
      local: { host: '127.0.0.1', port: 43199 },
    } as Record<string, unknown>
    delete nonConflict['partitionKey']
    const merged = importConnectionProfiles(baseStore, nonConflict, {
      createConnectionId: () => UUID_C,
      now: NOW_LATER,
    })
    expect(merged.profiles[1]?.partitionKey).toBe(derivePartitionKey(UUID_B))

    expect(() =>
      importConnectionProfiles(baseStore, { ...nonConflict, unknownKey: 1 }, { createConnectionId: () => UUID_C }),
    ).toThrow(ProfileValidationError)

    // Fixed local port collision must fail closed instead of changing port silently.
    expect(() =>
      importConnectionProfiles(baseStore, { ...nonConflict, local: existing.local }, { createConnectionId: () => UUID_C }),
    ).toThrow(ProfileValidationError)
  })
})

describe('profile colour defaults', () => {
  it('creates profiles with the current default when colour is omitted', () => {
    const draft = makeDraft()
    delete draft['color']
    expect(createConnectionProfile(draft, { connectionId: UUID_A, now: NOW }).color).toBe(DEFAULT_PROFILE_COLOR)
    expect(LEGACY_DEFAULT_PROFILE_COLORS).not.toContain(DEFAULT_PROFILE_COLOR.toLowerCase())
  })

  it('paints the retired purple default as the current default and passes other colours through', () => {
    for (const legacy of LEGACY_DEFAULT_PROFILE_COLORS) {
      expect(resolveProfileColor(legacy)).toBe(DEFAULT_PROFILE_COLOR)
      expect(resolveProfileColor(legacy.toUpperCase())).toBe(DEFAULT_PROFILE_COLOR)
      expect(resolveProfileColor(` ${legacy} `)).toBe(DEFAULT_PROFILE_COLOR)
    }
    expect(resolveProfileColor('#55C798')).toBe('#55C798')
    expect(resolveProfileColor('#928bfe')).toBe('#928bfe')
  })
})

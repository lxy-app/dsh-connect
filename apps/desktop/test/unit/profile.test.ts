import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RECONNECT_MAX_ATTEMPTS,
  DEFAULT_SSH_PORT,
  DEFAULT_REMOTE_PORT,
  PARTITION_KEY_PREFIX,
  ProfileValidationError,
  appendProfileToStore,
  createConnectionProfile,
  createEmptyProfileStore,
  deriveLocalOrigin,
  derivePartitionKey,
  importConnectionProfiles,
  isCanonicalUuid,
  isConnectionProfileV1,
  isProfileStoreV1,
  isValidIsoDateTime,
  parseConnectionProfileV1,
  parseProfileStoreV1,
  replaceProfileInStore,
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
      makeDraft({ group: 'G', ssh: { target: 'alias-host', user: 'alice', privateKeyPath: '/tmp/key' } }),
      { connectionId: UUID_A, now: NOW },
    )
    const cleared = updateConnectionProfile(withUser, { group: '', ssh: { user: '', privateKeyPath: '' } }, { now: NOW_LATER })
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

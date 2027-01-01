import { describe, expect, it } from 'vitest'
import {
  createConnectionProfile,
  derivePartitionKey,
  parseConnectionProfileV1,
  type ConnectionProfileV1,
} from '../../src/shared/profile.js'
import {
  MAX_TRANSFER_BYTES,
  MAX_TRANSFER_PROFILES,
  PROFILE_TRANSFER_FORMAT,
  ProfileTransferError,
  parseProfileTransfer,
  parseProfileTransferEnvelope,
  previewProfileTransfer,
  resolveProfileTransferImport,
  serializeProfileTransfer,
  type ProfileTransferDecision,
} from '../../src/shared/profile-transfer.js'

const NOW = '2026-12-30T10:00:00.000Z'
const NOW_LATER = '2026-12-30T11:00:00.000Z'
const NOW_OLD = '2026-12-01T08:00:00.000Z'

function uuidFromInt(value: number): string {
  return `00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}`
}

function makeProfile(overrides: Record<string, unknown> = {}): ConnectionProfileV1 {
  const connectionId = (overrides.connectionId as string | undefined) ?? uuidFromInt(1)
  const base = createConnectionProfile({
    displayName: '开发环境',
    ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' },
    local: { host: '127.0.0.1', port: 41001 },
  }, { connectionId, now: NOW })
  const merged: Record<string, unknown> = {
    ...base,
    ...overrides,
    connectionId,
    partitionKey: overrides.partitionKey !== undefined ? overrides.partitionKey : derivePartitionKey(connectionId),
    ssh: { ...base.ssh, ...(overrides.ssh as Record<string, unknown> | undefined) },
    remote: { ...base.remote, ...(overrides.remote as Record<string, unknown> | undefined) },
    local: { ...base.local, ...(overrides.local as Record<string, unknown> | undefined) },
    reconnect: { ...base.reconnect, ...(overrides.reconnect as Record<string, unknown> | undefined) },
  }
  return parseConnectionProfileV1(merged)
}

function entryOf(profile: ConnectionProfileV1, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const serialized = JSON.parse(serializeProfileTransfer([profile], { exportedAt: NOW })) as {
    profiles: Record<string, unknown>[]
  }
  const first = serialized.profiles[0]
  if (first === undefined) throw new Error('expected exported entry')
  return { ...structuredClone(first), ...overrides }
}

function envelopeOf(profiles: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: PROFILE_TRANSFER_FORMAT,
    schemaVersion: 1,
    exportedAt: NOW,
    profiles,
    ...overrides,
  }
}

function storeOf(profiles: ConnectionProfileV1[]): { schemaVersion: 1; profiles: ConnectionProfileV1[] } {
  return { schemaVersion: 1, profiles }
}

function createTestFactories(ports: readonly number[] = [51001, 51002, 51003, 51004, 51005, 51006]) {
  let nextUuid = 1000
  let nextPort = 0
  return {
    createConnectionId: () => uuidFromInt(nextUuid++),
    allocateLocalPort: () => {
      const port = ports[nextPort]
      nextPort += 1
      if (port === undefined) throw new Error('test allocator exhausted')
      return port
    },
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}

function captureError(run: () => unknown): ProfileTransferError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileTransferError)
    if (error instanceof ProfileTransferError) return error
  }
  throw new Error('expected ProfileTransferError')
}

async function captureAsyncError(promise: Promise<unknown>): Promise<ProfileTransferError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(ProfileTransferError)
    if (error instanceof ProfileTransferError) return error
  }
  throw new Error('expected rejected ProfileTransferError')
}

describe('profile transfer envelope serialization and strict parsing', () => {
  it('serializes only redacted fields and roundtrips string and UTF-8 input', () => {
    const profile = makeProfile({
      displayName: '生产 GPU',
      group: '生产',
      favorite: true,
      note: '责任人张三',
      color: '#123456',
      ssh: {
        target: 'gpu.example.com',
        port: 2222,
        authMethod: 'private_key',
        privateKeyPath: '/Users/test/.ssh/id_ed25519',
        credentialId: 'local-credential-ref-01',
      },
      profileRevision: 7,
      lastSafeError: { code: 'ssh_timeout', at: NOW },
    })

    const json = serializeProfileTransfer([profile], { exportedAt: NOW_LATER })
    expect(json).not.toContain('credentialId')
    expect(json).not.toContain('local-credential-ref-01')
    expect(json).not.toContain('partitionKey')
    expect(json).not.toContain('profileRevision')
    expect(json).not.toContain('lastSafeError')
    expect(json).not.toContain('createdAt')
    expect(json).not.toContain('updatedAt')

    const raw = JSON.parse(json) as Record<string, unknown>
    expect(Object.keys(raw).sort()).toEqual(['exportedAt', 'format', 'profiles', 'schemaVersion'])
    expect(raw.format).toBe('dsh-desktop-profiles')
    expect(raw.schemaVersion).toBe(1)
    expect(raw.exportedAt).toBe(NOW_LATER)

    const entries = raw.profiles as Record<string, unknown>[]
    const first = entries[0]
    expect(first).toBeDefined()
    if (!first) return
    expect(Object.keys(first).sort()).toEqual([
      'color',
      'connectionId',
      'displayName',
      'favorite',
      'group',
      'local',
      'note',
      'reconnect',
      'remote',
      'ssh',
    ].sort())
    const ssh = first.ssh as Record<string, unknown>
    expect(ssh.privateKeyPath).toBe('/Users/test/.ssh/id_ed25519')
    expect('credentialId' in ssh).toBe(false)

    const fromString = parseProfileTransfer(json)
    const fromBytes = parseProfileTransfer(new TextEncoder().encode(json))
    expect(fromString).toEqual(fromBytes)
    expect(fromString.profiles[0]).toEqual(first)
    expect(fromString.profiles[0]?.ssh).toEqual(ssh)
  })

  it('rejects unknown, secret and Store-derived fields at every level without echoing secret values', () => {
    const secret = 'TOP_SECRET_VALUE_9f8e7d6c'
    const baseProfile = makeProfile({ ssh: { target: 'dev.example.com', port: 22, authMethod: 'agent' } })
    const validEntry = entryOf(baseProfile)

    const cases: Record<string, unknown>[] = [
      envelopeOf([validEntry], { extraEnvelopeField: 1 }),
      envelopeOf([{ ...validEntry, partitionKey: baseProfile.partitionKey }]),
      envelopeOf([{ ...validEntry, profileRevision: 2 }]),
      envelopeOf([{ ...validEntry, createdAt: NOW }]),
      envelopeOf([{ ...validEntry, updatedAt: NOW }]),
      envelopeOf([{ ...validEntry, lastSafeError: { code: 'ssh_timeout', at: NOW } }]),
      envelopeOf([{ ...validEntry, runtime: { phase: 'ready' } }]),
      envelopeOf([{ ...validEntry, password: secret }]),
      envelopeOf([{ ...validEntry, token: secret }]),
      envelopeOf([{ ...validEntry, ssh: { ...(validEntry.ssh as object), credentialId: secret } }]),
      envelopeOf([{ ...validEntry, ssh: { ...(validEntry.ssh as object), password: secret } }]),
      envelopeOf([{ ...validEntry, ssh: { ...(validEntry.ssh as object), privateKey: secret } }]),
      envelopeOf([{ ...validEntry, local: { host: '127.0.0.1', port: 41001, cookie: secret } }]),
      envelopeOf([{ ...validEntry, reconnect: { enabled: true, maxAttempts: 5, secret } }]),
    ]

    for (const input of cases) {
      const text = JSON.stringify(input)
      const error = captureError(() => parseProfileTransfer(text))
      expect(error.code).toBe('profile_invalid')
      expect(error.message).toBe('profile_invalid')
      expect(/^[a-z][a-z0-9_]{0,63}$/.test(error.message)).toBe(true)
      expect(error.message).not.toContain(secret)
      expect(JSON.stringify(error.issues)).not.toContain(secret)
      expect(error.issues.some((issue) => issue.code === 'unknown_field')).toBe(true)
    }
  })

  it('rejects non-canonical UUIDs, illegal ports, non-loopback hosts and malformed envelopes', () => {
    const baseProfile = makeProfile()
    const valid = entryOf(baseProfile)

    const badEntries: Record<string, unknown>[] = [
      { ...valid, connectionId: 'A1B2C3D4-E5F6-4789-8ABC-DEF012345678' },
      { ...valid, connectionId: '00000000-0000-0000-0000-000000000000' },
      { ...valid, connectionId: 'conn-123' },
      { ...valid, local: { host: '127.0.0.1', port: 0 } },
      { ...valid, local: { host: '127.0.0.1', port: 70000 } },
      { ...valid, local: { host: '127.0.0.1', port: 1.5 } },
      { ...valid, local: { host: '0.0.0.0', port: 41001 } },
      { ...valid, local: { host: '192.168.1.10', port: 41001 } },
      { ...valid, remote: { host: '10.0.0.1', port: 3080 } },
      { ...valid, ssh: { ...(valid.ssh as object), port: 65536 } },
      { ...valid, group: '   ' },
    ]
    for (const entry of badEntries) {
      const error = captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf([entry]))))
      expect(error.code).toBe('profile_invalid')
    }

    expect(captureError(() => parseProfileTransfer('{"format":')).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransfer(new Uint8Array([0xff, 0xfe, 0x80]))).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf([valid], { format: 'other' })))).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf([valid], { schemaVersion: 2 })))).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf([valid], { exportedAt: 'not-a-date' })))).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransfer('null')).code).toBe('profile_invalid')
    expect(captureError(() => parseProfileTransferEnvelope([])).code).toBe('profile_invalid')
  })

  it('rejects duplicate source connectionIds within one envelope', () => {
    const base = entryOf(makeProfile())
    const error = captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf([
      base,
      { ...base, local: { host: '127.0.0.1', port: 41998 } },
    ]))))
    expect(error.code).toBe('profile_invalid')
    expect(error.issues.some((issue) => issue.code === 'duplicate_connection_id')).toBe(true)
  })

  it('enforces the exact 5 MiB byte boundary and the 1000 profile count bound on parse and serialize', () => {
    expect(MAX_TRANSFER_BYTES).toBe(5 * 1024 * 1024)
    expect(MAX_TRANSFER_PROFILES).toBe(1000)

    const baseJson = JSON.stringify(envelopeOf([entryOf(makeProfile())]))
    const baseBytes = new TextEncoder().encode(baseJson).byteLength
    const exactLimit = baseJson + ' '.repeat(MAX_TRANSFER_BYTES - baseBytes)
    expect(new TextEncoder().encode(exactLimit).byteLength).toBe(MAX_TRANSFER_BYTES)
    expect(parseProfileTransfer(exactLimit).profiles).toHaveLength(1)
    const oneOver = exactLimit + ' '
    expect(captureError(() => parseProfileTransfer(oneOver)).code).toBe('transfer_too_large')
    expect(captureError(() => parseProfileTransfer(new Uint8Array(MAX_TRANSFER_BYTES + 1))).code).toBe('transfer_too_large')

    const thousandProfiles = Array.from({ length: 1000 }, (_, index) =>
      makeProfile({
        connectionId: uuidFromInt(index + 10),
        local: { host: '127.0.0.1', port: 20000 + index },
      }))
    expect(parseProfileTransfer(serializeProfileTransfer(thousandProfiles, { exportedAt: NOW })).profiles).toHaveLength(1000)
    const thousandOneProfiles = Array.from({ length: 1001 }, (_, index) =>
      makeProfile({
        connectionId: uuidFromInt(index + 20000),
        local: { host: '127.0.0.1', port: 30000 + index },
      }))
    expect(() => serializeProfileTransfer(thousandOneProfiles, { exportedAt: NOW })).toThrow('transfer_too_many_profiles')

    const thousandOneEntries = Array.from({ length: 1001 }, () => entryOf(makeProfile()))
    expect(captureError(() => parseProfileTransfer(JSON.stringify(envelopeOf(thousandOneEntries)))).code)
      .toBe('transfer_too_many_profiles')

    // Under 1000 profiles, large multi-byte notes must still be bounded by the unified 5 MiB byte cap.
    const withinBytes = Array.from({ length: 300 }, (_, index) =>
      makeProfile({
        connectionId: uuidFromInt(index + 5000),
        local: { host: '127.0.0.1', port: 30000 + index },
        note: '密'.repeat(4096),
      }))
    const smallEnoughJson = serializeProfileTransfer(withinBytes, { exportedAt: NOW })
    expect(new TextEncoder().encode(smallEnoughJson).byteLength).toBeLessThan(MAX_TRANSFER_BYTES)
    expect(parseProfileTransfer(smallEnoughJson).profiles).toHaveLength(300)

    const overBytes = Array.from({ length: 450 }, (_, index) =>
      makeProfile({
        connectionId: uuidFromInt(index + 8000),
        local: { host: '127.0.0.1', port: 35000 + index },
        note: '密'.repeat(4096),
      }))
    expect(captureError(() => serializeProfileTransfer(overBytes, { exportedAt: NOW })).code).toBe('transfer_too_large')

    // Object-input envelope parsing also checks compact serialized bytes.
    const rawObjectEnvelope = JSON.parse(JSON.stringify(envelopeOf(overBytes.map((p) => entryOf(p)))))
    expect(captureError(() => parseProfileTransferEnvelope(rawObjectEnvelope)).code).toBe('transfer_too_large')
  })
})

describe('import preview classification (coexisting labels)', () => {
  it('classifies new, sameId, sameAddress and portConflict with coexisting tags and defaults', () => {
    const p1 = makeProfile({
      connectionId: uuidFromInt(1),
      ssh: { target: 'alpha.example.com', port: 22 },
      local: { port: 41001 },
    })
    const p2 = makeProfile({
      connectionId: uuidFromInt(2),
      ssh: { target: 'beta.example.com', port: 22 },
      local: { port: 41002 },
    })
    const existing = deepFreeze([p1, p2])

    const eNew = entryOf(makeProfile({
      connectionId: uuidFromInt(10),
      ssh: { target: 'gamma.example.com', port: 22 },
      local: { port: 41010 },
    }))
    const eSameId = entryOf(p1)
    const eSameAddress = entryOf(makeProfile({
      connectionId: uuidFromInt(11),
      ssh: { target: 'alpha.example.com', port: 22 },
      local: { port: 41011 },
    }))
    const ePortConflict = entryOf(makeProfile({
      connectionId: uuidFromInt(12),
      ssh: { target: 'delta.example.com', port: 22 },
      local: { port: 41002 },
    }))
    const eTriple = entryOf(makeProfile({
      connectionId: uuidFromInt(13),
      ssh: { target: 'beta.example.com', port: 22 },
      local: { port: 41002 },
    }))
    const eSameIdPortConflict = entryOf(makeProfile({
      connectionId: uuidFromInt(2),
      ssh: { target: 'beta.example.com', port: 22 },
      local: { port: 41001 },
    }))

    const envelope = parseProfileTransferEnvelope(envelopeOf([
      eNew,
      eSameId,
      eSameAddress,
      ePortConflict,
      eTriple,
      eSameIdPortConflict,
    ]))
    const preview = previewProfileTransfer(envelope, existing)
    const [i0, i1, i2, i3, i4, i5] = preview.items
    expect(preview.items).toHaveLength(6)
    expect(preview.baseline).toHaveLength(2)

    expect(i0).toMatchObject({
      connectionId: uuidFromInt(10),
      categories: ['new'],
      isNew: true,
      sameAddress: false,
      portConflict: false,
      defaultDecision: 'add',
      requiresDecision: false,
    })
    expect(i1).toMatchObject({
      connectionId: uuidFromInt(1),
      categories: ['sameId'],
      isNew: false,
      defaultDecision: 'skip',
      requiresDecision: false,
    })
    expect(i2).toMatchObject({
      categories: ['new', 'sameAddress'],
      sameAddress: true,
      sameAddressMatches: [p1.connectionId],
      defaultDecision: 'add',
      requiresDecision: false,
    })
    expect(i3).toMatchObject({
      categories: ['new', 'portConflict'],
      portConflict: true,
      portConflictConnectionIds: [p2.connectionId],
      allowedDecisions: ['reassign', 'skip'],
      defaultDecision: undefined,
      requiresDecision: true,
    })
    expect(i4?.categories).toEqual(['new', 'sameAddress', 'portConflict'])
    expect(i4?.requiresDecision).toBe(true)
    expect(i5?.categories).toEqual(['sameId', 'portConflict'])
    expect(i5?.defaultDecision).toBe('skip')
    expect(i5?.allowedDecisions).toEqual(['skip', 'update', 'keep_both'])
  })
})

describe('pure import resolution and decisions', () => {
  it('defaults sameId to skip without changing the existing profile', async () => {
    const existingProfile = makeProfile({ connectionId: uuidFromInt(1), group: '保留' })
    const imported = makeProfile({
      connectionId: uuidFromInt(1),
      displayName: '外部修改名',
      local: { port: 41990 },
    })
    const store = deepFreeze(storeOf([existingProfile]))
    const envelope = deepFreeze(envelopeOf([entryOf(imported)]))

    const result = await resolveProfileTransferImport(envelope, store, {
      ...createTestFactories(),
      now: NOW_LATER,
    })
    expect(result.changed).toBe(false)
    expect(result.added).toEqual([])
    expect(result.updated).toEqual([])
    expect(result.copied).toEqual([])
    expect(result.skipped).toEqual([existingProfile])
    expect(result.skippedConnectionIds).toEqual([existingProfile.connectionId])
    expect(result.profiles).toEqual([existingProfile])
    expect(result.outcomes[0]).toMatchObject({ status: 'skipped', decision: 'skip', profile: existingProfile })
  })

  it('adds new IDs with original free port, rev 1 and derived partition', async () => {
    const importedId = uuidFromInt(42)
    const imported = makeProfile({
      connectionId: importedId,
      displayName: '新机器',
      ssh: { target: 'new.example.com', port: 22, credentialId: 'should-never-export' },
      local: { port: 42050 },
    })
    const entry = entryOf(imported)
    // Even if an untrusted in-memory envelope object were constructed, strict parsing rejects credentialId;
    // verified redacted entry has none.
    expect('credentialId' in (entry.ssh as object)).toBe(false)

    const result = await resolveProfileTransferImport(envelopeOf([entry]), storeOf([]), {
      ...createTestFactories(),
      now: NOW_LATER,
    })
    expect(result.changed).toBe(true)
    expect(result.added).toHaveLength(1)
    const added = result.added[0]
    expect(added?.connectionId).toBe(importedId)
    expect(added?.local.port).toBe(42050)
    expect(added?.profileRevision).toBe(1)
    expect(added?.partitionKey).toBe(derivePartitionKey(importedId))
    expect(added?.createdAt).toBe(NOW_LATER)
    expect(added?.updatedAt).toBe(NOW_LATER)
    expect(added && 'credentialId' in added.ssh).toBe(false)
    expect(result.store.profiles).toEqual(result.profiles)
  })

  it('update preserves local ID/partition/local port/createdAt and bumps revision only for transport changes', async () => {
    const targetId = uuidFromInt(1)
    const existing = makeProfile({
      connectionId: targetId,
      displayName: '旧名字',
      group: '旧分组',
      note: '旧备注',
      ssh: { target: 'alpha.example.com', port: 22, authMethod: 'private_key', privateKeyPath: '/Users/test/.ssh/id_ed25519', credentialId: 'local-cred-binding' },
      local: { port: 41001 },
      profileRevision: 3,
      createdAt: NOW_OLD,
      updatedAt: NOW,
      lastSafeError: { code: 'ssh_timeout', at: NOW },
    })
    const portHolder = makeProfile({
      connectionId: uuidFromInt(2),
      ssh: { target: 'other.example.com' },
      local: { port: 41002 },
    })
    const store = storeOf([existing, portHolder])

    // Imported local.port collides with portHolder; update must ignore imported local.port entirely.
    const transportEntry = entryOf(makeProfile({
      connectionId: targetId,
      displayName: '新名字',
      ssh: { target: 'alpha.example.com', port: 2222, authMethod: 'private_key', privateKeyPath: '/Users/test/.ssh/id_ed25519' },
      local: { port: 41002 },
    }))
    const updatedResult = await resolveProfileTransferImport(
      envelopeOf([transportEntry]),
      store,
      {
        ...createTestFactories(),
        now: NOW_LATER,
        decisions: { [targetId]: 'update' },
      },
    )
    expect(updatedResult.updated).toHaveLength(1)
    expect(updatedResult.profiles).toHaveLength(2)
    const u = updatedResult.updated[0]
    expect(u?.connectionId).toBe(targetId)
    expect(u?.partitionKey).toBe(existing.partitionKey)
    expect(u?.local).toEqual({ host: '127.0.0.1', port: 41001 })
    expect(u?.createdAt).toBe(NOW_OLD)
    expect(u?.profileRevision).toBe(4)
    expect(u?.ssh.port).toBe(2222)
    expect(u?.ssh.credentialId).toBe('local-cred-binding')
    expect(u?.group).toBeUndefined()
    expect(u?.note).toBeUndefined()
    expect(u?.displayName).toBe('新名字')
    expect(u?.updatedAt).toBe(NOW_LATER)
    expect(u?.lastSafeError).toEqual({ code: 'ssh_timeout', at: NOW })
    expect(updatedResult.profiles.find((p) => p.connectionId === portHolder.connectionId)).toEqual(portHolder)

    // Pure display/metadata-only update follows latest profile.ts rule (revision unchanged).
    const displayOnlyEntry = entryOf(makeProfile({
      connectionId: targetId,
      displayName: '只改显示',
      color: '#112233',
      favorite: true,
      group: '新分组',
      note: '新备注',
      ssh: { target: 'alpha.example.com', port: 22, authMethod: 'private_key', privateKeyPath: '/Users/test/.ssh/id_ed25519' },
      local: { port: 41001 },
    }))
    const displayResult = await resolveProfileTransferImport(envelopeOf([displayOnlyEntry]), store, {
      ...createTestFactories(),
      now: NOW_LATER,
      decisions: { [targetId]: 'update' },
    })
    expect(displayResult.updated[0]?.profileRevision).toBe(existing.profileRevision)
    expect(displayResult.updated[0]?.updatedAt).toBe(NOW_LATER)
    expect(displayResult.updated[0]?.displayName).toBe('只改显示')
    expect(displayResult.updated[0]?.local.port).toBe(41001)
    expect(displayResult.updated[0]?.createdAt).toBe(NOW_OLD)
  })

  it('update replaces or clears configPath via ssh spread without mixing stale local -F paths', async () => {
    const targetId = uuidFromInt(61)
    const configPathA = '/Users/test/.ssh/config-a'
    const configPathB = '/Users/test/.ssh/config-b'
    const existing = makeProfile({
      connectionId: targetId,
      ssh: { target: 'alpha.example.com', port: 22, authMethod: 'agent', configPath: configPathA },
      local: { port: 41061 },
      profileRevision: 2,
      createdAt: NOW_OLD,
    })

    // Export carries configPath via rest alongside other ssh fields, without credentialId.
    const exportedWithA = entryOf(existing)
    expect((exportedWithA.ssh as Record<string, unknown>).configPath).toBe(configPathA)

    // Case 1: imported snapshot has a different configPath -> replaced, transport revision + 1.
    const withB = entryOf(makeProfile({
      connectionId: targetId,
      ssh: { target: 'alpha.example.com', port: 22, authMethod: 'agent', configPath: configPathB },
      local: { port: 41061 },
    }))
    const replaced = await resolveProfileTransferImport(envelopeOf([withB]), storeOf([existing]), {
      ...createTestFactories(),
      now: NOW_LATER,
      decisions: { [targetId]: 'update' },
    })
    expect((replaced.updated[0]?.ssh as Record<string, unknown> | undefined)?.configPath).toBe(configPathB)
    expect(replaced.updated[0]?.profileRevision).toBe(3)

    // Case 2: imported snapshot omits configPath -> clears local configPath rather than leaving stale -F.
    const withoutConfig = entryOf(makeProfile({
      connectionId: targetId,
      ssh: { target: 'alpha.example.com', port: 22, authMethod: 'agent' },
      local: { port: 41061 },
    }))
    const cleared = await resolveProfileTransferImport(envelopeOf([withoutConfig]), storeOf([existing]), {
      ...createTestFactories(),
      now: NOW_LATER,
      decisions: { [targetId]: 'update' },
    })
    const clearedSsh = cleared.updated[0]?.ssh as Record<string, unknown> | undefined
    expect(clearedSsh).toBeDefined()
    expect(clearedSsh !== undefined && 'configPath' in clearedSsh).toBe(false)
    expect(cleared.updated[0]?.profileRevision).toBe(3)
    expect(cleared.updated[0]?.local.port).toBe(41061)
    expect(cleared.updated[0]?.createdAt).toBe(NOW_OLD)
  })

  it('keep_both mints new UUID/partition, truly allocates a fresh port, and starts at rev 1', async () => {
    const existing = makeProfile({
      connectionId: uuidFromInt(1),
      local: { port: 41001 },
      ssh: { target: 'alpha.example.com', credentialId: 'local-cred' },
      profileRevision: 6,
    })
    // Imported original port 41999 is FREE locally; keep_both must still allocate a fresh port via allocator.
    const imported = makeProfile({
      connectionId: existing.connectionId,
      local: { port: 41999 },
      displayName: '远端同名配置',
    })

    let uuidCalls = 0
    const uuidSequence = [
      existing.connectionId, // collides with existing ID -> skipped by bounded retry
      uuidFromInt(555),      // collides with a later new entry's original ID in the same batch -> skipped
      uuidFromInt(777),      // unique -> chosen
    ]
    const result = await resolveProfileTransferImport(
      envelopeOf([
        entryOf(imported),
        entryOf(makeProfile({
          connectionId: uuidFromInt(555),
          ssh: { target: 'other-new.example.com' },
          local: { port: 42060 },
        })),
      ]),
      storeOf([existing]),
      {
        createConnectionId: () => uuidSequence[uuidCalls++] ?? uuidFromInt(999),
        allocateLocalPort: () => 52001,
        now: NOW_LATER,
        decisions: { [existing.connectionId]: 'keep_both' },
      },
    )

    expect(result.copied).toHaveLength(1)
    expect(result.added).toHaveLength(1)
    expect(result.updated).toHaveLength(0)
    const copy = result.copied[0]
    expect(copy?.connectionId).toBe(uuidFromInt(777))
    expect(copy?.connectionId).not.toBe(existing.connectionId)
    expect(copy?.partitionKey).toBe(derivePartitionKey(uuidFromInt(777)))
    expect(copy?.local.port).toBe(52001)
    expect(copy?.profileRevision).toBe(1)
    expect(copy?.createdAt).toBe(NOW_LATER)
    expect(copy?.updatedAt).toBe(NOW_LATER)
    expect(copy && 'credentialId' in copy.ssh).toBe(false)
    expect(result.profiles.find((p) => p.connectionId === existing.connectionId)).toEqual(existing)
    const newItem = result.added[0]
    expect(newItem?.connectionId).toBe(uuidFromInt(555))
    expect(newItem?.local.port).toBe(42060)
  })

  it('sameAddress only warns and never merges into or overwrites the existing profile', async () => {
    const existing = makeProfile({
      connectionId: uuidFromInt(1),
      displayName: '本机原配置',
      ssh: { target: 'shared.example.com', port: 2222 },
      remote: { host: '127.0.0.1', port: 3080 },
      local: { port: 41001 },
    })
    const incomingId = uuidFromInt(20)
    const incoming = makeProfile({
      connectionId: incomingId,
      displayName: '外部同地址新配置',
      ssh: { target: 'shared.example.com', port: 2222 },
      remote: { host: '127.0.0.1', port: 3080 },
      local: { port: 41020 },
    })

    const envelope = envelopeOf([entryOf(incoming)])
    const preview = previewProfileTransfer(envelope, [existing])
    expect(preview.items[0]?.sameAddress).toBe(true)
    expect(preview.items[0]?.categories).toEqual(['new', 'sameAddress'])

    const result = await resolveProfileTransferImport(envelope, storeOf([existing]), {
      ...createTestFactories(),
      now: NOW_LATER,
      preview,
    })
    expect(result.added).toHaveLength(1)
    expect(result.updated).toHaveLength(0)
    expect(result.profiles).toHaveLength(2)
    expect(result.profiles[0]).toEqual(existing)
    expect(result.profiles[1]?.connectionId).toBe(incomingId)
    expect(result.profiles[1]?.displayName).toBe('外部同地址新配置')
  })

  it('requires explicit reassign or skip for new port conflicts and resolves them safely', async () => {
    const existing = makeProfile({
      connectionId: uuidFromInt(1),
      local: { port: 41001 },
    })
    const conflictId = uuidFromInt(30)
    const conflicting = entryOf(makeProfile({
      connectionId: conflictId,
      ssh: { target: 'conflict.example.com' },
      local: { port: 41001 },
    }))
    const validNew = entryOf(makeProfile({
      connectionId: uuidFromInt(31),
      ssh: { target: 'free.example.com' },
      local: { port: 41031 },
    }))
    const envelope = envelopeOf([validNew, conflicting])
    const store = storeOf([existing])
    const preview = previewProfileTransfer(envelope, [existing])

    const unresolved = await captureAsyncError(resolveProfileTransferImport(envelope, store, {
      ...createTestFactories(),
      now: NOW_LATER,
    }))
    expect(unresolved.code).toBe('transfer_decision_required')

    const unresolvedWithPreview = await captureAsyncError(resolveProfileTransferImport(envelope, store, {
      ...createTestFactories(),
      now: NOW_LATER,
      preview,
    }))
    expect(unresolvedWithPreview.code).toBe('transfer_decision_required')

    const explicitAdd = await captureAsyncError(resolveProfileTransferImport(envelope, store, {
      ...createTestFactories(),
      now: NOW_LATER,
      decisions: { [conflictId]: 'add' },
    }))
    expect(explicitAdd.code).toBe('transfer_port_conflict')

    const skipped = await resolveProfileTransferImport(envelope, store, {
      ...createTestFactories(),
      now: NOW_LATER,
      decisions: { [conflictId]: 'skip' },
    })
    expect(skipped.changed).toBe(true) // validNew is added
    expect(skipped.added).toHaveLength(1)
    expect(skipped.skippedConnectionIds).toEqual([conflictId])
    expect(skipped.skipped).toEqual([]) // new skipped entry has no local profile
    expect(skipped.profiles.some((p) => p.connectionId === conflictId)).toBe(false)

    const reassigned = await resolveProfileTransferImport(envelope, store, {
      ...createTestFactories([41001, 51007]),
      now: NOW_LATER,
      preview,
      decisions: { [conflictId]: 'reassign' },
    })
    expect(reassigned.added).toHaveLength(2)
    const reassignProfile = reassigned.added.find((p) => p.connectionId === conflictId)
    expect(reassignProfile?.local.port).toBe(51007) // skipped busy 41001 from allocator
    expect(reassignProfile?.connectionId).toBe(conflictId) // new ID preserved on reassign
    expect(reassignProfile?.partitionKey).toBe(derivePartitionKey(conflictId))
    expect(reassigned.profiles[0]).toEqual(existing)
  })

  it('rejects invalid decisions and stale or mismatched previews with stable error codes', async () => {
    const existing = makeProfile({ connectionId: uuidFromInt(1) })
    const sameIdEnvelope = envelopeOf([entryOf(existing)])
    const newEnvelope = envelopeOf([entryOf(makeProfile({
      connectionId: uuidFromInt(2),
      local: { port: 41002 },
    }))])
    const factories = createTestFactories()

    for (const decision of ['add', 'reassign', 'bogus'] as const) {
      const err = await captureAsyncError(resolveProfileTransferImport(sameIdEnvelope, storeOf([existing]), {
        ...factories,
        decisions: { [existing.connectionId]: decision as ProfileTransferDecision },
      }))
      expect(err.code).toBe('transfer_invalid_decision')
      expect(err.message).toBe('transfer_invalid_decision')
    }

    for (const decision of ['update', 'keep_both'] as const) {
      const err = await captureAsyncError(resolveProfileTransferImport(newEnvelope, storeOf([existing]), {
        ...factories,
        decisions: { [uuidFromInt(2)]: decision },
      }))
      expect(err.code).toBe('transfer_invalid_decision')
    }

    const unknownTargetErr = await captureAsyncError(resolveProfileTransferImport(newEnvelope, storeOf([existing]), {
      ...factories,
      decisions: { [uuidFromInt(999)]: 'skip' },
    }))
    expect(unknownTargetErr.code).toBe('transfer_invalid_decision')
    expect(JSON.stringify(unknownTargetErr.issues)).not.toContain(uuidFromInt(999))

    // Stale preview: store profile changed (updatedAt / revision) after preview was taken.
    const freshPreview = previewProfileTransfer(newEnvelope, [existing])
    const changedStore = storeOf([
      makeProfile({ connectionId: existing.connectionId, displayName: '并发修改', updatedAt: NOW_LATER }),
    ])
    const staleErr = await captureAsyncError(resolveProfileTransferImport(newEnvelope, changedStore, {
      ...factories,
      now: NOW_LATER,
      preview: freshPreview,
    }))
    expect(staleErr.code).toBe('transfer_stale_preview')

    // Wrong envelope for the preview.
    const otherEnvelope = envelopeOf([entryOf(makeProfile({
      connectionId: uuidFromInt(3),
      local: { port: 41003 },
    }))])
    const wrongEnvelopeErr = await captureAsyncError(resolveProfileTransferImport(otherEnvelope, storeOf([existing]), {
      ...factories,
      now: NOW_LATER,
      preview: freshPreview,
    }))
    expect(wrongEnvelopeErr.code).toBe('transfer_stale_preview')

    // Valid fresh preview succeeds.
    const ok = await resolveProfileTransferImport(newEnvelope, storeOf([existing]), {
      ...factories,
      now: NOW_LATER,
      preview: freshPreview,
    })
    expect(ok.added).toHaveLength(1)
  })

  it('rejects invalid factories cleanly and never mutates frozen inputs', async () => {
    const existing = makeProfile({ connectionId: uuidFromInt(1) })
    const copyInput = entryOf(existing)
    const frozenStore = deepFreeze(storeOf([existing]))
    const frozenEnvelope = deepFreeze(envelopeOf([copyInput]))
    const storeSnapshot = structuredClone(frozenStore)

    const result = await resolveProfileTransferImport(frozenEnvelope, frozenStore, {
      ...createTestFactories([52010]),
      now: NOW_LATER,
      decisions: { [existing.connectionId]: 'keep_both' },
    })
    expect(result.copied).toHaveLength(1)
    expect(frozenStore).toEqual(storeSnapshot)

    const badUuid = await captureAsyncError(resolveProfileTransferImport(frozenEnvelope, frozenStore, {
      createConnectionId: () => 'not-a-canonical-uuid',
      allocateLocalPort: () => 52011,
      decisions: { [existing.connectionId]: 'keep_both' },
    }))
    expect(badUuid.code).toBe('profile_invalid')

    const badPort = await captureAsyncError(resolveProfileTransferImport(frozenEnvelope, frozenStore, {
      createConnectionId: () => uuidFromInt(2001),
      allocateLocalPort: () => 99999,
      decisions: { [existing.connectionId]: 'keep_both' },
    }))
    expect(badPort.code).toBe('local_port_allocation_failed')
  })
})

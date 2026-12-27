import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  MOBILE_TRANSCRIPT_CACHE_LIMIT,
  MOBILE_TRANSCRIPT_LATEST_LIMIT,
  buildCachedMobileTranscript,
  dedupeAndSortMobileMessages,
  latestMobileTranscriptMessages,
  mergeMobileMessageWindow,
  mobileAccountScope,
  normalizeMobileHomeInput,
} from '@shared/lib/mobile-cache';
import type {
  MobileHomeCacheInput,
  MobileTranscriptIdentity,
} from '@shared/lib/mobile-cache';
import type {
  MobileAccessOverview,
  MobileDesktopAccess,
  MobileMessage,
  MobileOwnedDevice,
  MobileOwnedDeviceList,
  MobileSession,
  MobileTranscript,
  StoredMobileSession,
} from '@shared/types/mobile';

import {
  MobileCacheRepository,
  nextMobileCacheWriteGeneration,
  type MobileCacheBindValue,
  type MobileCacheDatabase,
} from './mobile-cache';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function storedSession(overrides: Partial<StoredMobileSession> = {}): StoredMobileSession {
  return {
    version: 1,
    serverUrl: 'https://dsh.example.com',
    mobileDeviceId: 'mobile-dev-1',
    deviceName: 'iPhone',
    user: { id: 'user-1', email: 'u1@example.com', displayName: 'User One', role: 'member' },
    accessToken: 'ACCESS_TOKEN_SECRET_7f3a91',
    accessTokenExpiresAt: '2027-01-01T00:00:00.000Z',
    refreshToken: 'REFRESH_TOKEN_SECRET_2c8b44',
    refreshTokenExpiresAt: '2027-02-01T00:00:00.000Z',
    ...overrides,
  };
}

function desktop(deviceId: string, overrides: Partial<MobileDesktopAccess> = {}): MobileDesktopAccess {
  return {
    deviceId,
    deviceName: `Desktop ${deviceId}`,
    connectorVersion: '0.4.0',
    online: true,
    availableWorkspaces: [{ id: 'ws-1', name: 'Workspace 1', scopes: ['read', 'prompt'] }],
    availableScopes: ['read', 'prompt'],
    ...overrides,
  };
}

function ownedDevice(deviceId: string, overrides: Partial<MobileOwnedDevice> = {}): MobileOwnedDevice {
  return {
    deviceId,
    deviceName: `Owned ${deviceId}`,
    connectorVersion: '0.4.0',
    status: 'active',
    online: true,
    visibleWorkspaceCount: 1,
    totalWorkspaceCount: 1,
    ...overrides,
  };
}

function sessionItem(
  sessionId: string,
  deviceId = 'desktop-1',
  overrides: Partial<MobileSession> = {},
): MobileSession {
  return {
    sessionId,
    title: `Session ${sessionId}`,
    workspaceId: 'ws-1',
    workspaceName: 'Workspace 1',
    deviceId,
    deviceName: `Desktop ${deviceId}`,
    status: 'idle',
    scopes: ['read', 'prompt'],
    updatedAt: '2026-12-27T12:00:00.000Z',
    ...overrides,
  };
}

function message(seq: number, overrides: Partial<MobileMessage> = {}): MobileMessage {
  return {
    id: `msg-${seq}`,
    seq,
    role: 'assistant',
    text: `message text ${seq}`,
    occurredAt: new Date(Date.UTC(2026, 11, 27, 12, 0, seq)).toISOString(),
    ...overrides,
  };
}

function transcriptOf(
  identity: MobileTranscriptIdentity,
  messages: MobileMessage[],
  overrides: Partial<MobileTranscript> = {},
): MobileTranscript {
  return {
    sessionId: identity.sessionId,
    deviceId: identity.deviceId,
    workspaceId: identity.workspaceId,
    messages,
    hasMore: false,
    active: false,
    ...overrides,
  };
}

function identity(sessionId: string, deviceId = 'desktop-1', workspaceId = 'ws-1'): MobileTranscriptIdentity {
  return { sessionId, deviceId, workspaceId };
}

type Harness = {
  db: MobileCacheDatabase;
  sqlite: DatabaseSync;
  runCalls: { sql: string; params: MobileCacheBindValue[] }[];
  execSql: string[];
  failWhen?: (sql: string, params: MobileCacheBindValue[]) => boolean;
  countRows(table: string, whereSql?: string, params?: MobileCacheBindValue[]): number;
  commitCount(): number;
};

/**
 * Real SQLite engine via Node's built-in node:sqlite, exposing the exact async method
 * contract used from expo-sqlite (including identical BEGIN/COMMIT/ROLLBACK handling).
 * Note: the native expo-sqlite module itself cannot load in Node/tsx.
 */
function createSqliteHarness(fileName = ':memory:'): Harness {
  const sqlite = new DatabaseSync(fileName);
  const runCalls: { sql: string; params: MobileCacheBindValue[] }[] = [];
  const execSql: string[] = [];
  const harness: Harness = {
    db: undefined as unknown as MobileCacheDatabase,
    sqlite,
    runCalls,
    execSql,
    countRows(table, whereSql, params = []) {
      const sql = `SELECT COUNT(*) AS count FROM ${table}${whereSql ? ` WHERE ${whereSql}` : ''}`;
      const row = sqlite.prepare(sql).get(...params) as { count?: number } | undefined;
      return Number(row?.count ?? 0);
    },
    commitCount() {
      return execSql.filter((sql) => sql.trim().toUpperCase() === 'COMMIT').length;
    },
  };
  const db: MobileCacheDatabase = {
    async execAsync(source: string) {
      execSql.push(source);
      sqlite.exec(source);
    },
    async runAsync(source: string, params: MobileCacheBindValue[]) {
      runCalls.push({ sql: source, params: [...params] });
      if (harness.failWhen?.(source, params)) {
        throw new Error('injected SQLite write failure');
      }
      return { ...sqlite.prepare(source).run(...params) };
    },
    async getFirstAsync<T>(source: string, params: MobileCacheBindValue[]) {
      const row = sqlite.prepare(source).get(...params);
      return row ? ({ ...row } as unknown as T) : null;
    },
    async getAllAsync<T>(source: string, params: MobileCacheBindValue[]) {
      return sqlite.prepare(source).all(...params).map((row) => ({ ...row }) as unknown as T);
    },
    async withTransactionAsync(task: () => Promise<void>) {
      // Same control flow as expo-sqlite SQLiteDatabase.withTransactionAsync.
      try {
        await db.execAsync('BEGIN');
        await task();
        await db.execAsync('COMMIT');
      } catch (error) {
        try {
          await db.execAsync('ROLLBACK');
        } catch {
          // Preserve original error.
        }
        throw error;
      }
    },
    async closeAsync() {
      sqlite.close();
    },
  };
  harness.db = db;
  return harness;
}

test('mobileAccountScope separates server and user.id, normalizes URL, and never includes tokens', () => {
  const base = storedSession();
  const scope = mobileAccountScope(base);

  assert.notEqual(mobileAccountScope(storedSession({
    user: { ...base.user, id: 'user-2' },
  })), scope, 'different users on same server must differ');
  assert.notEqual(mobileAccountScope(storedSession({
    serverUrl: 'https://other.example.com',
  })), scope, 'different server hosts must differ');
  assert.notEqual(mobileAccountScope(storedSession({
    serverUrl: 'http://dsh.example.com',
  })), scope, 'http vs https must differ');
  assert.notEqual(mobileAccountScope(storedSession({
    serverUrl: 'https://dsh.example.com:8443',
  })), scope, 'different ports must differ');
  assert.notEqual(mobileAccountScope(storedSession({
    serverUrl: 'https://dsh.example.com/tenant-b',
  })), scope, 'different server base paths must differ');

  assert.equal(
    mobileAccountScope(storedSession({ serverUrl: '  HTTPS://DSH.example.com:443/  ' })),
    scope,
    'equivalent normalized server URLs share one scope',
  );
  assert.equal(mobileAccountScope(storedSession({
    accessToken: 'rotated-access-token-000',
    refreshToken: 'rotated-refresh-token-000',
  })), scope, 'token rotation must not change account scope');

  assert.ok(!scope.includes(base.accessToken));
  assert.ok(!scope.includes(base.refreshToken));

  // Delimiter-like content cannot cause cross-account collisions.
  assert.notEqual(
    mobileAccountScope(storedSession({ serverUrl: 'https://a.example/x|u1', user: { ...base.user, id: 'u2' } })),
    mobileAccountScope(storedSession({ serverUrl: 'https://a.example/x', user: { ...base.user, id: 'u1|u2' } })),
  );
});

test('normalizeMobileHomeInput drops warnings and never mutates frozen input', () => {
  const input = deepFreeze<MobileHomeCacheInput>({
    overview: { desktops: [desktop('dev-2'), desktop('dev-1'), desktop('dev-2', { online: false })] },
    ownedDevices: { devices: [ownedDevice('dev-1'), ownedDevice('dev-3')] },
    sessions: {
      sessions: [
        sessionItem('s-1', 'dev-1', { title: 'old title' }),
        sessionItem('s-2', 'dev-1'),
        sessionItem('s-1', 'dev-1', { title: 'updated title' }),
      ],
      warnings: [{ deviceId: 'dev-9', deviceName: 'Offline PC', code: 'device_offline', message: '桌面离线' }],
    },
  });
  const before = JSON.stringify(input);
  const normalized = normalizeMobileHomeInput(input, 1700000000000);

  assert.deepEqual(normalized.warnings, []);
  assert.deepEqual(normalized.sessions.map((item) => item.title), ['updated title', 'Session s-2']);
  assert.deepEqual(normalized.overview.desktops.map((item) => item.deviceId), ['dev-2', 'dev-1']);
  assert.equal(normalized.overview.desktops[0]?.online, false);
  assert.deepEqual(normalized.ownedDevices.devices.map((item) => item.deviceId), ['dev-1', 'dev-3']);
  assert.equal(normalized.cachedAt, 1700000000000);
  assert.equal(JSON.stringify(input), before, 'input must remain byte-for-byte unchanged');

  const arrayInput = deepFreeze<MobileHomeCacheInput>({
    overview: { desktops: [] },
    ownedDevices: [ownedDevice('d1')],
    sessions: [sessionItem('s1')],
    cachedAt: 42,
  });
  const fromArrays = normalizeMobileHomeInput(arrayInput, 999);
  assert.deepEqual(fromArrays.ownedDevices, { devices: [ownedDevice('d1')] });
  assert.equal(fromArrays.cachedAt, 42);
});

test('message pure helpers dedupe by seq, sort ascending, slice latest 30 and keep 500 cap without mutation', () => {
  const messages: MobileMessage[] = [];
  for (let seq = 40; seq >= 1; seq -= 1) messages.push(message(seq));
  messages.push(message(5, { text: 'updated seq 5' }));
  const frozen = deepFreeze(messages);
  const snapshot = JSON.stringify(frozen);

  const sorted = dedupeAndSortMobileMessages(frozen);
  assert.equal(sorted.length, 40);
  assert.deepEqual(sorted.map((item) => item.seq), Array.from({ length: 40 }, (_, index) => index + 1));
  assert.equal(sorted.find((item) => item.seq === 5)?.text, 'updated seq 5', 'later duplicate seq wins');

  const latest = latestMobileTranscriptMessages(frozen);
  assert.equal(latest.length, MOBILE_TRANSCRIPT_LATEST_LIMIT);
  assert.deepEqual(latest.map((item) => item.seq), Array.from({ length: 30 }, (_, index) => index + 11));

  const merged = mergeMobileMessageWindow(
    Array.from({ length: 480 }, (_, index) => message(index + 1)),
    Array.from({ length: 60 }, (_, index) => message(index + 471)),
  );
  assert.equal(merged.length, MOBILE_TRANSCRIPT_CACHE_LIMIT);
  assert.equal(merged[0]?.seq, 31);
  assert.equal(merged[merged.length - 1]?.seq, 530);

  const id = identity('s-window', 'dev-window', 'ws-1');
  const state: Omit<MobileTranscript, 'messages'> = {
    sessionId: id.sessionId,
    deviceId: id.deviceId,
    workspaceId: id.workspaceId,
    hasMore: true,
    nextCursor: '10',
    active: true,
    turnEndSeq: 38,
    truncated: true,
    expertRejected: { reason: 'legacy', at: 12345 },
  };
  const cached = buildCachedMobileTranscript(state, frozen, 555);
  assert.equal(cached.allMessages.length, 40);
  assert.equal(cached.transcript.messages.length, 30);
  assert.equal(cached.transcript.messages[0]?.seq, 11);
  assert.equal(cached.transcript.messages[29]?.seq, 40);
  assert.equal(cached.transcript.hasMore, true);
  assert.equal(cached.transcript.nextCursor, '10');
  assert.equal(cached.transcript.active, true);
  assert.equal(cached.transcript.turnEndSeq, 38);
  assert.equal(cached.transcript.truncated, true);
  assert.deepEqual(cached.transcript.expertRejected, { reason: 'legacy', at: 12345 });
  assert.equal(cached.cachedAt, 555);
  assert.notEqual(cached.transcript.messages, cached.allMessages, 'latest window is a separate array');
  cached.transcript.messages.pop();
  assert.equal(cached.allMessages.length, 40, 'mutating transcript.messages does not alter allMessages');
  assert.equal(JSON.stringify(frozen), snapshot, 'frozen input messages not mutated');
});

function sampleHomeInput(): MobileHomeCacheInput {
  return {
    overview: { desktops: [desktop('desktop-1'), desktop('desktop-2')] },
    ownedDevices: { devices: [ownedDevice('desktop-1')] },
    sessions: {
      sessions: [sessionItem('session-a', 'desktop-1'), sessionItem('session-b', 'desktop-2')],
      warnings: [{ deviceId: 'desktop-2', deviceName: 'Desktop desktop-2', code: 'timeout', message: '超时' }],
    },
    cachedAt: 1_700_000_000_000,
  };
}

test('repository initializes WAL/user_version=1 once and persists/reads/replaces home per account with SQL params', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  let openerCalls = 0;
  const repo = new MobileCacheRepository({
    openDatabase: async () => {
      openerCalls += 1;
      return harness.db;
    },
    now: () => 1_700_000_000_999,
  });

  const scopeA = mobileAccountScope(storedSession({ serverUrl: 'https://a.example', user: { ...storedSession().user, id: 'ua' } }));
  const scopeB = mobileAccountScope(storedSession({ serverUrl: 'https://b.example', user: { ...storedSession().user, id: 'ub' } }));

  assert.equal(await repo.readHome(scopeA), null, 'never-cached account returns null');

  await repo.writeHome(scopeA, sampleHomeInput());
  await repo.writeHome(scopeB, {
    overview: { desktops: [desktop('desktop-B')] },
    ownedDevices: [ownedDevice('desktop-B')],
    sessions: [sessionItem('session-b-only', 'desktop-B')],
  });
  assert.equal(openerCalls, 1, 'database opener memoized across operations');
  assert.equal(
    harness.sqlite.prepare('PRAGMA user_version').get()?.['user_version'],
    1,
    'PRAGMA user_version set to 1',
  );

  const homeA = await repo.readHome(scopeA);
  assert.ok(homeA);
  assert.deepEqual(homeA.warnings, [], 'cached home never restores stale warnings');
  assert.deepEqual(homeA.overview.desktops.map((d) => d.deviceId), ['desktop-1', 'desktop-2']);
  assert.deepEqual(homeA.ownedDevices.devices.map((d) => d.deviceId), ['desktop-1']);
  assert.deepEqual(homeA.sessions.map((s) => s.sessionId), ['session-a', 'session-b']);
  assert.equal(homeA.cachedAt, 1_700_000_000_000);

  // Replace scopeA snapshot dropping revoked desktop-2, owned device and session-b.
  await repo.writeHome(scopeA, {
    overview: { desktops: [desktop('desktop-1')] },
    ownedDevices: { devices: [] },
    sessions: [sessionItem('session-a', 'desktop-1', { title: 'Renamed' })],
  });
  const updatedA = await repo.readHome(scopeA);
  assert.ok(updatedA);
  assert.deepEqual(updatedA.overview.desktops.map((d) => d.deviceId), ['desktop-1']);
  assert.deepEqual(updatedA.ownedDevices.devices, []);
  assert.deepEqual(updatedA.sessions.map((s) => s.title), ['Renamed']);
  assert.equal(updatedA.cachedAt, 1_700_000_000_999);
  assert.deepEqual(updatedA.warnings, []);

  const homeB = await repo.readHome(scopeB);
  assert.deepEqual(homeB?.sessions.map((s) => s.sessionId), ['session-b-only'], 'other account unaffected');
  assert.equal(harness.countRows('mobile_cache_devices', 'account_scope = ? AND device_id = ?', [scopeA, 'desktop-2']), 0);

  // SQL-injection-looking strings round-trip through bound parameters safely.
  const trickyScope = scopeA + "'; DROP TABLE mobile_cache_home; --";
  const trickyId = "dev-' OR 1=1 --";
  await repo.writeHome(trickyScope, {
    overview: { desktops: [desktop(trickyId)] },
    ownedDevices: [ownedDevice(trickyId)],
    sessions: [sessionItem("s-'1", trickyId)],
  });
  const trickyHome = await repo.readHome(trickyScope);
  assert.equal(trickyHome?.overview.desktops[0]?.deviceId, trickyId);
  assert.equal(trickyHome?.sessions[0]?.sessionId, "s-'1");
  assert.notEqual(await repo.readHome(scopeA), null, 'injection attempt did not drop or alter real tables');
});

test('repository transcript write/read returns latest 30 plus full window, preserves state, caps at 500, isolates accounts/devices/sessions', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  let nowValue = 1_700_000_100_000;
  const repo = new MobileCacheRepository({
    openDatabase: async () => harness.db,
    now: () => nowValue,
  });

  const session = storedSession();
  const scopeA = mobileAccountScope(session);
  const scopeB = mobileAccountScope({ ...session, user: { ...session.user, id: 'other-user' } });
  const idA = identity('shared-session-id', 'desktop-1', 'ws-1');
  const idOtherDevice = identity('shared-session-id', 'desktop-2', 'ws-1');
  const idOtherSession = identity('session-2', 'desktop-1', 'ws-1');

  assert.equal(await repo.readTranscript(scopeA, idA), null);

  // Initial latest window: seq 71..100, ascending check with shuffled input.
  const initialMessages = Array.from({ length: 30 }, (_, i) => message(100 - i)).reverse();
  const firstWrite = deepFreeze(transcriptOf(idA, [
    ...initialMessages,
    message(75, { text: 'duplicate seq 75 from stream refresh' }),
  ], {
    hasMore: true,
    nextCursor: '71',
    active: true,
    turnEndSeq: 99,
    expertRejected: { reason: 'ambiguous', at: 777 },
  }));
  const beforeSnapshot = JSON.stringify(firstWrite);
  await repo.writeTranscript(scopeA, firstWrite, 'cursor-v1-through-100');
  assert.equal(JSON.stringify(firstWrite), beforeSnapshot, 'writeTranscript must not mutate input');

  const cached1 = await repo.readTranscript(scopeA, idA);
  assert.ok(cached1);
  assert.equal(cached1.allMessages.length, 30);
  assert.equal(cached1.transcript.messages.length, 30);
  assert.equal(cached1.transcript.messages[0]?.seq, 71);
  assert.equal(cached1.transcript.messages[29]?.seq, 100);
  assert.equal(cached1.transcript.messages.find((m) => m.seq === 75)?.text, 'duplicate seq 75 from stream refresh');
  assert.equal(cached1.transcript.hasMore, true);
  assert.equal(cached1.transcript.nextCursor, '71');
  assert.equal(cached1.transcript.active, true);
  assert.equal(cached1.transcript.turnEndSeq, 99);
  assert.deepEqual(cached1.transcript.expertRejected, { reason: 'ambiguous', at: 777 });
  assert.equal(cached1.cachedAt, nowValue);
  assert.equal(await repo.readSyncCursor(scopeA, idA), 'cursor-v1-through-100');

  // Older page write (seq 41..70) merges into cache window without overwriting newer seq 75 text.
  nowValue += 5000;
  await repo.writeTranscript(scopeA, transcriptOf(idA, Array.from({ length: 30 }, (_, i) => message(41 + i)), {
    hasMore: true,
    nextCursor: '41',
  }));
  const cached2 = await repo.readTranscript(scopeA, idA);
  assert.ok(cached2);
  assert.equal(cached2.allMessages.length, 60);
  assert.deepEqual(cached2.allMessages.map((m) => m.seq), Array.from({ length: 60 }, (_, i) => i + 41));
  assert.deepEqual(cached2.transcript.messages.map((m) => m.seq), Array.from({ length: 30 }, (_, i) => i + 71));
  const latestSeqs = new Set(cached2.transcript.messages.map((m) => m.seq));
  const older = cached2.allMessages.filter((m) => !latestSeqs.has(m.seq));
  assert.deepEqual(older.map((m) => m.seq), Array.from({ length: 30 }, (_, i) => i + 41), 'UI older/latest split works');
  assert.equal(cached2.transcript.hasMore, true);
  assert.equal(cached2.transcript.nextCursor, '41');
  assert.equal(cached2.transcript.active, false, 'state upserted from last write');
  assert.equal(cached2.cachedAt, nowValue);
  assert.equal(await repo.readSyncCursor(scopeA, idA), 'cursor-v1-through-100', 'older history writes keep the forward sync cursor');

  // Isolation across account, device and session (same sessionId shared across devices/accounts).
  await repo.writeTranscript(scopeB, transcriptOf(idA, [message(999)], { hasMore: false }));
  await repo.writeTranscript(scopeA, transcriptOf(idOtherDevice, [message(888)]));
  await repo.writeTranscript(scopeA, transcriptOf(idOtherSession, [message(777)]));
  assert.equal((await repo.readTranscript(scopeB, idA))?.allMessages.length, 1);
  assert.equal((await repo.readTranscript(scopeA, idOtherDevice))?.allMessages[0]?.seq, 888);
  assert.equal((await repo.readTranscript(scopeA, idOtherSession))?.allMessages[0]?.seq, 777);
  assert.equal((await repo.readTranscript(scopeA, idA))?.allMessages.length, 60);

  // Retention cap: keep 500 highest seqs in DB per session, even across multiple writes.
  await repo.writeTranscript(scopeA, transcriptOf(idA, Array.from({ length: 450 }, (_, i) => message(i + 1))));
  await repo.writeTranscript(scopeA, transcriptOf(idA, Array.from({ length: 150 }, (_, i) => message(451 + i))));
  const capped = await repo.readTranscript(scopeA, idA);
  assert.ok(capped);
  assert.equal(capped.allMessages.length, MOBILE_TRANSCRIPT_CACHE_LIMIT);
  assert.equal(capped.allMessages[0]?.seq, 101);
  assert.equal(capped.allMessages[capped.allMessages.length - 1]?.seq, 600);
  assert.equal(capped.transcript.messages.length, MOBILE_TRANSCRIPT_LATEST_LIMIT);
  assert.equal(capped.transcript.messages[0]?.seq, 571);
  assert.equal(
    harness.countRows('mobile_cache_messages', 'account_scope = ? AND device_id = ? AND session_id = ?', [scopeA, idA.deviceId, idA.sessionId]),
    500,
    'oldest rows physically pruned from SQLite table',
  );

  // Empty transcript still has state row -> non-null result; never-seen session returns null.
  await repo.writeTranscript(scopeA, transcriptOf(identity('empty-session', 'desktop-1'), [], { active: true }));
  const emptyCached = await repo.readTranscript(scopeA, identity('empty-session', 'desktop-1'));
  assert.ok(emptyCached);
  assert.deepEqual(emptyCached.allMessages, []);
  assert.deepEqual(emptyCached.transcript.messages, []);
  assert.equal(emptyCached.transcript.active, true);
  assert.equal(await repo.readTranscript(scopeA, identity('never-seen')), null);
});

test('generation guards reject stale writes and projection replacement is atomic', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository({ openDatabase: async () => harness.db });
  const scope = mobileAccountScope(storedSession());
  const id = identity('session-versioned');

  await repo.writeTranscript(scope, transcriptOf(id, [message(1)]), 'cursor-1', { accountGeneration: 1, generation: 1 });
  await repo.writeTranscript(scope, transcriptOf(id, [message(0)]), 'cursor-old', {
    accountGeneration: 0,
    generation: 0,
    replace: true,
  });
  assert.deepEqual((await repo.readTranscript(scope, id))?.allMessages.map((item) => item.seq), [1]);

  await repo.writeTranscript(scope, transcriptOf(id, [message(2), message(3)]), 'cursor-3', {
    accountGeneration: 1,
    generation: 2,
    replace: true,
  });
  assert.deepEqual((await repo.readTranscript(scope, id))?.allMessages.map((item) => item.seq), [2, 3]);
  assert.equal(await repo.readSyncCursor(scope, id), 'cursor-3');

  await repo.clearTranscript(scope, id, 3);
  await repo.writeTranscript(scope, transcriptOf(id, [message(2)]), 'cursor-stale', {
    accountGeneration: 1,
    generation: 2,
  });
  assert.equal(await repo.readTranscript(scope, id), null);

  await repo.writeHome(scope, { overview: { desktops: [] }, ownedDevices: { devices: [] }, sessions: [] }, 4);
  await repo.clearAccount(scope, 5);
  await repo.writeHome(scope, { overview: { desktops: [desktop('stale-desktop')] }, ownedDevices: { devices: [] }, sessions: [] }, 4);
  await repo.writeTranscript(scope, transcriptOf(id, [message(4)]), 'cursor-stale-account', {
    accountGeneration: 4,
    generation: 4,
  });
  assert.equal(await repo.readHome(scope), null);
  assert.equal(await repo.readTranscript(scope, id), null);

  await repo.writeHome(scope, { overview: { desktops: [desktop('fresh-desktop')] }, ownedDevices: { devices: [] }, sessions: [] }, 6);
  await repo.writeTranscript(scope, transcriptOf(id, [message(6)]), 'cursor-6', {
    accountGeneration: 6,
    generation: 6,
  });
  assert.equal((await repo.readHome(scope))?.overview.desktops[0]?.deviceId, 'fresh-desktop');
  assert.deepEqual((await repo.readTranscript(scope, id))?.allMessages.map((item) => item.seq), [6]);

  const reopenedGeneration = nextMobileCacheWriteGeneration();
  await repo.writeTranscript(scope, transcriptOf(id, [message(7)]), 'cursor-7', {
    accountGeneration: 7,
    generation: Math.max(7, reopenedGeneration),
  });
  await repo.clearAccount(scope, 6);
  assert.deepEqual((await repo.readTranscript(scope, id))?.allMessages.map((item) => item.seq), [6, 7]);
  assert.ok(nextMobileCacheWriteGeneration() > reopenedGeneration, 'remount generations stay monotonic');
});

test('clearTranscript deletes only that session transcript/messages/sync cursor in a transaction and rolls back on failure', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository({ openDatabase: async () => harness.db });

  const scopeA = 'scope-A';
  const scopeB = 'scope-B';
  const target = identity('s-target', 'dev-1', 'ws-1');
  const sibling = identity('s-sibling', 'dev-1', 'ws-1');
  const otherDeviceSameSession = identity('s-target', 'dev-2', 'ws-1');

  await repo.writeHome(scopeA, sampleHomeInput());
  await repo.writeTranscript(scopeA, transcriptOf(target, [message(1), message(2)]));
  await repo.writeTranscript(scopeA, transcriptOf(sibling, [message(10)]));
  await repo.writeTranscript(scopeA, transcriptOf(otherDeviceSameSession, [message(20)]));
  await repo.writeTranscript(scopeB, transcriptOf(target, [message(30)]));
  await repo.writeSyncCursor(scopeA, target, 'cursor-A-target');
  await repo.writeSyncCursor(scopeA, sibling, 'cursor-A-sibling');
  await repo.writeSyncCursor(scopeA, otherDeviceSameSession, 'cursor-A-dev2');
  await repo.writeSyncCursor(scopeB, target, 'cursor-B-target');

  assert.equal(await repo.readSyncCursor(scopeA, target), 'cursor-A-target');
  await repo.writeSyncCursor(scopeA, target, 'cursor-A-target-updated');
  assert.equal(await repo.readSyncCursor(scopeA, target), 'cursor-A-target-updated');
  await repo.writeSyncCursor(scopeA, target, null);
  assert.equal(await repo.readSyncCursor(scopeA, target), null);
  await repo.writeSyncCursor(scopeA, target, 'cursor-A-target');

  // Rollback on mid-transaction failure: fail on 3rd DELETE (sync_cursors) so prior 2 DELETEs must undo.
  let deleteCount = 0;
  harness.failWhen = (sql) => {
    if (sql.startsWith('DELETE FROM')) {
      deleteCount += 1;
      return deleteCount === 3;
    }
    return false;
  };
  const beforeCommits = harness.commitCount();
  await assert.rejects(repo.clearTranscript(scopeA, target), /injected SQLite write failure/);
  assert.equal(harness.execSql.at(-1)?.trim().toUpperCase(), 'ROLLBACK');
  assert.equal(harness.commitCount(), beforeCommits, 'failed clearTranscript did not commit');
  harness.failWhen = undefined;

  assert.notEqual(await repo.readTranscript(scopeA, target), null, 'rolled back transcript still present');
  assert.equal(
    harness.countRows('mobile_cache_messages', 'account_scope = ? AND session_id = ?', [scopeA, 's-target']),
    3,
    'messages for target and other-device same sessionId survived rollback',
  );
  assert.equal(await repo.readSyncCursor(scopeA, target), 'cursor-A-target');

  // Successful clearTranscript: only target session affected.
  await repo.clearTranscript(scopeA, target);
  assert.equal(await repo.readTranscript(scopeA, target), null);
  assert.equal(await repo.readSyncCursor(scopeA, target), null);
  assert.equal(
    harness.countRows('mobile_cache_messages', 'account_scope = ? AND device_id = ? AND session_id = ?', [scopeA, target.deviceId, target.sessionId]),
    0,
    'target messages physically deleted',
  );
  assert.equal(harness.countRows('mobile_cache_transcripts', 'account_scope = ? AND device_id = ? AND session_id = ?', [scopeA, target.deviceId, target.sessionId]), 0);
  assert.equal(harness.countRows('mobile_cache_sync_cursors', 'account_scope = ? AND device_id = ? AND session_id = ?', [scopeA, target.deviceId, target.sessionId]), 0);

  // Sibling session on same device, same sessionId on other device, other account, and home snapshot all intact.
  assert.equal((await repo.readTranscript(scopeA, sibling))?.allMessages[0]?.seq, 10);
  assert.equal(await repo.readSyncCursor(scopeA, sibling), 'cursor-A-sibling');
  assert.equal((await repo.readTranscript(scopeA, otherDeviceSameSession))?.allMessages[0]?.seq, 20);
  assert.equal(await repo.readSyncCursor(scopeA, otherDeviceSameSession), 'cursor-A-dev2');
  assert.equal((await repo.readTranscript(scopeB, target))?.allMessages[0]?.seq, 30);
  assert.equal(await repo.readSyncCursor(scopeB, target), 'cursor-B-target');
  assert.notEqual(await repo.readHome(scopeA), null, 'clearTranscript must not delete home snapshot');
});

test('clearAccount removes all of that account data including sync cursors, leaves other account intact, and is atomic', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository({ openDatabase: async () => harness.db });
  const id = identity('s1', 'desktop-1', 'ws-1');

  for (const scope of ['account-1', 'account-2']) {
    await repo.writeHome(scope, sampleHomeInput());
    await repo.writeTranscript(scope, transcriptOf(id, [message(1), message(2), message(3)]));
    await repo.writeSyncCursor(scope, id, `cursor-for-${scope}`);
  }

  // Force failure on last table's DELETE inside clearAccount -> whole account clear must roll back.
  harness.failWhen = (sql) => sql.includes('DELETE FROM mobile_cache_sync_cursors');
  await assert.rejects(repo.clearAccount('account-1'), /injected SQLite write failure/);
  harness.failWhen = undefined;
  assert.notEqual(await repo.readHome('account-1'), null, 'rollback preserved home');
  assert.equal((await repo.readTranscript('account-1', id))?.allMessages.length, 3);
  assert.equal(await repo.readSyncCursor('account-1', id), 'cursor-for-account-1');

  await repo.clearAccount('account-1');
  assert.equal(await repo.readHome('account-1'), null);
  assert.equal(await repo.readTranscript('account-1', id), null);
  assert.equal(await repo.readSyncCursor('account-1', id), null);

  const tables = [
    'mobile_cache_home',
    'mobile_cache_devices',
    'mobile_cache_owned_devices',
    'mobile_cache_sessions',
    'mobile_cache_transcripts',
    'mobile_cache_messages',
    'mobile_cache_sync_cursors',
  ];
  for (const table of tables) {
    assert.equal(harness.countRows(table, 'account_scope = ?', ['account-1']), 0, `${table} cleared for account-1`);
  }

  // Other account fully intact.
  assert.notEqual(await repo.readHome('account-2'), null);
  assert.equal((await repo.readTranscript('account-2', id))?.allMessages.length, 3);
  assert.equal(await repo.readSyncCursor('account-2', id), 'cursor-for-account-2');
});

test('no access or refresh token is persisted in any table or bound SQL parameter', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository({ openDatabase: async () => harness.db });
  const session = storedSession();
  const scope = mobileAccountScope(session); // pass full StoredMobileSession structurally
  const id = identity('sec-session', 'desktop-1', 'ws-1');

  await repo.writeHome(scope, sampleHomeInput());
  await repo.writeTranscript(scope, transcriptOf(id, [message(1, { text: 'normal user message' })]));
  await repo.writeSyncCursor(scope, id, 'opaque-sync-cursor-123');

  const persistedDump: Record<string, unknown> = {};
  for (const table of [
    'mobile_cache_home',
    'mobile_cache_devices',
    'mobile_cache_owned_devices',
    'mobile_cache_sessions',
    'mobile_cache_transcripts',
    'mobile_cache_messages',
    'mobile_cache_sync_cursors',
  ]) {
    persistedDump[table] = harness.sqlite.prepare(`SELECT * FROM ${table}`).all();
  }
  const serializedDb = JSON.stringify(persistedDump);
  const serializedParams = JSON.stringify(harness.runCalls);
  for (const secret of [session.accessToken, session.refreshToken]) {
    assert.ok(!serializedDb.includes(secret), `token must not appear in any SQLite cell: ${secret}`);
    assert.ok(!serializedParams.includes(secret), `token must not appear in bound SQL params: ${secret}`);
  }

  // Check schema columns contain no token fields.
  for (const table of Object.keys(persistedDump)) {
    const columns = harness.sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    for (const column of columns) {
      assert.ok(!column.name.toLowerCase().includes('token'), `unexpected token column ${table}.${column.name}`);
    }
  }
});

test('concurrent writes on one connection serialize cleanly without nested BEGIN transactions', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository({ openDatabase: async () => harness.db });
  const scope = 'concurrent-scope';
  const id = identity('concurrent-session', 'desktop-1', 'ws-1');

  const tasks: Promise<unknown>[] = [];
  for (let i = 0; i < 25; i += 1) {
    tasks.push(repo.writeTranscript(scope, transcriptOf(id, [message(i + 1)], { active: i % 2 === 0 })));
    tasks.push(repo.writeSyncCursor(scope, id, `cursor-${i}`));
    if (i % 5 === 0) {
      tasks.push(repo.writeHome(scope, { overview: { desktops: [desktop(`d-${i}`)] }, ownedDevices: [], sessions: [] }));
    }
    tasks.push(repo.readTranscript(scope, id));
  }
  await Promise.all(tasks);
  const finalTranscript = await repo.readTranscript(scope, id);
  assert.equal(finalTranscript?.allMessages.length, 25);
  assert.ok(harness.execSql.includes('BEGIN'));
});

test('file-backed SQLite database runs in real WAL mode and persists across repository close/reopen', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mobile-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'cache.db');
  const scope = 'file-scope';
  const id = identity('file-session', 'desktop-1', 'ws-1');

  const first = createSqliteHarness(file);
  const repo1 = new MobileCacheRepository({ openDatabase: async () => first.db });
  await repo1.writeHome(scope, sampleHomeInput());
  await repo1.writeTranscript(scope, transcriptOf(id, [message(5), message(4)], { hasMore: true, nextCursor: '4' }));
  assert.equal(first.sqlite.prepare('PRAGMA journal_mode').get()?.['journal_mode'], 'wal');
  assert.equal(first.sqlite.prepare('PRAGMA user_version').get()?.['user_version'], 1);
  await repo1.close();

  const second = createSqliteHarness(file);
  const repo2 = new MobileCacheRepository({ openDatabase: async () => second.db });
  t.after(() => void repo2.close());
  const home = await repo2.readHome(scope);
  const transcript = await repo2.readTranscript(scope, id);
  assert.deepEqual(home?.sessions.map((s) => s.sessionId), ['session-a', 'session-b']);
  assert.deepEqual(transcript?.allMessages.map((m) => m.seq), [4, 5]);
  assert.equal(transcript?.transcript.nextCursor, '4');
  assert.equal(transcript?.transcript.hasMore, true);
});

test('in-memory home input from MobileOverview style types typechecks and round-trips (MobileAccessOverview / MobileOwnedDeviceList shapes)', async (t) => {
  const harness = createSqliteHarness();
  t.after(() => void harness.db.closeAsync?.());
  const repo = new MobileCacheRepository(async () => harness.db); // opener-function constructor shorthand
  const overview: MobileAccessOverview = { desktops: [desktop('d1')] };
  const owned: MobileOwnedDeviceList = { devices: [ownedDevice('d1')] };
  const listSessions: MobileSession[] = [sessionItem('s1', 'd1')];
  await repo.writeHome('scope-x', { overview, ownedDevices: owned, sessions: listSessions });
  const read = await repo.readHome('scope-x');
  assert.deepEqual(read?.overview, overview);
  assert.deepEqual(read?.ownedDevices, owned);
  assert.deepEqual(read?.sessions, listSessions);
});

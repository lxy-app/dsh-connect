import {
  MOBILE_CACHE_DATABASE_NAME,
  MOBILE_CACHE_SCHEMA_VERSION,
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
  CachedMobileHome,
  CachedMobileTranscript,
  MobileHomeCacheInput,
  MobileTranscriptIdentity,
} from '@shared/lib/mobile-cache';
import type {
  MobileDesktopAccess,
  MobileExpertRejection,
  MobileMessage,
  MobileOwnedDevice,
  MobileSession,
  MobileTranscript,
} from '@shared/types/mobile';
import type { SQLiteDatabase } from 'expo-sqlite';

export {
  MOBILE_CACHE_DATABASE_NAME,
  MOBILE_CACHE_SCHEMA_VERSION,
  MOBILE_TRANSCRIPT_CACHE_LIMIT,
  MOBILE_TRANSCRIPT_LATEST_LIMIT,
  buildCachedMobileTranscript,
  dedupeAndSortMobileMessages,
  latestMobileTranscriptMessages,
  mergeMobileMessageWindow,
  mobileAccountScope,
  normalizeMobileHomeInput,
};
export type {
  CachedHome,
  CachedMobileHome,
  CachedMobileTranscript,
  CachedTranscript,
  MobileHomeCacheInput,
  MobileTranscriptIdentity,
} from '@shared/lib/mobile-cache';

export type MobileCacheBindValue = string | number | null;

/**
 * Minimal structural subset of expo-sqlite's SQLiteDatabase used by this repository.
 * Real SQLiteDatabase instances and test adapters both satisfy this contract.
 */
export type MobileCacheDatabase = {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, params: MobileCacheBindValue[]): Promise<unknown>;
  getFirstAsync<T>(source: string, params: MobileCacheBindValue[]): Promise<T | null>;
  getAllAsync<T>(source: string, params: MobileCacheBindValue[]): Promise<T[]>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
  closeAsync?(): Promise<void>;
};

export type MobileCacheDatabaseOpener = () => Promise<MobileCacheDatabase>;

export type MobileCacheRepositoryOptions = {
  /** Injected database opener (used by tests); defaults to lazily importing expo-sqlite. */
  openDatabase?: MobileCacheDatabaseOpener;
  /** SQLite file name used by the default expo-sqlite opener. */
  databaseName?: string;
  /** Clock for cached_at / updated_at timestamps; defaults to Date.now. */
  now?: () => number;
};

const MESSAGE_UPSERT_CHUNK_SIZE = 50;

// Table names are compile-time constants (never user input); all values use `?` bindings.
const ACCOUNT_TABLES = [
  'mobile_cache_home',
  'mobile_cache_devices',
  'mobile_cache_owned_devices',
  'mobile_cache_sessions',
  'mobile_cache_transcripts',
  'mobile_cache_messages',
  'mobile_cache_sync_cursors',
] as const;

const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS mobile_cache_home (
    account_scope TEXT PRIMARY KEY NOT NULL,
    cached_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_devices (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_scope, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_owned_devices (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_scope, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_sessions (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_scope, device_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_transcripts (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    has_more INTEGER NOT NULL,
    next_cursor TEXT,
    active INTEGER NOT NULL,
    turn_end_seq INTEGER,
    truncated INTEGER,
    expert_rejected_json TEXT,
    cached_at INTEGER NOT NULL,
    PRIMARY KEY (account_scope, device_id, session_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_messages (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (account_scope, device_id, session_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS mobile_cache_sync_cursors (
    account_scope TEXT NOT NULL,
    device_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cursor TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (account_scope, device_id, session_id)
  )`,
];

type HomeMetaRow = { cached_at: number };
type PositionedPayloadRow = { payload: string };
type TranscriptStateRow = {
  workspace_id: string;
  has_more: number;
  next_cursor: string | null;
  active: number;
  turn_end_seq: number | null;
  truncated: number | null;
  expert_rejected_json: string | null;
  cached_at: number;
};
type SyncCursorRow = { cursor: string | null };

// Serialize operations per physical database connection: expo-sqlite's withTransactionAsync
// runs plain BEGIN/COMMIT on the shared handle, so overlapping transactions on two callers
// would otherwise nest BEGIN or run reads inside another caller's open transaction.
const connectionQueues = new WeakMap<MobileCacheDatabase, Promise<unknown>>();
const schemaInitializations = new WeakMap<MobileCacheDatabase, Promise<void>>();
const accountWriteGenerations = new Map<string, number>();
const transcriptWriteGenerations = new Map<string, number>();
let mobileCacheOperationGeneration = 0;

/** Process-wide monotonic operation id; remains monotonic across screen remounts. */
export function nextMobileCacheWriteGeneration(): number {
  mobileCacheOperationGeneration += 1;
  return mobileCacheOperationGeneration;
}

function allowsGeneration(
  generations: Map<string, number>,
  key: string,
  generation: number | undefined,
): boolean {
  return generation === undefined || generation >= (generations.get(key) ?? Number.MIN_SAFE_INTEGER);
}

function rememberGeneration(generations: Map<string, number>, key: string, generation: number | undefined): void {
  if (generation === undefined) return;
  generations.set(key, Math.max(generation, generations.get(key) ?? Number.MIN_SAFE_INTEGER));
}

function transcriptGenerationKey(scope: string, identity: Pick<MobileTranscriptIdentity, 'deviceId' | 'sessionId'>): string {
  return JSON.stringify([scope, identity.deviceId, identity.sessionId]);
}

function enqueueOnConnection<T>(
  db: MobileCacheDatabase,
  task: () => Promise<T>,
): Promise<T> {
  const previous = connectionQueues.get(db) ?? Promise.resolve();
  const next = previous.then(task, task);
  connectionQueues.set(db, next.then(() => undefined, () => undefined));
  return next;
}

function ensureSchemaInitialized(db: MobileCacheDatabase): Promise<void> {
  const existing = schemaInitializations.get(db);
  if (existing) return existing;
  const pending = initializeSchema(db).catch((error: unknown) => {
    schemaInitializations.delete(db);
    throw error;
  });
  schemaInitializations.set(db, pending);
  return pending;
}

async function initializeSchema(db: MobileCacheDatabase): Promise<void> {
  // journal_mode cannot change inside a transaction; run it before BEGIN.
  await db.execAsync('PRAGMA journal_mode = WAL;');
  const versionRow = await db.getFirstAsync<{ user_version: number }>(
    'PRAGMA user_version',
    [],
  );
  const currentVersion = typeof versionRow?.user_version === 'number'
    ? versionRow.user_version
    : 0;

  await db.withTransactionAsync(async () => {
    for (const statement of SCHEMA_STATEMENTS) {
      await db.execAsync(statement);
    }
    if (currentVersion < MOBILE_CACHE_SCHEMA_VERSION) {
      // SQLite PRAGMA assignments do not accept bound parameters; constant is compile-time only.
      await db.execAsync(`PRAGMA user_version = ${MOBILE_CACHE_SCHEMA_VERSION};`);
    }
  });
}

async function defaultOpenDatabase(databaseName: string): Promise<MobileCacheDatabase> {
  // Lazy dynamic import: keeps native expo-sqlite out of module evaluation in Node tests
  // while Metro still statically bundles the literal module specifier for the app.
  const { openDatabaseAsync } = await import('expo-sqlite');
  const database: SQLiteDatabase = await openDatabaseAsync(databaseName);
  return database;
}

function serializeJson(value: unknown): string {
  return JSON.stringify(value) ?? 'null';
}

function parseStoredJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function parsePayloads<T>(rows: readonly PositionedPayloadRow[]): T[] {
  const result: T[] = [];
  for (const row of rows) {
    const item = parseStoredJson<T>(row.payload);
    if (item !== undefined && item !== null && typeof item === 'object') {
      result.push(item);
    }
  }
  return result;
}

export class MobileCacheRepository {
  private readonly opener: MobileCacheDatabaseOpener;
  private readonly now: () => number;
  private databasePromise: Promise<MobileCacheDatabase> | undefined;
  private closed = false;

  constructor(options: MobileCacheRepositoryOptions | MobileCacheDatabaseOpener = {}) {
    const resolved: MobileCacheRepositoryOptions =
      typeof options === 'function' ? { openDatabase: options } : options;
    const databaseName = resolved.databaseName ?? MOBILE_CACHE_DATABASE_NAME;
    this.opener = resolved.openDatabase ?? (() => defaultOpenDatabase(databaseName));
    this.now = resolved.now ?? (() => Date.now());
  }

  /** Reads cached home snapshot for one account scope, or null when never cached/cleared. */
  async readHome(scope: string): Promise<CachedMobileHome | null> {
    return this.run(async (db) => {
      const meta = await db.getFirstAsync<HomeMetaRow>(
        'SELECT cached_at FROM mobile_cache_home WHERE account_scope = ?',
        [scope],
      );
      if (!meta) return null;

      const desktops = parsePayloads<MobileDesktopAccess>(await db.getAllAsync<PositionedPayloadRow>(
        `SELECT payload FROM mobile_cache_devices
         WHERE account_scope = ? ORDER BY position ASC, device_id ASC`,
        [scope],
      ));
      const ownedDevices = parsePayloads<MobileOwnedDevice>(await db.getAllAsync<PositionedPayloadRow>(
        `SELECT payload FROM mobile_cache_owned_devices
         WHERE account_scope = ? ORDER BY position ASC, device_id ASC`,
        [scope],
      ));
      const sessions = parsePayloads<MobileSession>(await db.getAllAsync<PositionedPayloadRow>(
        `SELECT payload FROM mobile_cache_sessions
         WHERE account_scope = ? ORDER BY position ASC, device_id ASC, session_id ASC`,
        [scope],
      ));

      return {
        overview: { desktops },
        ownedDevices: { devices: ownedDevices },
        sessions,
        warnings: [],
        cachedAt: meta.cached_at,
      };
    });
  }

  /**
   * Atomically replaces this account's home snapshot (access desktops, owned devices and
   * sessions). Rows omitted from the new snapshot (e.g. revoked desktops/sessions) are deleted.
   */
  async writeHome(scope: string, input: MobileHomeCacheInput, generation?: number): Promise<void> {
    const snapshot = normalizeMobileHomeInput(input, this.now());
    await this.run(async (db) => {
      if (!allowsGeneration(accountWriteGenerations, scope, generation)) return;
      await db.withTransactionAsync(async () => {
        await db.runAsync(
          `INSERT INTO mobile_cache_home (account_scope, cached_at) VALUES (?, ?)
           ON CONFLICT(account_scope) DO UPDATE SET cached_at = excluded.cached_at`,
          [scope, snapshot.cachedAt],
        );
        await db.runAsync('DELETE FROM mobile_cache_devices WHERE account_scope = ?', [scope]);
        for (let index = 0; index < snapshot.overview.desktops.length; index += 1) {
          const desktop = snapshot.overview.desktops[index];
          if (!desktop) continue;
          await db.runAsync(
            `INSERT INTO mobile_cache_devices (account_scope, device_id, position, payload)
             VALUES (?, ?, ?, ?)`,
            [scope, desktop.deviceId, index, serializeJson(desktop)],
          );
        }

        await db.runAsync('DELETE FROM mobile_cache_owned_devices WHERE account_scope = ?', [scope]);
        for (let index = 0; index < snapshot.ownedDevices.devices.length; index += 1) {
          const device = snapshot.ownedDevices.devices[index];
          if (!device) continue;
          await db.runAsync(
            `INSERT INTO mobile_cache_owned_devices (account_scope, device_id, position, payload)
             VALUES (?, ?, ?, ?)`,
            [scope, device.deviceId, index, serializeJson(device)],
          );
        }

        await db.runAsync('DELETE FROM mobile_cache_sessions WHERE account_scope = ?', [scope]);
        for (let index = 0; index < snapshot.sessions.length; index += 1) {
          const session = snapshot.sessions[index];
          if (!session) continue;
          await db.runAsync(
            `INSERT INTO mobile_cache_sessions
             (account_scope, device_id, session_id, workspace_id, position, payload)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              scope,
              session.deviceId,
              session.sessionId,
              session.workspaceId,
              index,
              serializeJson(session),
            ],
          );
        }
      });
      rememberGeneration(accountWriteGenerations, scope, generation);
    });
  }

  /**
   * Reads the cached transcript state and retained message window for one session.
   * Returns null when that session has no cached transcript in this account scope.
   */
  async readTranscript(
    scope: string,
    identity: MobileTranscriptIdentity,
  ): Promise<CachedMobileTranscript | null> {
    return this.run(async (db) => {
      const row = await db.getFirstAsync<TranscriptStateRow>(
        `SELECT workspace_id, has_more, next_cursor, active, turn_end_seq, truncated,
                expert_rejected_json, cached_at
         FROM mobile_cache_transcripts
         WHERE account_scope = ? AND device_id = ? AND session_id = ?`,
        [scope, identity.deviceId, identity.sessionId],
      );
      if (!row) return null;

      const rows = await db.getAllAsync<PositionedPayloadRow>(
        `SELECT payload FROM mobile_cache_messages
         WHERE account_scope = ? AND device_id = ? AND session_id = ? ORDER BY seq ASC`,
        [scope, identity.deviceId, identity.sessionId],
      );
      const expertRejected = parseStoredJson<MobileExpertRejection>(row.expert_rejected_json);
      const state: Omit<MobileTranscript, 'messages'> = {
        sessionId: identity.sessionId,
        deviceId: identity.deviceId,
        workspaceId: row.workspace_id,
        hasMore: row.has_more !== 0,
        active: row.active !== 0,
        ...(row.next_cursor !== null ? { nextCursor: row.next_cursor } : {}),
        ...(row.turn_end_seq !== null ? { turnEndSeq: row.turn_end_seq } : {}),
        ...(row.truncated !== null ? { truncated: row.truncated !== 0 } : {}),
        ...(expertRejected !== undefined ? { expertRejected } : {}),
      };
      return buildCachedMobileTranscript(state, parsePayloads<MobileMessage>(rows), row.cached_at);
    });
  }

  /**
   * Upserts transcript state and messages in one transaction, deduplicating by seq and
   * retaining at most 500 highest-seq messages per (account_scope, device_id, session_id).
   */
  async writeTranscript(
    scope: string,
    transcript: MobileTranscript,
    syncCursor?: string | null,
    options?: { accountGeneration?: number; generation?: number; replace?: boolean },
  ): Promise<void> {
    const messages = dedupeAndSortMobileMessages(transcript.messages);
    const cachedAt = this.now();
    const turnEndSeq = typeof transcript.turnEndSeq === 'number' && Number.isSafeInteger(transcript.turnEndSeq)
      ? transcript.turnEndSeq
      : null;
    const expertRejectedJson = transcript.expertRejected
      ? serializeJson(transcript.expertRejected)
      : null;

    await this.run(async (db) => {
      const generationKey = transcriptGenerationKey(scope, transcript);
      if (!allowsGeneration(accountWriteGenerations, scope, options?.accountGeneration)
        || !allowsGeneration(transcriptWriteGenerations, generationKey, options?.generation)) return;
      await db.withTransactionAsync(async () => {
        if (options?.replace) {
          await db.runAsync(
            'DELETE FROM mobile_cache_transcripts WHERE account_scope = ? AND device_id = ? AND session_id = ?',
            [scope, transcript.deviceId, transcript.sessionId],
          );
          await db.runAsync(
            'DELETE FROM mobile_cache_messages WHERE account_scope = ? AND device_id = ? AND session_id = ?',
            [scope, transcript.deviceId, transcript.sessionId],
          );
          await db.runAsync(
            'DELETE FROM mobile_cache_sync_cursors WHERE account_scope = ? AND device_id = ? AND session_id = ?',
            [scope, transcript.deviceId, transcript.sessionId],
          );
        }
        for (let start = 0; start < messages.length; start += MESSAGE_UPSERT_CHUNK_SIZE) {
          const chunk = messages.slice(start, start + MESSAGE_UPSERT_CHUNK_SIZE);
          const placeholders = chunk.map(() => '(?, ?, ?, ?, ?)').join(', ');
          const params: MobileCacheBindValue[] = [];
          for (const message of chunk) {
            params.push(
              scope,
              transcript.deviceId,
              transcript.sessionId,
              message.seq,
              serializeJson(message),
            );
          }
          await db.runAsync(
            `INSERT INTO mobile_cache_messages (account_scope, device_id, session_id, seq, payload)
             VALUES ${placeholders}
             ON CONFLICT(account_scope, device_id, session_id, seq)
             DO UPDATE SET payload = excluded.payload`,
            params,
          );
        }

        await db.runAsync(
          `DELETE FROM mobile_cache_messages
           WHERE account_scope = ? AND device_id = ? AND session_id = ?
             AND seq NOT IN (
               SELECT seq FROM mobile_cache_messages
               WHERE account_scope = ? AND device_id = ? AND session_id = ?
               ORDER BY seq DESC
               LIMIT ?
             )`,
          [
            scope,
            transcript.deviceId,
            transcript.sessionId,
            scope,
            transcript.deviceId,
            transcript.sessionId,
            MOBILE_TRANSCRIPT_CACHE_LIMIT,
          ],
        );

        await db.runAsync(
          `INSERT INTO mobile_cache_transcripts (
             account_scope, device_id, session_id, workspace_id,
             has_more, next_cursor, active, turn_end_seq, truncated, expert_rejected_json, cached_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_scope, device_id, session_id) DO UPDATE SET
             workspace_id = excluded.workspace_id,
             has_more = excluded.has_more,
             next_cursor = excluded.next_cursor,
             active = excluded.active,
             turn_end_seq = excluded.turn_end_seq,
             truncated = excluded.truncated,
             expert_rejected_json = excluded.expert_rejected_json,
             cached_at = excluded.cached_at`,
          [
            scope,
            transcript.deviceId,
            transcript.sessionId,
            transcript.workspaceId,
            transcript.hasMore ? 1 : 0,
            transcript.nextCursor ?? null,
            transcript.active ? 1 : 0,
            turnEndSeq,
            transcript.truncated === undefined ? null : transcript.truncated ? 1 : 0,
            expertRejectedJson,
            cachedAt,
          ],
        );
        if (syncCursor !== undefined) {
          if (syncCursor === null) {
            await db.runAsync(
              'DELETE FROM mobile_cache_sync_cursors WHERE account_scope = ? AND device_id = ? AND session_id = ?',
              [scope, transcript.deviceId, transcript.sessionId],
            );
          } else {
            await db.runAsync(
              `INSERT INTO mobile_cache_sync_cursors (account_scope, device_id, session_id, cursor, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(account_scope, device_id, session_id) DO UPDATE SET
                 cursor = excluded.cursor,
                 updated_at = excluded.updated_at`,
              [scope, transcript.deviceId, transcript.sessionId, syncCursor, cachedAt],
            );
          }
        }
      });
      rememberGeneration(accountWriteGenerations, scope, options?.accountGeneration);
      rememberGeneration(transcriptWriteGenerations, generationKey, options?.generation);
    });
  }

  /**
   * Clears one session's transcript state, cached messages and sync cursor in one transaction
   * (e.g. on 403 / explicit revocation). Home snapshot and other sessions/accounts are untouched.
   */
  async clearTranscript(scope: string, identity: MobileTranscriptIdentity, generation?: number): Promise<void> {
    await this.run(async (db) => {
      const generationKey = transcriptGenerationKey(scope, identity);
      if (!allowsGeneration(transcriptWriteGenerations, generationKey, generation)) return;
      await db.withTransactionAsync(async () => {
        await db.runAsync(
          'DELETE FROM mobile_cache_transcripts WHERE account_scope = ? AND device_id = ? AND session_id = ?',
          [scope, identity.deviceId, identity.sessionId],
        );
        await db.runAsync(
          'DELETE FROM mobile_cache_messages WHERE account_scope = ? AND device_id = ? AND session_id = ?',
          [scope, identity.deviceId, identity.sessionId],
        );
        await db.runAsync(
          'DELETE FROM mobile_cache_sync_cursors WHERE account_scope = ? AND device_id = ? AND session_id = ?',
          [scope, identity.deviceId, identity.sessionId],
        );
      });
      rememberGeneration(transcriptWriteGenerations, generationKey, generation);
    });
  }

  /** Reads the persisted session sync/resume cursor, or null when none is stored. */
  async readSyncCursor(
    scope: string,
    identity: Pick<MobileTranscriptIdentity, 'deviceId' | 'sessionId'>,
  ): Promise<string | null> {
    return this.run(async (db) => {
      const row = await db.getFirstAsync<SyncCursorRow>(
        `SELECT cursor FROM mobile_cache_sync_cursors
         WHERE account_scope = ? AND device_id = ? AND session_id = ?`,
        [scope, identity.deviceId, identity.sessionId],
      );
      return row?.cursor ?? null;
    });
  }

  /** Stores (or clears when null) one session's non-sensitive sync cursor. Never pass tokens. */
  async writeSyncCursor(
    scope: string,
    identity: Pick<MobileTranscriptIdentity, 'deviceId' | 'sessionId'>,
    cursor: string | null,
  ): Promise<void> {
    await this.run(async (db) => {
      if (cursor === null) {
        await db.runAsync(
          'DELETE FROM mobile_cache_sync_cursors WHERE account_scope = ? AND device_id = ? AND session_id = ?',
          [scope, identity.deviceId, identity.sessionId],
        );
        return;
      }
      await db.runAsync(
        `INSERT INTO mobile_cache_sync_cursors (account_scope, device_id, session_id, cursor, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_scope, device_id, session_id) DO UPDATE SET
           cursor = excluded.cursor,
           updated_at = excluded.updated_at`,
        [scope, identity.deviceId, identity.sessionId, cursor, this.now()],
      );
    });
  }

  /** Deletes all cached home, sessions, messages, transcripts and sync cursors for one account. */
  async clearAccount(scope: string, generation?: number): Promise<void> {
    await this.run(async (db) => {
      if (!allowsGeneration(accountWriteGenerations, scope, generation)) return;
      await db.withTransactionAsync(async () => {
        for (const table of ACCOUNT_TABLES) {
          await db.runAsync(`DELETE FROM ${table} WHERE account_scope = ?`, [scope]);
        }
      });
      rememberGeneration(accountWriteGenerations, scope, generation);
      const accountPrefix = JSON.stringify([scope]).slice(0, -1);
      for (const key of transcriptWriteGenerations.keys()) {
        if (key.startsWith(accountPrefix)) transcriptWriteGenerations.delete(key);
      }
    });
  }

  /** Closes an injected database handle after queued operations drain (mainly for tests). */
  async close(): Promise<void> {
    this.closed = true;
    const pending = this.databasePromise;
    this.databasePromise = undefined;
    if (!pending) return;
    const db = await pending.catch(() => undefined);
    if (!db) return;
    await enqueueOnConnection(db, async () => {
      schemaInitializations.delete(db);
      await db.closeAsync?.();
    });
  }

  private async run<T>(task: (db: MobileCacheDatabase) => Promise<T>): Promise<T> {
    if (this.closed) {
      throw new Error('MobileCacheRepository is closed.');
    }
    const db = await this.getDatabase();
    return enqueueOnConnection(db, async () => {
      await ensureSchemaInitialized(db);
      return task(db);
    });
  }

  private getDatabase(): Promise<MobileCacheDatabase> {
    if (!this.databasePromise) {
      const opening = this.opener().catch((error: unknown) => {
        this.databasePromise = undefined;
        throw error;
      });
      this.databasePromise = opening;
    }
    return this.databasePromise;
  }
}

export const mobileCache = new MobileCacheRepository();

import { randomBytes } from 'node:crypto';
import { protocolError } from './request-cache.js';

const MAX_FRAME_BYTES = 56 * 1024; // below the default 64 KiB Connector and Server WSS limits
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 20_000;
const MAX_PAGES = 128;
const MAX_SNAPSHOTS = 16;
const SNAPSHOT_TTL_MS = 60_000;
const CURSOR_BYTES = 24;
const CURSOR_CHARS = 32; // base64url(24 random bytes)
const REQUEST_ID_BUDGET = 128;

type SessionRow = { readonly sessionId: string; readonly workspaceId: string };
export interface SessionListPage<Row extends SessionRow> {
  readonly sessions: readonly Row[];
  readonly nextCursor?: string;
}

interface Snapshot<Row extends SessionRow> {
  readonly rows: readonly Row[];
  readonly boundaries: readonly number[];
  readonly cursors: readonly string[];
  readonly workspaceKey: string;
  readonly frameBytes: number;
  readonly bytes: number;
  readonly expiresAt: number;
  timer?: NodeJS.Timeout;
}

/** A bounded, process-local snapshot. Opaque cursors never contain Session data. */
export class SessionListPager<Row extends SessionRow> {
  readonly #snapshots = new Set<Snapshot<Row>>();
  readonly #byCursor = new Map<string, { snapshot: Snapshot<Row>; page: number }>();
  #bytes = 0;

  constructor(private readonly now: () => number = Date.now) {}

  first(rows: readonly Row[], requestId: string, workspaceIds: readonly string[], requestedBytes?: number): SessionListPage<Row> {
    this.#expire();
    const frameBytes = this.#budget(requestedBytes);
    if (rows.length > MAX_ROWS) throw protocolError('payload_too_large', 'Session list exceeds the snapshot row limit');
    const overhead = Buffer.byteLength(JSON.stringify({
      v: 1, type: 'result', requestId: 'x'.repeat(Math.max(REQUEST_ID_BUDGET, requestId.length)),
      result: { sessions: [], nextCursor: 'x'.repeat(CURSOR_CHARS) },
    }));
    const boundaries: number[] = [];
    let used = overhead;
    let totalBytes = 2; // JSON array brackets
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row) throw protocolError('invalid_response', 'Session list contains an invalid entry');
      const rowBytes = Buffer.byteLength(JSON.stringify(row));
      totalBytes += rowBytes + (index === 0 ? 0 : 1);
      if (totalBytes > MAX_SNAPSHOT_BYTES) throw protocolError('payload_too_large', 'Session list exceeds the snapshot byte limit');
      const added = rowBytes + (index === 0 || boundaries.at(-1) === index ? 0 : 1);
      if (used + added > frameBytes) {
        if (boundaries.at(-1) === index || index === 0) {
          throw protocolError('payload_too_large', 'One Session summary exceeds the safe frame budget');
        }
        boundaries.push(index);
        if (boundaries.length >= MAX_PAGES) throw protocolError('payload_too_large', 'Session list exceeds the page limit');
        used = overhead + rowBytes;
        if (used > frameBytes) throw protocolError('payload_too_large', 'One Session summary exceeds the safe frame budget');
      } else {
        used += added;
      }
    }
    boundaries.push(rows.length);
    if (boundaries.length === 1) {
      const page = { sessions: rows };
      this.#verify(page, requestId, frameBytes);
      return page;
    }
    if (this.#snapshots.size >= MAX_SNAPSHOTS || this.#bytes + totalBytes > MAX_SNAPSHOT_BYTES) {
      throw protocolError('snapshot_capacity', 'Too many Session list snapshots are in flight', true);
    }
    const cursors = Array.from({ length: boundaries.length - 1 }, () => randomBytes(CURSOR_BYTES).toString('base64url'));
    const snapshot: Snapshot<Row> = {
      rows: Object.freeze([...rows]), boundaries, cursors, workspaceKey: scopeKey(workspaceIds),
      frameBytes, bytes: totalBytes, expiresAt: this.now() + SNAPSHOT_TTL_MS,
    };
    this.#snapshots.add(snapshot);
    this.#bytes += totalBytes;
    snapshot.timer = setTimeout(() => this.#drop(snapshot), SNAPSHOT_TTL_MS);
    snapshot.timer.unref();
    for (let index = 0; index < cursors.length; index += 1) {
      const cursor = cursors[index];
      if (cursor) this.#byCursor.set(cursor, { snapshot, page: index + 1 });
    }
    const page = this.#page(snapshot, 0);
    try {
      this.#verify(page, requestId, frameBytes);
    } catch (error) {
      this.#drop(snapshot);
      throw error;
    }
    return page;
  }

  next(cursor: string, requestId: string, workspaceIds: readonly string[],
    authorize: (row: Row) => boolean, requestedBytes?: number): SessionListPage<Row> {
    this.#expire();
    const found = this.#byCursor.get(cursor);
    if (!found) throw protocolError('invalid_request', 'Session list cursor is invalid or expired');
    const { snapshot, page } = found;
    if (scopeKey(workspaceIds) !== snapshot.workspaceKey || this.#budget(requestedBytes) !== snapshot.frameBytes) {
      this.#drop(snapshot);
      throw protocolError('workspace_forbidden', 'Session list authorization has changed');
    }
    if (!snapshot.rows.every(authorize)) {
      this.#drop(snapshot);
      throw protocolError('workspace_forbidden', 'Session list authorization has changed');
    }
    const result = this.#page(snapshot, page);
    this.#verify(result, requestId, snapshot.frameBytes);
    return result;
  }

  dispose(): void {
    for (const snapshot of this.#snapshots) this.#drop(snapshot);
  }

  #page(snapshot: Snapshot<Row>, page: number): SessionListPage<Row> {
    const start = page === 0 ? 0 : snapshot.boundaries[page - 1];
    const end = snapshot.boundaries[page];
    if (start === undefined || end === undefined) throw protocolError('invalid_request', 'Session list cursor is invalid');
    return {
      sessions: snapshot.rows.slice(start, end),
      ...(page < snapshot.cursors.length ? { nextCursor: snapshot.cursors[page] } : {}),
    };
  }

  #verify(page: SessionListPage<Row>, requestId: string, frameBytes: number): void {
    if (Buffer.byteLength(JSON.stringify({ v: 1, type: 'result', requestId, result: page })) > frameBytes) {
      throw protocolError('payload_too_large', 'Session list response exceeds the safe frame budget');
    }
  }

  #budget(requestedBytes: number | undefined): number {
    const bytes = requestedBytes ?? MAX_FRAME_BYTES;
    if (!Number.isSafeInteger(bytes) || bytes < 1024) throw protocolError('invalid_request', 'Invalid Session list frame budget');
    return Math.min(bytes, MAX_FRAME_BYTES);
  }

  #expire(): void {
    for (const snapshot of this.#snapshots) {
      if (snapshot.expiresAt <= this.now()) this.#drop(snapshot);
    }
  }

  #drop(snapshot: Snapshot<Row>): void {
    if (!this.#snapshots.delete(snapshot)) return;
    if (snapshot.timer) clearTimeout(snapshot.timer);
    this.#bytes -= snapshot.bytes;
    for (const cursor of snapshot.cursors) this.#byCursor.delete(cursor);
  }
}

function scopeKey(ids: readonly string[]): string {
  return JSON.stringify([...ids].sort());
}

import { dedupeAndSortMobileMessages } from './mobile-cache';
import type { MobileMessage, MobileSessionSyncResult, MobileTranscript } from '../types/mobile';

export type MobileSessionSyncCursor = {
  readonly projectionVersion: number;
  readonly throughSeq: number;
};

export type SessionSyncPageRequest = (afterSeq?: number) => Promise<MobileSessionSyncResult>;

export type SessionSyncLatestInput = {
  readonly current: MobileTranscript | null;
  readonly cursor: MobileSessionSyncCursor | null;
  readonly request: SessionSyncPageRequest;
  readonly maxPages?: number;
};

export type SessionSyncLatestResult = {
  readonly transcript: MobileTranscript;
  /** Complete upsert set before deriving the latest-30 display window. */
  readonly upsertMessages: MobileMessage[];
  readonly cursor: string;
  readonly projectionVersion: number;
  readonly throughSeq: number;
  readonly resetProjection: boolean;
};

export function encodeMobileSessionSyncCursor(cursor: MobileSessionSyncCursor): string {
  return JSON.stringify(cursor);
}

export function parseMobileSessionSyncCursor(raw: string | null): MobileSessionSyncCursor | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const cursor = value as Record<string, unknown>;
    if (!isPositiveSafeInteger(cursor.projectionVersion) || !isNonNegativeSafeInteger(cursor.throughSeq)) return null;
    return { projectionVersion: cursor.projectionVersion, throughSeq: cursor.throughSeq };
  } catch {
    return null;
  }
}

/** Applies at most a bounded number of forward pages and returns a durable cursor atomically. */
export async function readSessionSyncLatest({
  current,
  cursor,
  request,
  maxPages = 4,
}: SessionSyncLatestInput): Promise<SessionSyncLatestResult> {
  let afterSeq = cursor?.throughSeq;
  let expectedVersion = cursor?.projectionVersion;
  let resetProjection = false;
  let latest: MobileMessage[] = [];
  let final: MobileSessionSyncResult | undefined;
  const pageBudget = Math.max(1, Math.floor(maxPages));

  for (let page = 0; page < pageBudget; page += 1) {
    let result = await request(afterSeq);
    if (expectedVersion !== undefined && result.projectionVersion !== expectedVersion) {
      resetProjection = true;
      if (result.mode !== 'snapshot') result = await request(undefined);
      if (result.mode !== 'snapshot') throw new Error('session sync projection reset must return a snapshot');
      expectedVersion = result.projectionVersion;
      afterSeq = undefined;
      latest = [];
    }
    if (afterSeq === undefined && result.mode !== 'snapshot') {
      throw new Error('session sync must start with a snapshot');
    }
    if (afterSeq !== undefined && result.throughSeq < afterSeq
      && (result.mode !== 'delta' || result.hasMore || result.messages.length > 0)) {
      throw new Error('session sync moved the high-water mark backwards');
    }
    if (result.hasMore && afterSeq !== undefined && result.throughSeq === afterSeq) {
      throw new Error('session sync did not advance the high-water mark');
    }

    if (result.mode === 'snapshot') {
      latest = dedupeAndSortMobileMessages(result.messages);
    } else {
      latest = dedupeAndSortMobileMessages([...latest, ...result.messages]);
    }
    final = result;
    if (!result.hasMore) break;
    afterSeq = result.throughSeq;
  }

  if (!final) throw new Error('session sync returned no page');
  const baseline = afterSeq === undefined || final.mode === 'snapshot' ? [] : current?.messages ?? [];
  const messages = dedupeAndSortMobileMessages([...baseline, ...latest]).slice(-30);
  const transcript: MobileTranscript = {
    sessionId: final.sessionId,
    deviceId: final.deviceId,
    workspaceId: final.workspaceId,
    messages,
    hasMore: final.historyHasMore ?? (final.mode === 'snapshot' ? final.historyHasMore === true : current?.hasMore ?? false),
    ...(final.historyCursor ?? (final.mode === 'delta' ? current?.nextCursor : undefined) !== undefined
      ? { nextCursor: final.historyCursor ?? current?.nextCursor }
      : {}),
    active: final.active,
    ...(final.turnEndSeq !== undefined && final.turnEndSeq > 0 ? { turnEndSeq: final.turnEndSeq } : {}),
    ...(final.truncated === true ? { truncated: true } : {}),
    ...(final.expertRejected ? { expertRejected: final.expertRejected } : {}),
  };
  return {
    transcript,
    upsertMessages: latest,
    cursor: encodeMobileSessionSyncCursor({ projectionVersion: final.projectionVersion, throughSeq: final.throughSeq }),
    projectionVersion: final.projectionVersion,
    throughSeq: final.throughSeq,
    resetProjection,
  };
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value >= 1;
}

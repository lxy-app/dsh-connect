import type {
  MobileAccessOverview,
  MobileAccessWarning,
  MobileMessage,
  MobileOwnedDevice,
  MobileOwnedDeviceList,
  MobileSession,
  MobileSessionList,
  MobileTranscript,
  StoredMobileSession,
} from '../types/mobile';

export const MOBILE_CACHE_SCHEMA_VERSION = 1;
export const MOBILE_CACHE_DATABASE_NAME = 'dsh-connect-mobile-cache.db';
/** Maximum number of retained messages per (account_scope, device_id, session_id). */
export const MOBILE_TRANSCRIPT_CACHE_LIMIT = 500;
/** Number of newest cached messages exposed on CachedMobileTranscript.transcript.messages. */
export const MOBILE_TRANSCRIPT_LATEST_LIMIT = 30;

export type MobileHomeCacheInput = {
  overview: MobileAccessOverview;
  ownedDevices: MobileOwnedDeviceList | MobileOwnedDevice[];
  sessions: MobileSession[] | MobileSessionList;
  cachedAt?: number;
};

export type CachedMobileHome = {
  overview: MobileAccessOverview;
  ownedDevices: MobileOwnedDeviceList;
  sessions: MobileSession[];
  /** Always empty on cache reads: access warnings belong to fresh network responses only. */
  warnings: MobileAccessWarning[];
  cachedAt: number;
};

/** Alias matching callers that refer to the cached home snapshot as CachedHome. */
export type CachedHome = CachedMobileHome;

export type MobileTranscriptIdentity = {
  sessionId: string;
  deviceId: string;
  workspaceId: string;
};

export type CachedMobileTranscript = {
  /** Latest up to 30 cached messages (ascending by seq) plus preserved transcript state. */
  transcript: MobileTranscript;
  /** Full retained cache window (up to 500 messages), deduplicated and ascending by seq. */
  allMessages: MobileMessage[];
  cachedAt: number;
};

/** Alias matching callers that refer to the cached transcript snapshot as CachedTranscript. */
export type CachedTranscript = CachedMobileTranscript;

function normalizeScopeServerUrl(raw: string): string {
  const value = raw.trim();
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const path = parsed.pathname.replace(/\/+$/, '');
      return `${parsed.origin}${path === '/' ? '' : path}`;
    }
  } catch {
    // Fall back to plain trailing-slash normalization for non-standard stored URLs.
  }
  return value.replace(/\/+$/, '');
}

/**
 * Deterministic, collision-free cache partition for one account on one Server.
 * Uses only serverUrl (normalized) and user.id — never access/refresh tokens or device secrets.
 */
export function mobileAccountScope(
  session: Pick<StoredMobileSession, 'serverUrl' | 'user'>,
): string {
  return JSON.stringify([normalizeScopeServerUrl(session.serverUrl), session.user.id]);
}

/** Keeps first-seen position while letting the latest occurrence supply the value. */
function uniqueBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    byKey.set(keyOf(item), item);
  }
  return [...byKey.values()];
}

/**
 * Normalizes home cache input into a detached snapshot without mutating input.
 * Session warnings are intentionally discarded so stale warnings never resurface offline.
 */
export function normalizeMobileHomeInput(
  input: MobileHomeCacheInput,
  fallbackCachedAt: number = Date.now(),
): CachedMobileHome {
  const rawOwned = Array.isArray(input.ownedDevices)
    ? input.ownedDevices
    : input.ownedDevices.devices;
  const rawSessions = Array.isArray(input.sessions)
    ? input.sessions
    : input.sessions.sessions;
  const desktops = uniqueBy(input.overview.desktops, (desktop) => desktop.deviceId);
  const devices = uniqueBy(rawOwned, (device) => device.deviceId);
  const sessions = uniqueBy(
    rawSessions,
    (session) => JSON.stringify([session.deviceId, session.sessionId]),
  );
  return {
    overview: { ...input.overview, desktops },
    ownedDevices: { devices },
    sessions,
    warnings: [],
    cachedAt: input.cachedAt ?? fallbackCachedAt,
  };
}

/**
 * Deduplicates messages by seq (later item in the array wins, matching chat-screen merging)
 * and returns a new array sorted ascending by seq. Input array and items are not mutated.
 */
export function dedupeAndSortMobileMessages(
  messages: readonly MobileMessage[],
): MobileMessage[] {
  const bySeq = new Map<number, MobileMessage>();
  for (const message of messages) {
    if (!Number.isFinite(message.seq)) continue;
    bySeq.set(message.seq, message);
  }
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

/** Merges existing and incoming messages and keeps the `limit` highest seqs, ascending. */
export function mergeMobileMessageWindow(
  existing: readonly MobileMessage[],
  incoming: readonly MobileMessage[],
  limit: number = MOBILE_TRANSCRIPT_CACHE_LIMIT,
): MobileMessage[] {
  const keep = Math.max(0, Math.floor(limit));
  if (keep === 0) return [];
  return dedupeAndSortMobileMessages([...existing, ...incoming]).slice(-keep);
}

/** Latest `limit` messages (default 30), deduplicated and ascending by seq. */
export function latestMobileTranscriptMessages(
  messages: readonly MobileMessage[],
  limit: number = MOBILE_TRANSCRIPT_LATEST_LIMIT,
): MobileMessage[] {
  const keep = Math.max(0, Math.floor(limit));
  if (keep === 0) return [];
  return dedupeAndSortMobileMessages(messages).slice(-keep);
}

/**
 * Builds the read model: transcript.messages is the newest <=30 window while
 * allMessages is the whole retained cache window. Callers can split older as
 * allMessages excluding transcript.messages seqs. Inputs are never mutated.
 */
export function buildCachedMobileTranscript(
  state: Omit<MobileTranscript, 'messages'>,
  allMessages: readonly MobileMessage[],
  cachedAt: number,
): CachedMobileTranscript {
  const sorted = dedupeAndSortMobileMessages(allMessages);
  const latest = sorted.slice(-MOBILE_TRANSCRIPT_LATEST_LIMIT);
  const transcript: MobileTranscript = {
    sessionId: state.sessionId,
    deviceId: state.deviceId,
    workspaceId: state.workspaceId,
    messages: latest,
    hasMore: state.hasMore,
    active: state.active,
    ...(state.nextCursor !== undefined ? { nextCursor: state.nextCursor } : {}),
    ...(state.turnEndSeq !== undefined ? { turnEndSeq: state.turnEndSeq } : {}),
    ...(state.truncated !== undefined ? { truncated: state.truncated } : {}),
    ...(state.expertRejected !== undefined ? { expertRejected: state.expertRejected } : {}),
  };
  return { transcript, allMessages: sorted, cachedAt };
}

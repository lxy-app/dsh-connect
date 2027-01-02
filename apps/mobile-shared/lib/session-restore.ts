import type { MobileSession, MobileSessionList, StoredMobileSession } from '../types/mobile';
import { mobileAccountScope, type MobileTranscriptIdentity } from './mobile-cache';
import { workspaceOrderStorageKey, type WorkspaceOrderStorage } from './workspace-order';

type Account = Pick<StoredMobileSession, 'serverUrl' | 'user' | 'mobileDeviceId'>;

export function sessionRouteParams(item: MobileSession) {
  return {
    sessionId: item.sessionId,
    deviceId: item.deviceId,
    workspaceId: item.workspaceId,
    title: item.title,
    deviceName: item.deviceName,
    workspaceName: item.workspaceName,
    scopes: JSON.stringify(item.scopes),
    awaitingReply: '',
  };
}

export function sameSession(a: MobileTranscriptIdentity, b: MobileTranscriptIdentity): boolean {
  return a.deviceId === b.deviceId && a.workspaceId === b.workspaceId && a.sessionId === b.sessionId;
}

function preference(account: Account) {
  const scope = JSON.stringify([mobileAccountScope(account), account.mobileDeviceId]);
  const key = 'selection-' + workspaceOrderStorageKey({
    serverUrl: account.serverUrl, accountId: account.user.id,
  }, account.mobileDeviceId);
  return { scope, key };
}

// Persist identifiers only. Session titles and permissions always come from a fresh authorized read.
let pending = Promise.resolve();
export function saveSessionSelection(storage: WorkspaceOrderStorage, account: Account, item: MobileTranscriptIdentity | null) {
  const { scope, key } = preference(account);
  const value = item ? JSON.stringify({ scope, deviceId: item.deviceId, workspaceId: item.workspaceId, sessionId: item.sessionId }) : 'null';
  pending = pending.then(() => storage.write(key, value)).catch(() => undefined);
  return pending;
}

export async function restoreSessionSelection(
  storage: WorkspaceOrderStorage,
  account: Account,
  list: (target: Pick<MobileTranscriptIdentity, 'deviceId' | 'workspaceId'>) => Promise<MobileSessionList>,
): Promise<MobileSession | null> {
  const { scope, key } = preference(account);
  await pending;
  try {
    const saved = JSON.parse(await storage.read(key) ?? 'null');
    if (saved?.scope !== scope || ![saved.deviceId, saved.workspaceId, saved.sessionId].every(
      (id) => typeof id === 'string' && id.length > 0,
    )) return null;
    const { sessions } = await list({ deviceId: saved.deviceId, workspaceId: saved.workspaceId });
    return sessions.find((item) => sameSession(item, saved) && item.scopes.includes('read')) ?? null;
  } catch {
    return null;
  }
}

export function mobileSessionKey(session: { deviceId: string; sessionId: string }): string {
  return JSON.stringify([session.deviceId, session.sessionId]);
}

export function mobileSessionFilterKey(input: {
  readonly query: string;
  readonly status: string;
  readonly deviceId?: string;
  readonly workspaceId?: string;
}): string {
  return JSON.stringify([input.deviceId ?? null, input.workspaceId ?? null, input.status, input.query.trim()]);
}

export function nextAutoRequireAllKey(input: {
  readonly filtering: boolean;
  readonly hasMore: boolean;
  readonly filterKey: string;
  readonly previousKey: string | null;
}): string | null {
  if (!input.filtering) return null;
  return input.hasMore && input.filterKey !== input.previousKey ? input.filterKey : null;
}

export function mergeMobileSessionPage<T extends { sessionId: string; deviceId: string }, W>(
  current: { sessions: T[]; warnings: W[]; nextCursor?: string; total?: number; running?: number } | null,
  next: { sessions: T[]; warnings: W[]; nextCursor?: string; total?: number; running?: number },
  append: boolean,
): { sessions: T[]; warnings: W[]; nextCursor?: string; total?: number; running?: number } {
  const sessions = append && current ? [...current.sessions] : [];
  const positions = new Map(sessions.map((session, index) => [mobileSessionKey(session), index]));
  for (const session of next.sessions) {
    const key = mobileSessionKey(session);
    const index = positions.get(key);
    if (index === undefined) {
      positions.set(key, sessions.length);
      sessions.push(session);
    } else {
      sessions[index] = session;
    }
  }
  return { sessions, warnings: next.warnings, nextCursor: next.nextCursor, total: next.total ?? current?.total, running: next.running ?? current?.running };
}

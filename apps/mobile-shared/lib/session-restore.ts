export function shouldAttemptInitialSessionRestore(input: {
  readonly tab: string;
  readonly hasExplicitTab: boolean;
  readonly manualSessionBrowsing: boolean;
  readonly hasWorkspaceFilter: boolean;
  readonly alreadyRestored: boolean;
}): boolean {
  return input.tab === 'sessions'
    && !input.hasExplicitTab
    && !input.manualSessionBrowsing
    && !input.hasWorkspaceFilter
    && !input.alreadyRestored;
}

export function mobileSessionKey(session: { deviceId: string; sessionId: string }): string {
  return JSON.stringify([session.deviceId, session.sessionId]);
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
  current: { sessions: T[]; warnings: W[]; nextCursor?: string } | null,
  next: { sessions: T[]; warnings: W[]; nextCursor?: string },
  append: boolean,
): { sessions: T[]; warnings: W[]; nextCursor?: string } {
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
  return { sessions, warnings: next.warnings, nextCursor: next.nextCursor };
}

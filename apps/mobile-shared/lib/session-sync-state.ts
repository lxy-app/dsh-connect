export const SESSION_SYNC_DEGRADED_MIN_FAILURES = 2;
export const SESSION_SYNC_DEGRADED_MIN_DURATION_MS = 8_000;

export type SessionSyncStatus = 'healthy' | 'degraded';

export type SessionSyncState = {
  /** Consecutive failed sync attempts since the last successful sync. */
  consecutiveFailures: number;
  /** Epoch milliseconds of the first failure in the current streak, if any. */
  firstFailureAt: number | null;
  /** Error code reported by the most recent failed attempt, if any. */
  lastErrorCode: string | null;
  /** Derived sync health; becomes `degraded` only for sustained repeated failures. */
  status: SessionSyncStatus;
  /** Whether the screen should show a prominent sync warning banner. */
  showBanner: boolean;
  /** Whether a degraded streak with `device_offline` points to an offline desktop Connector. */
  connectorLikelyOffline: boolean;
};

export const initialSessionSyncState: SessionSyncState = {
  consecutiveFailures: 0,
  firstFailureAt: null,
  lastErrorCode: null,
  status: 'healthy',
  showBanner: false,
  connectorLikelyOffline: false,
};

/** A single successful sync fully resets the failure streak and any public warning. */
export function recordSessionSyncSuccess(
  current: SessionSyncState = initialSessionSyncState,
): SessionSyncState {
  if (
    current.consecutiveFailures === 0
    && current.firstFailureAt === null
    && current.lastErrorCode === null
    && current.status === 'healthy'
    && !current.showBanner
    && !current.connectorLikelyOffline
  ) {
    return current;
  }
  return initialSessionSyncState;
}

/**
 * Records one failed background or manual sync without side effects.
 * `error` may be an error code string or an error object carrying a string `code`
 * (such as MobileApiError); `now` is the caller-supplied epoch time in milliseconds.
 * Changing error codes keeps `firstFailureAt` because sync has not recovered yet.
 */
export function recordSessionSyncFailure(
  current: SessionSyncState,
  error: unknown,
  now: number,
): SessionSyncState {
  const firstFailureAt = current.consecutiveFailures > 0 && current.firstFailureAt !== null
    ? current.firstFailureAt
    : now;
  const consecutiveFailures = Math.max(0, current.consecutiveFailures) + 1;
  const lastErrorCode = readErrorCode(error);
  const degraded = consecutiveFailures >= SESSION_SYNC_DEGRADED_MIN_FAILURES
    && now - firstFailureAt >= SESSION_SYNC_DEGRADED_MIN_DURATION_MS;

  return {
    consecutiveFailures,
    firstFailureAt,
    lastErrorCode,
    status: degraded ? 'degraded' : 'healthy',
    showBanner: degraded,
    connectorLikelyOffline: degraded && lastErrorCode === 'device_offline',
  };
}

function readErrorCode(error: unknown): string {
  if (typeof error === 'string' && error.trim() !== '') return error;
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim() !== '') return code;
  }
  return 'unknown';
}

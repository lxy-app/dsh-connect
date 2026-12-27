export type SessionSyncPolicyInput = {
  readonly syncActive: boolean;
  readonly streamConnected: boolean;
  readonly awaitingReply: boolean;
};

/**
 * A visible session relies on WSS for low-latency updates and keeps only a
 * low-frequency HTTP safety read. Background screens do neither.
 */
export function sessionPollIntervalMs({
  syncActive,
  streamConnected,
  awaitingReply,
}: SessionSyncPolicyInput): number | null {
  if (!syncActive) return null;
  if (streamConnected) return 30_000;
  return awaitingReply ? 1_800 : 5_000;
}

export function shouldOpenSessionStream(syncActive: boolean, hasSession: boolean): boolean {
  return syncActive && hasSession;
}

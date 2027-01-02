/**
 * Reconnect policy for one live session stream.
 *
 * The server reports `retryable: false` when the subscription was superseded
 * by a newer App connection (or when access was revoked). Such a close must not
 * be retried automatically: a new connection would only supersede the newer one
 * and both clients would keep kicking each other.
 */
export type StreamReconnectPolicy = {
  /** True while the screen is allowed to open a new stream. */
  readonly active: boolean;
  /** Consecutive failed attempts since the last stable connection. */
  readonly attempts: number;
};

export const STREAM_STABLE_AFTER_MS = 30_000;
export const STREAM_MAX_BACKOFF_MS = 30_000;
export const STREAM_MIN_BACKOFF_MS = 500;

/** Non-retryable server error codes: the client must stop reconnecting. */
export function isTerminalStreamError(code: string): boolean {
  return code === 'follow_superseded'
    || code === 'unauthorized'
    || code === 'forbidden';
}

/**
 * Exponential backoff with full jitter, floored so a retry is never a busy
 * loop. `random` is injectable for tests.
 * Returns a delay in [min, min(cap, base * 2^attempts)).
 */
export function streamBackoffDelay(attempts: number, random: () => number = Math.random): number {
  const exponent = Math.min(Math.max(0, Math.floor(attempts)), 5);
  const ceiling = Math.min(STREAM_MAX_BACKOFF_MS, 1_000 * 2 ** exponent);
  return Math.max(STREAM_MIN_BACKOFF_MS, Math.floor(random() * ceiling));
}

/** Whether the connection has been stable long enough to reset the backoff. */
export function isStreamStable(connectedAt: number, now: number): boolean {
  return connectedAt > 0 && now - connectedAt >= STREAM_STABLE_AFTER_MS;
}

const MIN_BUFFERED_WAV_FILES = 4;
const MAX_BUFFERED_WAV_FILES = 32;

/** Keep one playing item plus the Host-requested look-ahead, bounded for native queue memory. */
export function dshPlaybackBufferFiles(dispatchBelowMs: number): number {
  const lookAheadFiles = Math.ceil(dispatchBelowMs / 1_000) + 1;
  return Math.min(MAX_BUFFERED_WAV_FILES, Math.max(MIN_BUFFERED_WAV_FILES, lookAheadFiles));
}

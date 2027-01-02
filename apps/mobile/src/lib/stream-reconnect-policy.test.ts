import assert from 'node:assert/strict';
import test from 'node:test';

import {
  STREAM_MAX_BACKOFF_MS,
  STREAM_MIN_BACKOFF_MS,
  isStreamStable,
  isTerminalStreamError,
  streamBackoffDelay,
} from '@shared/lib/stream-reconnect-policy';

test('a superseded or revoked subscription is terminal and must not reconnect', () => {
  assert.equal(isTerminalStreamError('follow_superseded'), true);
  assert.equal(isTerminalStreamError('unauthorized'), true);
  assert.equal(isTerminalStreamError('forbidden'), true);
  assert.equal(isTerminalStreamError('slow_consumer'), false);
  assert.equal(isTerminalStreamError('device_offline'), false);
  assert.equal(isTerminalStreamError('socket_error'), false);
});

test('backoff grows with attempts and is capped', () => {
  // A random source that always returns the ceiling makes the delay deterministic.
  const atCeiling = () => 0.999_999;
  assert.equal(streamBackoffDelay(0, atCeiling), 999);
  assert.equal(streamBackoffDelay(1, atCeiling), 1_999);
  assert.equal(streamBackoffDelay(2, atCeiling), 3_999);
  assert.equal(streamBackoffDelay(3, atCeiling), 7_999);
  assert.equal(streamBackoffDelay(4, atCeiling), 15_999);
  // Attempt 5 and beyond never exceed the cap.
  assert.equal(streamBackoffDelay(5, atCeiling), 29_999);
  assert.equal(streamBackoffDelay(20, atCeiling), 29_999);
  assert.equal(STREAM_MAX_BACKOFF_MS, 30_000);
});

test('backoff is jittered and never drops to a busy loop', () => {
  assert.equal(streamBackoffDelay(0, () => 0), STREAM_MIN_BACKOFF_MS);
  assert.equal(streamBackoffDelay(9, () => 0), STREAM_MIN_BACKOFF_MS);
  // Every sampled delay stays inside [min, cap].
  for (let i = 0; i < 200; i += 1) {
    const delay = streamBackoffDelay(i % 7);
    assert.ok(delay >= STREAM_MIN_BACKOFF_MS);
    assert.ok(delay < STREAM_MAX_BACKOFF_MS);
  }
});

test('backoff only resets after the connection has stayed open', () => {
  const openedAt = 1_000_000;
  assert.equal(isStreamStable(openedAt, openedAt), false);
  assert.equal(isStreamStable(openedAt, openedAt + 29_999), false);
  assert.equal(isStreamStable(openedAt, openedAt + 30_000), true);
  assert.equal(isStreamStable(openedAt, openedAt + 60_000), true);
  // Never-connected state is never stable.
  assert.equal(isStreamStable(0, 10_000_000), false);
});

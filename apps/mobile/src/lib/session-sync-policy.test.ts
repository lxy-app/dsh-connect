import assert from 'node:assert/strict';
import test from 'node:test';

import { sessionPollIntervalMs, shouldOpenSessionStream } from '@shared/lib/session-sync-policy';

test('background or unfocused sessions stop polling and streaming', () => {
  assert.equal(sessionPollIntervalMs({ syncActive: false, streamConnected: false, awaitingReply: true }), null);
  assert.equal(sessionPollIntervalMs({ syncActive: false, streamConnected: true, awaitingReply: false }), null);
  assert.equal(shouldOpenSessionStream(false, true), false);
  assert.equal(shouldOpenSessionStream(true, false), false);
});

test('a healthy foreground stream keeps only a low-frequency safety read', () => {
  assert.equal(sessionPollIntervalMs({ syncActive: true, streamConnected: true, awaitingReply: true }), 30_000);
  assert.equal(sessionPollIntervalMs({ syncActive: true, streamConnected: true, awaitingReply: false }), 30_000);
  assert.equal(shouldOpenSessionStream(true, true), true);
});

test('a disconnected stream falls back to active and idle polling schedules', () => {
  assert.equal(sessionPollIntervalMs({ syncActive: true, streamConnected: false, awaitingReply: true }), 1_800);
  assert.equal(sessionPollIntervalMs({ syncActive: true, streamConnected: false, awaitingReply: false }), 5_000);
});

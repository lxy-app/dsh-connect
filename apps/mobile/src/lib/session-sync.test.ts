import assert from 'node:assert/strict';
import test from 'node:test';

import {
  encodeMobileSessionSyncCursor,
  parseMobileSessionSyncCursor,
  readSessionSyncLatest,
} from '@shared/lib/session-sync';
import type { MobileSessionSyncResult, MobileTranscript } from '@shared/types/mobile';

function page(overrides: Partial<MobileSessionSyncResult> = {}): MobileSessionSyncResult {
  return {
    sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1',
    mode: 'delta', messages: [], throughSeq: 10, hasMore: false, projectionVersion: 1, active: false,
    ...overrides,
  };
}

const current: MobileTranscript = {
  sessionId: 'sess-1', deviceId: 'dev-1', workspaceId: 'ws-1', messages: [], hasMore: false, active: true,
};

test('sync cursor round-trips and rejects damaged or unsafe values', () => {
  const cursor = { projectionVersion: 1, throughSeq: 42 };
  assert.deepEqual(parseMobileSessionSyncCursor(encodeMobileSessionSyncCursor(cursor)), cursor);
  assert.equal(parseMobileSessionSyncCursor('{broken'), null);
  assert.equal(parseMobileSessionSyncCursor('{"projectionVersion":0,"throughSeq":42}'), null);
  assert.equal(parseMobileSessionSyncCursor('{"projectionVersion":1,"throughSeq":-1}'), null);
});

test('an empty delta advances the durable high-water mark without mixing history pagination', async () => {
  const result = await readSessionSyncLatest({
    current: { ...current, nextCursor: 'old-30', hasMore: true },
    cursor: { projectionVersion: 1, throughSeq: 9 },
    request: async (afterSeq) => {
      assert.equal(afterSeq, 9);
      return page({ throughSeq: 12 });
    },
  });
  assert.equal(result.throughSeq, 12);
  assert.deepEqual(result.transcript.messages, []);
  assert.equal(result.transcript.nextCursor, 'old-30');
  assert.equal(result.transcript.hasMore, true);
  assert.equal(result.transcript.active, false);
});

test('forward pages dedupe upserts and retain rolled-off latest messages', async () => {
  const existing = { ...current, messages: [{ id: 'm1', seq: 1, role: 'assistant', text: 'one', occurredAt: '2026-01-01T00:00:00Z' }] };
  const responses = [
    page({ messages: [{ id: 'm2', seq: 2, role: 'assistant', text: 'two', occurredAt: '2026-01-01T00:00:01Z' }], throughSeq: 11, hasMore: true }),
    page({ messages: [{ id: 'm2', seq: 2, role: 'assistant', text: 'two updated', occurredAt: '2026-01-01T00:00:01Z' }], throughSeq: 12 }),
  ];
  const result = await readSessionSyncLatest({
    current: existing,
    cursor: { projectionVersion: 1, throughSeq: 10 },
    request: async () => responses.shift()!,
  });
  assert.deepEqual(result.transcript.messages.map((message) => [message.seq, message.text]), [[1, 'one'], [2, 'two updated']]);
  assert.equal(result.throughSeq, 12);
});

test('a projection change discards the old baseline and rebuilds from snapshot', async () => {
  const result = await readSessionSyncLatest({
    current,
    cursor: { projectionVersion: 1, throughSeq: 10 },
    request: async (afterSeq) => afterSeq === 10
      ? page({ projectionVersion: 2 })
      : page({ mode: 'snapshot', projectionVersion: 2, throughSeq: 20, historyCursor: 'old-20', historyHasMore: true }),
  });
  assert.equal(result.resetProjection, true);
  assert.equal(result.projectionVersion, 2);
  assert.equal(result.transcript.nextCursor, 'old-20');
});

test('non-advancing pages and regressions with payload fail closed', async () => {
  await assert.rejects(readSessionSyncLatest({
    current,
    cursor: { projectionVersion: 1, throughSeq: 10 },
    request: async () => page({ throughSeq: 10, hasMore: true }),
  }), /did not advance/);
  await assert.rejects(readSessionSyncLatest({
    current,
    cursor: { projectionVersion: 1, throughSeq: 10 },
    request: async () => page({
      messages: [{ id: 'm9', seq: 9, role: 'assistant', text: 'regressed', occurredAt: '2026-01-01T00:00:09Z' }],
      throughSeq: 9,
    }),
  }), /backwards/);
});

test('an empty authoritative page repairs a cursor that was ahead of the log', async () => {
  const result = await readSessionSyncLatest({
    current,
    cursor: { projectionVersion: 1, throughSeq: 100 },
    request: async () => page({ throughSeq: 42 }),
  });
  assert.equal(result.throughSeq, 42);
  assert.deepEqual(result.transcript.messages, []);
});

test('large snapshots and delta batches keep every upsert and slice on complete-turn boundaries', async () => {
  // Two 25-message turns (1 prompt + 24 assistant messages each).
  const turnMessages = (start: number, turn: number) => Array.from({ length: 25 }, (_, index) => {
    const seq = start + index;
    return {
      id: `m${seq}`,
      seq,
      role: index === 0 ? 'user' : 'assistant',
      text: `turn ${turn} message ${index}`,
      ...(index === 0 ? {} : { turn }),
      occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
    };
  });
  const snapshot = await readSessionSyncLatest({
    current: null,
    cursor: null,
    request: async () => page({ mode: 'snapshot', messages: turnMessages(1, 1), throughSeq: 25 }),
  });
  assert.equal(snapshot.upsertMessages.length, 25);
  assert.equal(snapshot.transcript.messages.length, 25);

  // Appending a second 25-message turn keeps the newest complete turn (25 >= ...)
  // plus whichever earlier complete turn crosses the 30-message target; the
  // first turn (25 messages) is retained whole because trimming back from
  // index 20 expands to the start of turn 1.
  const second = turnMessages(26, 2);
  const delta = await readSessionSyncLatest({
    current: snapshot.transcript,
    cursor: { projectionVersion: 1, throughSeq: 25 },
    request: async () => page({ messages: second, throughSeq: 50 }),
  });
  assert.equal(delta.upsertMessages.length, 25);
  assert.deepEqual(delta.transcript.messages.map((m) => m.seq), Array.from({ length: 50 }, (_, i) => i + 1));

  // Three turns (75 messages): trimming from anchor index 45 lands mid-turn 2,
  // so it expands back to the start of turn 2 (seq 26) and keeps turns 2 and 3.
  const third = turnMessages(51, 3);
  const three = await readSessionSyncLatest({
    current: delta.transcript,
    cursor: { projectionVersion: 1, throughSeq: 50 },
    request: async () => page({ messages: third, throughSeq: 75, historyHasMore: false }),
  });
  assert.deepEqual(three.transcript.messages.map((m) => m.seq), Array.from({ length: 50 }, (_, i) => i + 26));
  assert.equal(three.transcript.nextCursor, '26');
  assert.equal(three.transcript.hasMore, true);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { nextQueuePollMs, readSessionQueue } from '@shared/lib/session-queue';

test('an idle first-read failure retries, then stops after a successful empty read', () => {
  assert.equal(nextQueuePollMs({ running: false, itemCount: 0, readSucceeded: false, error: new Error('offline') }), 1800);
  assert.equal(nextQueuePollMs({ running: false, itemCount: 0, readSucceeded: true, error: undefined }), null);
  assert.equal(nextQueuePollMs({ running: false, itemCount: 2, readSucceeded: true, error: undefined }), 1800);
  assert.equal(nextQueuePollMs({ running: false, itemCount: 0, readSucceeded: false, error: { code: 'conflict' } }), null);
  assert.equal(nextQueuePollMs({ running: false, itemCount: 0, readSucceeded: false, error: { code: 'unauthorized' } }), null);
});

test('the queue hook marks successful reads before using the polling schedule', async () => {
  const hook = await readFile(new URL('../../../mobile-shared/hooks/use-session-queue.ts', import.meta.url), 'utf8');
  assert.match(hook, /readSucceeded\.current = true/);
  assert.match(hook, /nextQueuePollMs\(\{ running, itemCount: items\.length, readSucceeded: readSucceeded\.current, error \}\)/);
});

test('joins a long instruction by identity and UTF-16 offset, and preserves equal messages', async () => {
  const next = { itemId: 'a', offset: 2, revision: 'v1' };
  const result = await readSessionQueue(async (cursor) => {
    if (!cursor) return { items: [{ id: 'a', text: '🌈' }], next };
    assert.deepEqual(cursor, next);
    return { items: [{ id: 'a', text: '继续' }, { id: 'b', text: '🌈继续' }] };
  });
  assert.deepEqual(result, [{ id: 'a', text: '🌈继续' }, { id: 'b', text: '🌈继续' }]);
});

test('inconsistent queue pages never replace the last complete snapshot', async () => {
  await assert.rejects(readSessionQueue(async () => ({
    items: [{ id: 'a', text: 'first' }], next: { itemId: 'a', offset: 0, revision: 'v1' },
  })), /cursor/);
});

test('pagination preserves request identity for queued prompts with identical text', async () => {
  const next = { itemId: 'a', offset: 4, revision: 'v1' };
  const result = await readSessionQueue(async (cursor) => {
    if (!cursor) return { items: [{ id: 'a', requestId: 'req-a', text: 'same' }], next };
    assert.deepEqual(cursor, next);
    return { items: [{ id: 'a', text: ' text' }, { id: 'b', requestId: 'req-b', text: 'same text' }] };
  });
  assert.deepEqual(result, [
    { id: 'a', requestId: 'req-a', text: 'same text' },
    { id: 'b', requestId: 'req-b', text: 'same text' },
  ]);
});

test('both shells reserve the measured queue card height and reuse action request IDs', async () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = await readFile(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    assert.match(source, /contentContainerStyle=\{\[styles\.messages, \{ paddingBottom: 18 \+ queueInset \}\]\}/);
    assert.match(source, /onHeightChange=\{setQueueHeight\}/);
    assert.match(source, /previous\?\.itemId === itemId && previous\.action === action/);
    assert.match(source, /queueItems\?\.some\(\(item\) => item\.requestId === requestId\)/);
  }
  const overlay = await readFile(new URL('../../../mobile-shared/components/session-queue-overlay.tsx', import.meta.url), 'utf8');
  assert.match(overlay, /onHeightChange\?\.\(event\.nativeEvent\.layout\.height\)/);
});

test('both shells float queue controls outside the scrollable history, before the composer', async () => {
  for (const shell of ['mobile', 'mobile-harmony']) {
    const source = await readFile(new URL(`../../../${shell}/src/features/session/chat-screen.tsx`, import.meta.url), 'utf8');
    const viewport = source.slice(source.indexOf('styles.historyViewport'), source.indexOf('<SessionInteractionLayer'));
    assert.match(viewport, /<ScrollView[\s\S]*ref=\{scrollRef\}[\s\S]*<\/ScrollView>[\s\S]*<SessionQueueOverlay/);
    assert.doesNotMatch(source, /排队发送 · 桌面执行中/);
  }
  const overlay = await readFile(new URL('../../../mobile-shared/components/session-queue-overlay.tsx', import.meta.url), 'utf8');
  assert.match(overlay, /card: \{ position: 'absolute', bottom: 0/);
});

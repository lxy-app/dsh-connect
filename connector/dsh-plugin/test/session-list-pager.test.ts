import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionListPager } from '../src/lib/session-list-pager.js';

const row = (index: number) => ({ sessionId: `s${index}`, workspaceId: 'ws-a', title: `Title ${index} ${'x'.repeat(90)}`, status: 'idle', updatedAt: new Date(index * 1000).toISOString() });

test('oversized logical lists traverse immutable byte-bounded pages without losing rows', () => {
  const pager = new SessionListPager<ReturnType<typeof row>>();
  const rows = Array.from({ length: 700 }, (_, index) => row(index));
  const expected = rows.map((item) => item.sessionId);
  const received: string[] = [];
  let page = pager.first(rows, 'req_first', ['ws-a'], 48 * 1024);
  let pages = 0;
  for (;;) {
    pages++;
    assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, type: 'result', requestId: 'req_next', result: page })) <= 48 * 1024);
    received.push(...page.sessions.map((item) => item.sessionId));
    if (!page.nextCursor) break;
    page = pager.next(page.nextCursor, 'req_next', ['ws-a'], () => true, 48 * 1024);
  }
  assert.ok(pages > 1);
  assert.deepEqual(received, expected);
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 64 * 1024);
});

test('cursor is opaque, stable across replay, expires and fails after policy or workspace moves', () => {
  let now = 0;
  const pager = new SessionListPager<ReturnType<typeof row>>(() => now);
  const rows = Array.from({ length: 250 }, (_, index) => row(index));
  const first = pager.first(rows, 'req_first', ['ws-a'], 8_000);
  const cursor = first.nextCursor;
  assert.ok(cursor && /^[A-Za-z0-9_-]{32}$/.test(cursor));
  const next = pager.next(cursor, 'req_next', ['ws-a'], () => true, 8_000);
  assert.deepEqual(pager.next(cursor, 'req_next', ['ws-a'], () => true, 8_000), next);
  assert.throws(() => pager.next(cursor, 'req_next', ['ws-b'], () => true, 8_000), { code: 'workspace_forbidden' });
  assert.throws(() => pager.next(cursor, 'req_next', ['ws-a'], () => true, 8_000), { code: 'invalid_request' });
  const again = pager.first(rows, 'req_again', ['ws-a'], 8_000).nextCursor;
  assert.ok(again);
  assert.throws(() => pager.next(again, 'req_next', ['ws-a'], (item) => item.sessionId !== 's0', 8_000), { code: 'workspace_forbidden' });
  const expiring = pager.first(rows, 'req_expiring', ['ws-a'], 8_000).nextCursor;
  assert.ok(expiring);
  now += 60_001;
  assert.throws(() => pager.next(expiring, 'req_next', ['ws-a'], () => true, 8_000), { code: 'invalid_request' });
});

test('UTF-8 byte budget counts multibyte titles in the complete result envelope', () => {
  const pager = new SessionListPager<{ sessionId: string; workspaceId: string; title: string }>();
  const rows = Array.from({ length: 10 }, (_, index) => ({ sessionId: `s${index}`, workspaceId: 'ws-a', title: '🙂'.repeat(800) }));
  const collected: string[] = [];
  let page = pager.first(rows, 'req_utf8', ['ws-a'], 8_000);
  while (true) {
    assert.ok(Buffer.byteLength(JSON.stringify({ v: 1, type: 'result', requestId: 'req_utf8', result: page })) <= 8_000);
    collected.push(...page.sessions.map((session) => session.title));
    if (!page.nextCursor) break;
    page = pager.next(page.nextCursor, 'req_utf8', ['ws-a'], () => true, 8_000);
  }
  assert.deepEqual(collected, rows.map((item) => item.title));
  pager.dispose();
});

test('oversized single row and bounded snapshot capacity fail explicitly without partial success', () => {
  const pager = new SessionListPager<ReturnType<typeof row>>();
  assert.throws(() => pager.first([{ ...row(1), title: 'X'.repeat(60 * 1024) }], 'req_first', ['ws-a']), { code: 'payload_too_large' });
  assert.throws(() => pager.first(Array.from({ length: 20_001 }, (_, index) => row(index)), 'req_first', ['ws-a']), { code: 'payload_too_large' });
  const smallPages = Array.from({ length: 150 }, (_, index) => row(index));
  for (let index = 0; index < 16; index += 1) {
    assert.ok(pager.first(smallPages, `req_${index}`, ['ws-a'], 8_000).nextCursor);
  }
  assert.throws(() => pager.first(smallPages, 'req_full', ['ws-a'], 8_000), { code: 'snapshot_capacity' });
  pager.dispose();
  assert.ok(pager.first(smallPages, 'req_after_dispose', ['ws-a'], 8_000).nextCursor);
  pager.dispose();
  const memoryPager = new SessionListPager<ReturnType<typeof row>>();
  const large = Array.from({ length: 3_000 }, (_, index) => ({ ...row(index), title: 'T'.repeat(400) }));
  const bytes = Buffer.byteLength(JSON.stringify(large));
  const allowed = Math.floor((8 * 1024 * 1024) / bytes);
  assert.ok(allowed > 0 && allowed < 16);
  for (let index = 0; index < allowed; index += 1) {
    assert.ok(memoryPager.first(large, `req_memory_${index}`, ['ws-a']).nextCursor);
  }
  assert.throws(() => memoryPager.first(large, 'req_memory_full', ['ws-a']), { code: 'snapshot_capacity' });
  memoryPager.dispose();
});

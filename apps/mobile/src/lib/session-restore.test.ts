import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeMobileSessionPage, mobileSessionFilterKey, mobileSessionKey, nextAutoRequireAllKey, restoreSessionSelection, saveSessionSelection, sessionRouteParams } from '@shared/lib/session-restore';
import type { MobileSession } from '@shared/types/mobile';

const account = {
  serverUrl: 'https://example.com', mobileDeviceId: 'mobile-a',
  user: { id: 'alice', displayName: 'Alice', email: 'alice@example.com', role: 'member' },
};

function store() {
  let raw: string | null = null;
  return {
    read: async () => raw,
    write: async (_key: string, value: string) => { raw = value; },
  };
}

test('no selection, explicitly cleared selection and corrupt preferences skip all session lists', async () => {
  const storage = store();
  let requests = 0;
  const list = async () => { requests++; return { sessions: [session('first')], warnings: [] }; };
  assert.equal(await restoreSessionSelection(storage, account, list), null);
  void saveSessionSelection(storage, account, session('previous'));
  await saveSessionSelection(storage, account, null);
  assert.equal(await restoreSessionSelection(storage, account, list), null);
  await storage.write('', 'invalid');
  assert.equal(await restoreSessionSelection(storage, account, list), null);
  assert.equal(requests, 0);
});

test('restore only the selected account, mobile, desktop, workspace and readable session', async () => {
  const storage = store();
  const original = session('chosen', 'Private title');
  await saveSessionSelection(storage, account, original);
  assert.doesNotMatch(await storage.read() ?? '', /Private title|scopes/);
  const updated = session('chosen', 'Renamed');
  const unrelated = [
    session('first'), { ...updated, deviceId: 'another' }, { ...updated, workspaceId: 'other' },
    { ...updated, scopes: [] },
  ];
  let requests = 0;
  const list = async (target: { deviceId: string; workspaceId: string }) => {
    requests++;
    assert.deepEqual(target, { deviceId: 'dev-1', workspaceId: 'ws-1' });
    return { sessions: [...unrelated, updated], warnings: [] };
  };
  for (const other of [
    { ...account, serverUrl: 'https://elsewhere.test' },
    { ...account, user: { ...account.user, id: 'bob' } },
    { ...account, mobileDeviceId: 'mobile-b' },
  ]) assert.equal(await restoreSessionSelection(storage, other, list), null);
  assert.equal(requests, 0);
  assert.deepEqual(await restoreSessionSelection(storage, account, list), updated);
  assert.equal(requests, 1);
  assert.equal(await restoreSessionSelection(storage, account, async () => ({ sessions: unrelated, warnings: [] })), null);
  assert.equal(await restoreSessionSelection(storage, account, async () => { throw new Error('offline'); }), null);
  assert.equal(sessionRouteParams(updated).awaitingReply, '');
});

function session(id: string, title = id): MobileSession {
  return {
    sessionId: id,
    title,
    workspaceId: 'ws-1',
    workspaceName: 'Workspace',
    deviceId: 'dev-1',
    deviceName: 'Desktop',
    status: 'idle',
    scopes: ['read'],
    updatedAt: '2027-01-02T00:00:00.000Z',
  };
}

test('session pages replace the first page and append later pages without duplicates', () => {
  const first = { sessions: [session('a'), session('b')], warnings: [], nextCursor: 'page-2' };
  const second = { sessions: [session('b', 'updated b'), session('c')], warnings: [], nextCursor: undefined };
  const appended = mergeMobileSessionPage(first, second, true);
  assert.deepEqual(appended.sessions.map((item) => item.sessionId), ['a', 'b', 'c']);
  assert.equal(appended.sessions[1]?.title, 'updated b');
  assert.equal(appended.nextCursor, undefined);
  const replaced = mergeMobileSessionPage(appended, { sessions: [session('new')], warnings: [], nextCursor: 'next' }, false);
  assert.deepEqual(replaced.sessions.map((item) => item.sessionId), ['new']);
});

test('session page merge tolerates an empty initial cache', () => {
  const result = mergeMobileSessionPage(null, { sessions: [session('a')], warnings: [], nextCursor: 'next' }, true);
  assert.deepEqual(result.sessions.map((item) => item.sessionId), ['a']);
});

test('session page merge preserves filtered global counts across appended pages', () => {
  const first = { sessions: [session('a')], warnings: [], nextCursor: 'page-2', total: 3, running: 2 };
  const second = { sessions: [session('b')], warnings: [], nextCursor: 'page-3' };
  const appended = mergeMobileSessionPage(first, second, true);
  assert.equal(appended.total, 3);
  assert.equal(appended.running, 2);
  const refreshedCounts = mergeMobileSessionPage(appended, { ...second, total: 4, running: 1 }, true);
  assert.equal(refreshedCounts.total, 4);
  assert.equal(refreshedCounts.running, 1);
});

test('auto require-all happens once per filter key and never retries on the same failure', () => {
  const first = nextAutoRequireAllKey({ filtering: true, hasMore: true, filterKey: 'running\0dep', previousKey: null });
  assert.equal(first, 'running\0dep');
  assert.equal(nextAutoRequireAllKey({ filtering: true, hasMore: true, filterKey: 'running\0dep', previousKey: first }), null, 'a rejected request must not auto-retry');
  assert.equal(nextAutoRequireAllKey({ filtering: true, hasMore: true, filterKey: 'idle\0dep', previousKey: first }), 'idle\0dep');
  assert.equal(nextAutoRequireAllKey({ filtering: false, hasMore: true, filterKey: 'idle\0dep', previousKey: first }), null);
});

test('session identity remains distinct when IDs contain the key separator', () => {
  assert.notEqual(mobileSessionKey({ deviceId: 'a-b', sessionId: 'c' }), mobileSessionKey({ deviceId: 'a', sessionId: 'b-c' }));
});

test('session filter identity includes workspace and normalizes only query whitespace', () => {
  const base = { query: '  need  ', status: 'running', deviceId: 'dev-1', workspaceId: 'ws-1' };
  assert.equal(mobileSessionFilterKey(base), mobileSessionFilterKey({ ...base, query: 'need' }));
  assert.notEqual(mobileSessionFilterKey(base), mobileSessionFilterKey({ ...base, workspaceId: 'ws-2' }));
  assert.notEqual(mobileSessionFilterKey(base), mobileSessionFilterKey({ ...base, status: 'idle' }));
});

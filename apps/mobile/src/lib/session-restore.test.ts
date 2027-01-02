import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeMobileSessionPage, mobileSessionKey, nextAutoRequireAllKey, shouldAttemptInitialSessionRestore } from '@shared/lib/session-restore';
import type { MobileSession } from '@shared/types/mobile';

const restoreInput = {
  tab: 'sessions',
  hasExplicitTab: false,
  manualSessionBrowsing: false,
  hasWorkspaceFilter: false,
  alreadyRestored: false,
};

test('initial session restore runs only for an unhandled implicit cold start', () => {
  assert.equal(shouldAttemptInitialSessionRestore(restoreInput), true);
  assert.equal(shouldAttemptInitialSessionRestore({ ...restoreInput, alreadyRestored: true }), false);
  assert.equal(shouldAttemptInitialSessionRestore({ ...restoreInput, hasExplicitTab: true }), false);
  assert.equal(shouldAttemptInitialSessionRestore({ ...restoreInput, manualSessionBrowsing: true }), false);
  assert.equal(shouldAttemptInitialSessionRestore({ ...restoreInput, hasWorkspaceFilter: true }), false);
  assert.equal(shouldAttemptInitialSessionRestore({ ...restoreInput, tab: 'devices' }), false);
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

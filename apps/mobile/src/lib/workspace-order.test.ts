import assert from 'node:assert/strict';
import test from 'node:test';

import {
  loadWorkspaceOrder,
  moveWorkspaceId,
  normalizeWorkspaceIds,
  orderWorkspaces,
  parseWorkspaceOrder,
  queueWorkspaceOrderSave,
  saveWorkspaceOrder,
  workspaceOrderStorageKey,
  workspaceReorderTargetIndex,
  type WorkspaceOrderScope,
  type WorkspaceOrderStorage,
} from '@shared/lib/workspace-order';

const scope: WorkspaceOrderScope = { serverUrl: 'https://connect.example.com', accountId: 'user-one' };
const workspaces = [
  { id: 'ws-a', name: 'Alpha' },
  { id: 'ws-b', name: 'Beta' },
  { id: 'ws-c', name: 'Gamma' },
];

test('workspace display order keeps known ids, appends new grants and never mutates authorization order', () => {
  const ordered = orderWorkspaces(workspaces, ['ws-c', 'ws-a']);
  assert.deepEqual(ordered.map((item) => item.id), ['ws-c', 'ws-a', 'ws-b']);
  assert.deepEqual(workspaces.map((item) => item.id), ['ws-a', 'ws-b', 'ws-c']);
  assert.equal(workspaces[0]?.name, 'Alpha', 'the default target remains the first authorized workspace');
});

test('revoked grants disappear while restored and renamed grants retain their stable id positions', () => {
  const preferred = ['ws-c', 'ws-b', 'ws-a'];
  const changed = orderWorkspaces([
    { id: 'ws-a', name: 'Alpha renamed' },
    { id: 'ws-c', name: 'Gamma' },
    { id: 'ws-d', name: 'New grant' },
  ], preferred);
  assert.deepEqual(changed.map((item) => item.id), ['ws-c', 'ws-a', 'ws-d']);
  assert.equal(changed[1]?.name, 'Alpha renamed');

  const restored = orderWorkspaces([...workspaces, { id: 'ws-d', name: 'New grant' }], preferred);
  assert.deepEqual(restored.map((item) => item.id), ['ws-c', 'ws-b', 'ws-a', 'ws-d']);
});

test('missing and invalid preferences fall back to the latest interface order', () => {
  assert.deepEqual(orderWorkspaces(workspaces).map((item) => item.id), ['ws-a', 'ws-b', 'ws-c']);
  assert.deepEqual(orderWorkspaces(workspaces, []).map((item) => item.id), ['ws-a', 'ws-b', 'ws-c']);
  assert.deepEqual(orderWorkspaces(workspaces, ['missing', 'ws-b', 'ws-b']).map((item) => item.id), ['ws-b', 'ws-a', 'ws-c']);
});

test('move supports drag, accessible up/down actions and bounded targets', () => {
  assert.deepEqual(moveWorkspaceId(['ws-a', 'ws-b', 'ws-c'], 'ws-c', 0), ['ws-c', 'ws-a', 'ws-b']);
  assert.deepEqual(moveWorkspaceId(['ws-a', 'ws-b', 'ws-c'], 'ws-a', 99), ['ws-b', 'ws-c', 'ws-a']);
  assert.deepEqual(moveWorkspaceId(['ws-a', 'ws-b', 'ws-c'], 'ws-b', -1), ['ws-b', 'ws-a', 'ws-c']);
  assert.deepEqual(moveWorkspaceId(['ws-a', 'ws-b'], 'missing', 0), ['ws-a', 'ws-b']);
});

test('drag target uses whole-row thresholds and cannot leave the current desktop list', () => {
  assert.equal(workspaceReorderTargetIndex(2, 3, -100, 52), 0);
  assert.equal(workspaceReorderTargetIndex(0, 3, 100, 52), 2);
  assert.equal(workspaceReorderTargetIndex(1, 3, 25, 52), 1);
  assert.equal(workspaceReorderTargetIndex(1, 3, 26, 52), 2);
  assert.equal(workspaceReorderTargetIndex(1, 3, -26, 52), 0);
  assert.equal(workspaceReorderTargetIndex(1, 3, 80, 0), 1);
});

test('storage keys isolate Server, account and desktop device', () => {
  const baseline = workspaceOrderStorageKey(scope, 'desktop-one');
  assert.equal(baseline, workspaceOrderStorageKey(scope, 'desktop-one'));
  assert.notEqual(baseline, workspaceOrderStorageKey(scope, 'desktop-two'));
  assert.notEqual(baseline, workspaceOrderStorageKey({ ...scope, accountId: 'user-two' }, 'desktop-one'));
  assert.notEqual(baseline, workspaceOrderStorageKey({ ...scope, serverUrl: 'https://other.example.com' }, 'desktop-one'));
  assert.match(baseline, /^workspace-order-v1-[a-z0-9]+$/);
});

test('saved preferences round-trip and reject damaged or cross-scope payloads', async () => {
  const values = new Map<string, string>();
  const storage: WorkspaceOrderStorage = {
    read: async (key) => values.get(key) ?? null,
    write: async (key, value) => { values.set(key, value); },
  };
  assert.equal(await saveWorkspaceOrder(storage, scope, 'desktop-one', ['ws-c', 'ws-a', 'ws-c']), true);
  assert.deepEqual(await loadWorkspaceOrder(storage, scope, 'desktop-one'), ['ws-c', 'ws-a']);
  assert.deepEqual(await loadWorkspaceOrder(storage, { ...scope, accountId: 'user-two' }, 'desktop-one'), []);
  assert.deepEqual(await loadWorkspaceOrder(storage, scope, 'desktop-two'), []);

  const key = workspaceOrderStorageKey(scope, 'desktop-one');
  values.set(key, '{broken json');
  assert.deepEqual(parseWorkspaceOrder(values.get(key) ?? null, scope, 'desktop-one'), []);
  values.set(key, JSON.stringify({ version: 1, ...scope, deviceId: 'desktop-one', workspaceIds: 'not-an-array' }));
  assert.deepEqual(parseWorkspaceOrder(values.get(key) ?? null, scope, 'desktop-one'), []);
});

test('storage read and write failures are safe and do not block the authorized list', async () => {
  const storage: WorkspaceOrderStorage = {
    read: async () => { throw new Error('read unavailable'); },
    write: async () => { throw new Error('write unavailable'); },
  };
  assert.deepEqual(await loadWorkspaceOrder(storage, scope, 'desktop-one'), []);
  assert.equal(await saveWorkspaceOrder(storage, scope, 'desktop-one', ['ws-a']), false);
  assert.deepEqual(normalizeWorkspaceIds(['ws-a', '', 'ws-a', 7, null, 'ws-b']), ['ws-a', 'ws-b']);
});

test('queued saves serialize across provider generations and reads wait for the latest write', async () => {
  const values = new Map<string, string>();
  let writes = 0;
  let releaseFirst = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const storage: WorkspaceOrderStorage = {
    read: async (key) => values.get(key) ?? null,
    write: async (key, value) => {
      writes += 1;
      if (writes === 1) await firstGate;
      values.set(key, value);
    },
  };

  const first = queueWorkspaceOrderSave(storage, scope, 'desktop-one', ['ws-c']);
  const second = queueWorkspaceOrderSave(storage, scope, 'desktop-one', ['ws-a']);
  let loadFinished = false;
  const loading = loadWorkspaceOrder(storage, scope, 'desktop-one').then(() => { loadFinished = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(writes, 1, 'the newer generation cannot start its write before the older one settles');
  assert.equal(loadFinished, false, 'a remounted provider cannot read ahead of the queued latest write');

  releaseFirst();
  await Promise.all([first, second, loading]);
  assert.equal(writes, 2);
  assert.deepEqual(await loadWorkspaceOrder(storage, scope, 'desktop-one'), ['ws-a']);
});

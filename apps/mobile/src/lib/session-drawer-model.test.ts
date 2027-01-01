import assert from 'node:assert/strict';
import test from 'node:test';

import type { MobileDesktopAccess, MobileSession } from '@shared/types/mobile';
import {
  applySessionListResult,
  groupCachedSessionsByDevice,
  hasReadWorkspace,
  resolveSessionDrawerSelection,
  sessionsForWorkspace,
} from './session-drawer-model';

function desktop(deviceId: string, workspaceIds: readonly string[]): MobileDesktopAccess {
  return {
    deviceId,
    deviceName: deviceId.toUpperCase(),
    connectorVersion: 'test',
    online: true,
    availableWorkspaces: workspaceIds.map((id) => ({ id, name: id })),
    availableScopes: ['read', 'prompt'],
    grant: {
      deviceId,
      workspaces: workspaceIds.map((id) => ({ id, name: id, scopes: ['read', 'prompt'] })),
      scopes: ['read', 'prompt'],
      status: 'active',
    },
  };
}

function session(sessionId: string, deviceId: string, workspaceId: string): MobileSession {
  return {
    sessionId,
    title: sessionId,
    deviceId,
    deviceName: deviceId,
    workspaceId,
    workspaceName: workspaceId,
    status: 'idle',
    scopes: ['read'],
    updatedAt: '2027-01-01T00:00:00.000Z',
  };
}

test('cached sessions are grouped per authorized device without guessing missing devices are empty', () => {
  const desktops = [desktop('dev-a', ['ws-a']), desktop('dev-b', ['ws-b'])];
  const grouped = groupCachedSessionsByDevice(desktops, [
    session('ses-a', 'dev-a', 'ws-a'),
    session('ses-other', 'dev-revoked', 'ws-old'),
  ]);

  assert.deepEqual(grouped['dev-a']?.map((item) => item.sessionId), ['ses-a']);
  assert.equal(grouped['dev-b'], undefined, 'legacy partial snapshots cannot prove a missing device is empty');
  assert.equal(grouped['dev-revoked'], undefined, 'stale sessions cannot reintroduce a revoked desktop');
});

test('warning responses preserve the last sessions while a warning-free empty response confirms empty', () => {
  const cached = {
    sessions: [session('ses-a', 'dev-a', 'ws-a')],
    warnings: [],
    loading: true,
    error: 'previous error',
  } as const;
  const warning = applySessionListResult(cached, {
    sessions: [],
    warnings: [{ deviceId: 'dev-a', deviceName: 'A', code: 'device_offline', message: 'offline' }],
  });
  assert.deepEqual(warning.sessions?.map((item) => item.sessionId), ['ses-a']);
  assert.equal(warning.warnings.length, 1);
  assert.equal(warning.loading, false);
  assert.equal(warning.error, null);

  const empty = applySessionListResult(warning, { sessions: [], warnings: [] });
  assert.deepEqual(empty.sessions, []);
  assert.deepEqual(empty.warnings, []);
});

test('only a desktop with at least one read workspace is eligible for session queries', () => {
  assert.equal(hasReadWorkspace(desktop('dev-read', ['ws-read'])), true);
  const promptOnly = desktop('dev-prompt', ['ws-prompt']);
  for (const workspace of promptOnly.grant?.workspaces ?? []) workspace.scopes = ['prompt'];
  assert.equal(hasReadWorkspace(promptOnly), false);
  assert.equal(hasReadWorkspace(undefined), false);
});

test('workspace rendering drops cached metadata when read permission is revoked', () => {
  const visible = new Map([
    ['ws-a', [session('ses-a', 'dev-a', 'ws-a')]],
    ['ws-prompt', [session('ses-old', 'dev-a', 'ws-prompt')]],
  ]);
  assert.deepEqual(
    sessionsForWorkspace(visible, { id: 'ws-a', name: 'A', scopes: ['read'] }).map((item) => item.sessionId),
    ['ses-a'],
  );
  assert.deepEqual(
    sessionsForWorkspace(visible, { id: 'ws-prompt', name: 'Prompt', scopes: ['prompt'] }),
    [],
    'a no-read workspace must not render titles or pagination from an old snapshot',
  );
});

test('selection preserves a valid manual choice and uses route identity before fallback', () => {
  const desktops = [desktop('dev-a', ['ws-a1', 'ws-a2']), desktop('dev-b', ['ws-b1'])];
  assert.deepEqual(
    resolveSessionDrawerSelection(
      desktops,
      { deviceId: 'dev-a', workspaceId: 'ws-a2' },
      { deviceId: 'dev-b', workspaceId: 'ws-b1' },
    ),
    { deviceId: 'dev-a', workspaceId: 'ws-a2' },
    'background refresh must not move the user back to the route workspace',
  );
  assert.deepEqual(
    resolveSessionDrawerSelection(
      desktops,
      { deviceId: 'dev-gone', workspaceId: 'ws-gone' },
      { deviceId: 'dev-b', workspaceId: 'ws-b1' },
    ),
    { deviceId: 'dev-b', workspaceId: 'ws-b1' },
  );
  assert.deepEqual(
    resolveSessionDrawerSelection(
      desktops,
      { deviceId: 'dev-a', workspaceId: 'ws-revoked' },
      { deviceId: 'dev-a', workspaceId: 'ws-a1' },
    ),
    { deviceId: 'dev-a', workspaceId: 'ws-a1' },
  );
});

test('selection has a deterministic first-device fallback and handles no access', () => {
  const desktops = [desktop('dev-a', ['ws-a']), desktop('dev-b', ['ws-b'])];
  assert.deepEqual(
    resolveSessionDrawerSelection(desktops, { deviceId: '', workspaceId: '' }, { deviceId: '', workspaceId: '' }),
    { deviceId: 'dev-a', workspaceId: 'ws-a' },
  );
  assert.deepEqual(
    resolveSessionDrawerSelection([], { deviceId: 'dev-a', workspaceId: 'ws-a' }, { deviceId: '', workspaceId: '' }),
    { deviceId: '', workspaceId: '' },
  );
});

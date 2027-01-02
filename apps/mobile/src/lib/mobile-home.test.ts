import assert from 'node:assert/strict';
import test from 'node:test';

import {
  initialDraftTarget,
  matchesMobileSessionFilter,
  mergeMobileHomeDevices,
  resolveMobileNewSessionAction,
} from '@shared/lib/mobile-home';
import type { MobileDesktopAccess, MobileOwnedDevice } from '@shared/types/mobile';

const owned: MobileOwnedDevice[] = [{
  deviceId: 'dev-owned',
  deviceName: 'My Mac',
  connectorVersion: '1.2.0',
  status: 'active',
  online: true,
  lastSeenAt: '2026-12-19T12:00:00.000Z',
  visibleWorkspaceCount: 0,
  totalWorkspaceCount: 3,
}];

const shared: MobileDesktopAccess = {
  deviceId: 'dev-shared',
  deviceName: 'Team PC',
  connectorVersion: '1.1.0',
  online: true,
  availableWorkspaces: [{ id: 'ws-shared', name: 'Shared', scopes: ['read', 'prompt'] }],
  availableScopes: ['read', 'prompt'],
  grant: {
    deviceId: 'dev-shared',
    workspaces: [{ id: 'ws-shared', name: 'Shared', scopes: ['read', 'prompt'] }],
    scopes: ['read', 'prompt'],
    status: 'active',
  },
};

test('keeps hidden owned desktops and marks access-only desktops as shared', () => {
  const result = mergeMobileHomeDevices(owned, [shared]);
  assert.equal(result.length, 2);
  assert.deepEqual(result[0], {
    deviceId: 'dev-owned',
    deviceName: 'My Mac',
    connectorVersion: '1.2.0',
    online: true,
    availableWorkspaces: [],
    availableScopes: [],
    ownership: 'owned',
    status: 'active',
    lastSeenAt: '2026-12-19T12:00:00.000Z',
    visibleWorkspaceCount: 0,
    totalWorkspaceCount: 3,
  });
  assert.equal(result[1]?.ownership, 'shared');
  assert.equal(result[1]?.visibleWorkspaceCount, 1);
});

test('combines owned inventory with effective access without duplicating a desktop', () => {
  const access: MobileDesktopAccess = {
    ...shared,
    deviceId: 'dev-owned',
    deviceName: 'Access name',
    online: false,
  };
  const result = mergeMobileHomeDevices(owned, [access]);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.deviceName, 'My Mac');
  assert.equal(result[0]?.online, true);
  assert.equal(result[0]?.grant, access.grant);
  assert.equal(result[0]?.ownership, 'owned');
});

test('device filter disambiguates identical workspace ids and can be cleared', () => {
  const filter = { deviceId: 'dev-2', workspaceId: 'ws-1', label: 'PC 2' };
  assert.equal(matchesMobileSessionFilter({ deviceId: 'dev-1', workspaceId: 'ws-1' }, filter), false);
  assert.equal(matchesMobileSessionFilter({ deviceId: 'dev-2', workspaceId: 'ws-1' }, filter), true);
  assert.equal(matchesMobileSessionFilter({ deviceId: 'dev-2', workspaceId: 'ws-2' }, filter), false);
  assert.equal(matchesMobileSessionFilter({ deviceId: 'dev-2', workspaceId: 'ws-2' }, { deviceId: 'dev-2', label: 'PC 2' }), true);
  assert.equal(matchesMobileSessionFilter({ deviceId: 'dev-1', workspaceId: 'ws-1' }, null), true);
});

test('new session action preselects an eligible preference and otherwise the first eligible target', () => {
  const offline = { ...shared, deviceId: 'dev-offline', online: false };
  const preferred = resolveMobileNewSessionAction([offline, shared], {
    deviceId: 'dev-shared', workspaceId: 'ws-shared',
  });
  assert.deepEqual(preferred, {
    enabled: true,
    target: { deviceId: 'dev-shared', workspaceId: 'ws-shared' },
    disabledReason: null,
  });
  assert.deepEqual(resolveMobileNewSessionAction([offline, shared]).target, preferred.target);
});

test('new session action rejects offline, hidden, read-only and prompt-only targets', () => {
  const readOnly: MobileDesktopAccess = {
    ...shared,
    availableWorkspaces: [{ id: 'ws-read', name: 'Read', scopes: ['read'] }],
    grant: {
      ...shared.grant!,
      workspaces: [{ id: 'ws-read', name: 'Read', scopes: ['read'] }],
    },
  };
  const promptOnly: MobileDesktopAccess = {
    ...shared,
    deviceId: 'dev-prompt',
    grant: {
      ...shared.grant!,
      deviceId: 'dev-prompt',
      workspaces: [{ id: 'ws-prompt', name: 'Prompt', scopes: ['prompt'] }],
    },
  };
  const result = resolveMobileNewSessionAction([
    { ...shared, online: false },
    readOnly,
    promptOnly,
    { ...shared, deviceId: 'dev-hidden', grant: undefined },
  ]);
  assert.equal(result.enabled, false);
  assert.equal(result.target, null);
  assert.match(result.disabledReason ?? '', /在线桌面/);
  assert.match(result.disabledReason ?? '', /Web/);
});

test('new session action never falls back to another device for an explicit filter', () => {
  const offline = { ...shared, deviceId: 'dev-offline', online: false };
  const result = resolveMobileNewSessionAction([offline, shared], { deviceId: 'dev-offline' }, true);
  assert.equal(result.enabled, false);
  assert.equal(result.target, null);
  assert.match(result.disabledReason ?? '', /当前筛选/);
});

test('first draft prefers an online workspace and never redirects an explicit device to another desktop', () => {
  const offline = { ...shared, deviceId: 'offline', online: false };
  const readOnly = { ...shared, deviceId: 'readonly', grant: { ...shared.grant!,
    workspaces: [{ id: 'readonly', name: 'readonly', scopes: ['read'] }] } };
  const devices = [offline, readOnly, shared];
  assert.deepEqual(initialDraftTarget(devices), { deviceId: 'dev-shared', workspaceId: 'ws-shared' });
  assert.deepEqual(initialDraftTarget(devices, 'offline'), { deviceId: 'offline', workspaceId: 'ws-shared' });
  assert.equal(initialDraftTarget(devices, 'readonly'), null);
  assert.equal(initialDraftTarget(devices, 'revoked'), null);
  assert.equal(initialDraftTarget([]), null);
});

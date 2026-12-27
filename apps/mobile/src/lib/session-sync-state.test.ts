import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SESSION_SYNC_DEGRADED_MIN_DURATION_MS,
  initialSessionSyncState,
  recordSessionSyncFailure,
  recordSessionSyncSuccess,
  type SessionSyncState,
} from '@shared/lib/session-sync-state';

function expectHealthy(state: SessionSyncState): void {
  assert.equal(state.status, 'healthy');
  assert.equal(state.showBanner, false);
  assert.equal(state.connectorLikelyOffline, false);
}

test('initial state and repeated success stay clean and share the initial reference', () => {
  expectHealthy(initialSessionSyncState);
  assert.equal(initialSessionSyncState.consecutiveFailures, 0);
  assert.equal(initialSessionSyncState.firstFailureAt, null);
  assert.equal(initialSessionSyncState.lastErrorCode, null);
  assert.equal(recordSessionSyncSuccess(), initialSessionSyncState);
  assert.equal(recordSessionSyncSuccess(initialSessionSyncState), initialSessionSyncState);
});

test('a single device_offline failure followed by success never raises a banner or offline hint', () => {
  const failed = recordSessionSyncFailure(initialSessionSyncState, { code: 'device_offline' }, 1_000);
  assert.equal(failed.consecutiveFailures, 1);
  assert.equal(failed.firstFailureAt, 1_000);
  assert.equal(failed.lastErrorCode, 'device_offline');
  expectHealthy(failed);

  const recovered = recordSessionSyncSuccess(failed);
  assert.deepEqual(recovered, initialSessionSyncState);
  assert.equal(recovered.consecutiveFailures, 0);
  assert.equal(recovered.firstFailureAt, null);
  assert.equal(recovered.lastErrorCode, null);

  const nextFailure = recordSessionSyncFailure(recovered, 'device_offline', 60_000);
  assert.equal(nextFailure.consecutiveFailures, 1);
  assert.equal(nextFailure.firstFailureAt, 60_000);
  expectHealthy(nextFailure);
});

test('degraded requires both at least 2 failures and at least 8000ms since the first failure', () => {
  const first = recordSessionSyncFailure(initialSessionSyncState, 'device_offline', 0);
  const secondEarly = recordSessionSyncFailure(first, 'device_offline', 500);
  assert.equal(secondEarly.consecutiveFailures, 2);
  assert.equal(secondEarly.firstFailureAt, 0);
  expectHealthy(secondEarly);

  const justBeforeBoundary = recordSessionSyncFailure(
    secondEarly,
    'device_offline',
    SESSION_SYNC_DEGRADED_MIN_DURATION_MS - 1,
  );
  assert.equal(justBeforeBoundary.consecutiveFailures, 3);
  assert.equal(justBeforeBoundary.firstFailureAt, 0);
  expectHealthy(justBeforeBoundary);

  const atBoundary = recordSessionSyncFailure(
    justBeforeBoundary,
    'device_offline',
    SESSION_SYNC_DEGRADED_MIN_DURATION_MS,
  );
  assert.equal(atBoundary.consecutiveFailures, 4);
  assert.equal(atBoundary.firstFailureAt, 0);
  assert.equal(atBoundary.status, 'degraded');
  assert.equal(atBoundary.showBanner, true);
  assert.equal(atBoundary.connectorLikelyOffline, true);
});

test('two failures at the exact 8000ms boundary enter degraded, while 7999ms does not', () => {
  const at7999 = recordSessionSyncFailure(
    recordSessionSyncFailure(initialSessionSyncState, 'device_offline', 10_000),
    'device_offline',
    10_000 + SESSION_SYNC_DEGRADED_MIN_DURATION_MS - 1,
  );
  expectHealthy(at7999);

  const at8000 = recordSessionSyncFailure(
    recordSessionSyncFailure(initialSessionSyncState, 'device_offline', 10_000),
    'device_offline',
    10_000 + SESSION_SYNC_DEGRADED_MIN_DURATION_MS,
  );
  assert.equal(at8000.consecutiveFailures, 2);
  assert.equal(at8000.firstFailureAt, 10_000);
  assert.equal(at8000.status, 'degraded');
  assert.equal(at8000.showBanner, true);
  assert.equal(at8000.connectorLikelyOffline, true);
});

test('consecutive failures accumulate without mutating previous states', () => {
  const first = recordSessionSyncFailure(initialSessionSyncState, 'network_error', 100);
  const snapshot = { ...first };
  const second = recordSessionSyncFailure(first, 'network_error', 200);
  const third = recordSessionSyncFailure(second, 'network_error', 300);

  assert.deepEqual(first, snapshot);
  assert.equal(first.consecutiveFailures, 1);
  assert.equal(second.consecutiveFailures, 2);
  assert.equal(third.consecutiveFailures, 3);
  assert.equal(third.firstFailureAt, 100);
  assert.deepEqual(initialSessionSyncState, {
    consecutiveFailures: 0,
    firstFailureAt: null,
    lastErrorCode: null,
    status: 'healthy',
    showBanner: false,
    connectorLikelyOffline: false,
  });
});

test('sustained network_error and timeout failures degrade sync without blaming the desktop', () => {
  for (const code of ['network_error', 'timeout']) {
    const first = recordSessionSyncFailure(initialSessionSyncState, { code }, 0);
    const second = recordSessionSyncFailure(first, { code }, 5_000);
    const degraded = recordSessionSyncFailure(second, { code }, 8_500);

    expectHealthy(first);
    expectHealthy(second);
    assert.equal(degraded.status, 'degraded');
    assert.equal(degraded.showBanner, true);
    assert.equal(degraded.connectorLikelyOffline, false);
    assert.equal(degraded.lastErrorCode, code);
    assert.equal(degraded.firstFailureAt, 0);
  }
});

test('changing error codes keeps firstFailureAt and updates connectorLikelyOffline from the latest code', () => {
  const offline = recordSessionSyncFailure(initialSessionSyncState, { code: 'device_offline' }, 0);
  const network = recordSessionSyncFailure(offline, { code: 'network_error' }, 4_000);
  assert.equal(network.consecutiveFailures, 2);
  assert.equal(network.firstFailureAt, 0);
  assert.equal(network.lastErrorCode, 'network_error');
  expectHealthy(network);

  const degradedNetwork = recordSessionSyncFailure(network, { code: 'timeout' }, 8_000);
  assert.equal(degradedNetwork.consecutiveFailures, 3);
  assert.equal(degradedNetwork.firstFailureAt, 0);
  assert.equal(degradedNetwork.lastErrorCode, 'timeout');
  assert.equal(degradedNetwork.status, 'degraded');
  assert.equal(degradedNetwork.connectorLikelyOffline, false);

  const degradedOffline = recordSessionSyncFailure(
    degradedNetwork,
    { code: 'device_offline' },
    9_000,
  );
  assert.equal(degradedOffline.consecutiveFailures, 4);
  assert.equal(degradedOffline.firstFailureAt, 0);
  assert.equal(degradedOffline.lastErrorCode, 'device_offline');
  assert.equal(degradedOffline.status, 'degraded');
  assert.equal(degradedOffline.connectorLikelyOffline, true);

  const backToNetwork = recordSessionSyncFailure(degradedOffline, { code: 'network_error' }, 10_000);
  assert.equal(backToNetwork.firstFailureAt, 0);
  assert.equal(backToNetwork.status, 'degraded');
  assert.equal(backToNetwork.connectorLikelyOffline, false);
});

test('success resets a degraded offline streak so later failures start a fresh streak', () => {
  const first = recordSessionSyncFailure(initialSessionSyncState, 'device_offline', 1_000);
  const degraded = recordSessionSyncFailure(first, 'device_offline', 10_000);
  assert.equal(degraded.connectorLikelyOffline, true);

  const recovered = recordSessionSyncSuccess(degraded);
  assert.deepEqual(recovered, initialSessionSyncState);

  const afterRecovery = recordSessionSyncFailure(recovered, 'device_offline', 30_000);
  assert.equal(afterRecovery.consecutiveFailures, 1);
  assert.equal(afterRecovery.firstFailureAt, 30_000);
  expectHealthy(afterRecovery);
});

test('non-coded errors fall back to unknown and never imply an offline desktop', () => {
  let state = recordSessionSyncFailure(initialSessionSyncState, new Error('boom'), 0);
  assert.equal(state.lastErrorCode, 'unknown');
  state = recordSessionSyncFailure(state, null, 8_000);
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(state.lastErrorCode, 'unknown');
  assert.equal(state.status, 'degraded');
  assert.equal(state.connectorLikelyOffline, false);
});

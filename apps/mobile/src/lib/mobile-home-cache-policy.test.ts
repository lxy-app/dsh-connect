import assert from 'node:assert/strict';
import test from 'node:test';

import type { MobileOverviewAndSessionsSettlement } from '@shared/lib/mobile-overview-and-sessions';
import { shouldPersistMobileHomeSnapshot } from './mobile-home-cache-policy';

function settlement(): MobileOverviewAndSessionsSettlement {
  return {
    overview: { status: 'fulfilled', value: { desktops: [] } },
    ownedDevices: { status: 'fulfilled', value: { devices: [] } },
    sessions: { status: 'fulfilled', value: { sessions: [], warnings: [] } },
  };
}

test('home cache accepts only a complete warning-free settlement', () => {
  assert.equal(shouldPersistMobileHomeSnapshot(settlement()), true);

  const partial: MobileOverviewAndSessionsSettlement = {
    ...settlement(),
    sessions: {
      status: 'fulfilled',
      value: {
        sessions: [],
        warnings: [{ deviceId: 'dev-offline', deviceName: 'Offline', code: 'device_offline', message: 'offline' }],
      },
    },
  };
  assert.equal(shouldPersistMobileHomeSnapshot(partial), false, '200 + warnings is not a complete snapshot');

  const failed: MobileOverviewAndSessionsSettlement = {
    ...settlement(),
    sessions: { status: 'rejected', reason: new Error('timeout') },
  };
  assert.equal(shouldPersistMobileHomeSnapshot(failed), false);

  const firstPage: MobileOverviewAndSessionsSettlement = {
    ...settlement(),
    sessions: { status: 'fulfilled', value: { sessions: [], warnings: [], nextCursor: 'next-page' } },
  };
  assert.equal(shouldPersistMobileHomeSnapshot(firstPage), false, 'a partial page must never replace the full home cache');
});

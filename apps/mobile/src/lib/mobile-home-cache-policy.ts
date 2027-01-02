import type { MobileOverviewAndSessionsSettlement } from '@shared/lib/mobile-overview-and-sessions';
import type { MobileAccessOverview, MobileOwnedDeviceList, MobileSessionList } from '@shared/types/mobile';

type CompleteMobileHomeSettlement = MobileOverviewAndSessionsSettlement & {
  readonly overview: PromiseFulfilledResult<MobileAccessOverview>;
  readonly ownedDevices: PromiseFulfilledResult<MobileOwnedDeviceList>;
  readonly sessions: PromiseFulfilledResult<MobileSessionList>;
};

/** Only a fully successful, warning-free response may replace the complete home read model. */
export function shouldPersistMobileHomeSnapshot(
  result: MobileOverviewAndSessionsSettlement,
): result is CompleteMobileHomeSettlement {
  return result.overview.status === 'fulfilled'
    && result.ownedDevices.status === 'fulfilled'
    && result.sessions.status === 'fulfilled'
    && result.sessions.value.warnings.length === 0
    && result.sessions.value.nextCursor === undefined;
}

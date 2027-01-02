import type {
  MobileDesktopAccess,
  MobileOwnedDevice,
  MobileSession,
} from '../types/mobile';

export type MobileHomeDesktop = MobileDesktopAccess & {
  ownership: 'owned' | 'shared';
  status?: string;
  lastSeenAt?: string;
  visibleWorkspaceCount: number;
  totalWorkspaceCount?: number;
};

export type MobileSessionFilter = {
  deviceId: string;
  workspaceId?: string;
  label: string;
};

export type MobileNewSessionAction = {
  enabled: boolean;
  target: { deviceId: string; workspaceId: string } | null;
  disabledReason: string | null;
};

/**
 * Owned desktops remain present without a grant or with every workspace hidden.
 * Access-only desktops are shared with the user and retain their effective ACL.
 */
export function mergeMobileHomeDevices(
  ownedDevices: MobileOwnedDevice[],
  accessDesktops: MobileDesktopAccess[],
): MobileHomeDesktop[] {
  const accessById = new Map(accessDesktops.map((desktop) => [desktop.deviceId, desktop]));
  const ownedIds = new Set(ownedDevices.map((device) => device.deviceId));
  const owned = ownedDevices.map((device) => {
    const access = accessById.get(device.deviceId);
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      connectorVersion: device.connectorVersion,
      online: device.online,
      availableWorkspaces: access?.availableWorkspaces ?? [],
      availableScopes: access?.availableScopes ?? [],
      ...(access?.grant ? { grant: access.grant } : {}),
      ownership: 'owned' as const,
      status: device.status,
      ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
      visibleWorkspaceCount: device.visibleWorkspaceCount,
      totalWorkspaceCount: device.totalWorkspaceCount,
    };
  });
  const shared = accessDesktops
    .filter((desktop) => !ownedIds.has(desktop.deviceId))
    .map((desktop) => ({
      ...desktop,
      ownership: 'shared' as const,
      visibleWorkspaceCount: desktop.grant?.status === 'active' ? desktop.grant.workspaces.length : 0,
    }));
  return [...owned, ...shared];
}

export function matchesMobileSessionFilter(
  session: Pick<MobileSession, 'deviceId' | 'workspaceId'>,
  filter: MobileSessionFilter | null,
): boolean {
  if (!filter) return true;
  if (session.deviceId !== filter.deviceId) return false;
  return !filter.workspaceId || session.workspaceId === filter.workspaceId;
}

/** Resolves an online read+prompt target without creating a new navigation contract. */
export function resolveMobileNewSessionAction(
  desktops: MobileDesktopAccess[],
  preferred: { deviceId?: string; workspaceId?: string } = {},
  strictPreferred = false,
): MobileNewSessionAction {
  const targets = desktops.flatMap((desktop) => {
    if (!desktop.online || desktop.grant?.status !== 'active') return [];
    return desktop.grant.workspaces
      .filter((workspace) => workspace.scopes?.includes('read') && workspace.scopes.includes('prompt'))
      .map((workspace) => ({ deviceId: desktop.deviceId, workspaceId: workspace.id }));
  });
  const preferredTarget = targets.find((target) => target.deviceId === preferred.deviceId
    && (!preferred.workspaceId || target.workspaceId === preferred.workspaceId));
  const target = strictPreferred ? preferredTarget : preferredTarget ?? targets[0] ?? null;
  if (target) return { enabled: true, target, disabledReason: null };
  return {
    enabled: false,
    target: null,
    disabledReason: strictPreferred
      ? '当前筛选的设备或空间不在线，或缺少查看和发送权限。请清除筛选、恢复空间或调整权限后重试。'
      : '需要至少一台在线桌面，以及一个同时具备查看和发送权限的可见空间。请在 Web 端恢复空间或调整权限后刷新。',
  };
}

/** Pin the first target once. Later access refreshes must never silently move a draft. */
export function initialDraftTarget(desktops: MobileDesktopAccess[], requestedDeviceId?: string) {
  const available = desktops.filter((item) => item.grant?.status === 'active'
    && item.grant.workspaces.some((space) => space.scopes?.includes('read') && space.scopes.includes('prompt')));
  const desktop = requestedDeviceId
    ? available.find((item) => item.deviceId === requestedDeviceId)
    : available.find((item) => item.online) ?? available[0];
  const workspace = desktop?.grant?.workspaces.find((space) => space.scopes?.includes('read') && space.scopes.includes('prompt'));
  return desktop && workspace ? { deviceId: desktop.deviceId, workspaceId: workspace.id } : null;
}

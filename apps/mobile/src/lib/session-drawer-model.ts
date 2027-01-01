import type {
  MobileAccessWarning,
  MobileDesktopAccess,
  MobileSession,
  MobileSessionList,
  MobileWorkspaceSummary,
} from '@shared/types/mobile';

export type SessionDrawerSelection = {
  readonly deviceId: string;
  readonly workspaceId: string;
};

export type SessionDrawerDeviceData = {
  readonly sessions?: readonly MobileSession[];
  readonly warnings: readonly MobileAccessWarning[];
  readonly loading: boolean;
  readonly error: string | null;
};

export function hasReadWorkspace(desktop: MobileDesktopAccess | undefined): boolean {
  return Boolean(desktop?.grant?.workspaces.some((workspace) => workspace.scopes?.includes('read')));
}

/** Keeps revoked workspace metadata out of the visible list even when old snapshots contain it. */
export function sessionsForWorkspace(
  grouped: ReadonlyMap<string, MobileSession[]> | null,
  workspace: MobileWorkspaceSummary,
): readonly MobileSession[] {
  if (!workspace.scopes?.includes('read')) return [];
  return grouped?.get(workspace.id) ?? [];
}

/** A 200 response with warnings is incomplete and must not replace a usable snapshot. */
export function applySessionListResult(
  current: SessionDrawerDeviceData | undefined,
  list: MobileSessionList,
): SessionDrawerDeviceData {
  if (list.warnings.length > 0) {
    return {
      sessions: current?.sessions,
      warnings: list.warnings,
      loading: false,
      error: null,
    };
  }
  return { sessions: list.sessions, warnings: [], loading: false, error: null };
}

/** Preserves the current route/selection without depending on a full session-list response. */
export function resolveSessionDrawerSelection(
  desktops: readonly MobileDesktopAccess[],
  selected: SessionDrawerSelection,
  current: SessionDrawerSelection,
): SessionDrawerSelection {
  const desktop = desktops.find((item) => item.deviceId === selected.deviceId)
    ?? desktops.find((item) => item.deviceId === current.deviceId)
    ?? desktops[0];
  if (!desktop) return { deviceId: '', workspaceId: '' };

  const workspaces = desktop.grant?.workspaces ?? [];
  const candidates = [
    desktop.deviceId === selected.deviceId ? selected.workspaceId : '',
    desktop.deviceId === current.deviceId ? current.workspaceId : '',
  ];
  const workspaceId = candidates.find((id) => id && workspaces.some((workspace) => workspace.id === id))
    ?? workspaces[0]?.id
    ?? '';
  return { deviceId: desktop.deviceId, workspaceId };
}

/** Old cache versions cannot distinguish a true empty device from a partial response. */
export function groupCachedSessionsByDevice(
  desktops: readonly MobileDesktopAccess[],
  sessions: readonly MobileSession[],
): Record<string, MobileSession[]> {
  const grouped: Record<string, MobileSession[]> = {};
  const allowedDevices = new Set(desktops.map((desktop) => desktop.deviceId));
  for (const session of sessions) {
    if (!allowedDevices.has(session.deviceId)) continue;
    (grouped[session.deviceId] ??= []).push(session);
  }
  return grouped;
}

import { useRouter } from 'expo-router';

import { SessionDrawer } from '@/features/navigation/session-drawer';
import { sessionRouteParams } from '@shared/lib/session-restore';
import type { MobileSession } from '@shared/types/mobile';

/** Persistent Pad browser; replacing params keeps the detail on the same route. */
export function SessionMaster({
  currentSessionId,
  currentDeviceId,
  currentWorkspaceId,
  onCreate,
  disabled,
}: {
  currentSessionId?: string;
  currentDeviceId?: string;
  currentWorkspaceId?: string;
  onCreate?: (deviceId: string, workspaceId: string) => void;
  disabled?: boolean;
}) {
  const router = useRouter();
  const openSession = (session: MobileSession) => {
    if (disabled || (currentSessionId === session.sessionId && currentDeviceId === session.deviceId
      && currentWorkspaceId === session.workspaceId)) return;
    const params = sessionRouteParams(session);
    if (currentSessionId) {
      // Update the current dynamic route in place, preserving its key and master state.
      router.setParams(params);
      return;
    }
    router.replace({ pathname: '/session/[sessionId]', params });
  };

  return (
    <SessionDrawer
      visible
      inline
      currentSessionId={currentSessionId}
      currentDeviceId={currentDeviceId}
      currentWorkspaceId={currentWorkspaceId}
      onClose={() => undefined}
      onCreateSession={(deviceId, workspaceId) => {
        if (disabled) return;
        if (onCreate) onCreate(deviceId, workspaceId);
        else router.replace({ pathname: '/new-session', params: { deviceId, workspaceId } });
      }}
      onOpenSession={openSession}
    />
  );
}

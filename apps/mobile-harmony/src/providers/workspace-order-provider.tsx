import type { ReactNode } from 'react';

import { workspaceOrderStorage } from '@/lib/workspace-order-storage';
import { WorkspaceOrderProvider as SharedWorkspaceOrderProvider } from '@shared/hooks/use-workspace-order';
import { useMobileSession } from '@/providers/mobile-session-provider';

export function WorkspaceOrderProvider({ children }: { readonly children: ReactNode }) {
  const { session } = useMobileSession();
  const scope = session ? { serverUrl: session.serverUrl, accountId: session.user.id } : null;
  return (
    <SharedWorkspaceOrderProvider scope={scope} storage={workspaceOrderStorage}>
      {children}
    </SharedWorkspaceOrderProvider>
  );
}

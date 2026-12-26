import type { HostWorkspace, WorkspaceRegistry } from '../host-api.js';

/** Resolve the wire-compatible workspace path through the DSH 0.4 Environment API. */
export function workspaceMainDirectory(registry: WorkspaceRegistry, workspace: HostWorkspace): string {
  return registry.environments.mainDirectory(workspace.defaultEnvironmentId);
}

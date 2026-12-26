import type { HostWorkspace, WorkspaceRegistry } from '../src/host-api.js';

export interface FixtureWorkspace extends HostWorkspace {
  readonly path: string;
  defaultEnvironmentId: string;
  sessionIds: string[];
}

export function fixtureWorkspace(input: {
  readonly id: string;
  readonly defaultEnvironmentId?: string;
  readonly path: string;
  readonly title: string;
  readonly sessionIds?: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt?: string;
}): FixtureWorkspace {
  return {
    id: input.id,
    defaultEnvironmentId: input.defaultEnvironmentId ?? `env-${input.id}`,
    path: input.path,
    title: input.title,
    sessionIds: [...input.sessionIds ?? []],
    createdAt: input.createdAt ?? 'now',
    updatedAt: input.updatedAt ?? 'now',
  };
}

export function fixtureWorkspaceRegistry(workspaces: FixtureWorkspace[] = []): WorkspaceRegistry {
  const directories = new Map(workspaces.map((workspace) => [workspace.defaultEnvironmentId, workspace.path]));
  return {
    environments: {
      mainDirectory(environmentId) {
        const directory = directories.get(environmentId);
        if (directory === undefined) throw new Error('Unknown test environment');
        return directory;
      },
    },
    list: () => workspaces,
  };
}

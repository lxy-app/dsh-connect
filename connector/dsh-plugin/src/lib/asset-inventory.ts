import type { HostContext } from '../host-api.js';
import { protocolError } from './request-cache.js';
import { workspaceMainDirectory } from './workspace-directory.js';

export interface AssetInventoryItem {
  readonly kind: 'skill' | 'mcp';
  readonly name: string;
  readonly source: string;
  readonly scope: 'device' | 'workspace' | 'unknown';
  readonly state: string;
  readonly detail?: string;
}

export interface AssetInventory {
  readonly workspaceId: string;
  readonly items: readonly AssetInventoryItem[];
  readonly discovery: { readonly skills: 'complete-global-only' | 'incomplete-global-only' | 'unavailable'; readonly mcp: 'global-only' | 'unavailable' };
  readonly truncated: boolean;
}

interface SkillCatalog {
  snapshot(options: { cwd: string; signal?: AbortSignal }): Promise<{
    readonly complete: boolean;
    readonly skills: readonly { readonly name: string; readonly source: string; readonly provider: string }[];
  }>;
}
interface McpCatalog {
  list(): readonly { readonly name: string; readonly configured: boolean; readonly status: { readonly state: string } }[];
}

function skillCatalog(value: unknown): value is SkillCatalog {
  return typeof value === 'object' && value !== null && typeof (value as SkillCatalog).snapshot === 'function';
}
function mcpCatalog(value: unknown): value is McpCatalog {
  return typeof value === 'object' && value !== null && typeof (value as McpCatalog).list === 'function';
}
function safe(value: string): string {
  return value.slice(0, 256).replace(/[\x00-\x1f\x7f]/g, '');
}

/** An Owner-only, local observation. It never reads bodies, paths, credentials or MCP endpoint configuration. */
export async function listLocalAssets(
  ctx: Pick<HostContext, 'workspaceRegistry' | 'get'>,
  workspaceId: string,
  signal: AbortSignal,
): Promise<AssetInventory> {
  if (!workspaceId || workspaceId.length > 128 || signal.aborted) throw protocolError('invalid_request', 'Valid workspace required');
  const workspace = ctx.workspaceRegistry.list().find((item) => item.id === workspaceId);
  if (!workspace) throw protocolError('not_found', 'Workspace not found');
  const items: AssetInventoryItem[] = [];
  let skills: AssetInventory['discovery']['skills'] = 'unavailable';
  const skillService: unknown = ctx.get?.('skills');
  if (skillCatalog(skillService)) {
    try {
      const cwd = workspaceMainDirectory(ctx.workspaceRegistry, workspace);
      const snapshot = await skillService.snapshot({ cwd, signal });
      skills = snapshot.complete ? 'complete-global-only' : 'incomplete-global-only';
      for (const skill of snapshot.skills) {
        items.push({ kind: 'skill', name: safe(skill.name), source: safe(skill.source),
          scope: skill.source.startsWith('project-') ? 'workspace' : 'device', state: 'discovered',
          detail: safe(skill.provider) });
      }
    } catch { skills = 'unavailable'; }
  }
  let mcp: AssetInventory['discovery']['mcp'] = 'unavailable';
  const mcpService: unknown = ctx.get?.('mcpManager');
  if (mcpCatalog(mcpService)) {
    try {
      for (const server of mcpService.list()) {
        items.push({ kind: 'mcp', name: safe(server.name), source: server.configured ? 'managed-config' : 'retained-or-registered',
          scope: 'unknown', state: safe(server.status.state) });
      }
      mcp = 'global-only';
    } catch { mcp = 'unavailable'; }
  }
  if (signal.aborted) throw protocolError('invalid_request', 'Inventory cancelled');
  return { workspaceId, items: items.slice(0, 200), discovery: { skills, mcp }, truncated: items.length > 200 };
}

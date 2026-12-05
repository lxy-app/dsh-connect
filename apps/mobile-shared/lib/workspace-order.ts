export type WorkspaceOrderScope = {
  readonly serverUrl: string;
  readonly accountId: string;
};

export type WorkspaceOrderStorage = {
  read: (key: string) => Promise<string | null>;
  write: (key: string, value: string) => Promise<void>;
};

type WorkspaceOrderRecord = WorkspaceOrderScope & {
  readonly version: 1;
  readonly deviceId: string;
  readonly workspaceIds: readonly string[];
};

// Shared across provider lifetimes so an old, slow save cannot win after re-login.
const workspaceOrderWrites = new Map<string, Promise<boolean>>();

/**
 * The filename is a non-reversible, filesystem-safe cache key. The full scope
 * is also stored in the payload and verified on read to prevent hash-collision
 * or stale-file data from crossing account, Server or desktop boundaries.
 */
export function workspaceOrderStorageKey(scope: WorkspaceOrderScope, deviceId: string): string {
  const identity = JSON.stringify([scope.serverUrl, scope.accountId, deviceId]);
  return `workspace-order-v1-${hashIdentity(identity, 0x811c9dc5)}${hashIdentity(identity, 0x9e3779b9)}`;
}

export function orderWorkspaces<T extends { readonly id: string }>(
  workspaces: readonly T[],
  preferredOrder?: readonly string[],
): T[] {
  const remaining = new Map<string, T>();
  for (const workspace of workspaces) {
    if (!remaining.has(workspace.id)) remaining.set(workspace.id, workspace);
  }

  const ordered: T[] = [];
  for (const id of preferredOrder ?? []) {
    const workspace = remaining.get(id);
    if (!workspace) continue;
    ordered.push(workspace);
    remaining.delete(id);
  }
  for (const workspace of workspaces) {
    if (!remaining.delete(workspace.id)) continue;
    ordered.push(workspace);
  }
  return ordered;
}

export function moveWorkspaceId(
  workspaceIds: readonly string[],
  workspaceId: string,
  targetIndex: number,
): string[] {
  const next = [...workspaceIds];
  const currentIndex = next.indexOf(workspaceId);
  if (currentIndex < 0) return next;
  const boundedTarget = Number.isFinite(targetIndex)
    ? Math.max(0, Math.min(next.length - 1, Math.trunc(targetIndex)))
    : currentIndex;
  if (boundedTarget === currentIndex) return next;
  const [moved] = next.splice(currentIndex, 1);
  if (moved !== undefined) next.splice(boundedTarget, 0, moved);
  return next;
}

export function workspaceReorderTargetIndex(
  currentIndex: number,
  itemCount: number,
  offsetY: number,
  rowHeight: number,
): number {
  if (itemCount <= 0 || currentIndex < 0 || currentIndex >= itemCount) return currentIndex;
  if (!Number.isFinite(offsetY) || !Number.isFinite(rowHeight) || rowHeight <= 0) return currentIndex;
  const distance = offsetY / rowHeight;
  const rowDelta = distance >= 0 ? Math.floor(distance + 0.5) : Math.ceil(distance - 0.5);
  return Math.max(0, Math.min(itemCount - 1, currentIndex + rowDelta));
}

export async function loadWorkspaceOrder(
  storage: WorkspaceOrderStorage,
  scope: WorkspaceOrderScope,
  deviceId: string,
): Promise<readonly string[]> {
  try {
    const key = workspaceOrderStorageKey(scope, deviceId);
    const pendingWrite = workspaceOrderWrites.get(key);
    if (pendingWrite) await pendingWrite;
    const raw = await storage.read(key);
    return parseWorkspaceOrder(raw, scope, deviceId);
  } catch {
    return [];
  }
}

export async function saveWorkspaceOrder(
  storage: WorkspaceOrderStorage,
  scope: WorkspaceOrderScope,
  deviceId: string,
  workspaceIds: readonly string[],
): Promise<boolean> {
  try {
    const record: WorkspaceOrderRecord = {
      version: 1,
      ...scope,
      deviceId,
      workspaceIds: normalizeWorkspaceIds(workspaceIds),
    };
    await storage.write(workspaceOrderStorageKey(scope, deviceId), JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function queueWorkspaceOrderSave(
  storage: WorkspaceOrderStorage,
  scope: WorkspaceOrderScope,
  deviceId: string,
  workspaceIds: readonly string[],
): Promise<boolean> {
  const key = workspaceOrderStorageKey(scope, deviceId);
  const previous = workspaceOrderWrites.get(key) ?? Promise.resolve(true);
  const next = previous.then(() => saveWorkspaceOrder(storage, scope, deviceId, workspaceIds));
  workspaceOrderWrites.set(key, next);
  void next.finally(() => {
    if (workspaceOrderWrites.get(key) === next) workspaceOrderWrites.delete(key);
  });
  return next;
}

export function parseWorkspaceOrder(
  raw: string | null,
  scope: WorkspaceOrderScope,
  deviceId: string,
): readonly string[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!isRecord(value) || value.version !== 1) return [];
    if (value.serverUrl !== scope.serverUrl || value.accountId !== scope.accountId || value.deviceId !== deviceId) {
      return [];
    }
    return Array.isArray(value.workspaceIds) ? normalizeWorkspaceIds(value.workspaceIds) : [];
  } catch {
    return [];
  }
}

export function normalizeWorkspaceIds(value: readonly unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

function hashIdentity(value: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = Math.imul(hash ^ value.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(7, '0');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

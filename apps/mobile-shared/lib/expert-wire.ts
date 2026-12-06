import type {
  ExpertRef,
  SessionExpert,
  SessionExpertRef,
} from '../types/mobile';

const refKeys = ['expertId', 'version', 'sha256'] as const;
const sessionRefKeys = [...refKeys, 'effectiveFromTurn', 'selectionSeq'] as const;
const sessionKeys = ['sessionId', 'workspaceId', 'status', 'current', 'pending', 'currentClear', 'pendingClear', 'error'] as const;

export function readSessionExpert(
  value: unknown,
  expected: { sessionId: string; workspaceId: string },
): SessionExpert | null {
  if (!isExactRecord(value, sessionKeys) || value.sessionId !== expected.sessionId
    || value.workspaceId !== expected.workspaceId || (value.status !== 'ready' && value.status !== 'unknown')) return null;
  if ((value.current !== undefined && value.currentClear !== undefined)
    || (value.pending !== undefined && value.pendingClear !== undefined)) return null;
  if (value.currentClear !== undefined && value.currentClear !== true) return null;
  if (value.pendingClear !== undefined && value.pendingClear !== true) return null;
  const current = value.current === undefined ? undefined : readSessionRef(value.current);
  const pending = value.pending === undefined ? undefined : readSessionRef(value.pending);
  if ((value.current !== undefined && !current) || (value.pending !== undefined && !pending)) return null;
  if (value.error !== undefined && !isNonEmptyString(value.error)) return null;
  return {
    sessionId: value.sessionId,
    workspaceId: value.workspaceId,
    status: value.status,
    ...(current ? { current } : {}),
    ...(pending ? { pending } : {}),
    ...(value.currentClear === true ? { currentClear: true as const } : {}),
    ...(value.pendingClear === true ? { pendingClear: true as const } : {}),
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}

function readSessionRef(value: unknown): SessionExpertRef | null {
  if (!isExactRecord(value, sessionRefKeys)) return null;
  const ref = readRef(value);
  if (!ref || !isNonNegativeInteger(value.effectiveFromTurn) || !isNonNegativeInteger(value.selectionSeq)) return null;
  return { ...ref, effectiveFromTurn: value.effectiveFromTurn, selectionSeq: value.selectionSeq };
}

function readRef(value: Record<string, unknown>): ExpertRef | null {
  if (!isNonEmptyString(value.expertId) || !isNonEmptyString(value.version)
    || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) return null;
  return { expertId: value.expertId, version: value.version, sha256: value.sha256 };
}

function isExactRecord(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const allowed = new Set(keys);
  return Object.keys(value).every((key) => allowed.has(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

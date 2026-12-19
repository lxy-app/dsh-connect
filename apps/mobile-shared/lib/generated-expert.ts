import type {
  MobileExpertRejection,
  MobileGeneratedExpert,
  MobileGeneratedExpertList,
} from '../types/mobile';

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const REVISION = /^[a-f0-9]{64}$/;
const COMMAND = /^\/dshc-expert-[a-z][a-z0-9]*(?:-[a-z0-9]+)*-[a-f0-9]{12}$/;
const MAX_EXPERTS = 200;
const LIST_KEYS: ReadonlySet<string> = new Set(['experts', 'unavailableCount']);
const EXPERT_KEYS: ReadonlySet<string> = new Set([
  'name', 'displayName', 'description', 'profession', 'revision', 'command',
]);
const REJECTION_REASONS: ReadonlySet<string> = new Set([
  'legacy', 'malformed', 'ambiguous', 'unavailable', 'not-injected',
]);
const DEFINITE_EXPERT_ERROR_CODES: ReadonlySet<string> = new Set([
  'expert_changed', 'expert_unavailable', 'method_not_supported', 'method_not_found',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maximum) return null;
  return value;
}

/**
 * Strictly reads the Server validation response. Invalid list metadata is
 * rejected as a whole so the picker never offers a partial or forged expert.
 */
export function readGeneratedExpertList(value: unknown): MobileGeneratedExpertList | null {
  if (!isRecord(value) || !Array.isArray(value.experts)) return null;
  if (Object.keys(value).some((key) => !LIST_KEYS.has(key))) return null;
  const unavailableCount = value.unavailableCount;
  if (typeof unavailableCount !== 'number' || !Number.isSafeInteger(unavailableCount)
    || unavailableCount < 0 || unavailableCount > MAX_EXPERTS) return null;
  if (value.experts.length > MAX_EXPERTS) return null;
  const experts: MobileGeneratedExpert[] = [];
  const names = new Set<string>();
  for (const item of value.experts) {
    if (!isRecord(item)) return null;
    if (Object.keys(item).some((key) => !EXPERT_KEYS.has(key))) return null;
    const name = item.name;
    const displayName = boundedText(item.displayName, 128);
    const description = boundedText(item.description, 4096);
    const profession = boundedText(item.profession, 128);
    const revision = item.revision;
    const command = item.command;
    if (typeof name !== 'string' || name.length > 64 || !NAME.test(name)
      || displayName === null || description === null || profession === null
      || typeof revision !== 'string' || !REVISION.test(revision)
      || typeof command !== 'string' || !COMMAND.test(command)
      || command !== `/dshc-expert-${name}-${revision.slice(0, 12)}`
      || names.has(name)) {
      return null;
    }
    names.add(name);
    experts.push({ name, displayName, description, profession, revision, command });
  }
  return { experts, unavailableCount };
}

export function filterGeneratedExperts(
  experts: readonly MobileGeneratedExpert[],
  query: string,
): readonly MobileGeneratedExpert[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return experts;
  return experts.filter((expert) => [expert.name, expert.displayName, expert.profession, expert.description]
    .some((text) => text.toLocaleLowerCase().includes(needle)));
}

export function sameGeneratedExpertSelection(
  left: { readonly name: string; readonly revision: string } | null | undefined,
  right: { readonly name: string; readonly revision: string } | null | undefined,
): boolean {
  if (!left || !right) return left === right;
  return left.name === right.name && left.revision === right.revision;
}

export function generatedExpertSelectionKey(
  expert: { readonly name: string; readonly revision: string } | null | undefined,
): string {
  return expert ? `${expert.name}@${expert.revision}` : '';
}

/** Mirrors the Connector's exact text prefix for optimistic display/matching only. */
export function generatedExpertPromptText(expert: Pick<MobileGeneratedExpert, 'command'>, text: string): string {
  return text ? `${expert.command} ${text}` : expert.command;
}

export function readMobileExpertRejection(value: unknown): MobileExpertRejection | undefined {
  if (!isRecord(value)) return undefined;
  const reason = value.reason;
  const at = value.at;
  if (typeof reason !== 'string' || !REJECTION_REASONS.has(reason)
    || typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    return undefined;
  }
  return { reason: reason as MobileExpertRejection['reason'], at };
}

export function expertRejectionMessage(reason: MobileExpertRejection['reason']): string {
  switch (reason) {
    case 'legacy': return '旧专家指令已退役。';
    case 'malformed': return '消息中的专家指令格式无效。';
    case 'ambiguous': return '同一条消息里出现了多个专家指令。';
    case 'unavailable': return '专家已失效、版本已变化，或被同名条目覆盖。';
    case 'not-injected': return '当前会话没有加载专家指令的注入能力。';
  }
}

/**
 * True for errors that confirm nothing reached Host admission. Only these may
 * allow corrected input under a fresh requestId; uncertain outcomes must retain
 * the original requestId and identical selection.
 */
export function isDefiniteGeneratedExpertError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; retryable?: unknown };
  if (candidate.retryable === true) return false;
  return typeof candidate.code === 'string' && DEFINITE_EXPERT_ERROR_CODES.has(candidate.code);
}

/** Rejects a message body that the Connector would refuse for a selected expert. */
export function generatedExpertBodyError(text: string): string | null {
  if (text.trimStart().startsWith('/')) return '使用专家时，消息内容不能以「/」开头的命令片段起始；请调整文本后重试。';
  const fragments = text.split(/\s+/);
  if (fragments.some((fragment) => fragment.startsWith('/dshc-expert-'))) {
    return '使用专家时，消息内容不能包含其他专家指令；请移除后重试。';
  }
  return null;
}

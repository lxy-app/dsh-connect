import type {
  MobileInteractionAnswer,
  MobileInteractionApproval,
  MobileInteractionQuestion,
} from '../types/mobile';

const MAX_ACTION_LABEL = 512;
const MAX_APPROVAL_DETAIL = 4_096;
const APPROVAL_KEYS: ReadonlySet<string> = new Set(['approve', 'reject', 'remember']);
const REMEMBER_KEYS: ReadonlySet<string> = new Set(['approve', 'reject']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON Schema maxLength and Rust `chars` count Unicode code points, not JS UTF-16 units. */
function codePointLength(value: string): number {
  return Array.from(value).length;
}

function actionLabel(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim().length === 0
    || codePointLength(value) > MAX_ACTION_LABEL) return null;
  return value;
}

/** Fixed approvals require a non-blank scope detail of at most 4096 code points. */
export function isApprovalDetail(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && codePointLength(value) <= MAX_APPROVAL_DETAIL;
}

/**
 * Strictly reads fixed-approval metadata. Returns null on any malformed label,
 * unknown field, or non-distinct action so callers fail closed instead of
 * degrading a permission prompt into a free-text question.
 */
export function readInteractionApproval(value: unknown): MobileInteractionApproval | null {
  if (!isRecord(value) || Object.keys(value).some((key) => !APPROVAL_KEYS.has(key))) return null;
  const approve = actionLabel(value.approve);
  const reject = actionLabel(value.reject);
  if (!approve || !reject) return null;
  let remember: MobileInteractionApproval['remember'];
  if (value.remember !== undefined) {
    if (!isRecord(value.remember) || Object.keys(value.remember).some((key) => !REMEMBER_KEYS.has(key))) {
      return null;
    }
    const rememberApprove = actionLabel(value.remember.approve);
    const rememberReject = actionLabel(value.remember.reject);
    if (!rememberApprove || !rememberReject) return null;
    remember = { approve: rememberApprove, reject: rememberReject };
  }
  const labels = [approve, reject, ...(remember ? [remember.approve, remember.reject] : [])];
  if (new Set(labels).size !== labels.length) return null;
  return { approve, reject, ...(remember ? { remember } : {}) };
}

/** The 2 (or 4 with `remember`) action labels declared by fixed-approval metadata. */
export function fixedApprovalActionLabels(approval: MobileInteractionApproval): string[] {
  return [
    approval.approve,
    approval.reject,
    ...(approval.remember ? [approval.remember.approve, approval.remember.reject] : []),
  ];
}

/**
 * True only when a question carries well-formed fixed-approval metadata, a
 * non-blank scope detail (up to 4096 code points), and action labels that match
 * its non-multiSelect options exactly (2 options without `remember`, 4 with
 * `remember`; no missing or extra labels).
 */
export function isFixedApprovalQuestion(question: MobileInteractionQuestion): boolean {
  if (!question || typeof question !== 'object' || question.approval === undefined || question.multiSelect) {
    return false;
  }
  if (!isApprovalDetail(question.detail)) return false;
  const approval = readInteractionApproval(question.approval);
  if (!approval) return false;
  const labels = fixedApprovalActionLabels(approval);
  const options: unknown = question.options;
  if (!Array.isArray(options) || options.length !== labels.length) return false;
  const offered = new Set<string>();
  for (const option of options) {
    if (!isRecord(option) || typeof option.label !== 'string') return false;
    offered.add(option.label);
  }
  return offered.size === labels.length && labels.every((label) => offered.has(label));
}

/** A fixed approval can be answered only with one of its exact action labels. */
export function fixedApprovalSelectionValid(
  question: MobileInteractionQuestion,
  selected: readonly string[] | undefined,
): boolean {
  if (!isFixedApprovalQuestion(question) || !question.approval
    || !Array.isArray(selected) || selected.length !== 1) return false;
  const choice = selected[0];
  return typeof choice === 'string' && fixedApprovalActionLabels(question.approval).includes(choice);
}

/**
 * Builds the wire answer for a fixed approval: exactly one selected label and
 * never a `custom` field. Returns null when the draft is not an exact single choice.
 */
export function fixedApprovalAnswer(
  question: MobileInteractionQuestion,
  selected: readonly string[] | undefined,
): MobileInteractionAnswer | null {
  if (!selected || !fixedApprovalSelectionValid(question, selected)) return null;
  const choice = selected[0];
  if (choice === undefined) return null;
  return { id: question.id, selected: [choice] };
}

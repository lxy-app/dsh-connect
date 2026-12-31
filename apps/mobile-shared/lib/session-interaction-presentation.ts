import type { MobileInteraction } from '../types/mobile';
import { fixedApprovalSelectionValid, isFixedApprovalQuestion } from './interaction-approval';
import { formatInteractionDuration, remainingInteractionSeconds } from './interaction-feedback';
import type { InteractionFeedback } from './interaction-feedback';

export {
  fixedApprovalActionLabels,
  fixedApprovalAnswer,
  fixedApprovalSelectionValid,
  isFixedApprovalQuestion,
  readInteractionApproval,
} from './interaction-approval';

export type SupportedInteractionKind = 'approval' | 'question' | 'unsupported';

export function supportedInteractionKind(kind: string): SupportedInteractionKind {
  return kind === 'approval' || kind === 'question' ? kind : 'unsupported';
}

/** Display only: never extend or restart the Server's absolute deadline. */
export function interactionTimeLabel(expiresAt: string, now: number): string {
  const remaining = remainingInteractionSeconds(expiresAt, now);
  if (remaining === 0) return '已到期';
  return `剩余 ${formatInteractionDuration(remaining)}`;
}

export function interactionQuestionIncomplete(interaction: MobileInteraction): boolean {
  return interaction.kind === 'question'
    && (!Array.isArray(interaction.questions) || interaction.questions.length === 0);
}

/** True when a question-kind interaction carries any fixed-approval metadata, valid or not. */
export function interactionHasFixedApproval(interaction: MobileInteraction): boolean {
  return interaction.kind === 'question'
    && Array.isArray(interaction.questions)
    && interaction.questions.some((question) => question?.approval !== undefined);
}

/**
 * Fixed approvals must be one standalone question with exact 2 or 4 matching
 * options. Malformed approval metadata never degrades to a free-text answer.
 */
export function interactionApprovalInvalid(interaction: MobileInteraction): boolean {
  if (!interactionHasFixedApproval(interaction) || !Array.isArray(interaction.questions)) return false;
  return interaction.questions.length !== 1 || !isFixedApprovalQuestion(interaction.questions[0]!);
}

/**
 * Selection readiness for question answers. Ordinary questions keep their
 * free-text/skip behavior; fixed approvals require exactly one valid label.
 */
export function interactionQuestionSelectionReady(
  interaction: MobileInteraction,
  selected: Readonly<Record<string, readonly string[] | undefined>>,
): boolean {
  if (interaction.kind !== 'question' || interactionApprovalInvalid(interaction)) {
    return interaction.kind !== 'question';
  }
  return (interaction.questions ?? []).every((question) => question.approval === undefined
    || fixedApprovalSelectionValid(question, selected[question.id]));
}

export function interactionCanSubmit(
  interaction: MobileInteraction,
  feedback: InteractionFeedback | undefined,
  busyId: string | null,
  now: number,
): boolean {
  return supportedInteractionKind(interaction.kind) !== 'unsupported'
    && !interactionQuestionIncomplete(interaction)
    && !interactionApprovalInvalid(interaction)
    && feedback === undefined
    && busyId !== interaction.interactionId
    && Number.isFinite(Date.parse(interaction.expiresAt))
    && Date.parse(interaction.expiresAt) > now;
}

export function prioritizedInteractions(
  interactions: readonly MobileInteraction[],
  feedback: Readonly<Record<string, InteractionFeedback>>,
  busyId: string | null,
  now: number,
): MobileInteraction[] {
  const pending = interactions.filter((item) => feedback[item.interactionId] === undefined);
  const rank = (item: MobileInteraction): number => {
    if (item.interactionId === busyId) return 0;
    if (interactionCanSubmit(item, undefined, null, now)) return 1;
    return 2;
  };
  return pending.sort((a, b) => rank(a) - rank(b));
}

export function interactionBrief(interaction: MobileInteraction): string {
  if (interaction.kind === 'approval') return interaction.toolName || interaction.title || '工具审批';
  if (interaction.kind === 'question') return interaction.title || '需要回答';
  return '当前版本无法处理的请求';
}

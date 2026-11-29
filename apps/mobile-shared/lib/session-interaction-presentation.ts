import type { MobileInteraction } from '../types/mobile';
import type { InteractionFeedback } from './interaction-feedback';

export type SupportedInteractionKind = 'approval' | 'question' | 'unsupported';

export function supportedInteractionKind(kind: string): SupportedInteractionKind {
  return kind === 'approval' || kind === 'question' ? kind : 'unsupported';
}

/** Display only: never extend or restart the Server's absolute deadline. */
export function interactionTimeLabel(expiresAt: string, now: number): string {
  const deadline = Date.parse(expiresAt);
  if (!Number.isFinite(deadline) || deadline <= now) return '已到期';
  const remaining = Math.ceil((deadline - now) / 1_000);
  if (remaining < 60) return `剩余 ${remaining} 秒`;
  if (remaining < 3_600) return `剩余 ${Math.floor(remaining / 60)} 分 ${remaining % 60} 秒`;
  const hours = Math.floor(remaining / 3_600);
  const minutes = Math.floor((remaining % 3_600) / 60);
  if (hours < 24) return `剩余 ${hours} 小时 ${minutes} 分`;
  const days = Math.floor(hours / 24);
  return `剩余 ${days} 天 ${hours % 24} 小时`;
}

export function interactionQuestionIncomplete(interaction: MobileInteraction): boolean {
  return interaction.kind === 'question'
    && (!Array.isArray(interaction.questions) || interaction.questions.length === 0);
}

export function interactionCanSubmit(
  interaction: MobileInteraction,
  feedback: InteractionFeedback | undefined,
  busyId: string | null,
  now: number,
): boolean {
  return supportedInteractionKind(interaction.kind) !== 'unsupported'
    && !interactionQuestionIncomplete(interaction)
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

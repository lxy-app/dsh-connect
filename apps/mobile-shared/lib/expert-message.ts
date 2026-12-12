import type { MobileExpertDisplay } from '../types/mobile';

export type UserMessageProjection =
  | { readonly kind: 'plain'; readonly text: string }
  | { readonly kind: 'unavailable'; readonly text: string; readonly hint: '无法读取该专家' }
  | {
      readonly kind: 'expert';
      readonly label: string;
      readonly body: string;
      readonly status: 'ready' | 'updated';
    };

const COMMAND = /^\/dshc-expert-[a-z][a-z0-9]*(?:-[a-z0-9]+)*-[a-f0-9]{12}$/;

/** Unknown/malformed optional metadata is ignored, never a transcript failure. */
export function readMobileExpertDisplay(value: unknown): MobileExpertDisplay | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.command !== 'string'
    || (record.status !== 'ready' && record.status !== 'updated' && record.status !== 'unavailable')) {
    return undefined;
  }
  return {
    command: record.command,
    status: record.status,
    ...(typeof record.displayName === 'string' ? { displayName: record.displayName } : {}),
  };
}

/** Display only: the source MobileMessage and its text are never mutated. */
export function projectUserMessage(input: {
  readonly text: string;
  readonly expert?: MobileExpertDisplay;
}): UserMessageProjection {
  const expert = input.expert;
  if (!expert || !COMMAND.test(expert.command) || !input.text.startsWith(expert.command)
    || (input.text.length > expert.command.length && !/^\s/.test(input.text[expert.command.length]!))) {
    return { kind: 'plain', text: input.text };
  }
  if (expert.status === 'unavailable') return { kind: 'unavailable', text: input.text, hint: '无法读取该专家' };
  if ((expert.status !== 'ready' && expert.status !== 'updated') || typeof expert.displayName !== 'string'
    || !expert.displayName.trim()) {
    return { kind: 'plain', text: input.text };
  }
  return {
    kind: 'expert',
    label: `专家 · ${expert.displayName.trim()}${expert.status === 'updated' ? ' · 已更新' : ''}`,
    body: input.text.slice(expert.command.length).trimStart(),
    status: expert.status,
  };
}

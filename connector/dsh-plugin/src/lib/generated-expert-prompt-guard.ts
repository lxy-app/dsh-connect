const PREFIX = '/dshc-expert-';
const TOKEN = /^dshc-expert-[a-z][a-z0-9-]*-[a-f0-9]{12}$/;

interface DirectPart {
  readonly type?: string;
  readonly text?: string;
}

interface DirectMessage {
  readonly role?: string;
  readonly source?: { readonly kind?: string; readonly name?: string };
  readonly content?: readonly DirectPart[];
}

/** Why a step that carries a generated-expert gesture must not reach the model. */
export type GeneratedExpertRejection = 'legacy' | 'malformed' | 'ambiguous' | 'unavailable' | 'not-injected';

/** Pre-admission body problems the Connector can reject before prepending its own token. */
export type GeneratedExpertBodyProblem = 'command' | 'expert-token' | 'retired-expert';

/**
 * Checks the user's unmodified text body before the Connector prepends its
 * selected expert token. The Host pre-step guard remains the final boundary.
 */
export function generatedExpertBodyProblem(parts: readonly string[]): GeneratedExpertBodyProblem | null {
  const first = parts.find((text) => text.trim().length > 0);
  if (first !== undefined && first.trimStart().startsWith('/')) return 'command';
  for (const text of parts) {
    if (/^\/expert(?:\s|$)/.test(text.trimStart())) return 'retired-expert';
    if (text.split(/\s+/).some((fragment) => fragment.startsWith(PREFIX))) return 'expert-token';
  }
  return null;
}

export type GeneratedExpertVerdict =
  | { readonly allowed: true; readonly invoked?: string }
  | { readonly allowed: false; readonly reason: GeneratedExpertRejection };

/**
 * Whether the claimed user message carries a durable attachment part. An
 * attachment-only draft serializes to the bare gesture, so the gesture needs
 * no trailing text when one of these parts rides the same message.
 */
function carriesAttachment(message: DirectMessage): boolean {
  return (message.content ?? []).some((part) => part.type === 'image' || part.type === 'file');
}

/**
 * Fail closed before model dispatch unless exactly one generated-expert gesture
 * resolves to our provider AND this step actually carries its injected
 * instructions. A step that merely resolves must still be refused: the model
 * would otherwise run the message as the ordinary assistant.
 * @param messages - the step's final messages, including skill injections.
 * @param lookup - exact skill resolution for the agent's scope.
 * @returns the verdict; `invoked` names the gesture an allowed step carried.
 */
export async function generatedExpertPromptVerdict(
  messages: readonly DirectMessage[],
  lookup: (name: string) => Promise<{ readonly provider: string } | undefined>,
): Promise<GeneratedExpertVerdict> {
  let invoked: string | undefined;
  for (const message of messages) {
    if (message.role !== 'user' || message.source?.kind !== 'user') continue;
    const attached = carriesAttachment(message);
    for (const part of message.content ?? []) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      // The retired Host command no longer claims manual /expert input. A loaded
      // Connector still refuses that literal at the model boundary; this cannot
      // undo an already accepted user message or replace a missing Client source.
      if (/^\/expert(?:\s|$)/.test(part.text.trimStart())) return { allowed: false, reason: 'legacy' };
      const fragments = part.text.split(/\s+/);
      for (let index = 0; index < fragments.length; index += 1) {
        const fragment = fragments[index];
        if (!fragment?.startsWith(PREFIX)) continue;
        const name = fragment.slice(1);
        if (!TOKEN.test(name) || !(attached || fragments.slice(index + 1).some(Boolean))) {
          return { allowed: false, reason: 'malformed' };
        }
        if (invoked !== undefined) return { allowed: false, reason: 'ambiguous' };
        invoked = name;
      }
    }
  }
  if (invoked === undefined) return { allowed: true };
  try {
    if ((await lookup(invoked))?.provider !== 'dsh-connect-generated-experts') {
      return { allowed: false, reason: 'unavailable' };
    }
  } catch {
    return { allowed: false, reason: 'unavailable' };
  }
  // The registry answered for our provider; the step must also carry the
  // instructions DSH injects for a user-invocable skill of exactly that name.
  const injected = messages.some((message) => message.source?.kind === 'skill-invocation' && message.source.name === invoked);
  return injected ? { allowed: true, invoked } : { allowed: false, reason: 'not-injected' };
}

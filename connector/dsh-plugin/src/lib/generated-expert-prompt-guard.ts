const PREFIX = '/dshc-expert-';
const TOKEN = /^dshc-expert-[a-z][a-z0-9-]*-[a-f0-9]{12}$/;

interface DirectMessage {
  readonly role?: string;
  readonly source?: { readonly kind?: string };
  readonly content?: readonly { readonly type?: string; readonly text?: string }[];
}

/** Fail closed before model dispatch when a generated-expert token no longer resolves exactly. */
export async function generatedExpertPromptAllowed(
  messages: readonly DirectMessage[],
  lookup: (name: string) => Promise<{ readonly provider: string } | undefined>,
): Promise<boolean> {
  const names: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' || message.source?.kind !== 'user') continue;
    for (const part of message.content ?? []) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      // The retired Host command no longer claims manual /expert input. A loaded
      // Connector still refuses that literal at the model boundary; this cannot
      // undo an already accepted user message or replace a missing Client source.
      if (/^\/expert(?:\s|$)/.test(part.text.trimStart())) return false;
      const fragments = part.text.split(/\s+/);
      for (let index = 0; index < fragments.length; index += 1) {
        const fragment = fragments[index];
        if (!fragment?.startsWith(PREFIX)) continue;
        const name = fragment.slice(1);
        if (!TOKEN.test(name) || !fragments.slice(index + 1).some(Boolean)) return false;
        names.push(name);
      }
    }
  }
  if (!names.length) return true;
  if (names.length !== 1) return false;
  try { return (await lookup(names[0]!))?.provider === 'dsh-connect-generated-experts'; }
  catch { return false; }
}

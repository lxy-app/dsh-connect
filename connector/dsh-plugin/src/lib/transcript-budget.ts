import type { TranscriptMessage } from './host-session-adapter.js';

export interface TranscriptBudgetResult {
  readonly messages: TranscriptMessage[];
  /** Whole leading messages were removed from this window and are reachable via nextCursor/beforeSeq. */
  readonly droppedMessages: boolean;
  /** True ONLY when message text itself was shortened; recoverable paging and attachment caps never set it. */
  readonly truncated: boolean;
  /** Attachment metadata exceeded the per-page count or byte budget. */
  readonly attachmentsTrimmed: boolean;
}

/**
 * Applies one budget across user-message and delivered attachments. The Server
 * adds a small response envelope, so the message array keeps 1 KiB of headroom
 * under the 64 KiB wire target.
 *
 * Attachment caps trim attachment metadata in place without removing message
 * entries (so seq positions and paging continuity never change). Whole leading
 * messages are dropped only as cursor-pageable history, never reported as text
 * truncation. `truncated` is reserved for cutting a message's text itself.
 */
export function fitTranscriptBudget(
  input: readonly TranscriptMessage[],
  { maxAttachments = 12, maxBytes = 63 * 1024 } = {},
): TranscriptBudgetResult {
  const messages = input.map((message) => ({
    ...message,
    ...(message.attachments ? { attachments: [...message.attachments] } : {}),
  }));
  let truncated = false;
  let droppedMessages = false;
  let attachmentsTrimmed = false;

  let attachmentCount = countAttachments(messages);
  while (attachmentCount > maxAttachments) {
    const index = messages.findIndex((message) => (message.attachments?.length ?? 0) > 0);
    if (index < 0) break;
    const message = messages[index];
    if (!message || !message.attachments) break;
    const attachments = [...message.attachments];
    attachments.shift();
    message.attachments = attachments;
    attachmentCount -= 1;
    attachmentsTrimmed = true;
  }

  while (byteLength(messages) > maxBytes && messages.length > 0) {
    if (messages.length > 1) {
      messages.shift();
      droppedMessages = true;
      continue;
    }
    const message = messages[0];
    if (!message) break;
    const attachments = [...(message.attachments ?? [])];
    if (attachments.length > 0) {
      attachments.pop();
      message.attachments = attachments;
      attachmentsTrimmed = true;
      continue;
    }
    const original = message.text;
    if (original.length === 0) break;
    const characters = Array.from(original);
    let low = 0;
    let high = characters.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      message.text = characters.slice(0, middle).join('');
      if (byteLength(messages) <= maxBytes) low = middle;
      else high = middle - 1;
    }
    message.text = characters.slice(0, low).join('');
    truncated = true;
    break;
  }

  return { messages, droppedMessages, truncated, attachmentsTrimmed };
}

function countAttachments(messages: readonly TranscriptMessage[]): number {
  return messages.reduce((total, message) => total + (message.attachments?.length ?? 0), 0);
}

function byteLength(messages: readonly TranscriptMessage[]): number {
  return Buffer.byteLength(JSON.stringify(messages));
}

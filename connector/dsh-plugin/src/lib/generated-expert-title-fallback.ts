import { leadingGeneratedExpertToken } from './generated-expert-presentation.js';
import type { GeneratedExpertPresentation } from './generated-expert-presentation.js';

const EXPERT_COMMAND_PREFIX = '/dshc-expert-';
const FALLBACK_MAX_WORDS = 8;
const FALLBACK_MAX_BYTES = 96;
const EMPTY_EXPERT_TITLE = '专家会话';

const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu;
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -\/]*[@-~]/gu;
const ESC_SEQUENCE = /\u001B[@-_]/gu;
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;

interface UnknownRecord {
  readonly [key: string]: unknown;
}

interface ExpertTitleEvent {
  readonly type: string;
  readonly seq: number;
  readonly data: unknown;
}

interface ExpertTitleSession {
  eventAt(seq: number): ExpertTitleEvent | undefined;
  snapshotEvents(): readonly ExpertTitleEvent[];
  append(type: 'session/title', data: {
    readonly title: string;
    readonly messageSeqs: readonly number[];
    readonly source: { readonly kind: 'fallback' };
  }): unknown;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExpertTitleEvent(value: unknown): value is ExpertTitleEvent {
  return isRecord(value) && typeof value.type === 'string' && typeof value.seq === 'number';
}

function isExpertTitleSession(value: unknown): value is ExpertTitleSession {
  return isRecord(value) && typeof value.eventAt === 'function'
    && typeof value.snapshotEvents === 'function' && typeof value.append === 'function';
}

/** Match the Host fallback's terminal-safe, Unicode-aware normalization without a runtime DSH dependency. */
function cleanTitleText(input: string): string {
  return input.replace(OSC_SEQUENCE, '').replace(CSI_SEQUENCE, '').replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '').replace(DIRECTIONAL_CONTROL, '').replace(/\s+/gu, ' ').trim();
}

function truncateUtf8(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let used = 0;
  let output = '';
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8');
    if (used + bytes > maxBytes) break;
    used += bytes;
    output += character;
  }
  return output;
}

/**
 * Build a deterministic title from the human body, never from the invocation token.
 * The raw fallback's byte length is also the budget, so the correction cannot
 * exceed the already accepted Host title's configured maximum.
 */
export function generatedExpertFallbackTitle(body: string, rawTitle: string): string {
  const maxBytes = Math.max(1, Math.min(Buffer.byteLength(rawTitle, 'utf8'), FALLBACK_MAX_BYTES));
  const words = cleanTitleText(body).split(' ').filter(Boolean).slice(0, FALLBACK_MAX_WORDS);
  return truncateUtf8(words.join(' '), maxBytes).trimEnd();
}

function latestTitleEvent(session: ExpertTitleSession): ExpertTitleEvent | undefined {
  return session.snapshotEvents().findLast((event) => event.type === 'session/title');
}

function sourceMessage(session: ExpertTitleSession, event: ExpertTitleEvent): {
  readonly seq: number;
  readonly text: string;
} | undefined {
  if (!isRecord(event.data) || !Array.isArray(event.data.messageSeqs) || event.data.messageSeqs.length !== 1) return undefined;
  const seq = event.data.messageSeqs[0];
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  const source = session.eventAt(seq);
  if (source === undefined || source.type !== 'user/message' || !isRecord(source.data)
    || !isRecord(source.data.source) || source.data.source.kind !== 'user' || !Array.isArray(source.data.content)) return undefined;
  const text = source.data.content.filter((block): block is { readonly type: 'text'; readonly text: string } =>
    isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
  return { seq, text };
}

/**
 * Compatibility projection for DSH 0.2.x, whose deterministic title fallback
 * reads the raw first human message. The original message and model provider
 * stay untouched; only an expert-shaped automatic fallback receives a newer,
 * human-readable fallback event in the same Session Log.
 */
export class GeneratedExpertTitleFallback {
  readonly #presentation: Pick<GeneratedExpertPresentation, 'display'>;
  readonly #warn: (message: string, error: unknown) => void;
  #active = true;

  constructor(
    presentation: Pick<GeneratedExpertPresentation, 'display'>,
    warn: (message: string, error: unknown) => void,
  ) {
    this.#presentation = presentation;
    this.#warn = warn;
  }

  readonly handle = (sessionValue: unknown, eventValue: unknown): void => {
    if (!this.#active || !isExpertTitleSession(sessionValue) || !isExpertTitleEvent(eventValue)
      || eventValue.type !== 'session/title' || !isRecord(eventValue.data)
      || !isRecord(eventValue.data.source) || eventValue.data.source.kind !== 'fallback'
      || typeof eventValue.data.title !== 'string' || !eventValue.data.title.startsWith(EXPERT_COMMAND_PREFIX)) return;
    const session = sessionValue;
    const event = eventValue;
    const message = sourceMessage(session, event);
    if (message === undefined) return;
    const token = leadingGeneratedExpertToken(message.text);
    if (token === undefined || !this.#isCurrent(session, event.seq)) return;

    const rawTitle = eventValue.data.title;
    const body = message.text.slice(token.command.length).trimStart();
    const bodyTitle = generatedExpertFallbackTitle(body, rawTitle);
    if (bodyTitle.length > 0) {
      // DSH forbids append() reentry during session/event publication. A
      // microtask runs before the next paint without violating that boundary.
      queueMicrotask(() => this.#append(session, event.seq, message.seq, bodyTitle));
      return;
    }

    // Attachment-only invocations still get an immediate readable title. The
    // expert name is an optional refinement and must never delay or expose the token.
    let genericSeq: number | undefined;
    queueMicrotask(() => {
      genericSeq = this.#append(session, event.seq, message.seq,
        generatedExpertFallbackTitle(EMPTY_EXPERT_TITLE, rawTitle));
    });
    void this.#presentation.display(token.name, token.revision).then((display) => {
      if (genericSeq === undefined || !this.#active || (display.status !== 'ready' && display.status !== 'updated')
        || typeof display.displayName !== 'string' || !display.displayName.trim()
        || !this.#isCurrent(session, genericSeq)) return;
      const title = generatedExpertFallbackTitle(`专家 · ${display.displayName}`, rawTitle);
      if (title.length > 0) this.#append(session, genericSeq, message.seq, title);
    }).catch((error: unknown) => this.#warn('DSH Connect expert title presentation failed', error));
  };

  dispose(): void {
    this.#active = false;
  }

  #isCurrent(session: ExpertTitleSession, seq: number): boolean {
    return latestTitleEvent(session)?.seq === seq;
  }

  /** Append only while the triggering title is still latest; returns the new title seq. */
  #append(session: ExpertTitleSession, expectedSeq: number, messageSeq: number, title: string): number | undefined {
    if (!this.#active || !this.#isCurrent(session, expectedSeq)) return undefined;
    try {
      session.append('session/title', {
        title,
        messageSeqs: [messageSeq],
        source: { kind: 'fallback' },
      });
      return latestTitleEvent(session)?.seq;
    } catch (error) {
      this.#warn('DSH Connect expert title fallback failed', error);
      return undefined;
    }
  }
}

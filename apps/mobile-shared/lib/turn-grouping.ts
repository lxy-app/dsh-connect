import type { MobileAttachment, MobileMessage, MobileSpeechTarget, MobileTurnInfo } from '../types/mobile';
import { combineTurnInfo } from './turn-info';

/**
 * One DSH turn as the chat renders it: the user's prompt, one folded process
 * group (tool calls and mid-turn steering) and every visible assistant reply
 * in event order. Replies never split the process group apart.
 */
export type TurnProcessGroup = {
  /** Stable identity derived from the owning turn's group key. */
  key: string;
  steps: MobileMessage[];
};

export type TurnGroup = {
  key: string;
  turn?: number;
  user?: MobileMessage;
  /** Process steps folded behind the turn-level disclosure (tool steps and steering). */
  steps: MobileMessage[];
  /** The turn's single folded process group; absent when there are no process steps. */
  process?: TurnProcessGroup;
  /** Every visible assistant text reply in order; rendered continuously outside the fold. */
  replies: MobileMessage[];
  /**
   * Last visible assistant reply when no tool result follows it: the closing
   * reply that anchors feedback and completion-triggered playback.
   */
  closing?: MobileMessage;
  /** Alias of closing for callers migrating from per-message final cards. */
  final?: MobileMessage;
  /** turn/end reason.kind from turn lifecycle metadata when the turn is closed. */
  endReason?: string;
  /** Persistent seq of this turn's turn/end event when known. */
  turnEndSeq?: number;
  /** Display-safe failure summary from turn/end reason.error. */
  endErrorMessage?: string;
  /** Exact turn/start-to-turn/end elapsed milliseconds when known. */
  durationMs?: number;
  /** Every attachment declared inside the turn, de-duplicated. */
  attachments: MobileAttachment[];
  startedAt: number;
  endedAt: number;
};

type Draft = {
  key: string;
  /** Index into the input array where this contiguous run starts. */
  startIndex: number;
  turn?: number;
  user?: MobileMessage;
  entries: MobileMessage[];
};

export function runningTurnIndex(turns: readonly TurnGroup[], active: boolean): number {
  // A trailing user-only group is the new prompt's reply slot. Do not skip back
  // to an older group with content and mark its completed reply as running again.
  return active ? turns.length - 1 : -1;
}

/** Messages within five minutes share one centered time divider. */
export const TIME_DIVIDER_GAP_MS = 5 * 60 * 1_000;

/**
 * Decides whether a turn needs the WorkBuddy-style centered timestamp above it.
 * The gap is measured from the previous turn's last event so a long reply does
 * not force a divider before the very next prompt.
 */
export function shouldShowTimeDivider(
  previous: Pick<TurnGroup, 'endedAt'> | undefined,
  current: Pick<TurnGroup, 'startedAt'>,
  gapMs = TIME_DIVIDER_GAP_MS,
): boolean {
  if (current.startedAt <= 0) return false;
  if (!previous || previous.endedAt <= 0) return true;
  return current.startedAt - previous.endedAt >= gapMs;
}

/**
 * Groups a transcript into DSH turns.
 *
 * DSH emits one `assistant/message` per model step inside a turn, and the
 * user prompt is logged just before its `turn/start`. We therefore bind each
 * prompt to the following tagged assistant turn and group every tagged
 * assistant/tool entry under one stable `turn-<n>` key. A user message that
 * arrives after a turn has already started and is still followed by that
 * same turn's events is steering input for that turn, not a new card.
 * Messages must already be sorted by `seq`.
 */
export function groupTurns(
  messages: readonly MobileMessage[],
  turnInfos?: readonly MobileTurnInfo[],
): TurnGroup[] {
  const byTurn = new Map<number, MobileTurnInfo>();
  for (const info of turnInfos ?? []) {
    if (!Number.isSafeInteger(info.turn) || info.turn <= 0) continue;
    const prev = byTurn.get(info.turn);
    byTurn.set(info.turn, prev ? combineTurnInfo(prev, info) : info);
  }
  return buildDrafts(messages).map((draft) => finalize(draft, byTurn));
}

/**
 * Keeps the newest window of COMPLETE groups (at least `minMessages` items).
 * Unlike a raw `.slice(-N)`, this never cuts a turn between its prompt and its
 * closing reply; callers can page older groups through their history cursor.
 */
export function recentTurnMessages(messages: readonly MobileMessage[], minMessages = 30): MobileMessage[] {
  const limit = Math.max(1, Math.floor(minMessages));
  if (messages.length <= limit) return [...messages];
  const drafts = buildDrafts(messages);
  if (drafts.length === 0) return [];
  const anchorSeq = messages[messages.length - limit]?.seq;
  // Pick the draft containing the message at (length - limit).
  let selected = drafts.length - 1;
  for (let i = drafts.length - 1; i >= 0; i -= 1) {
    const currentStart = messages[drafts[i]?.startIndex ?? 0]?.seq;
    if (currentStart !== undefined && anchorSeq !== undefined && currentStart <= anchorSeq) {
      selected = i;
      break;
    }
  }
  const start = drafts[selected]?.startIndex ?? Math.max(0, messages.length - limit);
  return messages.slice(start);
}

function buildDrafts(messages: readonly MobileMessage[]): Draft[] {
  // Nearest upcoming assistant/tool turn ordinal for each index.
  const upcomingTurn: (number | undefined)[] = new Array<number | undefined>(messages.length).fill(undefined);
  let nextTurn: number | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    upcomingTurn[i] = nextTurn;
    const own = turnOf(message);
    if (own !== undefined && message.role !== 'user') nextTurn = own;
  }

  const drafts: Draft[] = [];
  const usedKeys = new Set<string>();
  const claimKey = (base: string, seq: number): string => {
    if (!usedKeys.has(base)) {
      usedKeys.add(base);
      return base;
    }
    const fallback = `${base}:${seq}`;
    usedKeys.add(fallback);
    return fallback;
  };
  let current: Draft | undefined;

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) continue;
    const turn = turnOf(message);
    if (message.role === 'user') {
      const followingTurn = upcomingTurn[i];
      const steering = current !== undefined
        && current.turn !== undefined
        && followingTurn === current.turn
        && current.entries.length > 0;
      if (steering && current) {
        current.entries.push(message);
        continue;
      }
      const groupTurn = turn ?? followingTurn;
      const baseKey = groupTurn !== undefined ? `turn-${groupTurn}` : `user-${message.seq}`;
      current = {
        key: claimKey(baseKey, message.seq),
        startIndex: i,
        ...(groupTurn !== undefined ? { turn: groupTurn } : {}),
        user: message,
        entries: [],
      };
      drafts.push(current);
      continue;
    }
    if (message.role !== 'assistant' && message.role !== 'tool') continue;
    if (!current) {
      current = {
        key: claimKey(turn !== undefined ? `turn-${turn}` : `seq-${message.seq}`, message.seq),
        startIndex: i,
        ...(turn !== undefined ? { turn } : {}),
        entries: [message],
      };
      drafts.push(current);
      continue;
    }
    if (turn !== undefined) {
      if (current.turn === turn) {
        current.entries.push(message);
        continue;
      }
      if (current.turn === undefined) {
        // A prompt-only group adopts its first tagged assistant turn.
        if (current.user !== undefined && current.entries.length === 0) {
          current.turn = turn;
          current.entries.push(message);
          continue;
        }
        // Untagged entries at a page boundary precede this turn's `turn/start`
        // and belong to the preceding (partially loaded) turn.
        if (current.user === undefined && current.entries.length > 0) {
          current = {
            key: claimKey(`turn-${turn}`, message.seq),
            startIndex: i,
            turn,
            entries: [message],
          };
          drafts.push(current);
          continue;
        }
      }
      current = {
        key: claimKey(`turn-${turn}`, message.seq),
        startIndex: i,
        turn,
        entries: [message],
      };
      drafts.push(current);
      continue;
    }
    current.entries.push(message);
  }

  return drafts;
}

function turnOf(message: MobileMessage): number | undefined {
  return typeof message.turn === 'number' && Number.isSafeInteger(message.turn) && message.turn > 0
    ? message.turn
    : undefined;
}

function finalize(draft: Draft, turnInfos?: ReadonlyMap<number, MobileTurnInfo>): TurnGroup {
  const entries = draft.entries;
  // Visible assistant text replies match DSH's foldedReplies='all' behavior:
  // intermediate prose stays outside the fold in its original order. Only
  // tool calls and mid-turn steering inputs sit inside the process fold.
  const replies = entries.filter(
    (message) => message.role === 'assistant' && message.delivery !== true && message.text.trim().length > 0,
  );
  const lastReply = replies.at(-1);
  const hasToolAfterLastReply = lastReply !== undefined
    && entries.some((message) => message.role === 'tool' && message.seq > lastReply.seq);
  // Only a trailing assistant reply (not followed by another tool execution)
  // is the turn's closing answer. Delivery-only pseudo messages never count.
  const closing = lastReply !== undefined && !hasToolAfterLastReply ? lastReply : undefined;
  const steps = entries.filter(
    (message) => message.role === 'tool' || (message.role === 'user' && message.text.trim().length > 0),
  );
  const process = steps.length > 0 ? { key: `${draft.key}:process`, steps } : undefined;

  const attachments: MobileAttachment[] = [];
  const seen = new Set<string>();
  for (const message of [draft.user, ...entries]) {
    if (!message) continue;
    for (const attachment of message.attachments ?? []) {
      if (seen.has(attachment.attachmentId)) continue;
      seen.add(attachment.attachmentId);
      attachments.push(attachment);
    }
  }

  const times = [draft.user, ...entries]
    .filter((message): message is MobileMessage => message !== undefined)
    .map((message) => Date.parse(message.occurredAt))
    .filter((time) => Number.isFinite(time));
  const startedAt = times.length > 0 ? Math.min(...times) : 0;
  const endedAt = times.length > 0 ? Math.max(...times) : 0;

  const info = draft.turn !== undefined ? turnInfos?.get(draft.turn) : undefined;
  // Only apply turn lifecycle facts when the info is closed for end fields, or
  // start/duration facts that belong to this turn's ordinal.
  const closedInfo = info && info.endSeq !== undefined ? info : undefined;
  return {
    key: draft.key,
    ...(draft.turn !== undefined ? { turn: draft.turn } : {}),
    ...(draft.user ? { user: draft.user } : {}),
    steps,
    ...(process ? { process } : {}),
    replies,
    ...(closing ? { closing, final: closing } : {}),
    ...(closedInfo?.reason ? { endReason: closedInfo.reason } : {}),
    ...(closedInfo?.endSeq !== undefined ? { turnEndSeq: closedInfo.endSeq } : {}),
    ...(closedInfo?.errorMessage ? { endErrorMessage: closedInfo.errorMessage } : {}),
    ...(info?.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
    attachments,
    startedAt,
    endedAt,
  };
}

/** Complete visible Markdown of a turn (every reply paragraph, separated by a blank line). */
export function turnReplyMarkdown(group: Pick<TurnGroup, 'replies'>): string {
  return group.replies
    .map((message) => message.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

/** Ordered persistent assistant message targets used by Host-native multi-segment playback. */
export function turnSpeechTargets(
  group: Pick<TurnGroup, 'replies'>,
  scope: Omit<MobileSpeechTarget, 'messageId'>,
): MobileSpeechTarget[] {
  const targets: MobileSpeechTarget[] = [];
  const seen = new Set<string>();
  for (const message of group.replies) {
    if (message.idPersistent !== true || !message.id || seen.has(message.id)) continue;
    seen.add(message.id);
    targets.push({ ...scope, messageId: message.id });
  }
  return targets;
}

/** Human label shared by both runtime shells; it does not affect group boundaries. */
export function toolStepLabel(toolName?: string): string {
  const name = (toolName ?? '').toLowerCase();
  if (/bash|shell|exec|command|terminal|run/.test(name)) return '运行命令';
  if (/read|view|open|cat|list/.test(name)) return '读取';
  if (/write|edit|create|patch|apply/.test(name)) return '写入';
  if (/grep|search|glob|find|query/.test(name)) return '检索';
  if (/fetch|http|browse|web/.test(name)) return '访问';
  if (/task|agent|subagent/.test(name)) return '调用';
  return toolName || '步骤';
}

export function processGroupTitle(group: Pick<TurnProcessGroup, 'steps'>): string {
  const labels = [...new Set(group.steps.map((step) => step.role === 'tool' ? toolStepLabel(step.toolName) : '过程'))];
  return labels.length === 1 && labels[0] ? labels[0] : '执行过程';
}

/** Process disclosure defaults open while a turn is running; an explicit choice always wins. */
export function processGroupOpen(
  manual: boolean | undefined,
  running: boolean,
  latest = true,
): boolean {
  return manual ?? (running && latest);
}
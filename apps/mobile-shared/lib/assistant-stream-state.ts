export type AssistantStreamState = {
  attemptId: string | null;
  text: string;
  clearAfter: number;
};

export const initialAssistantStreamState: AssistantStreamState = {
  attemptId: null,
  text: '',
  clearAfter: 0,
};

/** A new attempt owns a new streaming baseline; reconnecting the same one does not erase it. */
export function beginAssistantStream(
  current: AssistantStreamState,
  attemptId: string | undefined,
  latestSeq: number,
): AssistantStreamState {
  if (attemptId !== undefined && current.attemptId === attemptId) return current;
  return { attemptId: attemptId ?? null, text: '', clearAfter: latestSeq };
}

export function appendAssistantDelta(
  current: AssistantStreamState,
  attemptId: string | undefined,
  delta: string,
): AssistantStreamState {
  if (attemptId !== undefined && current.attemptId !== attemptId) return current;
  return { ...current, text: current.text + delta };
}

export function endAssistantStream(
  current: AssistantStreamState,
  attemptId: string | undefined,
): AssistantStreamState {
  if (attemptId !== undefined && current.attemptId !== attemptId) return current;
  return { ...current, attemptId: null };
}

/** An older finalized Turn must not erase a newer attempt's in-flight text. */
export function shouldClearAssistantStream(
  current: AssistantStreamState,
  messages: readonly { role: string; seq: number }[],
): boolean {
  if (current.attemptId !== null) return false;
  return messages.some((message) => message.role === 'assistant' && message.seq > current.clearAfter);
}

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  appendAssistantDelta,
  beginAssistantStream,
  endAssistantStream,
  initialAssistantStreamState,
  shouldClearAssistantStream,
} from '@shared/lib/assistant-stream-state';

test('a new Turn keeps its streamed delta when an older final transcript refreshes', () => {
  const first = beginAssistantStream(initialAssistantStreamState, 'turn-1', 10);
  const oldText = appendAssistantDelta(first, 'turn-1', 'old answer');
  const ended = endAssistantStream(oldText, 'turn-1');
  const second = beginAssistantStream(ended, 'turn-2', 12);
  const delta = appendAssistantDelta(second, 'turn-2', 'new answer');
  assert.equal(delta.text, 'new answer');
  assert.equal(shouldClearAssistantStream(delta, [{ role: 'assistant', seq: 11 }]), false);
  const finished = endAssistantStream(delta, 'turn-2');
  assert.equal(shouldClearAssistantStream(finished, [{ role: 'assistant', seq: 13 }]), true);
});

test('reconnecting one attempt preserves its text and ignores older attempt deltas', () => {
  const started = beginAssistantStream(initialAssistantStreamState, 'attempt-b', 20);
  const text = appendAssistantDelta(started, 'attempt-b', 'current');
  assert.equal(beginAssistantStream(text, 'attempt-b', 21), text);
  assert.equal(appendAssistantDelta(text, 'attempt-a', 'stale'), text);
  assert.equal(appendAssistantDelta(text, 'attempt-b', ' next').text, 'current next');
});

test('new attempt resets the baseline to the latest durable sequence', () => {
  const started = beginAssistantStream(initialAssistantStreamState, 'attempt-a', 42);
  assert.equal(started.clearAfter, 42);
  assert.equal(started.text, '');
  assert.equal(shouldClearAssistantStream(started, [{ role: 'user', seq: 100 }]), false);
});

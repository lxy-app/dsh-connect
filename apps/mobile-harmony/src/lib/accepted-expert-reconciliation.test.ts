import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../features/session/chat-screen.tsx', import.meta.url).pathname, 'utf8');

test('chat does not query or enforce retired Expert session state', () => {
  assert.doesNotMatch(source, /useSessionExpert|getSessionExpert|refreshExpert|legacyExpertPromptBlocker|旧专家会话只读/);
});

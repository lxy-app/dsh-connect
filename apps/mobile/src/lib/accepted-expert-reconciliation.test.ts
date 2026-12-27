import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = readFileSync(fileURLToPath(new URL('../features/session/chat-screen.tsx', import.meta.url)), 'utf8');

test('chat does not query or enforce retired Expert session state', () => {
  assert.doesNotMatch(source, /useSessionExpert|getSessionExpert|refreshExpert|legacyExpertPromptBlocker|旧专家会话只读/);
});

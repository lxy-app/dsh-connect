import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = readFileSync(fileURLToPath(new URL('../features/session/chat-screen.tsx', import.meta.url)), 'utf8');

test('retired Expert cannot be selected or sent; old Host state is checked before ordinary prompt', () => {
  assert.doesNotMatch(source, /<ExpertSheet|promptMobileSessionExpert|onOpenExperts|setPendingExpert/);
  assert.match(source, /const projection = await refreshExpert\(\)/);
  assert.match(source, /const latestProjection = await refreshExpert\(\)/);
  assert.match(source, /legacyExpertPromptBlocker\(projection, true\)/);
  assert.match(source, /legacyExpertPromptBlocker\(latestProjection, true\)/);
  assert.ok(source.indexOf('const latestProjection = await refreshExpert()') < source.indexOf('await authorized((serverUrl, token) => promptMobileSession('));
});

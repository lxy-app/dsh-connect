import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Desktop client retains legacy tombstone but never forwards old Expert prompts', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /call\(ctx, 'expert\.session\.prompt'/);
  assert.match(source, /inputTriggers\.registerSource\(sourceFor\(t\)\)/);
  assert.match(source, /旧专家指令已退役/);
  assert.doesNotMatch(source, /expertSendClear|expertSend\)/);
  assert.doesNotMatch(source, /name: 'conversation\.input\.overlay'/);
});

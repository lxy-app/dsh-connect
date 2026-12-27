import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Desktop client has no legacy Expert command or Session compatibility path', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /expert\.session\.(prompt|get|reconcile)/);
  assert.doesNotMatch(source, /sourceFor\(t\)/);
  assert.doesNotMatch(source, /expertSendClear|expertSend\)/);
  assert.doesNotMatch(source, /name: 'conversation\.input\.overlay'/);
});

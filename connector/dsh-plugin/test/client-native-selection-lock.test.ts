import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('Client does not expose native expert selection, wake, or retry even on a capable Host', async () => {
  const source = await readFile(new URL('../../dist/client.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /expert\.session\.select|expert\.session\.wake/);
  assert.doesNotMatch(source, /registerOrdinarySubmitGuard|nativeSelect|expertRetrySelection/);
  assert.doesNotMatch(source, /expert\.session\.get/);
});

import assert from 'node:assert/strict';
import test from 'node:test';

import { readSessionExpert } from '@shared/lib/expert-wire';

const expected = { sessionId: 's', workspaceId: 'w' };
const ref = { expertId: 'pm', version: 'v1.0.0', sha256: 'a'.repeat(64), effectiveFromTurn: 2, selectionSeq: 8 };

test('readSessionExpert preserves strict legacy projection parsing', () => {
  assert.deepEqual(readSessionExpert({ ...expected, status: 'ready', currentClear: true }, expected), {
    ...expected, status: 'ready', currentClear: true,
  });
  assert.deepEqual(readSessionExpert({ ...expected, status: 'ready', pendingClear: true }, expected), {
    ...expected, status: 'ready', pendingClear: true,
  });
  assert.deepEqual(readSessionExpert({ ...expected, status: 'ready', current: ref }, expected)?.current, ref);
  assert.equal(readSessionExpert({ ...expected, status: 'ready', current: ref, currentClear: true }, expected), null);
  assert.equal(readSessionExpert({ ...expected, status: 'ready', pending: ref, pendingClear: true }, expected), null);
  assert.equal(readSessionExpert({ ...expected, status: 'ready', currentClear: false }, expected), null);
  assert.equal(readSessionExpert({ ...expected, status: 'ready', extra: true }, expected), null);
  assert.equal(readSessionExpert({ ...expected, status: 'ready' }, { ...expected, workspaceId: 'other' }), null);
});

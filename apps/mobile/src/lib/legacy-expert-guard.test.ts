import assert from 'node:assert/strict';
import test from 'node:test';

import { legacyExpertPromptBlocker } from '@shared/lib/legacy-expert-guard';
import type { SessionExpert } from '@shared/types/mobile';

const ordinary: SessionExpert = { sessionId: 'ses', workspaceId: 'ws', status: 'ready' };
const expert = { expertId: 'legacy', version: 'v1', sha256: 'a'.repeat(64), effectiveFromTurn: 1, selectionSeq: 2 };

test('legacy Expert projection rejects unreadable, unknown, current and pending sessions', () => {
  assert.ok(legacyExpertPromptBlocker(null, false));
  assert.ok(legacyExpertPromptBlocker(null, true));
  assert.ok(legacyExpertPromptBlocker({ ...ordinary, status: 'unknown' }, true));
  assert.ok(legacyExpertPromptBlocker({ ...ordinary, current: expert }, true));
  assert.ok(legacyExpertPromptBlocker({ ...ordinary, pending: expert }, true));
  assert.ok(legacyExpertPromptBlocker({ ...ordinary, pendingClear: true }, true));
  assert.equal(legacyExpertPromptBlocker(ordinary, true), null);
  assert.equal(legacyExpertPromptBlocker({ ...ordinary, currentClear: true }, true), null);
});

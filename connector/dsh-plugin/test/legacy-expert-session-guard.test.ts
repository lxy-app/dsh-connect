import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyExpertSessionSafe } from '../src/lib/experts/runtime.js';
import { readFile } from 'node:fs/promises';
import { emptyProjection } from '../src/lib/experts/projection.js';
import { emptyPreselectState, EXPERT_GUARD_ID } from '../src/lib/experts/preselect.js';

test('legacy Host pre-step refuses model dispatch even for native user input', async () => {
  const runtime = await readFile(new URL('../../src/lib/experts/runtime.ts', import.meta.url), 'utf8');
  assert.match(runtime, /if \(!legacyExpertSessionSafe\(historical, this\.preselectState\(agent\.session\)\)\)/);
  assert.match(runtime, /return \{ kind: 'reject' \}/);
  assert.doesNotMatch(runtime, /register\(\{\s*name: EXPERT_COMMAND/);
});

test('new Session without legacy facts allows ordinary input', () => {
  assert.equal(legacyExpertSessionSafe(emptyProjection()), true);
  assert.equal(legacyExpertSessionSafe(emptyProjection(), emptyPreselectState()), true);
});

test('unknown legacy request invisible in wire selected/built still blocks ordinary input', () => {
  const base = emptyProjection();
  const unsafe = { ...base, requests: { old: {
    intentHash: 'a', promptHash: 'b', expert: null, targetMessageId: 'message', stage: 'unknown' as const,
    observedMessageId: null, intentSeq: 1, selectedSeq: null, claimedSeq: null,
    admittedSeq: null, builtSeq: null, builtTurn: null, conflict: false,
  } } };
  assert.equal(unsafe.view.selected, null);
  assert.equal(unsafe.view.built, null);
  assert.equal(legacyExpertSessionSafe(unsafe), false);
  assert.equal(legacyExpertSessionSafe(base, { ...emptyPreselectState(), unknown: true }), false);
  assert.equal(legacyExpertSessionSafe(base, {
    ...emptyPreselectState(), requiredGuardIds: [EXPERT_GUARD_ID],
  }), false);
});

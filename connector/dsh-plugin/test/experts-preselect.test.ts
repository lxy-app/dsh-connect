import assert from 'node:assert/strict';
import test from 'node:test';
import { EXPERT_GUARD_ID, foldPreselect, emptyPreselectState, matchingPreselectRequest, readPreselectIntent } from '../src/lib/experts/preselect.js';
import type { PreselectIntent, PreselectState } from '../src/lib/experts/preselect.js';

const expert = { expertId: 'expert1', version: '1', sha256: 'a'.repeat(64) };
const intent: PreselectIntent = { v: 1, sessionId: 's1', workspaceId: 'ws1', requestId: 'req1', expert };
function event(type: string, seq: number, data: unknown) { return { type, seq, data }; }
function folded(events: readonly ReturnType<typeof event>[]): PreselectState {
  return events.reduce<PreselectState>(foldPreselect, emptyPreselectState());
}

test('preselect requires exact fields and an explicit clear', () => {
  assert.deepEqual(readPreselectIntent(intent), intent);
  assert.throws(() => readPreselectIntent({ ...intent, unknown: true }), { code: 'invalid_request' });
  assert.throws(() => readPreselectIntent({ ...intent, expert: null }), { code: 'invalid_request' });
  assert.deepEqual(readPreselectIntent({ ...intent, expert: null, clearExpert: true }),
    { ...intent, expert: null, clearExpert: true });
});

test('durable guard requirement precedes successful selection and clear follows done', () => {
  const required = event('session/prompt-guard', 0, { requiredGuardIds: ['other/guard', EXPERT_GUARD_ID] });
  const run = event('command/run', 1, { name: 'expert-preselect', commandId: 'cmd1', args: JSON.stringify(intent) });
  const done = event('command/done', 2, { commandId: 'cmd1', kind: 'success' });
  const pending = folded([required, run]);
  assert.equal(pending.requests.req1?.status, 'pending');
  assert.equal(matchingPreselectRequest(pending, intent), 'pending');
  assert.equal(pending.selected, null);
  const selected = folded([required, run, done]);
  assert.deepEqual(selected.selected, { expert, requestId: 'req1', seq: 2 });
  assert.equal(matchingPreselectRequest(selected, intent), 'done');
  assert.throws(() => matchingPreselectRequest(selected, { ...intent, expert: { ...expert, version: '2' } }),
    { code: 'idempotency_conflict' });
  const clear = { ...intent, expert: null, clearExpert: true, requestId: 'req2' };
  const cleared = folded([required, run, done,
    event('command/run', 3, { name: 'expert-preselect', commandId: 'cmd2', args: JSON.stringify(clear) }),
    event('command/done', 4, { commandId: 'cmd2', kind: 'success' }),
    event('session/prompt-guard', 5, { requiredGuardIds: ['other/guard'] })]);
  assert.deepEqual(cleared.selected, { expert: null, requestId: 'req2', seq: 4 });
  assert.deepEqual(cleared.requiredGuardIds, ['other/guard']);
});

test('unauthorized physical run with a completed logical request cannot reopen it', () => {
  const required = event('session/prompt-guard', 0, { requiredGuardIds: [EXPERT_GUARD_ID] });
  const run = event('command/run', 1, { name: 'expert-preselect', commandId: 'original', args: JSON.stringify(intent) });
  const done = event('command/done', 2, { commandId: 'original', kind: 'success' });
  const duplicate = event('command/run', 3, { name: 'expert-preselect', commandId: 'direct', args: JSON.stringify(intent) });
  const orphan = folded([required, run, done, duplicate]);
  assert.equal(orphan.requests.req1?.status, 'done');
  assert.equal(orphan.malformedRuns.direct, 3);
  assert.deepEqual(orphan.selected, { expert, requestId: 'req1', seq: 2 });
  const settled = foldPreselect(orphan, event('command/done', 4, { commandId: 'direct', kind: 'error' }));
  assert.deepEqual(settled.malformedRuns, {});
  assert.equal(matchingPreselectRequest(settled, intent), 'done');
  assert.deepEqual(settled.selected, orphan.selected);
});

test('fork prefix retains required guard and unknown command run locks selection', () => {
  const required = event('session/prompt-guard', 0, { requiredGuardIds: [EXPERT_GUARD_ID] });
  const run = event('command/run', 1, { name: 'expert-preselect', commandId: 'cmd1', args: JSON.stringify(intent) });
  const done = event('command/done', 2, { commandId: 'cmd1', kind: 'success' });
  const fork = folded([required, run, done]);
  assert.deepEqual(folded([required, run, done]), fork);
  const orphan = folded([required, run]);
  assert.equal(orphan.requests.req1?.status, 'pending');
  assert.equal(orphan.requiredGuardIds.includes(EXPERT_GUARD_ID), true);
  const malformed = folded([event('command/run', 0, { name: 'expert-preselect', commandId: 'cmd', args: '{' })]);
  assert.equal(malformed.malformedRuns.cmd, 0);
  assert.deepEqual(folded([event('command/run', 0, { name: 'expert-preselect', commandId: 'cmd', args: '{' }),
    event('command/done', 1, { commandId: 'cmd', kind: 'error' })]).malformedRuns, {});
});

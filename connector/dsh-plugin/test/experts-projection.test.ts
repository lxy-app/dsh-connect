import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExpertIntent, LogEvent } from '../src/lib/experts/projection.js';
import { foldExpertEvent, foldLog, intentDigest, projectionDefinition, readIntent } from '../src/lib/experts/projection.js';
import { sessionProjectionResult, sessionResultFromView } from '../src/lib/experts/runtime.js';

const ref = { expertId: 'pm', version: '1', sha256: 'a'.repeat(64) };
const intent: ExpertIntent = { v: 1, requestId: 'req-1', messageId: 'msg-1', expert: ref, prompt: 'real prompt' };
const message = { id: 'msg-1', role: 'user', source: { kind: 'user', rpcId: 'req-1' }, content: [{ type: 'text', text: 'real prompt' }] };

function run(seq = 0, commandId = 'cmd-1', value = intent): LogEvent {
  return { type: 'command/run', seq, data: { commandId, name: 'expert', args: JSON.stringify(value) } };
}
function inbox(seq = 1, value: unknown = message): LogEvent {
  return { type: 'agent/inbox/spliced', seq, data: { target: 'next-step', start: 0, inserted: [value] } };
}
function user(seq = 3, value: unknown = message): LogEvent { return { type: 'user/message', seq, data: value }; }
function life(value = intent, target = message): LogEvent[] {
  return [run(0, 'cmd-1', value), inbox(1, target),
    { type: 'agent/inbox/spliced', seq: 2, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
    { type: 'turn/start', seq: 3, data: { turn: 1 } },
    { type: 'step/start', seq: 4, data: { turn: 1, step: 1 } }, user(5, target),
    { type: 'request/header', seq: 6, data: { reason: 'series' } }];
}

test('retired unknown Expert request is visible as unknown even without selected or built wire ref', () => {
  const state = foldLog([run(), { type: 'command/done', seq: 1,
    data: { commandId: 'cmd-1', result: { kind: 'success' } } }]);
  assert.equal(state.requests['req-1']?.stage, 'unknown');
  assert.equal(state.view.selected, null);
  assert.equal(state.view.built, null);
  assert.equal(state.view.hasLegacyHistory, true);
  assert.deepEqual(sessionProjectionResult('s1', 'ws1', { kind: 'sequenced', asOfSeq: 1,
    values: { dshConnectExpert: state.view } }),
  { sessionId: 's1', workspaceId: 'ws1', status: 'unknown', error: 'legacy_expert_retired' });
});

test('per-request facts bind selected/admitted/request-built to target message', () => {
  const state = foldLog(life());
  const request = state.requests['req-1'];
  assert.equal(request?.stage, 'request-built');
  assert.equal(request?.observedMessageId, 'msg-1');
  assert.equal(request?.admittedSeq, 5);
  assert.equal(request?.builtSeq, 6);
  assert.deepEqual(state.view.selected?.expert, ref);
  assert.equal(state.view.built?.selectionSeq, 1);
  assert.equal(state.view.built?.effectiveFromTurn, 1);
  projectionDefinition().wire.viewSchema.parse(state.view);
  const result = sessionResultFromView('s1', 'ws1', state.view);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') assert.equal(result.current?.selectionSeq, 1);
  const sameAgain = sessionResultFromView('s1', 'ws1', { ...state.view,
    selected: { requestId: 'req-2', messageId: 'msg-2', expert: ref, selectionSeq: 6 } });
  assert.equal(sameAgain.status, 'ready');
  if (sameAgain.status === 'ready') assert.equal(sameAgain.pending, undefined);
});

test('ordinary input cannot steal requestId and does not clear the current step target', () => {
  const stolen = { ...message, id: 'ordinary-id' };
  const stolenState = foldLog(life(intent, stolen));
  assert.equal(stolenState.view.selected, null);
  assert.equal(stolenState.requests['req-1']?.admittedSeq, null);

  const ordinary = { id: 'ordinary-2', role: 'user', source: { kind: 'user', rpcId: 'ordinary' }, content: [{ type: 'text', text: 'ordinary' }] };
  const state = foldLog([...life().slice(0, 6), user(6, ordinary), { type: 'request/header', seq: 7, data: {} }]);
  assert.equal(state.requests['req-1']?.stage, 'request-built');
  assert.equal(state.view.built?.messageId, 'msg-1');
});

test('command/done never erases pending or admitted side effects', () => {
  const done: LogEvent = { type: 'command/done', seq: 2, data: { commandId: 'cmd-1', result: { kind: 'error', text: 'outcome_unknown' } } };
  assert.equal(foldLog([run(), inbox(), done]).requests['req-1']?.stage, 'pending');
  assert.equal(foldLog([...life().slice(0, 6), { ...done, seq: 6 }]).requests['req-1']?.stage, 'admitted');
});

test('same requestId conflicting content is marked without duplicating exact admission', () => {
  const other: ExpertIntent = { ...intent, messageId: 'msg-2', prompt: 'different' };
  const conflict = foldLog([run(0, 'a'), run(1, 'b', other)]);
  assert.equal(conflict.requests['req-1']?.conflict, true);
  assert.notEqual(intentDigest(intent), intentDigest(other));
  const same = foldLog([run(0, 'a'), run(1, 'b'), inbox(2), user(3)]);
  assert.equal(same.requests['req-1']?.observedMessageId, 'msg-1');
  assert.equal(same.requests['req-1']?.conflict, false);
  assert.equal(readIntent(JSON.stringify(intent)).messageId, 'msg-1');
});

test('real target→runtime-context→header sequence completes only step target across checkpoint tail', () => {
  const runtimeContext = { id: 'runtime', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'runtime' }] };
  const events = [...life().slice(0, 6), user(6, runtimeContext), { type: 'request/header', seq: 7, data: {} }];
  const checkpoint = projectionDefinition().stateSchema.parse(JSON.parse(JSON.stringify(foldLog(events.slice(0, 5)))));
  const tail = events.slice(5).reduce(foldExpertEvent, checkpoint);
  const full = foldLog(events);
  assert.deepEqual(tail, full);
  assert.equal(full.requests['req-1']?.stage, 'request-built');
  assert.equal(full.requests['req-1']?.builtSeq, 7);
  assert.equal(full.view.built?.messageId, 'msg-1');
});

test('canceled/claimed and remove-reinsert retain recovery truth', () => {
  const cancel: LogEvent = { type: 'agent/inbox/spliced', seq: 2,
    data: { target: 'next-step', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } };
  assert.equal(foldLog([run(), inbox(), cancel]).requests['req-1']?.stage, 'canceled');
  const claimed = { ...cancel, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } };
  assert.equal(foldLog([run(), inbox(), claimed]).requests['req-1']?.stage, 'claimed');
  const resumed = foldLog([run(), inbox(), cancel, inbox(3)]);
  assert.equal(resumed.requests['req-1']?.stage, 'pending');
  assert.equal(resumed.inbox['next-step'].length, 1);
});

test('explicit standard selection survives fork but inherited headers are not child evidence', () => {
  const clearIntent: ExpertIntent = { ...intent, requestId: 'clear-1', expert: null, clearExpert: true };
  const clearMessage = { ...message, source: { kind: 'user', rpcId: 'clear-1' } };
  const inherited = foldLog(life(clearIntent, clearMessage), 7);
  assert.equal(inherited.view.selected?.expert, null);
  assert.equal(inherited.view.built, null);
  const result = sessionResultFromView('s1', 'ws1', inherited.view);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') {
    assert.equal(result.pendingClear, true);
    assert.equal(result.currentClear, undefined);
  }
  const pendingFork = foldLog([run(), inbox()], 2);
  assert.equal(pendingFork.requests['req-1']?.stage, 'pending');
  assert.equal(foldExpertEvent(pendingFork, { type: 'request/header', seq: 2, data: {} }).view.built, null);
});

test('request-built clear produces currentClear and checkpoint+tail equals cold fold', () => {
  const clearIntent: ExpertIntent = { ...intent, expert: null, clearExpert: true };
  const events = life(clearIntent);
  const current = foldLog(events);
  assert.equal(current.view.built?.expert, null);
  const result = sessionResultFromView('s1', 'ws1', current.view);
  assert.equal(result.status, 'ready');
  if (result.status === 'ready') assert.equal(result.currentClear, true);

  const checkpoint = foldLog(life().slice(0, 3));
  const restored = projectionDefinition().stateSchema.parse(JSON.parse(JSON.stringify(checkpoint)));
  const tail = life().slice(3).reduce(foldExpertEvent, restored);
  assert.deepEqual(tail, foldLog(life()));
});

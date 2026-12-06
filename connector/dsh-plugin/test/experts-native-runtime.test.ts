import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExpertHostAgent, ExpertHostSession, SessionWireEvent } from '../src/host-api.js';
import { ExpertRuntime } from '../src/lib/experts/runtime.js';
import type { ExpertHostContext } from '../src/lib/experts/runtime.js';
import { EXPERT_GUARD_ID, foldPreselect, emptyPreselectState } from '../src/lib/experts/preselect.js';
import type { PreselectState } from '../src/lib/experts/preselect.js';
import { foldLog } from '../src/lib/experts/projection.js';

const expert = { expertId: 'legacy', version: '1', sha256: 'a'.repeat(64) };
const intent = { v: 1, sessionId: 's1', workspaceId: 'ws1', requestId: 'req-1', expert };
function fixture() {
  const events: SessionWireEvent[] = [];
  const session: ExpertHostSession = { id: 's1', inheritedEventCount: 0, snapshotEvents: () => events };
  const agent: ExpertHostAgent = { id: 's1', session, status: 'idle',
    inbox: { nextStep: [], nextTurn: [], remove: () => false, prepend: () => {} },
    steer: () => {}, runMaintenance: async (job) => job(new AbortController().signal) };
  const prompt = new Map<string, (a: ExpertHostAgent) => void>();
  const claim = new Map<string, (a: ExpertHostAgent) => void>();
  const registeredCommands: string[] = [];
  const preselectState = (): PreselectState => events.reduce<PreselectState>(foldPreselect, emptyPreselectState());
  const append = (type: string, data: unknown) => events.push({ type, data, seq: events.length, time: Date.now() });
  const ctx = {
    sessionController: {
      resolveAgent: async () => ({ agent }),
      projections: async () => ({ kind: 'sequenced', asOfSeq: events.length - 1,
        values: { dshConnectExpert: foldLog(events).view, dshConnectExpertPreselect: preselectState() } }),
      registerPromptGuard: (id: string, guard: (a: ExpertHostAgent) => void) => { prompt.set(id, guard); return () => prompt.delete(id); },
      setRequiredPromptGuards: () => {},
    },
    workspaceRegistry: { list: () => [{ id: 'ws1', path: '/work', title: 'work', sessionIds: ['s1'], createdAt: '', updatedAt: '' }] },
    commands: { register: (definition: { name: string }) => { registeredCommands.push(definition.name); return () => {}; } },
    get: (name: string) => name === 'agentLoop' ? { registerClaimGuard: (id: string, guard: (a: ExpertHostAgent) => void) => {
      claim.set(id, guard); return () => claim.delete(id);
    }, wakePending: () => {} } : undefined,
    sessionProjections: { register: async (definition: { key: string }) => ({
      stateOf: () => definition.key === 'dshConnectExpertPreselect' ? preselectState() : foldLog(events), dispose: async () => {},
    }) },
    storageDomain: { open: async () => ({ table: () => ({ get: () => undefined, entries: () => [][Symbol.iterator](), put: async () => {} }), close: async () => {} }) },
    sessions: { flush: async () => true }, systemPrompt: { section: () => () => {} },
    effect: (register: () => void | (() => void)) => { register(); },
  } as unknown as ExpertHostContext;
  const runtime = new ExpertRuntime(ctx, ctx.workspaceRegistry);
  return { runtime, append, events, registeredCommands,
    prompt: () => prompt.get(EXPERT_GUARD_ID)?.(agent), claim: () => claim.get(EXPERT_GUARD_ID)?.(agent) };
}

test('retired native preselection command is absent but historical prompt and claim guards remain', async () => {
  const f = fixture(); await f.runtime.ready();
  assert.deepEqual(f.registeredCommands, []);
  assert.doesNotThrow(f.prompt); assert.doesNotThrow(f.claim);
  f.append('session/prompt-guard', { requiredGuardIds: [EXPERT_GUARD_ID] });
  f.append('command/run', { name: 'expert-preselect', commandId: 'cmd-1', args: JSON.stringify(intent) });
  assert.throws(f.prompt, { code: 'expert_selection_unknown' });
  assert.throws(f.claim, { code: 'expert_selection_unknown' });
  f.append('command/done', { commandId: 'cmd-1', kind: 'success' });
  assert.throws(f.prompt, { code: 'expert_not_installed' });
  assert.throws(f.claim, { code: 'expert_not_installed' });
  await f.runtime.dispose();
});

test('orphan malformed preselection remains closed even without a required guard', async () => {
  const f = fixture(); await f.runtime.ready();
  f.append('command/run', { name: 'expert-preselect', commandId: 'orphan', args: '{' });
  assert.throws(f.prompt, { code: 'expert_selection_unknown' });
  assert.throws(f.claim, { code: 'expert_selection_unknown' });
  assert.equal((await f.runtime.getSession('s1')).status, 'ready');
  await f.runtime.dispose();
});

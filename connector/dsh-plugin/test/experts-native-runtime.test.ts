import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExpertHostAgent, ExpertHostSession, SessionWireEvent } from '../src/host-api.js';
import { ExpertRuntime } from '../src/lib/experts/runtime.js';
import type { ExpertHostContext } from '../src/lib/experts/runtime.js';
import { EXPERT_GUARD_ID, foldPreselect, emptyPreselectState } from '../src/lib/experts/preselect.js';
import type { PreselectState } from '../src/lib/experts/preselect.js';
import { foldLog } from '../src/lib/experts/projection.js';
import { fixtureWorkspace, fixtureWorkspaceRegistry } from './workspace-fixture.js';

const expert = { expertId: 'legacy', version: '1', sha256: 'a'.repeat(64) };
const intent = { v: 1, sessionId: 's1', workspaceId: 'ws1', requestId: 'req-1', expert };
function fixture({ native = true, workspaceSessionIds = ['s1'], ancestors = [] }: {
  readonly native?: boolean;
  readonly workspaceSessionIds?: readonly string[];
  readonly ancestors?: readonly string[];
} = {}) {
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
  let preStepListener: ((payload: { agent: ExpertHostAgent }, next: () => Promise<{ readonly kind: 'enter' }>) => Promise<unknown>) | undefined;
  let traceCalls = 0;
  const ctx = {
    sessionController: {
      resolveAgent: async () => ({ agent }),
      projections: async () => ({ kind: 'sequenced', asOfSeq: events.length - 1,
        values: { dshConnectExpert: foldLog(events).view, dshConnectExpertPreselect: preselectState() } }),
      ...native ? {
        registerPromptGuard: (id: string, guard: (a: ExpertHostAgent) => void) => { prompt.set(id, guard); return () => prompt.delete(id); },
        setRequiredPromptGuards: () => {},
      } : {},
    },
    workspaceRegistry: fixtureWorkspaceRegistry([
      fixtureWorkspace({ id: 'ws1', path: '/work', title: 'work', sessionIds: workspaceSessionIds, createdAt: '', updatedAt: '' }),
    ]),
    sessionQuery: { traceSession: async (sessionId: string, signal?: AbortSignal) => {
      traceCalls += 1;
      signal?.throwIfAborted();
      return { target: { header: { id: sessionId } }, ancestors: ancestors.map((id) => ({ header: { id } })) };
    } },
    commands: { register: (definition: { name: string }) => { registeredCommands.push(definition.name); return () => {}; } },
    get: (name: string) => native && name === 'agentLoop' ? { registerClaimGuard: (id: string, guard: (a: ExpertHostAgent) => void) => {
      claim.set(id, guard); return () => claim.delete(id);
    }, wakePending: () => {} } : undefined,
    on: (name: string, listener: typeof preStepListener) => {
      if (name === 'agent/pre-step') preStepListener = listener;
      return () => { preStepListener = undefined; };
    },
    sessionProjections: { register: async (definition: { key: string }) => ({
      stateOf: () => definition.key === 'dshConnectExpertPreselect' ? preselectState() : foldLog(events), dispose: async () => {},
    }) },
    storageDomain: { open: async () => ({ table: () => ({ get: () => undefined, entries: () => [][Symbol.iterator](), put: async () => {} }), close: async () => {} }) },
    sessions: { flush: async () => true }, systemPrompt: { section: () => () => {} },
    effect: (register: () => void | (() => void)) => { register(); },
  } as unknown as ExpertHostContext;
  const runtime = new ExpertRuntime(ctx, ctx.workspaceRegistry);
  return { runtime, append, events, registeredCommands,
    traceCalls: () => traceCalls,
    prompt: () => prompt.get(EXPERT_GUARD_ID)?.(agent), claim: () => claim.get(EXPERT_GUARD_ID)?.(agent),
    preStep: async () => {
      assert.ok(preStepListener);
      return preStepListener({ agent }, async () => ({ kind: 'enter' as const }));
    } };
}

test('subagent status resolves its workspace through ancestry without hiding retired history', async () => {
  const f = fixture({ native: false, workspaceSessionIds: ['root'], ancestors: ['parent', 'root'] });
  await f.runtime.ready();
  assert.deepEqual(await f.runtime.getSession('s1'), { sessionId: 's1', workspaceId: 'ws1', status: 'ready' });
  await assert.rejects(f.runtime.getSession('s1', 'ws-other'), { code: 'workspace_mismatch' });
  f.append('command/run', { name: 'expert-preselect', commandId: 'cmd-child', args: JSON.stringify(intent) });
  assert.deepEqual(await f.runtime.getSession('s1'), {
    sessionId: 's1', workspaceId: 'ws1', status: 'unknown', error: 'legacy_expert_retired',
  });
  assert.equal(f.traceCalls(), 3);
  await f.runtime.dispose();
});

test('session status still denies a lineage without a workspace member', async () => {
  const f = fixture({ workspaceSessionIds: ['root'], ancestors: ['missing'] });
  await f.runtime.ready();
  await assert.rejects(f.runtime.getSession('s1'), { code: 'workspace_forbidden' });
  await f.runtime.dispose();
});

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

test('0.3 without retired guard APIs still refuses preselect history', async () => {
  for (const history of ['guard', 'command'] as const) {
    const f = fixture({ native: false });
    await f.runtime.ready();
    if (history === 'guard') f.append('session/prompt-guard', { requiredGuardIds: [EXPERT_GUARD_ID] });
    else f.append('command/run', { name: 'expert-preselect', commandId: `legacy-${history}`, args: JSON.stringify(intent) });
    await assert.rejects(f.runtime.assertOrdinaryPromptAllowed('s1', 'ws1', new AbortController().signal), {
      code: 'legacy_expert_retired',
    });
    assert.deepEqual(await f.preStep(), { kind: 'reject' });
    assert.deepEqual(await f.runtime.getSession('s1'), {
      sessionId: 's1', workspaceId: 'ws1', status: 'unknown', error: 'legacy_expert_retired',
    });
    await f.runtime.dispose();
  }
});
